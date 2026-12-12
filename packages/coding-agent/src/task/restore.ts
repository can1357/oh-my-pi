/**
 * `omp --restore`: a session goes on with what its last process left unfinished when
 * it ended ({@link restoreSession}): the turn it was in
 * ({@link AgentSession.restoreInterruptedTurn}) and the subagents it was running.
 *
 * The parent's latest activation before this restore limits recovery to
 * subagents active since that boundary, including the full revival set recorded
 * before any child starts; older interrupted work is not restarted.
 * Every persisted subagent transcript under the session ({@link collectSubSessions})
 * that its process left mid-turn ({@link hasRestorableTurn}), was not killed (no
 * tombstone) and can be revived (a `session_init` contract, not isolated) runs one
 * more monitored turn as a background job of its parent: the lifecycle reviver
 * rebuilds it from its transcript, {@link runSubagentFollowUpTurn} goes on with the
 * cut-off turn and drives it to `yield` (then through the steps a stepped run had not
 * sent yet), and the parent receives the result as the
 * ordinary `async-result` of a job with the subagent's id, the id its first run's
 * job had, so a parent waiting on that job finds it again. A parent whose own
 * restored turn was cut off in the `task` call that spawned such subagents does not
 * replay that call ({@link ContinuingSubagents}): it would spawn them a second time.
 *
 * `/restart` relaunches with `--restore` after a teardown that cuts every running
 * turn off as a process exit does, so a restart and a crash go on the same way.
 */
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { AsyncJobError, type AsyncJobManagerApi } from "../async";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { type AgentRef, AgentRegistry, agentTranscriptStorage } from "../registry/agent-registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import type { AgentSession } from "../session/agent-session";
import {
	type ContinuingSubagents,
	hasRestorableTurn,
	SESSION_ACTIVATION_CUSTOM_TYPE,
} from "../session/exit-diagnostics";
import type { PersistedSessionInit, SessionEntry } from "../session/session-entries";
import { extractSessionInit } from "../session/session-manager";
import { customSessionStorage } from "../session/session-storage";
import { collectSubSessions } from "../session/sub-sessions";
import type { EventBus } from "../utils/event-bus";
import { runSubagentFollowUpTurn, softRequestBudgetFor } from "./executor";
import { persistedAgentDefinition, persistedAgentName } from "./persisted-revive";
import { readStepProgress } from "./steps";
import { formatTaskResultSummary } from "./result-summary";
import { cfgTaskMaxRuntimeMs } from "./settings";
import { buildWorkPoolOutputSchema } from "./workpool-yield";

const SUBAGENT_REACTIVATION_CUSTOM_TYPE = "subagent_reactivation";

function previousActivation(entries: readonly SessionEntry[]): { start: number; reactivated: Set<string> } | undefined {
	const reactivated = new Set<string>();
	let activations = 0;
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE) activations++;
	}
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE) {
			if (Array.isArray(entry.data)) {
				for (const id of entry.data) if (typeof id === "string") reactivated.add(id);
				const start = Date.parse(entry.timestamp);
				return Number.isFinite(start) ? { start, reactivated } : undefined;
			}
			if (entry.data && typeof entry.data === "object") {
				const record = entry.data as { start?: unknown; children?: unknown };
				const start = record.start;
				if (typeof start === "number" && Number.isFinite(start)) {
					if (Array.isArray(record.children)) {
						for (const id of record.children) if (typeof id === "string") reactivated.add(id);
					}
					return { start, reactivated };
				}
			}
			// An old-format activation with nothing after it, when an earlier activation
			// exists, is the fresh boundary this process wrote at startup (entry points
			// other than interactive `--restore` still do): the recovery boundary is the
			// activation before it, whose revival markers are collected from here on.
			if (index === entries.length - 1 && activations > 1) continue;
			const start = Date.parse(entry.timestamp);
			return Number.isFinite(start) ? { start, reactivated } : undefined;
		}
		// Older versions wrote individual revival markers after the activation.
		if (entry.customType === SUBAGENT_REACTIVATION_CUSTOM_TYPE && typeof entry.data === "string") {
			reactivated.add(entry.data);
		}
	}
	return undefined;
}

function lastMessageTime(entries: readonly SessionEntry[]): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message") continue;
		const timestamp = Date.parse(entry.timestamp);
		return Number.isFinite(timestamp) ? timestamp : undefined;
	}
	return undefined;
}

/** Where restored subagents' lifecycle and progress frames go, as a live run's do. */
export interface RestoreOptions {
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
}

/** What `omp --restore` went on with. */
export interface RestoreOutcome {
	/** The session's own interrupted turn goes on. */
	turn: boolean;
	/** Ids of the subagents that go on with theirs, parents before their children. */
	subagents: string[];
}

/**
 * Has `session` go on with what its last process left unfinished: its subagents'
 * interrupted turns, each as a background job of its parent (registered first, so
 * a resumed turn waiting on such a job finds it), then its own interrupted turn.
 */
export async function restoreSession(session: AgentSession, options: RestoreOptions = {}): Promise<RestoreOutcome> {
	const manager = session.asyncJobManager;
	const sessionFile = session.sessionManager.getSessionFile();
	// Snapshot the boundary before collection so work started while transcripts
	// are read is still counted as after this restore.
	const boundary = Date.now();
	const revivals = manager && sessionFile ? await findRevivals(session, sessionFile) : [];
	if (session.sessionManager.getSessionFile() !== sessionFile) return { turn: false, subagents: [] };
	const subagents = revivals.map(revival => revival.id);
	if (sessionFile) {
		// One transcript record advances the boundary and lists *every* child that
		// crossed it. Never start a child before the full plan is on disk.
		session.sessionManager.appendCustomEntry(SESSION_ACTIVATION_CUSTOM_TYPE, {
			start: boundary,
			children: subagents,
		});
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
		if (session.sessionManager.getSessionFile() !== sessionFile) return { turn: false, subagents: [] };
	}
	if (manager) {
		for (const revival of revivals) startRevival(session, manager, revival, revivals, options);
	}
	if (subagents.length > 0) logger.info("Restored interrupted subagents", { ids: subagents });
	const turn = await session.restoreInterruptedTurn(continuingOf(MAIN_AGENT_ID, revivals));
	return { turn, subagents };
}

/** A subagent its last process left mid-turn that can go on. */
interface Revival {
	id: string;
	ref: AgentRef;
	sessionFile: string;
	init: PersistedSessionInit;
	entries: readonly SessionEntry[];
}

/** The revivals `ownerId` spawned, keyed by its spawning call. */
function continuingOf(ownerId: string, revivals: readonly Revival[]): ContinuingSubagents {
	const calls: Record<string, string[]> = {};
	for (const { id, ref, init } of revivals) {
		if ((ref.parentId ?? MAIN_AGENT_ID) !== ownerId || !init.parentToolCallId) continue;
		(calls[init.parentToolCallId] ??= []).push(id);
	}
	return calls;
}

/**
 * Every subagent of `session` that its last process left mid-turn and that can go on
 * (see the module docs), parents before their children. None for a session without a file.
 */
async function findRevivals(session: AgentSession, sessionFile: string): Promise<Revival[]> {
	const previous = previousActivation(session.sessionManager.getEntries());
	if (previous === undefined) {
		logger.debug("Previous session activation unknown; subagents not restored");
		return [];
	}
	const registry = AgentRegistry.global();
	const storage = customSessionStorage(session.sessionManager.getStorage?.());
	await ensurePersistedRoster(registry, sessionFile, storage);
	const subSessions = await collectSubSessions(sessionFile, {
		storage,
		onUnreadable: key => logger.warn("Subagent transcript unreadable; not restored", { key }),
	});
	// Parents first: a child's result is delivered to its parent's session.
	const keys = Object.keys(subSessions).sort((a, b) => a.split("/").length - b.split("/").length);
	const revivals: Revival[] = [];
	for (const key of keys) {
		const sub = subSessions[key]!;
		if (sub.aborted || !hasRestorableTurn(sub.entries)) continue;
		const lastMessage = lastMessageTime(sub.entries);
		if (lastMessage === undefined || (lastMessage <= previous.start && !previous.reactivated.has(sub.agentId))) {
			continue;
		}
		const id = sub.agentId;
		const ref = registry.get(id);
		const init = extractSessionInit(sub.entries);
		const expectedFile = path.resolve(sessionFile.slice(0, -6), `${key}.jsonl`);
		if (
			!ref?.sessionFile ||
			ref.kind !== "sub" ||
			agentTranscriptStorage(ref) !== storage ||
			path.resolve(ref.sessionFile) !== expectedFile ||
			!init ||
			init.isolated
		) {
			logger.debug("Interrupted subagent cannot be revived; not restored", { id });
			continue;
		}
		revivals.push({ id, ref, sessionFile: ref.sessionFile, init, entries: sub.entries });
	}
	return revivals;
}

/**
 * Register `revival`'s interrupted turn as a background job of its parent, telling it
 * which of its own children in `revivals` go on beside it.
 */
function startRevival(
	session: AgentSession,
	manager: AsyncJobManagerApi,
	revival: Revival,
	revivals: readonly Revival[],
	options: RestoreOptions,
): void {
	const { id, ref, sessionFile, init } = revival;
	const agentName = persistedAgentName(ref.displayName, init);
	const steps = readStepProgress(revival.entries);
	const continuing = continuingOf(id, revivals);
	manager.register(
		"task",
		id,
		async ({ signal }) => {
			const result = await runSubagentFollowUpTurn({
				id,
				agent: persistedAgentDefinition(ref.displayName, init),
				message: init.task,
				restore: true,
				continuing,
				steps,
				workPoolYieldItems: init.workPoolYieldItems,
				// A workpool worker's `session_init` keeps its first batch's keyed schema; the batch
				// it was cut off in is the one its items name, and its yields are keyed to those.
				outputSchema: init.workPoolYieldItems
					? buildWorkPoolOutputSchema(init.workPoolYieldItems)
					: init.outputSchema,
				outputSchemaMode: init.outputSchemaMode,
				signal,
				eventBus: options.eventBus,
				subagentEventBus: options.subagentEventBus,
				artifactsDir: path.dirname(sessionFile),
				maxRuntimeMs: cfgTaskMaxRuntimeMs.get(session.settings),
				...softRequestBudgetFor(agentName, session.settings),
			});
			const text = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });
			const structuredOutput = result.structuredOutput;
			if (result.aborted || result.exitCode !== 0 || result.error !== undefined) {
				throw new AsyncJobError(text, structuredOutput);
			}
			return structuredOutput ? { text, structured: structuredOutput } : text;
		},
		{ id, agentId: id, ownerId: ref.parentId },
	);
}

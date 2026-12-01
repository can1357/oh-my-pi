/**
 * `omp --restore`: a session goes on with what its last process left unfinished when
 * it ended ({@link restoreSession}): the turn it was in
 * ({@link AgentSession.restoreInterruptedTurn}) and the subagents it was running.
 *
 * The parent's latest activation before this restore limits recovery to
 * subagents active since that boundary, including revivals registered before
 * a second crash; older interrupted work is not restarted.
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
import { type AgentRef, AgentRegistry } from "../registry/agent-registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import type { AgentSession } from "../session/agent-session";
import {
	type ContinuingSubagents,
	hasRestorableTurn,
	SESSION_ACTIVATION_CUSTOM_TYPE,
} from "../session/exit-diagnostics";
import type { PersistedSessionInit, SessionEntry, SessionHeader } from "../session/session-entries";
import { extractSessionInit, SessionEntryIndex } from "../session/session-manager";
import { collectSubSessions, type SubSession } from "../session/sub-sessions";
import type { EventBus } from "../utils/event-bus";
import { runSubagentFollowUpTurn, softRequestBudgetFor } from "./executor";
import { persistedAgentDefinition, persistedAgentName } from "./persisted-revive";
import { readStepProgress } from "./steps";
import { formatTaskResultSummary } from "./result-summary";
import { cfgTaskMaxRuntimeMs } from "./settings";
import { isTaskToolDetails } from "./task-details";

const SUBAGENT_REACTIVATION_CUSTOM_TYPE = "subagent_reactivation";

function previousActivation(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
): { start: number; reactivated: Set<string> } | undefined {
	let current = false;
	let retained: Set<SessionEntry> | undefined;
	const reactivated = new Set<string>();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE) {
			if (!current) {
				current = true;
				continue;
			}
			const start = Date.parse(entry.timestamp);
			return Number.isFinite(start) ? { start, reactivated } : undefined;
		}
		if (
			current &&
			entry.customType === SUBAGENT_REACTIVATION_CUSTOM_TYPE &&
			typeof entry.data === "string" &&
			(retained ??= new Set(branch)).has(entry)
		) {
			// A reactivation on a discarded branch does not carry work into this one.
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
	// Without background jobs (the `async.enabled` setting off) no result could be delivered.
	const manager = session.asyncJobManager;
	let revivals: Revival[] = [];
	if (manager) {
		revivals = await findRevivals(session);
		for (const revival of revivals) await startRevival(session, manager, revival, revivals, options);
	}
	if (revivals.length > 0) logger.info("Restored interrupted subagents", { ids: revivals.map(r => r.id) });
	const turn = await session.restoreInterruptedTurn(continuingOf(MAIN_AGENT_ID, revivals));
	return { turn, subagents: revivals.map(revival => revival.id) };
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

/** Resolve the child's journal exactly as its live session does, without opening a writer. */
function activeChildBranch(sub: SubSession): readonly SessionEntry[] {
	const { entries, leafId } = sub;
	if (leafId === null) return [];
	if (entries.at(-1)?.id === leafId && entries.every((entry, i) => entry.parentId === (entries[i - 1]?.id ?? null))) {
		return entries;
	}
	const index = new SessionEntryIndex();
	index.rebuild(entries);
	return index.branchView();
}

type OwnsSpawn = (id: string, init: PersistedSessionInit, origin: string | undefined) => boolean;

/** Which child spawns this owner's current conversation can still account for. */
function spawnScope(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
	file: string,
	header: SessionHeader | null,
): OwnsSpawn {
	const calls = new Set<string>();
	const start = branch.findLastIndex(entry => entry.type === "reset_boundary") + 1;
	let messages = 0;
	for (let i = start; i < branch.length; i++) {
		const entry = branch[i]!;
		if (entry.type !== "message") continue;
		messages++;
		if (entry.message.role !== "assistant") continue;
		for (const block of entry.message.content) if (block.type === "toolCall") calls.add(block.id);
	}
	// Legacy or speculative spawns can lack a persisted call. On a linear,
	// uncut owner they still belong here; once history diverges, do not guess.
	const uncut =
		start === 0 &&
		(entries.length === branch.length || entries.reduce((n, e) => n + Number(e.type === "message"), 0) === messages);
	let ambiguous: Map<string, Set<string>> | undefined;
	if (!uncut && calls.size > 0) {
		// Some providers reuse call ids. An id present on both sides of the cut
		// cannot prove which invocation spawned this child.
		const kept = new Set<string>();
		for (let i = start; i < branch.length; i++) kept.add(branch[i]!.id);
		for (const entry of entries) {
			if (entry.type !== "message" || entry.message.role !== "assistant" || kept.has(entry.id)) continue;
			for (const block of entry.message.content) {
				if (block.type === "toolCall" && calls.delete(block.id)) {
					(ambiguous ??= new Map()).set(block.id, new Set());
				}
			}
		}
	}
	if (ambiguous) {
		// Checkpoint rewind copies sibling calls *and their results*. For a reused
		// call id, only the child ids named by the retained task result are evidence.
		for (let i = start; i < branch.length; i++) {
			const entry = branch[i]!;
			if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
			const { toolName, toolCallId, details } = entry.message;
			if (toolName !== "task") continue;
			const children = ambiguous.get(toolCallId);
			if (!children || !isTaskToolDetails(details)) continue;
			for (const row of details.results) if (row?.id) children.add(row.id);
			if (Array.isArray(details.progress)) {
				for (const row of details.progress) if (row?.id) children.add(row.id);
			}
		}
	}
	return (id, init, origin) => {
		const call = init.parentToolCallId;
		if (call && (calls.has(call) || ambiguous?.get(call)?.has(id))) return true;
		if (!uncut) return false;
		// A targeted fork also copies child artifacts from *after* its cut.
		// A child without a matching call must actually originate in this file.
		if (!origin) return !header?.parentSession;
		return origin === header?.id || origin === file || header?.previousSessionFiles?.includes(origin) === true;
	};
}

/**
 * Every subagent of `session` that its last process left mid-turn and that can go on
 * (see the module docs), parents before their children. None for a session without a file.
 */
async function findRevivals(session: AgentSession): Promise<Revival[]> {
	const sessionFile = session.sessionManager.getSessionFile();
	if (!sessionFile) return [];
	const entries = session.sessionManager.getEntriesView();
	const branch = session.sessionManager.getBranchView();
	const previous = previousActivation(entries, branch);
	if (previous === undefined) {
		logger.debug("Previous session activation unknown; subagents not restored");
		return [];
	}
	const registry = AgentRegistry.global();
	await ensurePersistedRoster(registry, sessionFile);
	const subSessions = await collectSubSessions(sessionFile, {
		onUnreadable: key => logger.warn("Subagent transcript unreadable; not restored", { key }),
	});
	// Parents first: a child's result is delivered to its parent's session.
	const keys = Object.keys(subSessions).sort((a, b) => a.split("/").length - b.split("/").length);
	const revivals: Revival[] = [];
	const owners = new Map<string | null, OwnsSpawn>();
	owners.set(null, spawnScope(entries, branch, sessionFile, session.sessionManager.getHeader()));
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	for (const key of keys) {
		const sub = subSessions[key]!;
		const owner = owners.get(sub.parent);
		if (!owner || sub.aborted) continue;
		const active = activeChildBranch(sub);
		const id = sub.agentId;
		const ref = registry.get(id);
		const init = extractSessionInit(active);
		if (
			!ref?.sessionFile ||
			ref.kind !== "sub" ||
			path.resolve(ref.sessionFile) !== path.resolve(artifacts, `${key}.jsonl`) ||
			!init ||
			init.isolated ||
			!owner(id, init, sub.header?.parentSession)
		) {
			logger.debug("Interrupted subagent cannot be revived; not restored", { id });
			continue;
		}
		// A reachable, finished parent may still own an interrupted background
		// child. A killed, isolated, missing or discarded parent cannot.
		owners.set(key, spawnScope(sub.entries, active, ref.sessionFile, sub.header));
		if (!hasRestorableTurn(active)) continue;
		const lastMessage = lastMessageTime(active);
		if (lastMessage === undefined || (lastMessage <= previous.start && !previous.reactivated.has(id))) continue;
		revivals.push({ id, ref, sessionFile: ref.sessionFile, init, entries: active });
	}
	return revivals;
}

/**
 * Register `revival`'s interrupted turn as a background job of its parent, telling it
 * which of its own children in `revivals` go on beside it.
 */
async function startRevival(
	session: AgentSession,
	manager: AsyncJobManagerApi,
	revival: Revival,
	revivals: readonly Revival[],
	options: RestoreOptions,
): Promise<void> {
	const { id, ref, sessionFile, init } = revival;
	const agentName = persistedAgentName(ref.displayName, init);
	const steps = readStepProgress(revival.entries);
	const continuing = continuingOf(id, revivals);
	// Persist ownership before launching a revival: its transcript may remain
	// unchanged if the process dies inside ensureLive or restoreInterruptedTurn.
	session.sessionManager.appendCustomEntry(SUBAGENT_REACTIVATION_CUSTOM_TYPE, id);
	await session.sessionManager.flush();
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
				outputSchema: init.outputSchema,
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

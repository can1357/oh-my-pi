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
 * sent yet). The native task's durable proof and regression contract authorizes
 * completion; a successful worker exit alone never does. Live parent checks are
 * re-registered by the stop hooks before the interrupted parent turn continues.
 * The parent receives the verified result as the ordinary `async-result` of a job
 * with the subagent's original id, so a parent waiting on that job finds it again.
 * A parent whose own restored turn was cut off in the `task` call that spawned
 * such subagents does not replay that call ({@link ContinuingSubagents}): it would
 * spawn them a second time.
 *
 * `/restart` relaunches with `--restore` after a teardown that cuts every running
 * turn off as a process exit does, so a restart and a crash go on the same way.
 */
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { AsyncJobError, type AsyncJobManagerApi } from "../async";
import { settledParkedOutcomes } from "../launch/parked-outcomes";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { type AgentRef, AgentRegistry } from "../registry/agent-registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import type { AgentSession } from "../session/agent-session";
import {
	type ContinuingSubagents,
	hasRestorableTurn,
	SESSION_ACTIVATION_CUSTOM_TYPE,
} from "../session/exit-diagnostics";
import type { PersistedSessionInit, SessionEntry } from "../session/session-entries";
import { extractSessionInit } from "../session/session-manager";
import { collectSubSessions } from "../session/sub-sessions";
import type { EventBus } from "../utils/event-bus";
import { runRestoredAtaskTask } from "./atask-restore";
import { runSubagentFollowUpTurn, softRequestBudgetFor } from "./executor";
import { persistedAgentDefinition, persistedAgentName } from "./persisted-revive";
import { readStepProgress } from "./steps";
import { formatTaskResultSummary } from "./result-summary";
import { cfgTaskMaxRuntimeMs } from "./settings";

const SUBAGENT_REACTIVATION_CUSTOM_TYPE = "subagent_reactivation";

function previousActivation(entries: readonly SessionEntry[]): { start: number; reactivated: Set<string> } | undefined {
	let current = false;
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
		if (current && entry.customType === SUBAGENT_REACTIVATION_CUSTOM_TYPE && typeof entry.data === "string") {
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
	await session.recheckNativeTaskHooks?.();
	await fillParkedToolCalls(session);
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

/**
 * Answers the session's parked tool calls whose detached job has settled, so the turn they cut
 * short can go on. A broker that cannot be reached leaves every call parked rather than failing
 * the restore: the calls stay answerable on the next start.
 */
async function fillParkedToolCalls(session: AgentSession): Promise<void> {
	const parked = session.parkedToolCalls();
	if (parked.length === 0) return;
	try {
		session.fillParkedToolCalls(await settledParkedOutcomes(session.sessionManager.getCwd(), parked));
	} catch (error) {
		logger.warn("Parked tool calls left parked: daemon broker unavailable", { error: String(error) });
	}
}

/**
 * Every subagent of `session` that its last process left mid-turn and that can go on
 * (see the module docs), parents before their children. None for a session without a file.
 */
async function findRevivals(session: AgentSession): Promise<Revival[]> {
	const sessionFile = session.sessionManager.getSessionFile();
	if (!sessionFile) return [];
	const previous = previousActivation(session.sessionManager.getEntries());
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
		if (!ref?.sessionFile || ref.kind !== "sub" || !init || init.isolated) {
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
async function startRevival(
	session: AgentSession,
	manager: AsyncJobManagerApi,
	revival: Revival,
	revivals: readonly Revival[],
	options: RestoreOptions,
): Promise<void> {
	const { id, ref, sessionFile, init } = revival;
	// Keep existing jobs in `revivals` so their spawning calls are not replayed either.
	if (manager.getJob(id)) return;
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
			const sessionId = session.sessionManager.getSessionId?.();
			if (!sessionId) throw new Error(`Atask verification parent session unavailable for restored worker ${id}`);
			const result = await runRestoredAtaskTask(
				{ sessionId, nativeId: id, signal },
				async (_assignment, _workspace, _taskId, workerSignal) => {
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
						signal: workerSignal,
						eventBus: options.eventBus,
						subagentEventBus: options.subagentEventBus,
						artifactsDir: path.dirname(sessionFile),
						maxRuntimeMs: cfgTaskMaxRuntimeMs.get(session.settings),
						...softRequestBudgetFor(agentName, session.settings),
					});
					if (result.aborted || result.exitCode !== 0 || result.error !== undefined) {
						throw new AsyncJobError(
							formatTaskResultSummary(result, { totalDurationMs: result.durationMs }),
							result.structuredOutput,
						);
					}
					return result;
				},
			);
			if (!result) return "Restored task proof and regression verified without resuming the worker";
			const text = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });
			return result.structuredOutput ? { text, structured: result.structuredOutput } : text;
		},
		{ id, agentId: id, ownerId: ref.parentId },
	);
}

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
 * tombstone), did not already deliver a terminal result for that run
 * ({@link completedRunCutoffs}) and can be revived (a `session_init` contract, not
 * isolated) runs one more monitored turn as a background job of its parent: the
 * lifecycle reviver rebuilds it from its transcript, {@link runSubagentFollowUpTurn}
 * goes on with the cut-off turn and drives it to `yield` (then through the steps a
 * stepped run had not sent yet), and the parent receives the result as the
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
import { ASYNC_RESULT_MESSAGE_TYPE } from "../session/async-job-delivery";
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

/**
 * Statuses that prove a run ended with a result the parent holds. `cancelled` is
 * absent: a cancelled job never delivers an `async-result` (`AsyncJobManager` sets
 * its result text and returns, and the failure path enqueues only when the status
 * is not `cancelled`), and a `wait`/`proc` snapshot that shows it carries no
 * result, so a cancelled child still restores.
 *
 * `failed` is final: the parent already holds that result, and a revival that
 * itself failed delivers one too, so a later restore does not retry it. The
 * parent can message the child again to run it anew.
 */
const TERMINAL_JOB_STATUSES: Readonly<Record<string, true>> = { completed: true, failed: true };

/** The agent and settle time of a delivered task job whose run ended, else undefined. */
function endedRunOf(job: unknown): { agentId: string; endedAt: number } | undefined {
	if (typeof job !== "object" || job === null) return undefined;
	const record = job as { agentId?: unknown; endTime?: unknown; status?: unknown; type?: unknown };
	// Only a task job's agent id names a subagent transcript; a background bash job has none.
	if (record.type !== "task" || typeof record.agentId !== "string" || record.agentId === "") return undefined;
	if (typeof record.status !== "string" || TERMINAL_JOB_STATUSES[record.status] !== true) return undefined;
	if (typeof record.endTime !== "number" || !Number.isFinite(record.endTime)) return undefined;
	return { agentId: record.agentId, endedAt: record.endTime };
}

/**
 * The agent and settle time of a task job a `wait`/`proc` snapshot reports as ended. Taking the
 * result through a snapshot supersedes its `async-result` push, so this is the only record of
 * it. `agentUrlId` is the agent whose transcript the job ran, else the job id names it.
 */
function snapshotRunOf(job: unknown): { agentId: string; endedAt: number } | undefined {
	if (typeof job !== "object" || job === null) return undefined;
	const record = job as {
		agentUrlId?: unknown;
		id?: unknown;
		settledAtMs?: unknown;
		status?: unknown;
		type?: unknown;
	};
	if (record.type !== "task" || typeof record.status !== "string" || TERMINAL_JOB_STATUSES[record.status] !== true) {
		return undefined;
	}
	const agentId = typeof record.agentUrlId === "string" && record.agentUrlId !== "" ? record.agentUrlId : record.id;
	if (
		typeof agentId !== "string" ||
		agentId === "" ||
		typeof record.settledAtMs !== "number" ||
		!Number.isFinite(record.settledAtMs)
	) {
		return undefined;
	}
	return { agentId, endedAt: record.settledAtMs };
}

type EndedRun = { agentId: string; endedAt: number };

/** Every task run `entry` records as ended: an `async-result` delivery, or a `wait`/`proc` result. */
function endedRunsIn(entry: SessionEntry): EndedRun[] {
	const runs: EndedRun[] = [];
	const add = (ended: EndedRun | undefined) => {
		if (ended) runs.push(ended);
	};
	const delivery =
		entry.type === "custom_message"
			? entry
			: entry.type === "message" && entry.message.role === "custom"
				? entry.message
				: undefined;
	if (delivery) {
		if (delivery.customType !== ASYNC_RESULT_MESSAGE_TYPE) return runs;
		const jobs = (delivery.details as { jobs?: unknown } | undefined)?.jobs;
		if (Array.isArray(jobs)) for (const job of jobs) add(endedRunOf(job));
	} else if (entry.type === "message" && entry.message.role === "toolResult") {
		const details = entry.message.details as { jobs?: unknown; proc?: { jobs?: unknown; job?: unknown } } | undefined;
		if (Array.isArray(details?.jobs)) for (const job of details.jobs) add(snapshotRunOf(job));
		if (Array.isArray(details?.proc?.jobs)) for (const job of details.proc.jobs) add(snapshotRunOf(job));
		add(snapshotRunOf(details?.proc?.job));
	}
	return runs;
}

/**
 * When each subagent's run last ended, from the parent journal: a delivered
 * `async-result`, or a `wait`/`proc` result that handed the parent the job's
 * `completed` or `failed` snapshot (which supersedes the delivery), is the
 * parent's own record that the run ended. The time is the job's own `endTime`, not the
 * delivery's, because a delivery can be built long after the job settled, and a
 * child woken in between has transcript entries between the two.
 *
 * A child whose process died without recording an exit (a reboot, a SIGKILL, a
 * power loss) leaves a transcript that still ends mid-turn, so
 * {@link hasRestorableTurn} reads it as interrupted. A clean dispose is not that
 * case: parking a kept-alive subagent disposes it in `AgentLifecycleManager.park`,
 * which records a `session_exit` of kind `normal` when the session has a turn to
 * account for, and `hasRestorableTurn` refuses that.
 * The parent's journal is the only record that such a run ended. A child that
 * woke again afterward has a newer transcript entry, and {@link findRevivals}
 * keeps restoring it.
 *
 * A journal written before deliveries carried `status`, `agentId` and `endTime`
 * cannot prove a run ended, so such an entry is not a cutoff: a finished child
 * from that era still restores, the way it did before this check existed.
 */
function completedRunCutoffs(entries: readonly SessionEntry[]): Map<string, number> {
	const cutoffs = new Map<string, number>();
	for (const entry of entries) {
		for (const ended of endedRunsIn(entry)) {
			const previous = cutoffs.get(ended.agentId);
			if (previous === undefined || ended.endedAt > previous) cutoffs.set(ended.agentId, ended.endedAt);
		}
	}
	return cutoffs;
}

/**
 * `entries` on the path from the root to `leafId`: the branch a session is on, not its
 * rewound-away ones. A cyclic `parentId` chain in a corrupt journal stops at its first repeat.
 */
function activeBranch(entries: readonly SessionEntry[], leafId: string | null): SessionEntry[] {
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	const seen = new Set<string>();
	const branch: SessionEntry[] = [];
	let entry = leafId === null ? undefined : byId.get(leafId);
	while (entry && !seen.has(entry.id)) {
		seen.add(entry.id);
		branch.push(entry);
		entry = entry.parentId === null ? undefined : byId.get(entry.parentId);
	}
	return branch.reverse();
}

/** Timestamp of a transcript's last entry, in ms, or undefined when it has none. */
function lastEntryAt(entries: readonly SessionEntry[]): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const at = Date.parse(entries[index]!.timestamp);
		if (Number.isFinite(at)) return at;
	}
	return undefined;
}

/**
 * Whether a subagent transcript's run ended before `cutoff`: the parent delivered
 * the job's terminal result and the child wrote nothing after the job settled.
 */
function runEndedBefore(lastAt: number | undefined, cutoff: number | undefined): boolean {
	if (cutoff === undefined) return false;
	return lastAt === undefined || lastAt <= cutoff;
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
	const storage = customSessionStorage(session.sessionManager.getStorage?.());
	await ensurePersistedRoster(registry, sessionFile, storage);
	const subSessions = await collectSubSessions(sessionFile, {
		storage,
		onUnreadable: key => logger.warn("Subagent transcript unreadable; not restored", { key }),
	});
	// Active branches: a delivery on a rewound-away branch is not in its parent's context.
	const mainEntries = session.sessionManager.getBranch();
	const cutoffsByJournal = new Map<string, Map<string, number>>();
	const cutoffsOf = (key: string | null): Map<string, number> => {
		const journal = key ?? "";
		let cutoffs = cutoffsByJournal.get(journal);
		if (!cutoffs) {
			const parent = key === null ? undefined : subSessions[key];
			cutoffs = completedRunCutoffs(
				key === null ? mainEntries : activeBranch(parent?.entries ?? [], parent?.leafId ?? null),
			);
			cutoffsByJournal.set(journal, cutoffs);
		}
		return cutoffs;
	};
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
		if (runEndedBefore(lastEntryAt(sub.entries), cutoffsOf(sub.parent).get(id))) {
			logger.debug("Subagent run already ended; not restored", { id });
			continue;
		}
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

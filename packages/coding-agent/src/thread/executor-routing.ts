/**
 * Main-side routing of subagent runs between the main thread and pooled worker threads
 * (served there by `./services/executor`).
 *
 * - {@link runSubprocessPlaced} runs the whole subagent (child session creation,
 *   monitoring, lifecycle finalization) where the pool places it: on this thread or in a
 *   worker, which stays retained afterwards while the child's session is open there.
 * - {@link runFollowUpTurnOnHome} sends a follow-up turn to the thread its session is homed
 *   on; from a worker, to main, which routes it on.
 * - {@link revivePersistedPlaced} cold-revives a parked agent where the pool places it, like
 *   a fresh spawn.
 * - A worker that dies mid-run or mid-turn turns the call into a failed `SingleResult` whose
 *   error names the worker; the agent's ref is left `parked` (revivable from its transcript)
 *   or `aborted` (no transcript).
 *
 * Kept apart from the thread service so importing it never evaluates the service list.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { LAUNCH_CLEANUP_DEADLINE_MS } from "../registry/agent-lifecycle";
import type { SingleResult } from "../task/task-details";
import { type AgentRef, AgentRegistry } from "../registry/agent-registry";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { customSessionStorage } from "../session/session-storage";
import {
	type ExecutorOptions,
	type FollowUpTurnOptions,
	type SubagentRunRequest,
	subagentRunRequest,
} from "../task/executor";
import type { PersistedReviveSpec } from "../task/persisted-revive";
import { type AgentDefinition, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../task/types";
import { type EventBus, emitSubagentFrame } from "../utils/event-bus";
import { isMainThread, type ThreadId } from "./identity";
import type { WorkerThreadLink } from "./protocol";
import { RemoteAgentSession } from "./remote-agent-session";
import { bridgeIntegrationOptions } from "./services/integrations";
import { existingSubagentWorkerPool, type SubagentWorker, type SubagentWorkerPool } from "./subagent-worker";

/** This worker's link to main, once the executor thread service installed it. */
let mainLink: WorkerThreadLink | undefined;

/** Worker thread: the link follow-up turns of sessions homed elsewhere are forwarded over. */
export function setWorkerMainLink(link: WorkerThreadLink): void {
	mainLink = link;
}

/** What a failed result for a run lost with its worker reports. */
interface LostRun {
	readonly index: number;
	readonly id: string;
	readonly agent: AgentDefinition;
	readonly task: string;
	readonly assignment?: string;
	readonly description?: string;
	readonly modelOverride?: string | string[];
	readonly modelRole?: string;
	readonly parentToolCallId?: string;
	readonly detached?: boolean;
	readonly eventBus?: EventBus;
	readonly subagentEventBus?: EventBus;
}

function workerGone(worker: SubagentWorker | undefined, home: ThreadId): string {
	return `Subagent worker ${home} exited mid-run: ${worker?.exitReason ?? "worker is gone"}`;
}

/**
 * The failed result of a run whose worker died. The worker's own `settled` frame never
 * came, so emit it here; a ref the worker never attached a session to is settled too
 * (refs with an attached session were already detached by the agents service).
 */
function lostRunResult(run: LostRun, error: string, startTime: number): SingleResult {
	const registry = AgentRegistry.global();
	const ref = registry.get(run.id);
	if (ref && !ref.session && ref.status === "running") {
		registry.setStatus(run.id, ref.sessionFile ? "parked" : "aborted", ref);
	}
	emitSubagentFrame(run.eventBus, run.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: run.id,
		agent: run.agent.name,
		parentToolCallId: run.parentToolCallId,
		detached: run.detached,
		agentSource: run.agent.source,
		description: run.description,
		status: "failed",
		sessionFile: ref?.sessionFile ?? undefined,
		index: run.index,
	});
	return {
		index: run.index,
		id: run.id,
		agent: run.agent.name,
		agentSource: run.agent.source,
		task: run.task,
		assignment: run.assignment,
		description: run.description,
		exitCode: 1,
		output: "",
		stderr: error,
		truncated: false,
		durationMs: Date.now() - startTime,
		tokens: 0,
		requests: 0,
		modelOverride: run.modelOverride,
		modelRole: run.modelRole,
		error,
	};
}

/** Run `call` on `worker`; a rejection caused by the worker dying becomes `lost(reason)`. */
async function callOnWorker(
	worker: SubagentWorker,
	call: () => Promise<SingleResult>,
	lost: (reason: string) => SingleResult,
): Promise<SingleResult> {
	try {
		return await call();
	} catch (error) {
		if (worker.alive) throw error;
		return lost(workerGone(worker, worker.threadId));
	}
}

/**
 * Main thread: run the subagent of `options` where `pool` places it (see
 * {@link SubagentWorkerPool.place}): in a worker, or through `runHere` on this thread, its
 * run counted either way. For a worker, the integration options are converted synchronously
 * at placement, so a parent telemetry config captures the caller's active span.
 */
export async function runSubprocessPlaced(
	pool: SubagentWorkerPool,
	options: ExecutorOptions,
	runHere: (options: ExecutorOptions) => Promise<SingleResult>,
): Promise<SingleResult> {
	// A custom backend can close over thread-local clients and synchronous hooks.
	if (customSessionStorage(options.sessionStorage)) return runHere(options);
	const placed = pool.place();
	let request: SubagentRunRequest | undefined;
	/** The worker the run settled on; only it calls the bridged callbacks. */
	let home: SubagentWorker | undefined;
	try {
		if (placed.worker) {
			const bridged = bridgeIntegrationOptions(options);
			bridged.sessionStorage = undefined;
			// A worker's deferred cleanup arrives as an RPC import, which rejects when the link closes. Readers on this
			// thread chain capture and artifact removal on it, so it is handed on as one that only settles. The worker
			// is held until it settles: its idle shutdown would otherwise close the link mid-cleanup.
			const onCleanupDeferred = options.onCleanupDeferred;
			if (onCleanupDeferred) {
				bridged.onCleanupDeferred = completion => {
					const hold = home?.retain();
					// Main stops waiting on the cleanup at the launch deadline, so the worker is held no longer than that.
					const timer = hold ? setTimeout(hold, LAUNCH_CLEANUP_DEADLINE_MS) : undefined;
					timer?.unref?.();
					const release = () => {
						clearTimeout(timer);
						hold?.();
					};
					onCleanupDeferred(
						completion
							.catch(error => {
								logger.warn("Subagent worker deferred cleanup failed", {
									id: options.id,
									error: error instanceof Error ? error.message : String(error),
								});
							})
							.finally(release),
					);
				};
			}
			request = subagentRunRequest(bridged);
		}
	} catch (error) {
		placed.release();
		throw error;
	}
	const startTime = Date.now();
	const placement = await pool.settle(placed);
	try {
		const worker = placement.worker;
		if (!worker || !request) return await runHere(options);
		home = worker;
		return await callOnWorker(
			worker,
			() => worker.link.call("runSubprocess", request),
			error => lostRunResult(options, error, startTime),
		);
	} finally {
		placement.release();
	}
}

function followUpRun(options: FollowUpTurnOptions): LostRun {
	return {
		index: options.index ?? 0,
		id: options.id,
		agent: options.agent,
		task: options.message,
		description: options.description,
		modelRole: options.modelRole,
		parentToolCallId: options.parentToolCallId,
		detached: true,
		eventBus: options.eventBus,
		subagentEventBus: options.subagentEventBus,
	};
}

/**
 * Run a follow-up turn of `session`, a live session homed on another thread, on its home:
 * from main, the session's worker; from a worker, main (which routes on).
 */
export async function runFollowUpTurnOnHome(
	session: AgentSessionHandle,
	options: FollowUpTurnOptions,
): Promise<SingleResult> {
	if (!isMainThread()) {
		if (!mainLink) throw new Error("executor service: worker link to main is not installed");
		return mainLink.call("runFollowUpTurn", options);
	}
	if (!(session instanceof RemoteAgentSession)) {
		throw new Error(`Subagent ${options.id} has a live session of unknown origin; cannot route its follow-up turn.`);
	}
	const startTime = Date.now();
	const worker = existingSubagentWorkerPool()?.forThread(session.home);
	if (!worker?.alive) return lostRunResult(followUpRun(options), workerGone(worker, session.home), startTime);
	// A running turn occupies its worker for placement like a fresh run.
	const endRun = worker.beginRun();
	try {
		return await callOnWorker(
			worker,
			() => worker.link.call("runFollowUpTurn", options),
			error => lostRunResult(followUpRun(options), error, startTime),
		);
	} finally {
		endRun();
	}
}

/**
 * Main thread: cold-revive the agent of `spec` where `pool` places it, like a fresh spawn: in a
 * worker (returning its mirror) or through `reviveHere` on this thread. Once `wait` aborts (the
 * caller stopped waiting), the revive no longer counts on its worker, so it keeps nothing alive.
 */
export async function revivePersistedPlaced(
	pool: SubagentWorkerPool,
	spec: PersistedReviveSpec,
	expected: AgentRef,
	reviveHere: (spec: PersistedReviveSpec, expected: AgentRef) => Promise<AgentSessionHandle>,
	wait?: AbortSignal,
): Promise<AgentSessionHandle> {
	if (customSessionStorage(spec.sessionStorage)) return reviveHere(spec, expected);
	const placement = await pool.acquire();
	if (placement.worker && wait) {
		if (wait.aborted) placement.release();
		else wait.addEventListener("abort", placement.release, { once: true });
	}
	try {
		if (!placement.worker) return await reviveHere(spec, expected);
		return await placement.worker.link.call("revivePersisted", { ...spec, sessionStorage: undefined }, expected);
	} finally {
		// A worker-homed revived session's open mirror retains its worker from here on.
		wait?.removeEventListener("abort", placement.release);
		placement.release();
	}
}

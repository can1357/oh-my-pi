import { isRecord, truncate } from "@oh-my-pi/pi-utils";
import { type AsyncJob, type AsyncJobManagerApi, agentProgress } from "../async";
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { ToolSession } from "../tools";
import { ToolAbortError } from "../tools/tool-errors";
import { ToolError } from "../tools/tool-errors";
import { getAgentHandleEntrySnapshot, getAgentHandleSnapshot, retainAgentHandleJob } from "./agent-bridge";
import { withBridgeTimeoutPause } from "./bridge-timeout";
import { type CompletionAttempt, getCompletionHandle, type CompletionHandleEntry } from "./completion-bridge";
import type { JsStatusEvent } from "./js/shared/types";

/** Synthetic bridge name reserved for waiting on eval handles. */
export const EVAL_WAIT_BRIDGE_NAME = "__wait__";
/** Synthetic bridge name reserved for inspecting an eval handle. */
export const EVAL_STATUS_BRIDGE_NAME = "__status__";
/** Synthetic bridge name reserved for cancelling an eval handle. */
export const EVAL_CANCEL_BRIDGE_NAME = "__cancel__";

export type EvalHandleKind = "agent" | "completion";
export type EvalHandleState = "running" | "completed" | "failed" | "cancelled";

/** Stable process-local reference sent by eval runtimes. */
export interface EvalHandleRef {
	kind: EvalHandleKind;
	id: string;
	generation?: number;
}

/** Current or terminal state returned to an eval handle. */
export interface EvalHandleSnapshot extends EvalHandleRef {
	status: EvalHandleState;
	text?: string;
	data?: unknown;
	error?: string;
	/** True when the handle could not be resolved for this caller (missing, evicted, or foreign-owned). */
	unresolved?: boolean;
	/** Completion fallback attempts; only on `__status__` snapshots. */
	attempts?: CompletionAttempt[];
}

interface EvalHandleBridgeOptions {
	session: ToolSession;
	signal?: AbortSignal;
	emitStatus?: (event: JsStatusEvent) => void;
}

type ResolvedHandle =
	| { ref: EvalHandleRef; job: AsyncJob; manager: AsyncJobManagerApi; evictedSnapshot?: EvalHandleSnapshot }
	| { ref: EvalHandleRef; retainedAgent: EvalHandleSnapshot; retainedGeneration?: number }
	| { ref: EvalHandleRef; completion: CompletionHandleEntry };

function parseRef(value: unknown): EvalHandleRef {
	if (!isRecord(value)) throw new ToolError("handle must be an object with kind and id");
	const { kind, id, generation } = value;
	if ((kind !== "agent" && kind !== "completion") || typeof id !== "string" || id.length === 0) {
		throw new ToolError("handle must contain kind agent|completion and a non-empty id");
	}
	if (
		generation !== undefined &&
		(typeof generation !== "number" || !Number.isInteger(generation) || generation < 0)
	) {
		throw new ToolError("handle generation must be a non-negative integer");
	}
	return generation === undefined ? { kind, id } : { kind, id, generation };
}

function parseRefs(args: unknown): { items: EvalHandleRef[]; timeoutMs?: number; raiseErrors: boolean } {
	if (!isRecord(args) || !Array.isArray(args.items)) {
		throw new ToolError("wait() requires an items array");
	}
	const items = args.items.map(parseRef);
	const timeoutMs = args.timeoutMs;
	if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
		throw new ToolError("wait() timeoutMs must be a non-negative finite number");
	}
	if (args.raiseErrors !== undefined && typeof args.raiseErrors !== "boolean") {
		throw new ToolError("wait() raiseErrors must be a boolean");
	}
	return {
		items,
		...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
		raiseErrors: args.raiseErrors !== false,
	};
}

function parseSingleRef(args: unknown): EvalHandleRef {
	if (!isRecord(args)) throw new ToolError("handle request requires an item");
	return parseRef(args.item);
}

function resolveHandle(ref: EvalHandleRef, options: EvalHandleBridgeOptions): ResolvedHandle {
	const ownerId = options.session.getAgentId?.() ?? MAIN_AGENT_ID;
	if (ref.kind === "agent") {
		const manager = options.session.asyncJobManager;
		const job = manager?.getJob(ref.id);
		if (manager && job && (ref.generation === undefined || job.generation === ref.generation)) {
			if (job.ownerId !== ownerId) {
				throw new ToolError(`unknown agent handle ${ref.id}; result expired — read agent://${ref.id}`);
			}
			retainAgentHandleJob(ownerId, ref.id, manager, job);
			return { ref, job, manager };
		}
		const retained = manager ? getAgentHandleEntrySnapshot(ownerId, ref.id, manager, ref.generation) : undefined;
		if (retained) {
			return { ref, retainedAgent: retained.snapshot, retainedGeneration: retained.generation };
		}
		throw new ToolError(`unknown agent handle ${ref.id}; result expired — read agent://${ref.id}`);
	}
	const completion = getCompletionHandle(ref.id);
	if (!completion || completion.ownerId !== ownerId) {
		throw new ToolError(`unknown completion handle ${ref.id}; result expired`);
	}
	return { ref, completion };
}

export function agentSnapshot(ref: EvalHandleRef, job: AsyncJob): EvalHandleSnapshot {
	const base = { kind: ref.kind, id: ref.id };
	if (job.status === "running") return { ...base, status: "running" };
	if (job.status === "failed") {
		return { ...base, status: "failed", error: job.errorText || "Agent failed" };
	}
	if (job.status === "cancelled") {
		return { ...base, status: "cancelled", error: job.errorText || job.resultText || "Agent cancelled" };
	}

	const snapshot: EvalHandleSnapshot = { ...base, status: "completed", text: job.resultText ?? "" };
	const evalResult = job.latestDetails?.evalResult;
	if (isRecord(evalResult)) {
		if (typeof evalResult.text === "string") snapshot.text = evalResult.text;
		if (Object.hasOwn(evalResult, "data")) snapshot.data = evalResult.data;
	}
	return snapshot;
}

function completionSnapshot(ref: EvalHandleRef, entry: CompletionHandleEntry): EvalHandleSnapshot {
	const base = { kind: ref.kind, id: ref.id };
	if (!entry.settled) return { ...base, status: "running" };
	if (entry.error) {
		return {
			...base,
			status: entry.controller.signal.aborted ? "cancelled" : "failed",
			error: entry.error,
		};
	}
	const snapshot: EvalHandleSnapshot = { ...base, status: "completed", text: entry.result?.text ?? "" };
	if (entry.result && Object.hasOwn(entry.result, "data")) snapshot.data = entry.result.data;
	return snapshot;
}

function snapshot(resolved: ResolvedHandle): EvalHandleSnapshot {
	if ("job" in resolved) {
		return resolved.evictedSnapshot ? { ...resolved.evictedSnapshot } : agentSnapshot(resolved.ref, resolved.job);
	}
	if ("retainedAgent" in resolved) return { ...resolved.retainedAgent };
	return completionSnapshot(resolved.ref, resolved.completion);
}

function handlePromise(resolved: ResolvedHandle): Promise<void> {
	if ("job" in resolved) return resolved.job.promise;
	if ("retainedAgent" in resolved) return Promise.resolve();
	return resolved.completion.promise;
}

function cancelResolved(resolved: ResolvedHandle, reason?: unknown): boolean {
	if ("job" in resolved) {
		if (resolved.evictedSnapshot !== undefined || resolved.job.status !== "running") return false;
		const current = resolved.manager.getJob(resolved.job.id);
		if (!current || current.generation !== resolved.job.generation || current.ownerId !== resolved.job.ownerId) {
			return false;
		}
		return resolved.manager.cancel(resolved.job.id, { ownerId: resolved.job.ownerId });
	}
	if ("retainedAgent" in resolved) return false;
	if (resolved.completion.settled) return false;
	resolved.completion.controller.abort(reason);
	return true;
}

/**
 * Longest string an `agent` status event keeps. Eval renderers show these fields on one line
 * (a native status row stops at 200 cells, an agent tree row at 48), while the eval result
 * persists every kept event in its details.
 */
const AGENT_STATUS_STRING_MAX = 256;

/**
 * The scalar fields of a subagent progress snapshot, long strings cut. Its nested data (tool
 * data, recent tools and output) stays with the job: no eval renderer reads it, and copying it
 * into each snapshot stored the full assignment and every extracted record with the eval result.
 * `assignment` and `task` are dropped too: the row shows `taskPreview` instead.
 */
function agentStatusFields(progress: Record<string, unknown>): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(progress)) {
		if (key === "assignment" || key === "task") continue;
		if (typeof value === "string") fields[key] = truncate(value, AGENT_STATUS_STRING_MAX);
		else if (typeof value === "number" || typeof value === "boolean") fields[key] = value;
	}
	return fields;
}

function emitProgress(
	resolved: ResolvedHandle,
	emitStatus: ((event: JsStatusEvent) => void) | undefined,
	previousProgress: unknown,
): unknown {
	if (!emitStatus || !("job" in resolved)) return previousProgress;
	const id = resolved.job.agentId ?? resolved.job.id;
	const progress = agentProgress(resolved.job.latestDetails, id);
	if (!progress || progress === previousProgress) return previousProgress;
	const task = typeof progress.assignment === "string" ? progress.assignment : progress.task;
	const taskPreview = typeof task === "string" ? task.split("\n")[0]?.slice(0, 120) : undefined;
	emitStatus({
		...agentStatusFields(progress),
		op: "agent",
		id,
		taskPreview: taskPreview || undefined,
	});
	return progress;
}

/** Largest setTimeout delay before 32-bit overflow (Node/Bun warn and fire in ~1ms past this). */
const MAX_TIMER_MS = 2_147_483_647;

async function waitForSettlement(
	resolved: ResolvedHandle[],
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
): Promise<"settled" | "timeout" | "aborted"> {
	const waiting = Promise.allSettled(resolved.map(handlePromise)).then((): "settled" => "settled");
	const races: Array<Promise<"settled" | "timeout" | "aborted">> = [waiting];
	let timeout: NodeJS.Timeout | undefined;
	if (timeoutMs !== undefined) {
		const deferred = Promise.withResolvers<"timeout">();
		// setTimeout overflows past 2^31-1 ms (fires in ~1ms with a
		// TimeoutOverflowWarning): re-arm in max-size chunks (#12375).
		let remaining = timeoutMs;
		const arm = (): void => {
			timeout = setTimeout(
				() => {
					remaining -= MAX_TIMER_MS;
					if (remaining > 0) arm();
					else deferred.resolve("timeout");
				},
				Math.min(Math.max(0, remaining), MAX_TIMER_MS),
			);
			timeout.unref?.();
		};
		arm();
		races.push(deferred.promise);
	}
	let onAbort: (() => void) | undefined;
	if (signal) {
		const deferred = Promise.withResolvers<"aborted">();
		onAbort = () => deferred.resolve("aborted");
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		races.push(deferred.promise);
	}
	try {
		return await Promise.race(races);
	} finally {
		clearTimeout(timeout);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

/** Wait for agent/completion handles and consume settled agent job deliveries. */
export async function runEvalWait(
	args: unknown,
	options: EvalHandleBridgeOptions,
): Promise<{ items: EvalHandleSnapshot[]; generations?: Array<number | null> }> {
	const { items, timeoutMs, raiseErrors } = parseRefs(args);
	const ownerId = options.session.getAgentId?.() ?? MAIN_AGENT_ID;
	const resolved: Array<ResolvedHandle | undefined> = [];
	const unresolvedSnapshots = new Map<number, EvalHandleSnapshot>();
	for (let index = 0; index < items.length; index++) {
		const item = items[index]!;
		try {
			resolved.push(resolveHandle(item, options));
		} catch (error) {
			if (raiseErrors || !(error instanceof ToolError)) throw error;
			resolved.push(undefined);
			unresolvedSnapshots.set(index, { ...item, status: "failed", error: error.message, unresolved: true });
		}
	}
	const liveHandles = resolved.filter((handle): handle is ResolvedHandle => handle !== undefined);
	if (liveHandles.length === 0) {
		if (options.signal?.aborted) throw new ToolAbortError(undefined, { cause: options.signal.reason });
		return { items: items.map((_, index) => unresolvedSnapshots.get(index)!) };
	}
	// Worker job rows are snapshots: re-read each row when it settles, before
	// another handle can hold this wait open past the row's retention.
	const refresh = (handle: ResolvedHandle): void => {
		if (!("job" in handle)) return;
		const latest = handle.manager.getJob(handle.ref.id);
		if (latest && latest.generation === handle.job.generation && latest.ownerId === handle.job.ownerId) {
			handle.job = latest;
			handle.evictedSnapshot = undefined;
			return;
		}
		if (handle.job.status === "running") {
			handle.evictedSnapshot ??= getAgentHandleSnapshot(
				ownerId,
				handle.ref.id,
				handle.manager,
				handle.job.generation,
			);
		}
	};
	for (const handle of liveHandles) {
		if ("job" in handle) void handle.job.promise.then(() => refresh(handle));
	}
	const emittedProgress = new Map<string, unknown>();
	const emitLatestProgress = (handle: ResolvedHandle): void => {
		if (!options.emitStatus || !("job" in handle)) return;
		refresh(handle);
		const progress = emitProgress(handle, options.emitStatus, emittedProgress.get(handle.ref.id));
		if (progress) emittedProgress.set(handle.ref.id, progress);
	};
	return await withBridgeTimeoutPause(
		options.emitStatus,
		async () => {
			for (const handle of liveHandles) emitLatestProgress(handle);
			const interval = setInterval(() => {
				for (const handle of liveHandles) emitLatestProgress(handle);
			}, 1_000);
			interval.unref?.();
			let outcome: "settled" | "timeout" | "aborted";
			// An untimed wait keeps the eval call open until every awaited agent
			// finishes: no message to the caller lands before then.
			const awaits = (options.session.agentRegistry ?? AgentRegistry.global()).awaits;
			const releaseHolds =
				timeoutMs === undefined
					? liveHandles.flatMap(handle =>
							"job" in handle && handle.job.agentId
								? [awaits.hold(ownerId, [handle.job.agentId], { interruptible: false })]
								: [],
						)
					: [];
			try {
				outcome = await waitForSettlement(liveHandles, timeoutMs, options.signal);
			} finally {
				clearInterval(interval);
				for (const release of releaseHolds) release();
			}
			for (const handle of liveHandles) {
				refresh(handle);
				emitLatestProgress(handle);
			}
			if (outcome === "aborted") {
				for (const handle of liveHandles) cancelResolved(handle, options.signal?.reason);
				await Promise.allSettled(liveHandles.map(handlePromise));
				throw new ToolAbortError(undefined, { cause: options.signal?.reason });
			}
			const snapshots = resolved.map((handle, index) =>
				handle ? snapshot(handle) : unresolvedSnapshots.get(index)!,
			);
			const manager = options.session.asyncJobManager;
			if (manager) {
				for (const handle of liveHandles) {
					if ("job" in handle) {
						manager.consumeJobResult(handle.ref.id, {
							ownerId: handle.job.ownerId,
							generation: handle.job.generation,
						});
					} else if ("retainedAgent" in handle && handle.retainedGeneration !== undefined) {
						manager.consumeJobResult(handle.ref.id, {
							ownerId,
							generation: handle.retainedGeneration,
						});
					}
				}
			}
			if (snapshots.some(item => item.status !== "completed")) {
				const generations = resolved.map(handle =>
					handle && "job" in handle
						? handle.job.generation
						: handle && "retainedGeneration" in handle
							? (handle.retainedGeneration ?? null)
							: null,
				);
				return { items: snapshots, generations };
			}
			return { items: snapshots };
		},
		liveHandles.some(handle => "job" in handle) ? { deferExternalAbort: true } : undefined,
	);
}

/** Return one handle's current state without waiting or consuming it. */
export function runEvalStatus(args: unknown, options: EvalHandleBridgeOptions): EvalHandleSnapshot {
	const resolved = resolveHandle(parseSingleRef(args), options);
	const result = snapshot(resolved);
	if ("completion" in resolved) result.attempts = resolved.completion.attempts.map(attempt => ({ ...attempt }));
	return result;
}

/** Cancel one running eval handle owned by this session. */
export function runEvalCancel(args: unknown, options: EvalHandleBridgeOptions): { cancelled: boolean } {
	const resolved = resolveHandle(parseSingleRef(args), options);
	return { cancelled: cancelResolved(resolved, new ToolAbortError("Cancelled by eval handle")) };
}

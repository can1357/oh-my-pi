import { isRecord } from "@oh-my-pi/pi-utils";
import { captureLocalRoot, LocalProtocolHandler, readyLocalRoot, resolveLocalRoot } from "../internal-urls";
import { contextLocalProtocolOptions } from "../internal-urls/context";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import type { BackendProbeOptions } from "./probe";
import type { EvalLanguage, EvalStatusEvent } from "../tools/details/eval";
import type { EvalCellResult } from "./executor-base";
import type { FileChange } from "../tools/file-changes";

/** Per-cell execute() options. */
export interface ExecutorBackendExecOptions {
	cwd: string;
	sessionId: string;
	/** ID of the eval invocation, not the session or its reusable kernel. */
	parentToolCallId?: string;
	sessionFile: string | undefined;
	kernelOwnerId: string | undefined;
	signal?: AbortSignal;
	session: ToolSession;
	/**
	 * Runtime-work budget in milliseconds (the cell's `timeout`). Cancellation is
	 * driven entirely by `signal`, which the eval tool arms as a watchdog that
	 * pauses on bridge timeout-control status events and fires a `TimeoutError`
	 * reason only while the Python/JS runtime owns control. Backends use this
	 * value only for timeout-annotation text and as cold-start headroom; undefined
	 * disables the cell timeout. Backends MUST NOT derive a competing wall-clock timer from it.
	 */
	idleTimeoutMs?: number;
	reset: boolean;
	/** Absolute filename for file-backed cells; preserves import and traceback locations. */
	filename?: string;
	/** Explicit distribution requirements installed before executing the cell. */
	packages?: string[];
	/** Managed scratch environment by default; project mutations require explicit selection. */
	environment?: "managed" | "project";
	onChunk: (chunk: string) => void;
	/**
	 * Live status events (read/write/agent/…) delivered as they are emitted,
	 * before the cell finishes. The same events are also returned in
	 * `displayOutputs`; this channel exists so callers can stream long-running
	 * progress (e.g. `agent()` subagents) into the UI mid-execution.
	 */
	onStatus?: (event: EvalStatusEvent) => void;
	/** Each file the cell changed outside the edit tools: its own file I/O (Python), `sh()` and `write()`. */
	onFileChange?: (change: FileChange) => void;
}

/**
 * Result returned by a backend's execute(): one eval cell's output. Named for the backend contract;
 * `tools/details/eval` already uses `EvalCellResult` for transcript cells.
 */
export type ExecutorBackendResult = EvalCellResult;

/** Outcome of {@link ExecutorBackend.checkAvailability}. */
export interface BackendAvailability {
	ok: boolean;
	/** Why the backend cannot run (e.g. which interpreters failed to start); surfaced in the eval error. */
	reason?: string;
}

/** Pluggable language backend for the eval tool. */
export interface ExecutorBackend {
	readonly id: EvalLanguage;
	readonly label: string;
	/** Source language identifier passed to the syntax highlighter (e.g. "python", "javascript"). */
	readonly highlightLang: string;
	/** Cheap availability check. Used by backend resolution and bounded by the caller's probe options. */
	checkAvailability(session: ToolSession, opts?: BackendProbeOptions): Promise<BackendAvailability>;
	/** Execute one cell. Caller invokes once per cell and aggregates results. */
	execute(code: string, opts: ExecutorBackendExecOptions): Promise<ExecutorBackendResult>;
}

/**
 * Resolve the on-disk roots that the eval helpers substitute for internal-URL
 * schemes from {@link contextLocalProtocolOptions}, resolved the way the
 * protocol handlers do, so an eval `write("local://x")` and a later
 * `read local://x` agree on the location. `local://` maps to its root, which
 * also holds the session's spills (`local://<N>.log`), and waits for any
 * background artifact copy seeding that root so eval I/O sees copied files.
 * A scheme is absent when its root does not resolve (read would fail the same way).
 */
export async function resolveEvalUrlRoots(session: ToolSession): Promise<Record<string, string>> {
	const options = LocalProtocolHandler.resolveOptions({ localProtocolOptions: contextLocalProtocolOptions(session) });
	return options ? { local: await readyLocalRoot(options) } : {};
}

/** Synthetic bridge name that awaits readiness for an internal-URL root only when a cell reads or writes it. */
export const EVAL_URL_ROOT_BRIDGE_NAME = "__url_root__";

export type EvalUrlRootWaiter = (scheme: string, signal?: AbortSignal) => Promise<string>;

export interface PreparedEvalUrlRoots {
	/** Immediately resolved on-disk roots, keyed by scheme. */
	localRoots: Record<string, string>;
	/** Schemes whose helper `read()`/`write()` must await {@link awaitUrlRoot} before touching disk. */
	pendingUrlRoots?: readonly string[];
	/** Settles with the ready root captured when the cell started, observing `signal` while waiting. */
	awaitUrlRoot?: EvalUrlRootWaiter;
}

async function raceAbort(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	if (!signal) {
		await promise;
		return;
	}
	signal.throwIfAborted();
	const { promise: aborted, reject } = Promise.withResolvers<never>();
	const onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		await Promise.race([promise, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/**
 * Capture the session's internal-URL roots synchronously at cell start without waiting on a pending
 * artifact copy, so unrelated cells (`1 + 1`, plain file I/O) run immediately and never fail on a
 * broken `local://` hook while helper `local://` I/O awaits the captured copy inside the cell's abort scope.
 */
export function prepareEvalUrlRoots(session: ToolSession): PreparedEvalUrlRoots {
	const options = LocalProtocolHandler.resolveOptions({ localProtocolOptions: contextLocalProtocolOptions(session) });
	if (!options) return { localRoots: {} };
	if (!options.ready && !options.capture) {
		try {
			return { localRoots: { local: resolveLocalRoot(options) } };
		} catch (error) {
			return {
				localRoots: {},
				pendingUrlRoots: ["local"],
				awaitUrlRoot: () => Promise.reject(error),
			};
		}
	}
	try {
		const captured = captureLocalRoot(options);
		// Skip the `__url_root__` gate when no copy is pending so interrupted-cell `finally:` writes reach `__write__`.
		if (Bun.peek.status(captured.done) === "fulfilled") {
			return { localRoots: { local: captured.root } };
		}
		return {
			localRoots: { local: captured.root },
			pendingUrlRoots: ["local"],
			awaitUrlRoot: async (scheme, signal) => {
				if (scheme !== "local") throw new ToolError(`Unsupported internal-URL root scheme: ${scheme}`);
				await raceAbort(captured.done, signal);
				return captured.root;
			},
		};
	} catch (error) {
		return {
			localRoots: {},
			pendingUrlRoots: ["local"],
			awaitUrlRoot: () => Promise.reject(error),
		};
	}
}

/** Host bridge handler for {@link EVAL_URL_ROOT_BRIDGE_NAME}. */
export async function runEvalUrlRoot(
	args: unknown,
	options: { session: ToolSession; signal?: AbortSignal; awaitUrlRoot?: EvalUrlRootWaiter },
): Promise<string> {
	if (!isRecord(args) || typeof args.scheme !== "string" || !args.scheme) {
		throw new ToolError("Invalid internal-URL root request");
	}
	const scheme = args.scheme.toLowerCase();
	const waiter = options.awaitUrlRoot ?? prepareEvalUrlRoots(options.session).awaitUrlRoot;
	if (waiter) return await waiter(scheme, options.signal);
	const roots = await resolveEvalUrlRoots(options.session);
	const root = roots[scheme];
	if (!root) throw new ToolError(`No session - ${scheme}:// unavailable`);
	return root;
}

import * as fs from "node:fs";
import { sessionSandboxWritableRoots } from "../../internal-urls/context";
import * as path from "node:path";

import { getProjectDir, isRecord, logger, Snowflake } from "@oh-my-pi/pi-utils";
import type { ArtifactAllocator } from "../../tools/streaming-output";
import type { Settings } from "../../config/settings";
import type { ToolSession } from "../../tools";
import { SandboxRuntime } from "../../sandbox/runtime";
import { formatTimeoutNotice } from "../../tools/details/bash";
import {
	abortReasonError,
	buildManagedKernelEnv,
	buildManagedKernelEnvPatch,
	createCancelledKernelResult,
	type DisposeByOwnerOptions,
	EvalKernelNotRunningError,
	type EvalCellResult,
	executeWithKernelBase,
	getExecutionDeadlineMs,
	getRemainingTimeoutMs,
	isCancellationError,
	isTimedOutCancellation,
	waitForPromiseWithCancellation,
} from "../executor-base";
import type { JsStatusEvent } from "../js/shared/types";
import { getEnabledEvalPreludes } from "../preludes";
import { updateEvalState } from "../state";
import { evalSandboxFingerprint } from "../kernel-base";
import { type EvalToolDescriptor, type EvalToolInvokeResult, parseEvalToolDescriptors } from "../types";
import {
	createKernelSessionRegistry,
	formatSessionKernelTimeoutAnnotation,
	type KernelSession,
	type KernelSessionRegistryContext,
	normalizeKernelSessionCwd,
	requireRemainingKernelTimeoutMs,
} from "../kernel-session-registry";
import {
	checkPythonKernelAvailability,
	type KernelExecuteOptions,
	type KernelExecuteResult,
	type KernelShutdownResult,
	PythonKernel,
	type PythonPreludeSource,
} from "./kernel";
import { type CellTouchLog, openCellTouchLog } from "../touch-log";
import type { FileChange } from "../../tools/file-changes";
import { envPassthroughKey, resolveExplicitPythonRuntime } from "./runtime";
import { ensurePyToolBridge, registerPyToolBridge } from "./tool-bridge";

export type PythonKernelMode = "session" | "per-call";

/** Raw request sent to a retained Python kernel's tool registry. */
export type PythonToolRequest =
	| { op: "describe"; names: string[] }
	| { op: "call"; name: string; args: Record<string, unknown> };

/** Session identity and bridge context for invoking a retained Python tool. */
export interface PythonToolInvokeOptions {
	cwd: string;
	sessionId: string;
	interpreter?: string;
	kernelOwnerId?: string;
	toolSession: ToolSession;
	parentToolCallId?: string;
	signal?: AbortSignal;
}

export interface PythonExecutorOptions {
	/** Working directory for command execution */
	cwd?: string;
	/** Source filename for file-backed execution and tracebacks. */
	filename?: string;
	/** Timeout in milliseconds */
	timeoutMs?: number;
	/** Absolute wall-clock deadline in milliseconds since epoch */
	deadlineMs?: number;
	/**
	 * Runtime-work budget (ms). Used only for timeout-annotation text when the
	 * caller drives cancellation via the eval watchdog `signal` instead of a
	 * wall-clock `deadlineMs`/`timeoutMs`. Does not arm a timer.
	 */
	idleTimeoutMs?: number;
	/** Callback for streaming output chunks (already sanitized) */
	onChunk?: (chunk: string) => Promise<void> | void;
	/** AbortSignal for cancellation */
	signal?: AbortSignal;
	/** Session identifier for kernel reuse */
	sessionId?: string;
	/** Logical owner identifier for retained kernel cleanup */
	kernelOwnerId?: string;
	/** Kernel mode (session reuse vs per-call) */
	kernelMode?: PythonKernelMode;
	/**
	 * Explicit interpreter path (`python.interpreter` resolved from the
	 * session's settings). Skips automatic runtime discovery when set.
	 */
	interpreter?: string;
	/** The calling session's settings (`eval.envPassthrough.*`, shell env); process settings when absent. */
	settings?: Settings;
	/** Restart the kernel before executing */
	reset?: boolean;
	/** Session file path for accessing task outputs */
	sessionFile?: string;
	/**
	 * Effective artifacts directory for the current session. Subagents share
	 * the parent's directory, so this can differ from `sessionFile`'s sibling
	 * dir. When present, exported to the kernel as `PI_ARTIFACTS_DIR` and
	 * preferred over `PI_SESSION_FILE`-derived paths.
	 */
	artifactsDir?: string;
	/** Claims the spill file for output that overflows the inline view. */
	allocateArtifact?: ArtifactAllocator;
	/**
	 * On-disk roots the prelude helpers (`read`/`write`) substitute for
	 * internal-URL schemes (e.g. `{ local: "/…/artifacts/local" }`). Exported to
	 * the kernel as `PI_EVAL_LOCAL_ROOTS` (JSON) so `write("local://x")` lands
	 * where `read local://x` resolves instead of a literal `local:/` directory.
	 */
	localRoots?: Record<string, string>;
	/**
	 * ToolSession used to resolve host-side `tool.<name>(args)` calls made from
	 * the Python prelude's bridge proxy. When omitted, the bridge env vars are
	 * not injected and any `tool.foo(...)` raises in Python.
	 */
	toolSession?: ToolSession;
	parentToolCallId?: string;
	/** Callback for status events emitted by tool bridge invocations. */
	emitStatus?: (event: JsStatusEvent) => void;
	/**
	 * Live status events streamed as they are emitted (both host-side bridge
	 * helpers like `agent()` and kernel-side `log`/`phase`). Mirrors
	 * what lands in `displayOutputs` so callers can render progress before the
	 * cell finishes.
	 */
	onStatus?: (event: JsStatusEvent) => void;
	/** Shows the user `out://` replies of the cell's bridged tool calls; absent, those calls are refused. */
	onReply?: (text: string) => void;
	/** Each file the cell changed: its own file I/O and Python it started, `sh()` and `write()`. */
	onFileChange?: (change: FileChange) => void;
	/** @internal Bridge session id, set by `executePython` before delegating. */
	bridgeSessionId?: string;
	/** @internal Bridge endpoint info, set by `executePython` before delegating. */
	bridge?: { url: string; token: string };
	/** @internal Host collector and writer route for this Python cell. */
	touchLog?: CellTouchLog;
}

export interface PythonKernelExecutor {
	/** Sandbox policy fingerprint a contained kernel runs under; `undefined` when uncontained. */
	readonly sandbox?: string;
	execute: (code: string, options?: KernelExecuteOptions) => Promise<KernelExecuteResult>;
	syncPreludes?: (
		preludes: readonly PythonPreludeSource[],
		signal: AbortSignal | undefined,
		timeoutMs: number,
	) => Promise<void>;
}

export interface PythonResult extends EvalCellResult {
	/** Whether stdin was requested */
	stdinRequested: boolean;
}

// ---------------------------------------------------------------------------
// Session bookkeeping
//
// One PythonKernel subprocess per (session id, cwd, interpreter) tuple. The
// runner mutates process-global cwd/sys.path during execution, so cross-directory
// work must never share a live kernel. Multiple agent owners can still register against
// the same tuple; the kernel stays alive until the last owner detaches.
// ---------------------------------------------------------------------------

interface SessionKernelReplacement {
	generation: number;
	deadlineMs?: number;
	promise: Promise<PythonKernel>;
}

interface PythonSession extends KernelSession<PythonKernel> {
	generation: number;
	replacement?: SessionKernelReplacement;
	/** Tool sessions told this session's kernels are alive; each kernel death is reported to all of them. */
	stateSessions: Set<ToolSession>;
	/** Kernel whose death is already wired to `stateSessions`. */
	watchedKernel?: PythonKernel;
}

/**
 * Reports a retained kernel as alive in the eval state registry, so the
 * host-registry reminder lists it, and reports its death once it exits or
 * shuts down (crash, timeout kill, reset, or owner disposal).
 */
function reportKernelAlive(session: PythonSession, kernel: PythonKernel, toolSession: ToolSession | undefined): void {
	if (!toolSession) return;
	session.stateSessions.add(toolSession);
	if (session.watchedKernel !== kernel) {
		session.watchedKernel = kernel;
		void kernel.whenDead().then(() => {
			for (const stateSession of session.stateSessions) {
				updateEvalState(stateSession, { language: "python", kernelId: kernel.id, alive: false });
			}
		});
	}
	updateEvalState(toolSession, {
		language: "python",
		kernelId: kernel.id,
		alive: true,
		interpreter: kernel.pythonPath,
	});
}

function normalizeExplicitInterpreter(cwd: string, interpreter: string | undefined): string {
	if (interpreter === undefined) return "";
	const resolved = resolveExplicitPythonRuntime(interpreter, cwd, {}).pythonPath;
	try {
		return fs.realpathSync.native(resolved);
	} catch {
		return resolved;
	}
}

// ---------------------------------------------------------------------------
// Cancellation plumbing
// ---------------------------------------------------------------------------

class PythonExecutionCancelledError extends Error {
	readonly timedOut: boolean;

	constructor(timedOut: boolean) {
		super(timedOut ? "Command timed out" : "Command aborted");
		this.name = "PythonExecutionCancelledError";
		this.timedOut = timedOut;
	}
}

function requireRemainingTimeoutMs(deadlineMs?: number): number | undefined {
	return requireRemainingKernelTimeoutMs(deadlineMs, PythonExecutionCancelledError);
}

// ---------------------------------------------------------------------------
// Result formatting
// ---------------------------------------------------------------------------

const formatTimeoutAnnotation = formatTimeoutNotice;

const formatKernelTimeoutAnnotation = formatSessionKernelTimeoutAnnotation;

// ---------------------------------------------------------------------------
// Kernel start helpers
// ---------------------------------------------------------------------------

/** The `eval.envPassthrough.*` environment each kernel started with, for kernels started with session settings. */
const kernelEnvKeys = new WeakMap<PythonKernel, string>();

async function startKernel(cwd: string, options: PythonExecutorOptions): Promise<PythonKernel> {
	requireRemainingTimeoutMs(options.deadlineMs);
	const startOptions = {
		cwd,
		env: buildManagedKernelEnv(options),
		signal: options.signal,
		deadlineMs: options.deadlineMs,
		interpreter: options.interpreter,
		settings: options.settings,
		sessionId: options.toolSession?.getSessionId?.() ?? undefined,
	};
	// Containment ruled out by configuration: start exactly as without the sandbox, no extra await.
	const pendingFingerprint = evalSandboxFingerprint(cwd);
	let kernel: PythonKernel;
	if (pendingFingerprint === undefined || (await pendingFingerprint) === undefined) {
		kernel = await PythonKernel.start(startOptions);
	} else {
		// A contained kernel's `write()` helpers target the session's `local://` root: keep it writable,
		// and give it the bridge it can reach (tool calls outside a run read the start env).
		const bridge = await containedKernelBridge(options.bridge, cwd);
		kernel = await PythonKernel.start({
			...startOptions,
			env: buildManagedKernelEnv({ ...options, bridge }),
			sandboxExtraWrite: sessionSandboxWritableRoots(options.toolSession),
		});
	}
	if (options.settings) kernelEnvKeys.set(kernel, envPassthroughKey(options.settings));
	return kernel;
}

async function replaceSessionKernel(
	session: PythonSession,
	cwd: string,
	options: PythonExecutorOptions,
	context: KernelSessionRegistryContext<PythonKernel, PythonExecutorOptions, PythonSession>,
): Promise<PythonKernel> {
	const kernel = session.kernel;
	const generation = session.generation;
	const inFlight = session.replacement;
	if (inFlight?.generation === generation) {
		if (
			inFlight.deadlineMs !== undefined &&
			(options.deadlineMs === undefined || options.deadlineMs > inFlight.deadlineMs)
		) {
			inFlight.deadlineMs = options.deadlineMs;
		}
		return await waitForPromiseWithCancellation(inFlight.promise, options, PythonExecutionCancelledError);
	}
	if (
		context.sessions.get(session.sessionKey) !== session ||
		session.generation !== generation ||
		session.kernel !== kernel
	) {
		throw new PythonExecutionCancelledError(false);
	}

	const deferred = Promise.withResolvers<PythonKernel>();
	const replacement: SessionKernelReplacement = {
		generation,
		deadlineMs: options.deadlineMs,
		promise: deferred.promise,
	};
	session.replacement = replacement;
	void (async () => {
		try {
			const remaining = getRemainingTimeoutMs(options.deadlineMs);
			await kernel
				.shutdown(remaining !== undefined ? { timeoutMs: Math.max(0, remaining) } : undefined)
				.catch(() => undefined);
			if (replacement.deadlineMs !== undefined && replacement.deadlineMs <= Date.now()) {
				throw new PythonExecutionCancelledError(true);
			}
			if (
				context.sessions.get(session.sessionKey) !== session ||
				session.generation !== generation ||
				session.kernel !== kernel
			) {
				throw new PythonExecutionCancelledError(false);
			}
			const next = await startKernel(cwd, {
				...options,
				signal: undefined,
				deadlineMs: undefined,
			});
			if (
				context.sessions.get(session.sessionKey) !== session ||
				session.generation !== generation ||
				session.kernel !== kernel
			) {
				await next.shutdown().catch(() => undefined);
				throw new PythonExecutionCancelledError(false);
			}
			session.kernel = next;
			session.generation += 1;
			deferred.resolve(next);
		} catch (err) {
			deferred.reject(err);
		} finally {
			if (session.replacement === replacement) session.replacement = undefined;
		}
	})();
	return await waitForPromiseWithCancellation(deferred.promise, options, PythonExecutionCancelledError);
}

async function shutdownInvalidatedSession(session: PythonSession): Promise<KernelShutdownResult> {
	const replacement = session.replacement;
	if (replacement) await replacement.promise.catch(() => undefined);
	return await session.kernel.shutdown();
}

async function acquireLiveSessionKernel(
	session: PythonSession,
	cwd: string,
	options: PythonExecutorOptions,
	context: KernelSessionRegistryContext<PythonKernel, PythonExecutorOptions, PythonSession>,
): Promise<PythonKernel> {
	while (context.sessions.get(session.sessionKey) === session) {
		// A kernel started under another sandbox policy (or uncontained) is replaced like a dead one.
		// The policy is resolved before the liveness check so that check is not stale across an
		// await; when configuration rules containment out there is no await at all.
		const pendingFingerprint = evalSandboxFingerprint(cwd);
		const fingerprint = pendingFingerprint === undefined ? undefined : await pendingFingerprint;
		const kernel = session.kernel;
		// The environment is fixed at kernel start: a retained kernel started under other
		// `eval.envPassthrough.*` values is restarted, so added variables appear and removed ones go.
		const startedEnv = kernelEnvKeys.get(kernel);
		const stale =
			startedEnv !== undefined &&
			options.settings !== undefined &&
			startedEnv !== envPassthroughKey(options.settings);
		if (kernel.isAlive() && !stale && kernel.sandbox === fingerprint) {
			reportKernelAlive(session, kernel, options.toolSession);
			return kernel;
		}
		await context.replaceSessionKernel(session, cwd, options);
	}
	throw new PythonExecutionCancelledError(false);
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

function pythonPreludeSources(session: ToolSession | undefined): PythonPreludeSource[] {
	const definitions = getEnabledEvalPreludes(session?.getEvalPreludes?.() ?? []);
	return definitions.flatMap(definition =>
		definition.python.trim().length === 0
			? []
			: [{ name: definition.name, exports: [...definition.exports], source: definition.python }],
	);
}

async function executeWithKernel(
	kernel: PythonKernelExecutor,
	code: string,
	options: PythonExecutorOptions | undefined,
): Promise<PythonResult> {
	// A contained kernel reaches the Unix-socket bridge; an uncontained one keeps its bridge, unawaited.
	if (kernel.sandbox !== undefined) {
		const cwd = normalizeKernelSessionCwd(options?.cwd ?? getProjectDir());
		const bridge = await containedKernelBridge(options?.bridge, cwd);
		if (bridge !== options?.bridge) options = { ...options, bridge };
	}
	const remainingMs = getRemainingTimeoutMs(options?.deadlineMs);
	await kernel.syncPreludes?.(
		pythonPreludeSources(options?.toolSession),
		options?.signal,
		Math.max(1, remainingMs ?? 10_000),
	);
	return executeWithKernelBase<PythonExecutorOptions>({
		kernel,
		code,
		options,
		runIdPrefix: "py",
		errorLogLabel: "Python",
		cancelledErrorClass: PythonExecutionCancelledError,
		buildKernelEnvPatch: buildManagedKernelEnvPatch,
		formatKernelTimeoutAnnotation,
		formatTimeoutAnnotation,
	});
}

async function ensureKernelAvailable(cwd: string, options: PythonExecutorOptions): Promise<void> {
	const availability = await waitForPromiseWithCancellation(
		checkPythonKernelAvailability(cwd, options.interpreter, { settings: options.settings }),
		options,
		PythonExecutionCancelledError,
	);
	if (!availability.ok) {
		throw new Error(availability.reason ?? "Python kernel unavailable");
	}
}

async function ensureToolBridge(options: PythonExecutorOptions): Promise<void> {
	if (!options.toolSession || options.bridge) return;
	try {
		options.bridge = await ensurePyToolBridge();
	} catch (err) {
		logger.warn("Failed to start Python tool bridge", {
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

/**
 * The bridge a sandbox-contained kernel can reach. On POSIX it cannot reach host loopback, so it
 * gets a Unix-socket bridge inside the private temp dir of the sandbox runtime for `cwd` (the
 * kernel's writable root) instead of the TCP one `ensureToolBridge` set up. Callers consult it
 * only for contained kernels, so an uncontained run takes no extra await.
 */
async function containedKernelBridge(
	bridge: PythonExecutorOptions["bridge"],
	cwd: string,
): Promise<PythonExecutorOptions["bridge"]> {
	if (!bridge || process.platform === "win32") return bridge;
	const runtime = await SandboxRuntime.for(cwd);
	return await ensurePyToolBridge(runtime.tempDir());
}

async function executePerCall(code: string, cwd: string, options: PythonExecutorOptions): Promise<PythonResult> {
	if (options.bridge && !options.bridgeSessionId) {
		options.bridgeSessionId = `py-bridge:${crypto.randomUUID()}`;
	}
	const kernel = await startKernel(cwd, options);
	try {
		return await executeWithKernel(kernel, code, { ...options, cwd });
	} finally {
		await kernel.shutdown().catch(() => undefined);
	}
}

const sessionRegistry = createKernelSessionRegistry<PythonKernel, PythonExecutorOptions, PythonResult, PythonSession>({
	languageLabel: "Python",
	cancelledErrorClass: PythonExecutionCancelledError,
	buildSessionKey: (sessionId, cwd, options) => {
		const normalizedCwd = normalizeKernelSessionCwd(cwd);
		return `${sessionId}\0${normalizedCwd}\0${normalizeExplicitInterpreter(normalizedCwd, options.interpreter)}`;
	},
	createSession: session => ({ ...session, generation: 0, stateSessions: new Set() }),
	startKernel,
	executeWithKernel: async (kernel, code, options) => {
		const result = await executeWithKernel(kernel, code, options);
		// A file-backed cell that completed in a retained kernel loaded that script's definitions.
		if (
			options.toolSession &&
			options.filename &&
			path.isAbsolute(options.filename) &&
			result.exitCode === 0 &&
			kernel.isAlive()
		) {
			updateEvalState(options.toolSession, {
				language: "python",
				kernelId: kernel.id,
				alive: true,
				interpreter: kernel.pythonPath,
				loadedPath: options.filename,
			});
		}
		return result;
	},
	replaceSessionKernel,
	acquireLiveSessionKernel,
	invalidateSession: session => {
		session.generation += 1;
	},
	shutdownSession: session => shutdownInvalidatedSession(session),
	validateKernel: (session, kernel) => session.kernel === kernel,
});

interface PythonToolRequestOutcome {
	execution: KernelExecuteResult;
	envelope: unknown;
}

/** Why a tool request produced no usable reply, or `undefined` when it completed. */
function pythonToolFailure(execution: KernelExecuteResult, signal: AbortSignal | undefined): string | undefined {
	if (execution.status === "error") {
		const error = execution.error;
		return error?.value || error?.name || "Python tool request failed";
	}
	// The caller's abort settles the request without waiting for the runner's reply.
	if (execution.cancelled) {
		if (execution.timedOut) return "Python tool request timed out";
		return abortReasonError(signal?.reason, "Python tool request was cancelled").message;
	}
	return undefined;
}

async function invokePythonToolRequest(
	request: PythonToolRequest,
	options: PythonToolInvokeOptions,
): Promise<PythonToolRequestOutcome> {
	const cwd = normalizeKernelSessionCwd(options.cwd);
	const kernel = sessionRegistry.peekLiveKernel(cwd, {
		cwd,
		sessionId: options.sessionId,
		interpreter: options.interpreter,
		kernelOwnerId: options.kernelOwnerId,
	});
	if (!kernel) throw new EvalKernelNotRunningError("Python");
	const pendingFingerprint = evalSandboxFingerprint(cwd);
	const fingerprint = pendingFingerprint === undefined ? undefined : await pendingFingerprint;
	if (kernel.sandbox !== fingerprint) throw new EvalKernelNotRunningError("Python");

	const bridgeOptions: PythonExecutorOptions = {
		cwd,
		sessionId: options.sessionId,
		interpreter: options.interpreter,
		kernelOwnerId: options.kernelOwnerId,
		toolSession: options.toolSession,
		signal: options.signal,
	};
	await ensureToolBridge(bridgeOptions);
	if (kernel.sandbox !== undefined) await containedKernelBridge(bridgeOptions.bridge, cwd);

	const runId = Snowflake.next();
	const unregister = registerPyToolBridge(options.sessionId, runId, {
		toolSession: options.toolSession,
		parentToolCallId: options.parentToolCallId,
		signal: options.signal,
		emitStatus: undefined,
	});
	try {
		const execution = await kernel.invokeTool(request, { id: runId, signal: options.signal });
		return { execution, envelope: execution.reply };
	} finally {
		unregister();
	}
}

/** Describe named tools defined in a retained Python kernel. */
export async function describePythonTools(
	names: string[],
	options: PythonToolInvokeOptions,
): Promise<{ tools: EvalToolDescriptor[]; missing: string[] }> {
	const { execution, envelope } = await invokePythonToolRequest({ op: "describe", names }, options);
	const failure = pythonToolFailure(execution, options.signal);
	if (failure) throw new Error(failure);
	if (!isRecord(envelope) || envelope.ok !== true) {
		throw new Error("Python tool describe request returned an invalid response");
	}

	return parseEvalToolDescriptors(envelope, "python");
}

/** Invoke a named tool defined in a retained Python kernel. */
export async function callPythonTool(
	name: string,
	args: Record<string, unknown>,
	options: PythonToolInvokeOptions,
): Promise<EvalToolInvokeResult> {
	const { execution, envelope } = await invokePythonToolRequest({ op: "call", name, args }, options);
	const failure = pythonToolFailure(execution, options.signal);
	if (failure) return { ok: false, error: failure };
	if (!isRecord(envelope) || envelope.ok !== true || !("value" in envelope)) {
		return { ok: false, error: "Python tool call returned an invalid response" };
	}
	return { ok: true, value: envelope.value };
}

/** Live retained kernels `ownerId` holds; the session's {@link PythonMemoryGuard} watches them. */
export function livePythonKernelsOwnedBy(ownerId: string): PythonKernel[] {
	return sessionRegistry.liveKernelsOwnedBy(ownerId);
}

export async function disposeAllKernelSessions(): Promise<void> {
	await sessionRegistry.disposeAll();
}

export async function disposeKernelSessionsByOwner(ownerId: string, options?: DisposeByOwnerOptions): Promise<void> {
	await sessionRegistry.disposeByOwner(ownerId, options);
}

export async function executePythonWithKernel(
	kernel: PythonKernelExecutor,
	code: string,
	options?: PythonExecutorOptions,
): Promise<PythonResult> {
	return await executeWithKernel(kernel, code, options);
}

export async function executePython(code: string, options?: PythonExecutorOptions): Promise<PythonResult> {
	const cwd = normalizeKernelSessionCwd(options?.cwd ?? getProjectDir());
	const deadlineMs = getExecutionDeadlineMs(options);
	// What the cell's Python writes is recorded as the agent's edits.
	const touchLog = await openCellTouchLog(options?.toolSession, cwd, options?.onFileChange, options?.parentToolCallId);
	const executionOptions: PythonExecutorOptions = {
		...options,
		cwd,
		deadlineMs,
		touchLog,
	};

	try {
		requireRemainingTimeoutMs(deadlineMs);
		if (executionOptions.signal?.aborted) {
			throw new PythonExecutionCancelledError(
				isTimedOutCancellation(
					executionOptions.signal.reason,
					PythonExecutionCancelledError,
					executionOptions.signal,
				),
			);
		}
		await ensureKernelAvailable(cwd, executionOptions);
		await ensureToolBridge(executionOptions);

		const kernelMode = executionOptions.kernelMode ?? "session";
		if (kernelMode === "per-call") {
			return await executePerCall(code, cwd, executionOptions);
		}
		return await sessionRegistry.executeOnSession(code, cwd, executionOptions);
	} catch (err) {
		// Only a cancellation someone asked for is reported as one; any other
		// failure, whatever its name, reaches the caller with its text.
		const request = { signal: executionOptions.signal, deadlineMs };
		if (isCancellationError(err, PythonExecutionCancelledError, request)) {
			const timedOut = isTimedOutCancellation(err, PythonExecutionCancelledError, request.signal, deadlineMs);
			return createCancelledKernelResult(timedOut ? `[${formatTimeoutAnnotation(executionOptions.timeoutMs)}]` : "");
		}
		throw err;
	} finally {
		await touchLog?.record();
	}
}

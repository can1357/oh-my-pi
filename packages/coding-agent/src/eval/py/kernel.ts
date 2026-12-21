/**
 * Subprocess-backed Python runner.
 *
 * Speaks NDJSON with `runner.py` over stdin/stdout. One subprocess per kernel
 * instance; sessions reuse a single subprocess across executions. Cancellation
 * writes `{"type":"interrupt","id":…}` naming the execution, then interrupts
 * that cell with a `KeyboardInterrupt`: `kill("SIGINT")` on POSIX, a named
 * event on Windows (see `windows-interrupt.ts`). Shutdown writes
 * `{"type":"exit"}` and escalates to SIGTERM/SIGKILL on timeout.
 */
import * as path from "node:path";
import type { Subprocess } from "bun";
import {
	$env,
	$flag,
	getSafeProjectCwd,
	isBunTestRuntime,
	isRecord,
	logger,
	raiseOomScore,
	Snowflake,
} from "@oh-my-pi/pi-utils";
import { Settings } from "../../config/settings";
import { registerOnBoard } from "../../daemon/client";
import {
	BaseKernel,
	getRemainingTimeMs,
	isTimeoutReason,
	type KernelExecuteOptions,
	type KernelExecuteResult,
	type KernelStartOptions,
} from "../kernel-base";
import { type BackendProbeOptions, probeCandidates } from "../probe";
import { stageRunnerScript } from "../runner-cache";
import { indexPreludeSnippets, samePreludeSnippet } from "../prelude-sync";
import { PYTHON_PRELUDE } from "./prelude";
import RUNNER_SCRIPT from "./runner.py" with { type: "text" };
import { touchHookEnv } from "../touch-hook/env";
import { touchHookDir } from "../touch-hook/stage";
import {
	enumeratePythonRuntimes,
	envPassthroughKey,
	type PythonRuntime,
	resolveExplicitPythonRuntime,
	resolvePythonRuntime,
	settingsPythonEnv,
} from "./runtime";
import { hostHasInheritableConsole, shouldDetachKernel, shouldHideKernelWindow } from "./spawn-options";
import type { PythonToolRequest } from "./executor";
import { PYTHON_INTERRUPT_EVENT_ENV, WindowsInterruptEvent } from "./windows-interrupt";

export type {
	KernelExecuteOptions,
	KernelExecuteResult,
	KernelRuntimeEnv,
	KernelShutdownOptions,
	KernelShutdownResult,
} from "../kernel-base";

const TRACE_IPC = $flag("PI_PYTHON_IPC_TRACE");

const SHUTDOWN_GRACE_MS = 1_000;
const STARTUP_TIMEOUT_MS = 10_000;
// How long to wait after SIGINT for the runner to emit `done`. If the cell is
// stuck in code that ignores Python signals (e.g. a C extension holding the
// GIL), we escalate to a full subprocess shutdown so the host queue unblocks
// instead of hanging the session forever. The grace window is intentionally
// generous: a clean interrupt is far preferable to losing the persistent
// kernel's state, so we only kill as a last-resort recovery path.
const INTERRUPT_ESCALATION_MS = 5_000;
/** Bounds interrupt escalation plus the three shutdown grace windows before ACP abandons a session. */
export const PYTHON_KERNEL_CANCEL_BUDGET_MS = INTERRUPT_ESCALATION_MS + 3 * SHUTDOWN_GRACE_MS;
/** Why {@link PythonKernel.invokeTool} refuses a tool request behind a running cell on Windows. */
const WINDOWS_BUSY_KERNEL_TOOL_ERROR =
	"Python kernel-defined tools cannot be served while a Python cell is running on Windows: the kernel reads requests only between cells. Pass `tools` from the model-facing `task` tool instead of from a cell, and do not `wait()` in a cell on subagents that call Python kernel tools.";

const PYTHON_RESERVED_PRELUDE_EXPORTS: Record<string, true> = {
	__omp_tools__: true,
	_omp_prelude: true,
	AgentHandle: true,
	CompletionHandle: true,
	JudgmentBatch: true,
	JudgmentItem: true,
	WorkPool: true,
	agent: true,
	budget: true,
	completion: true,
	env: true,
	functions: true,
	judge: true,
	judge_batch: true,
	log: true,
	output: true,
	phase: true,
	read: true,
	tool: true,
	wait: true,
	workpool: true,
	write: true,
};

export interface PythonKernelAvailability {
	ok: boolean;
	pythonPath?: string;
	reason?: string;
	/** The probed-working runtime, when one was found. */
	runtime?: PythonRuntime;
	/** Cancellation or an exhausted probe budget does not establish runtime unavailability. */
	transient?: boolean;
}

export interface PythonPreludeSource {
	name: string;
	exports: string[];
	source: string;
}

// Retain definitive results for synchronous capability advertisement. Execution
// reuses only successes: failed probes are retried on an explicit invocation, so
// installing Python mid-session remains discoverable without restarting.
const availabilityCache = new Map<string, PythonKernelAvailability>();

function availabilityKey(cwd: string, interpreter: string | undefined, settings: Settings): string {
	return [
		path.resolve(cwd),
		interpreter ?? "",
		envPassthroughKey(settings),
		$env.PATH,
		$env.PROTO_HOME,
		$env.VIRTUAL_ENV,
		$env.CONDA_PREFIX,
		$env.HOME,
		$env.PYTHONPATH,
		$env.LD_LIBRARY_PATH,
	].join("\0");
}

/** Read the last definitive probe without spawning or awaiting interpreter discovery. */
export function getCachedPythonKernelAvailability(
	cwd: string,
	interpreter: string | undefined,
	settings: Settings,
): PythonKernelAvailability | undefined {
	return availabilityCache.get(availabilityKey(cwd, interpreter, settings));
}

export interface PythonKernelAvailabilityOptions extends BackendProbeOptions {
	forceProbe?: boolean;
	/** The calling session's settings (`eval.envPassthrough.*`, shell env); process settings when absent. */
	settings?: Settings;
}

export async function checkPythonKernelAvailability(
	cwd: string,
	interpreter?: string,
	options?: PythonKernelAvailabilityOptions,
): Promise<PythonKernelAvailability> {
	if (!options?.forceProbe && (isBunTestRuntime() || $flag("PI_PYTHON_SKIP_CHECK"))) {
		return { ok: true };
	}
	const settings = options?.settings ?? (await Settings.init());
	const resolvedCwd = path.resolve(cwd);
	const key = availabilityKey(resolvedCwd, interpreter, settings);
	const cached = availabilityCache.get(key);
	if (!options?.forceProbe && cached?.ok) return cached;
	// Probe controls belong to one caller. Do not share an in-flight promise:
	// aborting one eval must not cancel a concurrent session's availability check.
	const result = await probePythonKernelAvailability(resolvedCwd, interpreter, settings, options);
	if (!result.transient && !options?.signal?.aborted) availabilityCache.set(key, result);
	return result;
}

/** Minimum interpreter version: the runner is UTF-8 source and the prelude uses `asyncio.to_thread`. */
const MIN_PYTHON_MINOR = 9;
const TOO_OLD_EXIT_BASE = 200;
/** Exits 0 on Python 3.9+, otherwise `200 + 10*major + minor` so the host can name the rejected version. */
const PYTHON_VERSION_PROBE = `import sys;v=sys.version_info;sys.exit(0 if v>=(3,${MIN_PYTHON_MINOR}) else ${TOO_OLD_EXIT_BASE}+min(v[0],3)*10+min(v[1],9))`;

function describePythonProbeExit(exitCode: number): string | undefined {
	const encoded = exitCode - TOO_OLD_EXIT_BASE;
	if (encoded < 20 || encoded > 39) return undefined;
	return `Python ${Math.floor(encoded / 10)}.${encoded % 10} is too old; 3.${MIN_PYTHON_MINOR}+ required`;
}

async function probePythonKernelAvailability(
	cwd: string,
	interpreter: string | undefined,
	settings: Settings,
	probeOpts?: BackendProbeOptions,
): Promise<PythonKernelAvailability> {
	try {
		const baseEnv = settingsPythonEnv(settings);
		const runtimes = interpreter
			? [resolveExplicitPythonRuntime(interpreter, cwd, baseEnv)]
			: enumeratePythonRuntimes(cwd, baseEnv);
		if (runtimes.length === 0) {
			return { ok: false, reason: "Python executable not found on PATH" };
		}
		const result = await probeCandidates(
			runtimes.map(runtime => ({
				command: [runtime.pythonPath, "-c", PYTHON_VERSION_PROBE],
				env: runtime.env,
				label: runtime.pythonPath,
				describeExit: describePythonProbeExit,
			})),
			// A removed session cwd makes posix_spawn fail with ENOENT; spawn from a
			// directory that still exists. runner.py keeps it when the per-request
			// chdir into the session cwd fails.
			{ cwd: getSafeProjectCwd(cwd), signal: probeOpts?.signal, timeoutMs: probeOpts?.timeoutMs },
		);
		if (result.ok) {
			const runtime = runtimes[result.index];
			return { ok: true, pythonPath: runtime.pythonPath, runtime };
		}
		if (result.aborted) {
			return {
				ok: false,
				pythonPath: runtimes[0].pythonPath,
				reason: "Python availability probe was cancelled.",
				transient: true,
			};
		}
		return {
			ok: false,
			pythonPath: runtimes[0].pythonPath,
			reason: `No working Python interpreter found. Tried: ${result.failures.join("; ")}`,
			...(result.timedOut ? { transient: true } : {}),
		};
	} catch (err) {
		return { ok: false, reason: err instanceof Error ? err.message : String(err), transient: true };
	}
}

/** What {@link PythonKernel.memory} measured. */
export interface PythonKernelMemory {
	/** Bytes the runner holds in RAM, compressed or swapped out: macOS physical footprint, Linux resident plus swap, Windows private bytes. */
	footprintBytes: number;
	/** Set when the runner released memory first: caches it cleared, and its footprint afterwards. */
	released?: { caches: number; footprintBytes: number };
}

function parseMemoryReply(reply: unknown): PythonKernelMemory | undefined {
	if (!isRecord(reply) || typeof reply.footprint !== "number") return undefined;
	const memory: PythonKernelMemory = { footprintBytes: reply.footprint };
	const released = reply.released;
	if (isRecord(released) && typeof released.caches === "number" && typeof released.footprint === "number") {
		memory.released = { caches: released.caches, footprintBytes: released.footprint };
	}
	return memory;
}

/** {@link PythonKernel.start} options. */
export interface PythonKernelStartOptions extends KernelStartOptions {
	/** Agent session the kernel process is listed under on the daemon board. */
	sessionId?: string;
	/** The owning session's settings (`eval.envPassthrough.*`, shell env); process settings when absent. */
	settings?: Settings;
}

export class PythonKernel extends BaseKernel {
	#installedPreludes = new Map<string, PythonPreludeSource>();
	#uses = 0;
	/** Cells submitted via {@link execute} that have not settled; see {@link invokeTool} for why Windows needs it. */
	#runningCells = 0;
	#windowsActive = false;
	#windowsQueue: Array<() => void> = [];
	#interruptEvent: WindowsInterruptEvent | null = null;

	/** @param pythonPath Interpreter executable this kernel runs on; reported as the runtime in eval state. */
	private constructor(
		id: string,
		readonly pythonPath: string,
	) {
		super(id, {
			languageName: "Python",
			traceIpc: TRACE_IPC,
			exitPayload: JSON.stringify({ type: "exit" }),
			interruptPayload: msgId => JSON.stringify({ type: "interrupt", id: msgId }),
			interruptEscalationMs: INTERRUPT_ESCALATION_MS,
			shutdownGraceMs: SHUTDOWN_GRACE_MS,
			buildPayload: (code, msgId, opts) =>
				JSON.stringify({
					id: msgId,
					code,
					cwd: opts?.cwd,
					filename: opts?.filename,
					env: opts?.env,
					silent: opts?.silent ?? false,
					storeHistory: opts?.storeHistory ?? !(opts?.silent ?? false),
				}),
		});
	}

	/** Cells and kernel-tool calls submitted so far; a change between two reads means the kernel was used. */
	get uses(): number {
		return this.#uses;
	}

	override async execute(code: string, options?: KernelExecuteOptions): Promise<KernelExecuteResult> {
		this.#uses++;
		this.#runningCells++;
		try {
			if (process.platform === "win32") {
				return await this.#executeWindowsSerialized(code, options);
			}
			return await super.execute(code, options);
		} finally {
			this.#runningCells--;
		}
	}

	#releaseWindowsTurn(): void {
		const next = this.#windowsQueue.shift();
		if (next) next();
		else this.#windowsActive = false;
	}

	/**
	 * Serialize cell execution on the host on Windows, where `_serve_windows` reads stdin only between cells and
	 * `interrupt()` signals a process-wide event: holding queued cells here lets an aborted or timed-out waiter
	 * settle immediately without signalling the active cell or arming `BaseKernel`'s escalation kill.
	 */
	async #executeWindowsSerialized(code: string, options?: KernelExecuteOptions): Promise<KernelExecuteResult> {
		if (!this.isAlive()) {
			return await super.execute(code, options);
		}
		const startedAt = Date.now();
		const cancelledResult = (timedOut: boolean): KernelExecuteResult => ({
			status: "ok",
			cancelled: true,
			timedOut,
			stdinRequested: false,
			kernelKilled: false,
		});
		if (this.#windowsActive) {
			if (options?.signal?.aborted) {
				return cancelledResult(isTimeoutReason(options.signal.reason));
			}
			const turn = Promise.withResolvers<KernelExecuteResult | "ready">();
			let settled = false;
			let timedOut = false;
			const wake = () => {
				if (settled) return;
				settled = true;
				cleanup();
				turn.resolve("ready");
			};
			const settleCancelled = () => {
				if (settled) return;
				settled = true;
				const idx = this.#windowsQueue.indexOf(wake);
				if (idx >= 0) this.#windowsQueue.splice(idx, 1);
				cleanup();
				turn.resolve(cancelledResult(timedOut));
			};
			const onAbort = () => {
				timedOut = timedOut || isTimeoutReason(options?.signal?.reason);
				settleCancelled();
			};
			const timeoutMs = options?.timeoutMs;
			const timeoutId =
				typeof timeoutMs === "number" && timeoutMs > 0
					? setTimeout(() => {
							timedOut = true;
							settleCancelled();
						}, timeoutMs)
					: undefined;
			const cleanup = () => {
				clearTimeout(timeoutId);
				options?.signal?.removeEventListener("abort", onAbort);
			};
			options?.signal?.addEventListener("abort", onAbort, { once: true });
			this.#windowsQueue.push(wake);
			const result = await turn.promise;
			if (result !== "ready") {
				return result;
			}
		} else {
			this.#windowsActive = true;
		}
		try {
			if (!this.isAlive()) {
				return {
					status: "error",
					cancelled: true,
					timedOut: Boolean(options?.signal?.aborted && isTimeoutReason(options.signal.reason)),
					stdinRequested: false,
					kernelKilled: true,
				};
			}
			if (options?.signal?.aborted) {
				return cancelledResult(isTimeoutReason(options.signal.reason));
			}
			const timeoutMs = options?.timeoutMs;
			const hasPositiveTimeout = typeof timeoutMs === "number" && timeoutMs > 0;
			const remainingTimeoutMs = hasPositiveTimeout ? Math.max(0, timeoutMs - (Date.now() - startedAt)) : timeoutMs;
			if (hasPositiveTimeout && remainingTimeoutMs === 0) {
				return cancelledResult(true);
			}
			const nextOptions = remainingTimeoutMs === timeoutMs ? options : { ...options, timeoutMs: remainingTimeoutMs };
			return await super.execute(code, nextOptions);
		} finally {
			this.#releaseWindowsTurn();
		}
	}

	/**
	 * Describe or invoke a tool defined in this retained Python kernel; cancelling it cancels an async tool's coroutine.
	 *
	 * On Windows the runner reads its control channel only between requests (`_serve_windows` in runner.py), so a
	 * tool request written behind a running cell is not read until that cell settles. When the cell is itself waiting
	 * on the request — `task`/`agent()`/`workpool()` with `tools` resolving names, or `wait()` on a subagent calling a
	 * kernel tool — it never settles. Such requests fail immediately instead of deadlocking.
	 */
	async invokeTool(request: PythonToolRequest, options?: KernelExecuteOptions): Promise<KernelExecuteResult> {
		this.#uses++;
		if (process.platform === "win32" && this.#runningCells > 0) {
			return {
				status: "error",
				error: { name: "PythonKernelBusyError", value: WINDOWS_BUSY_KERNEL_TOOL_ERROR, traceback: [] },
				cancelled: false,
				timedOut: false,
				stdinRequested: false,
			};
		}
		const id = options?.id ?? Snowflake.next();
		return await this.submitRequest(
			id,
			JSON.stringify({ type: "tool", id, ...request }),
			options,
			JSON.stringify({ type: "tool_cancel", id }),
		);
	}

	/**
	 * Measure the runner's memory without counting as a use. With `releaseAboveBytes`, a runner above that
	 * footprint with no cell or tool call in flight first clears the `functools` caches of functions defined in
	 * cells, collects garbage and trims the heap. Resolves `undefined` when the platform reports no footprint, or
	 * the runner fails or misses `timeoutMs`; throws when the kernel is not running.
	 */
	async memory(options: { releaseAboveBytes?: number; timeoutMs: number }): Promise<PythonKernelMemory | undefined> {
		const id = Snowflake.next();
		const result = await this.submitRequest(
			id,
			JSON.stringify({ type: "memory", id, releaseAbove: options.releaseAboveBytes }),
			{ timeoutMs: options.timeoutMs },
		);
		if (result.status !== "ok" || result.cancelled) return undefined;
		return parseMemoryReply(result.reply);
	}

	/**
	 * On Windows, sets the runner's interrupt event: `kill("SIGINT")` terminates the process there.
	 * Without the event the interrupt is skipped, and the caller's escalation ends the kernel.
	 */
	override async interrupt(): Promise<void> {
		if (process.platform !== "win32") return await super.interrupt();
		if (this.isAlive()) this.#interruptEvent?.set();
	}

	/** Synchronize enabled capability snippets before the next user cell. */
	async syncPreludes(
		preludes: readonly PythonPreludeSource[],
		signal: AbortSignal | undefined,
		timeoutMs: number,
	): Promise<void> {
		const desired = indexPreludeSnippets(preludes, name => Object.hasOwn(PYTHON_RESERVED_PRELUDE_EXPORTS, name));

		const removedExports: string[] = [];
		const changed: PythonPreludeSource[] = [];
		for (const [name, installed] of this.#installedPreludes) {
			const next = desired.get(name);
			if (next && samePreludeSnippet(next, installed)) continue;
			removedExports.push(...installed.exports);
		}
		for (const [name, prelude] of desired) {
			const installed = this.#installedPreludes.get(name);
			if (installed && samePreludeSnippet(prelude, installed)) continue;
			changed.push(prelude);
		}
		if (removedExports.length === 0 && changed.length === 0) return;

		const source: string[] = [];
		if (removedExports.length > 0) {
			source.push(
				`for __omp_export in ${JSON.stringify(removedExports)}:\n    globals().pop(__omp_export, None)`,
				'globals().pop("__omp_export", None)',
			);
		}
		for (const prelude of changed) source.push(prelude.source);
		await this.executeWithBudget(source.join("\n"), signal, timeoutMs, "Python eval prelude sync");

		this.#installedPreludes.clear();
		for (const [name, prelude] of desired) {
			this.#installedPreludes.set(name, {
				name,
				exports: [...prelude.exports],
				source: prelude.source,
			});
		}
	}

	static async start(options: PythonKernelStartOptions): Promise<PythonKernel> {
		const settings = options.settings ?? (await Settings.init());
		const availability = await logger.time(
			"PythonKernel.start:availabilityCheck",
			checkPythonKernelAvailability,
			options.cwd,
			options.interpreter,
			{ settings },
		);
		if (!availability.ok) {
			throw new Error(availability.reason ?? "Python kernel unavailable");
		}

		let runtime = availability.runtime;
		if (!runtime) {
			const baseEnv = settingsPythonEnv(settings);
			runtime = options.interpreter
				? resolveExplicitPythonRuntime(options.interpreter, options.cwd, baseEnv)
				: resolvePythonRuntime(options.cwd, baseEnv);
		}
		const spawnEnv: Record<string, string> = {};
		for (const [key, value] of Object.entries(runtime.env)) {
			if (typeof value === "string") spawnEnv[key] = value;
		}
		for (const [key, value] of Object.entries(options.env ?? {})) {
			if (typeof value === "string") spawnEnv[key] = value;
		}
		// Logs what each cell, and the Python, Node and Bun it starts, change once the cell names a touch channel
		// (`PI_TOUCH_SOCK` / `PI_TOUCH_ID`; see ../touch-hook/env.ts).
		Object.assign(spawnEnv, touchHookEnv(await touchHookDir(), spawnEnv));
		spawnEnv.PYTHONUNBUFFERED = "1";
		spawnEnv.PYTHONIOENCODING = "utf-8";
		// UTF-8 mode: text-mode subprocess pipes otherwise decode with the ANSI code page on
		// Windows, and a decode error in CPython's pipe reader thread yields `stdout=None`.
		spawnEnv.PYTHONUTF8 = "1";
		// macOS malloc keeps freed large blocks dirty in its large cache, so neither `del` nor a
		// memory release would shrink the footprint; an explicit setting in the environment wins.
		if (process.platform === "darwin") spawnEnv.MallocLargeCache ??= "0";

		const scriptPath = await stageRunnerScript("omp-python-runner", "py", RUNNER_SCRIPT);
		const kernel = new PythonKernel(Snowflake.next(), runtime.pythonPath);
		const interruptEvent =
			process.platform === "win32"
				? WindowsInterruptEvent.create(`Local\\omp-python-interrupt-${process.pid}-${kernel.id}`)
				: null;
		if (interruptEvent) spawnEnv[PYTHON_INTERRUPT_EVENT_ENV] = interruptEvent.name;
		kernel.#interruptEvent = interruptEvent;

		let proc: Subprocess<"pipe", "pipe", "pipe">;
		try {
			proc = Bun.spawn([runtime.pythonPath, "-u", scriptPath], {
				// See probePythonKernelAvailability: survive a removed session cwd.
				cwd: getSafeProjectCwd(options.cwd),
				detached: shouldDetachKernel(process.platform),
				env: spawnEnv,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: shouldHideKernelWindow({
					platform: process.platform,
					hostHasInheritableConsole: hostHasInheritableConsole(),
				}),
			});
		} catch (err) {
			interruptEvent?.close();
			throw err;
		}
		raiseOomScore(proc.pid);

		kernel.setProcess(proc);
		const board = registerOnBoard({
			kind: "external",
			scope: { kind: "session", id: options.sessionId || `process-${process.pid}` },
			key: `python-eval:${proc.pid}`,
			label: `python eval (${path.basename(runtime.pythonPath)})`,
			pid: proc.pid,
		});
		// Exit covers every teardown path: shutdown, kill, and crashes.
		void proc.exited.finally(() => {
			board.dispose();
			interruptEvent?.close();
		});

		const startup = { signal: options.signal, deadlineMs: options.deadlineMs };
		const startupBudget = Math.min(getRemainingTimeMs(startup.deadlineMs) ?? STARTUP_TIMEOUT_MS, STARTUP_TIMEOUT_MS);

		try {
			const initScript = buildInitScript(options.cwd, options.env);
			await kernel.executeWithBudget(initScript, startup.signal, startupBudget, "Python kernel init");
			await kernel.executeWithBudget(PYTHON_PRELUDE, startup.signal, startupBudget, "Python kernel prelude");
			return kernel;
		} catch (err) {
			await kernel.shutdown({ timeoutMs: SHUTDOWN_GRACE_MS }).catch(() => {});
			throw err;
		}
	}
}

function buildInitScript(cwd: string, env?: Record<string, string | undefined>): string {
	const envEntries = Object.entries(env ?? {}).filter(([, value]) => value !== undefined);
	const envPayload = Object.fromEntries(envEntries);
	return [
		"import os, sys",
		`__omp_cwd = ${JSON.stringify(cwd)}`,
		`__omp_env = ${JSON.stringify(envPayload)}`,
		"for __omp_key, __omp_val in __omp_env.items():\n    os.environ[__omp_key] = __omp_val",
		"if __omp_cwd not in sys.path:\n    sys.path.insert(0, __omp_cwd)",
	].join("\n");
}

/**
 * Standalone PowerShell command execution with streaming output, cancellation,
 * and a control channel kept out of the command's stdout/stderr.
 */
import { Process, type ShellDeadline } from "@oh-my-pi/pi-natives";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import { formatOutputIncompleteNotice, formatTimeoutNotice } from "../tools/details/bash";
import { type ArtifactAllocator, OutputSink, type OutputSummary } from "../tools/streaming-output";
import { powerShellChildEnvironment, respectsPowerShellExecutionPolicy } from "./exec";
import powerShellBootstrapScript from "./powershell-bootstrap.ps1" with { type: "text" };

export interface PowerShellLaunchOptions {
	/** PowerShell executable resolved by the caller (`pwsh` or `powershell`). */
	executable: string;
	cwd?: string;
	/** Environment overlay applied over the current process environment. */
	env?: Record<string, string>;
	inheritEnv?: boolean;
	/** Trusted application-owned PowerShell invoked before the caller's command. */
	trustedPrelude?: string;
	/** Omit `-NonInteractive` for child hosts that need interactive prompt behavior. */
	interactive?: boolean;
}

/** Prepared native child invocation plus ownership of the per-run control files it references. */
export interface PowerShellLaunch {
	readonly argv: string[];
	readonly cwd?: string;
	readonly env: Record<string, string>;
	readonly metadataPath: string;
	dispose(): Promise<void>;
	[Symbol.asyncDispose](): Promise<void>;
}

export interface PowerShellExecutorOptions extends PowerShellLaunchOptions {
	/** Milliseconds before killing the command; 0 disables the timeout-derived deadline. */
	timeout?: number;
	/** Pausable timeout deadline. When supplied, it is authoritative for `timeout` so paused time does not count. */
	deadline?: ShellDeadline;
	/** Absolute wall-clock deadline in milliseconds since the epoch. */
	deadlineMs?: number;
	signal?: AbortSignal;
	/** UTF-8 text written to native stdin before it is closed. Absent stdin is immediate EOF. */
	stdin?: string;
	onChunk?: (chunk: string) => void;
	/** Receives the sink's current inline view at the `onChunk` cadence. */
	onPreview?: (text: string) => void;
	chunkThrottleMs?: number;
	/** Claims the spill file for output that overflows the inline view. */
	allocateArtifact?: ArtifactAllocator;
	/** Mask captured output before previews or spill files expose it. */
	sanitizeOutput?: (text: string) => string;
	spillThreshold?: number;
	headBytes?: number;
	maxColumns?: number;
	artifactMaxBytes?: number;
	artifactHeadBytes?: number;
}

/** Control facts written by the fixed bootstrap, never parsed from command output. */
export interface PowerShellControlMetadata {
	protocolVersion: 1;
	initialWorkingDir: string;
	finalWorkingDir: string;
	movedCwd: boolean;
	/** Final `$LASTEXITCODE`; null when the run never invoked a native command. */
	lastExitCode: number | null;
	/** PowerShell success state after accounting for a nonzero final native status. */
	success: boolean;
	/** False when an explicit exit or exception bypassed the end of the script. */
	completedNormally?: boolean;
	errorCount: number;
	psVersion: string;
	psEdition: string;
}

/** Captured output plus the process and trusted PowerShell completion facts. */
export interface PowerShellResult extends OutputSummary {
	/** Raw child-process exit status; undefined when timeout or cancellation killed it before one was reported. */
	exitCode: number | undefined;
	/** Killed because `signal` aborted. Distinct from {@link timedOut}. */
	cancelled: boolean;
	/** Killed because the timeout/deadline fired. Distinct from {@link cancelled}. */
	timedOut: boolean;
	/** Bootstrap control metadata when the PowerShell process lived long enough to write it. */
	control?: PowerShellControlMetadata;
	/** Final location reported only through the control channel. */
	workingDir?: string;
	movedCwd?: boolean;
	/** A pipe read failed before the stream reached EOF, so output may lack its tail. */
	outputIncomplete?: boolean;
}

export function effectivePowerShellExitCode(
	result: Pick<PowerShellResult, "exitCode" | "control">,
): number | undefined {
	const rawExitCode = result.exitCode;
	if (rawExitCode !== 0) return rawExitCode;
	const control = result.control;
	if (control?.success !== false || control.completedNormally === false) return rawExitCode;
	return control.lastExitCode !== null && control.lastExitCode !== 0 ? control.lastExitCode : 1;
}

function mergeEnvironment(overlay?: Record<string, string>, inherit = true): Record<string, string> {
	const merged: Record<string, string> = {};
	const slots = new Map<string, string>();
	const put = (name: string, value: string | undefined): void => {
		if (value === undefined) return;
		const folded = process.platform === "win32" ? name.toUpperCase() : name;
		const previous = slots.get(folded);
		if (previous !== undefined) delete merged[previous];
		merged[name] = value;
		slots.set(folded, name);
	};
	if (inherit) for (const [name, value] of Object.entries(Bun.env)) put(name, value);
	if (overlay) for (const [name, value] of Object.entries(overlay)) put(name, value);
	return merged;
}

function validateDeadlineOptions(options: PowerShellExecutorOptions): void {
	if (options.timeout !== undefined && (!Number.isFinite(options.timeout) || options.timeout < 0)) {
		throw new Error("PowerShell execution timeout must be a non-negative finite number of milliseconds.");
	}
	if (options.deadlineMs !== undefined && !Number.isFinite(options.deadlineMs)) {
		throw new Error("PowerShell execution deadlineMs must be a finite timestamp in milliseconds.");
	}
}

function fixedDeadlineAt(options: PowerShellExecutorOptions): number | undefined {
	let at: number | undefined;
	// A pausable deadline already represents a positive timeout; counting the
	// same timeout on the wall clock as well would make pause() ineffective.
	if (!options.deadline && options.timeout !== undefined && options.timeout > 0) at = Date.now() + options.timeout;
	if (options.deadlineMs !== undefined && (at === undefined || options.deadlineMs < at)) at = options.deadlineMs;
	return at;
}

function timeoutNoticeMs(options: PowerShellExecutorOptions, fixedAt: number | undefined): number | undefined {
	if (options.timeout !== undefined && options.timeout > 0) return options.timeout;
	if (options.deadline) return options.deadline.remainingMs() ?? undefined;
	if (fixedAt !== undefined) return Math.max(0, fixedAt - Date.now());
	return undefined;
}

const PAUSED_DEADLINE_POLL_MS = 100;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseControlMetadata(text: string): PowerShellControlMetadata | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (
		!isRecord(parsed) ||
		parsed.protocolVersion !== 1 ||
		typeof parsed.initialWorkingDir !== "string" ||
		typeof parsed.finalWorkingDir !== "string" ||
		typeof parsed.movedCwd !== "boolean" ||
		!(parsed.lastExitCode === null || typeof parsed.lastExitCode === "number") ||
		typeof parsed.success !== "boolean" ||
		!(parsed.completedNormally === undefined || typeof parsed.completedNormally === "boolean") ||
		typeof parsed.errorCount !== "number" ||
		typeof parsed.psVersion !== "string" ||
		typeof parsed.psEdition !== "string"
	) {
		return undefined;
	}
	return parsed as unknown as PowerShellControlMetadata;
}

async function readControlMetadata(metadataPath: string): Promise<PowerShellControlMetadata | undefined> {
	let text: string;
	try {
		text = await Bun.file(metadataPath).text();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	return parseControlMetadata(text);
}

/** Incrementally decode one pipe as UTF-8 while pushing every chunk into the sink. Returns false when EOF was not reached cleanly. */
async function pumpOutput(stream: ReadableStream<Uint8Array>, sink: OutputSink): Promise<boolean> {
	const reader = stream.getReader();
	const decoder = new TextDecoder("utf-8");
	let complete = true;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			const text = decoder.decode(value, { stream: true });
			if (text) sink.push(text);
		}
	} catch {
		complete = false;
	}
	try {
		const tail = decoder.decode();
		if (tail) sink.push(tail);
	} catch {
		complete = false;
	}
	reader.releaseLock();
	return complete;
}

function powerShellSingleQuoted(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function commandBootstrap(scriptPath: string, metadataPath: string, trustedPreludePath: string | undefined): string {
	const args = [
		"-ScriptPath",
		powerShellSingleQuoted(scriptPath),
		"-MetadataPath",
		powerShellSingleQuoted(metadataPath),
		...(trustedPreludePath === undefined ? [] : ["-PreludePath", powerShellSingleQuoted(trustedPreludePath)]),
	];
	return `& {\n${powerShellBootstrapScript}\n} ${args.join(" ")}`;
}

/**
 * Build the native PowerShell child invocation and the trusted per-run files it references.
 *
 * The returned object owns those files through the existing `TempDir` cleanup contract. `env`
 * is the caller-supplied overlay merged only according to `inheritEnv`; an already filtered
 * environment passed with `inheritEnv: false` reaches the child unchanged. When the operator
 * opts into the machine execution policy, the application-owned bootstrap is invoked as an
 * individual `-Command` rather than as a script file so Restricted still permits inline commands.
 */
export async function preparePowerShellLaunch(
	command: string,
	options: PowerShellLaunchOptions,
): Promise<PowerShellLaunch> {
	const tempDir = await TempDir.create("omp-powershell-exec-");
	const bootstrapPath = tempDir.join("bootstrap.ps1");
	const scriptPath = tempDir.join("command.ps1data");
	const metadataPath = tempDir.join("control.json");
	let trustedPreludePath: string | undefined;
	const writes = [Bun.write(bootstrapPath, powerShellBootstrapScript), Bun.write(scriptPath, command)];
	if (options.trustedPrelude !== undefined) {
		trustedPreludePath = tempDir.join("trusted-prelude.ps1data");
		writes.push(Bun.write(trustedPreludePath, options.trustedPrelude));
	}
	try {
		await Promise.all(writes);
	} catch (error) {
		await tempDir.remove().catch(() => {});
		throw error;
	}

	const env = powerShellChildEnvironment(
		options.executable,
		mergeEnvironment(options.env, options.inheritEnv ?? true),
	);
	const respectExecutionPolicy = respectsPowerShellExecutionPolicy(env);
	const bootstrapArgs = respectExecutionPolicy
		? ["-Command", commandBootstrap(scriptPath, metadataPath, trustedPreludePath)]
		: [
				"-File",
				bootstrapPath,
				"-ScriptPath",
				scriptPath,
				"-MetadataPath",
				metadataPath,
				...(trustedPreludePath === undefined ? [] : ["-PreludePath", trustedPreludePath]),
			];
	const argv = [
		options.executable,
		"-NoLogo",
		"-NoProfile",
		...(options.interactive === true ? [] : ["-NonInteractive"]),
		...(respectExecutionPolicy ? [] : ["-ExecutionPolicy", "Bypass"]),
		...bootstrapArgs,
	];
	const dispose = async (): Promise<void> => {
		await tempDir[Symbol.asyncDispose]();
	};
	return {
		argv,
		cwd: options.cwd,
		env,
		metadataPath,
		dispose,
		[Symbol.asyncDispose]: dispose,
	};
}

/**
 * Run PowerShell source once in a fresh native process.
 *
 * The source travels as UTF-8 data in a per-run temporary file, not argv or the
 * native stdin pipe. The fixed bootstrap is copied from the embedded trusted
 * copy into the same per-run directory, so a command never depends on a mutable
 * checkout script. stdin is supplied separately and always reaches EOF.
 */
export async function executePowerShell(
	command: string,
	options: PowerShellExecutorOptions,
): Promise<PowerShellResult> {
	validateDeadlineOptions(options);

	const onChunk = options.onChunk;
	const onPreview = options.onPreview;
	const sink = new OutputSink({
		onChunk:
			onChunk || onPreview
				? chunk => {
						onChunk?.(chunk);
						onPreview?.(sink.preview());
					}
				: undefined,
		allocateArtifact: options.allocateArtifact,
		sanitizeOutput: options.sanitizeOutput,
		spillThreshold: options.spillThreshold,
		headBytes: options.headBytes,
		maxColumns: options.maxColumns,
		chunkThrottleMs: onChunk || onPreview ? (options.chunkThrottleMs ?? 50) : 0,
		artifactMaxBytes: options.artifactMaxBytes,
		artifactHeadBytes: options.artifactHeadBytes,
	});

	const fixedAt = fixedDeadlineAt(options);
	const noticeTimeoutMs = timeoutNoticeMs(options, fixedAt);
	const finishWithoutSpawn = async (timedOut: boolean): Promise<PowerShellResult> => ({
		...(await sink.dump(timedOut ? formatTimeoutNotice(noticeTimeoutMs) : "cancelled")),
		exitCode: undefined,
		cancelled: !timedOut,
		timedOut,
	});

	try {
		if (options.signal?.aborted) return await finishWithoutSpawn(false);
		if ((fixedAt !== undefined && fixedAt <= Date.now()) || options.deadline?.remainingMs() === 0)
			return await finishWithoutSpawn(true);

		await using launch = await preparePowerShellLaunch(command, options);

		const proc = Bun.spawn(launch.argv, {
			cwd: launch.cwd,
			env: launch.env,
			stdin: Buffer.from(options.stdin ?? "", "utf8"),
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		});
		const root = Process.fromPid(proc.pid) ?? undefined;

		let timedOut = false;
		let cancelled = false;
		let termination: Promise<void> | undefined;
		const terminateTree = (): Promise<void> => {
			termination ??= (async () => {
				let terminated = false;
				if (root) {
					try {
						terminated = await root.terminate({ gracefulMs: -1, timeoutMs: 1_000 });
					} catch {}
				}
				if (!terminated && proc.exitCode === null) {
					try {
						proc.kill("SIGKILL");
					} catch {}
				}
			})();
			return termination;
		};
		const terminateOnce = (reason: "cancelled" | "timeout"): void => {
			if (cancelled || timedOut) return;
			if (reason === "cancelled") cancelled = true;
			else timedOut = true;
			void terminateTree();
		};

		let timeoutTimer: NodeJS.Timeout | undefined;
		const remainingDeadlineMs = (): number | undefined => {
			let remaining: number | undefined;
			if (options.deadline) {
				const deadlineLeft = options.deadline.remainingMs();
				if (deadlineLeft !== null) remaining = deadlineLeft;
			}
			if (fixedAt !== undefined) {
				const fixedLeft = fixedAt - Date.now();
				remaining = remaining === undefined ? fixedLeft : Math.min(remaining, fixedLeft);
			}
			return remaining;
		};
		const scheduleDeadlineCheck = (delayMs: number): void => {
			timeoutTimer = setTimeout(
				() => {
					const remaining = remainingDeadlineMs();
					if (remaining !== undefined && remaining <= 0) {
						terminateOnce("timeout");
						return;
					}
					const paused = options.deadline?.remainingMs() === null;
					const nextDelay = remaining ?? (paused ? PAUSED_DEADLINE_POLL_MS : undefined);
					if (nextDelay !== undefined) scheduleDeadlineCheck(nextDelay);
				},
				Math.max(1, Math.min(delayMs, MAX_TIMER_DELAY_MS)),
			);
			timeoutTimer.unref?.();
		};
		if (fixedAt !== undefined || options.deadline) {
			scheduleDeadlineCheck(remainingDeadlineMs() ?? PAUSED_DEADLINE_POLL_MS);
		}
		const abortHandler = (): void => terminateOnce("cancelled");
		options.signal?.addEventListener("abort", abortHandler, { once: true });

		try {
			const stdoutDone = pumpOutput(proc.stdout as ReadableStream<Uint8Array>, sink);
			const stderrDone = pumpOutput(proc.stderr as ReadableStream<Uint8Array>, sink);
			const rawExitCode = await proc.exited;
			const [stdoutComplete, stderrComplete] = await Promise.all([stdoutDone, stderrDone]);
			if (cancelled || timedOut) await terminateTree();

			const control = await readControlMetadata(launch.metadataPath);
			const outputIncomplete = !stdoutComplete || !stderrComplete;
			let notice: string | undefined;
			if (timedOut) notice = formatTimeoutNotice(noticeTimeoutMs);
			else if (cancelled) notice = "cancelled";
			else if (outputIncomplete)
				notice = formatOutputIncompleteNotice(typeof rawExitCode === "number" ? rawExitCode : undefined);
			const summary = await sink.dump(notice);
			return {
				...summary,
				exitCode: cancelled || timedOut || typeof rawExitCode !== "number" ? undefined : rawExitCode,
				cancelled,
				timedOut,
				...(control
					? {
							control,
							workingDir: control.finalWorkingDir,
							...(control.movedCwd ? { movedCwd: true } : {}),
						}
					: {}),
				...(outputIncomplete ? { outputIncomplete: true } : {}),
			};
		} finally {
			if (timeoutTimer) clearTimeout(timeoutTimer);
			options.signal?.removeEventListener("abort", abortHandler);
		}
	} finally {
		await sink.dispose();
	}
}

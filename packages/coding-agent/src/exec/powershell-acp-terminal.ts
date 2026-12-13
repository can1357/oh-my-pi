import * as os from "node:os";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import type {
	ClientBridge,
	ClientBridgeTerminalExitStatus,
	ClientBridgeTerminalHandle,
	ClientBridgeTerminalOutput,
} from "../session/client-bridge";
import { formatOutputIncompleteNotice, formatTimeoutNotice } from "../tools/details/bash";
import { type ArtifactAllocator, DEFAULT_MAX_BYTES, OutputSink, type OutputSummary } from "../tools/streaming-output";
import type { PowerShellControlMetadata, PowerShellLaunch, PowerShellResult } from "./powershell-executor";

export interface PowerShellAcpTerminalOptions {
	/** ACP client that owns the terminal on the already-trusted Windows host. */
	clientBridge: ClientBridge;
	/** Milliseconds before killing the remote terminal; 0 or undefined disables the timeout. */
	timeout?: number;
	signal?: AbortSignal;
	onChunk?: (chunk: string) => void;
	/** Receives the sink's current inline view at the `onChunk` cadence. */
	onPreview?: (text: string) => void;
	chunkThrottleMs?: number;
	allocateArtifact?: ArtifactAllocator;
	sanitizeOutput?: (text: string) => string;
	spillThreshold?: number;
	headBytes?: number;
	maxColumns?: number;
	artifactMaxBytes?: number;
	artifactHeadBytes?: number;
	/** Bytes the client retains in its rolling terminal buffer. */
	outputByteLimit?: number;
	/** Delay between terminal output polls. */
	pollIntervalMs?: number;
}

type TerminalOutcome =
	| { kind: "exit"; status: ClientBridgeTerminalExitStatus }
	| { kind: "timeout" }
	| { kind: "aborted" }
	| { kind: "failed"; error: unknown };

interface TerminalOutputRead {
	output: ClientBridgeTerminalOutput;
	failed: boolean;
}

const POLL_INTERVAL_MS = 250;
const KILL_GRACE_MS = 1_000;
const OUTPUT_SNAPSHOT_GRACE_MS = 2_000;
const SIGNAL_NUMBERS: ReadonlyMap<string, number> = new Map(Object.entries(os.constants.signals));

function validateOptions(options: PowerShellAcpTerminalOptions): void {
	if (options.timeout !== undefined && (!Number.isFinite(options.timeout) || options.timeout < 0)) {
		throw new Error("PowerShell ACP terminal timeout must be a non-negative finite number of milliseconds.");
	}
	if (
		options.outputByteLimit !== undefined &&
		(!Number.isSafeInteger(options.outputByteLimit) || options.outputByteLimit < 0)
	) {
		throw new Error("PowerShell ACP terminal outputByteLimit must be a non-negative integer.");
	}
	if (
		options.pollIntervalMs !== undefined &&
		(!Number.isFinite(options.pollIntervalMs) || options.pollIntervalMs <= 0)
	) {
		throw new Error("PowerShell ACP terminal pollIntervalMs must be a positive finite number of milliseconds.");
	}
}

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

function longestSuffixPrefixOverlap(previous: string, current: string): number {
	if (previous.length === 0 || current.length === 0) return 0;
	const lps = new Uint32Array(current.length);
	let prefixLength = 0;
	for (let index = 1; index < current.length;) {
		if (current[index] === current[prefixLength]) {
			prefixLength++;
			lps[index] = prefixLength;
			index++;
		} else if (prefixLength > 0) {
			prefixLength = lps[prefixLength - 1]!;
		} else {
			lps[index] = 0;
			index++;
		}
	}

	let matched = 0;
	for (let index = 0; index < previous.length; index++) {
		while (matched > 0 && (matched === current.length || previous[index] !== current[matched])) {
			matched = lps[matched - 1]!;
		}
		if (previous[index] === current[matched]) matched++;
	}
	return matched;
}

class CumulativeTerminalOutput {
	#snapshot = "";
	#seen = false;
	#incomplete = false;

	get incomplete(): boolean {
		return this.#incomplete;
	}

	push(snapshot: string, truncated: boolean): string {
		if (!this.#seen) {
			this.#seen = true;
			this.#snapshot = snapshot;
			if (truncated) this.#incomplete = true;
			return snapshot;
		}
		if (snapshot === this.#snapshot) return "";
		if (snapshot.startsWith(this.#snapshot)) {
			const delta = snapshot.slice(this.#snapshot.length);
			this.#snapshot = snapshot;
			return delta;
		}

		const overlap = longestSuffixPrefixOverlap(this.#snapshot, snapshot);
		if (!truncated || overlap === 0) this.#incomplete = true;
		const delta = snapshot.slice(overlap);
		this.#snapshot = snapshot;
		return delta;
	}
}

async function withinGrace(operation: Promise<void>, graceMs: number): Promise<void> {
	const timeout = Promise.withResolvers<void>();
	const timer = setTimeout(() => timeout.resolve(), graceMs);
	timer.unref?.();
	try {
		await Promise.race([operation, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

async function readOutputWithinGrace(
	handle: ClientBridgeTerminalHandle,
	fallback: ClientBridgeTerminalOutput,
	graceMs: number,
): Promise<TerminalOutputRead> {
	const timeout = Promise.withResolvers<void>();
	const timer = setTimeout(() => timeout.resolve(), graceMs);
	timer.unref?.();
	try {
		const read = await Promise.race([
			handle.currentOutput().then(
				output => ({ kind: "output" as const, output }),
				error => ({ kind: "failed" as const, error }),
			),
			timeout.promise.then(() => ({ kind: "timeout" as const })),
		]);
		if (read.kind === "output") return { output: read.output, failed: false };
		if (read.kind === "failed") {
			logger.warn("ACP terminal final output read failed", { terminalId: handle.terminalId, error: read.error });
		}
		return { output: fallback, failed: true };
	} finally {
		clearTimeout(timer);
	}
}

function exitCodeFromStatus(status: ClientBridgeTerminalExitStatus): number | undefined {
	if (status.exitCode != null) return status.exitCode;
	if (status.signal) return 128 + (SIGNAL_NUMBERS.get(status.signal) ?? 0);
	return undefined;
}

function powerShellResult(
	summary: OutputSummary,
	exitCode: number | undefined,
	flags: { cancelled: boolean; timedOut: boolean },
	control: PowerShellControlMetadata | undefined,
	outputIncomplete: boolean,
): PowerShellResult {
	return {
		...summary,
		exitCode,
		cancelled: flags.cancelled,
		timedOut: flags.timedOut,
		...(control
			? {
					control,
					workingDir: control.finalWorkingDir,
					...(control.movedCwd ? { movedCwd: true } : {}),
				}
			: {}),
		...(outputIncomplete ? { outputIncomplete: true } : {}),
	};
}

/**
 * Run one prepared native PowerShell launch through the client's ACP terminal.
 *
 * The launch's environment is intentionally not forwarded: it is the host
 * environment and can carry the session-private environment-journal path. The
 * caller keeps ownership of `launch` and remains responsible for `dispose()`.
 */
export async function executePowerShellAcpTerminal(
	launch: PowerShellLaunch,
	options: PowerShellAcpTerminalOptions,
): Promise<PowerShellResult> {
	validateOptions(options);
	const executable = launch.argv[0];
	if (!executable) throw new Error("A PowerShell launch must contain an executable at argv[0].");
	const { clientBridge } = options;
	if (!clientBridge.capabilities.terminal || !clientBridge.createTerminal) {
		throw new Error("The client bridge does not advertise the ACP terminal capability.");
	}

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

	try {
		const finishWithoutCreate = async (timedOut: boolean): Promise<PowerShellResult> => {
			const summary = await sink.dump(timedOut ? formatTimeoutNotice(options.timeout) : "cancelled");
			return powerShellResult(summary, undefined, { cancelled: !timedOut, timedOut }, undefined, false);
		};

		if (options.signal?.aborted) return await finishWithoutCreate(false);

		const { promise: timeoutPromise, resolve: resolveTimeout } = Promise.withResolvers<{ kind: "timeout" }>();
		const timeoutMs = options.timeout;
		const timeoutTimer =
			timeoutMs !== undefined && timeoutMs > 0
				? setTimeout(() => resolveTimeout({ kind: "timeout" }), timeoutMs)
				: undefined;
		const { promise: aborted, resolve: resolveAborted } = Promise.withResolvers<void>();
		let handle: ClientBridgeTerminalHandle | undefined;
		let killStarted = false;
		const fireKill = (): Promise<void> => {
			if (killStarted) return Promise.resolve();
			const currentHandle = handle;
			if (!currentHandle) return Promise.resolve();
			killStarted = true;
			try {
				return Promise.resolve(currentHandle.kill()).catch((error: unknown) => {
					logger.warn("ACP terminal kill failed", { terminalId: currentHandle.terminalId, error });
				});
			} catch (error) {
				logger.warn("ACP terminal kill failed", { terminalId: currentHandle.terminalId, error });
				return Promise.resolve();
			}
		};
		const cleanupLateCreate = (create: Promise<ClientBridgeTerminalHandle>): void => {
			void create
				.then(async lateHandle => {
					const kill = (() => {
						try {
							return Promise.resolve(lateHandle.kill()).catch((error: unknown) => {
								logger.warn("ACP terminal kill failed", { terminalId: lateHandle.terminalId, error });
							});
						} catch (error) {
							logger.warn("ACP terminal kill failed", { terminalId: lateHandle.terminalId, error });
							return Promise.resolve();
						}
					})();
					await withinGrace(kill, KILL_GRACE_MS);
					const release = (() => {
						try {
							return Promise.resolve(lateHandle.release()).catch((error: unknown) => {
								logger.warn("ACP terminal release failed", { terminalId: lateHandle.terminalId, error });
							});
						} catch (error) {
							logger.warn("ACP terminal release failed", { terminalId: lateHandle.terminalId, error });
							return Promise.resolve();
						}
					})();
					await withinGrace(release, KILL_GRACE_MS);
				})
				.catch((error: unknown) => {
					logger.warn("ACP terminal create failed after cancellation", { error });
				});
		};
		const onAbortSignal = (): void => {
			resolveAborted();
			void fireKill();
		};
		options.signal?.addEventListener("abort", onAbortSignal, { once: true });

		try {
			const create = clientBridge.createTerminal({
				command: executable,
				args: launch.argv.slice(1),
				...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
				outputByteLimit: options.outputByteLimit ?? DEFAULT_MAX_BYTES,
			});
			const created = await Promise.race([
				create.then(createdHandle => ({ kind: "created" as const, handle: createdHandle })),
				timeoutPromise,
				aborted.then(() => ({ kind: "aborted" as const })),
			]);
			if (created.kind === "aborted") {
				cleanupLateCreate(create);
				return await finishWithoutCreate(false);
			}
			if (created.kind === "timeout") {
				cleanupLateCreate(create);
				return await finishWithoutCreate(true);
			}

			handle = created.handle;
			const state: { outcome?: TerminalOutcome; wake?: () => void } = {};
			const settle = (next: TerminalOutcome): void => {
				state.outcome ??= next;
				state.wake?.();
			};
			void handle.waitForExit().then(
				status => settle({ kind: "exit", status }),
				(error: unknown) => settle({ kind: "failed", error }),
			);
			void timeoutPromise.then(settle);
			void aborted.then(() => settle({ kind: "aborted" }));

			const snapshots = new CumulativeTerminalOutput();
			let lastPolledOutput: ClientBridgeTerminalOutput = { output: "", truncated: false };
			let finalOutputFailed = false;
			const pushOutput = (terminalOutput: ClientBridgeTerminalOutput): void => {
				const delta = snapshots.push(terminalOutput.output, terminalOutput.truncated);
				if (delta) sink.push(delta);
				lastPolledOutput = terminalOutput;
			};
			const readFinalOutput = async (): Promise<void> => {
				const read = await readOutputWithinGrace(handle!, lastPolledOutput, OUTPUT_SNAPSHOT_GRACE_MS);
				finalOutputFailed ||= read.failed;
				pushOutput(read.output);
			};
			const finishKilled = async (timedOut: boolean): Promise<PowerShellResult> => {
				await withinGrace(fireKill(), KILL_GRACE_MS);
				await readFinalOutput();
				const control = await readControlMetadata(launch.metadataPath);
				const outputIncomplete = snapshots.incomplete || finalOutputFailed;
				const summary = await sink.dump(timedOut ? formatTimeoutNotice(options.timeout) : "cancelled");
				return powerShellResult(summary, undefined, { cancelled: !timedOut, timedOut }, control, outputIncomplete);
			};

			let exitStatus: ClientBridgeTerminalExitStatus | undefined;
			for (;;) {
				if (!state.outcome) {
					const tick = Promise.withResolvers<void>();
					state.wake = tick.resolve;
					void Bun.sleep(options.pollIntervalMs ?? POLL_INTERVAL_MS).then(tick.resolve);
					await tick.promise;
				}
				const outcome = state.outcome;

				if (outcome?.kind === "failed") throw outcome.error;
				if (outcome?.kind === "aborted" || options.signal?.aborted) return await finishKilled(false);
				if (outcome?.kind === "timeout") return await finishKilled(true);
				if (outcome?.kind === "exit") {
					exitStatus = outcome.status;
					break;
				}

				const interrupted = Promise.withResolvers<undefined>();
				state.wake = () => interrupted.resolve(undefined);
				const terminalOutput = await Promise.race([handle.currentOutput(), interrupted.promise]);
				if (terminalOutput === undefined) continue;
				pushOutput(terminalOutput);
			}

			await readFinalOutput();
			const control = await readControlMetadata(launch.metadataPath);
			const exitCode = exitStatus ? exitCodeFromStatus(exitStatus) : undefined;
			const outputIncomplete = snapshots.incomplete || finalOutputFailed;
			const summary = await sink.dump(outputIncomplete ? formatOutputIncompleteNotice(exitCode) : undefined);
			return powerShellResult(summary, exitCode, { cancelled: false, timedOut: false }, control, outputIncomplete);
		} finally {
			if (timeoutTimer) clearTimeout(timeoutTimer);
			options.signal?.removeEventListener("abort", onAbortSignal);
			if (handle) {
				const releaseHandle = handle;
				const release = (() => {
					try {
						return Promise.resolve(releaseHandle.release()).catch((error: unknown) => {
							logger.warn("ACP terminal release failed", { terminalId: releaseHandle.terminalId, error });
						});
					} catch (error) {
						logger.warn("ACP terminal release failed", { terminalId: releaseHandle.terminalId, error });
						return Promise.resolve();
					}
				})();
				await withinGrace(release, KILL_GRACE_MS);
			}
		}
	} finally {
		await sink.dispose();
	}
}

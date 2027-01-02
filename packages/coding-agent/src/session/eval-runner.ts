import type { Agent } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { disposeVmContextsByOwner } from "../eval/js/context-manager";
import { namespaceSessionId as namespaceJsSessionId } from "../eval/js";
import { namespaceSessionId as namespacePythonSessionId } from "../eval/py";
import {
	disposeKernelSessionsByOwner,
	executePython as executePythonCommand,
	type PythonResult,
} from "../eval/py/executor";
import { defaultEvalSessionId } from "../eval/session-id";
import type { ExtensionRunner } from "../extensibility/extensions";
import type { HiddenExecution } from "../secrets/local-command";
import type { ToolSession } from "../tools";
import { outputMeta } from "../tools/output-meta";
import type { PythonExecutionMessage } from "./messages";
import type { SessionManager } from "./session-manager";

import { cfgPythonInterpreter, cfgPythonKernelMode } from "../eval/settings";

/** Capabilities the eval runner borrows from its owning session. */
export interface EvalRunnerHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	extensionRunner(): ExtensionRunner | undefined;
	evalToolSession?: ToolSession;
	isStreaming(): boolean;
	appendSessionMessage(message: PythonExecutionMessage): void;
}

export interface PythonExecuteOptions {
	excludeFromContext?: boolean;
	/** Set when the code carries hidden values: what to record instead, and how to mask the output. */
	hidden?: HiddenExecution;
	/** Receives the `pythonExecution` message the cell is recorded as, once it is persisted or queued for a mid-turn flush. */
	onRecorded?: (message: PythonExecutionMessage) => void;
}

/**
 * Masks output the way every run in `runs` would: a value any of them hid stays masked. Output is
 * masked through each run in turn, and streamed text is held back until no run needs it.
 */
function unionMasking(runs: readonly HiddenExecution[]): Pick<HiddenExecution, "mask" | "holdback"> | undefined {
	if (runs.length <= 1) return runs[0];
	return {
		mask: text => runs.reduce((out, run) => run.mask(out), text),
		holdback: (text, from) => Math.min(...runs.map(run => run.holdback(text, from))),
	};
}

/** Owns user-initiated Python execution and retained eval-kernel lifecycle. */
export class EvalRunner {
	readonly #host: EvalRunnerHost;
	readonly #kernelOwnerId: string;
	#abortControllers = new Set<AbortController>();
	#pendingMessages: PythonExecutionMessage[] = [];
	#activeExecutions = new Set<Promise<unknown>>();
	#disposing = false;
	readonly #disposeStarted = Promise.withResolvers<void>();
	#staleKernelReleaseQueued = false;
	#pendingKernelRelease: Promise<void> | undefined;
	/**
	 * Masking of every hidden run whose values the retained kernel may still hold, in run order. A later run's
	 * output can print a value an earlier run assigned, so all of them apply until the kernels are disposed.
	 */
	#retainedHidden: HiddenExecution[] = [];

	constructor(host: EvalRunnerHost, options: { kernelOwnerId: string }) {
		this.#host = host;
		this.#kernelOwnerId = options.kernelOwnerId;
	}

	/** Executes Python in the session's shared kernel. */
	async executePython(
		code: string,
		onChunk?: (chunk: string) => void,
		options?: PythonExecuteOptions,
	): Promise<PythonResult> {
		const excludeFromContext = options?.excludeFromContext === true;
		const hidden = options?.hidden;
		if (hidden) this.#retainedHidden.push(hidden);
		const masking = unionMasking(this.#retainedHidden);
		const recorded = hidden?.recorded ?? code;
		const cwd = this.#host.sessionManager.getCwd();
		this.assertExecutionAllowed();
		const abortController = new AbortController();
		const execution = (async (): Promise<PythonResult> => {
			const extensionRunner = this.#host.extensionRunner();
			if (extensionRunner?.hasHandlers("user_python")) {
				const hookResult = await extensionRunner.emitUserPython({
					type: "user_python",
					code,
					excludeFromContext,
					cwd,
				});
				this.assertExecutionAllowed();
				if (hookResult?.result) {
					const supplied = masking
						? { ...hookResult.result, output: masking.mask(hookResult.result.output) }
						: hookResult.result;
					this.recordPythonResult(recorded, supplied, options);
					return supplied;
				}
			}
			const result = await executePythonCommand(code, {
				cwd,
				sessionId: namespacePythonSessionId(this.getSessionId()),
				kernelOwnerId: this.#kernelOwnerId,
				kernelMode: cfgPythonKernelMode.get(this.#host.settings),
				interpreter: cfgPythonInterpreter.get(this.#host.settings)?.trim() || undefined,
				settings: this.#host.settings,
				onChunk,
				sanitizeOutput: masking?.mask,
				sanitizeHoldback: masking?.holdback,
				signal: abortController.signal,
				toolSession: this.#host.evalToolSession,
			});
			this.recordPythonResult(recorded, result, options);
			return result;
		})();
		return await this.trackExecution(execution, abortController);
	}

	/** Rejects new eval work once session disposal begins. */
	assertExecutionAllowed(): void {
		if (this.#disposing) throw new Error("Python execution is unavailable while session disposal is in progress");
	}

	/** Tracks externally started Python work so disposal can await and abort it. */
	trackExecution<T>(execution: Promise<T>, abortController: AbortController): Promise<T> {
		this.#abortControllers.add(abortController);
		this.#activeExecutions.add(execution);
		void execution.then(
			() => {
				this.#abortControllers.delete(abortController);
				this.#activeExecutions.delete(execution);
			},
			() => {
				this.#abortControllers.delete(abortController);
				this.#activeExecutions.delete(execution);
			},
		);
		return execution;
	}

	/** Records a Python execution result in session history. */
	recordPythonResult(code: string, result: PythonResult, options?: PythonExecuteOptions): void {
		const meta = outputMeta().truncationFromSummary(result, { direction: "tail" }).get();
		const message: PythonExecutionMessage = {
			role: "pythonExecution",
			code,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			meta,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};
		if (this.#host.isStreaming()) {
			this.#pendingMessages.push(message);
		} else {
			this.#host.appendSessionMessage(message);
		}
		try {
			options?.onRecorded?.(message);
		} catch (error) {
			logger.error("python onRecorded callback failed", { error: String(error) });
		}
	}

	/** Cancels every running Python execution. */
	abort(): void {
		for (const abortController of this.#abortControllers) abortController.abort();
	}

	/** Whether a Python execution is currently running. */
	get isRunning(): boolean {
		return this.#abortControllers.size > 0;
	}

	/** Whether Python results are waiting for a safe persistence boundary. */
	get hasPendingMessages(): boolean {
		return this.#pendingMessages.length > 0;
	}

	/** Returns the stable owner shared by eval and session-owned tools. */
	getKernelOwnerId(): string {
		return this.#kernelOwnerId;
	}

	/** Returns this session's eval executor id, shared by the eval tool and user Python shortcuts. */
	getSessionId(): string {
		return defaultEvalSessionId({
			cwd: this.#host.sessionManager.getCwd(),
			getSessionFile: () => this.#host.sessionManager.getSessionFile() ?? null,
		});
	}

	/** Flushes deferred Python results into agent state and persistence. */
	flushPending(): void {
		if (this.#pendingMessages.length === 0) return;
		for (const message of this.#pendingMessages) this.#host.appendSessionMessage(message);
		this.#pendingMessages = [];
	}

	/** Prevents new Python executions before asynchronous disposal starts. */
	beginDispose(): void {
		this.#disposing = true;
		this.#disposeStarted.resolve();
	}

	/**
	 * Shuts down retained kernels this owner holds under any eval session id but the current one.
	 *
	 * Kernels are keyed by {@link getSessionId}, so once a session transition changes it (or
	 * rolls back after a hook started a kernel for the abandoned target) those kernels are
	 * unreachable and would hold a live process until the session is disposed. The release
	 * waits for in-flight eval work to settle and reads the current id only then, so a cell
	 * still running in a departed kernel finishes, and a kernel started for the adopted
	 * session, e.g. by a `session_switch` hook, is kept.
	 */
	releaseStaleKernels(): void {
		if (this.#disposing || this.#staleKernelReleaseQueued) return;
		this.#staleKernelReleaseQueued = true;
		const previousRelease = this.#pendingKernelRelease;
		const release = (async () => {
			await previousRelease;
			const idle = await this.waitForIdleUnlessDisposing();
			this.#staleKernelReleaseQueued = false;
			if (!idle) return;
			// Selection runs synchronously inside both calls, before any eval work can start.
			const sessionId = this.getSessionId();
			const results = await Promise.allSettled([
				disposeKernelSessionsByOwner(this.#kernelOwnerId, {
					keepSessionId: namespacePythonSessionId(sessionId),
				}),
				disposeVmContextsByOwner(this.#kernelOwnerId, { keepSessionId: namespaceJsSessionId(sessionId) }),
			]);
			for (const result of results) {
				if (result.status === "rejected") {
					logger.warn("Failed to release stale eval kernels", { error: String(result.reason) });
				}
			}
		})();
		this.#pendingKernelRelease = release;
		void release.finally(() => {
			if (this.#pendingKernelRelease === release) this.#pendingKernelRelease = undefined;
		});
	}

	/** Waits for active work and disposes every retained eval kernel owned by the session. */
	async disposeKernels(): Promise<void> {
		await this.#pendingKernelRelease;
		const settled = await this.#prepareExecutionsForDispose();
		if (!settled) {
			logger.warn("Detaching retained eval-kernel ownership during dispose while eval execution is still active");
		}
		const results = await Promise.allSettled([
			disposeKernelSessionsByOwner(this.#kernelOwnerId),
			disposeVmContextsByOwner(this.#kernelOwnerId),
		]);
		const errors: unknown[] = [];
		for (const result of results) if (result.status === "rejected") errors.push(result.reason);
		if (errors.length > 0) throw new AggregateError(errors, "Failed to dispose one or more eval kernels");
		this.#retainedHidden = [];
	}

	/** Resolves true once no eval work is active, or false as soon as disposal begins. */
	async waitForIdleUnlessDisposing(): Promise<boolean> {
		while (this.#activeExecutions.size > 0 && !this.#disposing) {
			await Promise.race([Promise.allSettled(Array.from(this.#activeExecutions)), this.#disposeStarted.promise]);
		}
		return !this.#disposing;
	}

	async #waitForExecutionsToSettle(timeoutMs: number): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (this.#activeExecutions.size > 0) {
			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) return false;
			const settled = await Promise.race([
				Promise.allSettled(Array.from(this.#activeExecutions)).then(() => true),
				Bun.sleep(remainingMs).then(() => false),
			]);
			if (!settled && this.#activeExecutions.size > 0) return false;
		}
		return true;
	}

	async #prepareExecutionsForDispose(): Promise<boolean> {
		if (!(await this.#waitForExecutionsToSettle(3_000))) {
			logger.warn("Aborting active Python execution during dispose before retained kernel cleanup");
			this.abort();
			if (!(await this.#waitForExecutionsToSettle(1_000))) {
				logger.warn(
					"Python execution is still active after dispose aborted all active runs; retained kernel ownership will still be detached",
				);
				return false;
			}
		}
		return true;
	}
}

import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { postmortem, untilAborted } from "@oh-my-pi/pi-utils";
import type { DesktopCapabilities } from "@oh-my-pi/pi-natives";
import { closeDesktopEventTaps, desktopEscapeStops, forgetDesktopEscapeStops } from "@oh-my-pi/pi-natives/desktop";
import { withTimeout } from "@oh-my-pi/pi-utils/async";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { cfgJudgmentAttemptTimeoutMs } from "../../config/model-settings";
import {
	createAiPermissionJudge,
	executeTimeApprovalSettings,
	type PermissionDecision,
	PermissionNudgeError,
	type PermissionRequest,
	permissionService,
	requestPermissionPrompt,
} from "../../permissions";
import { listenWorkerErrors } from "../../subprocess/worker-client";
import type { ToolSession } from "../index";
import { ToolAbortError, ToolError, toWorkerErrorPayload } from "../tool-errors";
import {
	COMPUTER_WORKER_ARG,
	type ComputerEscapeScope,
	type ComputerRunResult,
	type ComputerSessionSnapshot,
	type ComputerWorkerInbound,
	type ComputerWorkerOutbound,
	type ControlVerdict,
	ESCAPE_AFTER_CALL_MESSAGE,
	ESCAPE_REFUSED_MESSAGE,
	ESCAPE_STOPPED_MESSAGE,
	type RunErrorPayload,
	type ToolReply,
} from "./protocol";

const START_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 1_500;
const GRACE_MS = 750;
const SMOKE_TIMEOUT_MS = 5_000;
// A capabilities request only ensures the native session and reads a getter, but
// the first ensure may load the desktop addon, so it shares the start budget.
const CAPABILITIES_TIMEOUT_MS = 10_000;
const RESTART_MESSAGE = "computer worker restarted; captures and ax refs were reset";

/** Runs desktop scripts and owns their persistent worker session. */
export interface ComputerController {
	run(
		code: string,
		timeoutMs: number,
		snapshot: ComputerSessionSnapshot,
		signal?: AbortSignal,
		context?: AgentToolContext,
	): Promise<ComputerRunResult>;
	revokeControl?(): Promise<void>;
	/** The owner's agent turn `turn` ended: let the display sleep now, keeping control, refs and the worker. */
	releaseDisplay?(turn: number): void;
	/**
	 * Turn `from` stopped for a dialog and went on as `turn`: a run of `from` active or starting holds the display
	 * again.
	 */
	resumeDisplay?(from: number, turn: number): void;
	/** The user's message acknowledges every Escape stop so far, lifting the refusal they set. */
	resumeAfterEscape?(): void;
	capabilities(snapshot: ComputerSessionSnapshot, signal?: AbortSignal): Promise<DesktopCapabilities | undefined>;
	/**
	 * Ends the desktop session the model sees (`computer.close()`): its handles, frames, refs and control go, the
	 * user's Escape stops stay, and the next call opens a new session.
	 */
	reset(): Promise<void>;
	/** Ends the controller for good when its agent session is disposed; later calls fail. */
	close(): Promise<void>;
}

/** Minimal Bun worker lifecycle surface used by the supervisor. */
export interface ComputerWorkerHandle {
	send(message: ComputerWorkerInbound): void;
	onMessage(handler: (message: ComputerWorkerOutbound) => void): () => void;
	onError(handler: (error: Error) => void): () => void;
	terminate(): Promise<void>;
}

/** Startup and shutdown deadlines for a computer worker. */
export interface ComputerSupervisorTimeouts {
	startMs: number;
	closeMs: number;
}

const DEFAULT_TIMEOUTS: ComputerSupervisorTimeouts = { startMs: START_TIMEOUT_MS, closeMs: CLOSE_TIMEOUT_MS };

/** Dispatches a tool call requested from desktop JavaScript. */
export type ComputerSessionToolCaller = (
	name: string,
	args: unknown,
	options: { session: ToolSession; signal?: AbortSignal; emitStatus?: () => void },
) => Promise<unknown>;

/** Native physical-Escape stop counts, read on the host so they outlive the worker that observed them. */
export interface ComputerEscapeStops {
	read(key: string): number;
	forget(key: string): void;
}

const NATIVE_ESCAPE_STOPS: ComputerEscapeStops = { read: desktopEscapeStops, forget: forgetDesktopEscapeStops };

/** Creates an isolated computer worker handle. */
export type ComputerWorkerFactory = () => ComputerWorkerHandle;

interface PendingRun {
	resolve(value: ComputerRunResult): void;
	reject(error: unknown): void;
	signal?: AbortSignal;
	toolCalls: Map<string, AbortController>;
	context?: AgentToolContext;
}

interface PendingCapabilities {
	resolve(value: DesktopCapabilities | undefined): void;
	reject(error: unknown): void;
}

function wrapWorker(worker: Worker): ComputerWorkerHandle {
	return {
		send(message) {
			worker.postMessage(message);
		},
		onMessage(handler) {
			const listener = (event: MessageEvent): void => handler(event.data as ComputerWorkerOutbound);
			worker.addEventListener("message", listener);
			return () => worker.removeEventListener("message", listener);
		},
		onError(handler) {
			return listenWorkerErrors(worker, handler, {
				event: event => (event.error instanceof Error ? event.error : new Error(event.message)),
				messageError: data => new Error(`Computer worker message error: ${String(data)}`),
				exit: () => new Error("Computer worker exited"),
			});
		},
		async terminate() {
			worker.terminate();
		},
	};
}

let closesEventTapsAtExit = false;

/** Spawns the computer worker through the active CLI host when available. */
export function spawnComputerWorker(): ComputerWorkerHandle {
	if (!closesEventTapsAtExit) {
		closesEventTapsAtExit = true;
		// A macOS event tap the worker's session still holds when this process dies makes WindowServer deliver the
		// key the user is typing at that moment twice or more. Bun's process.exit runs no native exit hook, and the
		// worker's own exit handlers do not run when the main thread exits, so the taps are closed from here.
		postmortem.register("computer-event-taps", () => closeDesktopEventTaps(), { exitOnly: true });
	}
	const hostEntry = workerHostEntry();
	const worker = hostEntry
		? new Worker(hostEntry, { type: "module", argv: [COMPUTER_WORKER_ARG] })
		: new Worker(new URL("./worker-entry.ts", import.meta.url).href, { type: "module" });
	return wrapWorker(worker);
}

/** Whether an error message already carries the user's Escape stop, as the worker reports it. */
function escapeReported(message: string): boolean {
	return message.includes(ESCAPE_STOPPED_MESSAGE) || message.includes(ESCAPE_AFTER_CALL_MESSAGE);
}

function errorFromPayload(payload: RunErrorPayload): Error {
	const error = payload.isAbort
		? new ToolAbortError(payload.message)
		: payload.isToolError
			? new ToolError(payload.message)
			: new Error(payload.message);
	error.name = payload.name;
	if (payload.stack) error.stack = payload.stack;
	return error;
}

/** Supervises one lazy, crash-isolated computer worker per agent session. */
export class ComputerSupervisor implements ComputerController {
	readonly #session: ToolSession;
	readonly #createWorker: ComputerWorkerFactory;
	readonly #callSessionTool: ComputerSessionToolCaller;
	readonly #timeouts: ComputerSupervisorTimeouts;
	#worker?: ComputerWorkerHandle;
	#startPromise?: Promise<void>;
	#startReject?: (error: unknown) => void;
	#startResolve?: () => void;
	#pendingCapabilities = new Map<string, PendingCapabilities>();
	#pending = new Map<string, PendingRun>();
	#revocations = new Map<string, () => void>();
	/**
	 * Snapshots of runs waiting for the worker to start: a resume the worker gets before their `run` would find
	 * nothing to hold, so it moves them to the turn that went on here.
	 */
	readonly #startingRuns = new Set<ComputerSessionSnapshot>();
	#nextId = 0;
	#controlEpoch = 0;
	readonly #escapeStops: ComputerEscapeStops;
	/** Key the worker's native sessions count the user's Escape stops under. */
	readonly #escapeKey = `computer-${Snowflake.next()}`;
	/** Stops the user's latest message acknowledged; any more refuse every call. */
	#acknowledgedEscapeStops = 0;
	/** A worker was started, so its sessions may have counted stops under the key. */
	#started = false;
	#closed = false;
	#unsubscribeMessage?: () => void;
	#unsubscribeError?: () => void;

	constructor(
		session: ToolSession,
		createWorker: ComputerWorkerFactory = spawnComputerWorker,
		timeouts: ComputerSupervisorTimeouts = DEFAULT_TIMEOUTS,
		callSessionTool: ComputerSessionToolCaller = async () => {
			throw new ToolError("Computer session tool bridge is unavailable");
		},
		escapeStops: ComputerEscapeStops = NATIVE_ESCAPE_STOPS,
	) {
		this.#session = session;
		this.#createWorker = createWorker;
		this.#timeouts = timeouts;
		this.#callSessionTool = callSessionTool;
		this.#escapeStops = escapeStops;
	}

	/** Whether the user pressed Escape since their latest message; read live, so a stop no run reported still counts. */
	#escapeStopped(): boolean {
		return this.#started && this.#escapeStops.read(this.#escapeKey) > this.#acknowledgedEscapeStops;
	}

	#escapeScope(): ComputerEscapeScope {
		return { key: this.#escapeKey, acknowledged: this.#acknowledgedEscapeStops };
	}

	/** Refuses a call on a closed session, after the user's Escape stop, or already aborted. */
	#admit(signal?: AbortSignal): void {
		if (this.#closed) throw new ToolError("Computer session is closed");
		if (this.#escapeStopped()) throw new ToolError(ESCAPE_REFUSED_MESSAGE);
		if (signal?.aborted) throw new ToolAbortError();
	}

	async capabilities(
		snapshot: ComputerSessionSnapshot,
		signal?: AbortSignal,
	): Promise<DesktopCapabilities | undefined> {
		this.#admit(signal);
		await this.#start();
		if (signal?.aborted) throw new ToolAbortError();

		const id = `computer-cap-${++this.#nextId}`;
		const { promise, resolve, reject } = Promise.withResolvers<DesktopCapabilities | undefined>();
		this.#pendingCapabilities.set(id, { resolve, reject });
		const abort = (): void => reject(signal?.reason instanceof Error ? signal.reason : new ToolAbortError());
		if (signal?.aborted) abort();
		else signal?.addEventListener("abort", abort, { once: true });
		try {
			this.#safeSend({ type: "capabilities", id, session: snapshot, escape: this.#escapeScope() });
			const capabilities = await withTimeout(
				promise,
				CAPABILITIES_TIMEOUT_MS,
				"Timed out fetching computer capabilities",
			);
			// The worker checks for the user's Escape only during runs, so a stop while this was in flight is read here.
			if (this.#escapeStopped()) throw new ToolError(ESCAPE_REFUSED_MESSAGE);
			return capabilities;
		} finally {
			signal?.removeEventListener("abort", abort);
			this.#pendingCapabilities.delete(id);
		}
	}

	async run(
		code: string,
		timeoutMs: number,
		snapshot: ComputerSessionSnapshot,
		signal?: AbortSignal,
		context?: AgentToolContext,
	): Promise<ComputerRunResult> {
		this.#admit(signal);
		const epoch = this.#controlEpoch;
		const session = { ...snapshot };
		this.#startingRuns.add(session);
		try {
			await this.#start();
		} finally {
			this.#startingRuns.delete(session);
		}
		if (signal?.aborted || epoch !== this.#controlEpoch) throw new ToolAbortError();

		const id = `computer-${++this.#nextId}`;
		const { promise, resolve, reject } = Promise.withResolvers<ComputerRunResult>();
		const pending: PendingRun = { resolve, reject, signal, context, toolCalls: new Map() };
		this.#pending.set(id, pending);
		const abort = (): void => {
			this.#safeSend({ type: "abort", id });
			for (const controller of pending.toolCalls.values()) controller.abort(signal?.reason);
		};
		if (signal?.aborted) abort();
		else signal?.addEventListener("abort", abort, { once: true });

		try {
			this.#worker?.send({ type: "run", id, code, timeoutMs, session, escape: this.#escapeScope() });
			let result: ComputerRunResult;
			try {
				result = await this.#raceWithGrace(promise, timeoutMs);
			} catch (error) {
				// The worker's own stop report already carries what the stopped operation said.
				if ((error instanceof Error && escapeReported(error.message)) || !this.#escapeStopped()) throw error;
				// What the worker said went wrong (input that landed in part, a timeout) stays first; its abort adds nothing.
				const own = error instanceof Error && !(error instanceof ToolAbortError) ? error.message : undefined;
				throw new ToolError(own ? `${own}\n\n${ESCAPE_STOPPED_MESSAGE}` : ESCAPE_STOPPED_MESSAGE);
			}
			if (!this.#escapeStopped()) return result;
			// The stop landed after the script finished, its input out: keep what it did, led by the user's stop.
			const { error } = result;
			if (!error)
				return { ...result, displays: [{ type: "text", text: ESCAPE_AFTER_CALL_MESSAGE }, ...result.displays] };
			if (escapeReported(error.message)) return result;
			if (error.isAbort) {
				const stop = { name: "ToolError", message: ESCAPE_STOPPED_MESSAGE, isToolError: true, isAbort: false };
				return { ...result, error: stop };
			}
			return { ...result, error: { ...error, message: `${error.message}\n\n${ESCAPE_STOPPED_MESSAGE}` } };
		} finally {
			signal?.removeEventListener("abort", abort);
			this.#pending.delete(id);
		}
	}

	#start(): Promise<void> {
		if (this.#startPromise) return this.#startPromise;
		const started = Promise.withResolvers<void>();
		this.#started = true;
		this.#startReject = started.reject;
		this.#startResolve = started.resolve;
		try {
			logger.debug("Starting computer worker");
			const worker = this.#createWorker();
			this.#worker = worker;
			this.#unsubscribeMessage = worker.onMessage(message => this.#handleMessage(message));
			this.#unsubscribeError = worker.onError(error => {
				logger.warn("Computer worker failed", { error: error.message });
				void this.#terminate(error);
			});
		} catch (error) {
			started.reject(error);
		}
		this.#startPromise = withTimeout(
			started.promise,
			this.#timeouts.startMs,
			"Timed out starting computer worker",
		).catch(async error => {
			await this.#terminate(error);
			throw error;
		});
		return this.#startPromise;
	}

	#handleMessage(message: ComputerWorkerOutbound): void {
		switch (message.type) {
			case "ready":
				this.#startResolve?.();
				this.#startResolve = undefined;
				this.#startReject = undefined;
				return;
			case "control-revoked":
				this.#revocations.get(message.id)?.();
				this.#revocations.delete(message.id);
				return;
			case "result": {
				const pending = this.#pending.get(message.id);
				if (!pending) return;
				for (const controller of pending.toolCalls.values())
					controller.abort(new ToolAbortError("Computer run ended"));
				this.#pending.delete(message.id);
				if (message.ok) pending.resolve(message.payload);
				else if (message.output && (message.output.displays.length > 0 || message.output.screenshots.length > 0)) {
					pending.resolve({ ...message.output, error: message.error });
				} else pending.reject(errorFromPayload(message.error));
				return;
			}
			case "capabilities": {
				const pending = this.#pendingCapabilities.get(message.id);
				if (!pending) return;
				this.#pendingCapabilities.delete(message.id);
				if (message.ok) pending.resolve(message.capabilities);
				else pending.reject(errorFromPayload(message.error));
				return;
			}
			case "control-request": {
				const pending = this.#pending.get(message.runId);
				if (pending)
					void this.#serve(message.id, pending, controller => this.#controlVerdict(message, pending, controller));
				return;
			}
			case "tool-call": {
				const pending = this.#pending.get(message.runId);
				if (!pending) {
					const error = {
						name: "ToolError",
						message: "No active run for tool call",
						isToolError: true,
						isAbort: false,
					};
					this.#reply(message.id, { ok: false, error });
					return;
				}
				void this.#serve(message.id, pending, controller =>
					this.#callSessionTool(message.name, message.args, {
						session: this.#session,
						signal: controller.signal,
						emitStatus: () => {},
					}),
				);
			}
		}
	}

	#reply(id: string, reply: ToolReply): void {
		this.#safeSend({ type: "tool-reply", id, reply });
	}

	/** Answers worker request `id` of run `pending` under a controller its run's abort reaches; a throw replies as an error. */
	async #serve(
		id: string,
		pending: PendingRun,
		answer: (controller: AbortController) => Promise<unknown>,
	): Promise<void> {
		const controller = new AbortController();
		pending.toolCalls.set(id, controller);
		const onAbort = (): void => controller.abort(pending.signal?.reason);
		if (pending.signal?.aborted) onAbort();
		else pending.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			this.#reply(id, { ok: true, value: await answer(controller) });
		} catch (error) {
			this.#reply(id, { ok: false, error: toWorkerErrorPayload(error) });
		} finally {
			pending.toolCalls.delete(id);
			pending.signal?.removeEventListener("abort", onAbort);
		}
	}

	async #controlVerdict(
		message: Extract<ComputerWorkerOutbound, { type: "control-request" }>,
		pending: PendingRun,
		controller: AbortController,
	): Promise<ControlVerdict> {
		const hasPositiveBudget = message.timeoutMs > 0;
		const deadlineAt = Date.now() + Math.max(0, message.timeoutMs);
		const answerDeadline = hasPositiveBudget ? AbortSignal.timeout(message.timeoutMs) : undefined;
		const evalSignal = answerDeadline ? AbortSignal.any([controller.signal, answerDeadline]) : controller.signal;
		const context = pending.context ?? this.#session.getToolContext?.();
		const approvalOptions = executeTimeApprovalSettings(context, this.#session.settings);
		const approvalSettings = approvalOptions.settings;
		const sanitizeText = context?.toolSecrets?.sanitizeText;
		const displayReason = sanitizeText ? sanitizeText(message.reason) : message.reason;
		const privateApproval = displayReason !== message.reason;
		const configuredJudgeTimeoutMs = approvalSettings ? cfgJudgmentAttemptTimeoutMs.get(approvalSettings) : undefined;
		const judgeTimeoutMs =
			hasPositiveBudget && configuredJudgeTimeoutMs !== undefined
				? Math.min(configuredJudgeTimeoutMs, message.timeoutMs)
				: hasPositiveBudget
					? message.timeoutMs
					: configuredJudgeTimeoutMs;
		const judge = this.#session.getJudge
			? createAiPermissionJudge(
					() => this.#session.getJudge?.("tool-interceptor", approvalSettings),
					"computer.control",
					{ reason: displayReason },
					{
						timeoutMs: judgeTimeoutMs,
						warnScope: approvalSettings,
						...(sanitizeText ? { sanitizeText } : {}),
					},
				)
			: undefined;
		const realSessionId =
			(context?.sessionManager?.getSessionId?.() ?? this.#session.getSessionId?.() ?? undefined) || undefined;
		const permissionSessionId = realSessionId ?? "__computer__";
		const request: PermissionRequest = {
			session_id: permissionSessionId,
			channel: "computer",
			subject: { kind: "capability", name: "computer.control", tier: "exec" },
			args: { reason: message.reason },
			targets: [],
			restriction_paths: [],
			available_tools: context?.toolNames ?? [],
			provider_safety_checks: [],
			has_ui: Boolean(context?.ui) && context?.hasUI !== false,
			auto_approve: context?.autoApprove === true,
			acp_bypass: false,
			...(privateApproval ? { private_approval: true, project_args: { reason: displayReason } } : {}),
		};
		let decision: PermissionDecision;
		try {
			if (!hasPositiveBudget) {
				const cachedDiscovery = permissionService.getCachedPluginDiscovery(this.#session.cwd);
				if (!cachedDiscovery) {
					return controller.signal.aborted || this.#pending.get(message.runId) !== pending
						? "denied"
						: "unanswered";
				}
				decision = permissionService.evaluateSync(request, {
					...approvalOptions,
					cwd: this.#session.cwd,
					pluginDiscovery: cachedDiscovery,
				});
				if (decision.judge_checks && decision.judge_checks.length > 0 && decision.action !== "deny") {
					return controller.signal.aborted || this.#pending.get(message.runId) !== pending
						? "denied"
						: "unanswered";
				}
			} else {
				decision = await untilAborted(evalSignal, () =>
					permissionService.evaluate(request, {
						...approvalOptions,
						cwd: this.#session.cwd,
						judge,
						signal: evalSignal,
						...(sanitizeText ? { sanitizeText } : {}),
					}),
				);
			}
		} catch (error) {
			if (answerDeadline?.aborted && !controller.signal.aborted) {
				return this.#pending.get(message.runId) !== pending ? "denied" : "unanswered";
			}
			throw error;
		}
		let verdict: ControlVerdict;
		if (decision.action === "approve") {
			verdict = "approved";
		} else if (decision.action === "deny") {
			verdict = "denied";
		} else if (decision.action === "nudge") {
			const nudgeKey = permissionService.recordDecisionNudge(
				permissionSessionId,
				decision,
				"computer.control",
				approvalSettings,
			);
			throw new PermissionNudgeError(decision, nudgeKey);
		} else if (!context?.ui || context.hasUI === false) {
			verdict = "no-ui";
		} else {
			const remainingMs = deadlineAt - Date.now();
			if (!hasPositiveBudget || answerDeadline?.aborted || remainingMs <= 0) {
				// The run has no time left to wait in; a prompt would close before anyone could answer it.
				verdict = "unanswered";
			} else {
				// The prompt closes before the run's deadline, so the script hears that nobody answered.
				const effectiveMs =
					decision.prompt?.timeout_ms !== undefined && decision.prompt.timeout_ms > 0
						? Math.min(remainingMs, decision.prompt.timeout_ms)
						: remainingMs;
				const promptDeadline = AbortSignal.timeout(effectiveMs);
				const signal = answerDeadline
					? AbortSignal.any([controller.signal, answerDeadline, promptDeadline])
					: AbortSignal.any([controller.signal, promptDeadline]);
				let approved = false;
				// A custom prompt's own timeout can close the dialog before `deadline` fires; nobody answered either way.
				let timedOut = false;
				try {
					const hasCustomPrompt = Boolean(
						decision.prompt?.options?.length ||
						decision.prompt?.title ||
						decision.prompt?.details?.length ||
						decision.prompt?.once_label ||
						decision.reason,
					);
					if (!signal.aborted && hasCustomPrompt) {
						const title = "Allow foreground computer control?";
						const sanitizedReason = decision.reason
							? sanitizeText
								? sanitizeText(decision.reason)
								: decision.reason
							: "";
						const reasonLine = sanitizedReason ? `\nReason: ${sanitizedReason}` : "";
						const body = `${displayReason}${reasonLine}\n\nFor this task only. Use the host interrupt to stop and revoke control. This does not authorize external side effects.`;
						const outcome = await untilAborted(signal, () =>
							requestPermissionPrompt(
								context.ui!,
								{
									...decision.prompt,
									timeout_ms: effectiveMs,
								},
								{
									full: `${title}\n${body}`,
									compact: `${title}\n${displayReason}${reasonLine}`,
									signal,
									...(sanitizeText ? { sanitizeText } : {}),
								},
							),
						);
						approved = outcome.approved;
						timedOut = outcome.timedOut;
						const grantsToRecord = privateApproval
							? []
							: realSessionId !== undefined
								? outcome.grantsToRecord
								: outcome.grantsToRecord.filter(g => g.scope === "persistent");
						if (outcome.approved && grantsToRecord.length > 0) {
							permissionService.recordGrants(permissionSessionId, grantsToRecord, approvalSettings);
						}
					} else if (!signal.aborted) {
						approved =
							(await untilAborted(signal, () =>
								context.ui!.confirm(
									"Allow foreground computer control?",
									`${displayReason}\n\nFor this task only. Use the host interrupt to stop and revoke control. This does not authorize external side effects.`,
									{ signal },
								),
							)) === true;
					}
				} catch (error) {
					if ((!promptDeadline.aborted && !answerDeadline?.aborted) || controller.signal.aborted) throw error;
				}
				verdict = approved
					? "approved"
					: promptDeadline.aborted || answerDeadline?.aborted || timedOut
						? "unanswered"
						: "denied";
			}
		}
		return controller.signal.aborted || this.#pending.get(message.runId) !== pending ? "denied" : verdict;
	}

	async revokeControl(): Promise<void> {
		this.#controlEpoch += 1;
		for (const pending of this.#pending.values()) {
			for (const controller of pending.toolCalls.values()) controller.abort(new ToolAbortError());
		}
		if (!this.#worker) return;
		const id = `computer-revoke-${++this.#nextId}`;
		const acknowledged = Promise.withResolvers<void>();
		this.#revocations.set(id, acknowledged.resolve);
		this.#safeSend({ type: "revoke-control", id });
		try {
			await withTimeout(acknowledged.promise, CLOSE_TIMEOUT_MS, "Timed out revoking computer control");
		} catch (error) {
			await this.#terminate(error);
		} finally {
			this.#revocations.delete(id);
		}
	}

	releaseDisplay(turn: number): void {
		this.#safeSend({ type: "release-display", turn });
	}

	resumeDisplay(from: number, turn: number): void {
		for (const starting of this.#startingRuns) if (starting.displayTurn === from) starting.displayTurn = turn;
		this.#safeSend({ type: "resume-display", from, turn });
	}

	resumeAfterEscape(): void {
		if (!this.#started) return;
		try {
			this.#acknowledgedEscapeStops = this.#escapeStops.read(this.#escapeKey);
		} catch {
			// An addon that cannot report the count (stale or missing) keeps the acknowledgement it had;
			// the user's message must still reach the session, and the next call surfaces the addon error.
		}
	}

	#safeSend(message: ComputerWorkerInbound): void {
		try {
			this.#worker?.send(message);
		} catch (error) {
			logger.debug("Computer worker send failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	async #raceWithGrace(promise: Promise<ComputerRunResult>, timeoutMs: number): Promise<ComputerRunResult> {
		const timeoutSignal = AbortSignal.timeout(timeoutMs + GRACE_MS);
		const timeout = Promise.withResolvers<never>();
		const onTimeout = (): void => timeout.reject(new ToolError(RESTART_MESSAGE));
		timeoutSignal.addEventListener("abort", onTimeout, { once: true });
		try {
			return await Promise.race([promise, timeout.promise]);
		} catch (error) {
			if (error instanceof ToolError && error.message === RESTART_MESSAGE) await this.#terminate(error);
			throw error;
		} finally {
			timeoutSignal.removeEventListener("abort", onTimeout);
		}
	}

	async #terminate(reason: unknown): Promise<void> {
		const worker = this.#worker;
		this.#worker = undefined;
		this.#startPromise = undefined;
		this.#startReject?.(reason);
		this.#startReject = undefined;
		this.#startResolve = undefined;
		this.#unsubscribeMessage?.();
		this.#unsubscribeMessage = undefined;
		this.#unsubscribeError?.();
		this.#unsubscribeError = undefined;
		for (const pending of this.#pending.values()) {
			for (const controller of pending.toolCalls.values()) controller.abort(reason);
			pending.reject(reason);
		}
		this.#pending.clear();
		for (const pending of this.#pendingCapabilities.values()) pending.reject(reason);
		this.#pendingCapabilities.clear();
		for (const resolve of this.#revocations.values()) resolve();
		this.#revocations.clear();
		await worker?.terminate().catch(() => undefined);
	}

	async reset(): Promise<void> {
		if (this.#closed) return;
		await this.#shutdown();
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#started) {
			try {
				this.#escapeStops.forget(this.#escapeKey);
			} catch {
				// An addon without the Escape exports kept no count to drop; the worker must still close.
			}
		}
		await this.#shutdown();
	}

	/** Asks the worker to close its native session, then terminates it; a later `#start()` spawns a new one. */
	async #shutdown(): Promise<void> {
		const worker = this.#worker;
		if (!worker) return;
		const closed = Promise.withResolvers<void>();
		const unsubscribe = worker.onMessage(message => {
			if (message.type === "closed") closed.resolve();
		});
		try {
			worker.send({ type: "close" });
			await withTimeout(closed.promise, this.#timeouts.closeMs, "Timed out closing computer worker");
		} catch {
			// Forced termination below is the bounded close fallback.
		} finally {
			unsubscribe();
			// A crash while closing already terminated this worker; a call since may have started its successor.
			if (this.#worker === worker) await this.#terminate(new ToolError("Computer session closed"));
		}
	}
}

export * from "./owner-state";

/** Verifies computer worker startup, messaging, and bounded shutdown. */
export async function smokeTestComputerWorker(
	timeoutMs = SMOKE_TIMEOUT_MS,
	createWorker: ComputerWorkerFactory = spawnComputerWorker,
): Promise<void> {
	const worker = createWorker();
	const waitFor = async (expected: ComputerWorkerOutbound["type"], failureMessage: string): Promise<void> => {
		const response = Promise.withResolvers<void>();
		const unsubscribeMessage = worker.onMessage(received => {
			if (received.type === expected) response.resolve();
			else if (received.type === "result" && !received.ok) response.reject(errorFromPayload(received.error));
		});
		const unsubscribeError = worker.onError(error => response.reject(error));
		try {
			await withTimeout(response.promise, timeoutMs, failureMessage);
		} finally {
			unsubscribeMessage();
			unsubscribeError();
		}
	};

	try {
		const pong = waitFor("pong", "Computer worker smoke ping timed out");
		worker.send({ type: "ping", id: `computer-smoke-${Snowflake.next()}` });
		await pong;
		const closed = waitFor("closed", "Computer worker smoke close timed out");
		worker.send({ type: "close" });
		await closed;
	} finally {
		await worker.terminate();
	}
}

/**
 * Loop mode for RPC hosts (`--mode rpc` and `--mode rpc-ui`).
 *
 * The TUI keeps `/loop` state in `InteractiveMode`; this controller is its RPC
 * counterpart. It re-sends the loop prompt after every yield, keyed to agent
 * lifecycle events instead of an editor idle timer, and reuses the shared
 * parser, budget and `--while`/`--until` evaluator. A host abort pauses the
 * loop, and a transcript change ends it. The `reset` loop mode, which moves
 * the loop to a new session each time, is not supported over RPC.
 */
import { ManualCompactionNoOpError } from "@oh-my-pi/pi-agent-core/compaction";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import type { TypedRequest } from "../../session/typed-request";
import { isSessionSettled } from "../../session/session-settle";
import type { LoopCommandResult } from "../../slash-commands/types";
import { evaluateLoopCondition } from "../loop-condition";
import {
	consumeLoopLimitIteration,
	createLoopLimitRuntime,
	isLoopDurationExpired,
	isLoopLimitExhausted,
	parseLoopArgs,
} from "../loop-limit";
import { cfgLoopConditionTimeoutMs, cfgLoopMode } from "../settings";
import type { LoopConditionConfig, LoopLimitRuntime } from "../view-model/status-line/loop";

/** Loop mode as hosts see it; the prompt text stays out of it. */
export interface RpcLoopState {
	state: "waiting" | "running" | "paused";
	limit?: LoopLimitRuntime;
	condition?: LoopConditionConfig;
}

/** The session surface a loop drives: idle checks, compaction and the transcript it belongs to. */
export type RpcLoopSession = Pick<
	AgentSession,
	| "settings"
	| "sessionManager"
	| "isDisposed"
	| "isStreaming"
	| "isRunActive"
	| "isCompacting"
	| "hasAdmittedSubmission"
	| "queuedMessageCount"
	| "isSessionTransitioning"
	| "waitForIdle"
	| "compact"
>;

/** Sends one loop prompt; resolves true once it ran a turn, as `AgentSession.prompt` does. */
export type RpcLoopSend = () => Promise<boolean>;

/** What the controller asks of the RPC host. */
export interface RpcLoopHooks {
	/** A state change, sent as `loop_updated`. */
	onUpdate(state: RpcLoopState | null): void;
	/** Why the loop ended or paused on its own, sent as a `notice` with source "loop". */
	onNotice(level: "info" | "warning", message: string): void;
	/** A scheduled iteration was abandoned before it started a turn: re-check settlement. */
	onIterationDropped(): void;
	/**
	 * Builds the send of a loop prompt: a skill reads its file here, a plain prompt needs nothing. The send itself
	 * must admit the prompt synchronously, so the readiness check just before it still holds.
	 *
	 * @param prompt the loop prompt
	 * @param stale tells whether the loop left this iteration behind (off, abort, new prompt, session change)
	 * @param typedRequest what of the prompt the user typed
	 * @returns the send, or `null` when the build stopped because the iteration went stale
	 */
	prepare(prompt: string, stale: () => boolean, typedRequest?: TypedRequest): Promise<RpcLoopSend | null>;
}

const LIMIT_REACHED = "Loop limit reached. Loop mode disabled.";
const RESET_UNSUPPORTED = 'The "reset" loop mode is not supported over RPC; set loop.mode to "prompt" or "compact".';
/** How often a held iteration re-checks a compaction or session change, which end without `agent_end`. */
const BLOCKED_RETRY_MS = 250;

export class RpcLoopController {
	readonly #session: RpcLoopSession;
	readonly #hooks: RpcLoopHooks;
	#enabled = false;
	#paused = false;
	#prompt: string | undefined;
	/** See `PromptOptions.typedRequest`; belongs to {@link #prompt}. */
	#typedRequest: TypedRequest | undefined;
	#limit: LoopLimitRuntime | undefined;
	#condition: LoopConditionConfig | undefined;
	/** Transcript the loop belongs to; another transcript ends the loop. */
	#sessionId: string | undefined;
	/** Bumped by every pause, prompt change or end; a waiting iteration from before is void. */
	#generation = 0;
	/** An iteration has been decided and has not yet started its turn or been dropped. */
	#iterationScheduled = false;
	/** `agent_end` events seen; a send that fails before the next one never started its turn. */
	#yields = 0;
	#conditionAbort: AbortController | undefined;

	/**
	 * @param session the session the loop prompts
	 * @param hooks how state changes, ends and dropped iterations reach the host
	 */
	constructor(session: RpcLoopSession, hooks: RpcLoopHooks) {
		this.#session = session;
		this.#hooks = hooks;
	}

	/** Whether loop mode is on, waiting, running or paused. */
	get enabled(): boolean {
		return this.#enabled;
	}

	/** The state reported in `get_state.loop` and `loop_updated`; `null` when off. */
	get state(): RpcLoopState | null {
		if (!this.#enabled) return null;
		return {
			state: this.#paused ? "paused" : this.#prompt !== undefined ? "running" : "waiting",
			...(this.#limit ? { limit: this.#limit } : {}),
			...(this.#condition ? { condition: this.#condition } : {}),
		};
	}

	/** True while an iteration will start a turn: settle reports treat the session as busy. */
	get iterationPending(): boolean {
		return this.#iterationScheduled;
	}

	/**
	 * Runs `/loop` with its raw arguments, as the TUI does, plus an `off` keyword.
	 *
	 * @param args the text after `/loop`
	 * @param options `queued`: the host prompt can queue behind a running turn (it has a streamingBehavior)
	 * @returns a refusal, or a status line and the prompt that starts the loop
	 */
	command(args: string, options?: { queued?: boolean }): LoopCommandResult {
		// `off` ends the loop whatever its state; hosts need a command that never turns it on.
		if (args.trim().toLowerCase() === "off") {
			if (!this.#enabled) return { message: "Loop mode is off." };
			this.#disable();
			return { message: "Loop mode disabled." };
		}
		const parsed = parseLoopArgs(args);
		if (typeof parsed === "string") return { error: parsed };
		// A busy session refuses a prompt it cannot queue; refuse before the loop changes, so it never waits for a
		// prompt that was never sent.
		if (parsed.prompt && this.#session.isStreaming && !options?.queued) {
			return { error: "The agent is busy. Send the command with a streamingBehavior, or wait for the turn to end." };
		}

		// On an active loop a prompt replaces the loop prompt, and a bare `/loop` ends it.
		// An inline prompt becomes the loop prompt through capturePrompt, once it reaches the agent.
		if (this.#enabled) {
			if (!parsed.prompt) {
				this.#disable();
				return { message: "Loop mode disabled." };
			}
			this.#waitForPrompt();
			return { prompt: parsed.prompt };
		}

		// Turn the loop on, waiting for its prompt.
		if (cfgLoopMode.get(this.#session.settings) === "reset") return { error: RESET_UNSUPPORTED };
		this.#enabled = true;
		this.#limit = createLoopLimitRuntime(parsed.limit);
		this.#condition = parsed.condition;
		this.#sessionId = this.#session.sessionManager.getSessionId();
		this.#waitForPrompt();
		return { message: "Loop mode enabled.", prompt: parsed.prompt };
	}

	/**
	 * Runs a host prompt that can become the loop prompt. A loop waiting for one (just enabled, replaced or paused)
	 * takes it once it reaches the agent, never for a prompt a local command handled, and waits again if the prompt
	 * then fails before its turn runs. A running loop keeps its prompt: the host prompt runs once, as typed input
	 * does in the TUI.
	 *
	 * @param text the prompt text, as the loop will re-send it
	 * @param start starts the prompt; it calls `onReachedAgent` when the prompt reaches the agent, and `giveBack`
	 *   when the host takes the prompt back from a queue after that
	 * @param typedRequest what of `text` the user typed
	 * @returns the prompt's own result
	 */
	capture(
		text: string,
		start: (onReachedAgent: () => void, giveBack: () => void) => Promise<boolean>,
		typedRequest?: TypedRequest,
	): Promise<boolean> {
		let undo: (() => void) | undefined;
		const giveBack = (): void => {
			undo?.();
			undo = undefined;
		};
		return start(() => {
			undo = this.#capture(text, typedRequest);
		}, giveBack).catch((error: unknown) => {
			giveBack();
			throw error;
		});
	}

	/**
	 * Feed session events; schedules the next iteration at each yield.
	 *
	 * @param event a session event, observed before the settle reports read settlement
	 */
	observe(event: AgentSessionEvent): void {
		if (event.type !== "agent_end") return;
		this.#yields++;
		if (!this.#enabled || this.#prompt === undefined) return;
		// A provider failure is not a loop yield: re-sending would only add failing turns.
		const last = event.messages.findLast(message => message.role === "assistant");
		if (last?.stopReason === "error") {
			this.#pause();
			return;
		}
		this.#scheduleIteration();
	}

	/** The host aborted: pause, like Esc in the TUI. Called before the abort, so its `agent_end` schedules nothing. */
	stopForHostAbort(): void {
		this.#pause();
	}

	/** The transcript changed: a loop ends unless it is still on its own transcript. */
	checkSession(): void {
		if (!this.#enabled) return;
		if (this.#session.sessionManager.getSessionId() === this.#sessionId) return;
		this.#disable({ level: "info", message: "Loop mode disabled: the session changed." });
	}

	/** Stop for shutdown without reporting; output is closing. */
	dispose(): void {
		this.#enabled = false;
		this.#invalidate();
	}

	#emit(): void {
		this.#hooks.onUpdate(this.state);
	}

	#invalidate(): void {
		this.#generation++;
		this.#iterationScheduled = false;
		this.#conditionAbort?.abort();
		this.#conditionAbort = undefined;
	}

	/** Drop the loop prompt and wait for the next one that reaches the agent. */
	#waitForPrompt(): void {
		this.#prompt = undefined;
		this.#paused = false;
		this.#invalidate();
		this.#emit();
	}

	/**
	 * Takes `text` as the loop prompt when the loop waits for one.
	 *
	 * @param text the prompt that reached the agent
	 * @returns how to give it back, or nothing when the loop did not take it
	 */
	#capture(text: string, typedRequest: TypedRequest | undefined): (() => void) | undefined {
		if (!this.#enabled || this.#prompt !== undefined) return undefined;
		const paused = this.#paused;
		this.#setPrompt(text, typedRequest);
		const generation = this.#generation;
		return () => {
			// Only while nothing changed the loop since it took the prompt.
			if (!this.#enabled || generation !== this.#generation) return;
			this.#prompt = undefined;
			this.#paused = paused;
			this.#invalidate();
			this.#emit();
		};
	}

	#setPrompt(prompt: string, typedRequest?: TypedRequest): void {
		this.#prompt = prompt;
		this.#typedRequest = typedRequest;
		this.#paused = false;
		this.#sessionId = this.#session.sessionManager.getSessionId();
		this.#invalidate();
		this.#emit();
	}

	#pause(): void {
		if (!this.#enabled) return;
		this.#prompt = undefined;
		this.#paused = true;
		this.#invalidate();
		this.#emit();
	}

	#disable(notice?: { level: "info" | "warning"; message: string }): void {
		if (!this.#enabled) return;
		this.#enabled = false;
		this.#paused = false;
		this.#prompt = undefined;
		this.#limit = undefined;
		this.#condition = undefined;
		this.#sessionId = undefined;
		this.#invalidate();
		this.#emit();
		if (notice) this.#hooks.onNotice(notice.level, notice.message);
	}

	#busy(): boolean {
		const session = this.#session;
		// Compaction and session changes also hold the loop, though they do not keep a session unsettled.
		return !isSessionSettled(session) || session.isSessionTransitioning || session.isCompacting;
	}

	#scheduleIteration(): void {
		if (this.#iterationScheduled || !this.#enabled || this.#paused || this.#prompt === undefined) return;
		if (this.#session.isDisposed) return;
		this.#iterationScheduled = true;
		const generation = this.#generation;
		void this.#iterate(generation).catch(error => {
			logger.warn("RPC loop iteration failed", { error: String(error) });
			this.#drop(generation);
		});
	}

	#drop(generation: number): void {
		if (generation === this.#generation) this.#iterationScheduled = false;
		this.#hooks.onIterationDropped();
	}

	/**
	 * One wait step towards a free session, as the TUI defers its iteration. It gives no verdict: the caller checks
	 * staleness and busy in its own frame, since anything can run between this step's end and the caller resuming.
	 *
	 * @returns once the agent is idle, or after a short back-off while something else still holds the session
	 */
	async #settle(): Promise<void> {
		// Let a yielding run unwind fully first.
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
		await this.#session.waitForIdle();
		// Compaction and session changes end without agent_end: check again shortly.
		if (this.#busy()) await Bun.sleep(BLOCKED_RETRY_MS);
	}

	/**
	 * One iteration, with the TUI's order of checks: budget, condition, re-check, consume, between-iteration action.
	 * It stays pending from its decision until its prompt is sent, waiting out any turn, compaction or session change.
	 *
	 * @param generation the loop generation the iteration was decided in
	 */
	async #iterate(generation: number): Promise<void> {
		const session = this.#session;
		const manager = session.sessionManager;
		// Void once the loop paused, changed or ended, or the session moved to a transcript the loop does not own.
		const stale = (): boolean =>
			generation !== this.#generation || session.isDisposed || manager.getSessionId() !== this.#sessionId;

		// Wait, budget, gate. A turn that ran or started while the gate ran may have changed what it checks, so the
		// whole step runs again, as the TUI defers and re-runs its iteration. It ends in this frame with nothing
		// running, so nothing can run between it and the count or compaction below.
		for (;;) {
			do {
				await this.#settle();
				if (stale()) return this.#drop(generation);
			} while (this.#busy());

			// An exhausted budget ends the loop before the condition runs one last time for nothing.
			if (isLoopLimitExhausted(this.#limit)) {
				this.#disable({ level: "info", message: LIMIT_REACHED });
				return this.#drop(generation);
			}

			// The `--while`/`--until` gate; a halt never burns an iteration.
			if (!this.#condition) break;
			const yields = this.#yields;
			const controller = new AbortController();
			this.#conditionAbort = controller;
			const sessionId = manager.getSessionId();
			const verdict = await evaluateLoopCondition(this.#condition, {
				cwd: manager.getCwd(),
				timeoutMs: cfgLoopConditionTimeoutMs.get(session.settings),
				signal: controller.signal,
				sessionId,
				sessionFile: manager.getSessionFile(),
				isSessionCurrent: () => manager.getSessionId() === sessionId,
			}).finally(() => {
				if (this.#conditionAbort === controller) this.#conditionAbort = undefined;
			});
			if (stale() || verdict.kind === "aborted") return this.#drop(generation);
			if (verdict.kind === "halt" || verdict.kind === "error") {
				this.#disable({ level: verdict.kind === "halt" ? "info" : "warning", message: verdict.message });
				return this.#drop(generation);
			}
			if (!this.#busy() && yields === this.#yields) break;
		}

		// Count the iteration.
		if (!consumeLoopLimitIteration(this.#limit)) {
			this.#disable({ level: "info", message: LIMIT_REACHED });
			return this.#drop(generation);
		}
		this.#emit();

		// The configured between-iteration action; the prompt is re-sent after a failed one, as in the TUI.
		const mode = cfgLoopMode.get(session.settings);
		if (mode === "reset") {
			// The setting changed while the loop ran.
			this.#disable({ level: "warning", message: RESET_UNSUPPORTED });
			return this.#drop(generation);
		}
		if (mode === "compact") {
			try {
				await session.compact();
			} catch (error) {
				if (!(error instanceof ManualCompactionNoOpError)) {
					const reason = error instanceof Error ? error.message : String(error);
					this.#hooks.onNotice("warning", `Loop compaction failed: ${reason}`);
				}
			}
		}
		if (stale()) return this.#drop(generation);

		// Build the prompt (a skill reads its file), then send it once nothing else runs.
		let send: RpcLoopSend | null;
		try {
			send = await this.#hooks.prepare(this.#prompt!, stale, this.#typedRequest);
		} catch (error) {
			// A failure of a build the loop already left behind (abort, new prompt, off) must not end the loop it is now.
			if (stale()) return this.#drop(generation);
			const reason = error instanceof Error ? error.message : String(error);
			this.#disable({ level: "warning", message: `Loop prompt failed: ${reason}. Loop mode disabled.` });
			return this.#drop(generation);
		}
		if (!send) return this.#drop(generation);
		// Checked in this frame, so nothing can run between the check and the send.
		do {
			await this.#settle();
			if (stale()) return this.#drop(generation);
		} while (this.#busy());
		if (isLoopDurationExpired(this.#limit)) {
			this.#disable({ level: "info", message: "Loop time limit reached. Loop mode disabled." });
			return this.#drop(generation);
		}

		// Admit the turn; the send admits it synchronously, so settle reports see it from here on.
		this.#iterationScheduled = false;
		const yields = this.#yields;
		send().then(
			dispatched => {
				if (!dispatched) this.#sendFailed(generation, yields, "it was not sent");
			},
			(error: unknown) => {
				logger.warn("RPC loop prompt failed", { error: String(error) });
				this.#sendFailed(generation, yields, error instanceof Error ? error.message : String(error));
			},
		);
	}

	/**
	 * An iteration's prompt failed or was dropped. Before its turn started no `agent_end` follows, so nothing would
	 * schedule the loop again: pause it, as a provider error does, and tell the host why.
	 *
	 * @param generation the loop generation the iteration was sent in
	 * @param yields the `agent_end` count when it was sent
	 * @param reason why the prompt did not run
	 */
	#sendFailed(generation: number, yields: number, reason: string): void {
		this.#hooks.onIterationDropped();
		// A later yield already moved the loop on, or the loop changed since: nothing is stuck.
		if (generation !== this.#generation || yields !== this.#yields) return;
		this.#pause();
		this.#hooks.onNotice("warning", `Loop prompt failed: ${reason}. Loop paused.`);
	}
}

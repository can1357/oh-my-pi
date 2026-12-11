/**
 * Loop-mode state for ACP sessions.
 *
 * The TUI implements loop mode in `modes/interactive-mode.ts`: the loop prompt
 * auto-resubmits after every yield, driven by the interactive input-wait loop.
 * ACP has no interactive input loop — the client drives each turn with
 * `session/prompt`. Loop mode over ACP therefore lives here plus a small
 * amount of wiring in `AcpAgent`:
 *
 * - `/loop` (via the builtin `handle`) toggles loop mode; an inline prompt
 *   starts the first iteration immediately, and `/loop <prompt>` on an active
 *   loop replaces its prompt (same rules as the TUI `handleLoopCommand`).
 * - After each turn ends, `AcpAgent` calls `planContinuation`, which runs the
 *   `--while`/`--until` gate, consumes one limit iteration and returns the
 *   prompt to re-submit. `AcpAgent` runs the next iteration inside the same
 *   ACP prompt request, so the client sees one continuous busy turn while the
 *   loop runs; the request resolves when the loop stops.
 * - `session/cancel` pauses the loop (TUI Esc semantics): the prompt is
 *   dropped but the mode stays armed — the next client prompt resumes it.
 *   Unlike the TUI, where a typed message only steers the running iteration,
 *   a plain client prompt replaces the loop prompt over ACP: the protocol has
 *   no mid-turn steering, and an incoming prompt implicitly cancels the
 *   running iteration anyway.
 *
 * The `loop.mode` interaction setting ("prompt" | "compact" | "reset") is not
 * honored over ACP yet: iterations always re-submit the prompt. Surfaces as a
 * notice in `handleCommand` when a non-default mode is configured.
 */
import type { AgentSession } from "../../session/agent-session";
import { describeLoopCondition, evaluateLoopCondition } from "../loop-condition";
import {
	consumeLoopLimitIteration,
	createLoopLimitRuntime,
	describeLoopLimit,
	describeLoopLimitRuntime,
	isLoopLimitExhausted,
	parseLoopArgs,
} from "../loop-limit";
import { cfgLoopConditionTimeoutMs, cfgLoopMode } from "../settings";
import type { LoopConditionConfig, LoopLimitRuntime } from "../view-model/status-line/loop";

export interface AcpLoopCommandResult {
	/** Lines to emit to the client (status, usage errors, limit notices). */
	messages: string[];
	/** Prompt to run as the next loop iteration (inline or replacement). */
	prompt?: string;
}

export type AcpLoopContinuation =
	| { kind: "continue"; prompt: string; messages: string[] }
	| { kind: "stop"; messages: string[] };

interface AcpLoopState {
	enabled: boolean;
	paused: boolean;
	prompt: string | undefined;
	limit: LoopLimitRuntime | undefined;
	condition: LoopConditionConfig | undefined;
}

const loopStates = new WeakMap<AgentSession, AcpLoopState>();

function getState(session: AgentSession): AcpLoopState | undefined {
	return loopStates.get(session);
}

function ensureState(session: AgentSession): AcpLoopState {
	let state = loopStates.get(session);
	if (!state) {
		state = { enabled: false, paused: false, prompt: undefined, limit: undefined, condition: undefined };
		loopStates.set(session, state);
	}
	return state;
}

function resetState(state: AcpLoopState): void {
	state.enabled = false;
	state.paused = false;
	state.prompt = undefined;
	state.limit = undefined;
	state.condition = undefined;
}

export const acpLoop = {
	/** True when loop mode is armed and not paused (i.e. iterations may run). */
	isActive(session: AgentSession): boolean {
		const state = getState(session);
		return state?.enabled === true && !state.paused;
	},

	/** True when loop mode is armed regardless of pause state. */
	isEnabled(session: AgentSession): boolean {
		return getState(session)?.enabled === true;
	},

	/** `/loop` handler body shared by the ACP/text builtin dispatch. */
	handleCommand(session: AgentSession, args: string): AcpLoopCommandResult {
		const state = ensureState(session);
		if (state.enabled) {
			// Same rules as the TUI: `/loop <prompt>` on an active loop replaces
			// its prompt; a bare `/loop` turns the loop off.
			const parsed = parseLoopArgs(args);
			if (typeof parsed === "string") return { messages: [parsed] };
			if (!parsed.prompt) {
				resetState(state);
				return { messages: ["Loop mode disabled."] };
			}
			state.prompt = parsed.prompt;
			state.paused = false;
			return { messages: ["Loop prompt replaced. Repeating it after each turn."], prompt: parsed.prompt };
		}
		const parsed = parseLoopArgs(args);
		if (typeof parsed === "string") {
			return { messages: [parsed] };
		}
		state.enabled = true;
		state.paused = false;
		state.prompt = undefined;
		state.limit = createLoopLimitRuntime(parsed.limit);
		state.condition = parsed.condition;
		const messages: string[] = [];
		if (cfgLoopMode.get(session.settings) !== "prompt") {
			messages.push(
				`Note: loop.mode "${cfgLoopMode.get(session.settings)}" is not supported over ACP; iterations re-submit the prompt.`,
			);
		}
		const limitSuffix = parsed.limit ? ` Limited to ${describeLoopLimit(parsed.limit)}.` : "";
		const remainingSuffix = state.limit ? ` ${describeLoopLimitRuntime(state.limit)}.` : "";
		const conditionSuffix = parsed.condition ? ` Continuing ${describeLoopCondition(parsed.condition)}.` : "";
		const tail = parsed.prompt ? "Repeating it after each turn." : "Your next prompt will repeat after each turn.";
		messages.push(
			`Loop mode enabled.${limitSuffix}${remainingSuffix}${conditionSuffix} ${tail} Cancel pauses the loop; /loop again to disable.`,
		);
		return { messages, prompt: parsed.prompt };
	},

	/**
	 * Record `text` as the loop prompt. Over ACP a plain client prompt takes
	 * over the loop (the protocol cannot steer the running iteration), so this
	 * both replaces the prompt and un-pauses a paused loop.
	 */
	setLoopPrompt(session: AgentSession, text: string): void {
		const state = getState(session);
		if (!state?.enabled) return;
		state.prompt = text;
		state.paused = false;
	},

	/**
	 * Pause the loop without disabling it: drop the captured prompt so no
	 * further iteration runs, but keep the mode armed — the next client prompt
	 * becomes the new loop prompt and resumes iteration (TUI Esc semantics).
	 * Returns true when a running (unpaused) loop was paused.
	 */
	pause(session: AgentSession): boolean {
		const state = getState(session);
		if (!state?.enabled || state.paused) return false;
		state.paused = true;
		state.prompt = undefined;
		return true;
	},

	/** Disable loop mode entirely. Returns true when it was armed. */
	disable(session: AgentSession): boolean {
		const state = getState(session);
		if (!state?.enabled) return false;
		resetState(state);
		return true;
	},

	/**
	 * Decide whether the loop continues after a turn ended. Mirrors the TUI's
	 * `#loopIteration`: the `--while`/`--until` gate runs first (a halt never
	 * burns an iteration), then one limit iteration is consumed; an exhausted
	 * budget or a failed gate disables the loop with a terminal notice.
	 * Returns undefined when no loop is active.
	 */
	async planContinuation(
		session: AgentSession,
		options: { signal?: AbortSignal; nowMs?: number } = {},
	): Promise<AcpLoopContinuation | undefined> {
		const state = getState(session);
		if (!state?.enabled || state.paused || !state.prompt) return undefined;
		const prompt = state.prompt;
		const nowMs = options.nowMs ?? Date.now();

		if (isLoopLimitExhausted(state.limit, nowMs)) {
			resetState(state);
			return { kind: "stop", messages: ["Loop limit reached. Loop mode disabled."] };
		}

		if (state.condition) {
			const condition = state.condition;
			const sessionId = session.sessionManager.getSessionId();
			const verdict = await evaluateLoopCondition(condition, {
				cwd: session.sessionManager.getCwd(),
				timeoutMs: cfgLoopConditionTimeoutMs.get(session.settings),
				signal: options.signal,
				sessionId,
				sessionFile: session.sessionManager.getSessionFile() ?? undefined,
				isSessionCurrent: () => session.sessionManager.getSessionId() === sessionId,
			});
			// Cancel or a second /loop can land mid-command: act only when the
			// loop is still the same armed loop that asked.
			const latest = getState(session);
			if (!latest?.enabled || latest.paused || latest.prompt !== prompt) return undefined;
			if (verdict.kind === "halt" || verdict.kind === "error") {
				resetState(latest);
				return { kind: "stop", messages: [verdict.message] };
			}
			if (verdict.kind === "aborted") {
				latest.paused = true;
				latest.prompt = undefined;
				return {
					kind: "stop",
					messages: ["Loop paused. Send a prompt to resume the loop; /loop to disable it."],
				};
			}
		}

		if (!consumeLoopLimitIteration(state.limit, nowMs)) {
			resetState(state);
			return { kind: "stop", messages: ["Loop limit reached. Loop mode disabled."] };
		}
		return { kind: "continue", prompt, messages: [] };
	},
};

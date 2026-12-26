/**
 * Whole-prompt prediction (`predict_prompt`) for RPC hosts.
 *
 * Mirrors `ComposerPredictionController` without TUI state: runs an ephemeral
 * side turn against the main session's context and prompt cache (never passing
 * `tools: false`, while `runEphemeralTurn` enforces `toolRounds = 0`), with
 * `minimizeEffort: true` and an output cap when the active model permits it.
 */
import { type AgentMessage, isExcludedFromContext } from "@oh-my-pi/pi-agent-core";
import { isEvalStateContext } from "../../eval/state";
import type { AgentSession } from "../../session/agent-session";
import {
	COMPOSER_PREDICTION_MAX_TOKENS,
	COMPOSER_PREDICTION_USAGE_PURPOSE,
	composerPredictionCapFits,
	parseComposerPredictionReply,
	renderComposerPredictionPrompt,
} from "../../session/composer-prediction";
import { isAdvisorCard } from "../../session/queued-messages";
import { cfgComposerPredictionTimeoutMs } from "../settings";

export type RpcPromptPredictionSession = Pick<
	AgentSession,
	| "model"
	| "thinkingLevel"
	| "messages"
	| "isStreaming"
	| "isCompacting"
	| "settings"
	| "sessionManager"
	| "runEphemeralTurn"
	| "ephemeralMaxTokensPreservesRequest"
>;

export interface RpcPromptPredictionOptions {
	alternatives?: boolean;
	expectedLeafId?: string;
}

/**
 * Latest message that reaches the model and is not an advisor card. Silent
 * advisor notes, out-of-context rows, and eval snapshots do not change what
 * the user would reply to.
 */
function predictionAnchor(session: RpcPromptPredictionSession): AgentMessage | undefined {
	const messages = session.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (isAdvisorCard(message) || isExcludedFromContext(message) || isEvalStateContext(message)) continue;
		return message;
	}
	return undefined;
}

export class RpcPromptPredictor {
	readonly #session: RpcPromptPredictionSession;
	readonly #deadlineMs: number | undefined;
	#abort: AbortController | undefined;
	#epoch = 0;

	constructor(session: RpcPromptPredictionSession, options: { deadlineMs?: number } = {}) {
		this.#session = session;
		this.#deadlineMs = options.deadlineMs;
	}

	/** Abort any in-flight prediction and invalidate its result. */
	cancel(): void {
		this.#epoch++;
		this.#abort?.abort();
		this.#abort = undefined;
	}

	/**
	 * Predict the user's likely next message(s) from the active session context.
	 * Returns `[]` when skipped, busy, stale, superseded, or cancelled.
	 */
	async predict(options: RpcPromptPredictionOptions = {}): Promise<string[]> {
		this.cancel();
		const epoch = this.#epoch;
		const session = this.#session;
		if (!session.model || session.isStreaming || session.isCompacting) return [];
		if (options.expectedLeafId !== undefined && session.sessionManager.getLeafId() !== options.expectedLeafId) {
			return [];
		}
		const lastMessage = predictionAnchor(session);
		if (!lastMessage) return [];
		const sessionId = session.sessionManager.getSessionId();
		const abort = new AbortController();
		this.#abort = abort;
		const deadline = AbortSignal.timeout(this.#deadlineMs ?? cfgComposerPredictionTimeoutMs.get(session.settings));
		const alternatives = options.alternatives === true;
		const maxTokens = composerPredictionCapFits(session) ? COMPOSER_PREDICTION_MAX_TOKENS : undefined;
		try {
			// Omit `tools: false` so native-tool-only models accept the side turn and the
			// prompt prefix stays aligned with the main session cache; `runEphemeralTurn`
			// still enforces zero tool rounds.
			const { replyText } = await session.runEphemeralTurn({
				promptText: renderComposerPredictionPrompt(alternatives),
				...(maxTokens === undefined ? {} : { maxTokens }),
				minimizeEffort: true,
				purpose: COMPOSER_PREDICTION_USAGE_PURPOSE,
				signal: AbortSignal.any([abort.signal, deadline]),
			});
			// Compare the anchor message rather than leafId because journaling the
			// prediction's `model_usage` entry advances the session leaf.
			if (
				abort.signal.aborted ||
				this.#epoch !== epoch ||
				session.isStreaming ||
				session.isCompacting ||
				session.sessionManager.getSessionId() !== sessionId ||
				predictionAnchor(session) !== lastMessage
			) {
				return [];
			}
			return parseComposerPredictionReply(replyText, alternatives) ?? [];
		} catch (err) {
			if (abort.signal.aborted || this.#epoch !== epoch) return [];
			throw err;
		} finally {
			if (this.#abort === abort) this.#abort = undefined;
		}
	}
}

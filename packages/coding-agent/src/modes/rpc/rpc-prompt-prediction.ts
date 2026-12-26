/**
 * Whole-prompt prediction (`predict_prompt`) for RPC hosts.
 *
 * Mirrors `ComposerPredictionController` without TUI state: runs an ephemeral
 * side turn against the main session's context when the model supports
 * turn-end side-turn caching (`canCacheTurnEndSideTurn`, never passing
 * `tools: false` while `runEphemeralTurn` enforces `toolRounds = 0`), with
 * `minimizeEffort: true`, an output cap when permitted, and `usageOnly`
 * journaling so RPC completions are never restored as TUI ghost text.
 */
import { type AgentMessage, isExcludedFromContext } from "@oh-my-pi/pi-agent-core";
import { canCacheTurnEndSideTurn } from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { isEvalStateContext } from "../../eval/state";
import type { AgentSession } from "../../session/agent-session";
import {
	COMPOSER_PREDICTION_MAX_TOKENS,
	COMPOSER_PREDICTION_USAGE_PURPOSE,
	composerPredictionCapFits,
	parseComposerPredictionReply,
	renderComposerPredictionPrompt,
} from "../../session/composer-prediction";
import { journalCompletion } from "../../session/model-usage-journal";
import { isAdvisorCard } from "../../session/queued-messages";
import { cfgComposerPredictionTimeoutMs } from "../settings";

/** Hard ceiling matching the largest `composer.predictionTimeoutMs` preset so SDK deadlines outlast it. */
export const RPC_PROMPT_PREDICTION_MAX_TIMEOUT_MS = 60_000;

/** Effective RPC prediction deadline, bounded by {@link RPC_PROMPT_PREDICTION_MAX_TIMEOUT_MS}. */
export function resolveRpcPromptPredictionTimeoutMs(settings: AgentSession["settings"]): number {
	return Math.min(cfgComposerPredictionTimeoutMs.get(settings), RPC_PROMPT_PREDICTION_MAX_TIMEOUT_MS);
}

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
	readonly #canPredict: () => boolean;
	#abort: AbortController | undefined;
	#epoch = 0;

	constructor(session: RpcPromptPredictionSession, options: { deadlineMs?: number; canPredict?: () => boolean } = {}) {
		this.#session = session;
		this.#deadlineMs = options.deadlineMs;
		this.#canPredict = options.canPredict ?? (() => true);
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
		if (
			!this.#canPredict() ||
			!session.model ||
			!canCacheTurnEndSideTurn(session.model) ||
			session.isStreaming ||
			session.isCompacting
		) {
			return [];
		}
		if (options.expectedLeafId !== undefined && session.sessionManager.getLeafId() !== options.expectedLeafId) {
			return [];
		}
		const lastMessage = predictionAnchor(session);
		if (!lastMessage) return [];
		const sessionId = session.sessionManager.getSessionId();
		const abort = new AbortController();
		this.#abort = abort;
		const deadline = AbortSignal.timeout(this.#deadlineMs ?? resolveRpcPromptPredictionTimeoutMs(session.settings));
		const alternatives = options.alternatives === true;
		const maxTokens = composerPredictionCapFits(session) ? COMPOSER_PREDICTION_MAX_TOKENS : undefined;
		// Journal spend without completion payloads so a discarded RPC reply can
		// never be revived by ComposerPredictionController.restore() in the TUI.
		const onUsage = journalCompletion(session.sessionManager, {
			purpose: COMPOSER_PREDICTION_USAGE_PURPOSE,
			usageOnly: true,
		});
		try {
			// Omit `tools: false` so native-tool-only models accept the side turn and the
			// prompt prefix stays aligned with the main session cache; `runEphemeralTurn`
			// still enforces zero tool rounds.
			const { replyText } = await session.runEphemeralTurn({
				promptText: renderComposerPredictionPrompt(alternatives),
				...(maxTokens === undefined ? {} : { maxTokens }),
				minimizeEffort: true,
				...(onUsage ? { onUsage } : {}),
				signal: AbortSignal.any([abort.signal, deadline]),
			});
			// Compare the anchor message rather than leafId because journaling the
			// prediction's `model_usage` entry advances the session leaf.
			if (
				abort.signal.aborted ||
				this.#epoch !== epoch ||
				!this.#canPredict() ||
				session.isStreaming ||
				session.isCompacting ||
				session.sessionManager.getSessionId() !== sessionId ||
				predictionAnchor(session) !== lastMessage
			) {
				return [];
			}
			return parseComposerPredictionReply(replyText, alternatives) ?? [];
		} catch (err) {
			if (abort.signal.aborted || this.#epoch !== epoch || !this.#canPredict()) return [];
			throw err;
		} finally {
			if (this.#abort === abort) this.#abort = undefined;
		}
	}
}

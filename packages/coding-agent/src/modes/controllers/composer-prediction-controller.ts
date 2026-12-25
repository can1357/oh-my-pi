import { type AgentMessage, isExcludedFromContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { canCacheTurnEndSideTurn } from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { signal } from "@oh-my-pi/pi-tui";
import type { MeterProvider } from "@opentelemetry/api";
import { logger } from "@oh-my-pi/pi-utils";
import { EVAL_STATE_CONTEXT_TYPE, isEvalStateContext } from "../../eval/state";
import type { AgentViewSession } from "../../session/agent-session-handle";
import {
	COMPOSER_PREDICTION_MAX_TOKENS,
	COMPOSER_PREDICTION_USAGE_PURPOSE,
	composerPredictionCapFits,
	parseComposerPredictionReply,
	renderComposerPredictionPrompt,
} from "../../session/composer-prediction";
import { COMPLETION_TEXT_MAX_CHARS, completionRecord } from "../../session/model-usage-journal";
import { isAdvisorCard } from "../../session/queued-messages";
import { LIVE_DELEGATION_MESSAGE_TYPE } from "../../session/transcript/messages";
import { cfgComposerPredictionAlternatives, cfgComposerPredictionTimeoutMs, cfgComposerPredictions } from "../settings";
import type { InteractiveModeContext } from "../types";
import {
	type PredictionOutcome,
	recordPredictionRequest,
	recordPredictionResolved,
	recordPredictionShown,
} from "./composer-prediction-telemetry";

/**
 * The message a prediction is keyed on: the last one that reaches the model and is not an advisor
 * card. Silent advisor notes and rows kept out of context (an extension's stats line sent with
 * `excludeFromContext`) land after the turn without changing what the user would reply to. So does
 * the eval runtime snapshot, which a resumed session appends after its transcript at startup.
 */
function predictionAnchor(session: AgentViewSession): AgentMessage | undefined {
	const messages = session.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (landsSilently(message)) continue;
		return message;
	}
	return undefined;
}

/** Whether `message` is one of the rows {@link predictionAnchor} looks past. */
function landsSilently(message: AgentMessage): boolean {
	return isAdvisorCard(message) || isExcludedFromContext(message) || isEvalStateContext(message);
}

/**
 * Whether `message` is the agent's side of the conversation: its own output, or something delivered to it
 * that the person at the composer did not send (a job result, a launch completion, an IRC message).
 * A prompt of any kind is not, a continuation the harness sends included: the user may have asked for it.
 */
function isAgentSide(message: AgentMessage): boolean {
	if (message.role === "assistant" || message.role === "toolResult") return true;
	// A voice call delegates what the user said, under the agent's attribution.
	return (
		message.role === "custom" &&
		message.attribution === "agent" &&
		message.customType !== LIVE_DELEGATION_MESSAGE_TYPE
	);
}

/**
 * Whether a prediction still stands: only the agent's side has landed since its anchor. A turn the user
 * did not start leaves their likely next message in place until the prediction after it settles.
 */
function standsSince(messages: readonly AgentMessage[], source: PredictionSource): boolean {
	// Rows up to `stood.last` passed an earlier read; a rewritten transcript is read again from its end.
	const stood = source.stood;
	const floor = stood && messages[stood.length - 1] === stood.last ? stood.length : 0;
	let i = messages.length - 1;
	for (; i >= floor; i--) {
		const message = messages[i]!;
		if (message === source.lastMessage) break;
		if (!landsSilently(message) && !isAgentSide(message)) return false;
	}
	// Read to the top without meeting the anchor: the transcript the prediction was made for is gone.
	if (i < 0 && source.lastMessage !== undefined) return false;
	const last = messages.at(-1);
	if (last) source.stood = { length: messages.length, last };
	return true;
}

/** The conversation point a prediction was made for: a message from the user's side or a new session invalidates it. */
interface PredictionSource {
	session: AgentViewSession;
	lastMessage: AgentMessage | undefined;
	/** Session file and entry the request branched from; its usage is recorded there. */
	sessionId: string;
	leafId: string | null;
	/** `provider/model` serving the request, for metrics. */
	model: string;
	/** How far the transcript has been read without finding a message from the user's side after `lastMessage`. */
	stood?: { length: number; last: AgentMessage };
}

interface Prediction {
	/** Alternatives, most likely first; one unless `composer.predictionAlternatives` is on. */
	choices: readonly string[];
	source: PredictionSource;
	/** `performance.now()` when the composer first displayed the prediction; unset while never displayed. */
	shownAt: number | undefined;
	/** Time from first display to the first insert; unset while not inserted or inserted before any display. */
	acceptDelayMs: number | undefined;
	/** Local history offer IDs in rank order; unset before the alternatives are seen or used. */
	offerIds?: readonly number[];
	/** Rank of the alternative the user inserted last; unset while none was inserted. */
	rank: number | undefined;
}

type PredictionContext = Pick<InteractiveModeContext, "settings" | "viewSession" | "focusedAgentId" | "composer">;

/**
 * Composer predictions: once a turn completes, run an ephemeral side turn on
 * the session's model and context (the same prompt prefix, so it reads the
 * prompt cache) asking for the user's likely next message, or with
 * `composer.predictionAlternatives` up to four of them, then offer them in the
 * empty composer. Tab or Right inserts one; nothing is sent. Through a turn the
 * user did not start the offer stays, and the prediction after that turn decides
 * which of its alternatives still fit.
 */
export class ComposerPredictionController {
	readonly #ctx: PredictionContext;
	/** Overrides `composer.predictionTimeoutMs` for this controller; unset follows the setting live. */
	readonly #deadlineMs: number | undefined;
	/** Metrics sink; the global provider when unset. */
	readonly #meterProvider: MeterProvider | undefined;
	#abort: AbortController | undefined;
	/** Reactive: the composer's ghost reads {@link choices}, so offering or retiring repaints it. */
	readonly #prediction = signal<Prediction | undefined>(undefined);
	#unsubscribeMessages: (() => void) | undefined;
	#restoredBranch: { entryId: string; leafId: string | null; current: boolean } | undefined;

	constructor(ctx: PredictionContext, options: { deadlineMs?: number; meterProvider?: MeterProvider } = {}) {
		this.#ctx = ctx;
		this.#deadlineMs = options.deadlineMs;
		this.#meterProvider = options.meterProvider;
	}

	/** The prediction's alternatives for the conversation as it stands now, most likely first, if one is ready. */
	get choices(): readonly string[] | undefined {
		const prediction = this.#prediction();
		if (!prediction || !this.#isCurrent(prediction.source)) return undefined;
		return prediction.choices;
	}

	/** Restore only an already-journaled reply on the active branch; never start a side turn. */
	restore(): void {
		this.cancel();
		if (!cfgComposerPredictions.get(this.#ctx.settings) || this.#ctx.focusedAgentId !== undefined) return;
		const session = this.#ctx.viewSession;
		if (session.isStreaming || session.isCompacting || this.#ctx.composer.text()) return;
		const branch = session.sessionManager.getBranch();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index]!;
			// The same rows `predictionAnchor` looks past, in either persisted form.
			if (entry.type === "message") {
				if (
					!isAdvisorCard(entry.message) &&
					!isExcludedFromContext(entry.message) &&
					!isEvalStateContext(entry.message)
				) {
					return;
				}
			} else if (entry.type === "custom_message") {
				if (
					entry.customType !== "advisor" &&
					entry.customType !== EVAL_STATE_CONTEXT_TYPE &&
					!entry.excludeFromContext
				) {
					return;
				}
			} else if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "reset_boundary") {
				return;
			} else if (entry.type === "model_usage" && entry.purpose === COMPOSER_PREDICTION_USAGE_PURPOSE) {
				// A missing, failed, declined or never-offered latest reply must not revive an older prediction.
				// Records written before `offered` existed are taken at their reply.
				if (
					entry.stopReason !== "stop" ||
					entry.activeLeafId !== undefined ||
					entry.completion?.offered === false ||
					!entry.completion?.reply
				) {
					return;
				}
				const alternatives = cfgComposerPredictionAlternatives.get(this.#ctx.settings);
				// Legacy records do not say whether newlines separated alternatives or wrapped one reply.
				if (!alternatives && /[\r\n]/.test(entry.completion.reply.trim())) return;
				const choices = parseComposerPredictionReply(entry.completion.reply, alternatives);
				if (!choices) return;
				// Set before the signal: the composer re-reads `choices`, which checks this branch.
				this.#restoredBranch = {
					entryId: entry.id,
					leafId: session.sessionManager.getLeafId(),
					current: true,
				};
				this.#publish({
					choices,
					source: {
						session,
						lastMessage: predictionAnchor(session),
						sessionId: session.sessionManager.getSessionId(),
						leafId: entry.parentId,
						model: `${entry.provider}/${entry.model}`,
					},
					shownAt: undefined,
					acceptDelayMs: undefined,
					rank: undefined,
				});
				return;
			}
		}
	}

	/** Predict the next message for the turn that just completed; a prediction still standing stays until the reply settles it. */
	request(): void {
		this.hold();
		const shown = this.#prediction.peek();
		const carried = shown && this.#isCurrent(shown.source) ? shown.choices : undefined;
		if (!carried) this.#retire();
		if (!cfgComposerPredictions.get(this.#ctx.settings)) return;
		// A focused subagent's "user" is the parent agent, not the person at the composer.
		if (this.#ctx.focusedAgentId !== undefined) return;
		const session = this.#ctx.viewSession;
		// Any draft, even whitespace, keeps the ghost hidden (it shows only over a prefix of the
		// prediction), and a compaction would rewrite the history the prediction reads: skip the
		// billed request either way.
		const model = session.model;
		if (
			!model ||
			!canCacheTurnEndSideTurn(model) ||
			session.isStreaming ||
			session.isCompacting ||
			this.#ctx.composer.text()
		)
			return;
		const abort = new AbortController();
		this.#abort = abort;
		const source: PredictionSource = {
			session,
			lastMessage: predictionAnchor(session),
			// The journal id: after `/fresh` or with an SDK provider id, `session.sessionId` is the
			// provider-facing id, which the usage ledger rejects.
			sessionId: session.sessionManager.getSessionId(),
			leafId: session.sessionManager.getLeafId(),
			model: `${model.provider}/${model.id}`,
		};
		void this.#run(source, abort, cfgComposerPredictionAlternatives.get(this.#ctx.settings), carried);
	}

	/** The composer painted the current prediction; its first painted frame counts it as shown. */
	shown(): void {
		const prediction = this.#prediction.peek();
		if (!prediction || prediction.shownAt !== undefined || !this.#isCurrent(prediction.source)) return;
		prediction.shownAt = performance.now();
		this.#journalOffers(prediction);
		recordPredictionShown(prediction.source.model, prediction.choices.length, this.#meterProvider);
	}

	/** Journal the inserted alternative immediately; metrics count the last insert before retirement. */
	accepted(rank: number): void {
		const prediction = this.#prediction.peek();
		if (!prediction || !this.#isCurrent(prediction.source)) return;
		this.#journalOffers(prediction);
		const offerId = prediction.offerIds?.[rank];
		if (offerId !== undefined) prediction.source.session.sessionManager.recordPredictionAcceptance(offerId);
		// An insert before any frame painted the ghost is outside the metrics' shown population.
		if (prediction.rank === undefined && prediction.shownAt !== undefined) {
			prediction.acceptDelayMs = performance.now() - prediction.shownAt;
		}
		prediction.rank = rank;
	}

	/** Abort an in-flight prediction and retire the shown one. */
	cancel(): void {
		this.hold();
		this.#retire();
	}

	/** Abort an in-flight prediction: a run is starting. The shown one stays until a message from the user's side lands. */
	hold(): void {
		this.#abort?.abort();
		this.#abort = undefined;
	}

	/** A message is landing: one from the user's side retires the shown prediction, which the composer then repaints. */
	observe(message: AgentMessage): void {
		if (!landsSilently(message) && !isAgentSide(message)) this.cancel();
	}

	/** Retire the shown prediction, putting `next` in its place in the same repaint. */
	#retire(next?: Prediction): void {
		this.#unsubscribeMessages?.();
		this.#unsubscribeMessages = undefined;
		const prediction = this.#prediction.peek();
		this.#restoredBranch = undefined;
		if (!prediction) {
			if (next) this.#publish(next);
			return;
		}
		// Resolved on retirement, so an accepted prediction counts the alternative the user kept.
		const { source, choices, shownAt, rank, acceptDelayMs } = prediction;
		if (rank === undefined) {
			// Only a prediction the user saw can have been ignored.
			if (shownAt !== undefined) {
				recordPredictionResolved(
					{ result: "ignored" },
					source.model,
					choices.length,
					performance.now() - shownAt,
					this.#meterProvider,
				);
			}
		} else if (acceptDelayMs !== undefined) {
			recordPredictionResolved(
				{ result: "accepted", rank },
				source.model,
				choices.length,
				acceptDelayMs,
				this.#meterProvider,
			);
		}
		if (next) this.#publish(next);
		else this.#prediction.set(undefined);
	}

	#journalOffers(prediction: Prediction): void {
		const { session, leafId } = prediction.source;
		if (leafId !== null) {
			prediction.offerIds ??= session.sessionManager.recordPredictionOffers(leafId, prediction.choices);
		}
	}

	async #run(
		source: PredictionSource,
		abort: AbortController,
		alternatives: boolean,
		carried: readonly string[] | undefined,
	): Promise<void> {
		const startedAt = performance.now();
		const deadline = AbortSignal.timeout(this.#deadlineMs ?? cfgComposerPredictionTimeoutMs.get(this.#ctx.settings));
		let outcome: PredictionOutcome = "error";
		let offered: number | undefined;
		let offeredReply: string | undefined;
		// A finished reply's usage is journaled once the request settles, so its record can say whether the reply was
		// offered. Attempts that did not finish are journaled as they arrive.
		let pendingUsage: AssistantMessage | undefined;
		try {
			const { replyText, assistantMessage } = await source.session.runEphemeralTurn({
				promptText: renderComposerPredictionPrompt(alternatives, carried),
				maxTokens: composerPredictionCapFits(source.session) ? COMPOSER_PREDICTION_MAX_TOKENS : undefined,
				minimizeEffort: true,
				signal: AbortSignal.any([abort.signal, deadline]),
				onUsage: message => {
					if (pendingUsage) this.#recordUsage(source, pendingUsage, carried);
					pendingUsage = undefined;
					if (message.stopReason === "stop") pendingUsage = message;
					else this.#recordUsage(source, message, carried);
				},
			});
			const choices = parseComposerPredictionReply(replyText, alternatives);
			// The user can disable alternatives while the multi-line request is in flight.
			if (choices && choices.length > 1 && !cfgComposerPredictionAlternatives.get(this.#ctx.settings)) {
				choices.length = 1;
			}
			if (!choices && assistantMessage.stopReason === "length") {
				logger.debug("Composer prediction ran out of output tokens before a usable reply", {
					model: source.model,
					outputTokens: assistantMessage.usage.output,
				});
			}
			outcome = this.#offer(source, abort, choices);
			if (outcome === "offered") {
				offered = choices?.length;
				offeredReply = choices?.join("\n");
			}
		} catch (error) {
			outcome = abort.signal.aborted ? "cancelled" : deadline.aborted ? "timeout" : "error";
			if (outcome === "error") logger.debug("Composer prediction failed", { error: String(error) });
		} finally {
			if (this.#abort === abort) this.#abort = undefined;
			if (pendingUsage) this.#recordUsage(source, pendingUsage, carried, offeredReply);
		}
		recordPredictionRequest(outcome, source.model, performance.now() - startedAt, offered, this.#meterProvider);
	}

	/**
	 * Offer settled alternatives as the composer prediction when it is still wanted; returns how it settled.
	 * A settled reply replaces the prediction that stood until it: a decline retires that one too, while a
	 * request that never settles (a timeout, an error) leaves it shown. A reply that repeats the standing
	 * alternatives changes nothing on screen, so that prediction stays as it is, shown and resolved once;
	 * any other set is a new prediction, and the one it replaces resolves as a run start resolved it before.
	 */
	#offer(source: PredictionSource, abort: AbortController, choices: string[] | undefined): PredictionOutcome {
		if (this.#abort !== abort) return "cancelled";
		if (!this.#isCurrent(source)) return "stale";
		const standing = this.#prediction.peek();
		if (
			choices &&
			standing &&
			standing.choices.length === choices.length &&
			standing.choices.every((choice, rank) => choice === choices[rank]) &&
			this.#isCurrent(standing.source)
		) {
			return "offered";
		}
		// Counted as shown by the composer's first frame that paints it (`shown()`), not here.
		this.#retire(choices && { choices, source, shownAt: undefined, acceptDelayMs: undefined, rank: undefined });
		return choices ? "offered" : "skipped";
	}

	#publish(prediction: Prediction): void {
		// Idle context appends need not start a turn or change the draft. Retire the cached ghost and counter together.
		this.#unsubscribeMessages = prediction.source.session.sessionManager.onMessagesChanged?.(() => {
			if (!this.#isCurrent(prediction.source)) this.cancel();
		});
		this.#prediction.set(prediction);
	}

	/**
	 * Journal one billed attempt. A finished reply records whether it was `offered`, the only kind `restore()` revives;
	 * an offered one keeps the text that was offered, which a provider's final message can lack.
	 */
	#recordUsage(
		source: PredictionSource,
		message: AssistantMessage,
		carried: readonly string[] | undefined,
		offeredReply?: string,
	): void {
		try {
			// The prompt is a static template but for the alternatives it carried over, one per line.
			const completion = completionRecord(carried?.join("\n"), message);
			if (message.stopReason === "stop") {
				completion.offered = offeredReply !== undefined;
				if (offeredReply !== undefined && offeredReply.length <= COMPLETION_TEXT_MAX_CHARS) {
					completion.reply = offeredReply;
				}
			}
			source.session.sessionManager.appendModelUsage(
				{
					purpose: COMPOSER_PREDICTION_USAGE_PURPOSE,
					api: message.api,
					provider: message.provider,
					model: message.model,
					usage: message.usage,
					stopReason: message.stopReason,
					errorMessage: message.errorMessage,
					duration: message.duration,
					ttft: message.ttft,
					completion,
				},
				{ sessionId: source.sessionId, parentId: source.leafId },
			);
		} catch (error) {
			logger.debug("Failed to persist composer prediction usage", { error: String(error) });
		}
	}

	#isCurrent(source: PredictionSource): boolean {
		const session = source.session;
		if (
			this.#ctx.viewSession !== session ||
			session.sessionManager.getSessionId() !== source.sessionId ||
			!standsSince(session.messages, source)
		) {
			return false;
		}
		const branch = this.#restoredBranch;
		if (!branch) return true;
		const leafId = session.sessionManager.getLeafId();
		if (branch.leafId !== leafId) {
			branch.leafId = leafId;
			branch.current = session.sessionManager.getBranch().some(entry => entry.id === branch.entryId);
		}
		return branch.current;
	}
}

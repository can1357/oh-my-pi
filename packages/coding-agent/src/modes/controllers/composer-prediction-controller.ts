import { type AgentMessage, isExcludedFromContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { signal } from "@oh-my-pi/pi-tui";
import type { MeterProvider } from "@opentelemetry/api";
import { logger, prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import { PLACEHOLDER_RE } from "../../secrets/placeholder";
import { EVAL_STATE_CONTEXT_TYPE, isEvalStateContext } from "../../eval/state";
import composerPredictionPrompt from "../../prompts/system/composer-prediction-user.md" with { type: "text" };
import type { AgentViewSession } from "../../session/agent-session-handle";
import { COMPLETION_TEXT_MAX_CHARS, completionRecord } from "../../session/model-usage-journal";
import { isAdvisorCard } from "../../session/queued-messages";
import { shouldDisableReasoning, takesPerMessageEffort } from "../../thinking/levels";
import { cfgComposerPredictionAlternatives, cfgComposerPredictionTimeoutMs, cfgComposerPredictions } from "../settings";
import type { InteractiveModeContext } from "../types";
import {
	type PredictionOutcome,
	recordPredictionRequest,
	recordPredictionResolved,
	recordPredictionShown,
} from "./composer-prediction-telemetry";

/** Reply the prediction prompt asks for when the model has no confident guess. */
const SKIP_REPLY = "NO_PREDICTION";
/** Longer replies are rambling, not a message the user would type; drop them. */
const MAX_PREDICTION_LENGTH = 500;
/** Most alternatives one request asks for and the composer offers. */
export const MAX_PREDICTION_CHOICES = 4;
/**
 * Output cap for the side turn. Providers key prompt caches on reasoning parameters, so the
 * prediction runs at the lowest effort only where that change rides a per-message control (see
 * `minimizeEffort`) and keeps the session's reasoning elsewhere; the cap goes out only where it
 * cannot starve the reply ({@link capFits}). Leaves room for a short reasoning pass.
 */
const PREDICTION_MAX_TOKENS = 4096;
/** Usage-ledger purpose, so session totals and `/stats` include prediction requests. */
const USAGE_PURPOSE = "composer-prediction";
/** One pair of double quotes or backticks around the whole reply. */
const WRAPPING_QUOTES = /^(?:"([^"]*)"|“([^“”]*)”|`([^`]*)`)$/;
/** A list marker some models put before each alternative despite the prompt. */
const LIST_MARKER = /^\s*(?:[-*•]|\d{1,2}[.)])\s+/;
/** Everything but letters and digits, so alternatives differing only in case or punctuation fold together. */
const NON_WORD = /[^\p{L}\p{N}]+/gu;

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
		if (isAdvisorCard(message) || isExcludedFromContext(message) || isEvalStateContext(message)) continue;
		return message;
	}
	return undefined;
}

/** The conversation point a prediction was made for: a new message or session invalidates it. */
interface PredictionSource {
	session: AgentViewSession;
	lastMessage: AgentMessage | undefined;
	/** Session file and entry the request branched from; its usage is recorded there. */
	sessionId: string;
	leafId: string | null;
	/** `provider/model` serving the request, for metrics. */
	model: string;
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
 * Normalize a prediction reply to the single line the composer shows, or
 * `undefined` when the model skipped, rambled, or replied with nothing usable.
 */
export function parseComposerPrediction(reply: string): string | undefined {
	let text = sanitizeText(reply).replace(/\s+/g, " ").trim();
	const quoted = WRAPPING_QUOTES.exec(text);
	if (quoted) text = (quoted[1] ?? quoted[2] ?? quoted[3] ?? "").trim();
	if (!text || text.includes(SKIP_REPLY) || text.length > MAX_PREDICTION_LENGTH) return undefined;
	if (text.includes("$$")) {
		PLACEHOLDER_RE.lastIndex = 0;
		if (PLACEHOLDER_RE.test(text)) return undefined;
	}
	return text;
}

/**
 * Normalize an alternatives reply (one message per line, most likely first) to at most `max` distinct
 * lines, or `undefined` when the model skipped or nothing usable remains. List markers and wrapping
 * quotes are stripped per line; a leading preamble line ending in a colon, lines that ramble, repeat an
 * earlier one up to case and punctuation, or carry the skip reply are dropped.
 */
export function parseComposerPredictions(reply: string, max: number): string[] | undefined {
	const lines = reply
		.split(/\r?\n/)
		.map(raw => raw.replace(LIST_MARKER, ""))
		.filter(line => line.trim());
	const choices: string[] = [];
	const seen = new Set<string>();
	for (const [i, line] of lines.entries()) {
		if (choices.length === max) break;
		// A skip in place of the most likely message declines the whole prediction.
		if (choices.length === 0 && line.includes(SKIP_REPLY)) return undefined;
		const text = parseComposerPrediction(line);
		if (!text) continue;
		// "Here are some options:" introducing the alternatives below it, despite the prompt.
		if (i === 0 && i < lines.length - 1 && text.endsWith(":")) continue;
		// Lines with no letters or digits (an emoji, "?") fold to nothing; compare those verbatim.
		const key = text.toLowerCase().replace(NON_WORD, " ").trim() || text;
		if (seen.has(key)) continue;
		seen.add(key);
		choices.push(text);
	}
	return choices.length > 0 ? choices : undefined;
}

/**
 * Whether the side turn takes {@link PREDICTION_MAX_TOKENS}: the cap reaches the provider without changing
 * the request, and reasoning runs at the lowest effort or not at all. At the session's own effort (a model
 * without per-message effort, e.g. Gemini through OpenRouter) thinking alone can spend the cap and end
 * the turn with no reply.
 */
function capFits(session: AgentViewSession): boolean {
	const model = session.model;
	if (!model || !session.ephemeralMaxTokensPreservesRequest()) return false;
	return !model.reasoning || shouldDisableReasoning(session.thinkingLevel) || takesPerMessageEffort(model);
}

/** The reply's alternatives, or its single prediction as the only one when alternatives are off. */
function parseReply(reply: string, alternatives: boolean): string[] | undefined {
	if (alternatives) return parseComposerPredictions(reply, MAX_PREDICTION_CHOICES);
	const text = parseComposerPrediction(reply);
	return text === undefined ? undefined : [text];
}

/**
 * Composer predictions: once a turn completes, run an ephemeral side turn on
 * the session's model and context (the same prompt prefix, so it reads the
 * prompt cache) asking for the user's likely next message, or with
 * `composer.predictionAlternatives` up to four of them, then offer them in the
 * empty composer. Tab or Right inserts one; nothing is sent.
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
			} else if (entry.type === "model_usage" && entry.purpose === USAGE_PURPOSE) {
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
				const choices = parseReply(entry.completion.reply, alternatives);
				if (!choices) return;
				// Set before the signal: the composer re-reads `choices`, which checks this branch.
				this.#restoredBranch = {
					entryId: entry.id,
					leafId: session.sessionManager.getLeafId(),
					current: true,
				};
				this.#prediction.set({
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

	/** Predict the next message for the turn that just completed, superseding any earlier prediction. */
	request(): void {
		this.cancel();
		if (!cfgComposerPredictions.get(this.#ctx.settings)) return;
		// A focused subagent's "user" is the parent agent, not the person at the composer.
		if (this.#ctx.focusedAgentId !== undefined) return;
		const session = this.#ctx.viewSession;
		// Any draft, even whitespace, keeps the ghost hidden (it shows only over a prefix of the
		// prediction), and a compaction would rewrite the history the prediction reads: skip the
		// billed request either way.
		const model = session.model;
		if (!model || session.isStreaming || session.isCompacting || this.#ctx.composer.text()) return;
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
		void this.#run(source, abort, cfgComposerPredictionAlternatives.get(this.#ctx.settings));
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
		this.#abort?.abort();
		this.#abort = undefined;
		const prediction = this.#prediction.peek();
		this.#restoredBranch = undefined;
		if (!prediction) return;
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
		this.#prediction.set(undefined);
	}

	#journalOffers(prediction: Prediction): void {
		const { session, leafId } = prediction.source;
		if (leafId !== null) {
			prediction.offerIds ??= session.sessionManager.recordPredictionOffers(leafId, prediction.choices);
		}
	}

	async #run(source: PredictionSource, abort: AbortController, alternatives: boolean): Promise<void> {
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
				promptText: prompt.render(composerPredictionPrompt, {
					skip: SKIP_REPLY,
					choices: alternatives ? MAX_PREDICTION_CHOICES : undefined,
				}),
				maxTokens: capFits(source.session) ? PREDICTION_MAX_TOKENS : undefined,
				minimizeEffort: true,
				signal: AbortSignal.any([abort.signal, deadline]),
				onUsage: message => {
					if (pendingUsage) this.#recordUsage(source, pendingUsage);
					pendingUsage = undefined;
					if (message.stopReason === "stop") pendingUsage = message;
					else this.#recordUsage(source, message);
				},
			});
			const choices = parseReply(replyText, alternatives);
			if (!choices && assistantMessage.stopReason === "length") {
				logger.debug("Composer prediction ran out of output tokens before a usable reply", {
					model: source.model,
					outputTokens: assistantMessage.usage.output,
				});
			}
			outcome = this.#offer(source, abort, choices);
			if (outcome === "offered") {
				offered = choices?.length;
				offeredReply = replyText;
			}
		} catch (error) {
			outcome = abort.signal.aborted ? "cancelled" : deadline.aborted ? "timeout" : "error";
			if (outcome === "error") logger.debug("Composer prediction failed", { error: String(error) });
		} finally {
			if (this.#abort === abort) this.#abort = undefined;
			if (pendingUsage) this.#recordUsage(source, pendingUsage, offeredReply);
		}
		recordPredictionRequest(outcome, source.model, performance.now() - startedAt, offered, this.#meterProvider);
	}

	/** Offer settled alternatives as the composer prediction when it is still wanted; returns how it settled. */
	#offer(source: PredictionSource, abort: AbortController, choices: string[] | undefined): PredictionOutcome {
		if (this.#abort !== abort) return "cancelled";
		if (!this.#isCurrent(source)) return "stale";
		if (!choices) return "skipped";
		// Counted as shown by the composer's first frame that paints it (`shown()`), not here.
		this.#prediction.set({ choices, source, shownAt: undefined, acceptDelayMs: undefined, rank: undefined });
		return "offered";
	}

	/**
	 * Journal one billed attempt. A finished reply records whether it was `offered`, the only kind `restore()` revives;
	 * an offered one keeps the text that was offered, which a provider's final message can lack.
	 */
	#recordUsage(source: PredictionSource, message: AssistantMessage, offeredReply?: string): void {
		try {
			// The prompt is a static template, so only the reply is kept.
			const completion = completionRecord(undefined, message);
			if (message.stopReason === "stop") {
				completion.offered = offeredReply !== undefined;
				if (offeredReply !== undefined && offeredReply.length <= COMPLETION_TEXT_MAX_CHARS) {
					completion.reply = offeredReply;
				}
			}
			source.session.sessionManager.appendModelUsage(
				{
					purpose: USAGE_PURPOSE,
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
			predictionAnchor(session) !== source.lastMessage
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

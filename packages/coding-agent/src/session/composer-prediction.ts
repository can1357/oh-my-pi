import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { prompt, sanitizeText } from "@oh-my-pi/pi-utils";
// Default prompt inspired by Codex composer predictions (server prompt version 5.3).
import composerPredictionPrompt from "../prompts/system/composer-prediction-user.md" with { type: "text" };
import precisePredictionPrompt from "../prompts/system/precise-prediction-user.md" with { type: "text" };
import { PLACEHOLDER_RE } from "../secrets/placeholder";
import { shouldDisableReasoning, takesPerMessageEffort } from "../thinking/levels";

/** Reply the prediction prompt asks for when the model has no confident guess. */
export const COMPOSER_PREDICTION_SKIP_REPLY = "NO_PREDICTION";
/** Longer replies are rambling, not a message the user would type; drop them. */
const MAX_PREDICTION_LENGTH = 2000;
/** Most alternatives one request asks for and the composer offers. */
export const MAX_PREDICTION_CHOICES = 4;
/**
 * Output cap for the side turn. Providers key prompt caches on reasoning parameters, so the
 * prediction runs at the lowest effort only where that change rides a per-message control (see
 * `minimizeEffort`) and keeps the session's reasoning elsewhere; the cap goes out only where it
 * cannot starve the reply ({@link composerPredictionCapFits}). Leaves room for a short reasoning pass.
 */
export const COMPOSER_PREDICTION_MAX_TOKENS = 4096;
/** Usage-ledger purpose for composer predictions, so session totals and `/stats` include them. */
export const COMPOSER_PREDICTION_USAGE_PURPOSE = "composer-prediction";
/** One pair of double quotes or backticks around the whole reply. */
const WRAPPING_QUOTES = /^(?:"([^"]*)"|“([^“”]*)”|`([^`]*)`)$/;
/** A list marker some models put before each alternative despite the prompt. */
const LIST_MARKER = /^\s*(?:[-*•]|\d{1,2}[.)])\s+/;
/** Everything but letters and digits, so alternatives differing only in case or punctuation fold together. */
const NON_WORD = /[^\p{L}\p{N}]+/gu;

/** Session slice needed to check whether {@link COMPOSER_PREDICTION_MAX_TOKENS} can be sent safely. */
export interface ComposerPredictionCapSession {
	readonly model: Model | undefined;
	readonly thinkingLevel: ThinkingLevel | undefined;
	ephemeralMaxTokensPreservesRequest(): boolean;
}

/** Render the composer-prediction side-turn prompt from a `COMPOSER_PREDICTION.md` template, else the bundled one. */
export function renderComposerPredictionPrompt(alternatives = false, template?: string): string {
	return prompt.render(template?.trim() ? template : composerPredictionPrompt, {
		skip: COMPOSER_PREDICTION_SKIP_REPLY,
		choices: alternatives ? MAX_PREDICTION_CHOICES : undefined,
	});
}

/** Render the prompt `/precise` predicts with; its stop judge is tuned to skip on low confidence. */
export function renderPrecisePredictionPrompt(): string {
	return prompt.render(precisePredictionPrompt, { skip: COMPOSER_PREDICTION_SKIP_REPLY });
}

/**
 * Normalize a prediction reply to the single line the composer shows, or
 * `undefined` when the model skipped, rambled, or replied with nothing usable.
 */
export function parseComposerPrediction(reply: string): string | undefined {
	let text = sanitizeText(reply).replace(/\s+/g, " ").trim();
	const quoted = WRAPPING_QUOTES.exec(text);
	if (quoted) text = (quoted[1] ?? quoted[2] ?? quoted[3] ?? "").trim();
	if (!text || text.includes(COMPOSER_PREDICTION_SKIP_REPLY) || text.length > MAX_PREDICTION_LENGTH) return undefined;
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
		if (choices.length === 0 && line.includes(COMPOSER_PREDICTION_SKIP_REPLY)) return undefined;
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
 * Whether the side turn takes {@link COMPOSER_PREDICTION_MAX_TOKENS}: the cap reaches the provider without changing
 * the request, and reasoning runs at the lowest effort or not at all. At the session's own effort (a model
 * without per-message effort, e.g. Gemini through OpenRouter) thinking alone can spend the cap and end
 * the turn with no reply.
 */
export function composerPredictionCapFits(session: ComposerPredictionCapSession): boolean {
	const model = session.model;
	if (!model || !session.ephemeralMaxTokensPreservesRequest()) return false;
	return !model.reasoning || shouldDisableReasoning(session.thinkingLevel) || takesPerMessageEffort(model);
}

/** The reply's alternatives, or its single prediction as the only one when alternatives are off. */
export function parseComposerPredictionReply(reply: string, alternatives: boolean): string[] | undefined {
	if (alternatives) return parseComposerPredictions(reply, MAX_PREDICTION_CHOICES);
	const text = parseComposerPrediction(reply);
	return text === undefined ? undefined : [text];
}

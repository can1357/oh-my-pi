import { flattenRichText, type RichText, type RichTextPart } from "@oh-my-pi/pi-wire";
import { type RichTextLlmContext, richTextToLlmText, richTextToPlainCopy } from "../atoms/format";
import { type BtwHistoryRecord, getBtwTurns } from "./btw-history-model";
import { MODEL_MENTION_RE, resolveModelMentionToken, trimTokenPunctuation } from "./model-mention-syntax";

export interface MentionToken {
	readonly selector: string;
	readonly token: string;
	readonly name?: string;
}

export interface SideQuestion {
	readonly question: string;
	readonly mentions: readonly MentionToken[];
}

export interface MentionedText {
	readonly content: string;
	readonly richText?: readonly RichTextPart[];
	readonly mentions: readonly MentionToken[];
}

/** Whether a typed selector names a model in the session's scope. */
export type ModelSelectorResolver = (selector: string) => boolean;

function unique(tokens: Iterable<MentionToken>): MentionToken[] {
	const seen = new Map<string, MentionToken>();
	for (const token of tokens) if (!seen.has(token.selector)) seen.set(token.selector, token);
	return [...seen.values()];
}

/**
 * Read user-authored selectors in first occurrence order. Without a chip, a caret in prose
 * (`^\d+$`) is a mention only when `isModel` accepts it.
 */
export function extractMentionTokens(text: string, isModel?: ModelSelectorResolver): MentionToken[] {
	const tokens: MentionToken[] = [];
	for (const match of text.matchAll(MODEL_MENTION_RE)) {
		const selector = trimTokenPunctuation(match[2]!);
		if (!selector || (isModel && !isModel(selector))) continue;
		tokens.push({ selector, token: `^${selector}` });
	}
	return unique(tokens);
}

/** Preserve chip selectors (including modifiers) across nested paste boundaries. */
export function mentionTokensFromRichText(rich: RichText, isModel?: ModelSelectorResolver): MentionToken[] {
	const tokens: MentionToken[] = [];
	for (const part of flattenRichText(rich)) {
		if (typeof part === "string") tokens.push(...extractMentionTokens(part, isModel));
		else if (part.type === "paste") tokens.push(...mentionTokensFromRichText(part.content, isModel));
		else if (part.type === "model" && part.selector)
			tokens.push({ selector: part.selector, token: "^" + part.selector, name: part.name });
	}
	return unique(tokens);
}

/** A side turn never inherits a restored chip's branch-local agent name. */
export function renderSideQuestion(
	rich: RichText,
	context?: Pick<RichTextLlmContext, "obfuscator"> & { readonly resolveModel?: ModelSelectorResolver },
): SideQuestion {
	return {
		question: richTextToLlmText(rich, {
			obfuscator: context?.obfuscator,
			resolveModelTag: part => (part.selector ? "^" + part.selector : undefined),
		}),
		mentions:
			typeof rich === "string"
				? extractMentionTokens(rich, context?.resolveModel)
				: mentionTokensFromRichText(rich, context?.resolveModel),
	};
}

/**
 * Only turn source selectors into atoms. Append the current turn's omitted selectors (`append`,
 * defaulting to every source) once, in source order. Earlier turns' selectors are recognised in
 * `text` without being re-sent.
 */
export function composeMentionedText(
	text: string,
	mentions: readonly MentionToken[],
	append: readonly MentionToken[] = mentions,
): MentionedText {
	if (!mentions.length) return { content: text, mentions };
	const sources = new Map(mentions.map(source => [source.selector, source]));
	const missing = new Map(append.map(source => [source.selector, source]));
	const richText: RichTextPart[] = [];
	let cursor = 0;
	function appendPart(prefix: string, source: MentionToken) {
		if (prefix) richText.push(prefix);
		richText.push({ type: "model", selector: source.selector, name: source.name ?? source.selector });
	}
	for (const match of text.matchAll(MODEL_MENTION_RE)) {
		const hit = resolveModelMentionToken(match[2]!, selector => sources.get(selector));
		if (!hit) continue;
		appendPart(text.slice(cursor, match.index + match[1]!.length), hit.value);
		missing.delete(hit.value.selector);
		cursor = match.index + match[0].length - hit.suffix.length;
	}
	let tail = text.slice(cursor);
	let separator = text ? "\n\n" : "";
	for (const source of missing.values()) {
		appendPart(tail + separator, source);
		tail = "";
		separator = " ";
	}
	if (tail) richText.push(tail);
	return { content: richTextToPlainCopy(richText), richText, mentions };
}

/** Reconstruct the selected question's provenance without changing the sidecar schema. */
export function mentionTokensForBtwTurn(
	record: BtwHistoryRecord,
	index = -1,
	isModel?: ModelSelectorResolver,
): MentionToken[] {
	const turn = getBtwTurns(record).at(index);
	return turn ? extractMentionTokens(turn.question, isModel) : [];
}

/**
 * Every question's selectors, with the latest turn's own tokens replacing its parsed question.
 * Conversation steers may refer back to any question, never an assistant answer.
 */
export function mentionTokensForBtwConversation(
	record: BtwHistoryRecord,
	latest?: readonly MentionToken[],
	isModel?: ModelSelectorResolver,
): MentionToken[] {
	const turns = getBtwTurns(record);
	return unique(
		turns.flatMap((turn, index) =>
			index === turns.length - 1 && latest ? latest : extractMentionTokens(turn.question, isModel),
		),
	);
}

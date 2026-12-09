/**
 * Shared handling of one-line captions written by a small model: the step
 * summaries above a usage row and the job captions of the jobs sheet.
 */
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { shortenEmbeddedPaths } from "./render-utils";

/** Longest step caption, in characters written and in cells shown: the caption prompt asks for 12 words. */
export const STEP_CAPTION_MAX_WIDTH = 120;

/** The first `n` UTF-16 units of `text`, one fewer when the cut would split a surrogate pair. */
export function safeHead(text: string, n: number): string {
	if (text.length <= n) return text;
	const code = text.charCodeAt(n - 1);
	return text.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

/**
 * The caption in a model reply: its first non-empty line as plain text with
 * home paths shortened, without list markers, a `Summary:` or `Caption:`
 * label, wrapping quotes, or a final period, cut to `maxChars` with an
 * ellipsis (never inside a surrogate pair). `undefined` when nothing is left.
 */
export function normalizeCaption(reply: string, maxChars: number): string | undefined {
	const line = reply
		.split("\n")
		.map(text => text.trim())
		.find(text => text.length > 0);
	if (!line) return undefined;
	const cleaned = sanitizeText(line)
		.replace(/^(?:[-*•>#]+(?:\s+|$))+/, "")
		.replace(/^(?:summary|caption)\s*:\s*/i, "")
		.replace(/[.\s]+$/, "")
		.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "")
		.replace(/[.\s]+$/, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	const caption = shortenEmbeddedPaths(cleaned);
	return caption.length <= maxChars ? caption : `${safeHead(caption, maxChars - 1)}…`;
}

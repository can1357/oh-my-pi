/**
 * Shared handling of one-line captions written by a small model: the step
 * summaries above a usage row and the job captions of the jobs sheet.
 */
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { shortenEmbeddedPaths } from "./render-utils";

/**
 * Longest step caption: the caption prompt asks for 12 words. Applied twice, as UTF-16 units when the reply is
 * normalized and as terminal cells when the row is drawn, so a caption of wide characters is cut again there.
 */
export const STEP_CAPTION_MAX_WIDTH = 120;

/** Leads a step caption in the accent color so the italic caption reads apart from transcript prose. */
export const STEP_SUMMARY_MARKER = "›";

/** The first `n` UTF-16 units of `text`, one fewer when the cut would split a surrogate pair. */
export function safeHead(text: string, n: number): string {
	if (text.length <= n) return text;
	const code = text.charCodeAt(n - 1);
	return text.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

/** A lone final period and the space around it; the last dot of an ellipsis is not one. */
const FINAL_PERIOD_RE = /\s*(?<!\.)\.?\s*$/;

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
	// The final period goes on both sides of the quote pass (`"Done".` and `"Done."`); an ellipsis stays.
	const cleaned = sanitizeText(line)
		.replace(/^(?:[-*•>#]+(?:\s+|$))+/, "")
		.replace(/^(?:summary|caption)\s*:\s*/i, "")
		.replace(FINAL_PERIOD_RE, "")
		.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "")
		.replace(FINAL_PERIOD_RE, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	const caption = shortenEmbeddedPaths(cleaned);
	return caption.length <= maxChars ? caption : `${safeHead(caption, maxChars - 1)}…`;
}

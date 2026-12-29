const HTML_DOCUMENT_PATTERN = /^\s*(?:<!doctype\s+html\b|<html\b)/i;
const HTML_TITLE_PATTERN = /<title\b[^>]*>([\s\S]*?)<\/title>/i;
// An unterminated block (body truncated by the capture cap) runs to end of input.
const HTML_NOISE_BLOCK_PATTERN = /<(script|style|noscript|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const HTML_TAG_PATTERN = /<[^>]*>/g;
const MAX_HTML_SUMMARY_CHARS = 200;

const HTML_ENTITIES: Record<string, string> = {
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&#39;": "'",
	"&#x27;": "'",
	"&apos;": "'",
	"&nbsp;": " ",
};

function decodeHtmlEntities(text: string): string {
	return text.replace(
		/&(?:amp|lt|gt|quot|#39|#x27|apos|nbsp);/gi,
		match => HTML_ENTITIES[match.toLowerCase()] ?? match,
	);
}

function cleanHtmlFragment(fragment: string): string {
	const text = decodeHtmlEntities(fragment.replace(HTML_TAG_PATTERN, " ")).replace(/\s+/g, " ").trim();
	if (text.length <= MAX_HTML_SUMMARY_CHARS) return text;
	return text.slice(0, MAX_HTML_SUMMARY_CHARS);
}

/** Whether an HTTP error body is an HTML document (by content-type or leading markup). */
export function isHtmlErrorBody(body: string, contentType?: string | null): boolean {
	if (contentType?.toLowerCase().includes("text/html")) return true;
	return HTML_DOCUMENT_PATTERN.test(body);
}

/**
 * Extracts a concise single-line summary from an HTML error page (preferring
 * `<title>`, else body text after stripping script/style/svg boilerplate).
 * Returns `undefined` when the input is not HTML.
 */
export function summarizeHtmlErrorBody(body: string, status?: number, contentType?: string | null): string | undefined {
	if (!isHtmlErrorBody(body, contentType)) return undefined;

	const titleMatch = HTML_TITLE_PATTERN.exec(body);
	if (titleMatch) {
		const title = cleanHtmlFragment(titleMatch[1]);
		if (title.length > 0) return title;
	}

	const stripped = cleanHtmlFragment(body.replace(HTML_NOISE_BLOCK_PATTERN, " "));
	if (stripped.length > 0) return stripped;

	return status !== undefined ? `HTTP ${status} HTML error page` : "HTML error page";
}

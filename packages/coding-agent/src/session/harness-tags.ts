/**
 * `<` of a harness tag: `irc` or a `system-*` name
 * (`system-notice`, `system-reminder`, `system-interrupt`, …), opening or
 * closing. The system prompt tells the model these blocks are harness-authored.
 */
const HARNESS_TAG_START_RE = /<(?=\s*\/?\s*(?:irc|system-[a-z][a-z-]*)(?![\w-]))/gi;

/**
 * Keep agent- or job-authored text from closing the harness block it is
 * rendered into, or opening a forged one such as a parent's `<irc from="parent">`.
 * Only harness tag names are escaped, so code, placeholders and the harness's
 * own nested `<task-result>` envelope reach the model unchanged.
 */
export function escapeHarnessTags(text: string): string {
	return text.replace(HARNESS_TAG_START_RE, "&lt;");
}

/** The `&lt;` {@link escapeHarnessTags} leaves in place of a harness tag's `<`. */
const ESCAPED_HARNESS_TAG_START_RE = /&lt;(?=\s*\/?\s*(?:irc|system-[a-z][a-z-]*)(?![\w-]))/gi;

/** Where {@link escapeHarnessTags} puts each `&lt;` in its output for `text`, in order. */
export function harnessTagEscapes(text: string): number[] {
	// Each `&lt;` before one is three characters longer than the `<` it replaced.
	return Array.from(text.matchAll(HARNESS_TAG_START_RE), (match, index) => match.index + 3 * index);
}

/**
 * `text` as it read before {@link escapeHarnessTags}: `escapes` are where it put each `&lt;`
 * ({@link harnessTagEscapes}), so a literal `&lt;` stays. Without them, every `&lt;` that starts a
 * harness tag name is taken for an escape.
 */
export function unescapeHarnessTags(text: string, escapes?: readonly number[]): string {
	if (!escapes) return text.replace(ESCAPED_HARNESS_TAG_START_RE, "<");
	let out = "";
	let from = 0;
	for (const at of escapes) {
		if (at < from || !text.startsWith("&lt;", at)) continue;
		out += `${text.slice(from, at)}<`;
		from = at + 4;
	}
	return out + text.slice(from);
}

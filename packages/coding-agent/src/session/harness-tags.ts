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

/** `<` of the `<worker-result>` envelope, opening or closing. */
const WORKER_RESULT_TAG_START_RE = /<(?=\s*\/?\s*worker-result(?![\w-]))/gi;

/**
 * {@link escapeHarnessTags} for a subagent's own text (output, payload, errors, labels), which also
 * escapes the `<worker-result>` envelope: only the harness emits one, for a validated report, so a
 * child cannot forge or close it. Text that already holds the harness's envelope keeps
 * {@link escapeHarnessTags}.
 */
export function escapeChildTags(text: string): string {
	return escapeHarnessTags(text).replace(WORKER_RESULT_TAG_START_RE, "&lt;");
}

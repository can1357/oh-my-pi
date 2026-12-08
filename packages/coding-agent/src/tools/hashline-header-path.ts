/** `[PATH]` or `[PATH#XXXX]` (4-hex tag); a valid tag lets PATH itself hold `#` (yadm `conf.yaml##hostname.home`). */
const HASHLINE_HEADER_RE = /^\[(?:([^]+)#[0-9A-Fa-f]{4}|([^#]+))\]$/;

/**
 * Strip the hashline `[path#TAG]` wrapper from a write/edit target so the inner filesystem path drives both
 * authorization and resolution, matching the Rust tokenizer. Any other shape (selectors, non-hex tags, untagged
 * `#`) returns the original string so the downstream resolver surfaces the real error. Used by the plan-mode
 * guard's `resolvePlanPath` and by callers (e.g. `write`) that route by scheme/bridge before it runs.
 */
export function unwrapHashlineHeaderPath(targetPath: string): string {
	const match = HASHLINE_HEADER_RE.exec(targetPath.trimEnd());
	return match ? (match[1] ?? match[2]!) : targetPath;
}

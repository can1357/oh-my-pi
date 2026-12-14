/**
 * Pattern-based scrubbing for anything the runner prints. The runner never
 * reads credential values, so it cannot redact them by value; these patterns
 * cover the shapes such values take in error text and agent output.
 */

const PATTERNS: Array<[RegExp, string]> = [
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
	[
		/\b([A-Za-z_]*(?:api[_-]?key|token|secret|password|passwd|authorization|credential)s?)(["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi,
		"$1$2[REDACTED]",
	],
	[/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED]"],
	[/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{12,}/g, "[REDACTED]"],
];

/** Mixed-case alphanumeric run of 32+ characters: the shape of a raw API key. Lowercase hex (git SHAs) is kept. */
const OPAQUE_TOKEN = /\b[A-Za-z0-9]{32,}\b/g;

/** Removes credential-shaped substrings from `text`. */
export function redact(text: string): string {
	let out = text;
	for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
	return out.replace(OPAQUE_TOKEN, token =>
		/[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token) ? "[REDACTED]" : token,
	);
}

/** One redacted, whitespace-collapsed line of at most `max` characters. */
export function briefLine(text: string, max = 240): string {
	const line = redact(text).replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Message of an unknown thrown value, as one brief redacted line. */
export function errorLine(error: unknown): string {
	if (error instanceof Error) return briefLine(error.message || error.name);
	return briefLine(String(error));
}

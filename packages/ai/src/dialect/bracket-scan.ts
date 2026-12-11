/**
 * Bracket-depth walks over call-argument text, shared by the Pythonic (gemini)
 * and token-string (gemma) argument parsers; each dialect supplies how its
 * string literals (and comments) are skipped.
 */

/** Index just past a string or comment span opening at `i`, or -1 when none opens there. */
export type SpanSkip = (text: string, i: number) => number;

/** Index of the `close` delimiter matching `open` at `openIndex`, skipping spans; -1 when unclosed. */
export function matchClose(text: string, openIndex: number, open: string, close: string, skip: SpanSkip): number {
	let depth = 0;
	let i = openIndex;
	const n = text.length;
	while (i < n) {
		const skipped = skip(text, i);
		if (skipped !== -1) {
			i = skipped;
			continue;
		}
		const ch = text[i]!;
		if (ch === open) depth++;
		else if (ch === close && --depth === 0) return i;
		i++;
	}
	return -1;
}

/** Split on `sep` at bracket depth 0, skipping spans. */
export function splitTopLevel(text: string, sep: string, skip: SpanSkip): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	let i = 0;
	const n = text.length;
	while (i < n) {
		const skipped = skip(text, i);
		if (skipped !== -1) {
			i = skipped;
			continue;
		}
		const ch = text[i]!;
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (ch === ")" || ch === "]" || ch === "}") depth--;
		else if (depth === 0 && ch === sep) {
			parts.push(text.slice(start, i));
			start = i + 1;
		}
		i++;
	}
	parts.push(text.slice(start));
	return parts;
}

/** First index of `ch` at bracket depth 0, skipping spans; -1 when absent. */
export function topLevelIndexOf(text: string, ch: string, skip: SpanSkip): number {
	let depth = 0;
	let i = 0;
	const n = text.length;
	while (i < n) {
		const skipped = skip(text, i);
		if (skipped !== -1) {
			i = skipped;
			continue;
		}
		const c = text[i]!;
		if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") depth--;
		else if (depth === 0 && c === ch) return i;
		i++;
	}
	return -1;
}

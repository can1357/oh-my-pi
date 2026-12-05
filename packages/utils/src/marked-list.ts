/**
 * List-continuation guard for streaming Markdown renderers that freeze a
 * lexed prefix at blank-line boundaries (TUI and collab web).
 *
 * The block lexer may absorb an indented line into the last list item,
 * regardless of its marker. At or below the indentation of the first item,
 * only a compatible marker (the same bullet or ordered delimiter) can
 * continue the list.
 */

/** The list's first item's indentation and either its bullet or its ordered delimiter. */
const LIST_MARKER_RE = /^( {0,3})(?:([*+-])|\d{1,9}([.)]))/;

/**
 * Whether the normalized source at `tailStart` (after the blank line ending
 * `listRaw`) could still continue that list, now or after any append.
 *
 * Streaming-freeze equivalence invariant: lex(prefix) ++ lex(tail) must equal
 * lex(full text) for the current text and every append-only extension of it,
 * because a frozen prefix is sticky. For a list, an append could extend its
 * final item with indented content or add another compatible item, turning
 * what looked like a block separator into part of a single loose list.
 *
 * Append-only growth means "closed" may only be concluded from a present
 * character that contradicts every possible continuation (tail "1x" can never
 * grow into an ordered item, but tail "1" can become "1. c"). Running out of
 * text mid-marker therefore answers "may continue".
 *
 * Returns true when the tail could still continue the list (or the list's
 * marker is unrecognizable) — the conservative "don't freeze" answer. marked
 * may break the list anyway when the matching line is also an hr (`- - -`);
 * treating that as "may continue" merely skips a freeze, never corrupts one.
 */
export function listMayContinueAt(text: string, tailStart: number, listRaw: string): boolean {
	const marker = LIST_MARKER_RE.exec(listRaw);
	if (marker === null) return true; // unrecognized list shape — stay conservative
	const n = text.length;
	let i = tailStart;
	const parentIndent = marker[1]!.length;
	while (i - tailStart < parentIndent && text.charCodeAt(i) === 0x20 /* space */) i++;
	if (i >= n || text.charCodeAt(i) === 0x20 /* more indented than the list */) return true;
	const bullet = marker[2];
	if (bullet !== undefined) {
		if (text[i] !== bullet) return false; // wrong marker char — closed forever
		i++;
	} else {
		// Ordered: 1-9 digits, then the same `.`/`)` delimiter.
		let digits = 0;
		while (i < n && digits < 10) {
			const c = text.charCodeAt(i);
			if (c < 0x30 /* 0 */ || c > 0x39 /* 9 */) break;
			digits++;
			i++;
		}
		if (digits === 0 || digits > 9) return false; // no digit run / too long — closed forever
		if (i >= n) return true; // delimiter (or more digits) may still arrive
		if (text[i] !== marker[3]) return false; // wrong delimiter — closed forever
		i++;
	}
	// After the marker: `(?:[\t ][^\n]*)?(?:\n|$)` — tab/space + anything, a
	// bare newline, or end-of-input (which appends can still extend).
	if (i >= n) return true;
	const after = text.charCodeAt(i);
	return after === 0x20 /* space */ || after === 0x09 /* tab */ || after === 0x0a; /* \n */
}

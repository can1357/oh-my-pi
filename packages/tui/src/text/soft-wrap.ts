/**
 * Soft-wrap marks: zero-width APC escapes (BEL-terminated, so every tokenizer reads them as one
 * escape) a wrap leaves on the rows it split. A host that copies rows can rejoin them into the
 * line they came from. The frame writer removes them before anything reaches a terminal.
 */
import { stripEscapes, tokens } from "./ansi";
import { wrap } from "./width";

const MARK = "\x1b_pi-wrap;";
/** First thing on a row that continues the row above. */
export const SOFT_WRAP_START = `${MARK}s\x07`;
/** Last thing on a row whose line continues below; the wrap replaced whitespace. */
export const SOFT_WRAP_SPACE = `${MARK}w\x07`;
/** Last thing on a row whose line continues below; the wrap cut a word. */
export const SOFT_WRAP_JOIN = `${MARK}j\x07`;

const MARKS = /\x1b_pi-wrap;[swj]\x07/g;

/** Number of `\n`-separated lines in `text`. */
function lineCount(text: string): number {
	let count = 1;
	for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) count++;
	return count;
}

/**
 * {@link wrap} with soft-wrap marks on the rows a line was split onto. Rows come back unmarked
 * when nothing wrapped, when `text` holds sized text, or when the rows are not a plain re-split of
 * the text (nothing is claimed about them).
 */
export function wrapSoft(text: string, width: number): string[] {
	const rows = wrap(text, width);
	if (rows.length < 2 || text.includes("\x1b]66;") || rows.length === lineCount(text)) return rows;
	const plain = stripEscapes(text);
	const out = rows.slice();
	let at = 0;
	for (let i = 0; i < rows.length; i++) {
		const rowPlain = stripEscapes(rows[i]!);
		if (i > 0) {
			let next = at;
			// Spaces and tabs are what a wrap drops or leaves at a break.
			while (plain[next] === " " || plain[next] === "\t") next++;
			if (plain.charCodeAt(next) === 0x0a) at = next + 1;
			else {
				const before = plain[at - 1];
				const mark = next > at || before === " " || before === "\t" ? SOFT_WRAP_SPACE : SOFT_WRAP_JOIN;
				out[i - 1] += mark;
				out[i] = SOFT_WRAP_START + out[i];
				at = next;
			}
		}
		if (!plain.startsWith(rowPlain, at)) return rows;
		at += rowPlain.length;
	}
	return out;
}

/** Where a row's text continues the row above and where it continues on the row below. */
export interface SoftWrapRow {
	/** Offset into the row's visible text where continued text begins (after padding, indent, borders). */
	readonly start: number | undefined;
	/** Offset into the row's visible text where the text ends before the wrap. */
	readonly end: number | undefined;
	/** What rejoins this row with the one below. */
	readonly joiner: "" | " ";
}

/**
 * The soft-wrap marks on `row`; undefined when it has none or they are inconsistent (two starts,
 * two ends, or an end before the start: rows composed side by side are never rejoined).
 */
export function softWrapRow(row: string): SoftWrapRow | undefined {
	if (!row.includes(MARK)) return undefined;
	let offset = 0;
	let start: number | undefined;
	let end: number | undefined;
	let joiner: "" | " " = "";
	for (const token of tokens(row)) {
		if (!token.escape) offset += token.text.length;
		else if (token.text === SOFT_WRAP_START) {
			if (start !== undefined) return undefined;
			start = offset;
		} else if (token.text === SOFT_WRAP_SPACE || token.text === SOFT_WRAP_JOIN) {
			if (end !== undefined) return undefined;
			end = offset;
			joiner = token.text === SOFT_WRAP_SPACE ? " " : "";
		}
	}
	if (start === undefined && end === undefined) return undefined;
	if (start !== undefined && end !== undefined && end < start) return undefined;
	return { start, end, joiner };
}

/** `row` without soft-wrap marks. */
export function stripSoftWrapMarks(row: string): string {
	return row.includes(MARK) ? row.replace(MARKS, "") : row;
}

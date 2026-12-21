/** A painted transcript row as clipboard/search text; offsets are UTF-16, columns are terminal cells. */
import { holdsImage } from "../driver/images/anchor";
import { KITTY_PLACEHOLDER } from "../driver/images/kitty";
import { sgrParams, SgrState, stripEscapes, tokens } from "../text/ansi";
import { pieces, plainVisibleText, visibleWidth } from "../text/width";

interface TranscriptCell {
	readonly start: number;
	readonly end: number;
	readonly col: number;
	readonly width: number;
}

export interface TranscriptLine {
	readonly text: string;
	readonly cells: readonly TranscriptCell[];
}

/** Graphics contain no selectable text. OSC 66, unlike other graphics, carries visible glyphs. */
export function isTranscriptImage(row: string): boolean {
	return row.includes(KITTY_PLACEHOLDER) || (holdsImage(row) && !row.includes("\x1b]66;"));
}

/** Visible text only: most search indexing and multi-line copies never need a cell map. */
export function plainTranscriptText(row: string): string {
	if (isTranscriptImage(row)) return "";
	return plainVisibleText(row);
}

/** Payload of an OSC 66 group; the whole group has one declared cell span. */
function sizedPayload(span: string): string {
	return span.slice(span.indexOf(";", 5) + 1, span.endsWith("\x07") ? -1 : -2);
}

export function transcriptLine(row: string): TranscriptLine {
	let text = "";
	let col = 0;
	const cells: TranscriptCell[] = [];
	const append = (run: string): void => {
		// Segment the visible text, not the SGR runs: a style boundary can even fall inside a grapheme.
		for (const piece of pieces(run)) {
			const start = text.length;
			text += piece.text;
			cells.push({ start, end: text.length, col, width: piece.width });
			col += piece.width;
		}
	};
	if (isTranscriptImage(row)) return { text, cells };
	if (!row.includes("\x1b]66;")) append(stripEscapes(row));
	else {
		let run = "";
		for (const token of tokens(row)) {
			if (!token.escape) run += token.text;
			else if (token.text.startsWith("\x1b]66;")) {
				append(run);
				run = "";
				const start = text.length;
				text += sizedPayload(token.text);
				const width = visibleWidth(token.text);
				cells.push({ start, end: text.length, col, width });
				col += width;
			}
		}
		append(run);
	}
	return { text, cells };
}

/** A terminal column interval `[start, end)` on a painted transcript row. */
export interface TranscriptColumnRange {
	readonly start: number;
	readonly end: number;
}

/** Style every grapheme intersecting any `[start, end)` range in `ranges`, retaining control sequences and SGR state. */
export function styleTranscriptRanges(
	row: string,
	ranges: readonly TranscriptColumnRange[],
	style: (text: string) => string,
): string {
	if (ranges.length === 0) return row;
	const { cells } = transcriptLine(row);
	if (cells.length === 0) return row;
	const spans: { start: number; end: number }[] = [];
	for (const range of ranges) {
		if (range.end <= range.start) continue;
		const left = cells.find(cell => cell.col + cell.width > range.start);
		const right = cells.findLast(cell => cell.col < range.end);
		if (!left || !right || left.start >= right.end) continue;
		spans.push({ start: left.start, end: right.end });
	}
	if (spans.length === 0) return row;
	spans.sort((a, b) => a.start - b.start);
	const merged: { start: number; end: number }[] = [];
	for (const span of spans) {
		const prev = merged.at(-1);
		if (prev && span.start <= prev.end) prev.end = Math.max(prev.end, span.end);
		else merged.push({ ...span });
	}
	const sgr = new SgrState();
	let out = "";
	let offset = 0;
	let spanIndex = 0;
	for (const token of tokens(row)) {
		const sized = token.escape && token.text.startsWith("\x1b]66;");
		if (token.escape && !sized) {
			out += token.text;
			const params = sgrParams(token.text);
			if (params !== undefined) sgr.apply(params);
			continue;
		}
		const length = sized ? sizedPayload(token.text).length : token.text.length;
		const tokenStart = offset;
		const tokenEnd = offset + length;
		offset = tokenEnd;
		while (spanIndex < merged.length && merged[spanIndex]!.end <= tokenStart) spanIndex++;
		if (spanIndex >= merged.length || merged[spanIndex]!.start >= tokenEnd) {
			out += token.text;
			continue;
		}
		if (sized) {
			out += style(token.text) + sgr.open();
			continue;
		}
		let cursor = 0;
		for (let i = spanIndex; i < merged.length && merged[i]!.start < tokenEnd; i++) {
			const from = Math.max(cursor, merged[i]!.start - tokenStart);
			const to = Math.min(length, merged[i]!.end - tokenStart);
			if (from > cursor) out += token.text.slice(cursor, from);
			if (to > from) out += style(token.text.slice(from, to)) + sgr.open();
			cursor = to;
		}
		if (cursor < length) out += token.text.slice(cursor);
	}
	return out;
}

/** Style every grapheme intersecting [start,end), retaining the original control sequences and SGR state. */
export function styleTranscriptCells(row: string, start: number, end: number, style: (text: string) => string): string {
	if (end <= start) return row;
	return styleTranscriptRanges(row, [{ start, end }], style);
}

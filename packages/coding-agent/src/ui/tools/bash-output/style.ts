import { highlightRows, highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { COLUMN_ELLIPSIS } from "../../../tools/streaming-output";
import { earlierLinesText } from "../../styles/tools/frame";
import { styleLspRows } from "../lsp-output";
import { leadingJsonSpans } from "./json";
import { stylePathRows } from "./list";
import { styleMatchRows, styleSearchRows } from "./search";
import { styleSummaryRows } from "./summary";
import type { BashDisplayFormat, BashRowFormat } from "./trace";

const LINE_BREAK = /\r?\n/;

/**
 * `lines` styled under `format` from row `firstStyled` on. Earlier rows stay plain, but a string's
 * lexical state still takes them into account. With `columnCut`, a row ending in the ellipsis may
 * have lost a closing delimiter: it stays plain and splits the rows around it.
 */
function styleBashRows(
	lines: readonly string[],
	format: BashDisplayFormat,
	firstStyled: number,
	columnCut: boolean,
	detectJson: boolean,
): TspText[] {
	const rows: TspText[] = lines.slice();
	const style = (first: number, end: number, source: BashRowFormat) => {
		const start = Math.max(first, firstStyled);
		if (start >= end) return;
		if (typeof source === "string") {
			// A folded preview may start inside a multiline string or comment.
			const colored = highlightRows(lines.slice(first, end), source);
			for (let i = start; i < end; i++) rows[i] = colored[i - first]!;
		} else if (source.kind === "lsp") {
			styleLspRows(lines, rows, first, end, start);
		} else if (source.kind === "lines") {
			for (let i = start; i < end; i++) rows[i] = highlightSpans(lines[i]!, source.language)[0]!;
		} else if (source.kind === "numbered") {
			styleSearchRows(lines, rows, first, end, start, source);
		} else if (source.kind === "matches") {
			styleMatchRows(lines, rows, start, end);
		} else if (source.kind === "paths") {
			stylePathRows(lines, rows, start, end);
		} else {
			styleSummaryRows(lines, rows, start, end);
		}
	};
	const styleRange = (first: number, end: number, source: BashRowFormat) => {
		let start = first;
		if (columnCut) {
			for (let i = first; i < end; i++) {
				if (!lines[i]!.endsWith(COLUMN_ELLIPSIS)) continue;
				style(start, i, source);
				start = i + 1;
			}
		}
		style(start, end, source);
	};
	if (typeof format === "object" && format.kind === "traced") {
		let previousEnd = 0;
		const styleGap = (end: number) => {
			if (!detectJson) return;
			for (let i = Math.max(previousEnd, firstStyled); i < end; i++) {
				const line = lines[i]!;
				rows[i] = leadingJsonSpans(line, columnCut) ?? line;
			}
		};
		for (const range of format.ranges) {
			styleGap(range.first);
			styleRange(range.first, range.end, range.format);
			previousEnd = range.end;
		}
		styleGap(lines.length);
	} else {
		styleRange(0, lines.length, format);
	}
	return rows;
}

/**
 * Native spans for the folded (`previewLines`) or open view, and the logical rows behind them. While
 * folded, the last `styledLines` rows are styled too (a taller terminal preview); earlier rows stay plain.
 * `columnCut`: the column cap cut rows, which end in the ellipsis.
 */
export function styledBashOutput(
	text: string,
	format: BashDisplayFormat,
	previewLines: number | undefined,
	styledLines = previewLines,
	columnCut = false,
	detectJson = false,
): { spans: TspSpan[]; rows: TspText[] } {
	const lines = text.split(LINE_BREAK);
	const firstStyled =
		previewLines === undefined ? 0 : Math.max(0, lines.length - Math.max(previewLines, styledLines ?? previewLines));
	return foldBashRows(styleBashRows(lines, format, firstStyled, columnCut, detectJson), previewLines);
}

/** Native text spans for the same tail window the terminal draws. */
export function foldBashRows(rows: TspText[], previewLines?: number): { rows: TspText[]; spans: TspSpan[] } {
	const hidden = previewLines === undefined ? 0 : Math.max(0, rows.length - previewLines);
	const spans: TspSpan[] = hidden ? [{ t: earlierLinesText(hidden), s: "dim" }] : [];
	for (let i = hidden; i < rows.length; i++) {
		const row = rows[i]!;
		if (i > 0) spans.push({ t: "\n" });
		if (typeof row === "string") spans.push({ t: row });
		else for (const span of row) spans.push(span);
	}
	return { rows, spans };
}

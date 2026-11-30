import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import type { BashOutputFormat } from "./classify";
import { searchedDirectory, styleSearchRows } from "./search";

/** Output styled row by row; a bare language string is highlighted as one code block instead. */
type StyledBashFormat = Exclude<BashOutputFormat, string>;

const TERMINAL_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\r(?!\n)/;
const LINE_BREAK = /\r?\n/;

/** ANSI, cursor movement and binary controls belong to terminal replay, not a source-code grammar. */
export function plainShellOutput(text: string): boolean {
	return !TERMINAL_CONTROL.test(text);
}

/** The folded head of a tail-following output preview. */
export function earlierLinesLabel(hidden: number): string {
	return `… ${hidden} earlier ${hidden === 1 ? "line" : "lines"}`;
}

/** `lines` styled under `format` from row `firstStyled` on; earlier rows stay plain. */
function styleBashRows(lines: readonly string[], format: StyledBashFormat, firstStyled: number): TspText[] {
	const rows: TspText[] = lines.slice();
	if (format.kind === "lines") {
		if (format.operand && searchedDirectory(lines, 0, lines.length, format.operand)) return rows;
		for (let i = firstStyled; i < lines.length; i++) rows[i] = highlightSpans(lines[i]!, format.language)[0]!;
	} else {
		styleSearchRows(lines, rows, 0, lines.length, firstStyled, format);
	}
	return rows;
}

/**
 * Native spans for the folded (`previewLines`) or open view, and the logical rows behind them. While
 * folded, the last `styledLines` rows are styled too (a taller terminal preview); earlier rows stay plain.
 */
export function styledBashOutput(
	text: string,
	format: StyledBashFormat,
	previewLines: number | undefined,
	styledLines = previewLines,
): { spans: TspSpan[]; rows: TspText[] } {
	const lines = text.split(LINE_BREAK);
	const hidden = previewLines === undefined ? 0 : Math.max(0, lines.length - previewLines);
	const firstStyled = styledLines === undefined ? 0 : Math.min(hidden, Math.max(0, lines.length - styledLines));
	const rows = styleBashRows(lines, format, firstStyled);
	const spans: TspSpan[] = hidden ? [{ t: earlierLinesLabel(hidden), s: "dim" }] : [];
	for (let i = hidden; i < rows.length; i++) {
		const row = rows[i]!;
		if (i > 0) spans.push({ t: "\n" });
		if (typeof row === "string") spans.push({ t: row });
		else for (const span of row) spans.push(span);
	}
	return { spans, rows };
}

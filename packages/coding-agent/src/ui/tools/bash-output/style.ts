import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import type { BashOutputFormat } from "./classify";
import { gitBlobFormat, styleGitRows } from "./git";
import { styleJsonRows } from "./json";
import { bashListRow } from "./list";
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

/**
 * `lines` styled under `format` from row `firstStyled` on. Earlier rows stay plain, but a string's
 * lexical state, a patch's hunks and a jq document still take them into account.
 */
function styleBashRows(lines: readonly string[], format: StyledBashFormat, firstStyled: number): TspText[] {
	const rows: TspText[] = lines.slice();
	const style = (first: number, end: number, source: BashOutputFormat) => {
		const start = Math.max(first, firstStyled);
		if (start >= end) return;
		if (typeof source === "string") {
			// A folded preview may start inside a multiline string or comment.
			const text = end === first + 1 ? lines[first]! : lines.slice(first, end).join("\n");
			const colored = highlightSpans(text, source);
			for (let i = start; i < end; i++) rows[i] = colored[i - first]!;
		} else if (source.kind === "lines") {
			if (source.operand && searchedDirectory(lines, first, end, source.operand)) return;
			for (let i = start; i < end; i++) rows[i] = highlightSpans(lines[i]!, source.language)[0]!;
		} else if (source.kind === "git") {
			styleGitRows(lines, rows, first, end, start, source);
		} else if (source.kind === "git-blob") {
			const blob = gitBlobFormat(source, lines[first]!);
			if (blob) style(first, end, blob);
		} else if (source.kind === "json-output" || source.kind === "json-lines") {
			styleJsonRows(lines, rows, first, end, start, source);
		} else if (source.kind === "numbered") {
			styleSearchRows(lines, rows, first, end, start, source);
		} else {
			for (let i = start; i < end; i++) rows[i] = bashListRow(lines[i]!, source);
		}
	};
	style(0, lines.length, format);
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

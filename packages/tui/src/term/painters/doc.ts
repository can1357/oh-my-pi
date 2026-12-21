/**
 * `doc`: a Markdown document the user reads (and, natively, edits and
 * comments on). The terminal draws the Markdown and lists the comments under
 * it: each quoted excerpt with its note.
 */
import type { TspDocProps } from "@oh-my-pi/pi-wire";
import { renderMarkdownFrame } from "../../text/markdown";
import { truncate, visibleWidth } from "../../text/width";
import { definePainter, EMPTY_BLOCK } from "../paint";
import { BLANK_LINE_ROW, selectableSpanRow, type SelectionRow, trimmedEndCol, wrapWithSelection } from "../selection";

definePainter("doc", (node, cx) => {
	const props = node.props() as TspDocProps;
	if (cx.width <= 0) return EMPTY_BLOCK;
	const theme = cx.theme;
	const frame = props.text?.trim() ? renderMarkdownFrame(props.text, cx.width, { theme }) : undefined;
	const rows: string[] = frame ? [...frame.rows] : [];
	const selection: SelectionRow[] = frame?.selection ? [...frame.selection] : [];
	const border = `${theme.fg("dim", theme.symbols.symbol("md.quoteBorder"))} `;
	const borderWidth = visibleWidth(border);
	for (const comment of props.comments ?? []) {
		rows.push("");
		selection.push(BLANK_LINE_ROW);
		const quote = comment.quote.replace(/\s+/g, " ").trim();
		const quoteRow = truncate(`${border}${theme.fg("muted", quote)}`, cx.width);
		rows.push(quoteRow);
		selection.push(selectableSpanRow(borderWidth, trimmedEndCol(quoteRow)));
		const wrapped = wrapWithSelection(`  ${theme.fg("accent", "✎")} ${comment.note}`, cx.width);
		rows.push(...wrapped.rows);
		selection.push(...wrapped.selection);
	}
	return rows.length === 0 ? EMPTY_BLOCK : { rows, selection };
});

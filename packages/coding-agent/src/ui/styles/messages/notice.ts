/**
 * Terminal looks of transcript notices.
 *
 * - `row` `omp.notice.*`: a line notice is a blank row, then `Warning: …` /
 *   `Error: …` with the standard inset, wrapped, in the tone's color; a notice with its
 *   own terminal rows (`term.alt`) draws those.
 * - `col` `omp.status-block`: each status row's parts joined by spaces,
 *   wrapped under the row's indent.
 * - `toast` / `col` `omp.toast.status`: a blank row, then the inset message (the `col` is a
 *   status kept out of native toasts).
 * - `row` `omp.recap`: a blank row, then a dim italic `※ recap: …`.
 * - `text` `omp.tool.elided`: the dim italic note with the standard inset.
 * - `card` / `section` / `checklist` `omp.notice.*` boxed notices: a blank
 *   row (unless `leadingSpace` is off), then a box one row and one cell in on
 *   every side, filled inverse in the severity color (or on a background):
 *   the glyph and header, then a blank row and the body texts.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import {
	BLANK_LINE_ROW,
	DECORATIVE_ROW,
	type SelectionRow,
	selectionRowsOf,
	wrapWithSelection,
} from "@oh-my-pi/pi-tui/term/selection";
import { padTo, replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { terminalPaddingX } from "../terminal-padding";
import type { NoticeBox, StatusRow } from "../../transcript/messages/notices";
import { fillRow, paddedTextBlock, propsOf, termOf } from "./fill";

interface StatusTerm {
	message: string;
	color?: string;
}

interface LineTerm {
	status?: StatusTerm;
	line?: { label?: string; message: string };
	alt?: UiNode | readonly UiNode[];
}

function altNodes(alt: UiNode | readonly UiNode[]): readonly UiNode[] {
	return Array.isArray(alt) ? alt : [alt as UiNode];
}

function paintNoticeRow(node: UiNode, cx: PaintContext): Block {
	const term = termOf<LineTerm>(node);
	if (term.status) return paintStatus(term.status, cx);
	if (term.alt)
		return stack(
			altNodes(term.alt).map(child => cx.paint(child, cx.width)),
			0,
		);
	if (!term.line) return EMPTY_BLOCK;
	const tone = propsOf<{ tone: string }>(node).tone ?? "warning";
	const text = term.line.label ? `${term.line.label}: ${term.line.message}` : term.line.message;
	const body = paddedTextBlock(cx.theme.fg(tone, text), cx.width);
	return { rows: ["", ...body.rows], selection: [DECORATIVE_ROW, ...selectionRowsOf(body)] };
}

function statusRowBlock(cx: PaintContext, row: Pick<StatusRow, "parts" | "indent">): Block {
	const parts = row.parts.flatMap(part =>
		part && part.text !== "" ? [part.color ? cx.theme.fg(part.color, part.text) : part.text] : [],
	);
	if (parts.length === 0) return EMPTY_BLOCK;
	// The indent pads both sides.
	const indentWidth = terminalPaddingX(row.indent);
	const indent = " ".repeat(indentWidth);
	const wrapped = wrapWithSelection(
		replaceTabs(parts.join(" ")),
		Math.max(1, cx.width - 2 * indentWidth),
		indentWidth,
	);
	return {
		rows: wrapped.rows.map(line => indent + line),
		selection: wrapped.selection,
	};
}

/** Rows of one status row: parts joined by spaces under the row's indent. */
export function statusRows(cx: PaintContext, row: Pick<StatusRow, "parts" | "indent">): string[] {
	return [...statusRowBlock(cx, row).rows];
}

function paintStatusBlock(node: UiNode, cx: PaintContext): Block {
	const rows = termOf<{ rows: readonly StatusRow[] }>(node).rows ?? [];
	return stack(
		rows.map(row => statusRowBlock(cx, row)),
		0,
	);
}

function paintStatusToast(node: UiNode, cx: PaintContext): Block {
	return paintStatus(termOf<StatusTerm>(node), cx);
}

function paintStatus(term: Partial<StatusTerm>, cx: PaintContext): Block {
	const message = term.message ?? "";
	const body = paddedTextBlock(term.color ? cx.theme.fg(term.color, message) : message, cx.width);
	return {
		rows: ["", ...body.rows],
		selection: [DECORATIVE_ROW, ...selectionRowsOf(body)],
	};
}

function paintRecap(node: UiNode, cx: PaintContext): Block {
	const recap = termOf<{ recap: string }>(node).recap ?? "";
	const body = paddedTextBlock(cx.theme.style("dim em", `※ recap: ${recap}`), cx.width);
	return {
		rows: ["", ...body.rows],
		selection: [DECORATIVE_ROW, ...selectionRowsOf(body)],
	};
}

function paintElided(node: UiNode, cx: PaintContext): Block {
	const spans = propsOf<{ spans: readonly { t: string; s?: string }[] }>(node).spans ?? [];
	return paddedTextBlock(spans.map(span => cx.theme.style(span.s, span.t)).join(""), cx.width);
}

/** Turns off every text attribute but inverse, and the foreground. */
const CLOSE = "\x1b[22m\x1b[23m\x1b[24m\x1b[29m\x1b[39m";

interface BoxTerm {
	box: NoticeBox;
	severity: string;
	background?: string;
	leadingSpace?: boolean;
}

/** The block of a notice box at `width`, with selection metadata excluding fill padding. */
function noticeBoxBlock(cx: PaintContext, term: Partial<BoxTerm>): Block {
	const box = term.box;
	if (!box) return EMPTY_BLOCK;
	const theme = cx.theme;
	const inner = Math.max(1, cx.width - 2);
	const glyph = box.icon ? theme.symbols.icon(box.icon) : "";
	const header = wrapWithSelection(replaceTabs(glyph ? `${glyph} ${box.header}` : box.header), inner, 1);
	const lines: string[] = [...header.rows];
	const innerSelection: SelectionRow[] = [...header.selection];
	if (box.body && box.body.length > 0) {
		lines.push("");
		innerSelection.push(BLANK_LINE_ROW);
		for (const text of box.body) {
			const wrapped = wrapWithSelection(replaceTabs(text), inner, 1);
			lines.push(...wrapped.rows);
			innerSelection.push(...wrapped.selection);
		}
	}
	// Each line closes its attributes and color before the fill runs on to the edge.
	const content = ["", ...lines, ""].map(line => padTo(` ${line}${line ? CLOSE : ""}`, cx.width));
	const fill = term.background
		? (row: string) => fillRow(theme, term.background!, row, cx.width)
		: (row: string) => theme.style(`inverse ${term.severity ?? "warning"}`, row);
	const rows = content.map(fill);
	const selection: SelectionRow[] = [DECORATIVE_ROW, ...innerSelection, DECORATIVE_ROW];
	return term.leadingSpace === false
		? { rows, selection }
		: { rows: ["", ...rows], selection: [DECORATIVE_ROW, ...selection] };
}

/** The rows of a notice box at `width`. */
export function noticeBoxRows(cx: PaintContext, term: Partial<BoxTerm>): string[] {
	return [...noticeBoxBlock(cx, term).rows];
}

function paintNoticeBox(node: UiNode, cx: PaintContext): Block {
	return noticeBoxBlock(cx, termOf<BoxTerm>(node));
}

defineRolePainter("row", "omp.notice", paintNoticeRow, { prefix: true });
defineRolePainter("col", "omp.status-block", paintStatusBlock);
defineRolePainter("toast", "omp.toast.status", paintStatusToast);
// A status kept out of native toasts (`col`, hidden natively) draws as the toast would.
defineRolePainter("col", "omp.toast.status", paintStatusToast);
defineRolePainter("row", "omp.recap", paintRecap);
defineRolePainter("text", "omp.tool.elided", paintElided);
defineRolePainter("card", "omp.notice", paintNoticeBox, { prefix: true });
defineRolePainter("section", "omp.notice", paintNoticeBox, { prefix: true });
defineRolePainter("checklist", "omp.notice", paintNoticeBox, { prefix: true });

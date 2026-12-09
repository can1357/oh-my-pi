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
import {
	type Block,
	defineRolePainter,
	EMPTY_BLOCK,
	type PaintContext,
	type ToggleTarget,
} from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { padTo, replaceTabs, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { terminalPaddingX } from "../terminal-padding";
import type { NoticeBox, StatusRow } from "../../transcript/messages/notices";
import { fillRow, paddedText, propsOf, termOf } from "./fill";

interface LineTerm {
	line?: { label?: string; message: string };
	alt?: UiNode | readonly UiNode[];
}

function altNodes(alt: UiNode | readonly UiNode[]): readonly UiNode[] {
	return Array.isArray(alt) ? alt : [alt as UiNode];
}

function paintNoticeRow(node: UiNode, cx: PaintContext): Block {
	const term = termOf<LineTerm>(node);
	if (term.alt)
		return stack(
			altNodes(term.alt).map(child => cx.paint(child, cx.width)),
			0,
		);
	if (!term.line) return EMPTY_BLOCK;
	const tone = propsOf<{ tone: string }>(node).tone ?? "warning";
	const text = term.line.label ? `${term.line.label}: ${term.line.message}` : term.line.message;
	return { rows: ["", ...paddedText(cx.theme.fg(tone, text), cx.width)] };
}

/** Rows of one status row: parts joined by spaces under the row's indent. */
export function statusRows(cx: PaintContext, row: Pick<StatusRow, "parts" | "indent">): string[] {
	const parts = row.parts.flatMap(part =>
		part && part.text !== "" ? [part.color ? cx.theme.fg(part.color, part.text) : part.text] : [],
	);
	if (parts.length === 0) return [];
	// The indent pads both sides.
	const indent = " ".repeat(terminalPaddingX(row.indent));
	return wrap(replaceTabs(parts.join(" ")), Math.max(1, cx.width - 2 * indent.length)).map(line => indent + line);
}

function paintStatusBlock(node: UiNode, cx: PaintContext): Block {
	const rows = termOf<{ rows: readonly StatusRow[] }>(node).rows ?? [];
	return { rows: rows.flatMap(row => statusRows(cx, row)) };
}

function paintStatusToast(node: UiNode, cx: PaintContext): Block {
	const term = termOf<{ message: string; color: string }>(node);
	const message = term.message ?? "";
	return {
		rows: ["", ...paddedText(term.color ? cx.theme.fg(term.color, message) : message, cx.width)],
	};
}

function paintRecap(node: UiNode, cx: PaintContext): Block {
	const recap = termOf<{ recap: string }>(node).recap ?? "";
	return {
		rows: ["", ...paddedText(cx.theme.style("dim em", `※ recap: ${recap}`), cx.width)],
	};
}

function paintElided(node: UiNode, cx: PaintContext): Block {
	const spans = propsOf<{ spans: readonly { t: string; s?: string }[] }>(node).spans ?? [];
	return {
		rows: paddedText(spans.map(span => cx.theme.style(span.s, span.t)).join(""), cx.width),
	};
}

/** Turns off every text attribute but inverse, and the foreground. */
const CLOSE = "\x1b[22m\x1b[23m\x1b[24m\x1b[29m\x1b[39m";

interface BoxTerm {
	box: NoticeBox;
	severity: string;
	background?: string;
	leadingSpace?: boolean;
}

function noticeBoxLayout(
	cx: PaintContext,
	term: Partial<BoxTerm>,
): {
	readonly rows: string[];
	readonly headerRow: number;
	readonly headerHeight: number;
	readonly headerPrefixWidth?: number;
	readonly hintRow: number;
	readonly hintHeight: number;
} {
	const box = term.box;
	if (!box) return { rows: [], headerRow: -1, headerHeight: 0, hintRow: -1, hintHeight: 0 };
	const theme = cx.theme;
	const inner = Math.max(1, cx.width - 2);
	const glyph = box.icon ? theme.symbols.icon(box.icon) : "";
	const headerLines = wrap(replaceTabs(glyph ? `${glyph} ${box.header}` : box.header), inner);
	const lines = [...headerLines];
	let hintRowStart = -1;
	let hintRowHeight = 0;
	if (box.body && box.body.length > 0) {
		lines.push("");
		box.body.forEach((text, index) => {
			const start = lines.length;
			const wrapped = wrap(replaceTabs(text), inner);
			lines.push(...wrapped);
			if (box.hintIndex === index && wrapped.some(line => stripEscapes(line).trim().length > 0)) {
				hintRowStart = start;
				hintRowHeight = wrapped.length;
			}
		});
	}
	// Each line closes its attributes and color before the fill runs on to the edge.
	const content = ["", ...lines, ""].map(line => padTo(` ${line}${line ? CLOSE : ""}`, cx.width));
	const fill = term.background
		? (row: string) => fillRow(theme, term.background!, row, cx.width)
		: (row: string) => theme.style(`inverse ${term.severity ?? "warning"}`, row);
	const filled = content.map(fill);
	const lead = term.leadingSpace === false ? 0 : 1;
	const rows = lead === 0 ? filled : ["", ...filled];
	const headerHasText = headerLines.some(line => stripEscapes(line).trim().length > 0);
	const firstNonEmpty = lines.findIndex(line => stripEscapes(line).trim().length > 0);
	const headerRow = headerHasText ? lead + 1 : firstNonEmpty >= 0 ? lead + 1 + firstNonEmpty : -1;
	const headerHeight = headerHasText ? headerLines.length : firstNonEmpty >= 0 ? 1 : 0;
	const headerPrefixWidth = headerHasText && glyph ? 1 + visibleWidth(`${glyph} `) : undefined;
	const hintRow = hintRowStart >= 0 ? lead + 1 + hintRowStart : -1;
	return { rows, headerRow, headerHeight, headerPrefixWidth, hintRow, hintHeight: hintRowHeight };
}

/** The rows of a notice box at `width`. */
export function noticeBoxRows(cx: PaintContext, term: Partial<BoxTerm>): string[] {
	return noticeBoxLayout(cx, term).rows;
}

function paintNoticeBox(node: UiNode, cx: PaintContext): Block {
	const layout = noticeBoxLayout(cx, termOf<BoxTerm>(node));
	if (layout.rows.length === 0) return { rows: [] };
	const props = propsOf<{ collapsible: boolean; collapsed: boolean }>(node);
	if (props.collapsible !== true || typeof props.collapsed !== "boolean") return { rows: layout.rows };
	const nextCollapsed = !props.collapsed;
	const toggles: ToggleTarget[] = [];
	if (layout.headerRow >= 0 && layout.headerHeight > 0) {
		toggles.push({
			row: layout.headerRow,
			height: 1,
			...(layout.headerPrefixWidth === undefined ? {} : { col: 0, width: layout.headerPrefixWidth }),
			node,
			collapsed: nextCollapsed,
		});
	}
	if (props.collapsed && layout.hintRow >= layout.headerRow + layout.headerHeight && layout.hintHeight > 0) {
		toggles.push({ row: layout.hintRow, height: layout.hintHeight, node, collapsed: false });
	}
	return { rows: layout.rows, toggles };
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

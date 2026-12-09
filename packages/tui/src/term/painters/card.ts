/**
 * `card`: its children in a rounded box with the head in the top edge
 * (border in the tone's or status's color; `variant:"bare"` drops the box);
 * collapsed, a card with a `preview` keeps that many body rows under a
 * `… N more lines` row, without one it shows its head only. Also the
 * disclosure helpers `section` and the generic `tool` share.
 */
import type { TspCardProps, TspCardStatus, TspPreview, TspTone } from "@oh-my-pi/pi-wire";
import type { UiNode } from "../../node";
import { padTo, truncate, visibleWidth } from "../../text/width";
import type { Theme } from "../../theme/contract";
import { type Block, definePainter, EMPTY_BLOCK, type PaintContext } from "../paint";
import {
	clipSelection,
	DECORATIVE_ROW,
	offsetSelection,
	selectableSpanRow,
	type SelectionRow,
	selectionRowsOf,
	sliceSelection,
	trimmedEndCol,
} from "../selection";
import { stack, styledText } from "./layout";

/** Children painted at `width`, stacked with preserved selection metadata. */
export function bodyBlock(node: UiNode, cx: PaintContext, width: number): Block {
	const w = Math.max(1, width);
	return stack(
		node.children().map(child => cx.paint(child, w)),
		0,
	);
}

/** Children painted at `width`, stacked. */
export function bodyRows(node: UiNode, cx: PaintContext, width: number): string[] {
	return [...bodyBlock(node, cx, width).rows];
}

/** A collapsed body block clamped to its preview (`… N more lines` after), or dropped without one. */
export function disclosedBlock(theme: Theme, block: Block, collapsed: boolean, preview: TspPreview | undefined): Block {
	if (!collapsed) return block;
	if (preview === undefined || preview === "auto" || typeof preview !== "object") return EMPTY_BLOCK;
	const keep = Math.max(0, preview.lines);
	if (block.rows.length <= keep) return block;
	const hidden = block.rows.length - keep;
	const more = theme.style("dim", `… ${hidden} more line${hidden === 1 ? "" : "s"}`);
	const rows = [...block.rows.slice(0, keep), more];
	const selection = block.selection
		? [...sliceSelection(block.selection, 0, keep), selectableSpanRow(0, trimmedEndCol(more))]
		: undefined;
	return { rows, ...(selection ? { selection } : {}) };
}

/** A collapsed body clamped to its preview (`… N more lines` after), or dropped without one. */
export function disclosed(
	theme: Theme,
	rows: readonly string[],
	collapsed: boolean,
	preview: TspPreview | undefined,
): string[] {
	return [...disclosedBlock(theme, { rows }, collapsed, preview).rows];
}

export function marker(theme: Theme, collapsible: boolean | undefined, collapsed: boolean | undefined): string {
	if (!collapsible) return "";
	return `${theme.style("dim", theme.symbols.symbol(collapsed ? "nav.expand" : "nav.collapse"))} `;
}

/** A rounded box around `block` at `width`, `head` in the top edge, borders in `border`, with selection metadata. */
export function boxBlock(theme: Theme, block: Block, width: number, head: string, border: string): Block {
	const box = theme.symbols.box;
	if (width < 4) {
		const rows = block.rows.map(row => truncate(row, width));
		const selection = clipSelection(selectionRowsOf(block), width);
		return { rows, selection };
	}
	const inner = width - 4;
	const truncatedHead = head ? truncate(head, Math.max(0, width - 6), theme.symbols.ellipsis) : "";
	const label = truncatedHead ? ` ${truncatedHead} ` : "";
	const fill = Math.max(0, width - 3 - visibleWidth(label));
	const topLead = `${box.topLeft}${box.horizontal}`;
	const top = `${theme.style(border, topLead)}${label}${theme.style(border, `${box.horizontal.repeat(fill)}${box.topRight}`)}`;
	const side = theme.style(border, box.vertical);
	const sideWidth = visibleWidth(box.vertical);
	const colOffset = sideWidth + 1;
	const out = [top];
	const headStart = visibleWidth(topLead) + 1;
	const selection: SelectionRow[] = [
		truncatedHead ? selectableSpanRow(headStart, headStart + trimmedEndCol(truncatedHead)) : DECORATIVE_ROW,
	];
	for (const row of block.rows) out.push(`${side} ${padTo(truncate(row, inner, ""), inner)} ${side}`);
	const bodySel = offsetSelection(clipSelection(selectionRowsOf(block), inner), 1, colOffset);
	selection.push(...bodySel);
	out.push(theme.style(border, `${box.bottomLeft}${box.horizontal.repeat(width - 2)}${box.bottomRight}`));
	selection.push(DECORATIVE_ROW);
	return { rows: out, selection };
}

/** A rounded box around `rows` at `width`, `head` in the top edge, borders in `border`. */
export function boxRows(theme: Theme, rows: readonly string[], width: number, head: string, border: string): string[] {
	return [...boxBlock(theme, { rows }, width, head, border).rows];
}

export function borderOf(tone: TspTone | undefined, status: TspCardStatus | undefined): string {
	if (tone === "error" || status === "error") return "error";
	if (tone === "warning") return "warning";
	if (tone === "success") return "success";
	if (tone === "info" || tone === "pending" || status === "running" || status === "pending") return "accent";
	return "dim";
}

definePainter("card", (node, cx): Block => {
	const props = node.props() as TspCardProps & { tone?: TspTone };
	const theme = cx.theme;
	if (cx.width <= 0) return EMPTY_BLOCK;
	const head = `${marker(theme, props.collapsible, props.collapsed)}${styledText(theme, props.head)}`;
	const bare = props.variant === "bare";
	const body = disclosedBlock(
		theme,
		bodyBlock(node, cx, bare ? cx.width : cx.width - 4),
		props.collapsed === true,
		props.preview,
	);
	if (bare) {
		const rows: string[] = [];
		const selection: SelectionRow[] = [];
		if (head) {
			const cutHead = truncate(head, cx.width, theme.symbols.ellipsis);
			rows.push(cutHead);
			selection.push(selectableSpanRow(0, trimmedEndCol(cutHead)));
		}
		const rowOffset = rows.length;
		for (const row of body.rows) rows.push(truncate(row, cx.width, ""));
		selection.push(...clipSelection(offsetSelection(selectionRowsOf(body), rowOffset, 0), cx.width));
		return { rows, selection };
	}
	return boxBlock(theme, body, cx.width, head, borderOf(props.tone, props.status));
});

/**
 * `card`: its children in a rounded box with the head in the top edge
 * (border in the tone's or status's color; `variant:"bare"` drops the box);
 * collapsed, a card with a `preview` keeps that many body rows under a
 * `… N more lines` row, without one it shows its head only. Also the
 * disclosure helpers `section` and the generic `tool` share.
 */
import type { TspCardProps, TspCardStatus, TspPreview, TspTone, TspToolProps } from "@oh-my-pi/pi-wire";
import type { UiNode } from "../../node";
import { padTo, truncate, visibleWidth } from "../../text/width";
import type { Theme } from "../../theme/contract";
import { type Block, definePainter, EMPTY_BLOCK, type PaintContext, type ToggleTarget } from "../paint";
import { shiftToggle, styledText } from "./layout";

/** Children painted at `width`, stacked with their shifted toggle targets. */
export function bodyParts(
	node: UiNode,
	cx: PaintContext,
	width: number,
): { readonly rows: string[]; readonly toggles: ToggleTarget[] } {
	const rows: string[] = [];
	const toggles: ToggleTarget[] = [];
	for (const child of node.children()) {
		const top = rows.length;
		const block = cx.paint(child, Math.max(1, width));
		rows.push(...block.rows);
		for (const target of block.toggles ?? []) toggles.push(shiftToggle(target, top));
	}
	return { rows, toggles };
}

/** Children painted at `width`, stacked. */
export function bodyRows(node: UiNode, cx: PaintContext, width: number): string[] {
	return bodyParts(node, cx, width).rows;
}

/** A collapsed body clamped to its preview (`… N more lines` after), plus whether a hint row was added. */
export function disclosedBody(
	theme: Theme,
	rows: readonly string[],
	collapsed: boolean,
	preview: TspPreview | TspToolProps["preview"] | undefined,
): { readonly rows: string[]; readonly truncated: boolean } {
	if (!collapsed) return { rows: [...rows], truncated: false };
	if (preview === undefined || preview === null || typeof preview !== "object" || !("lines" in preview)) {
		return { rows: [], truncated: false };
	}
	const keep = Math.max(0, preview.lines);
	if (rows.length <= keep) return { rows: [...rows], truncated: false };
	const hidden = rows.length - keep;
	return {
		rows: [...rows.slice(0, keep), theme.style("dim", `… ${hidden} more line${hidden === 1 ? "" : "s"}`)],
		truncated: true,
	};
}

/** A collapsed body clamped to its preview (`… N more lines` after), or dropped without one. */
export function disclosed(
	theme: Theme,
	rows: readonly string[],
	collapsed: boolean,
	preview: TspPreview | undefined,
): string[] {
	return disclosedBody(theme, rows, collapsed, preview).rows;
}

export function marker(theme: Theme, collapsible: boolean | undefined, collapsed: boolean | undefined): string {
	if (!collapsible) return "";
	return `${theme.style("dim", theme.symbols.symbol(collapsed ? "nav.expand" : "nav.collapse"))} `;
}

/** A rounded box around `rows` at `width`, `head` in the top edge, borders in `border`. */
export function boxRows(theme: Theme, rows: readonly string[], width: number, head: string, border: string): string[] {
	const box = theme.symbols.box;
	if (width < 4) return rows.map(row => truncate(row, width));
	const inner = width - 4;
	const label = head ? ` ${truncate(head, Math.max(0, width - 6), theme.symbols.ellipsis)} ` : "";
	const fill = Math.max(0, width - 3 - visibleWidth(label));
	const top = `${theme.style(border, `${box.topLeft}${box.horizontal}`)}${label}${theme.style(border, `${box.horizontal.repeat(fill)}${box.topRight}`)}`;
	const side = theme.style(border, box.vertical);
	const out = [top];
	for (const row of rows) out.push(`${side} ${padTo(truncate(row, inner, ""), inner)} ${side}`);
	out.push(theme.style(border, `${box.bottomLeft}${box.horizontal.repeat(width - 2)}${box.bottomRight}`));
	return out;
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
	const mark = marker(theme, props.collapsible, props.collapsed);
	const title = styledText(theme, props.head);
	const head = `${mark}${title}`;
	const bare = props.variant === "bare";
	const collapsed = props.collapsed === true;
	const childBody = bodyParts(node, cx, bare ? cx.width : cx.width - 4);
	const { rows: body, truncated } = disclosedBody(theme, childBody.rows, collapsed, props.preview);
	const toggles: ToggleTarget[] = [];
	if (bare) {
		const rows = head ? [truncate(head, cx.width, theme.symbols.ellipsis)] : [];
		const offset = rows.length;
		for (const row of body) rows.push(truncate(row, cx.width, ""));
		if (props.collapsible && rows.length > 0) {
			if (head) {
				toggles.push({
					row: 0,
					height: 1,
					...(title ? { col: 0, width: visibleWidth(mark) } : {}),
					node,
					collapsed: !collapsed,
				});
			}
			if (truncated) toggles.push({ row: rows.length - 1, height: 1, node, collapsed: false });
		}
		if (!collapsed) {
			for (const target of childBody.toggles) toggles.push(shiftToggle(target, offset));
		}
		return { rows, ...(props.collapsible || toggles.length > 0 ? { toggles } : {}) };
	}
	const rows = boxRows(theme, body, cx.width, head, borderOf(props.tone, props.status));
	const boxed = cx.width >= 4;
	if (boxed) {
		if (props.collapsible && rows.length > 0) {
			const box = theme.symbols.box;
			toggles.push({
				row: 0,
				height: 1,
				...(title ? { col: 0, width: visibleWidth(`${box.topLeft}${box.horizontal} ${mark}`) } : {}),
				node,
				collapsed: !collapsed,
			});
			if (collapsed) {
				if (truncated && rows.length >= 2)
					toggles.push({ row: rows.length - 2, height: 1, node, collapsed: false });
				if (rows.length > 1) toggles.push({ row: rows.length - 1, height: 1, node, collapsed: false });
			}
		}
		if (!collapsed) {
			for (const target of childBody.toggles) toggles.push(shiftToggle(target, 1, 2));
		}
	} else {
		if (props.collapsible && truncated && rows.length > 0) {
			toggles.push({ row: rows.length - 1, height: 1, node, collapsed: false });
		}
		if (!collapsed) {
			for (const target of childBody.toggles) toggles.push(target);
		}
	}
	return { rows, ...(props.collapsible || toggles.length > 0 ? { toggles } : {}) };
});

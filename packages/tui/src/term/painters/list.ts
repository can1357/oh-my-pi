/**
 * `list` and its `item`s. An item is `icon label  detail … value` on one row
 * (label and detail cut, the value at the row's end). A list stacks its
 * items; a selectable list (one with a `selected` prop) marks the selected
 * item with a pointer and indents the rest, a plain list bullets them.
 * `max` keeps the first items under a `… N more` row; `empty` shows when
 * there are none.
 */
import type { TspItemProps, TspListProps, TspTone } from "@oh-my-pi/pi-wire";
import type { UiNode } from "../../node";
import type { Theme } from "../../theme/contract";
import { padTo, truncate, visibleWidth } from "../../text/width";
import { type Block, definePainter, EMPTY_BLOCK, type Hit } from "../paint";
import { LIST_ABOVE_HIT, LIST_MORE_HIT, listMaxItems, listWindow } from "../widgets/list";
import { styledText } from "./layout";

/** The one-row line of an item at `width`. */
export function itemLine(theme: Theme, props: TspItemProps & { tone?: TspTone }, width: number): string {
	const icon = props.icon ? theme.symbols.icon(props.icon) : "";
	let label = styledText(theme, props.label);
	if (props.tone) label = theme.style(props.tone, label);
	if (props.disabled) label = theme.style("dim", label);
	const detail = styledText(theme, props.detail);
	const value = styledText(theme, props.value);
	let head = icon ? `${icon} ${label}` : label;
	if (detail) head += `  ${theme.style("muted", detail)}`;
	if (!value) return truncate(head, width, theme.symbols.ellipsis);
	const valueWidth = visibleWidth(value);
	if (valueWidth + 2 >= width) return truncate(head, width, theme.symbols.ellipsis);
	const room = width - valueWidth - 2;
	return `${padTo(truncate(head, room, theme.symbols.ellipsis), room)}  ${value}`;
}

definePainter("item", (node, cx) => {
	if (cx.width <= 0) return EMPTY_BLOCK;
	return { rows: [itemLine(cx.theme, node.props() as TspItemProps, cx.width)] };
});

definePainter("list", (node, cx): Block => {
	const props = node.props() as TspListProps;
	const theme = cx.theme;
	const items = node.children().filter(child => child.props().hidden !== true);
	if (items.length === 0) {
		const empty = styledText(theme, props.empty);
		return empty
			? {
					rows: [truncate(theme.style("muted", empty), cx.width, theme.symbols.ellipsis)],
				}
			: EMPTY_BLOCK;
	}
	const selectable = props.selected !== undefined;
	const hovered = selectable ? cx.hovered(node)?.item : undefined;
	const limit = listMaxItems(props.max);
	const selectedIdx = selectable ? items.findIndex(item => item.key() === props.selected) : -1;
	const win = listWindow(items.length, limit, selectedIdx);
	const shown = items.slice(win.start, win.end);
	const rows: string[] = [];
	const hits: Hit[] = [];
	const inner = Math.max(0, cx.width - 2);
	if (win.showAbove) {
		rows.push(truncate(theme.style("muted", `↑ ${win.start} more`), cx.width, ""));
		if (selectable) hits.push({ row: 0, col: 0, width: cx.width, height: 1, node, item: LIST_ABOVE_HIT });
	}
	for (const item of shown) {
		const key = item.key();
		const selected = selectable && key !== undefined && key === props.selected;
		const isHovered = selectable && !selected && key !== undefined && key === hovered;
		const marker = selectable ? (selected ? theme.style("accent", "❯") : " ") : theme.style("dim", "•");
		const block = cx.paint(item, inner);
		const start = rows.length;
		for (let r = 0; r < block.rows.length; r++) {
			const row = block.rows[r]!;
			const line = `${r === 0 ? marker : " "} ${selected ? theme.style("strong", row) : row}`;
			rows.push(isHovered ? theme.bg("selectedBg", padTo(line, cx.width)) : line);
		}
		if (block.rows.length > 0)
			hits.push({
				row: start,
				col: 0,
				width: cx.width,
				height: block.rows.length,
				node: node as UiNode,
				item: key,
			});
	}
	const hiddenBelow = items.length - win.end;
	if (win.showBelow && hiddenBelow > 0) {
		const moreRow = rows.length;
		rows.push(truncate(theme.style("muted", `${theme.symbols.ellipsis} ${hiddenBelow} more`), cx.width, ""));
		if (selectable) hits.push({ row: moreRow, col: 0, width: cx.width, height: 1, node, item: LIST_MORE_HIT });
	}
	return hits.length > 0 ? { rows, hits } : { rows };
});

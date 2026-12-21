/**
 * `list` input for selectable lists (`selected !== undefined`):
 * - ↑/↓, Home/End move the selection (`select`, skipping hidden and disabled rows),
 *   ⏎ activates (`activate`, never for hidden or disabled rows).
 * - Pointer: hover highlights via `cx.hovered`, wheel steps the selection without
 *   wrapping (skipping hidden and disabled rows; plain non-selectable lists leave
 *   the wheel to the transcript), left click selects an unselected row (disabled
 *   rows can be selected) or activates the already-selected enabled row (falling
 *   back to `select` when no handler on the bubble path handles `activate`), and
 *   clicking overflow indicators steps into the hidden-by-window items.
 */
import type { TspItemProps, TspListProps } from "@oh-my-pi/pi-wire";
import type { UiNode } from "../../node";
import { widgetKeyMatches } from "../keymap";
import { defineWidget, type WidgetContext } from "../widgets";

/** Sentinel hit items for overflow indicator rows in `painters/list.ts`. */
export const LIST_ABOVE_HIT = "\u0000list-above";
export const LIST_MORE_HIT = "\u0000list-more";

/** One navigable visible keyed child of a `<list>`. */
export interface ListItemEntry {
	readonly key: string;
	readonly disabled: boolean;
}

/** Numeric row limit from a list's `max` prop. */
export function listMaxItems(max: TspListProps["max"]): number | undefined {
	if (max === undefined) return undefined;
	return typeof max === "number" ? max : max.lines;
}

/** Visible slice and overflow indicators for a `list` of `total` items within `limit` rows. */
export function listWindow(
	total: number,
	limit: number | undefined,
	selectedIdx: number,
): { readonly start: number; readonly end: number; readonly showAbove: boolean; readonly showBelow: boolean } {
	if (limit === undefined || total <= limit) {
		return { start: 0, end: total, showAbove: false, showBelow: false };
	}
	if (limit <= 0) {
		return { start: 0, end: 0, showAbove: false, showBelow: false };
	}
	const hasSelection = selectedIdx >= 0 && selectedIdx < total;
	if (limit === 1) {
		if (hasSelection) {
			return { start: selectedIdx, end: selectedIdx + 1, showAbove: false, showBelow: false };
		}
		return { start: 0, end: 0, showAbove: false, showBelow: total > 0 };
	}
	if (limit === 2) {
		const start = hasSelection ? selectedIdx : 0;
		const end = Math.min(total, start + 1);
		const showBelow = end < total;
		const showAbove = !showBelow && start > 0;
		return { start, end, showAbove, showBelow };
	}
	const edgeSlots = limit - 1;
	if (!hasSelection || selectedIdx < edgeSlots) {
		return { start: 0, end: edgeSlots, showAbove: false, showBelow: true };
	}
	if (selectedIdx >= total - edgeSlots) {
		return { start: total - edgeSlots, end: total, showAbove: true, showBelow: false };
	}
	const midSlots = limit - 2;
	const start = Math.max(1, Math.min(total - 1 - midSlots, selectedIdx - Math.floor(midSlots / 2)));
	return { start, end: start + midSlots, showAbove: true, showBelow: true };
}

function isChildHidden(child: UiNode): boolean {
	return child.props().hidden === true;
}

function isChildDisabled(child: UiNode): boolean {
	return child.kind === "item" && (child.props() as TspItemProps).disabled === true;
}

/** Direct visible keyed children of a `<list>`, in order (`hidden` children excluded). */
export function listItems(node: UiNode): ListItemEntry[] {
	const items: ListItemEntry[] = [];
	for (const child of node.children()) {
		if (isChildHidden(child)) continue;
		const key = child.key();
		if (key === undefined) continue;
		items.push({ key, disabled: isChildDisabled(child) });
	}
	return items;
}

/** Next non-disabled visible item key `delta` steps from the current selection (clamped, no wrap). */
export function listStep(node: UiNode, delta: -1 | 1): string | undefined {
	const props = node.props() as TspListProps;
	const items = listItems(node);
	if (items.length === 0) return undefined;
	const at = props.selected == null ? -1 : items.findIndex(item => item.key === props.selected);
	if (at < 0) {
		const target = delta < 0 ? items.findLast(item => !item.disabled) : items.find(item => !item.disabled);
		return target?.key;
	}
	for (let i = at + delta; i >= 0 && i < items.length; i += delta) {
		if (!items[i]!.disabled) return items[i]!.key;
	}
	return undefined;
}

function findVisibleItem(node: UiNode, key: string): ListItemEntry | undefined {
	return listItems(node).find(item => item.key === key);
}

function stepIntoHidden(node: UiNode, direction: -1 | 1, cx: WidgetContext): boolean {
	const props = node.props() as TspListProps;
	const children = node.children().filter(child => !isChildHidden(child));
	const selectedIdx = props.selected == null ? -1 : children.findIndex(child => child.key() === props.selected);
	const win = listWindow(children.length, listMaxItems(props.max), selectedIdx);
	let target: string | undefined;
	if (direction < 0) {
		for (let i = Math.min(children.length - 1, win.start - 1); i >= 0; i--) {
			const child = children[i]!;
			const key = child.key();
			if (key !== undefined && !isChildDisabled(child)) {
				target = key;
				break;
			}
		}
	} else {
		for (let i = Math.max(0, win.end); i < children.length; i++) {
			const child = children[i]!;
			const key = child.key();
			if (key !== undefined && !isChildDisabled(child)) {
				target = key;
				break;
			}
		}
	}
	if (target !== undefined) {
		if (target !== props.selected) cx.emit({ type: "select", key: cx.keypath, item: target });
		return true;
	}
	return stepList(node, direction, cx);
}

function stepList(node: UiNode, delta: -1 | 1, cx: WidgetContext): boolean {
	const props = node.props() as TspListProps;
	const target = listStep(node, delta);
	if (target !== undefined && target !== props.selected) cx.emit({ type: "select", key: cx.keypath, item: target });
	return true;
}

defineWidget("list", {
	key(node, key, cx) {
		if (key.kind === "release") return false;
		const props = node.props() as TspListProps;
		if (props.selected === undefined) return false;
		if (widgetKeyMatches(key, "select.up")) return stepList(node, -1, cx);
		if (widgetKeyMatches(key, "select.down")) return stepList(node, 1, cx);
		if (key.id === "home") {
			const first = listItems(node).find(item => !item.disabled)?.key;
			if (first !== undefined && first !== props.selected) cx.emit({ type: "select", key: cx.keypath, item: first });
			return true;
		}
		if (key.id === "end") {
			const last = listItems(node).findLast(item => !item.disabled)?.key;
			if (last !== undefined && last !== props.selected) cx.emit({ type: "select", key: cx.keypath, item: last });
			return true;
		}
		if (widgetKeyMatches(key, "select.confirm") && props.selected !== null) {
			const current = findVisibleItem(node, props.selected);
			if (current && !current.disabled) {
				cx.emit({ type: "activate", key: cx.keypath, item: props.selected });
			}
			return true;
		}
		return false;
	},
	mouse(node, mouse, _at, cx, hit) {
		const props = node.props() as TspListProps;
		if (props.selected === undefined) return false;
		if (mouse.action === "move") return true;
		if (mouse.action === "press" && (mouse.button === "wheel-up" || mouse.button === "wheel-down")) {
			return stepList(node, mouse.button === "wheel-up" ? -1 : 1, cx);
		}
		if (mouse.action === "press" && mouse.button === "left") {
			if (hit.item === LIST_ABOVE_HIT) return stepIntoHidden(node, -1, cx);
			if (hit.item === LIST_MORE_HIT) return stepIntoHidden(node, 1, cx);
			if (hit.item !== undefined) {
				if (hit.item === props.selected) {
					const current = findVisibleItem(node, hit.item);
					if (current && !current.disabled) {
						const type = cx.handles?.("activate") === false ? "select" : "activate";
						cx.emit({ type, key: cx.keypath, item: hit.item });
					}
					return true;
				}
				cx.emit({ type: "select", key: cx.keypath, item: hit.item });
				return true;
			}
		}
		return false;
	},
});

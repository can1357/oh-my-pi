/**
 * `list` input for selectable lists (`selected !== undefined`):
 * - ↑/↓, Home/End move the selection (`select`), ⏎ activates (`activate`).
 * - Pointer: hover highlights via `cx.hovered`, wheel steps the selection,
 *   left click selects (or activates the already-selected item), and clicking
 *   overflow indicators steps into the hidden items.
 */
import type { TspListProps } from "@oh-my-pi/pi-wire";
import type { UiNode } from "../../node";
import { widgetKeyMatches } from "../keymap";
import { defineWidget, type WidgetContext } from "../widgets";

/** Sentinel hit items for overflow indicator rows in `painters/list.ts`. */
export const LIST_ABOVE_HIT = "\u0000list-above";
export const LIST_MORE_HIT = "\u0000list-more";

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

function listKeys(node: UiNode): string[] {
	const keys: string[] = [];
	for (const child of node.children()) {
		const key = child.key();
		if (key !== undefined) keys.push(key);
	}
	return keys;
}

function stepIntoHidden(node: UiNode, direction: -1 | 1, cx: WidgetContext): boolean {
	const props = node.props() as TspListProps;
	const children = node.children();
	const selectedIdx = props.selected == null ? -1 : children.findIndex(child => child.key() === props.selected);
	const win = listWindow(children.length, listMaxItems(props.max), selectedIdx);
	let target: string | undefined;
	if (direction < 0) {
		for (let i = Math.min(children.length - 1, win.start - 1); i >= 0; i--) {
			const key = children[i]!.key();
			if (key !== undefined) {
				target = key;
				break;
			}
		}
	} else {
		for (let i = Math.max(0, win.end); i < children.length; i++) {
			const key = children[i]!.key();
			if (key !== undefined) {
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

function stepList(node: UiNode, delta: number, cx: WidgetContext): boolean {
	const props = node.props() as TspListProps;
	const keys = listKeys(node);
	if (keys.length === 0) return true;
	const at = props.selected == null ? -1 : keys.indexOf(props.selected);
	const next = at < 0 ? (delta < 0 ? keys.length - 1 : 0) : Math.max(0, Math.min(keys.length - 1, at + delta));
	const target = keys[next];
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
			const first = listKeys(node)[0];
			if (first !== undefined && first !== props.selected) cx.emit({ type: "select", key: cx.keypath, item: first });
			return true;
		}
		if (key.id === "end") {
			const last = listKeys(node).at(-1);
			if (last !== undefined && last !== props.selected) cx.emit({ type: "select", key: cx.keypath, item: last });
			return true;
		}
		if (widgetKeyMatches(key, "select.confirm") && props.selected !== null) {
			cx.emit({ type: "activate", key: cx.keypath, item: props.selected });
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
				if (hit.item === props.selected) cx.emit({ type: "activate", key: cx.keypath, item: hit.item });
				else cx.emit({ type: "select", key: cx.keypath, item: hit.item });
				return true;
			}
		}
		return false;
	},
});

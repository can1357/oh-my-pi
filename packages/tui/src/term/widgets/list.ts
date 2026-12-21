/**
 * `list` pointer input: shared click and wheel rules for every `<list>`.
 *
 * - Clicking an unselected row sends `select` (disabled rows can be selected).
 * - Clicking the already-selected row sends `activate`, never for a disabled
 *   row. If no handler on the bubble path handles `activate` (a select-only
 *   list), falls back to `select` so existing callers keep working.
 * - Wheel up/down on a selectable list (`selected !== undefined`) moves the
 *   selection to the nearest non-disabled item in that direction without
 *   wrapping; plain non-selectable lists leave the wheel to the transcript.
 */
import type { TspItemProps, TspListProps } from "@oh-my-pi/pi-wire";
import type { UiNode } from "../../node";
import { defineWidget } from "../widgets";

/** One navigable `<item>` child of a `<list>`. */
export interface ListItemEntry {
	readonly key: string;
	readonly disabled: boolean;
}

/** Direct keyed `<item>` children of a `<list>`, in order. */
export function listItems(node: UiNode): ListItemEntry[] {
	const items: ListItemEntry[] = [];
	for (const child of node.children()) {
		if (child.kind !== "item") continue;
		const key = child.key();
		if (key === undefined) continue;
		items.push({ key, disabled: (child.props() as TspItemProps).disabled === true });
	}
	return items;
}

/** Next non-disabled item key `delta` steps from the current selection (clamped, no wrap). */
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

function isDisabled(node: UiNode, key: string): boolean {
	for (const child of node.children()) {
		if (child.kind === "item" && child.key() === key) {
			return (child.props() as TspItemProps).disabled === true;
		}
	}
	return false;
}

defineWidget("list", {
	mouse(node, mouse, _at, cx, hit) {
		if (mouse.action !== "press") return false;
		const props = node.props() as TspListProps;
		if (mouse.button === "wheel-up" || mouse.button === "wheel-down") {
			if (props.selected === undefined) return false;
			const next = listStep(node, mouse.button === "wheel-up" ? -1 : 1);
			if (next !== undefined && next !== props.selected) cx.emit({ type: "select", key: cx.keypath, item: next });
			return true;
		}
		if (mouse.button === "left" && hit.item !== undefined) {
			if (hit.item === props.selected) {
				if (!isDisabled(node, hit.item)) {
					const type = cx.handles?.("activate") === false ? "select" : "activate";
					cx.emit({ type, key: cx.keypath, item: hit.item });
				}
				return true;
			}
			cx.emit({ type: "select", key: cx.keypath, item: hit.item });
			return true;
		}
		return false;
	},
});

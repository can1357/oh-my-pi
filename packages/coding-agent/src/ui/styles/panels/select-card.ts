/** `card` `omp.overlay`: the inline selector panel in a rounded frame; a press on an option row picks it. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type Hit, type PaintContext, roleOf } from "@oh-my-pi/pi-tui/term/paint";
import { boxBottom, boxRow, boxTop } from "@oh-my-pi/pi-tui/term/painters/picker";
import { windowStart } from "@oh-my-pi/pi-tui/term/painters/prefs";
import { defineRoleWidget, wheelStep } from "@oh-my-pi/pi-tui/term/widgets";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import type { TspCardProps, TspListProps } from "@oh-my-pi/pi-wire";
import { findNode } from "../../node-tree";
import { selectRows } from "../forms/field";
import { fillRow } from "../messages/fill";
import { termOf } from "./common";

interface SelectCardTerm {
	readonly onWheel?: (delta: number) => void;
}

/** Rows of an `omp.select` column at `width`, and the option each of its leading rows shows. */
function selectBlock(
	select: UiNode,
	cx: PaintContext,
	width: number,
): { rows: string[]; items: (string | undefined)[] } {
	const list = select.children().find(child => child.kind === "list");
	const rows = selectRows(cx.theme, select, width);
	if (!list) return { rows, items: [] };
	const props = list.props() as TspListProps;
	const options = list.children();
	if (options.length === 0) {
		// The status (the search being typed) stays on top of the reason nothing is listed.
		const status = rows.length > 1 ? [rows.at(-1)!] : [];
		const empty = typeof props.empty === "string" ? props.empty : (props.empty ?? []).map(span => span.t).join("");
		return { rows: [...status, cx.theme.fg("muted", `  ${empty}`)], items: [] };
	}
	const max = typeof props.max === "number" ? props.max : (props.max?.lines ?? 10);
	const budget = Math.max(1, Math.min(options.length, max));
	const selected = Math.max(
		0,
		options.findIndex(option => option.key() === props.selected),
	);
	const first = windowStart(options.length, selected, budget);
	return { rows, items: options.slice(first, first + budget).map(option => option.key()) };
}

function paintPanel(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const width = cx.width;
	const inner = Math.max(1, width - 4);
	const head = (node.props() as TspCardProps).head;
	const rows = [boxTop(theme, width, typeof head === "string" ? head : null)];
	const optionHits: Hit[] = [];
	for (const child of node.children()) {
		if (roleOf(child) !== "omp.select") {
			for (const row of cx.paint(child, inner).rows) rows.push(boxRow(theme, width, row));
			continue;
		}
		const list = child.children().find(candidate => candidate.kind === "list");
		const hoveredItem = list ? cx.hovered(list)?.item : undefined;
		const block = selectBlock(child, cx, inner);
		block.rows.forEach((row, index) => {
			const item = block.items[index];
			let rendered = row;
			if (list && item !== undefined) {
				if (hoveredItem !== undefined && item === hoveredItem) {
					rendered = fillRow(theme, "selectedBg", truncate(row, inner, ""), inner);
				}
				optionHits.push({ row: rows.length, col: 1, width: Math.max(1, width - 2), height: 1, node: list, item });
			}
			rows.push(boxRow(theme, width, rendered));
		});
	}
	rows.push(boxBottom(theme, width));
	const hits: Hit[] = [{ row: 0, col: 0, width, height: rows.length, node }, ...optionHits];
	return { rows, hits };
}

defineRolePainter("card", "omp.overlay", paintPanel);

defineRoleWidget("card", "omp.overlay", {
	mouse(node, mouse, _at, cx) {
		const wheel = wheelStep(mouse, 1);
		if (wheel !== 0) {
			termOf<SelectCardTerm>(node).onWheel?.(wheel);
			return true;
		}
		if (mouse.action === "press" && mouse.button === "left") {
			if (findNode(node, child => child.kind === "list") === undefined) {
				const input = findNode(node, child => child.kind === "input" || child.kind === "editor");
				if (input) cx.focus(input);
			}
			return true;
		}
		return true;
	},
});

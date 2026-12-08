/** Transcript containers: `omp.transcript` blocks set off by blank rows, `omp.activity` stacked, `omp.panel` sections. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { offsetBlock, stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs, wrap } from "@oh-my-pi/pi-tui/text/width";
import { propsOf, termOf } from "./fill";

/** A child block; bare `text` and `md` blocks one cell in from both edges. */
function paintBlockChild(cx: PaintContext, node: UiNode): Block {
	const bare = (node.kind === "text" || node.kind === "md") && propsOf<{ role: string }>(node).role === undefined;
	if (!bare) return cx.paint(node, cx.width);
	const block = cx.paint(node, Math.max(1, cx.width - 2));
	const shifted = offsetBlock(block, 0, 1);
	return {
		...block,
		rows: block.rows.map(row => ` ${row}`),
		...(shifted.cursor ? { cursor: shifted.cursor } : {}),
		...(shifted.hits ? { hits: shifted.hits } : {}),
		...(shifted.toggles !== undefined ? { toggles: shifted.toggles } : {}),
	};
}

/** A block's rows; bare `text` and `md` blocks one cell in from both edges. */
export function blockRows(cx: PaintContext, node: UiNode): readonly string[] {
	return paintBlockChild(cx, node).rows;
}

function blank(row: string): boolean {
	return stripEscapes(row).trim() === "";
}

/** `rows` without leading and trailing blank rows. */
function trimBlankEdges(rows: readonly string[]): readonly string[] {
	let start = 0;
	let end = rows.length;
	while (start < end && blank(rows[start]!)) start++;
	while (end > start && blank(rows[end - 1]!)) end--;
	return rows.slice(start, end);
}

function paintTranscript(node: UiNode, cx: PaintContext): Block {
	const rows: string[] = [];
	let previousCompact = false;
	for (const child of node.children()) {
		const block = trimBlankEdges(blockRows(cx, child));
		if (block.length === 0) continue;
		const compact = termOf<{ compact: boolean }>(child).compact === true;
		if (rows.length > 0 && !(compact && previousCompact)) rows.push("");
		rows.push(...block);
		previousCompact = compact;
	}
	return { rows };
}

function paintActivity(node: UiNode, cx: PaintContext): Block {
	return stack(
		node.children().map(child => paintBlockChild(cx, child)),
		0,
	);
}

function paintPanel(node: UiNode, cx: PaintContext): Block {
	const rows: string[] = [""];
	for (const child of node.children()) {
		if (propsOf<{ role: string }>(child).role === "omp.panel.footer") {
			const footer = termOf<{ footer: string }>(child).footer ?? "";
			rows.push(...wrap(replaceTabs(footer), cx.width));
			continue;
		}
		const section = stack(
			child.children().map(member => ({ rows: blockRows(cx, member) })),
			0,
		);
		if (section.rows.length === 0) continue;
		rows.push(...section.rows, "");
	}
	return { rows };
}

defineRolePainter("col", "omp.transcript", paintTranscript);
defineRolePainter("col", "omp.activity", paintActivity);
defineRolePainter("col", "omp.panel", paintPanel);

/** Transcript containers: `omp.transcript` blocks set off by blank rows, `omp.activity` stacked, `omp.panel` sections. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import {
	appendSelection,
	BLANK_LINE_ROW,
	offsetSelection,
	type SelectionRow,
	selectionRowsOf,
	sliceSelection,
	wrapWithSelection,
} from "@oh-my-pi/pi-tui/term/selection";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { propsOf, termOf } from "./fill";

/** A block painted with bare `text` and `md` blocks one cell in from both edges, preserving selection metadata. */
function paintedBlock(cx: PaintContext, node: UiNode): Block {
	const bare = (node.kind === "text" || node.kind === "md") && propsOf<{ role: string }>(node).role === undefined;
	if (!bare) return cx.paint(node, cx.width);
	const inner = cx.paint(node, Math.max(1, cx.width - 2));
	return {
		...inner,
		rows: inner.rows.map(row => ` ${row}`),
		selection: offsetSelection(selectionRowsOf(inner), 0, 1),
	};
}

/** A block's rows; bare `text` and `md` blocks one cell in from both edges. */
export function blockRows(cx: PaintContext, node: UiNode): readonly string[] {
	return paintedBlock(cx, node).rows;
}

function blank(row: string): boolean {
	return stripEscapes(row).trim() === "";
}

/** `block` without leading and trailing blank rows, shifting selection metadata to match. */
function trimBlankEdges(block: Block): Block {
	let start = 0;
	let end = block.rows.length;
	while (start < end && blank(block.rows[start]!)) start++;
	while (end > start && blank(block.rows[end - 1]!)) end--;
	if (start === 0 && end === block.rows.length) return block;
	const rows = block.rows.slice(start, end);
	const selection = block.selection ? sliceSelection(block.selection, start, end) : undefined;
	return { rows, ...(selection ? { selection } : {}) };
}

function paintTranscript(node: UiNode, cx: PaintContext): Block {
	const rows: string[] = [];
	const selection: SelectionRow[] = [];
	let nextTableId = 0;
	let previousCompact = false;
	for (const child of node.children()) {
		const block = trimBlankEdges(paintedBlock(cx, child));
		if (block.rows.length === 0) continue;
		const compact = termOf<{ compact: boolean }>(child).compact === true;
		if (rows.length > 0 && !(compact && previousCompact)) {
			rows.push("");
			selection.push(BLANK_LINE_ROW);
		}
		const rowOffset = rows.length;
		rows.push(...block.rows);
		nextTableId = appendSelection(selection, selectionRowsOf(block), rowOffset, 0, nextTableId);
		previousCompact = compact;
	}
	return { rows, ...(selection.length > 0 ? { selection } : {}) };
}

function paintActivity(node: UiNode, cx: PaintContext): Block {
	return stack(
		node.children().map(child => paintedBlock(cx, child)),
		0,
	);
}

function paintPanel(node: UiNode, cx: PaintContext): Block {
	const rows: string[] = [""];
	const selection: SelectionRow[] = [BLANK_LINE_ROW];
	let nextTableId = 0;
	for (const child of node.children()) {
		if (propsOf<{ role: string }>(child).role === "omp.panel.footer") {
			const footer = termOf<{ footer: string }>(child).footer ?? "";
			const wrapped = wrapWithSelection(replaceTabs(footer), cx.width);
			rows.push(...wrapped.rows);
			selection.push(...wrapped.selection);
			continue;
		}
		const section = stack(
			child.children().map(member => paintedBlock(cx, member)),
			0,
		);
		if (section.rows.length === 0) continue;
		const rowOffset = rows.length;
		rows.push(...section.rows, "");
		nextTableId = appendSelection(selection, selectionRowsOf(section), rowOffset, 0, nextTableId);
		selection.push(BLANK_LINE_ROW);
	}
	return { rows, selection };
}

defineRolePainter("col", "omp.transcript", paintTranscript);
defineRolePainter("col", "omp.activity", paintActivity);
defineRolePainter("col", "omp.panel", paintPanel);

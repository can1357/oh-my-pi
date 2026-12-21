/** Activity line (`row` `omp.hud.activity`): the status rows, the trailer docked right, the todo folded in on short terminals. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import {
	type Block,
	defineRolePainter,
	EMPTY_BLOCK,
	type Hit,
	type PaintContext,
	roleOf,
} from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { StatusHudModel } from "../../dock/status";
import { hoverHighlight } from "../hover";
import { termOf } from "../messages/fill";
import { todoCompactLine } from "./todo";

/** Cells kept between the status line and the folded todo. */
const MIN_GAP = 2;

/** `left` and `right` on one row of `width`, `right` docked one cell from the edge. */
function dockRight(
	left: string,
	right: string,
	width: number,
): { readonly row: string; readonly leftWidth: number; readonly rightCol: number; readonly rightWidth: number } {
	const rightWidth = visibleWidth(right) + 1;
	const leftWidth = visibleWidth(left);
	if (leftWidth === 0) {
		const shown = rightWidth <= width ? right : truncate(right, Math.max(4, width - 1));
		const shownWidth = visibleWidth(shown);
		const pad = Math.max(0, width - shownWidth - 1);
		return { row: `${" ".repeat(pad)}${shown} `, leftWidth: 0, rightCol: pad, rightWidth: shownWidth };
	}
	if (leftWidth + MIN_GAP + rightWidth <= width) {
		const gap = width - leftWidth - rightWidth;
		return {
			row: `${left}${" ".repeat(gap)}${right} `,
			leftWidth,
			rightCol: leftWidth + gap,
			rightWidth: rightWidth - 1,
		};
	}
	const shownRight = truncate(right, Math.min(rightWidth, Math.max(10, Math.floor(width * 0.45))));
	const shownRightWidth = visibleWidth(shownRight);
	const shownLeft = truncate(left, Math.max(4, width - (shownRightWidth + 1) - MIN_GAP));
	const shownLeftWidth = visibleWidth(shownLeft);
	const gap = Math.max(MIN_GAP, width - shownLeftWidth - (shownRightWidth + 1));
	return {
		row: `${shownLeft}${" ".repeat(gap)}${shownRight} `,
		leftWidth: shownLeftWidth,
		rightCol: shownLeftWidth + gap,
		rightWidth: shownRightWidth,
	};
}

function paintActivity(node: UiNode, cx: PaintContext): Block {
	const model = termOf<{ status: StatusHudModel }>(node).status;
	if (!model) return EMPTY_BLOCK;
	const status = node.children().find(child => roleOf(child) === "omp.hud.status");
	const todo = model.todo;
	const todoFolded = todo !== undefined && (todo.folded() || (!cx.pointer && todo.compact()));
	const view = todoFolded ? todo.window() : undefined;
	if (view) {
		const pointer = cx.pointer;
		const rawRight = todoCompactLine(cx.theme, view);
		const rawRightWidth = visibleWidth(rawRight);
		const maxRight = Math.min(rawRightWidth, Math.max(10, Math.floor(cx.width * 0.45)));
		const cappedRight = rawRightWidth <= maxRight ? rawRight : truncate(rawRight, maxRight);
		const cappedRightWidth = visibleWidth(cappedRight);
		const leftBudget = Math.max(4, cx.width - (cappedRightWidth + 1) - MIN_GAP);
		const block = status ? cx.paint(status, leftBudget) : EMPTY_BLOCK;
		const lines = block.rows;
		const lastLine = lines.at(-1) ?? "";
		const effectiveRawRight =
			lines.length === 0
				? rawRightWidth + 1 <= cx.width
					? rawRight
					: truncate(rawRight, Math.max(4, cx.width - 1))
				: visibleWidth(lastLine) + MIN_GAP + rawRightWidth + 1 <= cx.width
					? rawRight
					: cappedRight;
		const todoHovered = pointer && cx.hovered(node)?.item === "compact-todo";
		const right = todoHovered ? hoverHighlight(cx.theme, effectiveRawRight) : effectiveRawRight;
		const lead = lines.length > 1 ? lines.slice(0, -1) : [""];
		const lastRow = lead.length;
		const docked = dockRight(lastLine, right, cx.width);
		const hits: Hit[] = [];
		for (const hit of block.hits ?? []) {
			if (hit.row < lastRow) hits.push(hit);
			else if (hit.row === lastRow && hit.col < docked.leftWidth) {
				const clippedWidth = Math.min(hit.width, docked.leftWidth - hit.col);
				if (clippedWidth > 0) hits.push(clippedWidth === hit.width ? hit : { ...hit, width: clippedWidth });
			}
		}
		if (pointer && docked.rightWidth > 0 && docked.rightCol < cx.width) {
			hits.push({
				row: lastRow,
				col: docked.rightCol,
				width: Math.min(docked.rightWidth, cx.width - docked.rightCol),
				height: 1,
				node,
				act: "todo.toggle",
				item: "compact-todo",
			});
		}
		return hits.length > 0 ? { rows: [...lead, docked.row], hits } : { rows: [...lead, docked.row] };
	}
	const block = status ? cx.paint(status, cx.width) : EMPTY_BLOCK;
	if (block.rows.length > 0) return block;
	const trailer = model.idleTrailer();
	if (!trailer) return EMPTY_BLOCK;
	return {
		rows: ["", `${" ".repeat(Math.max(0, cx.width - visibleWidth(trailer)))}${truncate(trailer, cx.width)}`],
	};
}

defineRolePainter("row", "omp.hud.activity", paintActivity);

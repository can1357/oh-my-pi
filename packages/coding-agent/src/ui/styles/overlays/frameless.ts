/** Children layout the frameless overlays (`omp.app.screen`, `omp.sheet.bare`) share. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, Hit, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { padTo } from "@oh-my-pi/pi-tui/text/width";

/** Painted children stacked top to bottom, hits and cursor in the stack's coordinates. */
export interface StackedChildren {
	readonly rows: string[];
	readonly hits: Hit[];
	readonly cursor: Block["cursor"];
}

/**
 * Paint `node`'s children at the full width, top to bottom: a single child gets the whole height, several share
 * it at natural height. `padRows` pads each row to the width so cells a child leaves are blank.
 */
export function stackChildren(node: UiNode, cx: PaintContext, padRows: boolean): StackedChildren {
	const rows: string[] = [];
	const hits: Hit[] = [];
	let cursor: Block["cursor"];
	const children = node.children();
	for (const child of children) {
		const block = cx.paint(child, cx.width, children.length === 1 ? cx.height : undefined);
		const at = rows.length;
		if (block.cursor) cursor = { row: block.cursor.row + at, col: block.cursor.col };
		for (const hit of block.hits ?? []) hits.push({ ...hit, row: hit.row + at });
		if (padRows) for (const row of block.rows) rows.push(padTo(row, cx.width));
		else rows.push(...block.rows);
	}
	return { rows, hits, cursor };
}

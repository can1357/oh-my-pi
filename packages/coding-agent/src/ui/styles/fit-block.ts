import { anchoredRise } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { coveredCells, hasGraphics } from "@oh-my-pi/pi-tui/driver/output/ansi";
import type { Block, Hit } from "@oh-my-pi/pi-tui/term/paint";

/**
 * Keep a block's heading and newest rows within a row budget. An anchored image
 * is kept whole or dropped; hits and the cursor follow the rows that survive.
 * Returns undefined when no tail fits after the heading.
 */
export function headAndTail(block: Block, rows: number): Block | undefined {
	const total = block.rows.length;
	const head = block.heading ?? block.rows.findIndex(row => Bun.stripANSI(row).trim().length > 0) + 1;
	if (head <= 0 || head >= rows) return undefined;
	// Newest first, one row or one whole image at a time. Blanks spend no room unless they carry graphics.
	const tail: number[] = [];
	let room = rows - head;
	for (let end = total; end > head && room > 0;) {
		const row = block.rows[end - 1]!;
		const start = end - 1 - anchoredRise(row);
		const drawsNothing =
			!hasGraphics(row) && Bun.stripANSI(row).trim().length === 0 && coveredCells(block.rows, end - 1) === 0;
		if (!drawsNothing && start >= head && end - start <= room) {
			for (let source = end - 1; source >= start; source--) tail.push(source);
			room -= end - start;
		}
		end = start;
	}
	if (tail.length === 0) return undefined;
	tail.reverse();
	// Where each source row lands; -1 when dropped.
	const to = new Int32Array(total).fill(-1);
	for (let source = 0; source < head; source++) to[source] = source;
	tail.forEach((source, at) => {
		to[source] = head + at;
	});
	const hits = block.hits?.flatMap(hit => {
		const kept: Hit[] = [];
		for (let source = hit.row; source < hit.row + hit.height; source++) {
			const row = to[source] ?? -1;
			if (row < 0) continue;
			const last = kept.at(-1);
			if (last && last.row + last.height === row) kept[kept.length - 1] = { ...last, height: last.height + 1 };
			else kept.push({ ...hit, row, height: 1 });
		}
		return kept;
	});
	const cursorRow = block.cursor ? (to[block.cursor.row] ?? -1) : -1;
	return {
		rows: [...block.rows.slice(0, head), ...tail.map(source => block.rows[source]!)],
		...(hits && hits.length > 0 ? { hits } : {}),
		...(block.cursor && cursorRow >= 0 ? { cursor: { row: cursorRow, col: block.cursor.col } } : {}),
	};
}

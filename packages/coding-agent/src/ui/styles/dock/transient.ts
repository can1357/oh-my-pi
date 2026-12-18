import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { headAndTail } from "../fit-block";

/** Deferred shell runs and the held aside share one terminal preview budget. */
defineRolePainter("col", "omp.dock.transient", (node, cx): Block => {
	const height = cx.height;
	if (height === 0) return { rows: [], fittable: "preview" };
	const blocks = node.children().map(child => cx.paint(child, cx.width));
	const shell = blocks[0];
	if (height !== undefined && shell) {
		const aside = blocks[1] ?? EMPTY_BLOCK;
		// Split the room when both need it; let either use the other's spare rows.
		const shellRoom = height - Math.min(aside.rows.length, Math.ceil(height / 2));
		const asideRoom = height - Math.min(shell.rows.length, shellRoom);
		const fit = (block: Block, room: number): Block => {
			if (block.rows.length <= room) return block;
			if (room === 0) return EMPTY_BLOCK;
			return headAndTail(block, room) ?? { rows: [cx.theme.fg("dim", cx.theme.symbols.ellipsis)] };
		};
		blocks[0] = fit(shell, shellRoom);
		if (blocks.length > 1) blocks[1] = fit(aside, asideRoom);
	}
	const block = stack(blocks, 0);
	return { ...block, fittable: "preview" };
});

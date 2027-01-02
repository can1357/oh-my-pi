/**
 * Shared fitting of dock slot content: a slot that may give rows back when the
 * dock would outgrow the screen, so the live transcript keeps its own.
 */
import type { Block } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { headAndTail } from "../tools/block";

/** `block` cut to `height`, keeping its heading or, for an unheaded block, its first non-blank row. */
function fitBlock(block: Block, height: number): Block {
	if (height <= 0) return { rows: [] };
	if (block.rows.length <= height) return block;
	const cut = headAndTail(block, height);
	if (cut) return cut;
	// A block whose heading fills the height still shows it (a shell run's rule and `$ command`).
	if (block.heading !== undefined && block.heading >= height) return { ...block, rows: block.rows.slice(0, height) };
	return { rows: [] };
}

/** `block` as a fittable dock preview that yields rows to the live transcript. */
export function fitDockBlock(block: Block, height: number | undefined): Block {
	if (height === undefined) return { ...block, fittable: true, yieldsToMain: true };
	return { ...fitBlock(block, height), fittable: true, yieldsToMain: true };
}

/** A dock preview stack fitted to `height` from its newest block: only the newest is cut, older blocks stay whole. */
export function fitDockStack(blocks: readonly Block[], height: number | undefined): Block {
	if (height === undefined) return { ...stack(blocks, 0), fittable: true, yieldsToMain: true };
	const full = stack(blocks, 0);
	if (full.rows.length <= height) return { ...full, fittable: true, yieldsToMain: true };
	const kept: Block[] = [];
	let room = height;
	for (let i = blocks.length - 1; i >= 0 && room > 0; i--) {
		const block = blocks[i]!;
		if (block.rows.length === 0) continue;
		if (block.rows.length <= room) {
			kept.unshift(block);
			room -= block.rows.length;
			continue;
		}
		// Only the newest block is cut; older blocks stay whole or drop.
		if (kept.length === 0) {
			const fit = fitBlock(block, room);
			if (fit.rows.length > 0) kept.unshift(fit);
		}
		break;
	}
	return { ...stack(kept, 0), fittable: true, yieldsToMain: true };
}

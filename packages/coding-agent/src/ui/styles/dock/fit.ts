/**
 * Shared fitting of dock slot content: a slot that may give rows back when the
 * dock would outgrow the screen, so the live transcript keeps its own.
 */
import type { Block } from "@oh-my-pi/pi-tui/term/paint";
import { headAndTail } from "../tools/block";

/**
 * `block` as a fittable dock block: whole while it fits `height` (undefined: the
 * dock is not sizing it), else its heading over the newest rows that fit. A
 * block with no room left draws nothing.
 */
export function fitDockBlock(block: Block, height: number | undefined): Block {
	if (height === undefined || block.rows.length <= height) return { ...block, fittable: true };
	return { ...(headAndTail(block, height) ?? { rows: [] }), fittable: true };
}

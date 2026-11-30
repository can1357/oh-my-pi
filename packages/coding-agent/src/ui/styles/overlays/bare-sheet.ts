/** `omp.sheet.bare`: a frameless sheet whose children draw their own look, centered vertically on the whole screen. */
import { type Block, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { stackChildren } from "./frameless";

defineRolePainter("overlay", "omp.sheet.bare", (node, cx): Block => {
	// The sheet owns its whole width: cells a row leaves are blank, not what lies under it.
	const { rows, hits, cursor } = stackChildren(node, cx, true);
	if (cx.height === undefined) return cursor ? { rows, hits, cursor } : { rows, hits };
	rows.length = Math.min(rows.length, cx.height);
	const lead = Math.floor((cx.height - rows.length) / 2);
	rows.unshift(...Array.from({ length: lead }, () => ""));
	while (rows.length < cx.height) rows.push("");
	const placed = hits.map(hit => ({ ...hit, row: hit.row + lead }));
	return cursor ? { rows, hits: placed, cursor: { row: cursor.row + lead, col: cursor.col } } : { rows, hits: placed };
});

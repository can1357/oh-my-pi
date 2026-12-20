/**
 * `omp.btw.aside` (`col`): a mid-turn /btw answer as the agent's own output behind an accent rail: each part
 * (the head line with the message, the Markdown answer, what went to the agent, its note) painted one rail in.
 */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { fitDockBlock } from "../dock/fit";

defineRolePainter("col", "omp.btw.aside", (node, cx): Block => {
	const theme = cx.theme;
	// The theme's rail glyph (`btw.rail`: `▎`, `|` in ASCII) and the space after it.
	const glyph = `${theme.symbols.symbol("btw.rail")} `;
	// `success` once what it passed reached main (the node's tone), else the accent.
	const rail = theme.fg((node.props() as { tone?: string }).tone === "success" ? "success" : "accent", glyph);
	const inner = Math.max(1, cx.width - visibleWidth(glyph));
	const rows: string[] = [];
	for (const child of node.children()) {
		for (const row of cx.paint(child, inner).rows) rows.push(`${rail}${row}`);
	}
	return fitDockBlock(rows.length > 0 ? { rows } : EMPTY_BLOCK, cx.height);
});

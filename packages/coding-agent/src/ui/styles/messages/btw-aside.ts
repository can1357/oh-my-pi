/**
 * `omp.btw.aside` (`col`): a side answer (mid-turn `aside` or `/btw`) behind an accent/success rail: each part
 * (head line, Markdown answers, steer block, hints) painted one rail in, with attached images and the answers'
 * figures placed below on full rows so terminal image protocols keep their exact escape sequences.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { fitDockBlock } from "../dock/fit";
import { appendPictures } from "../panels/btw-pictures";
import { propsOf, roleOf } from "../panels/common";

function paintWithoutImages(child: UiNode, cx: PaintContext, width: number): readonly string[] {
	if (roleOf(child) === "omp.user.images") return [];
	if (roleOf(child) !== "omp.btw.aside.turn") return cx.paint(child, width).rows;
	const rows: string[] = [];
	let afterThinking = false;
	for (const part of child.children()) {
		if (roleOf(part) === "omp.user.images") continue;
		const painted = cx.paint(part, width).rows;
		if (painted.length === 0) continue;
		if (afterThinking) rows.push("");
		rows.push(...painted);
		afterThinking = roleOf(part)?.startsWith("omp.thinking") === true;
	}
	return rows;
}

defineRolePainter("col", "omp.btw.aside", (node, cx): Block => {
	const theme = cx.theme;
	// The theme's rail glyph (`btw.rail`: `▎`, `|` in ASCII) and the space after it.
	const glyph = `${theme.symbols.symbol("btw.rail")} `;
	// `success` once what it passed reached main (the node's tone), else the accent.
	const rail = theme.fg(propsOf<{ tone?: string }>(node).tone === "success" ? "success" : "accent", glyph);
	const inner = Math.max(1, cx.width - visibleWidth(glyph));
	const rows: string[] = [];
	for (const child of node.children()) {
		for (const row of paintWithoutImages(child, cx, inner)) rows.push(`${rail}${row}`);
	}
	if (rows.length === 0) return EMPTY_BLOCK;
	appendPictures(node, cx, rows);
	return fitDockBlock({ rows }, cx.height);
});

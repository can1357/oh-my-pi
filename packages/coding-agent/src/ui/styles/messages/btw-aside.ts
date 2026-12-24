/**
 * `omp.btw.aside` (`col`): a side answer (mid-turn `aside` or `/btw`) behind an accent/success rail: each part
 * (head line, Markdown answers, steer block, hints) painted one rail in, with any attached image previews placed
 * below on full rows so terminal image protocols keep their exact escape sequences.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { imageRows } from "@oh-my-pi/pi-tui/term/painters/image";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { propsOf, roleOf } from "../panels/common";

function collectImages(node: UiNode, out: UiNode[]): void {
	for (const child of node.children()) {
		if (roleOf(child) === "omp.user.images") {
			out.push(...child.children());
			continue;
		}
		if (roleOf(child) === "omp.btw.aside.turn") collectImages(child, out);
	}
}

function paintWithoutImages(child: UiNode, cx: PaintContext, width: number): readonly string[] {
	if (roleOf(child) === "omp.user.images") return [];
	if (roleOf(child) !== "omp.btw.aside.turn") return cx.paint(child, width).rows;
	const rows: string[] = [];
	for (const part of child.children()) {
		if (roleOf(part) === "omp.user.images") continue;
		rows.push(...cx.paint(part, width).rows);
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
	if (!cx.images) return { rows };
	const pictures: UiNode[] = [];
	collectImages(node, pictures);
	if (pictures.length === 0) return { rows };
	for (const [index, image] of pictures.entries()) {
		const room = cx.height === undefined ? undefined : cx.height - rows.length;
		if (room !== undefined && room < 2) break;
		const height = room === undefined ? undefined : Math.max(1, Math.floor(room / (pictures.length - index)) - 1);
		const area: PaintContext = height === undefined ? cx : Object.create(cx, { height: { value: height } });
		const preview = imageRows(image, area, "");
		if (preview && preview.state !== "fallback") rows.push("", ...preview.rows);
	}
	return { rows, fittable: true };
});

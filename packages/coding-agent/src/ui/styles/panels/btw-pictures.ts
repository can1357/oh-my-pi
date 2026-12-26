/**
 * Pictures of side answers in a terminal. Image protocols need whole rows, and a side answer sits behind a rail or
 * in a box: its text holds a ` ▣ <name>` note (`omp.btw.figure`), and the pictures follow below it on full rows.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { type Picture, pictureRows } from "@oh-my-pi/pi-tui/term/painters/image";
import type { EmbedTerm } from "../../transcript/figures/embed";
import { paintEmbed } from "../figures/figure";
import { propsOf, roleOf, termOf } from "./common";

/** The picture `node` holds once loaded: an image, or a page's captured still. */
function pictureOf(node: UiNode): Picture | undefined {
	const picture = termOf<EmbedTerm>(node).still ?? propsOf<Picture>(node);
	return picture.blob && picture.w && picture.h ? picture : undefined;
}

defineRolePainter("col", "omp.btw.figure", (node, cx) => {
	const [figure] = node.children();
	if (!figure) return EMPTY_BLOCK;
	if (!cx.images || !pictureOf(figure)) return cx.paint(figure, cx.width);
	if (roleOf(figure) !== "omp.embed") return { rows: [` ${cx.theme.fg("dim", "▣ SVG figure")}`] };
	return paintEmbed(figure, Object.create(cx, { images: { value: undefined } }) as PaintContext);
});

function collectPictures(node: UiNode, out: UiNode[]): void {
	for (const child of node.children()) {
		const role = roleOf(child);
		if (role === "omp.user.images" || role === "omp.btw.figure") out.push(...child.children());
		else if (child.kind === "col") collectPictures(child, out);
	}
}

/** Appends the pictures under `node` to its painted `rows`, sharing the height left; false when it has none. */
export function appendPictures(node: UiNode, cx: PaintContext, rows: string[]): boolean {
	if (!cx.images) return false;
	const nodes: UiNode[] = [];
	collectPictures(node, nodes);
	const pictures = nodes.filter(image => pictureOf(image) !== undefined);
	for (const [index, image] of pictures.entries()) {
		const room = cx.height === undefined ? undefined : cx.height - rows.length;
		if (room !== undefined && room < 2) break;
		const share = room === undefined ? undefined : Math.max(1, Math.floor(room / (pictures.length - index)) - 1);
		const cap = termOf<EmbedTerm>(image).maxRows;
		const height = share === undefined ? cap : Math.min(share, cap ?? share);
		const area: PaintContext = height === undefined ? cx : Object.create(cx, { height: { value: height } });
		const preview = pictureRows(pictureOf(image)!, area, { occurrence: image, label: "" });
		if (preview && preview.state !== "fallback") rows.push("", ...preview.rows);
	}
	return pictures.length > 0;
}

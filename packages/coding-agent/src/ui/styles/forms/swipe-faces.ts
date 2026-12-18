/**
 * What the swipe deck's terminal cards show ({@link Face}s for `./card-raster`): a card's pictures and diagrams
 * as coloured characters, then its question in bold over the rest of its text, centred on the face; the stamp
 * of the verdict a leaving card got; the tally once every card is decided.
 */
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { mermaidRows } from "@oh-my-pi/pi-tui/text/markdown/mermaid";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { BoxGlyphs, Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { hexToRgb, type RGB } from "@oh-my-pi/pi-utils/color";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import { cardTitle } from "../../../tools/html-form/data";
import { type FormBlock, spansText, type SwipeCard } from "../../../tools/html-form/parse";
import type { RgbaPixels } from "@oh-my-pi/pi-utils/image-pixels";
import type { MediaState } from "../../forms/html-form/media";
import type { SwipeDeckModel, Verdict } from "../../forms/html-form/swipe-model";
import { ASPECT, type Face, type FaceCell, inkChar } from "./card-raster";

/** Columns between a face's edge and its content: the rim and a cell of margin. */
const INSET_X = 2;
/** Rows between a face's edge and its content: the rim and a row of margin. */
const INSET_Y = 2;

/** Rows of a face its content can use. */
export function contentRows(height: number): number {
	return height - 2 * INSET_Y;
}

/** Rows of a face whose content takes `rows`. */
export function faceHeight(rows: number): number {
	return rows + 2 * INSET_Y;
}

/** Columns of a face its content can use. */
export function contentWidth(faceWidth: number): number {
	return faceWidth - 2 * INSET_X;
}

/** Theme colours the faces draw with. */
export interface FacePalette {
	readonly text: RGB;
	readonly muted: RGB;
	readonly code: RGB;
	readonly verdict: Readonly<Record<Verdict, RGB>>;
	readonly dark: boolean;
}

/** The colours of `theme` a face draws with. */
export function facePalette(theme: Theme): FacePalette {
	const rgb = (key: string) => hexToRgb(theme.hex(key));
	return {
		text: rgb("text"),
		muted: rgb("muted"),
		code: rgb("mdCodeBlock"),
		verdict: { yes: rgb("success"), no: rgb("error"), skip: rgb("muted") },
		dark: theme.dark,
	};
}

/** A line of a face: its cells, `undefined` where the surface shows. */
type FaceLine = readonly (FaceCell | undefined)[];

/** Lines a face lays out together, centred one by one (prose) or as a whole (lists, code, pictures). */
interface FaceBlock {
	readonly lines: readonly FaceLine[];
	readonly lineCentred: boolean;
}

/** `text` as cells of one style; a wide glyph takes two. */
function glyphs(text: string, style: { readonly rgb: RGB; readonly bold?: boolean }): FaceCell[] {
	const out: FaceCell[] = [];
	for (const { segment } of segmentGraphemes(text)) {
		const width = visibleWidth(segment);
		if (width === 0) continue;
		out.push({ ch: segment, rgb: style.rgb, bold: style.bold, letter: true });
		if (width === 2) out.push({ ch: "", rgb: style.rgb, letter: true, cont: true });
	}
	return out;
}

/** `text` as a line of {@link glyphs} with a cell of clearing on each side, so the surface keeps off it. */
function textCells(text: string, style: { readonly rgb: RGB; readonly bold?: boolean }): FaceCell[] {
	const pad: FaceCell = { ch: " ", rgb: style.rgb, letter: true };
	return [pad, ...glyphs(text, style), pad];
}

/** `text` wrapped to `width` (its clearing included), each line a {@link textCells}. */
function prose(text: string, width: number, style: { readonly rgb: RGB; readonly bold?: boolean }): FaceLine[] {
	return wrap(text.replace(/\s+/g, " ").trim(), Math.max(1, width - 2)).map(line => textCells(line, style));
}

/** Lines cut to `width` (their clearing included), each one {@link textCells}. */
function preformatted(lines: readonly string[], width: number, rgb: RGB): FaceLine[] {
	return lines.map(line => textCells(truncate(line.replaceAll("\t", "   "), Math.max(1, width - 2), "…"), { rgb }));
}

/**
 * A picture as `width` × at most `rows` cells, each the average of its patch (a cell is twice as tall as wide)
 * drawn as the ramp character its brightness inks in its colour; a mostly transparent patch shows the surface.
 */
function pictureLines(pixels: RgbaPixels, width: number, rows: number, dark: boolean): FaceLine[] {
	let cols = Math.min(width, pixels.width);
	let lines = Math.round((cols * pixels.height) / pixels.width / ASPECT);
	if (lines > rows) {
		lines = rows;
		cols = Math.min(width, Math.round((rows * ASPECT * pixels.width) / pixels.height));
	}
	cols = Math.max(1, cols);
	lines = Math.max(1, lines);
	const out: FaceLine[] = [];
	for (let row = 0; row < lines; row++) {
		const line: (FaceCell | undefined)[] = [];
		for (let col = 0; col < cols; col++) {
			let [r, g, b, a] = [0, 0, 0, 0];
			for (const fy of [0.25, 0.75]) {
				for (const fx of [0.25, 0.75]) {
					const x = Math.min(pixels.width - 1, Math.floor(((col + fx) * pixels.width) / cols));
					const y = Math.min(pixels.height - 1, Math.floor(((row + fy) * pixels.height) / lines));
					const at = (y * pixels.width + x) * 4;
					const alpha = pixels.pixels[at + 3]! / 255;
					r += pixels.pixels[at]! * alpha;
					g += pixels.pixels[at + 1]! * alpha;
					b += pixels.pixels[at + 2]! * alpha;
					a += alpha;
				}
			}
			if (a < 1.4) {
				line.push(undefined);
				continue;
			}
			const rgb = { r: r / a, g: g / a, b: b / a };
			const luma = (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b) / 255;
			line.push({ ch: inkChar((dark ? luma : 1 - luma) ** 0.8, col, row), rgb });
		}
		out.push(line);
	}
	return out;
}

/** The face block of one of a card's content blocks; undefined for one that shows nothing. */
function faceBlock(
	block: FormBlock,
	title: boolean,
	media: MediaState | undefined,
	width: number,
	pictureRows: number,
	theme: Theme,
	palette: FacePalette,
): FaceBlock | undefined {
	switch (block.kind) {
		case "text": {
			const style = title || block.heading ? { rgb: palette.text, bold: true } : { rgb: palette.muted };
			return { lines: prose(spansText(block.spans), width, style), lineCentred: true };
		}
		case "list":
			return {
				lines: block.items.flatMap((item, index) => {
					const bullet = block.ordered ? `${index + 1}. ` : "• ";
					return wrap(spansText(item).replace(/\s+/g, " ").trim(), Math.max(1, width - 2 - bullet.length)).map(
						(line, at) =>
							textCells(`${at === 0 ? bullet : " ".repeat(bullet.length)}${line}`, { rgb: palette.muted }),
					);
				}),
				lineCentred: false,
			};
		case "pre":
			return { lines: preformatted(block.text.split("\n"), width, palette.code), lineCentred: false };
		case "table":
			return {
				lines: preformatted(
					block.rows.map(row => row.map(cell => spansText(cell)).join("  ")),
					width,
					palette.muted,
				),
				lineCentred: false,
			};
		case "mermaid": {
			const art = mermaidRows(block.source, width - 2, theme)?.map(stripEscapes);
			return { lines: preformatted(art ?? block.source.split("\n"), width, palette.muted), lineCentred: false };
		}
		case "image":
		case "svg": {
			if (media?.kind === "ready" && media.pixels)
				return { lines: pictureLines(media.pixels, width, pictureRows, palette.dark), lineCentred: false };
			const status = media?.kind === "failed" ? "couldn't load" : media?.kind === "ready" ? "" : "loading…";
			const label = `▣ ${block.alt || "picture"}${status ? ` — ${status}` : ""}`;
			return { lines: prose(label, width, { rgb: palette.muted }), lineCentred: true };
		}
		default:
			return undefined;
	}
}

/** A card's face blocks and what they were built from: a paint rebuilds only what changed. */
const kBlocks = Symbol("swipe-faces.blocks");

interface BuiltCard extends SwipeCard {
	[kBlocks]?: { readonly key: string; readonly blocks: readonly FaceBlock[] };
}

/** Where a card's content is drawn: its content width, the rows a picture may take, the theme. */
export interface CardLayout {
	readonly media: ReadonlyMap<string, MediaState> | undefined;
	readonly width: number;
	readonly pictureRows: number;
	readonly theme: Theme;
	readonly palette: FacePalette;
}

/**
 * The face blocks of card `index` laid out as `layout` says: pictures and diagrams first, then its text in
 * order, its question bold.
 */
function cardBlocks(card: BuiltCard, index: number, layout: CardLayout): readonly FaceBlock[] {
	const { media, width, pictureRows, theme, palette } = layout;
	const states = card.blocks.map((_, at) => media?.get(`k${index}.${at}`));
	const key = [
		width,
		pictureRows,
		theme.name,
		theme.dark,
		...states.map(state => (state?.kind === "ready" ? (state.pixels ? "p" : "r") : (state?.kind ?? "-"))),
	].join("|");
	const cached = card[kBlocks];
	if (cached?.key === key) return cached.blocks;
	const title = cardTitle(card);
	const pictures: FaceBlock[] = [];
	const copy: FaceBlock[] = [];
	card.blocks.forEach((block, at) => {
		const face = faceBlock(block, at === title, states[at], width, pictureRows, theme, palette);
		if (!face) return;
		if (block.kind === "image" || block.kind === "svg" || block.kind === "mermaid") pictures.push(face);
		else copy.push(face);
	});
	const blocks = [...pictures, ...copy];
	card[kBlocks] = { key, blocks };
	return blocks;
}

/** Rows `blocks` take on a face: their lines and a blank row between each two. */
function blocksRows(blocks: readonly FaceBlock[]): number {
	return blocks.reduce((rows, block) => rows + block.lines.length, Math.max(0, blocks.length - 1));
}

/** Rows card `index`'s content takes laid out as `layout` says. */
export function cardRows(card: SwipeCard, index: number, layout: CardLayout): number {
	return blocksRows(cardBlocks(card, index, layout));
}

/** A face `width` × `height` showing `blocks` centred in its content area, cut with `…` when they overflow. */
function layFace(blocks: readonly FaceBlock[], width: number, height: number, palette: FacePalette): Face {
	const cells: (FaceCell | undefined)[] = Array.from<FaceCell | undefined>({ length: width * height });
	const cw = contentWidth(width);
	const room = contentRows(height);
	const placed: { line: FaceLine; x: number }[] = [];
	blocks.forEach((block, at) => {
		if (at > 0) placed.push({ line: [], x: 0 });
		const blockWidth = Math.max(0, ...block.lines.map(line => line.length));
		for (const line of block.lines) {
			const span = block.lineCentred ? line.length : blockWidth;
			placed.push({ line, x: Math.max(0, Math.floor((cw - span) / 2)) });
		}
	});
	if (placed.length > room) {
		placed.length = Math.max(0, room - 1);
		const more = textCells("…", { rgb: palette.muted });
		placed.push({ line: more, x: Math.floor((cw - more.length) / 2) });
	}
	const top = INSET_Y + Math.max(0, Math.floor((room - placed.length) / 2));
	placed.forEach(({ line, x }, row) => {
		const y = top + row;
		for (let col = 0; col < line.length && x + col < cw; col++) {
			const cell = line[col];
			// A wide glyph the content's edge cuts in two shows as neither half.
			if (cell && x + col === cw - 1 && line[col + 1]?.cont) break;
			cells[y * width + INSET_X + x + col] = cell;
		}
	});
	return { width, height, cells };
}

/** Card `index`'s face, `width` × `height` cells, its content laid out as `layout` says. */
export function cardFace(card: SwipeCard, index: number, width: number, height: number, layout: CardLayout): Face {
	return layFace(cardBlocks(card, index, layout), width, height, layout.palette);
}

/**
 * `face` stamped with a verdict: `label` boxed in `rgb` in its top left (yes), top right (no) or across its top
 * (skip), as a leaving card wears it.
 */
export function stampedFace(face: Face, verdict: Verdict, label: string, rgb: RGB, box: BoxGlyphs): Face {
	const room = contentWidth(face.width) - 2;
	const text = truncate(label.toUpperCase(), Math.max(1, room - 4), "…");
	const inner = visibleWidth(text) + 2;
	const rows = [
		`${box.topLeft}${box.horizontal.repeat(inner)}${box.topRight}`,
		`${box.vertical} ${text} ${box.vertical}`,
		`${box.bottomLeft}${box.horizontal.repeat(inner)}${box.bottomRight}`,
	];
	const span = inner + 2;
	const x =
		verdict === "yes"
			? INSET_X
			: verdict === "no"
				? face.width - INSET_X - span
				: Math.floor((face.width - span) / 2);
	const cells = [...face.cells];
	rows.forEach((row, dy) => {
		const y = INSET_Y - 1 + dy;
		if (y >= face.height - 1) return;
		glyphs(row, { rgb, bold: true }).forEach((cell, dx) => {
			if (x + dx > 0 && x + dx < face.width - 1) cells[y * face.width + x + dx] = cell;
		});
	});
	return { ...face, cells };
}

/** The face once every card is decided: the tally by verdict and the keys left, a line each. */
export function doneFace(
	model: SwipeDeckModel,
	size: { readonly width: number; readonly height: number },
	keys: readonly string[],
	palette: FacePalette,
): Face {
	const cw = contentWidth(size.width);
	const tally = model.tally();
	const counts: FaceCell[] = [];
	for (const verdict of ["yes", "no", "skip"] as const) {
		if (tally[verdict] === 0) continue;
		if (counts.length > 0) counts.push(...glyphs(" · ", { rgb: palette.muted }));
		const label = `${tally[verdict]} ${verdict === "skip" ? "skipped" : model.label(verdict)}`;
		counts.push(...glyphs(label, { rgb: palette.verdict[verdict], bold: true }));
	}
	const pad: FaceCell = { ch: " ", rgb: palette.muted, letter: true };
	const blocks: FaceBlock[] = [
		{ lines: prose("That's every card", cw, { rgb: palette.text, bold: true }), lineCentred: true },
		{ lines: [[pad, ...counts, pad]], lineCentred: true },
		{ lines: keys.flatMap(key => prose(key, cw, { rgb: palette.muted })), lineCentred: true },
	];
	return layFace(blocks, size.width, size.height, palette);
}

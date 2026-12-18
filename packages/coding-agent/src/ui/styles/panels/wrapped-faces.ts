/**
 * omp Wrapped's terminal card faces ({@link Face}s for `../forms/card-raster`): the kicker, a hero number in a
 * block font, the unit and copy, and the card's visual drawn in Unicode (bars, grids, timelines, a ring, a
 * receipt), all in the card category's gradient colours. The intro's starfield and scroller move with `frame`.
 */
import { stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { flattenLine } from "@oh-my-pi/pi-utils";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { hexToRgb, type RGB } from "@oh-my-pi/pi-utils/color";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import type {
	WrappedCard,
	WrappedCategory,
	WrappedMoment,
	WrappedVisual,
} from "../../../modes/view-model/overlays/wrapped";
import { type Face, type FaceCell, mixRgb } from "../forms/card-raster";

/** Each category's gradient, light to dark (the stylesheet's three stops). */
export const WRAPPED_STOPS: Readonly<Record<WrappedCategory, readonly [string, string, string]>> = {
	intro: ["#ff2bd6", "#6a2bff", "#0b0b1e"],
	time: ["#1ed760", "#0c8a52", "#062a1b"],
	voice: ["#ff5ca8", "#9b2bd6", "#2a0a45"],
	models: ["#5b95ff", "#3b2fd6", "#0d0b3d"],
	agent: ["#ffb347", "#ff5f2e", "#4a1206"],
	projects: ["#36e3e8", "#1689a3", "#062a33"],
	outro: ["#f9f871", "#ff8a3d", "#2b0b3d"],
};

/** The colours a card's face draws with. */
export interface WrappedPalette {
	/** The category's lead colour (kicker, accents). */
	readonly lead: RGB;
	/** The hero's gradient, left to right. */
	readonly heroFrom: RGB;
	readonly heroTo: RGB;
	readonly text: RGB;
	readonly muted: RGB;
	/** Unlit squares and empty tracks. */
	readonly faint: RGB;
	/** Highlights: the second series, coins. */
	readonly hot: RGB;
	/** A cycle for groups (eras, labs). */
	readonly groups: readonly RGB[];
	/** The card's surface: rim and fill. */
	readonly rim: RGB;
	readonly fill: RGB;
	readonly dark: boolean;
}

/** The face colours of a `category` card under `theme`. */
export function wrappedPalette(category: WrappedCategory, theme: Theme): WrappedPalette {
	const [a, b, c] = WRAPPED_STOPS[category].map(hexToRgb) as [RGB, RGB, RGB];
	const text = hexToRgb(theme.hex("text"));
	const muted = hexToRgb(theme.hex("muted"));
	const white = { r: 255, g: 255, b: 255 };
	const dark = theme.dark;
	const lead = dark ? a : b;
	return {
		lead,
		heroFrom: dark ? mixRgb(a, white, 0.25) : b,
		heroTo: dark ? a : c,
		text,
		muted,
		faint: mixRgb(muted, dark ? c : white, 0.45),
		hot: hexToRgb(dark ? "#ffd54a" : "#b8860b"),
		groups: [text, lead, hexToRgb("#ffd54a"), hexToRgb("#7ee0ff"), hexToRgb("#ff8fc8"), muted],
		rim: lead,
		fill: dark ? mixRgb(c, b, 0.35) : mixRgb(b, white, 0.6),
		dark,
	};
}

/** Text safe for one terminal row: controls stripped, whitespace collapsed. */
export function cleanText(text: string): string {
	return flattenLine(stripControl(text));
}

// ─── Block font ─────────────────────────────────────────────────────────────

/** A 5-pixel-tall block font: `#` is ink. Letters are upper case; missing glyphs make the hero plain text. */
const FONT: Readonly<Record<string, readonly string[]>> = {
	"0": ["###", "# #", "# #", "# #", "###"],
	"1": [" # ", "## ", " # ", " # ", "###"],
	"2": ["###", "  #", "###", "#  ", "###"],
	"3": ["###", "  #", " ##", "  #", "###"],
	"4": ["# #", "# #", "###", "  #", "  #"],
	"5": ["###", "#  ", "###", "  #", "###"],
	"6": ["###", "#  ", "###", "# #", "###"],
	"7": ["###", "  #", "  #", " # ", " # "],
	"8": ["###", "# #", "###", "# #", "###"],
	"9": ["###", "# #", "###", "  #", "###"],
	A: [" # ", "# #", "###", "# #", "# #"],
	B: ["## ", "# #", "## ", "# #", "## "],
	C: [" ##", "#  ", "#  ", "#  ", " ##"],
	D: ["## ", "# #", "# #", "# #", "## "],
	E: ["###", "#  ", "## ", "#  ", "###"],
	F: ["###", "#  ", "## ", "#  ", "#  "],
	G: [" ##", "#  ", "# #", "# #", " ##"],
	H: ["# #", "# #", "###", "# #", "# #"],
	I: ["###", " # ", " # ", " # ", "###"],
	J: ["  #", "  #", "  #", "# #", " # "],
	K: ["# #", "# #", "## ", "# #", "# #"],
	L: ["#  ", "#  ", "#  ", "#  ", "###"],
	M: ["#   #", "## ##", "# # #", "#   #", "#   #"],
	N: ["#  #", "## #", "# ##", "#  #", "#  #"],
	O: [" # ", "# #", "# #", "# #", " # "],
	P: ["## ", "# #", "## ", "#  ", "#  "],
	Q: [" # ", "# #", "# #", "## ", " ##"],
	R: ["## ", "# #", "## ", "# #", "# #"],
	S: [" ##", "#  ", " # ", "  #", "## "],
	T: ["###", " # ", " # ", " # ", " # "],
	U: ["# #", "# #", "# #", "# #", "###"],
	V: ["# #", "# #", "# #", "# #", " # "],
	W: ["#   #", "#   #", "# # #", "## ##", "#   #"],
	X: ["# #", "# #", " # ", "# #", "# #"],
	Y: ["# #", "# #", " # ", " # ", " # "],
	Z: ["###", "  #", " # ", "#  ", "###"],
	",": [" ", " ", " ", "#", "#"],
	".": [" ", " ", " ", " ", "#"],
	":": [" ", "#", " ", "#", " "],
	"'": ["#", "#", " ", " ", " "],
	"!": ["#", "#", "#", " ", "#"],
	$: [" ##", "## ", " # ", " ##", "## "],
	"%": ["# #", "  #", " # ", "#  ", "# #"],
	"×": ["   ", "# #", " # ", "# #", "   "],
	"→": ["    ", "  # ", "####", "  # ", "    "],
	"-": ["   ", "   ", "###", "   ", "   "],
	"−": ["   ", "   ", "###", "   ", "   "],
	"+": ["   ", " # ", "###", " # ", "   "],
	"#": ["# #", "###", "# #", "###", "# #"],
	"&": [" # ", "# #", " # ", "# #", " ##"],
	"/": ["  #", "  #", " # ", "#  ", "#  "],
	" ": ["  ", "  ", "  ", "  ", "  "],
};

/** `text` in the block font as 5 pixel rows (glyphs a column apart), or undefined when a glyph is missing. */
export function blockText(text: string): string[] | undefined {
	const rows = ["", "", "", "", ""];
	let first = true;
	for (const { segment } of segmentGraphemes(text.toUpperCase())) {
		const glyph = FONT[segment];
		if (!glyph) return undefined;
		for (let r = 0; r < 5; r++) rows[r] += `${first ? "" : " "}${glyph[r]}`;
		first = false;
	}
	return rows;
}

/** How the hero is set: block font with pixels two cells wide, one cell, half a row tall, or plain text. */
type HeroScale = "wide" | "tall" | "half" | "plain";

/** Rows a hero takes at `scale`. */
const HERO_ROWS: Readonly<Record<HeroScale, number>> = { wide: 5, tall: 5, half: 3, plain: 1 };

/** The largest scale the hero fits in `width` cells and `rows` rows. */
function heroScale(pixels: readonly string[] | undefined, width: number, rows: number): HeroScale {
	const cols = pixels?.[0]?.length ?? Infinity;
	if (rows >= 5 && cols * 2 <= width) return "wide";
	if (rows >= 5 && cols <= width) return "tall";
	if (rows >= 3 && cols <= width) return "half";
	return "plain";
}

// ─── Face grid ──────────────────────────────────────────────────────────────

/** A face under construction: picture cells and letters placed by column and row. */
class FaceGrid implements Face {
	readonly width: number;
	readonly height: number;
	readonly cells: (FaceCell | undefined)[];

	constructor(width: number, height: number) {
		this.width = width;
		this.height = height;
		this.cells = Array.from({ length: width * height }, () => undefined);
	}

	/** A picture cell. */
	pic(x: number, y: number, ch: string, rgb: RGB): void {
		if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
		this.cells[y * this.width + x] = { ch, rgb };
	}

	/** `text` as letters from column `x`, cut at `limit` cells (default: the face's edge); the cells it took. */
	text(x: number, y: number, text: string, rgb: RGB, bold = false, limit = this.width - x): number {
		if (y < 0 || y >= this.height || limit <= 0) return 0;
		const shown = truncate(cleanText(text), limit);
		let at = x;
		for (const { segment } of segmentGraphemes(shown)) {
			const w = visibleWidth(segment);
			if (w === 0) continue;
			if (at + w > this.width) break;
			if (at >= 0) this.cells[y * this.width + at] = { ch: segment, rgb, bold, letter: true };
			if (w === 2) this.cells[y * this.width + at + 1] = { ch: "", rgb, letter: true, cont: true };
			at += w;
		}
		return at - x;
	}

	/** `text` centred in columns `x`..`x + width`. */
	centred(x: number, width: number, y: number, text: string, rgb: RGB, bold = false): void {
		const shown = truncate(cleanText(text), width);
		this.text(x + Math.max(0, Math.floor((width - visibleWidth(shown)) / 2)), y, shown, rgb, bold, width);
	}
}

/** Where a visual draws: a box of the face. */
interface Box {
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}

/** A small deterministic hash: the same inputs always draw the same. */
function hash(a: number, b: number, c = 0): number {
	let h = (a * 374761393 + b * 668265263 + c * 2147483647) | 0;
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const EIGHTHS = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

/** A column `eighths` eighths tall standing on row `base`, `x` wide. */
function column(grid: FaceGrid, x: number, base: number, eighths: number, rgb: RGB, w = 1): void {
	let left = Math.max(0, Math.round(eighths));
	for (let y = base; left > 0 && y >= 0; y--) {
		const ch = EIGHTHS[Math.min(8, left)]!;
		for (let i = 0; i < w; i++) grid.pic(x + i, y, ch, rgb);
		left -= 8;
	}
}

/** Labels placed at columns (`at` the label's centre), skipping any that would touch the one before. */
function labelsAt(grid: FaceGrid, y: number, box: Box, labels: readonly { at: number; text: string }[], rgb: RGB) {
	let free = box.x;
	for (const { at, text } of labels) {
		const shown = cleanText(text);
		if (!shown) continue;
		const w = visibleWidth(shown);
		const x = Math.max(free, Math.min(box.x + box.w - w, Math.round(at - w / 2)));
		if (x + w > box.x + box.w) continue;
		grid.text(x, y, shown, rgb);
		free = x + w + 1;
	}
}

// ─── Visuals ────────────────────────────────────────────────────────────────

/** Rows a visual would like (it gets fewer on a short card). */
function visualRows(visual: WrappedVisual): number {
	switch (visual.kind) {
		case "none":
			return 0;
		case "stars":
			return 3;
		case "ring":
			return 9;
		case "bars":
		case "books":
		case "line":
			return 7;
		case "grid":
			return visual.rows + (visual.legend.length > 0 ? 1 : 0);
		case "meters":
			return visual.rows.length;
		case "timeline":
			return visual.caption ? 4 : 3;
		case "list":
			return visual.rows.length;
		case "receipt":
			return visual.lines.length + 5;
		case "token":
			return 5;
		case "tree":
			return 1 + visual.levels.length * 2 + (visual.caption ? 1 : 0);
		case "eras":
			return 2 + visual.eras.length;
		case "dots":
			return 6;
		case "summary":
			return visual.rows.length + 2;
	}
}

function ring(grid: FaceGrid, box: Box, value: number, label: string, caption: string, p: WrappedPalette): void {
	if (box.h < 5) {
		const track = Math.min(box.w - visibleWidth(label) - 1, 40);
		const filled = Math.round(track * value);
		for (let i = 0; i < track; i++) grid.pic(box.x + i, box.y, i < filled ? "█" : "░", i < filled ? p.text : p.faint);
		grid.text(box.x + track + 1, box.y, label, p.text, true);
		grid.text(box.x, box.y + 1, caption, p.muted);
		return;
	}
	const ry = Math.floor((Math.min(box.h, 9) - 1) / 2);
	const rx = ry * 2 + 1;
	const cx = box.x + Math.floor(box.w / 2);
	const cy = box.y + ry;
	const steps = Math.max(24, Math.round(Math.PI * 2 * rx));
	for (let i = 0; i < steps; i++) {
		const t = i / steps;
		const angle = t * Math.PI * 2 - Math.PI / 2;
		const on = t < value;
		grid.pic(
			cx + Math.round(Math.cos(angle) * rx),
			cy + Math.round(Math.sin(angle) * ry),
			on ? "●" : "•",
			on ? mixRgb(p.heroFrom, p.heroTo, t) : p.muted,
		);
	}
	grid.centred(cx - rx + 2, rx * 2 - 3, cy, label, p.text, true);
	if (ry >= 3) grid.centred(cx - rx + 2, rx * 2 - 3, cy + 1, caption.replace(/^of every hour of /, "of "), p.muted);
	else grid.centred(box.x, box.w, cy + ry + 1, caption, p.muted);
}

function bars(grid: FaceGrid, box: Box, visual: Extract<WrappedVisual, { kind: "bars" }>, p: WrappedPalette): void {
	const n = visual.values.length;
	if (n === 0) return;
	const pair = visual.second !== undefined;
	const legendRows = visual.legend && box.h >= 5 ? 1 : 0;
	const plot = Math.max(1, box.h - 1 - legendRows);
	const slot = Math.max(1, Math.min(pair ? 5 : 4, Math.floor(box.w / n)));
	const width = pair ? Math.max(1, Math.floor((slot - 1) / 2)) : Math.max(1, slot - 1);
	const left = box.x + Math.floor((box.w - slot * n) / 2);
	const max = Math.max(1, ...visual.values);
	const max2 = Math.max(1, ...(visual.second ?? [1]));
	const base = box.y + plot - 1;
	const hot = new Set(visual.hot);
	visual.values.forEach((value, i) => {
		const x = left + i * slot;
		const reach = plot * 8 - (visual.peak && hot.has(i) ? 8 : 0);
		column(grid, x, base, (value / max) * reach, hot.has(i) || pair ? p.text : p.lead, width);
		if (pair) column(grid, x + width, base, ((visual.second![i] ?? 0) / max2) * reach, p.hot, width);
		if (visual.peak && hot.has(i)) {
			const top = base - Math.ceil(((value / max) * reach) / 8);
			grid.text(
				Math.min(x, box.x + box.w - visibleWidth(visual.peak)),
				Math.max(box.y, top),
				visual.peak,
				p.text,
				true,
			);
		}
	});
	labelsAt(
		grid,
		base + 1,
		box,
		visual.labels.map((text, i) => ({ at: left + i * slot + (pair ? width : width / 2), text })),
		p.muted,
	);
	if (legendRows && visual.legend) {
		const [a, b] = visual.legend;
		let x = box.x;
		grid.pic(x, base + 2, "■", p.text);
		x += 2 + grid.text(x + 2, base + 2, a, p.muted) + 2;
		grid.pic(x, base + 2, "■", p.hot);
		grid.text(x + 2, base + 2, b, p.muted);
	}
}

function books(grid: FaceGrid, box: Box, count: number, p: WrappedPalette): void {
	const shelf = box.y + box.h - 1;
	const fit = Math.min(count, Math.floor(box.w / 2));
	const left = box.x + Math.floor((box.w - fit * 2) / 2);
	const colors = [p.text, p.lead, p.hot, p.heroFrom];
	for (let i = 0; i < fit; i++) {
		const tall = Math.round((box.h - 1) * 8 * (0.6 + 0.4 * hash(i, 3)));
		column(grid, left + i * 2, shelf - 1, tall, colors[i % colors.length]!);
	}
	for (let x = box.x; x < box.x + box.w; x++) grid.pic(x, shelf, "▔", p.muted);
}

function squares(grid: FaceGrid, box: Box, visual: Extract<WrappedVisual, { kind: "grid" }>, p: WrappedPalette): void {
	const legend = visual.legend.length > 0 && box.h > visual.rows ? 1 : 0;
	const rows = Math.max(1, Math.min(visual.rows, box.h - legend));
	const cells = rows === visual.rows ? visual.cells : visual.cells.filter(c => c !== null);
	const cols = Math.ceil(cells.length / rows);
	const step = cols * 2 - 1 <= box.w ? 2 : 1;
	const shown = Math.min(cols, Math.floor(box.w / step));
	const left = box.x + Math.floor((box.w - (shown * step - (step - 1))) / 2);
	const skip = cols - shown;
	const glyph = ["·", "■", "■"];
	const color = [p.faint, p.lead, p.text];
	for (let c = 0; c < shown; c++) {
		for (let r = 0; r < rows; r++) {
			const level = cells[(c + skip) * rows + r];
			if (level === null || level === undefined) continue;
			grid.pic(left + c * step, box.y + r, glyph[level]!, color[level]!);
		}
	}
	if (!legend) return;
	let x = box.x;
	const y = box.y + rows;
	visual.legend.forEach((label, i) => {
		const level = 2 - i;
		grid.pic(x, y, glyph[level]!, color[level]!);
		x += 2 + grid.text(x + 2, y, label, p.muted) + 2;
	});
}

function line(
	grid: FaceGrid,
	box: Box,
	values: readonly (number | null)[],
	labels: readonly string[],
	p: WrappedPalette,
) {
	const known = values.filter((v): v is number => v !== null);
	if (known.length === 0) return;
	const plot = Math.max(2, box.h - 1);
	const max = Math.max(...known);
	const min = Math.min(...known);
	const n = values.length;
	const xs = values.map((_, i) => box.x + 2 + Math.round((i * (box.w - 5)) / Math.max(1, n - 1)));
	const ys = values.map(v =>
		v === null ? null : box.y + Math.round((1 - (v - min) / Math.max(1, max - min)) * (plot - 1)),
	);
	let previous: number | undefined;
	for (let i = 0; i < n; i++) {
		const y = ys[i];
		if (y === null || y === undefined) continue;
		if (previous !== undefined) {
			const [x0, y0, x1] = [xs[previous]!, ys[previous]!, xs[i]!];
			for (let x = x0 + 1; x < x1; x++) {
				const t = (x - x0) / (x1 - x0);
				grid.pic(x, Math.round(y0 + (y - y0) * t), "·", p.lead);
			}
		}
		grid.pic(xs[i]!, y, "●", p.text);
		previous = i;
	}
	const first = values.findIndex(v => v !== null);
	const last = values.length - 1 - [...values].reverse().findIndex(v => v !== null);
	grid.text(Math.max(box.x, xs[first]! - 1), Math.max(box.y, ys[first]! - 1), `${values[first]}`, p.text, true);
	grid.text(
		Math.min(xs[last]!, box.x + box.w - 3),
		Math.min(box.y + plot - 1, ys[last]! + 1),
		`${values[last]}`,
		p.text,
		true,
	);
	labelsAt(
		grid,
		box.y + plot,
		box,
		labels.map((text, i) => ({ at: xs[i]!, text })),
		p.muted,
	);
}

function meters(grid: FaceGrid, box: Box, rows: Extract<WrappedVisual, { kind: "meters" }>["rows"], p: WrappedPalette) {
	const shown = rows.slice(0, box.h);
	const labelW = Math.min(16, Math.max(...shown.map(r => visibleWidth(cleanText(r.label)))));
	const textW = Math.max(...shown.map(r => visibleWidth(r.text)));
	const track = Math.max(4, box.w - labelW - textW - 2);
	const top = box.y + box.h - shown.length;
	shown.forEach((row, i) => {
		const y = top + i;
		grid.text(box.x, y, row.label, p.text, i === 0, labelW);
		const filled = Math.max(row.value > 0 ? 1 : 0, Math.round(track * row.value));
		for (let k = 0; k < track; k++) {
			const on = k < filled;
			grid.pic(box.x + labelW + 1 + k, y, on ? "█" : "░", on ? mixRgb(p.heroFrom, p.heroTo, k / track) : p.faint);
		}
		grid.text(box.x + labelW + 2 + track, y, row.text, p.muted);
	});
}

function timeline(grid: FaceGrid, box: Box, visual: Extract<WrappedVisual, { kind: "timeline" }>, p: WrappedPalette) {
	const pad = 1;
	const left = box.x + pad;
	const width = Math.max(2, box.w - pad * 2);
	const xOf = (m: WrappedMoment | number) => left + Math.round((typeof m === "number" ? m : m.at) * (width - 1));
	const y = box.y + 1;
	const [from, to] = visual.span ?? [0, 0];
	for (let x = left; x < left + width; x++) {
		const inSpan = visual.span !== undefined && x >= xOf(from) && x <= xOf(to);
		const t = (x - left) / width;
		const color = inSpan
			? visual.night
				? mixRgb(hexToRgb("#3b2fd6"), hexToRgb("#ffd54a"), t)
				: mixRgb(p.heroFrom, p.text, t)
			: p.faint;
		grid.pic(x, y, inSpan ? "━" : "─", color);
	}
	for (const point of visual.points) grid.pic(xOf(point), y, "●", p.text);
	if (visual.night) grid.pic(Math.round((xOf(from) + xOf(to)) / 2), y, "☾", p.text);
	labelsAt(
		grid,
		box.y,
		box,
		visual.points.map(m => ({ at: xOf(m), text: m.label })),
		p.text,
	);
	labelsAt(
		grid,
		box.y + 2,
		box,
		visual.points.filter(m => m.sub).map(m => ({ at: xOf(m), text: m.sub! })),
		p.muted,
	);
	if (visual.caption && box.h >= 4) grid.centred(box.x, box.w, box.y + 3, visual.caption, p.muted);
}

function list(grid: FaceGrid, box: Box, visual: Extract<WrappedVisual, { kind: "list" }>, p: WrappedPalette): void {
	let rows = visual.rows;
	if (rows.length > box.h) rows = [...rows.slice(0, box.h - 2), ...rows.slice(-1)];
	const leadW = Math.max(...rows.map(r => visibleWidth(r.lead)));
	const markW = Math.max(0, ...rows.map(r => (r.mark ? visibleWidth(r.mark) : 0)));
	const top = box.y + box.h - rows.length;
	rows.forEach((row, i) => {
		const y = top + i;
		grid.text(box.x + leadW - visibleWidth(row.lead), y, row.lead, p.muted);
		let x = box.x + leadW + 1;
		if (markW > 0) {
			grid.pic(x, y, "◆", p.lead);
			grid.text(x + 2, y, row.mark ?? "", p.text, true);
			x += markW + 3;
		}
		if (row.text)
			grid.text(
				x,
				y,
				row.quote ? `“${row.text}”` : row.text,
				row.quote ? p.text : p.muted,
				false,
				box.x + box.w - x,
			);
	});
}

function receipt(grid: FaceGrid, box: Box, visual: Extract<WrappedVisual, { kind: "receipt" }>, p: WrappedPalette) {
	const w = Math.min(box.w, 40);
	const x = box.x + Math.floor((box.w - w) / 2);
	const paper = p.dark ? hexToRgb("#fbfaf6") : hexToRgb("#222222");
	const edge = mixRgb(paper, p.muted, 0.5);
	let y = box.y + Math.max(0, box.h - (visual.lines.length + 5));
	const rule = (left: string, fill: string, right: string) => {
		grid.pic(x, y, left, edge);
		for (let i = 1; i < w - 1; i++) grid.pic(x + i, y, fill, edge);
		grid.pic(x + w - 1, y, right, edge);
	};
	const row = (label: string, value: string, bold = false) => {
		grid.pic(x, y, "│", edge);
		grid.pic(x + w - 1, y, "│", edge);
		grid.text(x + 2, y, label, paper, bold, w - 4);
		grid.text(x + w - 2 - visibleWidth(value), y, value, paper, bold);
	};
	rule("╭", "─", "╮");
	grid.centred(x + 1, w - 2, y, ` ${visual.title} `, paper, true);
	y++;
	for (const l of visual.lines) {
		row(l.label, l.value);
		y++;
	}
	rule("├", "╌", "┤");
	y++;
	row(visual.total.label, visual.total.value, true);
	y++;
	rule("╰", "─", "╯");
	y++;
	grid.centred(x, w, y, visual.note, p.muted);
}

function token(grid: FaceGrid, box: Box, visual: Extract<WrappedVisual, { kind: "token" }>, p: WrappedPalette) {
	const label = cleanText(visual.label);
	const w = Math.min(box.w, Math.max(9, visibleWidth(label) + 6));
	const x = box.x + Math.floor((box.w - w) / 2);
	const h = Math.min(box.h, visual.style === "jar" ? 5 : 4);
	const y = box.y + box.h - h;
	const edge = visual.style === "key" ? p.text : p.muted;
	const [tl, tr, bl, br] = visual.style === "key" ? ["╭", "╮", "╰", "╯"] : ["╭", "╮", "╰", "╯"];
	for (let i = 1; i < w - 1; i++) {
		grid.pic(x + i, y, "─", edge);
		grid.pic(x + i, y + h - 1, "─", edge);
	}
	grid.pic(x, y, tl, edge);
	grid.pic(x + w - 1, y, tr, edge);
	grid.pic(x, y + h - 1, bl, edge);
	grid.pic(x + w - 1, y + h - 1, br, edge);
	for (let r = 1; r < h - 1; r++) {
		grid.pic(x, y + r, "│", edge);
		grid.pic(x + w - 1, y + r, "│", edge);
	}
	grid.centred(x + 1, w - 2, y + 1, label, p.text, true);
	if (visual.style === "jar" && h >= 4 && label !== "EMPTY")
		for (let i = 2; i < w - 2; i++) grid.pic(x + i, y + h - 2, i % 2 === 0 ? "◉" : "●", p.hot);
	if (visual.style === "key" && h >= 4) for (let i = 1; i < w - 1; i++) grid.pic(x + i, y + h - 1, "▀", p.muted);
}

function tree(grid: FaceGrid, box: Box, visual: Extract<WrappedVisual, { kind: "tree" }>, p: WrappedPalette): void {
	const cx = box.x + Math.floor(box.w / 2);
	let y = box.y;
	grid.pic(cx, y, "◉", p.text);
	let parents = [cx];
	for (const count of visual.levels) {
		if (y + 2 >= box.y + box.h) break;
		const kids = Math.max(1, Math.round(count / parents.length));
		const span = Math.min(box.w - 2, (parents.length * kids - 1) * (parents.length > 1 ? 2 : 4));
		const all: number[] = [];
		const total = parents.length * kids;
		for (let i = 0; i < total; i++)
			all.push(
				cx - Math.floor(span / 2) + (total === 1 ? Math.floor(span / 2) : Math.round((i * span) / (total - 1))),
			);
		y++;
		if (parents.length === 1) {
			const [lo, hi] = [all[0]!, all[all.length - 1]!];
			for (let x = lo; x <= hi; x++) grid.pic(x, y, "─", p.lead);
			for (const x of all) grid.pic(x, y, x === lo ? "╭" : x === hi ? "╮" : "┬", p.lead);
			grid.pic(parents[0]!, y, lo === hi ? "│" : "┴", p.lead);
		} else {
			for (const x of parents) grid.pic(x, y, "│", p.lead);
		}
		y++;
		for (const x of all) grid.pic(x, y, parents.length === 1 ? "●" : "•", parents.length === 1 ? p.text : p.lead);
		parents = all.length > 12 ? [] : all;
		if (parents.length === 0) break;
	}
	if (visual.caption && y + 1 < box.y + box.h) grid.centred(box.x, box.w, y + 1, visual.caption, p.muted);
}

function eras(grid: FaceGrid, box: Box, visual: Extract<WrappedVisual, { kind: "eras" }>, p: WrappedPalette): void {
	const cell = Math.max(2, Math.min(5, Math.floor(box.w / 12)));
	const left = box.x + Math.floor((box.w - cell * 12) / 2);
	const color = (era: number) => p.groups[era % (p.groups.length - 1)]!;
	const legendRows = Math.max(0, box.h - 2);
	const top = box.y + Math.max(0, box.h - 2 - Math.min(legendRows, visual.eras.length));
	visual.eras.slice(0, legendRows).forEach((era, i) => {
		const y = top + i;
		grid.pic(box.x, y, "■", color(i));
		const months =
			era.from === era.to ? MONTH_SHORT[era.from - 1]! : `${MONTH_SHORT[era.from - 1]}–${MONTH_SHORT[era.to - 1]}`;
		const used = grid.text(box.x + 2, y, era.label, p.text, false, box.w - 12);
		grid.text(box.x + 3 + used, y, months, p.muted);
	});
	const y = top + Math.min(legendRows, visual.eras.length);
	visual.months.forEach((era, m) => {
		for (let i = 0; i < cell - 1; i++)
			grid.pic(left + m * cell + i, y, era === null ? "░" : "█", era === null ? p.faint : color(era));
		grid.text(left + m * cell + Math.floor((cell - 1) / 2), y + 1, MONTH_SHORT[m]![0]!, p.muted);
	});
}

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dots(grid: FaceGrid, box: Box, groups: Extract<WrappedVisual, { kind: "dots" }>["groups"], p: WrappedPalette) {
	const legend: string[] = [];
	let lineW = 0;
	for (const g of groups) {
		const item = `■ ${cleanText(g.label)} ${g.count}`;
		const w = visibleWidth(item) + 2;
		if (legend.length === 0 || lineW + w > box.w) {
			legend.push("");
			lineW = 0;
		}
		lineW += w;
	}
	const legendRows = Math.min(legend.length, Math.max(0, box.h - 2));
	const rows = Math.max(1, box.h - legendRows);
	const total = groups.reduce((a, g) => a + g.count, 0);
	const capacity = rows * Math.floor(box.w / 2);
	const per = Math.max(1, Math.ceil(total / capacity));
	const perRow = Math.floor(box.w / 2);
	let i = 0;
	groups.forEach((g, gi) => {
		const n = Math.ceil(g.count / per);
		for (let k = 0; k < n; k++, i++)
			grid.pic(box.x + (i % perRow) * 2, box.y + Math.floor(i / perRow), "■", p.groups[gi % p.groups.length]!);
	});
	const used = Math.ceil(i / perRow);
	let x = box.x;
	let y = box.y + used;
	if (y >= box.y + box.h) return;
	groups.forEach((g, gi) => {
		const label = `${cleanText(g.label)} ${g.count}`;
		const w = visibleWidth(label) + 4;
		if (x > box.x && x + w > box.x + box.w) {
			x = box.x;
			y++;
		}
		if (y >= box.y + box.h) return;
		grid.pic(x, y, "■", p.groups[gi % p.groups.length]!);
		x += 2 + grid.text(x + 2, y, label, p.muted) + 2;
	});
}

function summary(
	grid: FaceGrid,
	box: Box,
	rows: Extract<WrappedVisual, { kind: "summary" }>["rows"],
	p: WrappedPalette,
) {
	const w = Math.min(box.w, 48);
	const x = box.x + Math.floor((box.w - w) / 2);
	const shown = rows.slice(0, Math.max(0, box.h - 2));
	let y = box.y + Math.max(0, box.h - shown.length - 2);
	for (let i = 0; i < w; i++) grid.pic(x + i, y, "━", mixRgb(p.heroFrom, p.heroTo, i / w));
	y++;
	for (const row of shown) {
		const value = cleanText(row.value);
		const vw = Math.min(visibleWidth(value), w - 16);
		grid.text(x, y, row.label, p.muted, false, w - vw - 2);
		grid.text(x + w - vw, y, value, p.text, true, vw);
		y++;
	}
	for (let i = 0; i < w; i++) grid.pic(x + i, y, "━", mixRgb(p.heroTo, p.heroFrom, i / w));
}

/** The intro's moving parts over the whole face: twinkling stars, copper bars and a rainbow scroller. */
function stars(grid: FaceGrid, scroller: string, frame: number, scrollerRow: number): void {
	for (let y = 1; y < grid.height - 1; y++) {
		if (y === scrollerRow) continue;
		let busy = false;
		for (let x = 0; x < grid.width && !busy; x++) busy = grid.cells[y * grid.width + x] !== undefined;
		if (busy) continue;
		for (let x = 2; x < grid.width - 2; x++) {
			const seed = hash(x, y);
			if (seed > 0.06) continue;
			const speed = 1 + (Math.floor(seed * 50) % 3);
			const sx =
				2 +
				((((x - 2 - Math.floor(frame * speed * 0.35)) % (grid.width - 4)) + (grid.width - 4)) % (grid.width - 4));
			const twinkle = hash(x, y, Math.floor(frame / 5)) < 0.2;
			const shade = 90 + speed * 50;
			grid.pic(sx, y, speed === 3 ? (twinkle ? "+" : "*") : "·", {
				r: shade,
				g: shade,
				b: Math.min(255, shade + 40),
			});
		}
	}
	const text = ` ${cleanText(scroller)}    `;
	const chars = [...text];
	const inner = grid.width - 6;
	for (let i = 0; i < inner; i++) {
		const ch = chars[(i + Math.floor(frame * 0.8)) % chars.length]!;
		const hue = ((i * 9 + frame * 6) % 360) / 360;
		grid.cells[scrollerRow * grid.width + 3 + i] = { ch, rgb: rainbow(hue), bold: true, letter: true };
	}
}

/** A saturated colour at `hue` (0–1). */
function rainbow(hue: number): RGB {
	const k = (n: number) => (n + hue * 6) % 6;
	const f = (n: number) => 255 * (1 - Math.max(0, Math.min(k(n), 4 - k(n), 1)) * 0.85);
	return { r: f(5), g: f(3), b: f(1) };
}

function drawVisual(grid: FaceGrid, box: Box, visual: WrappedVisual, p: WrappedPalette): void {
	if (box.h <= 0 || box.w <= 4) return;
	switch (visual.kind) {
		case "none":
		case "stars":
			return;
		case "ring":
			return ring(grid, box, visual.value, visual.label, visual.caption, p);
		case "bars":
			return bars(grid, box, visual, p);
		case "books":
			return books(grid, box, visual.count, p);
		case "grid":
			return squares(grid, box, visual, p);
		case "line":
			return line(grid, box, visual.values, visual.labels, p);
		case "meters":
			return meters(grid, box, visual.rows, p);
		case "timeline":
			return timeline(grid, box, visual, p);
		case "list":
			return list(grid, box, visual, p);
		case "receipt":
			return receipt(grid, box, visual, p);
		case "token":
			return token(grid, box, visual, p);
		case "tree":
			return tree(grid, box, visual, p);
		case "eras":
			return eras(grid, box, visual, p);
		case "dots":
			return dots(grid, box, visual.groups, p);
		case "summary":
			return summary(grid, box, visual.rows, p);
	}
}

// ─── Faces ──────────────────────────────────────────────────────────────────

/** Columns between the face's edge and its content. */
const INSET_X = 3;

/** The hero at `scale` from column `x`, row `y`, its columns shaded across the hero gradient. */
function drawHero(
	grid: FaceGrid,
	x: number,
	y: number,
	hero: string,
	pixels: readonly string[] | undefined,
	scale: HeroScale,
	p: WrappedPalette,
) {
	if (scale === "plain" || !pixels) {
		grid.text(x, y, hero, p.heroFrom, true, grid.width - x - INSET_X);
		return;
	}
	const cols = pixels[0]!.length;
	const sx = scale === "wide" ? 2 : 1;
	const color = (c: number) => mixRgb(p.heroFrom, p.heroTo, cols > 1 ? c / (cols - 1) : 0);
	for (let c = 0; c < cols; c++) {
		const rgb = color(c);
		if (scale === "half") {
			for (let r = 0; r < 3; r++) {
				const top = pixels[r * 2]![c] === "#";
				const bottom = pixels[r * 2 + 1]?.[c] === "#";
				const ch = top && bottom ? "█" : top ? "▀" : bottom ? "▄" : "";
				if (ch) grid.pic(x + c, y + r, ch, rgb);
			}
			continue;
		}
		for (let r = 0; r < 5; r++)
			if (pixels[r]![c] === "#") for (let i = 0; i < sx; i++) grid.pic(x + c * sx + i, y + r, "█", rgb);
	}
}

/**
 * `card`'s face, `width` × `height` cells: kicker and place, the hero as large as the rows allow, unit, copy
 * (cut to leave the visual room) and the visual at the bottom. `frame` moves the intro.
 */
export function wrappedFace(card: WrappedCard, width: number, height: number, p: WrappedPalette, frame: number): Face {
	const grid = new FaceGrid(width, height);
	const x = INSET_X;
	const inner = width - INSET_X * 2;
	const bottom = height - 2;
	grid.text(x, 1, card.kicker.toUpperCase(), p.lead, true, inner - visibleWidth(card.ord) - 2);
	if (card.ord) grid.text(width - INSET_X - visibleWidth(card.ord), 1, card.ord, p.muted);
	const copy = wrap(cleanText(card.copy), inner);
	const foot = card.foot ? 1 : 0;
	const unit = card.unit ? 1 : 0;
	const want = Math.min(visualRows(card.visual), Math.max(0, height - 12));
	const fixed = 3 + unit + 1 + foot + (want > 0 ? 1 : 0);
	const room = bottom - 1 - fixed;
	const pixels = blockText(card.hero);
	const heroRoom = room - Math.min(copy.length, 2) - Math.min(want, 4);
	const scale = heroScale(pixels, inner, heroRoom);
	const heroRows = HERO_ROWS[scale];
	let y = 3;
	drawHero(grid, x, y, card.hero, pixels, scale, p);
	y += heroRows;
	if (unit) grid.text(x, y++, card.unit, p.text, true, inner);
	y++;
	const visualBudget = Math.min(want, Math.max(0, bottom - foot - y - 1 - Math.min(copy.length, 2)));
	const copyRows = Math.max(
		0,
		Math.min(copy.length, bottom - foot - y - (visualBudget > 0 ? visualBudget + 1 : 0) + 1),
	);
	copy.slice(0, copyRows).forEach((text, i) => {
		const cut = i === copyRows - 1 && copyRows < copy.length;
		grid.text(x, y + i, cut ? truncate(`${text}…`, inner) : text, p.text, false, inner);
	});
	y += copyRows;
	if (card.visual.kind === "stars") {
		stars(grid, card.visual.scroller, frame, Math.min(bottom - 1, Math.max(y + 1, height - 4)));
	} else {
		const vh = Math.max(0, bottom - foot - y);
		const h = Math.min(vh, visualRows(card.visual));
		drawVisual(grid, { x, y: bottom - foot - h + 1 - (foot ? 0 : 0), w: inner, h }, card.visual, p);
	}
	if (card.foot) grid.text(x, bottom, card.foot, p.muted, false, inner);
	return grid;
}

/** `card` as styled plain lines `width` wide, for terminals too small for the card face. */
export function plainCardLines(card: WrappedCard, width: number, theme: Theme): string[] {
	const lines = [
		`${theme.style("accent strong", truncate(cleanText(card.kicker).toUpperCase(), width - visibleWidth(card.ord) - 1))} ${theme.fg("dim", card.ord)}`,
		theme.style("strong", truncate(cleanText(card.hero), width)),
	];
	if (card.unit) lines.push(theme.fg("text", truncate(cleanText(card.unit), width)));
	lines.push("");
	for (const row of wrap(cleanText(card.copy), width)) lines.push(row);
	return lines;
}

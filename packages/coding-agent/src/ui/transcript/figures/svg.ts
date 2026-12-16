/**
 * SVG figures: drawable prefixes of streaming sources, theme tokens, and
 * rasters for terminals.
 *
 * A figure is drawn in CSS px where a terminal row is {@link PX_PER_ROW} px
 * (`font-size="14"` text lands near the terminal's own glyphs), at the
 * terminal's device pixels per px, and padded with transparency to whole
 * cells so a terminal places it 1:1.
 */
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { oklabDistance, relativeLuminance } from "@oh-my-pi/pi-utils";
import { accentAtHue, DARK_MAX_LIGHTNESS } from "../../theme/accent-hue";

/** CSS px per terminal row. */
export const PX_PER_ROW = 16;
/** Longest raster edge in device pixels (the rasterizer's surface cap). */
const MAX_EDGE_PX = 4096;
/** Share of the transcript's rows one figure may fill, so it and the line after it fit on screen whole. */
const FIGURE_VIEWPORT_SHARE = 0.8;

/** Rows one figure may take in a transcript viewport `viewportRows` rows tall (the terminal less its dock). */
export function figureMaxRows(viewportRows: number): number {
	return Math.max(1, Math.floor(viewportRows * FIGURE_VIEWPORT_SHARE));
}

/** A terminal cell in device pixels (the image layout cell; its width may be fractional). */
export interface FigureCell {
	readonly w: number;
	readonly h: number;
}

/** The cell the figure captures and most terminals use. */
export const DEFAULT_FIGURE_CELL: FigureCell = { w: 8, h: 16 };

/** A raster registered as a blob. */
export interface FigureRaster {
	readonly blob: string;
	readonly w: number;
	readonly h: number;
}

/**
 * Where the markup construct opening at `lt` ends (just past its `>`), or -1
 * while it is incomplete. Quoted attribute values and a doctype's internal
 * subset may hold `>`.
 */
function constructEnd(source: string, lt: number): number {
	for (const [open, close] of [
		["<!--", "-->"],
		["<![CDATA[", "]]>"],
		["<?", "?>"],
	] as const) {
		if (!source.startsWith(open, lt)) continue;
		const at = source.indexOf(close, lt + open.length);
		return at < 0 ? -1 : at + close.length;
	}
	let quote: string | undefined;
	let subset = false;
	for (let at = lt + 1; at < source.length; at++) {
		const char = source[at]!;
		if (quote !== undefined) {
			if (char === quote) quote = undefined;
		} else if (char === '"' || char === "'") quote = char;
		else if (char === "[" && source[lt + 1] === "!") subset = true;
		else if (char === "]") subset = false;
		else if (char === ">" && !subset) return at + 1;
	}
	return -1;
}

/**
 * The drawable part of a (possibly partial) SVG source: everything through
 * its last complete markup construct, with the elements still open closed in
 * order. Null until the root `<svg …>` tag is complete.
 */
export function closePartialSvg(source: string): string | null {
	const start = source.search(/<svg[\s>/]/i);
	if (start < 0) return null;
	const open: string[] = [];
	let rooted = false;
	let end = start;
	while (end < source.length) {
		const lt = source.indexOf("<", end);
		if (lt < 0) {
			end = source.length;
			break;
		}
		const close = constructEnd(source, lt);
		if (close < 0) {
			end = lt;
			break;
		}
		const markup = source.slice(lt, close);
		const tag = /^<(\/)?([A-Za-z][\w:.-]*)/.exec(markup);
		if (tag) {
			if (tag[1]) {
				const index = open.lastIndexOf(tag[2]!);
				if (index >= 0) open.length = index;
			} else if (!/\/\s*>$/.test(markup)) open.push(tag[2]!);
			rooted = true;
		}
		end = close;
		// Whatever follows the closed root is not part of the drawing.
		if (rooted && open.length === 0) break;
	}
	if (!rooted) return null;
	let out = source.slice(start, end);
	for (let i = open.length - 1; i >= 0; i--) out += `</${open[i]}>`;
	return out;
}

const VAR_REFERENCE = /var\(\s*--([\w-]+)\s*(?:,\s*([^)]*))?\)/g;
const ROOT_TAG = /<svg\b[^>]*>/i;

/** Series colors (`c1`…`c6`) a figure may use. */
const SERIES_COUNT = 6;
/**
 * Theme keys series colors come from, in slot order. Themes often share one
 * value between several of these (`borderAccent` = `accent`), so a key whose
 * color repeats an earlier pick is skipped and later keys fill the slot.
 */
const SERIES_KEYS = [
	"accent",
	"borderAccent",
	"success",
	"warning",
	"error",
	"mdLink",
	"mdHeading",
	"mdCode",
	"mdListBullet",
	"syntaxKeyword",
	"syntaxFunction",
	"syntaxString",
	"syntaxNumber",
	"syntaxType",
	"customMessageLabel",
] as const;
/** OKLab distance under which two series colors read as one. */
const SERIES_MIN_DISTANCE = 0.1;
/** Hues, evenly spaced, that derived series colors are tried at when the theme's own colors run out. */
const DERIVED_HUES = 24;

const kPalette = Symbol("omp.figure-palette");

/** The theme colors figure tokens (`var(--name)`) stand for, resolved once per theme. */
export function figurePalette(theme: Theme): Readonly<Record<string, string>> {
	const tagged = theme as Theme & { [kPalette]?: Readonly<Record<string, string>> };
	tagged[kPalette] ??= resolvePalette(theme);
	return tagged[kPalette];
}

function resolvePalette(theme: Theme): Record<string, string> {
	const hex = (key: string): string | undefined => {
		try {
			return theme.has(key) ? theme.hex(key) : undefined;
		} catch {
			return undefined;
		}
	};
	const fg = hex("text") ?? (theme.dark ? "#e5e5e7" : "#1a1a1a");
	const accent = hex("accent") ?? fg;
	const surface = hex("selectedBg") ?? (theme.dark ? "#2a2a2e" : "#ececec");
	const palette: Record<string, string> = {
		fg,
		muted: hex("muted") ?? fg,
		border: hex("borderMuted") ?? fg,
		accent,
		success: hex("success") ?? fg,
		warning: hex("warning") ?? fg,
		error: hex("error") ?? fg,
		surface,
	};
	const surfaceLuminance = theme.dark ? undefined : (relativeLuminance(surface) ?? 1);
	seriesColors(SERIES_KEYS.map(hex), accent, surfaceLuminance).forEach((color, i) => {
		palette[`c${i + 1}`] = color;
	});
	return palette;
}

/**
 * {@link SERIES_COUNT} series colors that read apart: the theme's `declared`
 * colors in order, each kept only when clear of every color kept before it;
 * slots left over take the accent re-applied at other hues
 * ({@link accentAtHue}; `surfaceLuminance` set on light themes), farthest
 * from every pick first.
 */
function seriesColors(
	declared: readonly (string | undefined)[],
	accent: string,
	surfaceLuminance: number | undefined,
): string[] {
	const picked: string[] = [];
	const nearest = (color: string): number => Math.min(...picked.map(taken => oklabDistance(color, taken)));
	for (const color of declared) {
		if (color && nearest(color) >= SERIES_MIN_DISTANCE) picked.push(color);
		if (picked.length === SERIES_COUNT) return picked;
	}
	const derived = Array.from({ length: DERIVED_HUES }, (_, i) =>
		accentAtHue((i * 360) / DERIVED_HUES, accent, surfaceLuminance),
	);
	while (picked.length < SERIES_COUNT) {
		let best = derived[0]!;
		let bestDistance = -1;
		for (const color of derived) {
			const distance = nearest(color);
			if (distance > bestDistance) {
				best = color;
				bestDistance = distance;
			}
		}
		picked.push(best);
	}
	return picked;
}

/** Program stylesheet (TSP `s`) carrying the figure series colors to Tern. */
export const FIGURE_SERIES_SHEET = "omp-figure-series";

/** Hue turns (degrees) of series 2…6 from the accent: a triad first, then the hues between. */
const SERIES_TURNS = [120, 240, 60, 180, 300] as const;
/** Least OKLCH chroma of a turned series color, so a gray accent still yields hues. */
const SERIES_MIN_CHROMA = 0.12;
/**
 * Least OKLCH lightness of a turned series color. With {@link DARK_MAX_LIGHTNESS} it bounds the turned colors
 * where sRGB still has room for hue: a white or black accent (a Tern CSS theme may set one) would otherwise turn
 * into six whites or six blacks. Every built-in theme's accent lies between the two.
 */
const SERIES_MIN_LIGHTNESS = 0.4;

/**
 * The {@link FIGURE_SERIES_SHEET}. Tern draws a figure's `var(--c1)`…`var(--c6)` from its `--fig-c1`…`--fig-c6`,
 * the theme's six syntax colors, which repeat in many built-in themes (titanium's keyword and type colors are one
 * blue, dark-retro's are three ambers), so a reply's charts and ```svg figures drew several series in one color
 * there. The sheet keeps series 1 the accent Tern gives figures (`--fig-accent`, a figure's own `var(--accent)`)
 * and turns it around the hue wheel at the accent's lightness for the rest: apart in every theme, and following
 * Tern's theme and its switches without a resend. `--fig-*` are Tern's own variables on `.sf-md` and `.sf-image`,
 * not a documented styling hook.
 */
export const FIGURE_SERIES_CSS = `.sf-md,.sf-image{--fig-c1:var(--fig-accent);${SERIES_TURNS.map(
	(turn, at) =>
		`--fig-c${at + 2}:oklch(from var(--fig-c1) clamp(${SERIES_MIN_LIGHTNESS},l,${DARK_MAX_LIGHTNESS}) max(c,${SERIES_MIN_CHROMA}) calc(h + ${turn}))`,
).join(";")}}`;

/**
 * An SVG ready to draw in a theme: `var(--token)` colors resolved from the
 * palette, and the root given the text color (`currentColor`), a sans-serif
 * default font and the namespaces it needs.
 */
export function prepareSvg(svg: string, palette: Readonly<Record<string, string>>): string {
	const fg = palette.fg ?? "currentColor";
	const resolved = svg.replace(VAR_REFERENCE, (_match, name: string, fallback: string | undefined) => {
		return palette[name] ?? (fallback?.trim() || fg);
	});
	const xlink = resolved.includes("xlink:");
	return resolved.replace(ROOT_TAG, tag => {
		let added = "";
		if (!/\scolor\s*=/.test(tag)) added += ` color="${fg}"`;
		if (!/\sfont-family\s*=/.test(tag)) added += ` font-family="sans-serif"`;
		if (!/\sxmlns\s*=/.test(tag)) added += ` xmlns="http://www.w3.org/2000/svg"`;
		if (xlink && !/\sxmlns:xlink\s*=/.test(tag)) added += ` xmlns:xlink="http://www.w3.org/1999/xlink"`;
		return added ? tag.replace(/^<svg/i, `<svg${added}`) : tag;
	});
}

/** The pixel size a PNG's header states. */
function pngSize(png: Uint8Array): { w: number; h: number } {
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	return { w: view.getUint32(16), h: view.getUint32(20) };
}

/**
 * Rasterize `svg` (prepared) at its natural size for `cell`, at most
 * `maxRows` rows tall, padded to whole cells; registered as a blob.
 * Rejects when the SVG does not draw.
 */
export async function rasterizeFigure(svg: string, cell: FigureCell, maxRows?: number): Promise<FigureRaster> {
	const maxHeight = maxRows === undefined ? MAX_EDGE_PX : Math.min(MAX_EDGE_PX, maxRows * cell.h);
	const png = await rasterizeSvg(new TextEncoder().encode(svg), MAX_EDGE_PX, maxHeight, cell.h / PX_PER_ROW, {
		widthPx: Math.max(1, Math.round(cell.w)),
		heightPx: Math.max(1, Math.round(cell.h)),
	});
	const size = pngSize(png);
	return { blob: registerBlob(png, "image/png"), ...size };
}

const pending = new Set<Promise<unknown>>();

/** Count `work` (a raster, a load) as figure work in flight until it settles. */
export function trackFigureWork<T>(work: Promise<T>): Promise<T> {
	pending.add(work);
	const done = (): void => {
		pending.delete(work);
	};
	work.then(done, done);
	return work;
}

/** Resolves once no figure work is in flight (work started meanwhile included). */
export async function figureWorkSettled(): Promise<void> {
	while (pending.size > 0) await Promise.allSettled(pending);
}

/** The fallback label of a figure raster (what a terminal without images shows). */
export function rasterLabel(name: string, raster: FigureRaster): string {
	return `[Image: ${name} [image/png] ${raster.w}x${raster.h}]`;
}

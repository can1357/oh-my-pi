/**
 * The shared cell model of styled terminal text: width, slicing, truncation,
 * padding and wrapping.
 *
 * Widths follow UAX#11 with ambiguous-width characters narrow, plus the
 * corrections terminals need: escape sequences are zero-width (SGR, OSC 8,
 * APC and DCS graphics, tmux passthrough), a tab is `TAB_WIDTH` cells, an
 * OSC 66 text-sizing span is its declared width times its scale, and Hangul
 * Compatibility Jamo follow the runtime profile (`setJamoWidth`). Slicing,
 * truncation and wrapping run on the native width engine; `visibleWidth`
 * counts one-cell text (printable ASCII, Latin-1, Greek, punctuation, arrows,
 * math operators, box drawing) between escapes in JS and defers everything
 * else to the native engine, so the two always agree.
 */
import {
	Ellipsis,
	setHangulCompatJamoWidthOverride,
	sliceWithWidth,
	truncateToWidth,
	visibleWidth as nativeVisibleWidth,
	wrapTextWithAnsi,
} from "@oh-my-pi/pi-natives";
import { DEFAULT_TAB_WIDTH } from "@oh-my-pi/pi-utils";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import { escapeLength } from "@oh-my-pi/pi-utils/ansi-escape";
import { closeOpenHyperlink, HYPERLINK_CLOSE, hyperlinkOpen, SgrState, tokens } from "./ansi";

/** Cells one tab occupies. */
export const TAB_WIDTH = DEFAULT_TAB_WIDTH;

const TAB_SPACES = " ".repeat(TAB_WIDTH);
const RESET = "\x1b[0m";

// ─── Hangul Compatibility Jamo profile ──────────────────────────────────────

/**
 * How wide the terminal draws Hangul Compatibility Jamo (U+3131–U+318E):
 * the platform default, plain Unicode width, or a probed 1 or 2 cells.
 */
export type JamoWidth = "platform" | "unicode" | 1 | 2;

let jamoProfile: JamoWidth = "platform";
let widthConfig = 0;

function syncJamo(): void {
	// Wire encoding: 0 = platform default, 1 = narrow, 2 = wide, 3 = unicode.
	setHangulCompatJamoWidthOverride(jamoProfile === "unicode" ? 3 : jamoProfile === "platform" ? 0 : jamoProfile);
}
syncJamo();

/** The active jamo profile. */
export function jamoWidth(): JamoWidth {
	return jamoProfile;
}

/** Switch the jamo profile (for measuring and the native engine); true when it changed. */
export function setJamoWidth(width: JamoWidth): boolean {
	if (width === jamoProfile) return false;
	jamoProfile = width;
	widthConfig++;
	syncJamo();
	return true;
}

/**
 * Bumped whenever a width-affecting setting changes: caches of measured
 * widths stamp it and drop entries from an older configuration.
 */
export function widthEpoch(): number {
	return widthConfig;
}

// ─── Measuring ──────────────────────────────────────────────────────────────

/**
 * Text of single-unit characters the native engine draws one cell wide and never joins into a
 * larger grapheme: printable ASCII, Latin-1 (no soft hyphen), Greek capitals and small letters,
 * general punctuation, arrows, math operators, box drawing, block elements, geometric shapes
 * (the two wide squares excluded) and angle brackets. Framed rows are mostly these.
 */
const NARROW_TEXT =
	/^[\x20-\x7e\u00a0-\u00ac\u00ae-\u00ff\u0391-\u03c9\u2010-\u2027\u2030-\u205e\u2190-\u22ff\u2500-\u25fc\u25ff\u27e8-\u27eb]*$/;
const OSC66 = "\x1b]66;";
const OSC8 = "\x1b]8;";

/** Cells of an OSC 66 span: its `w=` (else its payload's width) times its `s=` scale. */
function sizedWidth(span: string): number {
	const body = span.slice(OSC66.length, span.endsWith("\x07") ? -1 : -2);
	const split = body.indexOf(";");
	if (split < 0) return 0;
	let scale = 1;
	let declared: number | undefined;
	for (const field of body.slice(0, split).split(":")) {
		if (field.startsWith("s=")) scale = Number(field.slice(2)) || 1;
		else if (field.startsWith("w=")) declared = Number(field.slice(2));
	}
	const payload = body.slice(split + 1);
	return scale * (declared !== undefined && Number.isFinite(declared) ? declared : visibleWidth(payload));
}

/** Cells `text` occupies on a terminal row. */
export function visibleWidth(text: string): number {
	return narrowWidth(text) ?? nativeVisibleWidth(text, TAB_WIDTH);
}

/**
 * Cells of `text` when it is narrow text between complete escape sequences, the common case
 * (prose, code, frames): one cell per character. Anything else (wide or combining text, tabs,
 * controls, OSC 66 spans, incomplete escapes) is undefined: the native engine measures it, so
 * measuring agrees with slicing and truncation (`Bun.stringWidth` sums the code points of Indic
 * conjuncts and other clusters the native engine draws narrower).
 */
function narrowWidth(text: string): number | undefined {
	if (NARROW_TEXT.test(text)) return text.length;
	let width = 0;
	let start = 0;
	for (let i = text.indexOf("\x1b"); i !== -1; i = text.indexOf("\x1b", i)) {
		const length = text.startsWith(OSC66, i) ? 0 : escapeLength(text, i);
		if (length === 0) return undefined;
		if (i > start) {
			const run = text.slice(start, i);
			if (!NARROW_TEXT.test(run)) return undefined;
			width += run.length;
		}
		i += length;
		start = i;
	}
	if (start === 0) return undefined;
	const run = text.slice(start);
	if (!NARROW_TEXT.test(run)) return undefined;
	return width + run.length;
}

/** One grapheme, or one escape sequence, of styled text. */
export interface Piece {
	readonly text: string;
	/** Cells; 0 for escape sequences, the declared width for an OSC 66 span. */
	readonly width: number;
	readonly escape: boolean;
}

/** Split styled text into escape sequences (OSC 66 spans whole, sized) and graphemes. */
export function pieces(text: string): Piece[] {
	const out: Piece[] = [];
	for (const token of tokens(text)) {
		if (token.escape) {
			const sized = token.text.startsWith(OSC66);
			out.push({ text: token.text, width: sized ? sizedWidth(token.text) : 0, escape: !sized });
			continue;
		}
		if (NARROW_TEXT.test(token.text)) {
			for (let i = 0; i < token.text.length; i++) out.push({ text: token.text[i]!, width: 1, escape: false });
			continue;
		}
		for (const { segment } of segmentGraphemes(token.text)) {
			out.push({ text: segment, width: visibleWidth(segment), escape: false });
		}
	}
	return out;
}

// ─── Slicing ────────────────────────────────────────────────────────────────

/** A column slice of styled text. */
export interface Slice {
	readonly text: string;
	/** Cells the slice occupies. */
	readonly width: number;
}

/**
 * `length` cells of `text` from column `start`, keeping the escape sequences
 * in effect there. `strict` drops a wide grapheme straddling either edge;
 * otherwise it is kept whole. OSC 66 spans are kept whole or cut to plain text.
 */
export function sliceCells(text: string, start: number, length: number, strict = true): Slice {
	if (length <= 0) return { text: "", width: 0 };
	return sliceWithWidth(text, Math.max(0, start), length, strict, TAB_WIDTH);
}

/** The columns `[start, end)` of styled text; styles left open are reset. */
export function sliceColumns(text: string, start: number, end: number): string {
	const slice = sliceCells(text, start, end - start).text;
	return slice.includes("\x1b[") && !new SgrState().feed(slice).plain ? `${slice}${RESET}` : slice;
}

// ─── Truncation ─────────────────────────────────────────────────────────────

function nativeEllipsis(ellipsis: string): Ellipsis | undefined {
	if (ellipsis === "…") return Ellipsis.Unicode;
	if (ellipsis === "...") return Ellipsis.Ascii;
	if (ellipsis === "") return Ellipsis.Omit;
	return undefined;
}

/**
 * The native engine resets every attribute before its ellipsis, which on a
 * tinted row also drops the background under the ellipsis and the padding:
 * re-open the background there.
 */
function keepBackground(text: string, cut: string, ellipsis: string): string {
	if (cut.startsWith(text) || !text.includes("\x1b[")) return cut;
	const marker = `${RESET}${ellipsis}`;
	const at = cut.lastIndexOf(marker);
	if (at < 0) return cut;
	const tail = cut.slice(at + marker.length);
	if ((ellipsis === "" && tail === "") || !/^ *$/.test(tail)) return cut;
	const head = cut.slice(0, at);
	const background = new SgrState().feed(head).background;
	return background === undefined ? cut : `${head}${RESET}${background}${ellipsis}${tail}\x1b[49m`;
}

/**
 * The native engine converts its entire input to UTF-16, even for a tiny cut.
 * Give it a prefix known to overflow, growing the probe geometrically for
 * escape-heavy rows and long clusters. A fitting row must still come back whole.
 */
function truncationInput(text: string, cells: number, prepare?: (prefix: string) => string): string {
	for (let limit = (cells + 2) * 4; limit < text.length; limit *= 2) {
		let prefix = text.slice(0, limit);
		if (prepare) prefix = prepare(prefix);
		if (NARROW_TEXT.test(prefix)) return prefix;

		// Leave tab straddles and DCS passthrough (doubled ESCs) to the native parser.
		if (prefix.includes("\t") || prefix.includes("\x1bP")) break;
		let start = 0;
		for (let i = prefix.indexOf("\x1b"); i !== -1; i = prefix.indexOf("\x1b", start)) {
			const length = escapeLength(prefix, i);
			if (!length) {
				// An unfinished OSC, for example, would count its payload as plain text.
				prefix = prefix.slice(0, i);
				start = i;
				break;
			}
			start = i + length;
		}
		if (start < prefix.length) {
			// The last grapheme may still grow. Exclude a dangling high surrogate
			// first: its completed code point may extend the preceding cluster.
			const tail = prefix.slice(start);
			if (NARROW_TEXT.test(tail)) prefix = prefix.slice(0, -1);
			else {
				const run = /[\ud800-\udbff]$/.test(tail) ? tail.slice(0, -1) : tail;
				const last = segmentGraphemes(run).containing(run.length - 1);
				prefix = prefix.slice(0, start + (last?.index ?? 0));
			}
		}
		if (nativeVisibleWidth(prefix, TAB_WIDTH) > cells) return prefix;
	}
	return prepare ? prepare(text) : text;
}

function escapeControls(text: string): string {
	return text.replace(/\n/g, "\\n").replace(/\t/g, "\\t");
}

/** A one-line preview, escaping newlines and tabs before measuring, without scanning the discarded tail. */
export function truncateEscaped(text: string, width: number): string {
	const cells = Math.max(0, Math.trunc(width));
	const input = truncationInput(text, cells, escapeControls);
	if (!NARROW_TEXT.test(input)) return truncate(input, cells);
	if (input.length <= cells) return input;
	return cells > 0 ? `${input.slice(0, cells - 1)}…` : "";
}

/**
 * `text` cut to at most `width` cells, ending in `ellipsis` when cut (the
 * ellipsis counts toward the width; `""` omits it). Styles are reset before
 * the ellipsis, the row background is kept. `pad` fills to exactly `width`.
 */
export function truncate(text: string, width: number, ellipsis = "…", pad = false): string {
	const cells = Math.max(0, Math.trunc(width));
	// No UTF-16 unit is wider than 3 cells; OSC 66 spans are sized by metadata.
	if (!pad && text.length * 3 <= cells && !text.includes(OSC66)) return text;
	const input = truncationInput(text, cells);
	const kind = nativeEllipsis(ellipsis);
	if (input.length === text.length) {
		const measured = kind === undefined ? visibleWidth(text) : narrowWidth(text);
		if (measured !== undefined && measured <= cells) return pad ? `${text}${spaces(cells - measured)}` : text;
	}
	if (kind !== undefined) return keepBackground(input, truncateWithHyperlink(input, cells, kind, pad), ellipsis);
	// A custom ellipsis: cut without one, then append it.
	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth > cells) return pad ? spaces(cells) : "";
	const head = truncateWithHyperlink(input, cells - ellipsisWidth, Ellipsis.Omit, false);
	const out = `${head}${ellipsis}`;
	return pad ? `${out}${spaces(cells - visibleWidth(out))}` : out;
}

/**
 * Native truncation that closes a hyperlink the cut landed inside right after the retained text,
 * so the ellipsis and the fill do not open it.
 */
export function truncateWithHyperlink(text: string, cells: number, kind: Ellipsis, pad: boolean): string {
	const cut = truncateToWidth(text, cells, kind, pad, TAB_WIDTH);
	if (cut.startsWith(text) || !hyperlinkOpen(cut)) return cut;
	// The unpadded cut tells the fill from spaces the retained text itself ends in.
	const unpadded = pad ? truncateToWidth(text, cells, kind, false, TAB_WIDTH) : cut;
	const marker = kind === Ellipsis.Ascii ? "..." : kind === Ellipsis.Omit ? "" : "…";
	let boundary = unpadded.length - marker.length;
	// The native reset stays next to the marker, where callers restore the row background.
	if (unpadded.endsWith(RESET, boundary)) boundary -= RESET.length;
	return `${cut.slice(0, boundary)}${HYPERLINK_CLOSE}${cut.slice(boundary)}`;
}

/** `text` cut to at most `width` cells keeping its end, led by `ellipsis` when cut. */
export function truncateStart(text: string, width: number, ellipsis = "…"): string {
	const cells = Math.max(0, Math.trunc(width));
	const textWidth = visibleWidth(text);
	if (textWidth <= cells) return text;
	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth > cells) return "";
	const keep = cells - ellipsisWidth;
	return closeOpenHyperlink(`${ellipsis}${sliceCells(text, textWidth - keep, keep).text}`);
}

/** `text` cut to at most `width` cells keeping both ends around `ellipsis` (the end gets the odd cell). */
export function truncateMiddle(text: string, width: number, ellipsis = "…"): string {
	const cells = Math.max(0, Math.trunc(width));
	const textWidth = visibleWidth(text);
	if (textWidth <= cells) return text;
	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth > cells) return "";
	const tailWidth = Math.ceil((cells - ellipsisWidth) / 2);
	const headWidth = cells - ellipsisWidth - tailWidth;
	const head = sliceColumns(text, 0, headWidth);
	const tail = sliceCells(text, textWidth - tailWidth, tailWidth).text;
	return `${closeOpenHyperlink(head)}${ellipsis}${closeOpenHyperlink(tail)}`;
}

// ─── Padding and alignment ──────────────────────────────────────────────────

/** Runs of spaces by length, built on first use (rows pad to the terminal width over and over). */
const SPACE_RUNS: string[] = [""];
const MAX_SPACE_RUN = 512;

/** `count` spaces. */
export function spaces(count: number): string {
	if (count <= 0) return "";
	if (count > MAX_SPACE_RUN) return " ".repeat(count);
	return (SPACE_RUNS[count] ??= " ".repeat(count));
}

/** `text` padded with spaces to exactly `width` cells (cut first when wider). */
export function padTo(text: string, width: number): string {
	const textWidth = visibleWidth(text);
	if (textWidth === width) return text;
	return textWidth < width ? `${text}${spaces(width - textWidth)}` : truncate(text, width, "", true);
}

/** `text` placed in a field of `width` cells (cut with an ellipsis when wider). */
export function align(text: string, width: number, alignment: "left" | "center" | "right"): string {
	const textWidth = visibleWidth(text);
	if (textWidth >= width) return truncate(text, width);
	const free = width - textWidth;
	const left = alignment === "left" ? 0 : alignment === "right" ? free : Math.floor(free / 2);
	return `${spaces(left)}${text}${spaces(free - left)}`;
}

/** Tabs replaced by `TAB_WIDTH` spaces (terminal rows never carry raw tabs). */
export function replaceTabs(text: string): string {
	return text.includes("\t") ? text.replaceAll("\t", TAB_SPACES) : text;
}

// ─── Wrapping ───────────────────────────────────────────────────────────────

/**
 * Wrap styled text to `width` cells per row: by words, breaking between CJK
 * ideographs, hard-breaking words longer than a row. `\n` ends a row. Styles
 * open at a break are closed at the row end and re-opened at the next row's
 * start: underline, strikethrough and inverse video, which would otherwise paint
 * the row's padding. Colors stay open and carry into the padding.
 */
export function wrap(text: string, width: number): string[] {
	if (width <= 0) return [];
	// One line that fits comes back whole (the engine closes only an open hyperlink, and only OSC 8 opens one).
	if (!text.includes("\n") && !text.includes(OSC8)) {
		const narrow = narrowWidth(text);
		if (narrow !== undefined && narrow <= width) return [text];
	}
	return wrapTextWithAnsi(text, width, TAB_WIDTH);
}

/**
 * Hard-wrap styled text at exactly `width` columns, keeping every space and
 * never splitting a grapheme (one wider than `width` gets a row of its own).
 * An empty line stays one empty row.
 */
export function wrapChars(text: string, width: number): string[] {
	if (width <= 0) return [];
	if (text === "") return [""];
	const rows: string[] = [];
	const cells = width >>> 0; // Match the native slicer's unsigned column count.
	for (const line of text.split("\n")) {
		const narrow = narrowWidth(line);
		const lineWidth = narrow ?? nativeVisibleWidth(line, TAB_WIDTH);
		if (lineWidth === 0) {
			rows.push(line);
			continue;
		}
		// Only unstyled narrow text has one cell per code unit. Slice it without rescanning the line for each row.
		if (narrow === line.length && cells > 0) {
			for (let column = 0; column < line.length; column += cells) rows.push(line.slice(column, column + cells));
			continue;
		}
		for (let column = 0; column < lineWidth;) {
			let slice = sliceCells(line, column, width, true);
			if (slice.width === 0) slice = sliceCells(line, column, width, false);
			rows.push(slice.text);
			column += Math.max(1, slice.width);
		}
	}
	return rows;
}

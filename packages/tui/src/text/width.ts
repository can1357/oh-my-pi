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
import { SgrState, sgrParams, stripEscapes, tokens } from "./ansi";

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
function truncationInput(text: string, cells: number): string {
	for (let limit = (cells + 2) * 4; limit < text.length; limit *= 2) {
		let prefix = text.slice(0, limit);
		if (NARROW_TEXT.test(prefix)) return prefix;

		// Leave tab straddles and DCS passthrough (doubled ESCs) to the native parser.
		if (prefix.includes("\t") || prefix.includes("\x1bP")) return text;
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
	return text;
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
	if (kind !== undefined) return keepBackground(input, truncateToWidth(input, cells, kind, pad, TAB_WIDTH), ellipsis);
	// A custom ellipsis: cut without one, then append it.
	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth > cells) return pad ? spaces(cells) : "";
	const head = truncateToWidth(input, cells - ellipsisWidth, Ellipsis.Omit, false, TAB_WIDTH);
	const out = `${head}${ellipsis}`;
	return pad ? `${out}${spaces(cells - visibleWidth(out))}` : out;
}

/** `text` cut to at most `width` cells keeping its end, led by `ellipsis` when cut. */
export function truncateStart(text: string, width: number, ellipsis = "…"): string {
	const cells = Math.max(0, Math.trunc(width));
	const textWidth = visibleWidth(text);
	if (textWidth <= cells) return text;
	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth > cells) return "";
	const keep = cells - ellipsisWidth;
	return `${ellipsis}${sliceCells(text, textWidth - keep, keep).text}`;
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
	return `${head}${ellipsis}${sliceCells(text, textWidth - tailWidth, tailWidth).text}`;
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

/** Strip trailing ASCII spaces (`0x20`), preserving Unicode whitespace such as U+3000 and U+00A0. */
export function trimTrailingAsciiSpaces(text: string): string {
	let end = text.length;
	while (end > 0 && text.charCodeAt(end - 1) === 0x20) end--;
	return end === text.length ? text : text.slice(0, end);
}

/** Visible text of `text`, stripping escapes while keeping OSC 66 payloads. */
export function plainVisibleText(text: string): string {
	if (!text.includes("\x1b")) return text;
	if (!text.includes(OSC66)) return stripEscapes(text);
	let out = "";
	for (const token of tokens(text)) {
		if (!token.escape) out += token.text;
		else if (token.text.startsWith(OSC66)) {
			out += token.text.slice(token.text.indexOf(";", 5) + 1, token.text.endsWith("\x07") ? -1 : -2);
		}
	}
	return out;
}

/**
 * How one wrapped visual row connects to the visual row below it:
 * - `"none"`: hard cut mid-token (join with `""`)
 * - `"space"`: soft wrap that consumed one ASCII space (join with `" "`)
 * - `"newline"`: real line break or end of line (join with `"\n"`)
 * - any other whitespace string (e.g. `"    "`): exact literal whitespace consumed at a soft wrap
 */
export type WrapJoin = "none" | "space" | "newline" | (string & {});

/** Wrapped rows paired with the logical join after each row (`breaks.length === rows.length`). */
export interface WrappedLines {
	readonly rows: string[];
	readonly breaks: WrapJoin[];
}

function whitespaceJoin(skipped: string): WrapJoin {
	if (skipped.length === 0) return "none";
	if (skipped === " ") return "space";
	if (/^\s+$/.test(skipped)) return skipped;
	return /\s/.test(skipped) ? "space" : "none";
}

function advanceWrappedBreak(
	plainLine: string,
	pos: number,
	nextPlain: string,
): { join: WrapJoin; nextPos: number } | undefined {
	if (nextPlain.length === 0) {
		let nextPos = pos;
		while (nextPos < plainLine.length && plainLine[nextPos] === " ") nextPos++;
		return { join: whitespaceJoin(plainLine.slice(pos, nextPos)), nextPos };
	}
	if (plainLine.startsWith(nextPlain, pos)) return { join: "none", nextPos: pos + nextPlain.length };
	let nextPos = pos;
	while (nextPos < plainLine.length && plainLine[nextPos] === " ") nextPos++;
	if (nextPos > pos && plainLine.startsWith(nextPlain, nextPos)) {
		return { join: whitespaceJoin(plainLine.slice(pos, nextPos)), nextPos: nextPos + nextPlain.length };
	}
	const found = plainLine.indexOf(nextPlain, pos);
	if (found >= pos) {
		return { join: whitespaceJoin(plainLine.slice(pos, found)), nextPos: found + nextPlain.length };
	}
	return undefined;
}

function leadingEscapeTokens(text: string, limit: number): string[] {
	const out: string[] = [];
	let i = 0;
	while (out.length < limit && i < text.length && text.charCodeAt(i) === 0x1b && !text.startsWith(OSC66, i)) {
		const len = escapeLength(text, i);
		if (len === 0) break;
		out.push(text.slice(i, i + len));
		i += len;
	}
	return out;
}

function probeWrappedLineCount(logicalLine: string, prefix: string, width: number, expectedFirstRow: string): number {
	const probe = wrap(`${prefix}${logicalLine}`, width);
	if (probe[0] === expectedFirstRow) return probe.length;
	const plainProbe = prefix.length > 0 ? wrap(logicalLine, width) : probe;
	if (plainProbe[0] === expectedFirstRow) return plainProbe.length;
	// Native `write_active_codes` emits at most one SGR sequence and one OSC 8 opener before the line.
	const lead = leadingEscapeTokens(expectedFirstRow, 2);
	let candidatePrefix = "";
	for (const esc of lead) {
		candidatePrefix += esc;
		if (candidatePrefix === prefix) continue;
		const exactProbe = wrap(`${candidatePrefix}${logicalLine}`, width);
		if (exactProbe[0] === expectedFirstRow) return exactProbe.length;
	}
	return plainProbe.length;
}

function feedWrapState(sgr: SgrState, link: string | undefined, line: string): string | undefined {
	if (!line.includes("\x1b")) return link;
	let currentLink = link;
	for (const token of tokens(line)) {
		if (!token.escape) continue;
		const params = sgrParams(token.text);
		if (params !== undefined) {
			sgr.apply(params);
			continue;
		}
		if (token.text.startsWith("\x1b]8;")) {
			const end = token.text.endsWith("\x07") ? token.text.length - 1 : token.text.length - 2;
			const secondSemi = token.text.indexOf(";", 4);
			if (secondSemi >= 0) {
				const uri = token.text.slice(secondSemi + 1, end);
				currentLink = uri.length > 0 ? token.text : undefined;
			}
		}
	}
	return currentLink;
}

function breaksForLogicalLine(logicalLine: string, lineRows: readonly string[]): WrapJoin[] {
	if (lineRows.length === 0) return [];
	if (lineRows.length === 1) return ["newline"];
	const plainLine = trimTrailingAsciiSpaces(plainVisibleText(logicalLine));
	if (plainLine.length === 0) {
		const breaks: WrapJoin[] = ["newline"];
		for (let i = 1; i < lineRows.length; i++) breaks.push("none");
		return breaks;
	}
	const breaks: WrapJoin[] = Array.from({ length: lineRows.length }, () => "none");
	let pos = 0;
	let lastNonEmpty = -1;
	for (let i = 0; i < lineRows.length; i++) {
		const rowPlain = trimTrailingAsciiSpaces(plainVisibleText(lineRows[i]!));
		if (rowPlain.length === 0) continue;
		if (lastNonEmpty < 0) {
			if (plainLine.startsWith(rowPlain, 0)) pos = rowPlain.length;
			else {
				const found = plainLine.indexOf(rowPlain);
				if (found >= 0) pos = found + rowPlain.length;
			}
		} else {
			const matched = advanceWrappedBreak(plainLine, pos, rowPlain);
			if (matched) {
				breaks[lastNonEmpty] = matched.join;
				pos = matched.nextPos;
			} else {
				breaks[lastNonEmpty] = "none";
			}
		}
		lastNonEmpty = i;
	}
	if (lastNonEmpty >= 0) breaks[lastNonEmpty] = "newline";
	else breaks[0] = "newline";
	return breaks;
}

/**
 * Wrap styled text to `width` cells (producing the exact same rows as {@link wrap})
 * and record whether each row ended in a hard cut (`"none"`), a consumed space soft
 * wrap (`"space"`), or a real newline/end (`"newline"`).
 */
export function wrapWithBreaks(text: string, width: number): WrappedLines {
	if (width <= 0) return { rows: [], breaks: [] };
	const rows = wrap(text, width);
	if (rows.length === 0) return { rows, breaks: [] };
	if (!text.includes("\n")) {
		return { rows, breaks: breaksForLogicalLine(text, rows) };
	}

	const logicalLines = text.split("\n");
	const breaks: WrapJoin[] = [];
	const sgr = new SgrState();
	let activeLink: string | undefined;
	let rowIdx = 0;
	for (let lineIdx = 0; lineIdx < logicalLines.length && rowIdx < rows.length; lineIdx++) {
		const logicalLine = logicalLines[lineIdx]!;
		const remainingLogical = logicalLines.length - 1 - lineIdx;
		const maxForLine = Math.max(1, rows.length - rowIdx - remainingLogical);
		let count = 1;
		if (visibleWidth(logicalLine) > width) {
			const prefix = lineIdx > 0 ? `${sgr.open()}${activeLink ?? ""}` : "";
			count = Math.min(maxForLine, Math.max(1, probeWrappedLineCount(logicalLine, prefix, width, rows[rowIdx]!)));
		}
		const lineRows = rows.slice(rowIdx, rowIdx + count);
		for (const join of breaksForLogicalLine(logicalLine, lineRows)) breaks.push(join);
		rowIdx += lineRows.length;
		activeLink = feedWrapState(sgr, activeLink, logicalLine);
	}
	while (breaks.length < rows.length) breaks.push("newline");
	return { rows, breaks };
}

/**
 * Hard-wrap styled text at exactly `width` columns, keeping every space and
 * never splitting a grapheme (one wider than `width` gets a row of its own).
 * An empty line stays one empty row.
 */
export function wrapChars(text: string, width: number): string[] {
	if (width <= 0) return [];
	const rows: string[] = [];
	for (const line of text.split("\n")) {
		const lineWidth = visibleWidth(line);
		if (lineWidth === 0) {
			rows.push(line);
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

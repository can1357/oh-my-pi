/**
 * The escape sequences the frame writer emits, and row normalization.
 *
 * Rows reach the screen width-fitted (never wider than the screen, so with
 * autowrap off nothing wraps or scrolls by accident) and closed (SGR reset,
 * open OSC 8 hyperlink closed), so every row can be rewritten on its own.
 */
import { forEachEscape } from "../../text/ansi";
import { textSizedRows } from "../../text/osc";
import { padTo, replaceTabs, sliceColumns, truncate, visibleWidth } from "../../text/width";

export const CSI = "\x1b[";
/** Begin / end synchronized update (DEC 2026). */
export const SYNC_BEGIN = "\x1b[?2026h";
export const SYNC_END = "\x1b[?2026l";
export const AUTOWRAP_OFF = "\x1b[?7l";
export const AUTOWRAP_ON = "\x1b[?7h";
export const CURSOR_SHOW = "\x1b[?25h";
export const CURSOR_HIDE = "\x1b[?25l";
export const ALT_ENTER = "\x1b[?1049h";
export const ALT_LEAVE = "\x1b[?1049l";
/** Erase from the cursor to the end of the line. */
export const ERASE_LINE_RIGHT = "\x1b[K";
/** Erase from the start of the line through the cursor. */
export const ERASE_LINE_LEFT = "\x1b[1K";
/** Erase the whole line. */
export const ERASE_LINE = "\x1b[2K";
/** Erase from the cursor to the end of the screen. */
export const ERASE_DOWN = "\x1b[J";
/** Home, clear the screen, then clear scrollback (ED2 first: preserved-clear terminals push the screen into scrollback). */
export const CLEAR_ALL = "\x1b[H\x1b[2J\x1b[3J";
export const SGR_RESET = "\x1b[0m";
const HYPERLINK_CLOSE = "\x1b]8;;\x1b\\";

export const up = (n: number): string => (n > 0 ? `${CSI}${n === 1 ? "" : n}A` : "");
export const down = (n: number): string => (n > 0 ? `${CSI}${n === 1 ? "" : n}B` : "");
export const right = (n: number): string => (n > 0 ? `${CSI}${n === 1 ? "" : n}C` : "");
/** Cursor to 0-based column `col` of the current row. */
export const column = (col: number): string => `${CSI}${col + 1}G`;
/** Cursor to 0-based (`row`, `col`). */
export const position = (row: number, col: number): string => `${CSI}${row + 1};${col + 1}H`;
/** Delete `n` lines at the cursor row (rows below move up, blanks enter at the bottom). */
export const deleteLines = (n: number): string => (n > 0 ? `${CSI}${n === 1 ? "" : n}M` : "");
/** Insert `n` blank lines at the cursor row (rows below move down, the bottom ones fall off). */
export const insertLines = (n: number): string => (n > 0 ? `${CSI}${n === 1 ? "" : n}L` : "");
/** Set DECSTBM scroll margins (0-based inclusive `top` and `bottom` rows). */
export const scrollRegion = (top: number, bottom: number): string => `${CSI}${top + 1};${bottom + 1}r`;
/** Reset DECSTBM scroll margins to the full screen (DECSTBM also homes the cursor). */
export const SCROLL_REGION_RESET = "\x1b[r";
/**
 * Closes whatever a write cut short left open (a string sequence, a synchronized update, SGR
 * attributes, a hyperlink, scroll margins) without moving the cursor: the margin reset sits inside
 * DECSC/DECRC because inline teardown moves relative to where the cursor is.
 */
export const STREAM_RESET = `\x1b\\${SYNC_END}${SGR_RESET}${HYPERLINK_CLOSE}\x1b7${SCROLL_REGION_RESET}\x1b8`;

/** Sequences that draw graphics or sized text: rows carrying them are rewritten in place, never shifted. */
const GRAPHICS = /\x1b_G|\x1bP|\x1b\]1337;|\x1b\]66;/;

/** Whether `row` carries an image placement, SIXEL/iTerm2 data or OSC 66 sized text. */
export function hasGraphics(row: string): boolean {
	return row.includes("\x1b") && GRAPHICS.test(row);
}

const LINE_BREAKS = /[\r\n]/g;
export interface NormalizedRow {
	readonly text: string;
	readonly width: number;
	readonly graphics: boolean;
	readonly osc66: boolean;
}

/**
 * `row` as the writer puts it on screen: tabs expanded, line breaks dropped,
 * cut to `width` cells, styles and hyperlinks closed at its end, plus cached metadata.
 */
export function normalizeRowMeta(row: string, width: number): NormalizedRow {
	let text = replaceTabs(row);
	if (text.includes("\n") || text.includes("\r")) text = text.replace(LINE_BREAKS, "");
	let rowWidth = visibleWidth(text);
	if (rowWidth > width) {
		text = truncate(text, width, "");
		rowWidth = visibleWidth(text);
	}
	if (text.includes("\x1b")) {
		if (text.includes("\x1b[") && !text.endsWith(SGR_RESET)) text += SGR_RESET;
		if (text.lastIndexOf("\x1b]8;") > text.lastIndexOf(HYPERLINK_CLOSE)) text += HYPERLINK_CLOSE;
	}
	const osc66 = text.includes("\x1b]66;");
	const graphics = osc66 || hasGraphics(text);
	return { text, width: rowWidth, graphics, osc66 };
}

/**
 * `row` as the writer puts it on screen: tabs expanded, line breaks dropped,
 * cut to `width` cells, styles and hyperlinks closed at its end.
 */
export function normalizeRow(row: string, width: number): string {
	return normalizeRowMeta(row, width).text;
}

/** Parse decimal integer in `text[start..end)`; returns 0 for an empty slice. */
function parseSgrInt(text: string, start: number, end: number): number {
	let value = 0;
	for (let i = start; i < end; i++) {
		const cu = text.charCodeAt(i);
		if (cu < 0x30 || cu > 0x39) return -1;
		value = value * 10 + (cu - 0x30);
	}
	return value;
}

/** Whether spaces at `row[end..]` would visibly paint (background, underline, inverse, strike, overline, or hyperlink). */
function trailingSpacesVisible(row: string, end: number): boolean {
	let inLink = false;
	// Bitmask: 0=bg, 1=underline, 2=inverse, 3=strike, 4=overline
	let spaceMask = 0;
	forEachEscape(row, (at, length) => {
		const seqEnd = at + length;
		if (seqEnd > end) return;
		const kind = row.charCodeAt(at + 1);
		// OSC 8 hyperlink: \x1b]8;params;URI(BEL|ST)
		if (kind === 0x5d && row.charCodeAt(at + 2) === 0x38 && row.charCodeAt(at + 3) === 0x3b) {
			const semi2 = row.indexOf(";", at + 4);
			if (semi2 !== -1 && semi2 < seqEnd) {
				const termLen = row.charCodeAt(seqEnd - 1) === 0x07 ? 1 : 2;
				const uriEnd = seqEnd - termLen;
				inLink = uriEnd > semi2 + 1;
			}
			return;
		}
		// CSI SGR: \x1b[...m
		if (kind !== 0x5b || row.charCodeAt(seqEnd - 1) !== 0x6d) return;
		const bodyStart = at + 2;
		const bodyEnd = seqEnd - 1;
		if (bodyStart === bodyEnd) {
			spaceMask = 0;
			return;
		}
		const first = row.charCodeAt(bodyStart);
		if (first >= 0x3c && first <= 0x3f) return;

		let skip = 0;
		let expectMode = false;
		let pos = bodyStart;
		while (pos <= bodyEnd) {
			let semi = bodyEnd;
			for (let i = pos; i < bodyEnd; i++) {
				if (row.charCodeAt(i) === 0x3b) {
					semi = i;
					break;
				}
			}

			let colon = -1;
			for (let i = pos; i < semi; i++) {
				if (row.charCodeAt(i) === 0x3a) {
					colon = i;
					break;
				}
			}
			const headEnd = colon === -1 ? semi : colon;
			const code = parseSgrInt(row, pos, headEnd);
			pos = semi + 1;
			if (code < 0) continue;

			if (expectMode) {
				expectMode = false;
				if (colon === -1) {
					if (code === 5) skip = 1;
					else if (code === 2) skip = 3;
					continue;
				}
			}
			if (skip > 0) {
				skip--;
				continue;
			}

			if (colon !== -1) {
				if (code === 48) {
					spaceMask |= 1;
				} else if (code === 4) {
					let subEnd = semi;
					for (let i = colon + 1; i < semi; i++) {
						if (row.charCodeAt(i) === 0x3a) {
							subEnd = i;
							break;
						}
					}
					const sub = parseSgrInt(row, colon + 1, subEnd);
					if (sub === 0) spaceMask &= ~2;
					else spaceMask |= 2;
				}
				continue;
			}

			if (code === 0) {
				spaceMask = 0;
			} else if (code === 38 || code === 58) {
				expectMode = true;
			} else if (code === 48) {
				spaceMask |= 1;
				expectMode = true;
			} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
				spaceMask |= 1;
			} else if (code === 49) {
				spaceMask &= ~1;
			} else if (code === 4 || code === 21) {
				spaceMask |= 2;
			} else if (code === 24) {
				spaceMask &= ~2;
			} else if (code === 7) {
				spaceMask |= 4;
			} else if (code === 27) {
				spaceMask &= ~4;
			} else if (code === 9) {
				spaceMask |= 8;
			} else if (code === 29) {
				spaceMask &= ~8;
			} else if (code === 53) {
				spaceMask |= 16;
			} else if (code === 55) {
				spaceMask &= ~16;
			}
		}
	});
	return inLink || spaceMask !== 0;
}

/**
 * Bytes that draw normalized `row` from column 0 of the cursor row and
 * erase what an older, wider row left after it. A row filling the width
 * needs no erase (with autowrap off the cursor rests on the last cell,
 * which an erase would clear). A graphics row is erased before it is drawn:
 * its image covers cells past the cursor (an anchored image ends with the
 * cursor restored to the start of its last row), and an erase after it
 * would clear them.
 */
export function drawRow(row: string, width: number, covered = 0, knownWidth?: number): string {
	// Under a scaled glyph a whitespace-only row (a container's indent) is a spacer: drawing spaces would erase it.
	if (row === "" || (covered > 0 && Bun.stripANSI(row).trim() === "")) {
		// A multicell (OSC 66) glyph from a row above spans these cells: erasing any of them erases the glyph.
		if (covered >= width) return "\r";
		if (covered > 0) return `\r${SGR_RESET}${right(covered)}${ERASE_LINE_RIGHT}`;
		return `\r${ERASE_LINE}`;
	}
	if (hasGraphics(row)) return `\r${ERASE_LINE}${row}`;
	if (covered === 0) {
		if (!row.includes("\x1b")) {
			let trimEnd = row.length;
			while (trimEnd > 0 && row.charCodeAt(trimEnd - 1) === 0x20) trimEnd--;
			if (trimEnd === 0) return `\r${ERASE_LINE}`;
			if (trimEnd < row.length) return `\r${row.slice(0, trimEnd)}${ERASE_LINE_RIGHT}`;
			return (knownWidth ?? visibleWidth(row)) >= width ? `\r${row}` : `\r${row}${ERASE_LINE_RIGHT}`;
		}
		const suffix = row.endsWith(SGR_RESET) ? SGR_RESET : "";
		const bodyEnd = row.length - suffix.length;
		let trimEnd = bodyEnd;
		while (trimEnd > 0 && row.charCodeAt(trimEnd - 1) === 0x20) trimEnd--;
		if (trimEnd < bodyEnd && !trailingSpacesVisible(row, trimEnd)) {
			if (trimEnd === 0) return `\r${ERASE_LINE}`;
			return `\r${row.slice(0, trimEnd)}${suffix}${ERASE_LINE_RIGHT}`;
		}
	}
	return (knownWidth ?? visibleWidth(row)) >= width ? `\r${row}` : `\r${row}${ERASE_LINE_RIGHT}`;
}

/** Prefix through the last OSC 66 span reaching row `k` from above. */
function coveringText(rows: readonly string[], k: number): string | undefined {
	for (let j = k - 1; j >= 0 && k - j < 8; j--) {
		const row = rows[j]!;
		if (!row.includes("\x1b]66;") || textSizedRows(row) <= k - j) continue;
		// Up to the end of the last scaled span: trailing padding after it covers nothing.
		const start = row.lastIndexOf("\x1b]66;");
		const st = row.indexOf("\x1b\\", start);
		const bel = row.indexOf("\x07", start);
		const end = st < 0 ? (bel < 0 ? row.length : bel + 1) : bel >= 0 && bel < st ? bel + 1 : st + 2;
		return row.slice(0, end);
	}
	return undefined;
}

/** Columns through the last scaled glyph covering row `k`, 0 when none reaches it. */
export function coveredCells(rows: readonly string[], k: number): number {
	const text = coveringText(rows, k);
	return text ? visibleWidth(text) : 0;
}

/**
 * Sidebars can make the spacer under a scaled heading nonblank. Draw the two sides without
 * writing (or erasing) cells in the middle occupied by the heading above.
 */
export function drawMulticellRow(rows: readonly string[], k: number, width: number, knownWidth?: number): string {
	const row = rows[k]!;
	const above = coveringText(rows, k);
	if (!above) return drawRow(row, width, 0, knownWidth);
	const end = visibleWidth(above);
	// Sidebar draws follow all text at absolute columns. Never slice their payload, or erase the
	// scaled glyph with the whole-line clear drawRow would use for a graphics row.
	const at = row.search(/\x1b\[\d+G(?=\x1b(?:7|P|_G|\]1337;))/);
	const cells = at < 0 ? row : row.slice(0, at);
	const drawings = at < 0 ? "" : row.slice(at);
	if (hasGraphics(cells) || !Bun.stripANSI(cells).trim()) return drawRow(cells, width, end, knownWidth) + drawings;
	const start = visibleWidth(above.slice(0, above.indexOf("\x1b]66;")));
	// A sheet painting through the heading takes precedence.
	if (Bun.stripANSI(sliceColumns(cells, start, end)).trim()) return drawRow(row, width, end, knownWidth);
	const padded = padTo(cells, width);
	return `\r${sliceColumns(padded, 0, start)}${column(end)}${sliceColumns(padded, end, width)}${drawings}`;
}

/** Screen rows `row` takes once a terminal rewraps it at `columns`. */
export function reflowHeight(row: string, columns: number): number {
	const width = visibleWidth(Bun.stripANSI(row).trimEnd());
	return Math.max(1, Math.ceil(width / Math.max(1, columns)));
}

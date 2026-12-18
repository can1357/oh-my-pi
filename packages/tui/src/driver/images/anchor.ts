/**
 * Rows for images drawn by one escape sequence at their top-left cell
 * (SIXEL, iTerm2, kitty without ids).
 *
 * The sequence rides on the image's last row: by the time that row is
 * written, the rows above exist on screen (and any scrolling they caused
 * has happened), so the row saves the cursor, moves up to the image's first
 * row, draws, and restores the cursor. The other rows are reserved: empty
 * but not blank (a reset), so nothing treats them as trimmable padding.
 *
 * The image must fit on the screen: the cursor stops at the top row, so a
 * taller image would be drawn from there and scroll the terminal under the
 * frame. `TerminalImages` fits SIXEL and iTerm2 images within the screen's rows.
 * The rows above the last one must also be the image's own: a viewport that
 * cuts a block's head away leaves the image out ({@link dropCutImages}).
 */
import { spaces } from "../../text/width";
import { hasGraphics } from "../output/ansi";

/** A reserved image row. */
export const RESERVED_ROW = "\x1b[0m";

/** The cursor move up to an image's first row, at the start of its sequence. */
const ANCHOR = /\x1b7\x1b\[(\d+)A/g;
/** Include the absolute column if an overlay has already moved the drawing past the text. */
const ANCHORED_IMAGE = /(?:\x1b\[\d+G)?\x1b7\x1b\[(\d+)A[\s\S]*?\x1b8/g;

/**
 * Whether `row` reserves space for an image (possibly indented) or carries a graphics
 * sequence. Row trimmers keep these rows so the image stays anchored to its first row.
 */
export function holdsImage(row: string): boolean {
	return row.trim() === RESERVED_ROW || hasGraphics(row);
}

// A thumbnail saves the cursor just after its cells, rises to the first row, then moves left by its width.
const THUMBNAIL_START = /\x1b7(?:\x1b\[(\d+)A)?\x1b\[(\d+)D/;

/** Match the entire drawing, capturing an optional column restored by a previous overlay, rise and width. */
export const THUMBNAIL = new RegExp(String.raw`(?:\x1b\[(\d+)G)?${THUMBNAIL_START.source}[\s\S]*?\x1b8`, "g");

/** Detect a framed image without scanning its payload for the closing cursor restore. */
export function hasThumbnail(row: string): boolean {
	return row.includes("\x1b7\x1b[") && THUMBNAIL_START.test(row);
}

/** With `columns`, paint real cells before drawing back over them so adjacent text keeps its column. */
export function anchoredRows(sequence: string, rows: number, columns = 0): string[] {
	const height = Math.max(1, rows);
	const blank = columns ? spaces(columns) : RESERVED_ROW;
	const out = Array<string>(height).fill(blank);
	const up = height > 1 ? `\x1b[${height - 1}A` : "";
	const left = columns ? `\x1b[${columns}D` : "";
	out[height - 1] = up || left ? `${columns ? blank : ""}\x1b7${up}${left}${sequence}\x1b8` : sequence;
	return out;
}

/**
 * Rows an anchored image's draw row moves up over (its reserved rows, see
 * {@link anchoredRows}), however the rows were decorated (tinted, indented);
 * 0 for any other row. Row trimmers keep those rows with it, or drop them all.
 */
export function anchoredRise(row: string): number {
	if (!row.includes("\x1b7\x1b[") || !hasGraphics(row)) return 0;
	let rise = 0;
	for (const match of row.matchAll(ANCHOR)) rise = Math.max(rise, Number(match[1]));
	return rise;
}

/** `rows` reserved rows (an image whose pixels are not ready yet). */
export function reservedRows(rows: number): string[] {
	return Array.from({ length: Math.max(1, rows) }, () => RESERVED_ROW);
}

/**
 * Leave out the image (reserving its row instead) of every row of `rows` from `start` to `end` whose
 * image starts more than `reach` rows above `start`: only the `reach` screen rows above `start` are the
 * ones the image was laid out on (a viewport cut the rest away, or they scrolled off the screen), so it
 * would draw over other rows. In place. `onCut` receives the original row for resize deduplication.
 */
export function dropCutImages(
	rows: string[],
	start: number,
	end = rows.length,
	reach = 0,
	onCut?: (row: number, original: string) => void,
): void {
	for (let row = start; row < end; row++) {
		const original = rows[row]!;
		const available = row - start + reach;
		if (anchoredRise(original) > available) {
			rows[row] = original.replace(ANCHORED_IMAGE, (image, rise: string) =>
				Number(rise) > available ? RESERVED_ROW : image,
			);
			onCut?.(row, original);
		}
	}
}

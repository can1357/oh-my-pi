/**
 * Structured selection and logical-text metadata carried by painted `Block`s.
 *
 * Painters record the exact selectable column ranges on each visual row
 * (excluding borders, quote rails, and layout padding), how each visual row
 * joins with its continuation (`none` / `space` / `newline`), and Markdown
 * table cell geometry so fullscreen drag-selection, double/triple-click, and
 * clipboard copy operate on logical structure rather than raw screen cells.
 */
import { plainVisibleText, trimTrailingAsciiSpaces, visibleWidth, type WrapJoin, wrapWithBreaks } from "../text/width";

/** How the end of a selectable segment joins with its continuation on the next visual row. */
export type SelectionJoin = WrapJoin;

/** Logical separator text emitted between two visual rows joined by `join`. */
export function selectionJoinText(join: SelectionJoin): string {
	if (join === "none") return "";
	if (join === "space") return " ";
	if (join === "newline") return "\n";
	return join;
}

/** Logical coordinates of a table cell within its owning `Block`. */
export interface SelectionTableCell {
	/** Table index within the owning `Block` (shifted on block composition so tables never collide). */
	readonly tableId: number;
	/** Logical row index in the table (0 for header, 1..N for body rows). */
	readonly rowIndex: number;
	/** Logical column index in the table (0..C-1). */
	readonly colIndex: number;
	/** First visual row covered by this logical row within the owning `Block` (inclusive). */
	readonly topRow: number;
	/** Last visual row covered by this logical row within the owning `Block` (inclusive). */
	readonly bottomRow: number;
	/** Inner column start of this cell's padded box within the owning `Block` (inclusive). */
	readonly cellStartCol: number;
	/** Inner column end of this cell's padded box within the owning `Block` (exclusive). */
	readonly cellEndCol: number;
}

/** One selectable text span on a visual row (in the owning `Block`'s coordinates). */
export interface SelectionSegment {
	/** First selectable column (inclusive). */
	readonly startCol: number;
	/** Past-the-last selectable column (exclusive). */
	readonly endCol: number;
	/** Logical separator when joined with the continuation segment on the next visual row. */
	readonly join: SelectionJoin;
	/** Present when this segment belongs to a table cell. */
	readonly table?: SelectionTableCell;
	/** True when a zero-width table-cell segment is an explicit content blank line rather than alignment padding. */
	readonly blank?: true;
}

/** Per-row selection metadata for a painted `Block` (parallel to `Block.rows`). */
export interface SelectionRow {
	/** Selectable segments on this visual row, sorted left-to-right. */
	readonly segments: readonly SelectionSegment[];
	/**
	 * When `segments` is empty:
	 * - `true`: a real content blank line (paragraph gap, blank line in code/quote) preserved as `\n`.
	 * - `undefined`: decorative/chrome row (table border, card edge, outer fill row, rule) skipped in highlight and copy.
	 */
	readonly blank?: true;
}

/** A decorative row that carries no selectable text and emits nothing when copied. */
export const DECORATIVE_ROW: SelectionRow = Object.freeze({
	segments: Object.freeze([]) as readonly SelectionSegment[],
});

/** A real content blank line that highlights nothing and preserves a newline when spanned. */
export const BLANK_LINE_ROW: SelectionRow = Object.freeze({
	segments: Object.freeze([]) as readonly SelectionSegment[],
	blank: true,
});

function sameTableCell(a: SelectionTableCell | undefined, b: SelectionTableCell | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.tableId === b.tableId &&
		a.rowIndex === b.rowIndex &&
		a.colIndex === b.colIndex &&
		a.topRow === b.topRow &&
		a.bottomRow === b.bottomRow &&
		a.cellStartCol === b.cellStartCol &&
		a.cellEndCol === b.cellEndCol
	);
}

/** Structural equality for `Block.selection`, used by `sameBlock` to preserve paint caching. */
export function sameSelection(a: readonly SelectionRow[] | undefined, b: readonly SelectionRow[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i]!;
		const y = b[i]!;
		if (x === y) continue;
		if (x.blank !== y.blank || x.segments.length !== y.segments.length) return false;
		for (let j = 0; j < x.segments.length; j++) {
			const sx = x.segments[j]!;
			const sy = y.segments[j]!;
			if (sx === sy) continue;
			if (
				sx.startCol !== sy.startCol ||
				sx.endCol !== sy.endCol ||
				sx.join !== sy.join ||
				sx.blank !== sy.blank ||
				!sameTableCell(sx.table, sy.table)
			)
				return false;
		}
	}
	return true;
}

/** Visible cell width of `row` excluding trailing ASCII padding spaces. */
export function trimmedEndCol(row: string): number {
	const plain = plainVisibleText(row);
	const trimmed = trimTrailingAsciiSpaces(plain);
	if (!row.includes("\x1b]66;")) {
		return trimmed.length === 0 ? 0 : visibleWidth(trimmed);
	}
	return Math.max(0, visibleWidth(row) - (plain.length - trimmed.length));
}

/** Default selection metadata for an unannotated row (`[0, trimmedEndCol)` or a blank line). */
export function defaultSelectionRow(row: string, join: SelectionJoin = "newline"): SelectionRow {
	const end = trimmedEndCol(row);
	if (end === 0) return BLANK_LINE_ROW;
	return { segments: [{ startCol: 0, endCol: end, join }] };
}

/** A single selectable span `[startCol, endCol)` on a visual row (or decorative when empty). */
export function selectableSpanRow(startCol: number, endCol: number, join: SelectionJoin = "newline"): SelectionRow {
	if (endCol <= startCol) return DECORATIVE_ROW;
	return { segments: [{ startCol, endCol, join }] };
}

/** Selection rows for a block, synthesizing default rows when the block has no explicit metadata. */
export function selectionRowsOf(block: {
	readonly rows: readonly string[];
	readonly selection?: readonly SelectionRow[];
}): readonly SelectionRow[] {
	return block.selection ?? block.rows.map(row => defaultSelectionRow(row));
}

/** Highest `tableId` referenced in `selection`, or `-1` when none is present. */
export function maxTableId(selection: readonly SelectionRow[] | undefined): number {
	if (!selection) return -1;
	let max = -1;
	for (const row of selection) {
		for (const seg of row.segments) {
			if (seg.table && seg.table.tableId > max) max = seg.table.tableId;
		}
	}
	return max;
}

/** Shift a single `SelectionRow` by `rowOffset`, `colOffset`, and `tableIdOffset`. */
export function offsetSelectionRow(
	row: SelectionRow,
	rowOffset: number,
	colOffset: number,
	tableIdOffset = 0,
): SelectionRow {
	if (row.segments.length === 0) return row;
	if (rowOffset === 0 && colOffset === 0 && tableIdOffset === 0) return row;
	return {
		segments: row.segments.map(seg => ({
			startCol: seg.startCol + colOffset,
			endCol: seg.endCol + colOffset,
			join: seg.join,
			...(seg.blank ? { blank: true as const } : {}),
			...(seg.table
				? {
						table: {
							tableId: seg.table.tableId + tableIdOffset,
							rowIndex: seg.table.rowIndex,
							colIndex: seg.table.colIndex,
							topRow: seg.table.topRow + rowOffset,
							bottomRow: seg.table.bottomRow + rowOffset,
							cellStartCol: seg.table.cellStartCol + colOffset,
							cellEndCol: seg.table.cellEndCol + colOffset,
						},
					}
				: {}),
		})),
	};
}

/** Shift all rows of `selection` by `rowOffset`, `colOffset`, and `tableIdOffset`. */
export function offsetSelection(
	selection: readonly SelectionRow[],
	rowOffset: number,
	colOffset: number,
	tableIdOffset = 0,
): SelectionRow[] {
	if (rowOffset === 0 && colOffset === 0 && tableIdOffset === 0) return [...selection];
	return selection.map(row => offsetSelectionRow(row, rowOffset, colOffset, tableIdOffset));
}

/**
 * Vertically slice `selection` to `[start, end)`, shifting rows by `-start` and columns by `colOffset`.
 * Clamps any surviving `table.topRow` / `table.bottomRow` into `[0, len - 1]` and rewrites the
 * final kept row's `join` to `"newline"` whenever trailing rows were truncated.
 */
export function sliceSelection(
	selection: readonly SelectionRow[],
	start: number,
	end: number,
	colOffset = 0,
): SelectionRow[] {
	const from = Math.max(0, start);
	const to = Math.min(selection.length, Math.max(from, end));
	const len = to - from;
	if (len === 0) return [];
	const truncatedTail = to < selection.length;
	let lastTruncatedRow = -1;
	if (truncatedTail) {
		for (let i = to - 1; i >= from; i--) {
			const row = selection[i]!;
			if (row.segments.length === 0 && !row.blank) continue;
			lastTruncatedRow = i;
			break;
		}
	}
	const maxRow = len - 1;
	const out: SelectionRow[] = [];
	for (let i = from; i < to; i++) {
		const row = selection[i]!;
		const isLastTruncated = i === lastTruncatedRow;
		if (row.segments.length === 0) {
			out.push(row);
			continue;
		}
		out.push({
			segments: row.segments.map(seg => ({
				startCol: seg.startCol + colOffset,
				endCol: seg.endCol + colOffset,
				join: isLastTruncated ? "newline" : seg.join,
				...(seg.blank ? { blank: true as const } : {}),
				...(seg.table
					? {
							table: {
								tableId: seg.table.tableId,
								rowIndex: seg.table.rowIndex,
								colIndex: seg.table.colIndex,
								topRow: Math.max(0, seg.table.topRow - from),
								bottomRow: Math.min(maxRow, seg.table.bottomRow - from),
								cellStartCol: seg.table.cellStartCol + colOffset,
								cellEndCol: seg.table.cellEndCol + colOffset,
							},
						}
					: {}),
			})),
		});
	}
	return out;
}

/** Clip all segments on `row` to `[0, maxCol)`. */
export function clipSelectionRow(row: SelectionRow, maxCol: number): SelectionRow {
	if (row.segments.length === 0) return row;
	const limit = Math.max(0, maxCol);
	let changed = false;
	const out: SelectionSegment[] = [];
	for (const seg of row.segments) {
		if (seg.table) {
			if (seg.table.cellStartCol >= limit) {
				changed = true;
				continue;
			}
			const cellEndCol = Math.min(seg.table.cellEndCol, limit);
			const startCol = Math.min(seg.startCol, cellEndCol);
			const endCol = Math.min(seg.endCol, cellEndCol);
			if (cellEndCol !== seg.table.cellEndCol || startCol !== seg.startCol || endCol !== seg.endCol) {
				changed = true;
				out.push({
					startCol,
					endCol,
					join: seg.join,
					...(seg.blank ? { blank: true as const } : {}),
					table: { ...seg.table, cellEndCol },
				});
			} else {
				out.push(seg);
			}
		} else {
			if (seg.startCol >= limit) {
				changed = true;
				continue;
			}
			const endCol = Math.min(seg.endCol, limit);
			if (endCol <= seg.startCol) {
				changed = true;
				continue;
			}
			if (endCol !== seg.endCol) {
				changed = true;
				out.push({ startCol: seg.startCol, endCol, join: seg.join });
			} else {
				out.push(seg);
			}
		}
	}
	if (!changed) return row;
	return out.length === 0 ? DECORATIVE_ROW : { segments: out };
}

/** Clip every row of `selection` to `[0, maxCol)`. */
export function clipSelection(selection: readonly SelectionRow[], maxCol: number): SelectionRow[] {
	return selection.map(row => clipSelectionRow(row, maxCol));
}

/** Append `source` rows shifted by `(rowOffset, colOffset, tableIdOffset)` into `target`; returns the next free `tableId`. */
export function appendSelection(
	target: SelectionRow[],
	source: readonly SelectionRow[],
	rowOffset: number,
	colOffset: number,
	tableIdOffset: number,
): number {
	let maxId = tableIdOffset - 1;
	for (const row of source) {
		const shifted = offsetSelectionRow(row, rowOffset, colOffset, tableIdOffset);
		for (const seg of shifted.segments) {
			if (seg.table && seg.table.tableId > maxId) maxId = seg.table.tableId;
		}
		target.push(shifted);
	}
	return maxId + 1;
}

/** Wrap styled text to `width` and produce parallel `SelectionRow` metadata shifted by `colOffset`. */
export function wrapWithSelection(
	text: string,
	width: number,
	colOffset = 0,
): { readonly rows: string[]; readonly selection: SelectionRow[] } {
	const { rows, breaks } = wrapWithBreaks(text, width);
	const selection: SelectionRow[] = [];
	for (let i = 0; i < rows.length; i++) {
		const end = trimmedEndCol(rows[i]!);
		const join = breaks[i] ?? "newline";
		if (end === 0) selection.push(join === "newline" ? BLANK_LINE_ROW : DECORATIVE_ROW);
		else selection.push({ segments: [{ startCol: colOffset, endCol: colOffset + end, join }] });
	}
	return { rows, selection };
}

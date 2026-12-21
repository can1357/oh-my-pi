/** Mouse gestures owned by the fullscreen transcript, never by the inline or native renderers. */
import type { MouseEvent } from "../driver/contract";
import { withImageGutter } from "../driver/images/viewport";
import { coveredCells } from "../driver/output/ansi";
import type { UiNode } from "../node";
import type { Theme } from "../theme/contract";
import { type SelectionJoin, selectionJoinText } from "./selection";
import type { SelectionMotion } from "./backend";
import {
	plainTranscriptText,
	styleTranscriptRanges,
	type TranscriptColumnRange,
	type TranscriptLine,
	transcriptLine,
} from "./transcript-cells";
import type { TranscriptDocument, TranscriptEntry } from "./transcript-document";
import { TranscriptWheel } from "./transcript-wheel";

interface PointerWindow {
	readonly doc: TranscriptDocument;
	readonly top: number;
	readonly width: number;
	readonly rows: number;
	/** Actual visible document rows, excluding padding, indicator and dock. */
	readonly content: number;
	readonly scrollbar: boolean;
}

interface PointerHost {
	available(): boolean;
	document(): TranscriptDocument;
	scroll(delta: number): void;
	scrollTo(offset: number): void;
	now(): number;
	wheelLines(): number;
	copyOnSelect(): boolean;
	copy?: (text: string) => void;
}

interface CellIdentity {
	readonly node: UiNode;
	readonly tableId: number;
	readonly rowIndex: number;
	readonly colIndex: number;
}

interface ResolvedTableCell extends CellIdentity {
	readonly topRow: number;
	readonly bottomRow: number;
	readonly cellStartCol: number;
	readonly cellEndCol: number;
}

interface ResolvedSegment {
	readonly startCol: number;
	readonly endCol: number;
	readonly join: SelectionJoin;
	readonly table?: ResolvedTableCell;
	readonly blank?: true;
}

interface ResolvedRow {
	readonly entry: TranscriptEntry;
	readonly docRow: number;
	readonly localRow: number;
	readonly raw: string;
	readonly segments: readonly ResolvedSegment[];
	readonly blank: boolean;
	readonly rawFallback: boolean;
}

/** A single position on a painted block row, independent of the window and of any nodes inserted above it. */
interface Endpoint {
	readonly node: UiNode;
	readonly row: number;
	readonly text: string;
	readonly col: number;
	readonly table?: CellIdentity;
}

/** One resolved selection unit (grapheme, logical word/URL, or logical row/cell), possibly spanning wrapped rows. */
interface UnitSpan {
	readonly start: Endpoint;
	readonly end: Endpoint;
}

interface ResolvedEndpoint {
	readonly docRow: number;
	readonly col: number;
	readonly table?: ResolvedTableCell;
}

type Unit = "cell" | "word" | "row";
interface Pointer {
	row: number;
	col: number;
}

let words: Intl.Segmenter | undefined;
// pi follows iTerm's path-like word joiners. Keep Intl word boundaries between adjacent scripts.
const JOINERS = "/-+\\~_.";
const URL_PATTERN = /\b(?:https?|ftp):\/\/[^\s<>"'`]+/g;
const URL_CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

function trimUrl(url: string): string {
	let end = url.length;
	while (end > 0) {
		const last = url[end - 1]!;
		if (/[.,;:!?'"]/.test(last)) {
			end--;
			continue;
		}
		const opener = URL_CLOSERS[last];
		if (opener === undefined) break;
		const body = url.slice(0, end);
		if (body.split(opener).length >= body.split(last).length) break;
		end--;
	}
	return url.slice(0, end);
}

function urlAt(text: string, offset: number): [number, number] | undefined {
	if (!text.includes("://")) return undefined;
	URL_PATTERN.lastIndex = 0;
	for (const match of text.matchAll(URL_PATTERN)) {
		const start = match.index;
		const trimmed = trimUrl(match[0]);
		if (!trimmed.includes("://") || trimmed.endsWith("://")) continue;
		const end = start + trimmed.length;
		if (offset >= start && offset < end) return [start, end];
	}
	return undefined;
}

function wordAt(text: string, offset: number): [number, number] {
	const url = urlAt(text, offset);
	if (url) return url;
	let start = 0;
	let end = 0;
	let previousWord = false;
	let previousJoiner = false;
	words ??= new Intl.Segmenter(undefined, { granularity: "word" });
	for (const part of words.segment(text)) {
		const joiner = part.segment.length === 1 && JOINERS.includes(part.segment);
		const word = !!part.isWordLike || joiner;
		if (!(previousWord && word && (previousJoiner || joiner))) {
			if (end > offset) break;
			start = part.index;
		}
		end = part.index + part.segment.length;
		previousWord = word;
		previousJoiner = joiner;
	}
	return [start, end];
}

function sameTable(a: CellIdentity | undefined, b: CellIdentity | undefined): boolean {
	return !!a && !!b && a.node === b.node && a.tableId === b.tableId;
}

function sameCell(a: CellIdentity | undefined, b: CellIdentity | undefined): boolean {
	return sameTable(a, b) && a!.rowIndex === b!.rowIndex && a!.colIndex === b!.colIndex;
}

function sameEndpoint(a: Endpoint, b: Endpoint): boolean {
	return (
		a.node === b.node &&
		a.row === b.row &&
		a.col === b.col &&
		a.text === b.text &&
		(a.table === b.table || sameCell(a.table, b.table))
	);
}

function sameSpan(a: UnitSpan, b: UnitSpan): boolean {
	return sameEndpoint(a.start, b.start) && sameEndpoint(a.end, b.end);
}

function cellIdentityOf(table: ResolvedTableCell | undefined): CellIdentity | undefined {
	if (!table) return undefined;
	return { node: table.node, tableId: table.tableId, rowIndex: table.rowIndex, colIndex: table.colIndex };
}

function resolveRow(doc: TranscriptDocument, docRow: number): ResolvedRow | undefined {
	const entry = doc.at(docRow);
	if (!entry) return undefined;
	const localRow = docRow - entry.top - entry.lead;
	if (localRow < 0) {
		return { entry, docRow, localRow, raw: "", segments: [], blank: true, rawFallback: false };
	}
	const raw = doc.line(docRow);
	const selection = doc.selection(entry.node);
	if (!selection) {
		const { cells } = transcriptLine(raw);
		const last = cells.at(-1);
		const width = last ? last.col + last.width : 0;
		return {
			entry,
			docRow,
			localRow,
			raw,
			segments: width > 0 ? [{ startCol: 0, endCol: width, join: "newline" }] : [],
			blank: width === 0,
			rawFallback: true,
		};
	}
	const meta = selection[localRow];
	if (!meta) {
		return { entry, docRow, localRow, raw, segments: [], blank: false, rawFallback: false };
	}
	const base = entry.top + entry.lead;
	const segments: ResolvedSegment[] = meta.segments.map(seg => ({
		startCol: seg.startCol,
		endCol: seg.endCol,
		join: seg.join,
		...(seg.blank ? { blank: true as const } : {}),
		...(seg.table
			? {
					table: {
						node: entry.node,
						tableId: seg.table.tableId,
						rowIndex: seg.table.rowIndex,
						colIndex: seg.table.colIndex,
						topRow: base + seg.table.topRow,
						bottomRow: base + seg.table.bottomRow,
						cellStartCol: seg.table.cellStartCol,
						cellEndCol: seg.table.cellEndCol,
					},
				}
			: {}),
	}));
	return { entry, docRow, localRow, raw, segments, blank: meta.blank === true, rawFallback: false };
}

function sliceLineText(line: TranscriptLine, startCol: number, endCol: number): string {
	if (endCol <= startCol) return "";
	const left = line.cells.find(cell => cell.col + cell.width > startCol);
	const right = line.cells.findLast(cell => cell.col < endCol);
	if (!left || !right || left.start >= right.end) return "";
	return line.text.slice(left.start, right.end);
}

/** Document row of an endpoint. Never copy unrelated text after a block is removed or reflowed. */
function resolveEndpoint(doc: TranscriptDocument, ep: Endpoint): ResolvedEndpoint | undefined {
	const entry = doc.entry(ep.node);
	if (!entry || ep.row < -entry.lead) return undefined;
	const docRow = entry.top + entry.lead + ep.row;
	if (doc.at(docRow) !== entry || !plainTranscriptText(doc.line(docRow)).startsWith(ep.text)) return undefined;
	let table: ResolvedTableCell | undefined;
	if (ep.table) {
		const resolved = resolveRow(doc, docRow);
		const seg = resolved?.segments.find(s => sameCell(s.table, ep.table));
		if (!seg?.table) return undefined;
		table = seg.table;
	}
	return { docRow, col: ep.col, table };
}

function compareResolved(a: ResolvedEndpoint, b: ResolvedEndpoint): number {
	if (a.table && b.table && sameTable(a.table, b.table)) {
		if (a.table.rowIndex !== b.table.rowIndex) return a.table.rowIndex - b.table.rowIndex;
		if (a.table.colIndex !== b.table.colIndex) return a.table.colIndex - b.table.colIndex;
	}
	if (a.docRow !== b.docRow) return a.docRow - b.docRow;
	return a.col - b.col;
}

function joinString(join: SelectionJoin): string {
	return selectionJoinText(join);
}

/**
 * Serialize one cell for multi-cell/multi-row TSV output so in-cell hard breaks
 * or tabs cannot split TSV records or shift columns. Single-cell copy bypasses this
 * and preserves explicit `\n` breaks.
 */
function serializeTsvCell(text: string): string {
	return text.replace(/[\r\n]+/g, " ").replace(/\t/g, " ");
}

interface ChainItem {
	readonly row: ResolvedRow;
	readonly seg: ResolvedSegment;
}

/** Walk backwards and forwards across soft wraps (`none` / `space` / whitespace) within the same block/cell. */
function logicalChain(doc: TranscriptDocument, startRow: ResolvedRow, startSeg: ResolvedSegment): ChainItem[] {
	const before: ChainItem[] = [];
	const table = startSeg.table;
	const node = startRow.entry.node;

	// Walk backwards while the preceding row soft-wraps into this one (collected in linear time).
	let curDocRow = startRow.docRow;
	while (curDocRow > 0) {
		if (table && curDocRow <= table.topRow) break;
		const prev = resolveRow(doc, curDocRow - 1);
		if (!prev || prev.entry.node !== node || prev.localRow < 0) break;
		if (!table && prev.segments.length === 0 && !prev.blank && !prev.rawFallback) {
			curDocRow--;
			continue;
		}
		let prevSeg: ResolvedSegment | undefined;
		if (table) {
			prevSeg = prev.segments.find(s => sameCell(s.table, table));
		} else if (prev.segments.length === 1 && !prev.segments[0]!.table) {
			prevSeg = prev.segments[0];
		}
		if (!prevSeg || prevSeg.join === "newline" || prevSeg.endCol <= prevSeg.startCol) break;
		before.push({ row: prev, seg: prevSeg });
		curDocRow--;
	}
	before.reverse();
	const items: ChainItem[] = [...before, { row: startRow, seg: startSeg }];

	// Walk forwards while the current row soft-wraps into the next one.
	let tail = items.at(-1)!;
	let nextDocRow = tail.row.docRow + 1;
	while (tail.seg.join !== "newline" && nextDocRow < doc.rows) {
		if (table && nextDocRow > table.bottomRow) break;
		const next = resolveRow(doc, nextDocRow);
		if (!next || next.entry.node !== node || next.localRow < 0) break;
		if (!table && next.segments.length === 0 && !next.blank && !next.rawFallback) {
			nextDocRow++;
			continue;
		}
		let nextSeg: ResolvedSegment | undefined;
		if (table) {
			nextSeg = next.segments.find(s => sameCell(s.table, table));
		} else if (next.segments.length === 1 && !next.segments[0]!.table) {
			nextSeg = next.segments[0];
		}
		if (!nextSeg || nextSeg.endCol <= nextSeg.startCol) break;
		tail = { row: next, seg: nextSeg };
		items.push(tail);
		nextDocRow = tail.row.docRow + 1;
	}
	return items;
}

interface SegmentHit {
	readonly row: ResolvedRow;
	readonly seg?: ResolvedSegment;
	readonly clampedCol: number;
	readonly insideText: boolean;
}

function findSegmentHit(
	doc: TranscriptDocument,
	docRow: number,
	col: number,
	lockCell?: ResolvedTableCell,
): SegmentHit | undefined {
	const row = resolveRow(doc, docRow);
	if (!row) return undefined;

	// When dragging inside a table cell, stay locked to that cell across its vertical span
	// (including its immediate borders/margins and adjacent horizontal separator) unless the
	// pointer enters another cell's interior.
	if (lockCell) {
		if (docRow >= lockCell.topRow && docRow <= lockCell.bottomRow) {
			const otherTarget = row.segments.find(s =>
				s.table
					? !sameCell(s.table, lockCell) && col >= s.table.cellStartCol && col < s.table.cellEndCol
					: col >= s.startCol && col < s.endCol,
			);
			if (!otherTarget && col >= lockCell.cellStartCol - 2 && col <= lockCell.cellEndCol + 1) {
				const lockedSeg = row.segments.find(s => sameCell(s.table, lockCell));
				if (lockedSeg) {
					const clampedCol = Math.max(lockedSeg.startCol, Math.min(lockedSeg.endCol, col));
					return {
						row,
						seg: lockedSeg,
						clampedCol,
						insideText: col >= lockedSeg.startCol && col < lockedSeg.endCol,
					};
				}
			}
		} else if (
			(docRow === lockCell.topRow - 1 || docRow === lockCell.bottomRow + 1) &&
			col >= lockCell.cellStartCol - 2 &&
			col <= lockCell.cellEndCol + 1
		) {
			let shouldClamp = false;
			if (row.segments.length === 0) {
				shouldClamp = !row.blank;
			} else if (
				!row.segments.some(
					s =>
						sameTable(s.table, lockCell) ||
						(s.table
							? col >= s.table.cellStartCol - 1 && col <= s.table.cellEndCol
							: col >= s.startCol && col < s.endCol),
				)
			) {
				const beyondRow = resolveRow(doc, docRow < lockCell.topRow ? docRow - 1 : docRow + 1);
				shouldClamp = beyondRow?.segments.some(s => sameTable(s.table, lockCell)) === true;
			}
			if (shouldClamp) {
				const edgeRow = resolveRow(doc, docRow < lockCell.topRow ? lockCell.topRow : lockCell.bottomRow);
				const lockedSeg = edgeRow?.segments.find(s => sameCell(s.table, lockCell));
				if (edgeRow && lockedSeg) {
					const edgeCol = docRow < lockCell.topRow ? lockedSeg.startCol : lockedSeg.endCol;
					return { row: edgeRow, seg: lockedSeg, clampedCol: edgeCol, insideText: false };
				}
			}
		}
	}

	if (row.segments.length === 0) {
		return { row, clampedCol: 0, insideText: false };
	}

	// Direct hit pass 1: exact content interior (table cell box or plain span).
	for (const seg of row.segments) {
		if (seg.table) {
			const t = seg.table;
			if (col >= t.cellStartCol && col < t.cellEndCol) {
				const clampedCol = Math.max(seg.startCol, Math.min(seg.endCol, col));
				return { row, seg, clampedCol, insideText: col >= seg.startCol && col < seg.endCol };
			}
		} else if (col >= seg.startCol && col < seg.endCol) {
			return { row, seg, clampedCol: col, insideText: true };
		}
	}

	// Direct hit pass 2: 1-cell outer padding adjacent to table cell boxes.
	for (const seg of row.segments) {
		if (!seg.table) continue;
		const t = seg.table;
		if (col === t.cellStartCol - 1) {
			return { row, seg, clampedCol: seg.startCol, insideText: false };
		}
		if (col === t.cellEndCol) {
			return { row, seg, clampedCol: seg.endCol, insideText: false };
		}
	}

	// Pointer landed on a border, column gap, or margin: snap to the nearest segment boundary.
	const segBoxStart = (seg: ResolvedSegment): number => (seg.table ? seg.table.cellStartCol : seg.startCol);
	const segBoxEnd = (seg: ResolvedSegment): number => (seg.table ? seg.table.cellEndCol : seg.endCol);
	const firstSeg = row.segments[0]!;
	if (col < segBoxStart(firstSeg)) {
		return { row, seg: firstSeg, clampedCol: firstSeg.startCol, insideText: false };
	}
	for (let i = 0; i < row.segments.length - 1; i++) {
		const cur = row.segments[i]!;
		const next = row.segments[i + 1]!;
		if (col < segBoxStart(next)) {
			return col - segBoxEnd(cur) <= segBoxStart(next) - col
				? { row, seg: cur, clampedCol: cur.endCol, insideText: false }
				: { row, seg: next, clampedCol: next.startCol, insideText: false };
		}
	}
	const lastSeg = row.segments.at(-1)!;
	return { row, seg: lastSeg, clampedCol: lastSeg.endCol, insideText: false };
}

function makeEndpoint(row: ResolvedRow, col: number, table?: ResolvedTableCell, text?: string): Endpoint {
	return {
		node: row.entry.node,
		row: row.localRow,
		text: text ?? plainTranscriptText(row.raw),
		col,
		...(table ? { table: cellIdentityOf(table) } : {}),
	};
}

function spanAt(view: PointerWindow, pointer: Pointer, unit: Unit, lockCell?: ResolvedTableCell): UnitSpan | undefined {
	if (view.content === 0) return undefined;
	const docRow = view.top + Math.max(0, Math.min(view.content - 1, pointer.row));
	const col = Math.max(0, Math.min(view.width - 1, pointer.col));
	const hitInfo = findSegmentHit(view.doc, docRow, col, lockCell);
	if (!hitInfo) return undefined;
	const { row, seg, clampedCol, insideText } = hitInfo;
	const line = transcriptLine(row.raw);

	if (!seg) {
		const ep = makeEndpoint(row, 0, undefined, line.text);
		return { start: ep, end: ep };
	}

	if (unit === "row") {
		if (seg.table) {
			// Triple-click inside a table cell selects the entire content of that cell (zero borders/adjacent columns).
			const table = seg.table;
			let firstItem: { row: ResolvedRow; seg: ResolvedSegment } | undefined;
			let lastItem: { row: ResolvedRow; seg: ResolvedSegment } | undefined;
			for (let r = table.topRow; r <= table.bottomRow; r++) {
				const resolved = resolveRow(view.doc, r);
				const cellSeg = resolved?.segments.find(s => sameCell(s.table, table));
				if (resolved && cellSeg && cellSeg.endCol > cellSeg.startCol) {
					firstItem ??= { row: resolved, seg: cellSeg };
					lastItem = { row: resolved, seg: cellSeg };
				}
			}
			if (firstItem && lastItem) {
				return {
					start: makeEndpoint(firstItem.row, firstItem.seg.startCol, firstItem.seg.table),
					end: makeEndpoint(lastItem.row, lastItem.seg.endCol, lastItem.seg.table),
				};
			}
			const ep = makeEndpoint(row, seg.startCol, seg.table, line.text);
			return { start: ep, end: ep };
		}
		if (!row.rawFallback && row.segments.length === 1) {
			// Triple-click on prose/code/list selects the entire logical line across soft wraps.
			const chain = logicalChain(view.doc, row, seg);
			const first = chain[0]!;
			const last = chain.at(-1)!;
			return {
				start: makeEndpoint(first.row, first.seg.startCol),
				end: makeEndpoint(last.row, last.seg.endCol),
			};
		}
		if (row.segments.some(s => s.table !== undefined)) {
			return {
				start: makeEndpoint(row, seg.startCol, undefined, line.text),
				end: makeEndpoint(row, seg.endCol, undefined, line.text),
			};
		}
		const firstSeg = row.segments[0]!;
		const lastSeg = row.segments.at(-1)!;
		return {
			start: makeEndpoint(row, firstSeg.startCol, undefined, line.text),
			end: makeEndpoint(row, lastSeg.endCol, undefined, line.text),
		};
	}

	if (unit === "word" && insideText) {
		const chain =
			seg.table || (!row.rawFallback && row.segments.length === 1)
				? logicalChain(view.doc, row, seg)
				: [{ row, seg }];
		interface MappedCell {
			readonly row: ResolvedRow;
			readonly rowText: string;
			readonly table?: ResolvedTableCell;
			readonly col: number;
			readonly width: number;
			readonly utfStart: number;
			readonly utfEnd: number;
		}
		let logicalText = "";
		const mapped: MappedCell[] = [];
		let clickOffset: number | undefined;
		for (let i = 0; i < chain.length; i++) {
			const item = chain[i]!;
			const itemLine = item.row.docRow === row.docRow ? line : transcriptLine(item.row.raw);
			for (const cell of itemLine.cells) {
				if (cell.col + cell.width <= item.seg.startCol || cell.col >= item.seg.endCol) continue;
				const utfStart = logicalText.length;
				logicalText += itemLine.text.slice(cell.start, cell.end);
				const utfEnd = logicalText.length;
				mapped.push({
					row: item.row,
					rowText: itemLine.text,
					table: item.seg.table,
					col: cell.col,
					width: cell.width,
					utfStart,
					utfEnd,
				});
				if (
					clickOffset === undefined &&
					item.row.docRow === row.docRow &&
					clampedCol >= cell.col &&
					clampedCol < cell.col + cell.width
				) {
					clickOffset = utfStart;
				}
			}
			if (i < chain.length - 1 && item.seg.join !== "newline") logicalText += joinString(item.seg.join);
		}
		if (clickOffset !== undefined && mapped.length > 0) {
			const [firstOffset, afterOffset] = wordAt(logicalText, clickOffset);
			const left = mapped.find(cell => cell.utfEnd > firstOffset);
			const right = mapped.findLast(cell => cell.utfStart < afterOffset);
			if (left && right) {
				return {
					start: makeEndpoint(left.row, left.col, left.table, left.rowText),
					end: makeEndpoint(right.row, right.col + right.width, right.table, right.rowText),
				};
			}
		}
	}

	// Single grapheme cell (or clamped boundary outside text).
	if (insideText) {
		const hit = line.cells.find(
			cell => cell.col + cell.width > clampedCol && cell.col >= seg.startCol && cell.col < seg.endCol,
		);
		if (hit) {
			return {
				start: makeEndpoint(row, hit.col, seg.table, line.text),
				end: makeEndpoint(row, Math.min(seg.endCol, hit.col + hit.width), seg.table, line.text),
			};
		}
	}
	const ep = makeEndpoint(row, clampedCol, seg.table, line.text);
	return { start: ep, end: ep };
}

interface SelectionBounds {
	readonly first: ResolvedEndpoint;
	readonly last: ResolvedEndpoint;
}

interface SelectionPiece {
	readonly text: string;
	readonly join: SelectionJoin;
	readonly blank: boolean;
	readonly lead: boolean;
}

interface CollectedSelection {
	readonly highlights: Map<number, TranscriptColumnRange[]>;
	readonly text: string;
}

function addHighlight(map: Map<number, TranscriptColumnRange[]>, docRow: number, start: number, end: number): void {
	if (end <= start) return;
	let list = map.get(docRow);
	if (!list) {
		list = [];
		map.set(docRow, list);
	}
	list.push({ start, end });
}

interface ExtractedCell {
	readonly text: string;
	readonly matched: boolean;
}

function extractCellSelection(
	doc: TranscriptDocument,
	cell: ResolvedTableCell,
	startDocRow: number,
	startCol: number,
	endDocRow: number,
	endCol: number,
	highlights: Map<number, TranscriptColumnRange[]>,
	needText: boolean,
	visibleStart?: number,
	visibleEnd?: number,
	preserveTrailingBreak = false,
): ExtractedCell {
	let rowStart = Math.max(cell.topRow, startDocRow);
	let rowEnd = Math.min(cell.bottomRow, endDocRow);
	if (!needText) {
		if (visibleStart !== undefined) rowStart = Math.max(rowStart, visibleStart);
		if (visibleEnd !== undefined) rowEnd = Math.min(rowEnd, visibleEnd);
	}
	if (rowStart > rowEnd) return { text: "", matched: false };

	let out = "";
	let matched = false;
	let pendingJoin: SelectionJoin | undefined;
	let pendingBlanks = 0;
	for (let r = rowStart; r <= rowEnd; r++) {
		const resolved = resolveRow(doc, r);
		const seg = resolved?.segments.find(s => sameCell(s.table, cell));
		if (!resolved || !seg) continue;
		if (seg.endCol <= seg.startCol) {
			if (needText && seg.blank && matched) {
				pendingBlanks++;
				pendingJoin ??= seg.join;
			}
			continue;
		}
		const s = r === startDocRow ? Math.max(seg.startCol, startCol) : seg.startCol;
		const e = r === endDocRow ? Math.min(seg.endCol, endCol) : seg.endCol;
		if (e <= s) {
			if (
				preserveTrailingBreak &&
				needText &&
				matched &&
				r === endDocRow &&
				r > startDocRow &&
				pendingJoin === "newline"
			) {
				out += "\n";
				if (pendingBlanks > 0) out += "\n".repeat(pendingBlanks);
				pendingJoin = undefined;
				pendingBlanks = 0;
			}
			continue;
		}
		matched = true;
		addHighlight(highlights, r, s, e);
		if (needText) {
			const piece = sliceLineText(transcriptLine(resolved.raw), s, e);
			if (pendingJoin !== undefined) out += joinString(pendingJoin);
			if (pendingBlanks > 0) {
				out += "\n".repeat(pendingBlanks);
				pendingBlanks = 0;
			}
			out += piece;
			pendingJoin = seg.join;
		}
	}
	return { text: out, matched };
}

function collectTableRow(
	doc: TranscriptDocument,
	cells: readonly ResolvedSegment[],
	first: ResolvedEndpoint,
	last: ResolvedEndpoint,
	highlights: Map<number, TranscriptColumnRange[]>,
	needText: boolean,
	pieces: SelectionPiece[],
	visibleStart?: number,
	visibleEnd?: number,
): void {
	const extractedCells: { text: string; matched: boolean; trimIfUnmatched: boolean }[] = [];
	let rowHasBoundary = false;
	let rowMatched = false;
	for (const seg of cells) {
		const cell = seg.table;
		if (!cell) continue;
		const sameFirstTable = first.table !== undefined && sameTable(first.table, cell);
		const sameLastTable = last.table !== undefined && sameTable(last.table, cell);
		if (sameFirstTable) {
			if (
				cell.rowIndex < first.table!.rowIndex ||
				(cell.rowIndex === first.table!.rowIndex && cell.colIndex < first.table!.colIndex)
			)
				continue;
		} else if (cell.bottomRow < first.docRow || (cell.bottomRow === first.docRow && cell.cellEndCol <= first.col)) {
			continue;
		}
		if (sameLastTable) {
			if (
				cell.rowIndex > last.table!.rowIndex ||
				(cell.rowIndex === last.table!.rowIndex && cell.colIndex > last.table!.colIndex)
			)
				continue;
		} else if (cell.topRow > last.docRow || (cell.topRow === last.docRow && cell.cellStartCol >= last.col)) {
			continue;
		}

		const isFirstCell = first.table !== undefined && sameCell(first.table, cell);
		const isLastCell = last.table !== undefined && sameCell(last.table, cell);

		let startDocRow = cell.topRow;
		let startCol = cell.cellStartCol;
		if (isFirstCell) {
			startDocRow = first.docRow;
			startCol = first.col;
		} else if (!sameFirstTable && first.docRow >= cell.topRow) {
			if (first.col >= cell.cellEndCol) {
				startDocRow = first.docRow + 1;
				startCol = cell.cellStartCol;
			} else {
				startDocRow = first.docRow;
				startCol = Math.max(cell.cellStartCol, first.col);
			}
		}

		let endDocRow = cell.bottomRow;
		let endCol = cell.cellEndCol;
		if (isLastCell) {
			endDocRow = last.docRow;
			endCol = last.col;
		} else if (!sameLastTable && last.docRow <= cell.bottomRow) {
			if (last.col <= cell.cellStartCol) {
				endDocRow = last.docRow - 1;
				endCol = cell.cellEndCol;
			} else {
				endDocRow = last.docRow;
				endCol = Math.min(cell.cellEndCol, last.col);
			}
		}

		if (startDocRow > endDocRow) continue;

		const externallyClipped =
			(!sameFirstTable && (startDocRow > cell.topRow || startCol > cell.cellStartCol)) ||
			(!sameLastTable && (endDocRow < cell.bottomRow || endCol < cell.cellEndCol));
		const trimIfUnmatched = isFirstCell || isLastCell || externallyClipped;
		if (trimIfUnmatched) rowHasBoundary = true;

		const extracted = extractCellSelection(
			doc,
			cell,
			startDocRow,
			startCol,
			endDocRow,
			endCol,
			highlights,
			needText,
			visibleStart,
			visibleEnd,
		);
		if (extracted.matched) rowMatched = true;
		if ((isFirstCell || isLastCell) && !extracted.matched) continue;
		if (needText) {
			extractedCells.push({ text: extracted.text, matched: extracted.matched, trimIfUnmatched });
		}
	}
	if (needText && extractedCells.length > 0 && (rowMatched || !rowHasBoundary)) {
		let start = 0;
		let end = extractedCells.length;
		while (start < end && extractedCells[start]!.trimIfUnmatched && !extractedCells[start]!.matched) start++;
		while (end > start && extractedCells[end - 1]!.trimIfUnmatched && !extractedCells[end - 1]!.matched) end--;
		if (start < end) {
			const cellTexts = extractedCells.slice(start, end).map(c => serializeTsvCell(c.text));
			const prev = pieces.at(-1);
			if (prev && prev.join !== "newline") {
				pieces[pieces.length - 1] = { ...prev, join: "newline" };
			}
			pieces.push({ text: cellTexts.join("\t"), join: "newline", blank: false, lead: false });
		}
	}
}

function collectNonTableSegments(
	row: ResolvedRow,
	segments: readonly ResolvedSegment[],
	docRow: number,
	first: ResolvedEndpoint,
	last: ResolvedEndpoint,
	highlights: Map<number, TranscriptColumnRange[]>,
	needText: boolean,
	pieces: SelectionPiece[],
): void {
	const line = needText ? transcriptLine(row.raw) : undefined;
	let rowText = "";
	let lastJoin: SelectionJoin = "newline";
	let hasSegment = false;
	for (const seg of segments) {
		const s = docRow === first.docRow ? Math.max(seg.startCol, first.col) : seg.startCol;
		const e = docRow === last.docRow ? Math.min(seg.endCol, last.col) : seg.endCol;
		if (e <= s) continue;
		addHighlight(highlights, docRow, s, e);
		if (needText && line) {
			let chunk = sliceLineText(line, s, e);
			if (row.rawFallback) chunk = chunk.trimEnd();
			if (hasSegment && rowText.length > 0 && chunk.length > 0) rowText += " ";
			rowText += chunk;
		}
		lastJoin = seg.join;
		hasSegment = true;
	}
	if (needText) {
		if (hasSegment) {
			pieces.push({
				text: rowText,
				join: row.segments.length > 1 ? "newline" : lastJoin,
				blank: false,
				lead: false,
			});
		} else if (
			!last.table &&
			docRow === last.docRow &&
			docRow > first.docRow &&
			pieces.length > 0 &&
			pieces.at(-1)!.join === "newline" &&
			row.segments.every(seg => !seg.table) &&
			segments.some(seg => seg.endCol > seg.startCol && last.col <= seg.startCol)
		) {
			// Caret sits at the start of this nonempty row after a hard break: preserve that trailing newline.
			pieces.push({ text: "", join: "newline", blank: false, lead: false });
		}
	}
}

function collectSelection(
	doc: TranscriptDocument,
	bounds: SelectionBounds,
	needText: boolean,
	visibleStart?: number,
	visibleEnd?: number,
): CollectedSelection {
	const highlights = new Map<number, TranscriptColumnRange[]>();
	const { first, last } = bounds;

	// Fast path: selection strictly within a single table cell.
	if (first.table && last.table && sameCell(first.table, last.table)) {
		const { text } = extractCellSelection(
			doc,
			first.table,
			first.docRow,
			first.col,
			last.docRow,
			last.col,
			highlights,
			needText,
			visibleStart,
			visibleEnd,
			true,
		);
		return { highlights, text };
	}

	const singleTable = first.table && last.table && sameTable(first.table, last.table) ? first.table : undefined;
	const minDocRow = first.table ? Math.min(first.docRow, first.table.topRow) : first.docRow;
	const maxDocRow = last.table ? Math.max(last.docRow, last.table.bottomRow) : last.docRow;
	const scanStart = needText || visibleStart === undefined ? minDocRow : Math.max(minDocRow, visibleStart);
	const scanEnd = needText || visibleEnd === undefined ? maxDocRow : Math.min(maxDocRow, visibleEnd);
	const pieces: SelectionPiece[] = [];
	const seenTableRows = new Map<UiNode, Set<string>>();
	const markTableRowSeen = (cell: ResolvedTableCell): boolean => {
		let seen = seenTableRows.get(cell.node);
		if (!seen) {
			seen = new Set<string>();
			seenTableRows.set(cell.node, seen);
		}
		const key = `${cell.tableId}:${cell.rowIndex}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	};

	for (let docRow = scanStart; docRow <= scanEnd; docRow++) {
		const row = resolveRow(doc, docRow);
		if (!row) continue;

		// Selection bounded to one table: isolate strictly to that table's cells and advance by its bottomRow.
		if (singleTable) {
			const targetCells = row.segments.filter(seg => seg.table !== undefined && sameTable(singleTable, seg.table));
			if (targetCells.length === 0) continue;
			collectTableRow(doc, targetCells, first, last, highlights, needText, pieces, visibleStart, visibleEnd);
			docRow = targetCells[0]!.table!.bottomRow;
			continue;
		}

		// Decorative or blank row: skip decorative, emit real blank lines within the range.
		if (row.segments.length === 0) {
			if (docRow < first.docRow || docRow > last.docRow) continue;
			if (needText && row.blank) {
				pieces.push({ text: "", join: "newline", blank: true, lead: row.localRow < 0 });
			}
			continue;
		}

		// Pure single-table logical row: group all visual rows of this logical row and emit TSV columns.
		const firstTable = row.segments[0]!.table;
		const isPureSingleTable =
			firstTable !== undefined &&
			row.segments.every(seg => seg.table !== undefined && sameTable(firstTable, seg.table));
		if (isPureSingleTable) {
			if (markTableRowSeen(firstTable)) {
				collectTableRow(doc, row.segments, first, last, highlights, needText, pieces, visibleStart, visibleEnd);
			}
			continue;
		}

		// Pure non-table content row.
		if (!row.segments.some(seg => seg.table !== undefined)) {
			if (docRow < first.docRow || docRow > last.docRow) continue;
			collectNonTableSegments(row, row.segments, docRow, first, last, highlights, needText, pieces);
			continue;
		}

		// Mixed row (`<row>` with side-by-side tables or text + table): group left-to-right by segment ownership.
		let idx = 0;
		while (idx < row.segments.length) {
			const seg = row.segments[idx]!;
			if (seg.table) {
				const groupTable = seg.table;
				const groupCells: ResolvedSegment[] = [seg];
				idx++;
				while (idx < row.segments.length) {
					const nextSeg = row.segments[idx]!;
					if (!nextSeg.table || !sameTable(groupTable, nextSeg.table)) break;
					groupCells.push(nextSeg);
					idx++;
				}
				const sameFirstGroup = first.table !== undefined && sameTable(first.table, groupTable);
				const groupEntersOnDocRow =
					sameFirstGroup ||
					first.docRow < docRow ||
					(first.docRow === docRow && groupCells.some(c => first.col < c.table!.cellEndCol));
				if (groupEntersOnDocRow && markTableRowSeen(groupTable)) {
					collectTableRow(doc, groupCells, first, last, highlights, needText, pieces, visibleStart, visibleEnd);
				}
			} else {
				const groupSegs: ResolvedSegment[] = [seg];
				idx++;
				while (idx < row.segments.length && !row.segments[idx]!.table) {
					groupSegs.push(row.segments[idx]!);
					idx++;
				}
				if (docRow >= first.docRow && docRow <= last.docRow) {
					collectNonTableSegments(row, groupSegs, docRow, first, last, highlights, needText, pieces);
				}
			}
		}
	}

	if (!needText) return { highlights, text: "" };

	let startIdx = 0;
	let endIdx = pieces.length;
	while (startIdx < endIdx && pieces[startIdx]!.blank) startIdx++;
	while (endIdx > startIdx && pieces[endIdx - 1]!.blank && pieces[endIdx - 1]!.lead) endIdx--;
	let out = "";
	for (let i = startIdx; i < endIdx; i++) {
		if (i > startIdx) out += joinString(pieces[i - 1]!.join);
		out += pieces[i]!.text;
	}
	return { highlights, text: out };
}

function thumb(view: PointerWindow): { start: number; size: number; travel: number; max: number } {
	const max = view.doc.rows - view.rows;
	// Leave at least one travel cell when a track of two or more rows overflows.
	const size = Math.max(1, Math.min(view.rows - 1, Math.round((view.rows * view.rows) / view.doc.rows)));
	const travel = view.rows - size;
	return { start: Math.round((view.top / max) * travel), size, travel, max };
}

const inverse = (text: string): string => `\x1b[7m${text}\x1b[27m`;

export class TranscriptPointer {
	readonly #wheel = new TranscriptWheel();
	#view?: PointerWindow;
	#origin?: UnitSpan;
	#focus?: UnitSpan;
	#unit: Unit = "cell";
	#active = false;
	#press?: Pointer;
	#lastClick?: {
		readonly pointer: Pointer;
		readonly cell: UnitSpan;
		readonly word?: UnitSpan;
		readonly time: number;
		readonly count: number;
		readonly top: number;
		readonly width: number;
	};
	#grab?: number;
	#thumbRow = 0;
	#preferredColumn: number | undefined;
	#edge?: Pointer;
	#timer?: Timer;

	constructor(readonly host: PointerHost) {}

	update(view: PointerWindow, rows: string[], theme: Theme): void {
		const previous = this.#view;
		if (previous && previous.width !== view.width) this.reset();
		this.#view = view;
		if (!view.scrollbar) this.#grab = undefined;
		if (this.#edge && previous?.top !== view.top) this.#extend(this.#edge);
		const bounds = this.#bounds();
		if (bounds && view.content > 0) {
			const visibleStart = view.top;
			const visibleEnd = view.top + view.content - 1;
			const { highlights } = collectSelection(view.doc, bounds, false, visibleStart, visibleEnd);
			for (const [docRow, ranges] of highlights) {
				if (docRow < visibleStart || docRow > visibleEnd) continue;
				const y = docRow - view.top;
				rows[y] = styleTranscriptRanges(rows[y]!, ranges, inverse);
			}
		}
		if (!view.scrollbar) return;
		const { start, size } = thumb(view);
		const track = theme.fg("dim", "│");
		const handle = theme.fg(this.#grab === undefined ? "muted" : "accent", this.#grab === undefined ? "┃" : "█");
		for (let y = 0; y < view.rows; y++) {
			// Padding a continuation row would overwrite cells occupied by the scaled heading above.
			if (coveredCells(rows, y) > 0) continue;
			rows[y] = withImageGutter(rows[y]!, view.width, y >= start && y < start + size ? handle : track);
		}
	}

	reset(): void {
		this.#stopEdge();
		this.#wheel.reset();
		this.#origin = this.#focus = this.#press = this.#grab = this.#lastClick = undefined;
		this.#active = false;
		this.#preferredColumn = undefined;
	}

	/** Losing focus or mouse reporting cannot leave a drag waiting for a release that will never come. */
	blur(): boolean {
		const changed = (!!this.#press && this.#active) || this.#grab !== undefined;
		if (this.#press || this.#grab !== undefined) this.reset();
		this.#lastClick = undefined;
		this.#wheel.reset();
		return changed;
	}

	#bounds(doc = this.#view?.doc): SelectionBounds | undefined {
		if (!doc || !this.#origin || !this.#focus) return undefined;
		const oStart = resolveEndpoint(doc, this.#origin.start);
		const oEnd = resolveEndpoint(doc, this.#origin.end);
		const fStart = resolveEndpoint(doc, this.#focus.start);
		const fEnd = resolveEndpoint(doc, this.#focus.end);
		if (!oStart || !oEnd || !fStart || !fEnd) {
			this.reset();
			return undefined;
		}
		if (!this.#active) return undefined;
		const first = compareResolved(oStart, fStart) <= 0 ? oStart : fStart;
		const last = compareResolved(oEnd, fEnd) >= 0 ? oEnd : fEnd;
		return compareResolved(first, last) < 0 ? { first, last } : undefined;
	}

	copy(): boolean {
		if (!this.#active || !this.host.copy || !this.host.available()) return false;
		const doc = this.host.document();
		const bounds = this.#bounds(doc);
		if (!bounds) return false;
		const { text } = collectSelection(doc, bounds, true);
		if (!text) return false;
		this.host.copy(text);
		return true;
	}

	/** Keyboard selection moves the active end, never the fixed anchor (even after crossing it). */
	adjust(motion: SelectionMotion): boolean {
		if (!this.#active || !this.host.available()) return false;
		const doc = this.host.document();
		if (!this.#bounds(doc)) return false;
		if (motion === "clear") {
			this.reset();
			return true;
		}
		this.#stopEdge();
		this.#press = this.#lastClick = undefined;
		const view = this.#view!;
		const origin = this.#origin!;
		const focus = this.#focus!;
		const oStart = resolveEndpoint(doc, origin.start)!;
		const fStart = resolveEndpoint(doc, focus.start)!;
		const reversed = compareResolved(fStart, oStart) < 0;
		const anchorEp = reversed ? origin.end : origin.start;
		const caretEp = reversed ? focus.start : focus.end;
		const resolvedAnchor = resolveEndpoint(doc, anchorEp)!;
		const resolvedCaret = resolveEndpoint(doc, caretEp)!;
		let docRow = resolvedCaret.docRow;
		let caret = resolvedCaret.col;
		let resolvedRow = resolveRow(doc, docRow)!;
		let line = transcriptLine(resolvedRow.raw);
		const isDecorative = (r: ResolvedRow): boolean => !r.rawFallback && r.segments.length === 0 && !r.blank;
		const rowBounds = (r: ResolvedRow, table?: CellIdentity): { start: number; end: number } => {
			if (table) {
				const seg = r.segments.find(s => sameCell(s.table, table));
				if (seg) return { start: seg.startCol, end: seg.endCol };
			}
			if (r.segments.length > 0) {
				const firstSeg = r.segments.find(s => s.endCol > s.startCol) ?? r.segments[0]!;
				const lastSeg = r.segments.findLast(s => s.endCol > s.startCol) ?? r.segments.at(-1)!;
				return { start: firstSeg.startCol, end: lastSeg.endCol };
			}
			if (!r.rawFallback) return { start: 0, end: 0 };
			const tail = transcriptLine(r.raw).cells.at(-1);
			return { start: 0, end: tail ? tail.col + tail.width : 0 };
		};
		const stepRow = (from: number, delta: -1 | 1): ResolvedRow | undefined => {
			for (let r = from + delta; r >= 0 && r < doc.rows; r += delta) {
				const candidate = resolveRow(doc, r);
				if (candidate && !isDecorative(candidate)) return candidate;
			}
			return undefined;
		};
		const cellContentEdge = (
			cell: ResolvedTableCell,
			edge: "start" | "end",
		): { row: ResolvedRow; seg: ResolvedSegment; col: number } | undefined => {
			const startR = edge === "start" ? cell.topRow : cell.bottomRow;
			const endR = edge === "start" ? cell.bottomRow : cell.topRow;
			const step = edge === "start" ? 1 : -1;
			let fallback: { row: ResolvedRow; seg: ResolvedSegment; col: number } | undefined;
			for (let r = startR; step > 0 ? r <= endR : r >= endR; r += step) {
				const candidate = resolveRow(doc, r);
				const seg = candidate?.segments.find(s => sameCell(s.table, cell));
				if (!candidate || !seg) continue;
				const col = edge === "start" ? seg.startCol : seg.endCol;
				fallback ??= { row: candidate, seg, col };
				if (seg.endCol > seg.startCol) return { row: candidate, seg, col };
			}
			return fallback;
		};
		const isAnchorOnMixedTableSpan = (cell: ResolvedTableCell): boolean =>
			!sameTable(resolvedAnchor.table, cell) &&
			resolvedAnchor.docRow >= cell.topRow &&
			resolvedAnchor.docRow <= cell.bottomRow;
		const hasMixedSiblingOnSpan = (cell: ResolvedTableCell): boolean => {
			for (let r = cell.topRow; r <= cell.bottomRow; r++) {
				const row = resolveRow(doc, r);
				if (row?.segments.some(s => !sameTable(s.table, cell))) return true;
			}
			return false;
		};
		const hasSelectedRowsBeyond = (cell: ResolvedTableCell, fromDocRow: number, delta: -1 | 1): boolean => {
			const startR = delta > 0 ? fromDocRow + 1 : cell.topRow;
			const endR = delta > 0 ? cell.bottomRow : fromDocRow - 1;
			for (let r = startR; r <= endR; r++) {
				const row = resolveRow(doc, r);
				if (
					row?.segments.some(
						s =>
							s.table !== undefined &&
							sameTable(s.table, cell) &&
							s.table.rowIndex === cell.rowIndex &&
							(delta > 0 ? s.table.colIndex < cell.colIndex : s.table.colIndex > cell.colIndex) &&
							s.endCol > s.startCol,
					)
				) {
					return true;
				}
			}
			return false;
		};
		const hasNonAnchorSiblingOnExitSpan = (cell: ResolvedTableCell, fromRow: ResolvedRow, delta: -1 | 1): boolean => {
			const anchorTable = resolvedAnchor.table;
			const isNonAnchorSibling = (s: ResolvedSegment): boolean =>
				!sameTable(s.table, cell) &&
				(!s.table ||
					!anchorTable ||
					!sameTable(s.table, anchorTable) ||
					(delta > 0 ? s.table.rowIndex > anchorTable.rowIndex : s.table.rowIndex < anchorTable.rowIndex));
			if (delta > 0) {
				const lastIdx = fromRow.segments.findLastIndex(s => sameTable(s.table, cell));
				if (lastIdx >= 0) {
					for (let i = lastIdx + 1; i < fromRow.segments.length; i++) {
						if (isNonAnchorSibling(fromRow.segments[i]!)) return true;
					}
				}
			} else {
				const firstIdx = fromRow.segments.findIndex(s => sameTable(s.table, cell));
				for (let i = 0; i < firstIdx; i++) {
					if (isNonAnchorSibling(fromRow.segments[i]!)) return true;
				}
			}
			const startR = delta > 0 ? fromRow.docRow + 1 : cell.topRow;
			const endR = delta > 0 ? cell.bottomRow : fromRow.docRow - 1;
			for (let r = startR; r <= endR; r++) {
				const row = resolveRow(doc, r);
				if (row?.segments.some(isNonAnchorSibling)) return true;
			}
			return false;
		};
		const findSegmentEntryOnRow = (
			candidate: ResolvedRow,
			startIndex: number,
			delta: -1 | 1,
			skip: (seg: ResolvedSegment) => boolean,
		): { row: ResolvedRow; seg: ResolvedSegment; col: number } | undefined => {
			const edge = delta > 0 ? "start" : "end";
			for (let i = startIndex; i >= 0 && i < candidate.segments.length; i += delta) {
				const seg = candidate.segments[i]!;
				if (skip(seg)) continue;
				if (seg.table) {
					const canUseCellEdge =
						!isAnchorOnMixedTableSpan(seg.table) &&
						(delta > 0 ? seg.table.topRow === candidate.docRow : seg.table.bottomRow === candidate.docRow);
					if (canUseCellEdge) {
						const cellEdge = cellContentEdge(seg.table, edge);
						if (cellEdge) return cellEdge;
					} else if (seg.endCol > seg.startCol) {
						return { row: candidate, seg, col: delta > 0 ? seg.startCol : seg.endCol };
					}
					continue;
				}
				return { row: candidate, seg, col: delta > 0 ? seg.startCol : seg.endCol };
			}
			return undefined;
		};
		const enterSegmentOnRow = (
			candidate: ResolvedRow,
			startIndex: number,
			delta: -1 | 1,
			skip: (seg: ResolvedSegment) => boolean,
		): ResolvedSegment | undefined => {
			const entry = findSegmentEntryOnRow(candidate, startIndex, delta, skip);
			if (!entry) return undefined;
			docRow = entry.row.docRow;
			resolvedRow = entry.row;
			line = transcriptLine(resolvedRow.raw);
			caret = entry.col;
			return entry.seg;
		};
		const skipOnRowStep = (seg: ResolvedSegment, fromRow: number, delta: -1 | 1): boolean => {
			if (!seg.table) return false;
			const extending = (!reversed && delta > 0) || (reversed && delta < 0);
			if (extending) {
				if (
					resolvedAnchor.table &&
					!sameTable(resolvedCaret.table, resolvedAnchor.table) &&
					sameTable(seg.table, resolvedAnchor.table) &&
					seg.table.rowIndex === resolvedAnchor.table.rowIndex
				) {
					return true;
				}
				if (
					!sameTable(seg.table, resolvedCaret.table) &&
					seg.table.topRow <= fromRow &&
					fromRow <= seg.table.bottomRow &&
					(delta > 0
						? seg.table.cellEndCol <= resolvedCaret.col &&
							(resolvedAnchor.docRow < resolvedCaret.docRow ||
								(resolvedAnchor.docRow === resolvedCaret.docRow && resolvedAnchor.col < seg.table.cellEndCol))
						: seg.table.cellStartCol >= resolvedCaret.col &&
							(resolvedAnchor.docRow > resolvedCaret.docRow ||
								(resolvedAnchor.docRow === resolvedCaret.docRow &&
									resolvedAnchor.col > seg.table.cellStartCol)))
				) {
					return true;
				}
				if (
					!sameTable(resolvedAnchor.table, resolvedCaret.table) &&
					!sameTable(seg.table, resolvedCaret.table) &&
					(delta > 0
						? seg.table.topRow <= resolvedCaret.docRow - 1 &&
							(resolvedAnchor.docRow < resolvedCaret.docRow - 1 ||
								(resolvedAnchor.docRow === resolvedCaret.docRow - 1 &&
									resolvedAnchor.col < seg.table.cellEndCol))
						: seg.table.bottomRow >= resolvedCaret.docRow + 1 &&
							(resolvedAnchor.docRow > resolvedCaret.docRow + 1 ||
								(resolvedAnchor.docRow === resolvedCaret.docRow + 1 &&
									resolvedAnchor.col > seg.table.cellStartCol)))
				) {
					return true;
				}
			}
			return (
				!!resolvedCaret.table &&
				sameTable(seg.table, resolvedCaret.table) &&
				seg.table.rowIndex === resolvedCaret.table.rowIndex &&
				(delta > 0
					? seg.table.colIndex < resolvedCaret.table.colIndex
					: seg.table.colIndex > resolvedCaret.table.colIndex)
			);
		};
		const findSkippedBoundarySeg = (
			row: ResolvedRow,
			startIndex: number,
			delta: -1 | 1,
			fromRow: number,
		): ResolvedSegment | undefined => {
			let boundary: ResolvedSegment | undefined;
			for (let i = startIndex; i >= 0 && i < row.segments.length; i += delta) {
				const seg = row.segments[i]!;
				if (
					seg.table !== undefined &&
					!sameTable(seg.table, resolvedAnchor.table) &&
					!sameTable(seg.table, resolvedCaret.table) &&
					skipOnRowStep(seg, fromRow, delta)
				) {
					boundary = seg;
				}
			}
			return boundary;
		};
		const landSkippedBoundary = (
			skippedBoundary: { row: ResolvedRow; seg: ResolvedSegment },
			delta: -1 | 1,
		): ResolvedSegment => {
			const curCell = resolvedCaret.table;
			const clipsCaretTable =
				curCell !== undefined &&
				(delta > 0
					? skippedBoundary.row.docRow < curCell.bottomRow ||
						(skippedBoundary.row.docRow === curCell.bottomRow &&
							skippedBoundary.seg.endCol <= curCell.cellStartCol)
					: skippedBoundary.row.docRow > curCell.topRow ||
						(skippedBoundary.row.docRow === curCell.topRow &&
							skippedBoundary.seg.startCol >= curCell.cellEndCol));
			if (clipsCaretTable) {
				const edgeRow = resolveRow(doc, delta > 0 ? curCell.bottomRow : curCell.topRow);
				const edgeSeg =
					delta > 0
						? edgeRow?.segments.findLast(s => sameTable(s.table, curCell))
						: edgeRow?.segments.find(s => sameTable(s.table, curCell));
				if (edgeRow && edgeSeg) {
					docRow = edgeRow.docRow;
					resolvedRow = edgeRow;
					line = transcriptLine(resolvedRow.raw);
					caret = delta > 0 ? edgeSeg.endCol : edgeSeg.startCol;
					return edgeSeg;
				}
			}
			docRow = skippedBoundary.row.docRow;
			resolvedRow = skippedBoundary.row;
			line = transcriptLine(resolvedRow.raw);
			caret = delta > 0 ? skippedBoundary.seg.endCol : skippedBoundary.seg.startCol;
			return skippedBoundary.seg;
		};
		const enterAdjacentRow = (
			fromRow: number,
			delta: -1 | 1,
		): { moved: boolean; seg: ResolvedSegment | undefined } => {
			const extending = (!reversed && delta > 0) || (reversed && delta < 0);
			let skippedBoundary: { row: ResolvedRow; seg: ResolvedSegment } | undefined;
			let cursor = fromRow;
			while (true) {
				const candidate = stepRow(cursor, delta);
				if (!candidate) {
					if (extending && skippedBoundary) {
						return { moved: true, seg: landSkippedBoundary(skippedBoundary, delta) };
					}
					return { moved: false, seg: undefined };
				}
				if (candidate.segments.length === 0) {
					docRow = candidate.docRow;
					resolvedRow = candidate;
					line = transcriptLine(resolvedRow.raw);
					const bounds = rowBounds(resolvedRow);
					caret = delta > 0 ? bounds.start : bounds.end;
					return { moved: true, seg: undefined };
				}
				const entered = enterSegmentOnRow(candidate, delta > 0 ? 0 : candidate.segments.length - 1, delta, seg =>
					skipOnRowStep(seg, fromRow, delta),
				);
				if (entered) return { moved: true, seg: entered };
				if (extending) {
					const boundary = findSkippedBoundarySeg(
						candidate,
						delta > 0 ? 0 : candidate.segments.length - 1,
						delta,
						fromRow,
					);
					if (boundary) skippedBoundary = { row: candidate, seg: boundary };
				}
				cursor = candidate.docRow;
			}
		};
		const stepFromMixedTableSpan = (
			curCell: ResolvedTableCell,
			segIdx: number,
			delta: -1 | 1,
		): { moved: boolean; seg: ResolvedSegment | undefined } => {
			const extending = (!reversed && delta > 0) || (reversed && delta < 0);
			const exitDocRow = delta > 0 ? curCell.bottomRow : curCell.topRow;
			const insideSpan = delta > 0 ? docRow < curCell.bottomRow : docRow > curCell.topRow;
			const hasSelectableFallbackContent = (cell: ResolvedTableCell): boolean => {
				let startDocRow = delta > 0 ? cell.topRow : docRow;
				let startCol = cell.cellStartCol;
				let endDocRow = delta > 0 ? docRow : cell.bottomRow;
				let endCol = cell.cellEndCol;
				if (delta > 0) {
					if (resolvedAnchor.docRow >= cell.topRow) {
						if (resolvedAnchor.col >= cell.cellEndCol) {
							startDocRow = resolvedAnchor.docRow + 1;
						} else {
							startDocRow = resolvedAnchor.docRow;
							startCol = Math.max(cell.cellStartCol, resolvedAnchor.col);
						}
					}
				} else if (resolvedAnchor.docRow <= cell.bottomRow) {
					if (resolvedAnchor.col <= cell.cellStartCol) {
						endDocRow = resolvedAnchor.docRow - 1;
					} else {
						endDocRow = resolvedAnchor.docRow;
						endCol = Math.min(cell.cellEndCol, resolvedAnchor.col);
					}
				}
				for (let r = startDocRow; r <= endDocRow; r++) {
					const row = resolveRow(doc, r);
					const seg = row?.segments.find(s => sameCell(s.table, cell));
					if (!seg || seg.endCol <= seg.startCol) continue;
					const s = r === startDocRow ? Math.max(seg.startCol, startCol) : seg.startCol;
					const e = r === endDocRow ? Math.min(seg.endCol, endCol) : seg.endCol;
					if (e > s) return true;
				}
				return false;
			};
			const findFallbackSameTableCol = (): ResolvedSegment | undefined => {
				if (segIdx < 0) return undefined;
				for (let i = segIdx + delta; i >= 0 && i < resolvedRow.segments.length; i += delta) {
					const seg = resolvedRow.segments[i]!;
					if (!seg.table || !sameTable(seg.table, curCell)) break;
					if (hasSelectableFallbackContent(seg.table)) return seg;
				}
				return undefined;
			};
			if (extending && insideSpan && hasSelectedRowsBeyond(curCell, docRow, delta)) {
				for (let r = docRow + delta; delta > 0 ? r <= curCell.bottomRow : r >= curCell.topRow; r += delta) {
					const nextRow = resolveRow(doc, r);
					const nextSeg = nextRow?.segments.find(s => sameCell(s.table, curCell));
					if (nextRow && nextSeg && nextSeg.endCol > nextSeg.startCol) {
						docRow = r;
						resolvedRow = nextRow;
						line = transcriptLine(resolvedRow.raw);
						caret = delta > 0 ? nextSeg.startCol : nextSeg.endCol;
						return { moved: true, seg: nextSeg };
					}
				}
				const hasSameRowNext = delta > 0 ? segIdx >= 0 && segIdx + 1 < resolvedRow.segments.length : segIdx > 0;
				if (hasSameRowNext) {
					const sameTableEntered = enterSegmentOnRow(
						resolvedRow,
						segIdx + delta,
						delta,
						seg => !sameTable(seg.table, curCell) || skipOnRowStep(seg, docRow, delta),
					);
					if (sameTableEntered) return { moved: true, seg: sameTableEntered };
				}
				for (let r = docRow + delta; delta > 0 ? r <= curCell.bottomRow : r >= curCell.topRow; r += delta) {
					const nextRow = resolveRow(doc, r);
					if (!nextRow || nextRow.segments.length === 0) continue;
					const sameTableEntered = enterSegmentOnRow(
						nextRow,
						delta > 0 ? 0 : nextRow.segments.length - 1,
						delta,
						seg =>
							!seg.table ||
							!sameTable(seg.table, curCell) ||
							(delta > 0 ? seg.table.colIndex <= curCell.colIndex : seg.table.colIndex >= curCell.colIndex) ||
							skipOnRowStep(seg, docRow, delta),
					);
					if (sameTableEntered) return { moved: true, seg: sameTableEntered };
				}
				const exitRow = resolveRow(doc, exitDocRow);
				const outerTableSegIdx = exitRow
					? delta > 0
						? exitRow.segments.findLastIndex(s => sameTable(s.table, curCell))
						: exitRow.segments.findIndex(s => sameTable(s.table, curCell))
					: -1;
				const hasExitRowNext =
					exitRow !== undefined &&
					(delta > 0
						? outerTableSegIdx >= 0 && outerTableSegIdx + 1 < exitRow.segments.length
						: outerTableSegIdx > 0);
				if (hasExitRowNext) {
					const exited = enterSegmentOnRow(exitRow, outerTableSegIdx + delta, delta, seg =>
						skipOnRowStep(seg, exitDocRow, delta),
					);
					if (exited) return { moved: true, seg: exited };
				}
				const stepped = enterAdjacentRow(exitDocRow, delta);
				if (stepped.moved) return stepped;
				if (exitRow) {
					const boundarySeg = hasExitRowNext
						? findSkippedBoundarySeg(exitRow, outerTableSegIdx + delta, delta, exitDocRow)
						: undefined;
					if (boundarySeg) {
						docRow = exitRow.docRow;
						resolvedRow = exitRow;
						line = transcriptLine(resolvedRow.raw);
						caret = delta > 0 ? boundarySeg.endCol : boundarySeg.startCol;
						return { moved: true, seg: boundarySeg };
					}
					const sameTableFallback = findFallbackSameTableCol();
					if (sameTableFallback) {
						caret = delta > 0 ? sameTableFallback.endCol : sameTableFallback.startCol;
						return { moved: true, seg: sameTableFallback };
					}
					if (hasNonAnchorSiblingOnExitSpan(curCell, resolvedRow, delta)) {
						const edgeSeg = outerTableSegIdx >= 0 ? exitRow.segments[outerTableSegIdx] : undefined;
						if (edgeSeg) {
							docRow = exitRow.docRow;
							resolvedRow = exitRow;
							line = transcriptLine(resolvedRow.raw);
							caret = delta > 0 ? edgeSeg.endCol : edgeSeg.startCol;
							return { moved: true, seg: edgeSeg };
						}
					}
				}
				return { moved: false, seg: undefined };
			}
			const hasSameRowNext = delta > 0 ? segIdx >= 0 && segIdx + 1 < resolvedRow.segments.length : segIdx > 0;
			const entered = hasSameRowNext
				? enterSegmentOnRow(resolvedRow, segIdx + delta, delta, seg => skipOnRowStep(seg, docRow, delta))
				: undefined;
			if (entered) return { moved: true, seg: entered };
			const stepped = enterAdjacentRow(docRow, delta);
			if (stepped.moved) return stepped;
			if (extending && hasSameRowNext && !sameTable(resolvedAnchor.table, curCell)) {
				const boundarySeg = findSkippedBoundarySeg(resolvedRow, segIdx + delta, delta, docRow);
				if (boundarySeg) {
					caret = delta > 0 ? boundarySeg.endCol : boundarySeg.startCol;
					return { moved: true, seg: boundarySeg };
				}
				const sameTableFallback = findFallbackSameTableCol();
				if (sameTableFallback) {
					caret = delta > 0 ? sameTableFallback.endCol : sameTableFallback.startCol;
					return { moved: true, seg: sameTableFallback };
				}
			}
			return { moved: false, seg: undefined };
		};
		const hasAdjacentRow = (fromRow: number, delta: -1 | 1): boolean => {
			let cursor = fromRow;
			while (true) {
				const candidate = stepRow(cursor, delta);
				if (!candidate) return false;
				if (candidate.segments.length === 0) return true;
				if (
					findSegmentEntryOnRow(candidate, delta > 0 ? 0 : candidate.segments.length - 1, delta, seg =>
						skipOnRowStep(seg, fromRow, delta),
					)
				) {
					return true;
				}
				cursor = candidate.docRow;
			}
		};
		const findNonTableSegIndex = (dir: "left" | "right"): number => {
			const strict = resolvedRow.segments.findIndex(
				s =>
					!s.table &&
					(dir === "right" ? caret >= s.startCol && caret < s.endCol : caret > s.startCol && caret <= s.endCol),
			);
			if (strict >= 0) return strict;
			return resolvedRow.segments.findIndex(s => !s.table && caret >= s.startCol && caret <= s.endCol);
		};
		const { start: lineStart, end: lineEnd } = rowBounds(resolvedRow, caretEp.table);
		let targetSeg: ResolvedSegment | undefined = caretEp.table
			? resolvedRow.segments.find(s => sameCell(s.table, caretEp.table))
			: undefined;
		if (motion === "up" || motion === "down") {
			this.#preferredColumn ??= caret;
			const preferredCol = this.#preferredColumn;
			const delta: -1 | 1 = motion === "up" ? -1 : 1;
			const extending = (!reversed && delta > 0) || (reversed && delta < 0);
			let nextRow: ResolvedRow | undefined;
			let seg: ResolvedSegment | undefined;
			let skippedBoundary: { row: ResolvedRow; seg: ResolvedSegment } | undefined;
			let cursor = docRow;
			while (true) {
				const candidate = stepRow(cursor, delta);
				if (!candidate) {
					if (extending && skippedBoundary) {
						targetSeg = landSkippedBoundary(skippedBoundary, delta);
						break;
					}
					return true;
				}
				if (candidate.segments.length === 0) {
					nextRow = candidate;
					seg = undefined;
					break;
				}
				const hitSeg = findSegmentHit(doc, candidate.docRow, preferredCol)?.seg;
				if (hitSeg && !skipOnRowStep(hitSeg, docRow, delta)) {
					nextRow = candidate;
					seg = hitSeg;
					break;
				}
				let bestSeg: ResolvedSegment | undefined;
				let bestDist = Number.POSITIVE_INFINITY;
				for (const s of candidate.segments) {
					if (skipOnRowStep(s, docRow, delta)) continue;
					const boxStart = s.table ? s.table.cellStartCol : s.startCol;
					const boxEnd = s.table ? s.table.cellEndCol : s.endCol;
					const dist =
						preferredCol < boxStart ? boxStart - preferredCol : preferredCol > boxEnd ? preferredCol - boxEnd : 0;
					if (dist < bestDist) {
						bestDist = dist;
						bestSeg = s;
					}
				}
				if (bestSeg) {
					nextRow = candidate;
					seg = bestSeg;
					break;
				}
				if (extending) {
					const boundary = findSkippedBoundarySeg(
						candidate,
						delta > 0 ? 0 : candidate.segments.length - 1,
						delta,
						docRow,
					);
					if (boundary) skippedBoundary = { row: candidate, seg: boundary };
				}
				cursor = candidate.docRow;
			}
			if (nextRow) {
				docRow = nextRow.docRow;
				resolvedRow = nextRow;
				line = transcriptLine(resolvedRow.raw);
				targetSeg = seg;
				const target = seg
					? line.cells.find(
							cell => cell.col + cell.width > preferredCol && cell.col >= seg.startCol && cell.col < seg.endCol,
						)
					: undefined;
				caret = target?.col ?? (seg ? Math.max(seg.startCol, Math.min(seg.endCol, preferredCol)) : 0);
			}
		} else {
			this.#preferredColumn = undefined;
			if (motion === "line-start" || motion === "line-end") {
				const delta: -1 | 1 = motion === "line-start" ? -1 : 1;
				if (!resolvedCaret.table && resolvedRow.segments.length > 0) {
					const curSegIdx = findNonTableSegIndex(delta < 0 ? "left" : "right");
					if (curSegIdx >= 0) {
						let furthestNonEmpty: ResolvedSegment | undefined;
						let furthestAny: ResolvedSegment | undefined;
						let skippedBoundarySeg: ResolvedSegment | undefined;
						for (let i = curSegIdx; i >= 0 && i < resolvedRow.segments.length; i += delta) {
							const seg = resolvedRow.segments[i]!;
							if (skipOnRowStep(seg, docRow, delta)) {
								if (seg.table !== undefined && !sameTable(seg.table, resolvedAnchor.table)) {
									skippedBoundarySeg = seg;
								}
								continue;
							}
							furthestAny = seg;
							if (seg.endCol > seg.startCol) {
								furthestNonEmpty = seg;
								skippedBoundarySeg = undefined;
							}
						}
						const extending = (!reversed && delta > 0) || (reversed && delta < 0);
						const chosen =
							skippedBoundarySeg && extending && !hasAdjacentRow(docRow, delta)
								? skippedBoundarySeg
								: (furthestNonEmpty ?? furthestAny);
						if (chosen) {
							targetSeg = chosen;
							caret = delta < 0 ? chosen.startCol : chosen.endCol;
						} else {
							caret = delta < 0 ? lineStart : lineEnd;
						}
					} else {
						caret = delta < 0 ? lineStart : lineEnd;
						targetSeg =
							delta < 0
								? (resolvedRow.segments.find(s => s.endCol > s.startCol) ?? resolvedRow.segments[0])
								: (resolvedRow.segments.findLast(s => s.endCol > s.startCol) ?? resolvedRow.segments.at(-1));
					}
				} else {
					caret = delta < 0 ? lineStart : lineEnd;
				}
			} else if (motion === "left") {
				if (resolvedCaret.table) {
					if (caret > lineStart) {
						caret = line.cells.findLast(cell => cell.col < caret && cell.col >= lineStart)?.col ?? lineStart;
					} else {
						const curCell = resolvedCaret.table;
						const anchorOnMixedTableSpan = isAnchorOnMixedTableSpan(curCell);
						const segIdx = resolvedRow.segments.findIndex(s => sameCell(s.table, curCell));
						if (anchorOnMixedTableSpan) {
							const stepped = stepFromMixedTableSpan(curCell, segIdx, -1);
							if (stepped.moved) targetSeg = stepped.seg;
						} else {
							let moved = false;
							for (let r = docRow - 1; r >= curCell.topRow; r--) {
								const prevRow = resolveRow(doc, r);
								const prevSeg = prevRow?.segments.find(s => sameCell(s.table, curCell));
								if (prevRow && prevSeg && prevSeg.endCol > prevSeg.startCol) {
									docRow = r;
									resolvedRow = prevRow;
									line = transcriptLine(resolvedRow.raw);
									caret = prevSeg.endCol;
									targetSeg = prevSeg;
									moved = true;
									break;
								}
							}
							if (!moved) {
								const prevCandidate = segIdx > 0 ? resolvedRow.segments[segIdx - 1]?.table : undefined;
								const prevColCell = sameTable(prevCandidate, curCell) ? prevCandidate : undefined;
								const edge = prevColCell ? cellContentEdge(prevColCell, "end") : undefined;
								const blockReverseColJump =
									reversed &&
									edge !== undefined &&
									edge.row.docRow > docRow &&
									!sameTable(resolvedAnchor.table, curCell) &&
									curCell.topRow < curCell.bottomRow &&
									hasMixedSiblingOnSpan(curCell);
								if (blockReverseColJump) {
									const entered =
										segIdx > 0
											? enterSegmentOnRow(
													resolvedRow,
													segIdx - 1,
													-1,
													seg => !sameTable(seg.table, curCell) || skipOnRowStep(seg, docRow, -1),
												)
											: undefined;
									if (entered) {
										targetSeg = entered;
										moved = true;
									} else {
										const exitRow = resolveRow(doc, curCell.topRow);
										const firstTableSegIdx = exitRow
											? exitRow.segments.findIndex(s => sameTable(s.table, curCell))
											: -1;
										const exited =
											exitRow && firstTableSegIdx > 0
												? enterSegmentOnRow(exitRow, firstTableSegIdx - 1, -1, seg =>
														skipOnRowStep(seg, curCell.topRow, -1),
													)
												: undefined;
										if (exited) {
											targetSeg = exited;
										} else {
											const stepped = enterAdjacentRow(curCell.topRow, -1);
											if (stepped.moved) {
												targetSeg = stepped.seg;
											} else {
												const prevSeg = resolvedRow.segments[segIdx - 1];
												if (prevSeg) {
													caret = prevSeg.startCol;
													targetSeg = prevSeg;
												}
											}
										}
										moved = true;
									}
								} else if (edge) {
									docRow = edge.row.docRow;
									resolvedRow = edge.row;
									line = transcriptLine(resolvedRow.raw);
									caret = edge.col;
									targetSeg = edge.seg;
									moved = true;
								} else {
									const exitRow = resolveRow(doc, curCell.topRow);
									const firstTableSegIdx = exitRow
										? exitRow.segments.findIndex(s => sameTable(s.table, curCell))
										: -1;
									if (exitRow && firstTableSegIdx > 0) {
										const entered = enterSegmentOnRow(exitRow, firstTableSegIdx - 1, -1, seg =>
											skipOnRowStep(seg, curCell.topRow, -1),
										);
										if (entered) {
											targetSeg = entered;
											moved = true;
										}
									}
								}
							}
							if (!moved) {
								const stepped = enterAdjacentRow(curCell.topRow, -1);
								if (stepped.moved) {
									targetSeg = stepped.seg;
								} else if (reversed && !sameTable(resolvedAnchor.table, curCell)) {
									const exitRow = resolveRow(doc, curCell.topRow);
									const firstTableSegIdx = exitRow
										? exitRow.segments.findIndex(s => sameTable(s.table, curCell))
										: -1;
									const boundarySeg =
										exitRow && firstTableSegIdx > 0
											? findSkippedBoundarySeg(exitRow, firstTableSegIdx - 1, -1, curCell.topRow)
											: undefined;
									if (exitRow && boundarySeg) {
										docRow = exitRow.docRow;
										resolvedRow = exitRow;
										line = transcriptLine(resolvedRow.raw);
										caret = boundarySeg.startCol;
										targetSeg = boundarySeg;
									} else if (docRow > curCell.topRow && hasMixedSiblingOnSpan(curCell)) {
										const headSeg = exitRow?.segments.find(s => sameCell(s.table, curCell));
										if (exitRow && headSeg) {
											docRow = exitRow.docRow;
											resolvedRow = exitRow;
											line = transcriptLine(resolvedRow.raw);
											caret = headSeg.startCol;
											targetSeg = headSeg;
										}
									}
								}
							}
						}
					}
				} else {
					const curSegIdx = findNonTableSegIndex("left");
					const curSeg = curSegIdx >= 0 ? resolvedRow.segments[curSegIdx] : undefined;
					const stepStart = curSeg ? curSeg.startCol : lineStart;
					if (caret > stepStart) {
						caret = line.cells.findLast(cell => cell.col < caret && cell.col >= stepStart)?.col ?? stepStart;
						targetSeg = curSeg;
					} else {
						const entered =
							curSegIdx > 0
								? enterSegmentOnRow(resolvedRow, curSegIdx - 1, -1, seg => skipOnRowStep(seg, docRow, -1))
								: undefined;
						if (entered) {
							targetSeg = entered;
						} else {
							const stepped = enterAdjacentRow(docRow, -1);
							if (stepped.moved) {
								targetSeg = stepped.seg;
							} else if (reversed && curSegIdx > 0) {
								const boundarySeg = findSkippedBoundarySeg(resolvedRow, curSegIdx - 1, -1, docRow);
								if (boundarySeg) {
									caret = boundarySeg.startCol;
									targetSeg = boundarySeg;
								} else {
									targetSeg = curSeg;
								}
							} else {
								targetSeg = curSeg;
							}
						}
					}
				}
			} else if (resolvedCaret.table) {
				if (caret < lineEnd) {
					const next = line.cells.find(cell => cell.col + cell.width > caret && cell.col < lineEnd);
					caret = next ? Math.min(lineEnd, next.col + next.width) : lineEnd;
				} else {
					const curCell = resolvedCaret.table;
					const anchorOnMixedTableSpan = isAnchorOnMixedTableSpan(curCell);
					const segIdx = resolvedRow.segments.findIndex(s => sameCell(s.table, curCell));
					if (anchorOnMixedTableSpan) {
						const stepped = stepFromMixedTableSpan(curCell, segIdx, 1);
						if (stepped.moved) targetSeg = stepped.seg;
					} else {
						let moved = false;
						for (let r = docRow + 1; r <= curCell.bottomRow; r++) {
							const nextRow = resolveRow(doc, r);
							const nextSeg = nextRow?.segments.find(s => sameCell(s.table, curCell));
							if (nextRow && nextSeg && nextSeg.endCol > nextSeg.startCol) {
								docRow = r;
								resolvedRow = nextRow;
								line = transcriptLine(resolvedRow.raw);
								caret = nextSeg.startCol;
								targetSeg = nextSeg;
								moved = true;
								break;
							}
						}
						if (!moved) {
							const nextCandidate =
								segIdx >= 0 && segIdx + 1 < resolvedRow.segments.length
									? resolvedRow.segments[segIdx + 1]?.table
									: undefined;
							const nextColCell = sameTable(nextCandidate, curCell) ? nextCandidate : undefined;
							const edge = nextColCell ? cellContentEdge(nextColCell, "start") : undefined;
							const blockReverseColJump =
								!reversed &&
								edge !== undefined &&
								edge.row.docRow < docRow &&
								!sameTable(resolvedAnchor.table, curCell) &&
								curCell.topRow < curCell.bottomRow &&
								hasMixedSiblingOnSpan(curCell);
							if (blockReverseColJump) {
								const entered =
									segIdx >= 0 && segIdx + 1 < resolvedRow.segments.length
										? enterSegmentOnRow(
												resolvedRow,
												segIdx + 1,
												1,
												seg => !sameTable(seg.table, curCell) || skipOnRowStep(seg, docRow, 1),
											)
										: undefined;
								if (entered) {
									targetSeg = entered;
									moved = true;
								} else {
									const exitRow = resolveRow(doc, curCell.bottomRow);
									const lastTableSegIdx = exitRow
										? exitRow.segments.findLastIndex(s => sameTable(s.table, curCell))
										: -1;
									const exited =
										exitRow && lastTableSegIdx >= 0 && lastTableSegIdx + 1 < exitRow.segments.length
											? enterSegmentOnRow(exitRow, lastTableSegIdx + 1, 1, seg =>
													skipOnRowStep(seg, curCell.bottomRow, 1),
												)
											: undefined;
									if (exited) {
										targetSeg = exited;
									} else {
										const stepped = enterAdjacentRow(curCell.bottomRow, 1);
										if (stepped.moved) {
											targetSeg = stepped.seg;
										} else {
											const nextSeg = resolvedRow.segments[segIdx + 1];
											if (nextSeg) {
												caret = nextSeg.endCol;
												targetSeg = nextSeg;
											}
										}
									}
									moved = true;
								}
							} else if (edge) {
								docRow = edge.row.docRow;
								resolvedRow = edge.row;
								line = transcriptLine(resolvedRow.raw);
								caret = edge.col;
								targetSeg = edge.seg;
								moved = true;
							} else {
								const exitRow = resolveRow(doc, curCell.bottomRow);
								const lastTableSegIdx = exitRow
									? exitRow.segments.findLastIndex(s => sameTable(s.table, curCell))
									: -1;
								if (exitRow && lastTableSegIdx >= 0 && lastTableSegIdx + 1 < exitRow.segments.length) {
									const entered = enterSegmentOnRow(exitRow, lastTableSegIdx + 1, 1, seg =>
										skipOnRowStep(seg, curCell.bottomRow, 1),
									);
									if (entered) {
										targetSeg = entered;
										moved = true;
									}
								}
							}
						}
						if (!moved) {
							const stepped = enterAdjacentRow(curCell.bottomRow, 1);
							if (stepped.moved) {
								targetSeg = stepped.seg;
							} else if (!reversed && !sameTable(resolvedAnchor.table, curCell)) {
								const exitRow = resolveRow(doc, curCell.bottomRow);
								const lastTableSegIdx = exitRow
									? exitRow.segments.findLastIndex(s => sameTable(s.table, curCell))
									: -1;
								const boundarySeg =
									exitRow && lastTableSegIdx >= 0
										? findSkippedBoundarySeg(exitRow, lastTableSegIdx + 1, 1, curCell.bottomRow)
										: undefined;
								if (exitRow && boundarySeg) {
									docRow = exitRow.docRow;
									resolvedRow = exitRow;
									line = transcriptLine(resolvedRow.raw);
									caret = boundarySeg.endCol;
									targetSeg = boundarySeg;
								} else if (docRow < curCell.bottomRow && hasMixedSiblingOnSpan(curCell)) {
									const tailSeg = exitRow?.segments.find(s => sameCell(s.table, curCell));
									if (exitRow && tailSeg) {
										docRow = exitRow.docRow;
										resolvedRow = exitRow;
										line = transcriptLine(resolvedRow.raw);
										caret = tailSeg.endCol;
										targetSeg = tailSeg;
									}
								}
							}
						}
					}
				}
			} else {
				const curSegIdx = findNonTableSegIndex("right");
				const curSeg = curSegIdx >= 0 ? resolvedRow.segments[curSegIdx] : undefined;
				const stepEnd = curSeg ? curSeg.endCol : lineEnd;
				if (caret < stepEnd) {
					const next = line.cells.find(cell => cell.col + cell.width > caret && cell.col < stepEnd);
					caret = next ? Math.min(stepEnd, next.col + next.width) : stepEnd;
					targetSeg = curSeg;
				} else {
					const entered =
						curSegIdx >= 0 && curSegIdx + 1 < resolvedRow.segments.length
							? enterSegmentOnRow(resolvedRow, curSegIdx + 1, 1, seg => skipOnRowStep(seg, docRow, 1))
							: undefined;
					if (entered) {
						targetSeg = entered;
					} else {
						const stepped = enterAdjacentRow(docRow, 1);
						if (stepped.moved) {
							targetSeg = stepped.seg;
						} else if (!reversed && curSegIdx >= 0) {
							const boundarySeg = findSkippedBoundarySeg(resolvedRow, curSegIdx + 1, 1, docRow);
							if (boundarySeg) {
								caret = boundarySeg.endCol;
								targetSeg = boundarySeg;
							} else {
								targetSeg = curSeg;
							}
						} else {
							targetSeg = curSeg;
						}
					}
				}
			}
		}
		const nextSeg = targetSeg ?? findSegmentHit(doc, docRow, caret)?.seg;
		const nextFocusEp = makeEndpoint(resolvedRow, caret, nextSeg?.table, line.text);
		const resolvedNextFocus = resolveEndpoint(doc, nextFocusEp);
		this.#origin = { start: anchorEp, end: anchorEp };
		this.#focus = { start: nextFocusEp, end: nextFocusEp };
		this.#active = resolvedNextFocus !== undefined && compareResolved(resolvedAnchor, resolvedNextFocus) !== 0;
		if (docRow < view.top) this.host.scrollTo(docRow);
		else if (docRow >= view.top + view.content)
			this.host.scrollTo(Math.min(doc.rows - view.rows, Math.max(0, docRow - view.rows + 2)));
		return true;
	}

	#extend(pointer: Pointer): void {
		if (!this.#view || !this.#press || !this.#origin) return;
		const lockCell = this.#origin.start.table
			? resolveEndpoint(this.#view.doc, this.#origin.start)?.table
			: undefined;
		const target = spanAt(this.#view, pointer, this.#unit, lockCell);
		if (!target) return;
		this.#focus = target;
		this.#active =
			this.#unit !== "cell" ||
			!sameSpan(this.#origin, target) ||
			pointer.col !== this.#press.col ||
			pointer.row !== this.#press.row;
	}

	#stopEdge(): void {
		clearInterval(this.#timer);
		this.#timer = this.#edge = undefined;
	}

	#autoScroll(pointer: Pointer): void {
		const view = this.#view!;
		if (!view.content || (pointer.row > 0 && pointer.row < view.content - 1)) {
			this.#stopEdge();
			return;
		}
		this.#edge = pointer;
		if (this.#timer) return;
		this.#timer = setInterval(() => {
			const current = this.#view;
			if (!this.host.available() || !current || !this.#edge) {
				this.blur();
				return;
			}
			const next = current.top + (this.#edge.row <= 0 ? -1 : 1);
			if (next < 0 || next > current.doc.rows - current.rows) this.#stopEdge();
			else this.host.scrollTo(next);
		}, 50);
		this.#timer.unref();
	}

	#scrollThumb(row: number): void {
		const { travel, max } = thumb(this.#view!);
		if (travel > 0) this.host.scrollTo(Math.round((Math.min(travel, Math.max(0, row - this.#grab!)) * max) / travel));
	}

	/** Continue the existing press before hit-testing the current pointer location. */
	capture(mouse: MouseEvent, row: number): boolean {
		if (!this.#view || (!this.#press && this.#grab === undefined)) return false;
		if (mouse.action === "press" && !mouse.button.startsWith("wheel-")) {
			this.reset(); // A new press without a release supersedes the previous gesture.
			return false;
		}
		if ((mouse.button !== "left" && mouse.button !== "none") || mouse.action === "press") return false;
		if (mouse.action === "move" && mouse.button === "none") {
			this.blur(); // All-motion report after a lost release.
			return false;
		}
		if (this.#grab !== undefined) {
			if (row !== this.#thumbRow) {
				this.#thumbRow = row;
				this.#scrollThumb(row);
			}
			if (mouse.action === "release") this.#grab = undefined;
			return true;
		}
		const pointer = { row, col: mouse.col };
		this.#extend(pointer);
		if (mouse.action === "release") {
			this.#stopEdge();
			this.#press = undefined;
			if (this.host.copyOnSelect()) this.copy();
		} else {
			this.#lastClick = undefined;
			this.#autoScroll(pointer);
		}
		return true;
	}

	/** A report not consumed by a widget or layer. Only unmodified left presses start a drag. */
	input(mouse: MouseEvent, row: number): void {
		const view = this.#view;
		if (!view || mouse.action !== "press") return;
		if (mouse.button === "wheel-up" || mouse.button === "wheel-down") {
			const direction = mouse.button === "wheel-up" ? -1 : 1;
			const lines = this.#wheel.lines(direction, this.host.now(), this.host.wheelLines());
			this.host.scroll(direction * lines * (mouse.mods.includes("alt") ? 5 : 1));
			return;
		}
		if (mouse.button !== "left" || mouse.mods.length) return;
		if (view.scrollbar && mouse.col === view.width && row >= 0 && row < view.rows) {
			this.reset();
			const { start, size } = thumb(view);
			const grabbed = row >= start && row < start + size;
			this.#grab = grabbed ? row - start : Math.floor(size / 2);
			this.#thumbRow = row;
			if (!grabbed) this.#scrollThumb(row);
			return;
		}
		// The indicator is an explicit jump to the live tail, not selectable transcript text.
		if (!view.scrollbar && view.rows > 1 && view.top + view.rows < view.doc.rows && row === view.rows - 1) {
			this.reset();
			this.host.scrollTo(view.doc.rows - view.rows);
			return;
		}
		if (row < 0 || row >= view.content || mouse.col < 0 || mouse.col >= view.width) {
			this.reset();
			return;
		}
		this.#preferredColumn = undefined;
		const pointer = { row, col: mouse.col };
		const cell = spanAt(view, pointer, "cell");
		if (!cell) return;
		const previous = this.#lastClick;
		const time = this.host.now();
		let count = 1;
		let word: UnitSpan | undefined;
		if (previous && time - previous.time <= 500) {
			if (sameSpan(previous.cell, cell)) {
				count = (previous.count % 3) + 1;
				word = previous.word;
			} else {
				const prevWord =
					previous.word ??
					(previous.top === view.top && previous.width === view.width
						? spanAt(view, previous.pointer, "word")
						: undefined);
				const curWord = spanAt(view, pointer, "word");
				if (prevWord && curWord && sameSpan(prevWord, curWord)) {
					count = (previous.count % 3) + 1;
					word = curWord;
				}
			}
		}
		this.#unit = count === 2 ? "word" : count === 3 ? "row" : "cell";
		if (this.#unit === "word") {
			word ??= spanAt(view, pointer, "word");
			if (!word) return;
		}
		this.#lastClick = { pointer, cell, word, time, count, top: view.top, width: view.width };
		this.#origin = this.#focus =
			this.#unit === "cell" ? cell : this.#unit === "word" ? word! : spanAt(view, pointer, "row");
		this.#press = pointer;
		this.#active = count > 1;
	}
}

/**
 * `input`: a one-line editable field. The text never wraps: a field narrower
 * than its text keeps a stateful horizontal window around the caret (the
 * editor's looks otherwise, see `./editor`).
 */
import type { UiNode } from "../../node";
import { pieces, sliceColumns, visibleWidth } from "../../text/width";
import { definePainter } from "../paint";
import {
	caretOf,
	columnOf,
	type EditorProps,
	graphemes,
	layoutField,
	paintedFieldOf,
	paintField,
	withFieldScrollCol,
} from "./editor";

const kInputScroll = Symbol("pi-tui.input.scroll");
const MAX_INPUT_WIDTHS = 8;

interface InputScrollHolder {
	[kInputScroll]?: Map<number, number>;
}

function inputScrollMap(node: UiNode): Map<number, number> {
	const holder = node as InputScrollHolder;
	let map = holder[kInputScroll];
	if (!map) {
		map = new Map();
		holder[kInputScroll] = map;
		node.onDispose(() => {
			holder[kInputScroll]?.clear();
			holder[kInputScroll] = undefined;
		});
	}
	return map;
}

function setInputScroll(map: Map<number, number>, width: number, start: number): void {
	if (!map.has(width) && map.size >= MAX_INPUT_WIDTHS) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(width, start);
}

/** Advance `start` past any wide grapheme straddling it so slicing, hits, and hardware cursor share column 0. */
function alignStart(row: string, start: number): number {
	if (start <= 0) return 0;
	let col = 0;
	for (const piece of pieces(row)) {
		if (piece.escape || piece.width <= 0) continue;
		if (col >= start) return col;
		if (col + piece.width > start) return col + piece.width;
		col += piece.width;
	}
	return start;
}

definePainter("input", (node, cx) => {
	const block = paintField(node, cx, { wrap: false });
	const row = block.rows[0] ?? "";
	const rowWidth = visibleWidth(row);
	const scrolls = inputScrollMap(node);
	const props = node.props() as EditorProps;
	const text = props.text ?? "";
	const caret = caretOf(props);
	// Reserve one trailing cell while caret sits inside editable text so clicking from end-of-text keeps columns steady.
	const trailingCell = props.readonly !== true && props.term?.caretEnd !== "none" && caret < text.length ? 1 : 0;
	if (cx.width <= 0 || rowWidth + trailingCell <= cx.width) {
		setInputScroll(scrolls, cx.width, 0);
		return block;
	}
	const painted = paintedFieldOf(block.hits?.[0]);
	const promptWidth = painted?.promptWidth ?? 0;
	const singleRow = layoutField(node, text, Number.MAX_SAFE_INTEGER)[0]!;
	let caretCol = promptWidth + columnOf(text, singleRow, caret);
	for (const label of painted?.rowLabels[0] ?? []) {
		if (label.to <= caret) {
			let own = 0;
			for (const g of graphemes(text, label.from, label.to)) own += g.width;
			caretCol += label.width - own;
		}
	}
	const nextGrapheme = caret < text.length ? graphemes(text, caret, Math.min(text.length, caret + 64))[0] : undefined;
	const caretWidth = nextGrapheme ? Math.max(1, nextGrapheme.width) : 1;
	const caretEnd = caretCol + caretWidth;
	const maxStart = Math.max(0, rowWidth + trailingCell - cx.width);
	const prev = scrolls.get(cx.width) ?? 0;
	let start = Math.max(0, Math.min(prev, maxStart));
	if (caretEnd > start + cx.width) start = caretEnd - cx.width;
	if (caretCol < start) start = caretCol;
	start = Math.max(0, Math.min(start, maxStart));
	const alignedStart = alignStart(row, start);
	setInputScroll(scrolls, cx.width, alignedStart);
	if (alignedStart === 0 && rowWidth <= cx.width) return block;
	const hits = block.hits?.map(hit => withFieldScrollCol(hit, alignedStart));
	return {
		rows: [sliceColumns(row, alignedStart, alignedStart + cx.width)],
		...(block.cursor
			? { cursor: { row: 0, col: Math.max(0, Math.min(cx.width - 1, block.cursor.col - alignedStart)) } }
			: {}),
		...(hits ? { hits } : {}),
	};
});

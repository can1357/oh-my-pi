/**
 * `input`: a one-line editable field. The text never wraps: a field narrower
 * than its text shows the columns around the caret (and holds its horizontal
 * window steady while pointer-active so clicks, double-clicks, and drags do
 * not jump under the pointer).
 */
import { pieces, sliceColumns, visibleWidth } from "../../text/width";
import { definePainter } from "../paint";
import { caretOf, columnOf, type EditorProps, graphemes, inputScrollState, layoutField, paintField } from "./editor";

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
	const pin = inputScrollState(node)();
	const props = node.props() as EditorProps;
	const text = props.text ?? "";
	const caret = caretOf(props);
	const pinned = pin !== null && pin.width === cx.width && pin.text === text && pin.left > 0;
	// Plain inputs never reserve an extra trailing cell; only a pointer-pinned scrolled input keeps
	// the end-of-text bar cell so clicking from end-of-text into the row does not shift columns.
	const trailingCell =
		pinned && props.readonly !== true && props.term?.caretEnd !== "none" && caret < text.length ? 1 : 0;
	if (cx.width <= 0 || rowWidth + trailingCell <= cx.width) return block;
	const painted = block.hits?.[0]?.field;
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
	let start: number;
	if (pinned) {
		const maxStart = Math.max(0, rowWidth + trailingCell - cx.width);
		start = Math.max(0, Math.min(pin.left, maxStart));
		if (caretEnd > start + cx.width) start = caretEnd - cx.width;
		if (caretCol < start) start = caretCol;
		start = Math.max(0, Math.min(start, maxStart));
	} else {
		// Keep the caret grapheme (or end-of-text bar) visible at the right edge, matching plain input scrolling.
		start = Math.max(0, caretEnd - cx.width);
	}
	const alignedStart = alignStart(row, start);
	if (alignedStart === 0 && rowWidth <= cx.width) return block;
	const hits = block.hits?.map(hit =>
		hit.field ? { ...hit, field: { ...hit.field, scrollCol: alignedStart } } : hit,
	);
	return {
		rows: [sliceColumns(row, alignedStart, alignedStart + cx.width)],
		...(block.cursor
			? { cursor: { row: 0, col: Math.max(0, Math.min(cx.width - 1, block.cursor.col - alignedStart)) } }
			: {}),
		...(hits ? { hits } : {}),
	};
});

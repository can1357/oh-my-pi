/**
 * `table`: a header row, a rule, then one row per record. Columns take their
 * natural width; when the row is too narrow the lowest-priority columns hide
 * first, then the widest shrink (cells cut per their `truncate`). Spare
 * cells go to `grow` columns.
 */
import type { TspTableColumn, TspTableProps } from "@oh-my-pi/pi-wire";
import type { Theme } from "../../theme/contract";
import { align, truncate, truncateMiddle, truncateStart, visibleWidth } from "../../text/width";
import { type Block, definePainter, EMPTY_BLOCK } from "../paint";
import {
	clipSelectionRow,
	DECORATIVE_ROW,
	type SelectionRow,
	type SelectionSegment,
	trimmedEndCol,
} from "../selection";
import { styledText } from "./layout";

const GAP = 2;
/** Narrowest a shrinking column gets. */
const MIN_COLUMN = 3;

function fit(theme: Theme, text: string, width: number, column: TspTableColumn): string {
	const cut =
		visibleWidth(text) <= width
			? text
			: column.truncate === "start"
				? truncateStart(text, width, theme.symbols.ellipsis)
				: column.truncate === "middle"
					? truncateMiddle(text, width, theme.symbols.ellipsis)
					: truncate(text, width, theme.symbols.ellipsis);
	return align(cut, width, column.align === "end" ? "right" : column.align === "center" ? "center" : "left");
}

definePainter("table", (node, cx): Block => {
	const props = node.props() as TspTableProps;
	const theme = cx.theme;
	const records = props.rows ?? [];
	let columns = [...(props.cols ?? [])];
	if (columns.length === 0 || cx.width <= 0) return EMPTY_BLOCK;
	const heads = new Map(columns.map(c => [c.id, theme.style("muted strong", styledText(theme, c.head))]));
	const cells = records.map(record => new Map(columns.map(c => [c.id, styledText(theme, record.cells[c.id])])));
	const natural = new Map(
		columns.map(c => [
			c.id,
			Math.max(visibleWidth(heads.get(c.id)!), ...cells.map(row => visibleWidth(row.get(c.id)!))),
		]),
	);
	const total = (cols: readonly TspTableColumn[]) =>
		cols.reduce((sum, c) => sum + natural.get(c.id)!, 0) + GAP * Math.max(0, cols.length - 1);
	// Hide the lowest priorities while even their minimum widths overflow.
	const minimum = (cols: readonly TspTableColumn[]) =>
		cols.reduce((sum, c) => sum + Math.min(MIN_COLUMN, natural.get(c.id)!), 0) + GAP * Math.max(0, cols.length - 1);
	while (columns.length > 1 && minimum(columns) > cx.width) {
		let drop = columns.length - 1;
		for (let i = columns.length - 1; i >= 0; i--)
			if ((columns[i]!.priority ?? 0) < (columns[drop]!.priority ?? 0)) drop = i;
		columns = columns.filter((_, i) => i !== drop);
	}
	const widths = new Map(columns.map(c => [c.id, natural.get(c.id)!]));
	let excess = total(columns) - cx.width;
	while (excess > 0) {
		let widest: TspTableColumn | undefined;
		for (const c of columns)
			if (widths.get(c.id)! > MIN_COLUMN && (!widest || widths.get(c.id)! > widths.get(widest.id)!)) widest = c;
		if (!widest) break;
		widths.set(widest.id, widths.get(widest.id)! - 1);
		excess--;
	}
	if (excess < 0) {
		const grows = columns.filter(c => (c.grow ?? 0) > 0);
		const growTotal = grows.reduce((sum, c) => sum + (c.grow ?? 0), 0);
		let spare = -excess;
		for (let i = 0; i < grows.length; i++) {
			const share = i === grows.length - 1 ? spare : Math.floor((-excess * (grows[i]!.grow ?? 0)) / growTotal);
			widths.set(grows[i]!.id, widths.get(grows[i]!.id)! + share);
			spare -= share;
		}
	}
	const line = (rowIndex: number, docRow: number, pick: (c: TspTableColumn) => string) => {
		const segments: SelectionSegment[] = [];
		let col = 0;
		const parts = columns.map((c, colIndex) => {
			const cellWidth = widths.get(c.id)!;
			const raw = pick(c);
			const cut =
				visibleWidth(raw) <= cellWidth
					? raw
					: c.truncate === "start"
						? truncateStart(raw, cellWidth, theme.symbols.ellipsis)
						: c.truncate === "middle"
							? truncateMiddle(raw, cellWidth, theme.symbols.ellipsis)
							: truncate(raw, cellWidth, theme.symbols.ellipsis);
			const textWidth = Math.min(cellWidth, visibleWidth(cut));
			const trimmed = Math.min(textWidth, trimmedEndCol(cut));
			const free = Math.max(0, cellWidth - textWidth);
			const leftPad = c.align === "end" ? free : c.align === "center" ? Math.floor(free / 2) : 0;
			const cellStartCol = col;
			const cellEndCol = col + cellWidth;
			segments.push({
				startCol: cellStartCol + leftPad,
				endCol: Math.min(cellEndCol, cellStartCol + leftPad + trimmed),
				join: "newline",
				table: { tableId: 0, rowIndex, colIndex, topRow: docRow, bottomRow: docRow, cellStartCol, cellEndCol },
			});
			col += cellWidth + GAP;
			return fit(theme, raw, cellWidth, c);
		});
		return {
			text: truncate(parts.join(" ".repeat(GAP)).trimEnd(), cx.width, ""),
			selection: clipSelectionRow({ segments }, cx.width),
		};
	};
	const ruleWidth = Math.min(
		cx.width,
		columns.reduce((sum, c) => sum + widths.get(c.id)!, 0) + GAP * (columns.length - 1),
	);
	const header = line(0, 0, c => heads.get(c.id)!);
	const rows = [header.text, theme.fg("border", theme.symbols.box.horizontal.repeat(ruleWidth))];
	const selection: SelectionRow[] = [header.selection, DECORATIVE_ROW];
	cells.forEach((row, index) => {
		const built = line(index + 1, rows.length, c => row.get(c.id)!);
		rows.push(built.text);
		selection.push(built.selection);
	});
	return { rows, selection };
});

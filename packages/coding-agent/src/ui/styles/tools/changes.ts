/**
 * `changes`: the files one bash run or eval cell changed, as one block ({@link ChangesTerm}). Folded,
 * the head (`✎ Write 32 files in vendor/sysinfo +4812`) over the files in columns as `ls` lists them,
 * each with its `+a -r`, {@link FOLDED_ROWS} rows at most; unfolded, the head over each file's own
 * edit or write card.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { ChangedFile, ChangesTerm } from "../../tools/changes";
import { fileLink } from "./file-common";
import { defineToolLook, isExpanded, toolProps } from "./look";
import { pathText } from "./search";
import { toolCommandBlock } from "./tool-command";

/** Rows of files a folded block lists before `… N more files`. */
const FOLDED_ROWS = 8;
/** Cells between two columns. */
const GUTTER = 3;
/** Cells the file rows hang under the head's title. */
const HANG = 2;

/** `+a -r`, in the diff colors; empty when nothing was counted. */
function stats(cx: PaintContext, added: number, removed: number): string {
	const theme = cx.theme;
	const parts: string[] = [];
	if (added > 0) parts.push(theme.fg("toolDiffAdded", `+${added}`));
	if (removed > 0) parts.push(theme.fg("toolDiffRemoved", `-${removed}`));
	return parts.join(" ");
}

/** One file's cell: its path (linked; a deleted one dim), where a move took it from, its stats. */
function cell(cx: PaintContext, file: ChangedFile): string {
	const theme = cx.theme;
	const name =
		file.kind === "deleted" ? theme.fg("dim", file.label) : fileLink(cx, pathText(theme, file.label), file.file);
	const shown = file.from ? `${theme.fg("dim", `${file.from} → `)}${name}` : name;
	const counts = stats(cx, file.added, file.removed);
	return counts ? `${shown} ${counts}` : shown;
}

/**
 * `cells` down then across, as `ls` lists them: as many columns as fit `width`, each as wide as
 * its widest cell; one cell per row (cut to the width) when two columns do not fit.
 */
export function columnRows(cells: readonly string[], width: number): string[] {
	const widths = cells.map(visibleWidth);
	for (let wanted = cells.length; wanted > 1; wanted--) {
		const rows = Math.ceil(cells.length / wanted);
		const cols = Math.ceil(cells.length / rows);
		const colWidths = Array.from({ length: cols }, (_, col) =>
			Math.max(...widths.slice(col * rows, (col + 1) * rows)),
		);
		if (colWidths.reduce((sum, w) => sum + w, 0) + GUTTER * (cols - 1) > width) continue;
		return Array.from({ length: rows }, (_, row) => {
			let line = "";
			for (let col = 0; col < cols; col++) {
				const index = col * rows + row;
				if (index >= cells.length) break;
				const next = index + rows < cells.length && col < cols - 1;
				line += next ? cells[index] + " ".repeat(colWidths[col]! - widths[index]! + GUTTER) : cells[index];
			}
			return line;
		});
	}
	return cells.map(text => truncate(text, width));
}

function paintChanges(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as unknown as ChangesTerm;
	const theme = cx.theme;
	const width = cx.width;
	const glyph = theme.fg("accent", theme.symbols.symbol(term.title === "Write" ? "tool.write" : "tool.edit"));
	let head = `${glyph} ${theme.style("toolTitle strong", term.title)} ${theme.fg("muted", term.count)}`;
	if (term.dir) head += `${theme.fg("dim", " in ")}${theme.fg("muted", term.dir)}`;
	const counts = stats(
		cx,
		term.files.reduce((sum, file) => sum + file.added, 0),
		term.files.reduce((sum, file) => sum + file.removed, 0),
	);
	if (counts) head += ` ${counts}`;
	const rows = wrap(head, width);
	if (isExpanded(props))
		return stack([{ rows }, ...node.children().map(child => toolCommandBlock(child, cx, width, true))], 1);
	const pad = " ".repeat(HANG);
	const inner = Math.max(1, width - HANG);
	const cells = term.files.map(file => cell(cx, file));
	let grid = columnRows(cells, inner);
	if (grid.length > FOLDED_ROWS) {
		// The most files the folded rows hold: fewer files can take more columns.
		let shown = cells.length - 1;
		while (shown > FOLDED_ROWS && columnRows(cells.slice(0, shown), inner).length > FOLDED_ROWS) shown--;
		grid = [
			...columnRows(cells.slice(0, shown), inner),
			theme.fg("muted", `${theme.symbols.ellipsis} ${cells.length - shown} more files`),
		];
	}
	for (const row of grid) rows.push(pad + row);
	return { rows };
}

defineToolLook("changes", { paint: paintChanges, margin: true, inset: true });

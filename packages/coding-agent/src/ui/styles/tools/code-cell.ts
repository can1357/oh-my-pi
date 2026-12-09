/**
 * Code and Markdown cells: a framed preview of source (highlighted, optionally
 * numbered with a hanging wrap) with an `Output` section, the frame headed by
 * the cell's language icon, status, `[i/n]` index and title, tinted by state.
 * Shared by the read and eval looks.
 */
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { type SelectionRow, selectionRowsOf, sliceSelection, wrapWithSelection } from "@oh-my-pi/pi-tui/term/selection";
import { highlightCode } from "@oh-my-pi/pi-tui/text/highlight";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import {
	expandHint,
	type FrameSection,
	frameBlock,
	frameInner,
	hangingWrap,
	hangingWrapBlock,
	statusIcon,
} from "./frame";

/** A cell's state. */
export type CellStatus = "pending" | "running" | "warning" | "complete" | "error";

/** What a cell shows. */
export interface CodeCell {
	readonly code: string;
	readonly language?: string;
	readonly index?: number;
	readonly total?: number;
	/** Styled title (drawn in the tool title color). */
	readonly title?: string;
	readonly status?: CellStatus;
	readonly duration?: number;
	readonly output?: string;
	readonly outputMaxLines?: number;
	readonly codeMaxLines?: number;
	/** Show the last `codeMaxLines` rows (the streaming edge) under an `… N earlier lines` marker. */
	readonly codeTail?: boolean;
	readonly expanded: boolean;
	/** Lead the head with the language icon. */
	readonly showLanguage?: boolean;
	readonly codeStartLine?: number;
	readonly codeLineNumbers?: readonly (number | null)[];
}

/** Lines of terminal text: CRLF split, a CR line keeps its last segment. */
export function terminalLines(text: string): string[] {
	return text.split(/\r?\n/u).map(line => {
		const at = line.lastIndexOf("\r");
		return at < 0 ? line : line.slice(at + 1);
	});
}

/** An output line in the tool output color, unless it carries its own styles. */
export function outputLine(theme: Theme, line: string): string {
	const normalized = replaceTabs(line);
	return normalized.includes("\x1b[") ? normalized : theme.fg("toolOutput", normalized);
}

function moreLines(count: number): string {
	return `… ${count} more ${count === 1 ? "line" : "lines"}`;
}

/** The cell's head: language icon, status (with its word while active), `[i/n]`, title; and the duration meta. */
export function cellHead(cx: PaintContext, cell: Omit<CodeCell, "code" | "expanded">): string {
	const theme = cx.theme;
	const parts: string[] = [];
	if (cell.showLanguage && cell.language) {
		const styled = (theme as { langIconStyled?: (lang: string) => string }).langIconStyled;
		const icon = styled
			? styled.call(theme, cell.language)
			: theme.fg("muted", theme.symbols.langIcon(cell.language));
		if (icon) parts.push(icon);
	}
	if (cell.status) {
		const icon = statusIcon(
			cx,
			cell.status === "complete"
				? "success"
				: cell.status === "error"
					? "error"
					: cell.status === "warning"
						? "warning"
						: cell.status === "running"
							? "running"
							: "pending",
		);
		parts.push(
			cell.status === "pending" || cell.status === "running" ? `${icon} ${theme.fg("muted", cell.status)}` : icon,
		);
	}
	if (cell.index !== undefined && cell.total !== undefined && cell.total > 1)
		parts.push(theme.fg("accent", `[${cell.index + 1}/${cell.total}]`));
	if (cell.title) parts.push(theme.fg("toolTitle", cell.title));
	const head = parts.length > 0 ? parts.join(" ") : theme.fg("toolTitle", "Code");
	if (cell.duration === undefined) return head;
	return `${head}${theme.symbols.symbol("sep.dot")}${theme.fg("dim", `(${formatDuration(cell.duration)})`)}`;
}

/** Frame border and tint of a cell state. */
export function cellFrame(status: CellStatus | undefined): { border: string; bg?: string } {
	switch (status) {
		case "complete":
			return { border: "dim", bg: "toolSuccessBg" };
		case "error":
			return { border: "error", bg: "toolErrorBg" };
		case "warning":
			return { border: "warning", bg: "toolPendingBg" };
		case "running":
		case "pending":
			return { border: "accent", bg: "toolPendingBg" };
		default:
			return { border: "dim" };
	}
}

/** A cell's output section lines: the head `outputMaxLines` lines (all when expanded) and a hidden-line note. */
export function cellOutputLines(
	theme: Theme,
	output: string | undefined,
	expanded: boolean,
	maxLines: number,
): string[] {
	if (!output?.trim()) return [];
	const lines = terminalLines(output).map(line => outputLine(theme, line));
	if (expanded || lines.length <= maxLines) return lines;
	const shown = lines.slice(0, Math.max(0, maxLines));
	const hidden = lines.length - shown.length;
	return [...shown, theme.fg("dim", `${moreLines(hidden)} ${expandHint(theme)}`)];
}

/** The source rows of a code cell at the frame's inner width. */
export function codeCellLines(cx: PaintContext, cell: CodeCell, width: number): string[] {
	const theme = cx.theme;
	const codeMax = cell.codeMaxLines ?? 12;
	const raw = terminalLines(replaceTabs(cell.code ?? ""));
	const shownCount = cell.expanded ? raw.length : Math.min(raw.length, codeMax);
	const hidden = raw.length - shownCount;
	const tail = cell.codeTail === true && !cell.expanded && hidden > 0;
	const start = tail ? raw.length - shownCount : 0;
	const code = highlightCode(raw.slice(start, start + shownCount).join("\n"), cell.language, theme);
	let numbers: readonly (number | null)[] | undefined;
	if (cell.codeLineNumbers) numbers = cell.codeLineNumbers.slice(start, start + shownCount);
	else if (cell.codeStartLine !== undefined)
		numbers = Array.from({ length: shownCount }, (_, i) => cell.codeStartLine! + start + i);
	let gutter = 0;
	if (numbers) {
		let max = 0;
		for (const n of numbers) if (n !== null && n !== undefined && n > max) max = n;
		if (max > 0) gutter = Math.max(2, String(max).length);
	}
	const lines: string[] = [];
	if (gutter > 0 && numbers) {
		for (let i = 0; i < code.length; i++) {
			const n = numbers[i];
			const label = n !== null && n !== undefined ? String(n).padStart(gutter, " ") : " ".repeat(gutter);
			lines.push(...hangingWrap(theme.fg("dim", `${label} `), " ".repeat(gutter + 1), code[i]!, frameInner(width)));
		}
	} else lines.push(...code);
	if (hidden > 0) {
		const pad = gutter > 0 ? " ".repeat(gutter + 1) : "";
		const hint = cell.expanded ? "" : ` ${expandHint(theme)}`;
		if (tail) lines.unshift(theme.fg("dim", `${pad}… ${hidden} earlier ${hidden === 1 ? "line" : "lines"}${hint}`));
		else lines.push(theme.fg("dim", `${pad}${moreLines(hidden)}${hint}`));
	}
	return lines;
}

/** The source block of a code cell at the frame's inner width, preserving soft wraps and excluding line-number gutters. */
function codeCellContentBlock(cx: PaintContext, cell: CodeCell, width: number): Block {
	const theme = cx.theme;
	const inner = Math.max(1, frameInner(width));
	const codeMax = cell.codeMaxLines ?? 12;
	const raw = terminalLines(replaceTabs(cell.code ?? ""));
	const shownCount = cell.expanded ? raw.length : Math.min(raw.length, codeMax);
	const hidden = raw.length - shownCount;
	const tail = cell.codeTail === true && !cell.expanded && hidden > 0;
	const start = tail ? raw.length - shownCount : 0;
	const code = highlightCode(raw.slice(start, start + shownCount).join("\n"), cell.language, theme);
	let numbers: readonly (number | null)[] | undefined;
	if (cell.codeLineNumbers) numbers = cell.codeLineNumbers.slice(start, start + shownCount);
	else if (cell.codeStartLine !== undefined)
		numbers = Array.from({ length: shownCount }, (_, i) => cell.codeStartLine! + start + i);
	let gutter = 0;
	if (numbers) {
		let max = 0;
		for (const n of numbers) if (n !== null && n !== undefined && n > max) max = n;
		if (max > 0) gutter = Math.max(2, String(max).length);
	}
	const rows: string[] = [];
	const selection: SelectionRow[] = [];
	if (gutter > 0 && numbers) {
		for (let i = 0; i < code.length; i++) {
			const n = numbers[i];
			const label = n !== null && n !== undefined ? String(n).padStart(gutter, " ") : " ".repeat(gutter);
			const wrapped = hangingWrapBlock(theme.fg("dim", `${label} `), " ".repeat(gutter + 1), code[i]!, inner, false);
			rows.push(...wrapped.rows);
			selection.push(...selectionRowsOf(wrapped));
		}
	} else {
		for (const line of code) {
			const wrapped = wrapWithSelection(line, inner);
			rows.push(...wrapped.rows);
			selection.push(...wrapped.selection);
		}
	}
	if (hidden > 0) {
		const padWidth = gutter > 0 ? gutter + 1 : 0;
		const pad = " ".repeat(padWidth);
		const hint = cell.expanded ? "" : ` ${expandHint(theme)}`;
		const label = tail
			? `… ${hidden} earlier ${hidden === 1 ? "line" : "lines"}${hint}`
			: `${moreLines(hidden)}${hint}`;
		const styledHint = theme.fg("dim", label);
		const wrappedHint =
			padWidth > 0 && inner > padWidth
				? (() => {
						const w = wrapWithSelection(styledHint, inner - padWidth, padWidth);
						return { rows: w.rows.map(r => `${pad}${r}`), selection: w.selection };
					})()
				: wrapWithSelection(theme.fg("dim", `${pad}${label}`), inner);
		if (tail) {
			rows.unshift(...wrappedHint.rows);
			selection.unshift(...wrappedHint.selection);
		} else {
			rows.push(...wrappedHint.rows);
			selection.push(...wrappedHint.selection);
		}
	}
	return { rows, selection };
}

/** A framed code cell as a `Block` at `width`. */
export function codeCellBlock(cx: PaintContext, cell: CodeCell, width: number): Block {
	const theme = cx.theme;
	const output = cellOutputLines(theme, cell.output, cell.expanded, cell.outputMaxLines ?? 6);
	const sections: FrameSection[] = [{ block: codeCellContentBlock(cx, cell, width) }];
	if (output.length > 0) sections.push({ label: theme.fg("toolTitle", "Output"), lines: output });
	return frameBlock(theme, width, { head: cellHead(cx, cell), sections, ...cellFrame(cell.status) });
}

/** A framed code cell at `width`. */
export function codeCellRows(cx: PaintContext, cell: CodeCell, width: number): string[] {
	return [...codeCellBlock(cx, cell, width).rows];
}

/** What a Markdown cell shows: pre-painted rows or a full `Block` carrying selection metadata. */
export type MarkdownCell = Omit<CodeCell, "code" | "language"> & {
	readonly rendered: readonly string[] | Pick<Block, "rows" | "selection">;
	readonly contentMaxLines?: number;
};

/** A framed Markdown cell as a `Block` at `width`. */
export function markdownCellBlock(cx: PaintContext, cell: MarkdownCell, width: number): Block {
	const theme = cx.theme;
	const max = cell.contentMaxLines ?? 12;
	const source: Pick<Block, "rows" | "selection"> = Array.isArray(cell.rendered)
		? { rows: cell.rendered }
		: (cell.rendered as Pick<Block, "rows" | "selection">);
	const keep = cell.expanded ? source.rows.length : Math.min(source.rows.length, max);
	const hidden = source.rows.length - keep;
	const rows = source.rows.slice(0, keep);
	const selection = source.selection ? sliceSelection(source.selection, 0, keep) : undefined;
	if (hidden > 0) {
		const hint = theme.fg("dim", `${moreLines(hidden)}${cell.expanded ? "" : ` ${expandHint(theme)}`}`);
		if (selection) {
			const wrappedHint = wrapWithSelection(hint, Math.max(1, frameInner(width)));
			rows.push(...wrappedHint.rows);
			selection.push(...wrappedHint.selection);
		} else {
			rows.push(hint);
		}
	}
	const output = cellOutputLines(theme, cell.output, cell.expanded, cell.outputMaxLines ?? 6);
	const sections: FrameSection[] = [selection ? { block: { rows, selection } } : { lines: rows }];
	if (output.length > 0) sections.push({ label: theme.fg("toolTitle", "Output"), lines: output });
	return frameBlock(theme, width, { head: cellHead(cx, cell), sections, ...cellFrame(cell.status) });
}

/** A framed Markdown cell at `width`: the rendered rows (cut to `contentMaxLines` collapsed) and the output. */
export function markdownCellRows(cx: PaintContext, cell: MarkdownCell, width: number): string[] {
	return [...markdownCellBlock(cx, cell, width).rows];
}

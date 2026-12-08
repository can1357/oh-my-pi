/**
 * Code and Markdown cells: a framed preview of source (highlighted, optionally
 * numbered with a hanging wrap) with an `Output` section, the frame headed by
 * the cell's language icon, status, `[i/n]` index and title, tinted by state.
 * Shared by the read and eval looks.
 */
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { highlightCode } from "@oh-my-pi/pi-tui/text/highlight";
import { replaceTabs, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { edgeLeadWidth, expandHint, type FrameSection, frameInner, frameRows, hangingWrap, statusIcon } from "./frame";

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
	/** Zero-based index inside `output` of a caller-supplied expand hint line while collapsed. */
	readonly outputHintLine?: number;
}

/** A painted framed code/Markdown cell with its structural disclosure row positions. */
export interface FramedCellResult {
	readonly rows: string[];
	/** Row indices of generated expand-hint lines inside `rows`. */
	readonly hintRows: readonly number[];
	/** Index of the closing frame border row inside `rows`. */
	readonly bottomRow: number;
	/** Visible cells of the non-selectable top-edge prefix (`╭─── ✔ `). */
	readonly headPrefixWidth: number;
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

/** The cell's head plus the visible width of its leading icon/status prefix. */
function cellHeadInfo(
	cx: PaintContext,
	cell: Omit<CodeCell, "code" | "expanded">,
): { readonly head: string; readonly prefixWidth: number } {
	const theme = cx.theme;
	const parts: string[] = [];
	const prefixParts: string[] = [];
	if (cell.showLanguage && cell.language) {
		const styled = (theme as { langIconStyled?: (lang: string) => string }).langIconStyled;
		const icon = styled
			? styled.call(theme, cell.language)
			: theme.fg("muted", theme.symbols.langIcon(cell.language));
		if (icon) {
			parts.push(icon);
			prefixParts.push(icon);
		}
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
		prefixParts.push(icon);
	}
	if (cell.index !== undefined && cell.total !== undefined && cell.total > 1)
		parts.push(theme.fg("accent", `[${cell.index + 1}/${cell.total}]`));
	if (cell.title) parts.push(theme.fg("toolTitle", cell.title));
	const baseHead = parts.length > 0 ? parts.join(" ") : theme.fg("toolTitle", "Code");
	const head =
		cell.duration === undefined
			? baseHead
			: `${baseHead}${theme.symbols.symbol("sep.dot")}${theme.fg("dim", `(${formatDuration(cell.duration)})`)}`;
	const prefixWidth = edgeLeadWidth(theme) + (prefixParts.length > 0 ? visibleWidth(`${prefixParts.join(" ")} `) : 0);
	return { head, prefixWidth };
}

/** The cell's head: language icon, status (with its word while active), `[i/n]`, title; and the duration meta. */
export function cellHead(cx: PaintContext, cell: Omit<CodeCell, "code" | "expanded">): string {
	return cellHeadInfo(cx, cell).head;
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

function cellOutputWithHint(
	theme: Theme,
	output: string | undefined,
	expanded: boolean,
	maxLines: number,
): { readonly rows: string[]; readonly hintLine?: number } {
	if (!output?.trim()) return { rows: [] };
	const lines = terminalLines(output).map(line => outputLine(theme, line));
	if (expanded || lines.length <= maxLines) return { rows: lines };
	const shown = lines.slice(0, Math.max(0, maxLines));
	const hidden = lines.length - shown.length;
	return {
		rows: [...shown, theme.fg("dim", `${moreLines(hidden)} ${expandHint(theme)}`)],
		hintLine: shown.length,
	};
}

/** A cell's output section lines: the head `outputMaxLines` lines (all when expanded) and a hidden-line note. */
export function cellOutputLines(
	theme: Theme,
	output: string | undefined,
	expanded: boolean,
	maxLines: number,
): string[] {
	return cellOutputWithHint(theme, output, expanded, maxLines).rows;
}

function codeCellLinesWithHint(
	cx: PaintContext,
	cell: CodeCell,
	width: number,
): { readonly rows: string[]; readonly hintLine?: number } {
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
	let hintLine: number | undefined;
	if (hidden > 0) {
		const pad = gutter > 0 ? " ".repeat(gutter + 1) : "";
		const hint = cell.expanded ? "" : ` ${expandHint(theme)}`;
		if (tail) {
			lines.unshift(theme.fg("dim", `${pad}… ${hidden} earlier ${hidden === 1 ? "line" : "lines"}${hint}`));
			hintLine = 0;
		} else {
			hintLine = lines.length;
			lines.push(theme.fg("dim", `${pad}${moreLines(hidden)}${hint}`));
		}
	}
	return { rows: lines, hintLine: cell.expanded ? undefined : hintLine };
}

/** The source rows of a code cell at the frame's inner width. */
export function codeCellLines(cx: PaintContext, cell: CodeCell, width: number): string[] {
	return codeCellLinesWithHint(cx, cell, width).rows;
}

function sectionWithHint(lines: readonly string[], hintLine: number | undefined, label?: string): FrameSection {
	const tags =
		hintLine !== undefined && hintLine >= 0 && hintLine < lines.length
			? lines.map((_, index) => (index === hintLine ? "expand-hint" : undefined))
			: undefined;
	return {
		...(label !== undefined ? { label } : {}),
		lines,
		...(tags ? { tags } : {}),
	};
}

function paintCellFrame(
	theme: Theme,
	width: number,
	head: string,
	headPrefixWidth: number,
	sections: readonly FrameSection[],
	status: CellStatus | undefined,
): FramedCellResult {
	const rowTags: (string | undefined)[] = [];
	const rows = frameRows(theme, width, { head, sections, ...cellFrame(status) }, rowTags);
	const hintRows: number[] = [];
	for (let i = 0; i < rowTags.length; i++) {
		if (rowTags[i] === "expand-hint") hintRows.push(i);
	}
	return { rows, hintRows, bottomRow: rows.length - 1, headPrefixWidth };
}

/** A framed code cell at `width` with structural hint and border row indices. */
export function codeCellPainted(cx: PaintContext, cell: CodeCell, width: number): FramedCellResult {
	const theme = cx.theme;
	const code = codeCellLinesWithHint(cx, cell, width);
	const output = cellOutputWithHint(theme, cell.output, cell.expanded, cell.outputMaxLines ?? 6);
	const outputHintLine = cell.expanded ? undefined : (output.hintLine ?? cell.outputHintLine);
	const sections: FrameSection[] = [sectionWithHint(code.rows, code.hintLine)];
	if (output.rows.length > 0)
		sections.push(sectionWithHint(output.rows, outputHintLine, theme.fg("toolTitle", "Output")));
	const { head, prefixWidth } = cellHeadInfo(cx, cell);
	return paintCellFrame(theme, width, head, prefixWidth, sections, cell.status);
}

/** A framed code cell at `width`. */
export function codeCellRows(cx: PaintContext, cell: CodeCell, width: number): string[] {
	return codeCellPainted(cx, cell, width).rows;
}

/** A framed Markdown cell at `width` with structural hint and border row indices. */
export function markdownCellPainted(
	cx: PaintContext,
	cell: Omit<CodeCell, "code" | "language"> & {
		readonly rendered: readonly string[];
		readonly contentMaxLines?: number;
	},
	width: number,
): FramedCellResult {
	const theme = cx.theme;
	const max = cell.contentMaxLines ?? 12;
	const shown = cell.expanded ? [...cell.rendered] : cell.rendered.slice(0, max);
	const hidden = cell.rendered.length - shown.length;
	let bodyHintLine: number | undefined;
	if (hidden > 0) {
		if (!cell.expanded) bodyHintLine = shown.length;
		shown.push(theme.fg("dim", `${moreLines(hidden)}${cell.expanded ? "" : ` ${expandHint(theme)}`}`));
	}
	const output = cellOutputWithHint(theme, cell.output, cell.expanded, cell.outputMaxLines ?? 6);
	const outputHintLine = cell.expanded ? undefined : (output.hintLine ?? cell.outputHintLine);
	const sections: FrameSection[] = [sectionWithHint(shown, bodyHintLine)];
	if (output.rows.length > 0)
		sections.push(sectionWithHint(output.rows, outputHintLine, theme.fg("toolTitle", "Output")));
	const { head, prefixWidth } = cellHeadInfo(cx, cell);
	return paintCellFrame(theme, width, head, prefixWidth, sections, cell.status);
}

/** A framed Markdown cell at `width`: the rendered rows (cut to `contentMaxLines` collapsed) and the output. */
export function markdownCellRows(
	cx: PaintContext,
	cell: Omit<CodeCell, "code" | "language"> & {
		readonly rendered: readonly string[];
		readonly contentMaxLines?: number;
	},
	width: number,
): string[] {
	return markdownCellPainted(cx, cell, width).rows;
}

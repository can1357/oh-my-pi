/**
 * Framed extension and hook messages (`card` roles `omp.custom`,
 * `omp.hook`): a rounded outline in the border
 * color around a `customMessageBg` fill, one row and one cell of padding
 * inside; the bold `customMessageLabel` type tag (with its glyph) and a blank
 * row, then the body as Markdown in `customMessageText`, folded to its first
 * lines and a `…` row while collapsed.
 *
 * An extension renderer's nodes (`col` with the same roles) are drawn one
 * cell in from the left, like other transcript text; a rows object (`canvas`)
 * keeps the full width, flush at the left edge.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import {
	appendSelection,
	BLANK_LINE_ROW,
	clipSelection,
	DECORATIVE_ROW,
	offsetSelection,
	selectableSpanRow,
	type SelectionRow,
	selectionRowsOf,
	wrapWithSelection,
} from "@oh-my-pi/pi-tui/term/selection";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/index";
import { replaceTabs, spaces, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { terminalPaddingX } from "../terminal-padding";
import { fillRow, propsOf, termOf } from "./fill";

interface FrameTerm {
	glyph?: string;
	icon?: string;
	tag: string;
	border: string;
	collapseAfterLines?: number;
}

/** Rows of `content` inside a rounded outline in `border` around a `bg` fill with one cell of padding. */
export function outlinedRows(
	theme: Theme,
	content: readonly string[],
	width: number,
	border: string,
	bg: string,
): string[] {
	const box = theme.symbols.box;
	const inner = Math.max(0, width - 2);
	const edge = theme.fg(border, box.vertical);
	return [
		theme.fg(border, `${box.topLeft}${box.horizontal.repeat(inner)}${box.topRight}`),
		...content.map(row => `${edge}${fillRow(theme, bg, row === "" ? "" : ` ${row}`, inner)}${edge}`),
		theme.fg(border, `${box.bottomLeft}${box.horizontal.repeat(inner)}${box.bottomRight}`),
	];
}

function paintFrameCard(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const props = propsOf<{ head: unknown; collapsed: boolean }>(node);
	const term = termOf<FrameTerm>(node);
	const contentWidth = Math.max(1, cx.width - 4);
	const content: string[] = [""];
	const innerSelection: SelectionRow[] = [DECORATIVE_ROW];
	let nextTableId = 0;
	if (props.head !== undefined) {
		const glyph = term.glyph ?? (term.icon ? theme.symbols.icon(term.icon) : "");
		const tag = glyph ? `${glyph} ${term.tag ?? ""}` : (term.tag ?? "");
		const wrappedTag = wrapWithSelection(theme.fg("customMessageLabel", `\x1b[1m${tag}\x1b[22m`), contentWidth);
		content.push(...wrappedTag.rows, "");
		innerSelection.push(...wrappedTag.selection, BLANK_LINE_ROW);
	}
	const body = node.children().find(child => child.kind === "md");
	let text = body ? (propsOf<{ text: string }>(body).text ?? "") : "";
	const fold = term.collapseAfterLines;
	let folded = false;
	if (fold !== undefined && props.collapsed === true) {
		const lines = text.split("\n");
		folded = lines.length > fold;
		if (folded) text = lines.slice(0, fold).join("\n");
	}
	const frame = renderMarkdownFrame(replaceTabs(text), contentWidth, {
		theme,
		textStyle: "customMessageText",
		hyperlinks: cx.hyperlinks,
	});
	const bodyOffset = content.length;
	content.push(...frame.rows);
	nextTableId = appendSelection(innerSelection, selectionRowsOf(frame), bodyOffset, 0, nextTableId);
	void nextTableId;
	if (folded) {
		content.push("…");
		innerSelection.push(selectableSpanRow(0, 1));
	}
	content.push("");
	innerSelection.push(DECORATIVE_ROW);
	const colOffset = visibleWidth(theme.symbols.box.vertical) + 1;
	const selection: SelectionRow[] = [
		DECORATIVE_ROW,
		...offsetSelection(clipSelection(innerSelection, contentWidth), 1, colOffset),
		DECORATIVE_ROW,
	];
	return {
		rows: outlinedRows(theme, content, cx.width, term.border ?? "borderMuted", "customMessageBg"),
		selection,
	};
}

function paintFrameCustom(node: UiNode, cx: PaintContext): Block {
	const inner = Math.max(1, cx.width - 2);
	const block = stack(
		node.children().map(child => {
			// A rows object owns its columns, as the old frame drew its component.
			if (child.kind === "canvas") return cx.paint(child, cx.width);
			const painted = cx.paint(child, inner);
			return {
				rows: painted.rows.map(row => (row === "" ? row : ` ${row}`)),
				selection: offsetSelection(selectionRowsOf(painted), 0, 1),
			};
		}),
		0,
	);
	return { rows: block.rows, ...(block.selection ? { selection: block.selection } : {}) };
}

for (const role of ["omp.custom", "omp.hook"]) {
	defineRolePainter("card", role, paintFrameCard);
	defineRolePainter("col", role, paintFrameCustom);
}
defineRolePainter("col", "omp.custom.delegation", paintFrameCustom);

defineRolePainter("row", "omp.user.spoken", (node, cx): Block => {
	if (cx.width <= 0) return EMPTY_BLOCK;
	const margin = Math.min(terminalPaddingX(), Math.floor((cx.width - 1) / 2));
	const available = cx.width - 2 * margin;
	const inset = available >= 3 ? 1 : 0;
	const { rows } = cx.paint(node.children()[0]!, available - 2 * inset);
	if (!rows.length) return EMPTY_BLOCK;
	const content = rows.reduce((width, row) => Math.max(width, visibleWidth(row)), 0);
	const width = content + 2 * inset;
	const lead = spaces(available - width + margin);
	const side = spaces(inset);
	return { rows: rows.map(row => `${lead}${fillRow(cx.theme, "userMessageBg", `${side}${row}`, width)}`) };
});

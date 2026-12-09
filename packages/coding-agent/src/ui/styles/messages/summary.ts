/** History-collapse summaries (`omp.compaction`, `omp.handoff`, `omp.branch`): a centered ruled label, the detail when expanded. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import {
	type MarkdownCodeBlock,
	renderMarkdownFrame,
	shiftMarkdownCodeBlocks,
} from "@oh-my-pi/pi-tui/text/markdown/index";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { SummaryTerm } from "../../transcript/messages/summaries";
import { expandKeyLabel } from "../../keys/hints";
import { fillRow, propsOf, termOf } from "./fill";

function dividerRow(cx: PaintContext, term: Partial<SummaryTerm>): string {
	const theme = cx.theme;
	const glyph = term.glyph ? theme.symbols.icon(term.glyph) : "";
	let label = glyph ? `${glyph} ${term.label ?? ""}` : (term.label ?? "");
	if (term.warning) label += ` ${theme.fg("warning", theme.symbols.icon("status.warning"))}`;
	const hint = `${theme.symbols.symbol("sep.dot").trim()} ${expandKeyLabel(theme)}`;
	const remaining = cx.width - visibleWidth(`${label} ${hint}`) - 2;
	if (remaining < 4) return theme.fg("muted", label);
	const left = Math.floor(remaining / 2);
	const rule = theme.symbols.box.horizontal;
	return `${theme.fg("dim", rule.repeat(left))} ${theme.fg("muted", label)} ${theme.fg("dim", hint)} ${theme.fg("dim", rule.repeat(remaining - left))}`;
}

function detailBoxBlock(
	cx: PaintContext,
	markdown: string,
): { readonly rows: string[]; readonly codeBlocks?: readonly MarkdownCodeBlock[] } {
	const theme = cx.theme;
	const frame = renderMarkdownFrame(markdown, Math.max(1, cx.width - 2), {
		theme,
		textStyle: "customMessageText",
		hyperlinks: cx.hyperlinks,
	});
	const codeBlocks = shiftMarkdownCodeBlocks(frame.codeBlocks, 1);
	return {
		rows: ["", ...frame.rows.map(row => ` ${row}`), ""].map(row => fillRow(theme, "customMessageBg", row, cx.width)),
		...(codeBlocks ? { codeBlocks } : {}),
	};
}

/** `markdown` in a `customMessageBg` box with one row and one cell of padding. */
export function detailBox(cx: PaintContext, markdown: string): string[] {
	return detailBoxBlock(cx, markdown).rows;
}

function paintSummary(node: UiNode, cx: PaintContext): Block {
	const term = termOf<SummaryTerm>(node);
	const rows = ["", dividerRow(cx, term), ""];
	let codeBlocks: readonly MarkdownCodeBlock[] | undefined;
	if (propsOf<{ collapsed: boolean }>(node).collapsed === false) {
		const detail = detailBoxBlock(cx, term.detail ?? "");
		codeBlocks = shiftMarkdownCodeBlocks(detail.codeBlocks, rows.length);
		rows.push(...detail.rows);
	}
	return { rows, ...(codeBlocks ? { codeBlocks } : {}) };
}

for (const role of ["omp.compaction", "omp.handoff", "omp.branch"]) defineRolePainter("section", role, paintSummary);

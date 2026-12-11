/**
 * History-collapse summaries (`omp.compaction`, `omp.handoff`, `omp.branch`) and a subagent's shared context
 * (`omp.task.context`): a centered ruled label, the detail when expanded.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/index";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { SummaryTerm } from "../../transcript/messages/summaries";
import { expandKeyLabel } from "../../keys/hints";
import { fillRow, propsOf, termOf } from "./fill";

/** `· ⌃O`: the expansion key after a folded label. */
export function expandHint(theme: Theme): string {
	return `${theme.symbols.symbol("sep.dot").trim()} ${expandKeyLabel(theme)}`;
}

function dividerRow(cx: PaintContext, term: Partial<SummaryTerm>, expandable: boolean): string {
	const theme = cx.theme;
	const glyph = term.glyph ? theme.symbols.icon(term.glyph) : "";
	let label = glyph ? `${glyph} ${term.label ?? ""}` : (term.label ?? "");
	if (term.warning) label += ` ${theme.fg("warning", theme.symbols.icon("status.warning"))}`;
	const hint = expandable ? ` ${expandHint(theme)}` : "";
	const remaining = cx.width - visibleWidth(label + hint) - 2;
	if (remaining < 4) return theme.fg("muted", label);
	const left = Math.floor(remaining / 2);
	const rule = theme.symbols.box.horizontal;
	return `${theme.fg("dim", rule.repeat(left))} ${theme.fg("muted", label)}${theme.fg("dim", hint)} ${theme.fg("dim", rule.repeat(remaining - left))}`;
}

/** `markdown` in a `customMessageBg` box with one row and one cell of padding. */
export function detailBox(cx: PaintContext, markdown: string): string[] {
	const theme = cx.theme;
	const { rows } = renderMarkdownFrame(markdown, Math.max(1, cx.width - 2), {
		theme,
		textStyle: "customMessageText",
		hyperlinks: cx.hyperlinks,
	});
	return ["", ...rows.map(row => ` ${row}`), ""].map(row => fillRow(theme, "customMessageBg", row, cx.width));
}

function paintSummary(node: UiNode, cx: PaintContext): Block {
	const term = termOf<SummaryTerm>(node);
	const { collapsible, collapsed } = propsOf<{ collapsible?: boolean; collapsed?: boolean }>(node);
	const rows = ["", dividerRow(cx, term, !!collapsible), ""];
	if (collapsible && collapsed === false) rows.push(...detailBox(cx, term.detail ?? ""));
	return { rows };
}

for (const role of ["omp.compaction", "omp.handoff", "omp.branch", "omp.task.context"]) {
	defineRolePainter("section", role, paintSummary);
}

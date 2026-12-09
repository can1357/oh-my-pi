/**
 * The `mcp` look: `🔌 server/tool` (spinner while streaming, `⏳` pending),
 * the pending call's args summary on a branch, then the output: JSON as a
 * tree, text as muted lines or Markdown (four collapsed, twelve expanded, then
 * `… N more lines`), the args listed above it when expanded, an expand hint
 * while collapsed.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext, ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { jsonRows } from "@oh-my-pi/pi-tui/term/painters/json";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { argsSummaryCells } from "../../tools/args";
import type { McpTerm } from "../../tools/mcp";
import { COLLAPSED_JSON, EXPANDED_JSON, expandHint, hangingWrap, moreLinesHint, spinnerGlyph } from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/index";

/** Fewest cells a pending call's args summary gets. */
const SUMMARY_MIN = 20;
/** Output lines shown collapsed / expanded. */
const COLLAPSED_LINES = 4;
const EXPANDED_LINES = 12;

function paintMcp(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = (props.term ?? { look: "mcp" }) as McpTerm;
	const theme = cx.theme;
	const title = theme.fg("accent", styledText(theme, props.title));
	const foldable = props.collapsible === true || props.term?.foldable === true;
	const expanded = isExpanded(props);
	// The call's part: its head never animates, and its args summary hangs under it.
	const callRows: string[] = [];
	const pendingGlyph = theme.fg("muted", theme.symbols.symbol("status.pending"));
	if (term.call || !term.result) {
		const callTitle = term.callTitle === undefined ? title : theme.fg("accent", term.callTitle);
		callRows.push(...wrap(`${pendingGlyph} ${callTitle}`, cx.width));
		// The summary gets at least SUMMARY_MIN cells; a narrower row wraps it under the branch.
		if (term.args) {
			const summary = argsSummaryCells(term.args, Math.max(SUMMARY_MIN, cx.width - 4));
			callRows.push(
				...hangingWrap(
					` ${theme.fg("dim", theme.symbols.symbol("tree.last"))} `,
					"    ",
					theme.fg("dim", summary),
					cx.width,
				),
			);
		}
	}
	if (!term.result) {
		return {
			rows: callRows,
			heading: callRows.length,
			...(foldable && callRows.length > 0
				? {
						toggles: [
							{
								row: 0,
								height: 1,
								col: 0,
								width: visibleWidth(`${pendingGlyph} `),
								node,
								collapsed: expanded,
							},
						],
					}
				: {}),
		};
	}
	const glyph =
		props.status === "running"
			? spinnerGlyph(cx)
			: props.status === "cancelled"
				? theme.fg("muted", theme.symbols.symbol("status.pending"))
				: term.error !== undefined
					? theme.fg("error", theme.symbols.symbol("status.error"))
					: theme.fg("accent", theme.symbols.symbol("tool.mcp"));
	const resultHeadRow = callRows.length;
	const rows = [...callRows, ...wrap(`${glyph} ${title}`, cx.width)];
	const heading = rows.length;
	const output: string[] = [];
	let hint: string | undefined;
	if (term.json !== undefined) {
		// Tree rows are cut to the width: a wrapped row would restart left of its gutter.
		const tree = jsonRows(theme, term.json, expanded ? EXPANDED_JSON : COLLAPSED_JSON).rows;
		output.push(...tree.map(row => truncate(row, cx.width)));
		if (!expanded) hint = expandHint(theme);
	} else {
		const text = term.error ?? term.text;
		if (text === undefined) output.push(theme.fg("dim", "(no output)"));
		else {
			const lines =
				term.markdown && term.error === undefined
					? renderMarkdownFrame(text, cx.width, {
							theme,
							hyperlinks: cx.hyperlinks,
						}).rows.map(row => row.trimEnd())
					: text.split("\n").map(line => theme.fg("muted", replaceTabs(line.trimEnd())));
			const limit = expanded ? EXPANDED_LINES : COLLAPSED_LINES;
			const hidden = Math.max(0, lines.length - limit);
			output.push(...lines.slice(0, lines.length - hidden));
			if (hidden > 0)
				hint = expanded
					? theme.fg("dim", `${theme.symbols.ellipsis} ${hidden} more lines`)
					: moreLinesHint(theme, hidden);
			else if (!expanded) hint = expandHint(theme);
		}
	}
	const lines =
		expanded && term.args
			? [
					theme.fg("dim", "Args"),
					...jsonRows(theme, term.args, EXPANDED_JSON).rows.map(row => truncate(row, cx.width)),
					"",
					...output,
				]
			: output;
	for (const line of lines) rows.push(...(line === "" ? [""] : wrap(line, cx.width)));
	const toggles: ToggleTarget[] = [];
	if (foldable) {
		if (callRows.length > 0) {
			toggles.push({
				row: 0,
				height: 1,
				col: 0,
				width: visibleWidth(`${pendingGlyph} `),
				node,
				collapsed: expanded,
			});
		}
		if (rows.length > resultHeadRow) {
			toggles.push({
				row: resultHeadRow,
				height: 1,
				col: 0,
				width: visibleWidth(`${glyph} `),
				node,
				collapsed: expanded,
			});
		}
	}
	if (hint) {
		const hintStart = rows.length;
		rows.push(...wrap(hint, cx.width));
		if (foldable && !expanded && rows.length > hintStart) {
			toggles.push({ row: hintStart, height: rows.length - hintStart, node, collapsed: false });
		}
	}
	return { rows, heading, ...(foldable ? { toggles } : {}) };
}

defineToolLook("mcp", { paint: paintMcp, boxed: true });

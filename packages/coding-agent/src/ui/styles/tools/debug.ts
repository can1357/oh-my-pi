/** The `debug` look: a pending one-liner, or a card with the session snapshot and the capped output. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { DebugTerm } from "../../tools/debug";
import { edgePrefixWidth, expandHint, framedToolToggles, type FrameSection, frameRows, spinnerGlyph } from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";

/** Output lines shown collapsed / expanded. */
const COLLAPSED_LINES = 3;
const EXPANDED_LINES = 12;

function paintDebug(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as DebugTerm | undefined;
	if (!term) return { rows: [] };
	const theme = cx.theme;
	const foldable = props.collapsible === true || props.term?.foldable === true;
	const expanded = isExpanded(props);
	if (!term.result) {
		const glyph = theme.fg("muted", theme.symbols.symbol("status.pending"));
		const rows = wrap(`${glyph} ${theme.fg("accent", "Debug")}: ${theme.fg("muted", term.description)}`, cx.width);
		return {
			rows,
			...(foldable && rows.length > 0
				? {
						toggles: [{ row: 0, height: 1, col: 0, width: visibleWidth(`${glyph} `), node, collapsed: expanded }],
					}
				: {}),
		};
	}
	const failed = props.tone === "error";
	const glyph =
		props.status === "running"
			? spinnerGlyph(cx)
			: failed
				? theme.fg("error", theme.symbols.symbol("status.error"))
				: theme.fg("accent", theme.symbols.symbol("tool.debug"));
	const sections: FrameSection[] = [];
	if (term.session && term.session.length > 0) {
		sections.push({
			label: "Session",
			lines: term.session.map(fact =>
				fact.label === "Session" ? `Session ${fact.value}` : `${fact.label}: ${fact.value}`,
			),
		});
	}
	let lines: string[];
	let hasHint = false;
	if (!term.output) lines = ["No output"];
	else {
		const all = term.output.split("\n").map(line => replaceTabs(line));
		const limit = expanded ? EXPANDED_LINES : COLLAPSED_LINES;
		lines = all.slice(0, limit);
		const hidden = all.length - lines.length;
		if (hidden > 0) {
			const more = `${theme.symbols.ellipsis} ${hidden} more lines`;
			lines.push(`${theme.fg("muted", `${more} `)}${expanded ? "" : expandHint(theme)}`);
			hasHint = !expanded;
		}
	}
	sections.push({
		label: "Output",
		lines,
		...(hasHint ? { tags: lines.map((_, i) => (i === lines.length - 1 ? "expand-hint" : undefined)) } : {}),
	});
	const rowTags: (string | undefined)[] = [];
	const rows = frameRows(
		theme,
		cx.width,
		{
			head: `${glyph} Debug ${term.action}`,
			sections,
			border: failed ? "error" : props.status === "running" ? "accent" : "dim",
		},
		rowTags,
	);
	return {
		rows,
		...(foldable
			? {
					toggles: framedToolToggles(node, rows, {
						foldable,
						expanded,
						headWidth: edgePrefixWidth(theme, glyph),
						rowTags,
					}),
				}
			: {}),
	};
}

defineToolLook("debug", { paint: paintDebug, margin: true, animated: true });

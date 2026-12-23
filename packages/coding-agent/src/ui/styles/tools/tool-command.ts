/** `tool-command`: a tool command invoked inside a bash run, drawn as its tool's look ({@link toolCommandRows}). */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import type { ToolCommandTerm } from "../../tools/tool-command";
import { defaultCard, defaultCardRows, tint } from "./default";
import { paintLegacyParts } from "./legacy";
import { statusGlyph, statusIcon, statusLine, toolIcon } from "./frame";
import { defineToolLook, isExpanded, toolLook, toolProps } from "./look";

/** A nested command's glyph: its tool's icon, muted as eval's call rows draw it, or the error glyph when it failed. */
function commandGlyph(cx: PaintContext, term: ToolCommandTerm): string {
	return term.exitCode === 0 ? cx.theme.fg("muted", toolIcon(cx.theme, term.icon)) : statusIcon(cx, "error");
}

/** The `--help` row. */
function helpRow(cx: PaintContext, term: ToolCommandTerm, width: number): string {
	const theme = cx.theme;
	const line = statusLine(theme, {
		glyph: commandGlyph(cx, term),
		title: term.commandLabel,
		description: theme.fg("dim", "--help"),
	});
	return truncate(line, width);
}

/** A nested tool command card inside a shell run, at `width`. */
export function toolCommandRows(node: UiNode, cx: PaintContext, width: number, expanded: boolean): readonly string[] {
	const term = (node.props() as { term?: ToolCommandTerm & { tone?: string } }).term;
	if (!term) return [];
	if (term.mode === "help") return [helpRow(cx, term, width)];
	if (term.mode === "legacy") return paintLegacyParts(cx, term.parts ?? [], width).rows;
	const inner = term.inner && term.inner !== "default" ? toolLook(term.inner) : undefined;
	// The wrapped tool's look at the nested card's width (getters keep reading the paint environment).
	if (inner)
		return inner.paint(node, Object.create(cx, { width: { value: Math.max(1, width), enumerable: true } })).rows;
	// Inside the shell frame the card is bare: the frame already boxes it, so no tint or pad; collapsed, one row.
	return defaultCardRows(
		cx.theme,
		{
			glyph: commandGlyph(cx, term),
			title: term.commandLabel,
			args: term.args,
			expanded,
			inline: true,
			body: node.children().slice(1),
		},
		width,
	);
}

function paintToolCommand(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as ToolCommandTerm | undefined;
	if (!term) return { rows: [] };
	if (term.mode === "help") return { rows: [helpRow(cx, term, cx.width)] };
	if (term.mode === "legacy") return paintLegacyParts(cx, term.parts ?? [], cx.width);
	const inner = term.inner && term.inner !== "default" ? toolLook(term.inner) : undefined;
	if (inner) return inner.paint(node, cx);
	return defaultCard(
		cx.theme,
		{
			glyph: statusGlyph(node, cx),
			title: styledText(cx.theme, props.title),
			tint: tint(props),
			args: term.args,
			expanded: isExpanded(props),
			body: node.children(),
		},
		cx.width,
	);
}

defineToolLook("tool-command", { paint: paintToolCommand });

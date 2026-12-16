/**
 * The `context_notes` look: a one-row status head (`Context notes save`), an
 * error under it, and the notebook text only when expanded (collapsed, an
 * expand hint stands in for it). Never the call's raw args.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { ContextNotesTerm } from "../../tools/context-notes";
import { expandHint, statusGlyph, statusLine } from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";

function paintContextNotes(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as ContextNotesTerm | undefined;
	if (!term) return { rows: [] };
	const theme = cx.theme;
	const rows = [
		truncate(
			statusLine(theme, { glyph: statusGlyph(node, cx), title: "Context notes", meta: [term.outcome] }),
			cx.width,
			"",
		),
	];
	const indented = (text: string, color: string): void => {
		for (const line of replaceTabs(sanitizeText(text)).split("\n"))
			rows.push(...wrap(`  ${theme.fg(color, line)}`, cx.width));
	};
	if (term.error !== undefined) indented(term.error, "error");
	if (term.note) {
		if (isExpanded(props)) indented(term.note, "toolOutput");
		else rows.push(truncate(`  ${expandHint(theme)}`, cx.width, ""));
	}
	return { rows };
}

defineToolLook("context_notes", { paint: paintContextNotes, margin: true });

/**
 * The startup changelog's terminal look (`card` `omp.changelog`): a rule, the head in bold accent with the standard
 * inset, a blank row, the card's `term.notes` (its native sections are not drawn), a blank row and a closing rule.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import type { TspText } from "@oh-my-pi/pi-wire";
import { paddedText, propsOf, termOf } from "./fill";

function paintChangelog(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const rule = theme.fg("border", theme.symbols.box.horizontal.repeat(cx.width));
	const head = theme.style("accent strong", styledText(theme, propsOf<{ head: TspText }>(node).head));
	const notes = termOf<{ notes: UiNode }>(node).notes;
	const rows = notes ? cx.paint(notes, cx.width).rows : [];
	return { rows: [rule, ...paddedText(head, cx.width), "", ...rows, "", rule] };
}

defineRolePainter("card", "omp.changelog", paintChangelog);

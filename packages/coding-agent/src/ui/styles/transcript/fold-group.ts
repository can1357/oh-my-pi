/**
 * `omp.fold-group`: a fold group's terminal row, `• Worked for 4m · Bash ×3 · Read ×1`
 * (the dim bullet and muted summary tucked cards share), `• Folded` when nothing
 * carries a time. Reads {@link FoldGroupTerm}; head and meta come from the same
 * helpers Tern's card receives.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { type FoldGroupTerm, foldGroupLabel, foldGroupMeta } from "../../transcript/fold-group";
import { termOf } from "../messages/fill";

function paintFoldGroup(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const term = termOf<FoldGroupTerm>(node);
	const meta = foldGroupMeta(term);
	const rest = meta !== undefined ? theme.fg("dim", ` · ${meta}`) : "";
	return { rows: [truncate(`${theme.fg("dim", "•")} ${theme.fg("muted", foldGroupLabel(term))}${rest}`, cx.width)] };
}

defineRolePainter("card", "omp.fold-group", paintFoldGroup);

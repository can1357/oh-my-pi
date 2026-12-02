import type { EditableField } from "@oh-my-pi/pi-tui";
import { within } from "../ui/shell";
import type { InteractiveModeContext } from "./types";

/**
 * The text field the keyboard types into: the focused one (see `Shell.editableField`), or the
 * composer's while a dialog that hands it typing (the approval prompt) holds the focus, since that
 * dialog has no field of its own. Dictation and copy-prompt both act on it.
 */
export function focusedField(
	ctx: Pick<InteractiveModeContext, "shell" | "composer" | "composerOwner">,
): EditableField | null {
	const field = ctx.shell.editableField();
	if (field) return field;
	const focused = ctx.shell.focused();
	const owner = ctx.composerOwner;
	if (!focused || !owner?.owns() || (focused !== owner.node && !within(focused, owner.node))) return null;
	return ctx.shell.editableField(ctx.composer.field);
}

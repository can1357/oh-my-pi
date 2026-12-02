/** @jsxImportSource @oh-my-pi/pi-tui */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import type { VimEditor } from "../../composer/vim-editor";
import { actionKey, kbdOf } from "../../keys/hints";
import { ActionButton } from "../../overlays/panels/common";
import { keyTitle } from "../../styles/panels/common";
import type { NoteEditor } from "./note-editor";

/** The same configurable actions appear in terminal hints and on native note controls. */
export function noteEditHint(suffix = ""): string {
	const save = actionKey("tui.input.submit");
	const keep = actionKey("tui.select.cancel");
	const saveHint = save ? `${save} save` : "Save";
	const keepHint = keep ? `${keep} keep saved note` : "Keep saved note";
	return `${saveHint} · blank removes · ${keepHint}${suffix}`;
}

/** A text box's Vim state as Tern shows it: the mode badge and, in Visual modes, the selection's anchor. */
export function vimInputProps(vim: VimEditor | undefined, cursor: number): { mode?: string; anchor?: number } {
	if (!vim) return {};
	const mode = vim.mode();
	if (mode === "normal") return { mode: "NORMAL" };
	const anchor = vim.anchorOffset();
	const selection = vim.selection();
	if (anchor === null || selection === null) return {};
	// Tern selects from the anchor to the caret; Visual line mode reaches the far end of the anchor's line.
	if (mode === "visual") return { mode: "VISUAL", anchor };
	return { mode: "VISUAL", anchor: anchor <= cursor ? selection.from : selection.to };
}

/** The native field for one note opening, with Vim state and stale-edit protection. */
export function NoteField<T extends object>(props: {
	readonly editor: NoteEditor<T>;
	readonly target: T;
	readonly nodeKey: string;
	readonly maxLines: number;
	readonly placeholder?: string;
}): JSXNode {
	return (
		<col role="omp.field">
			{() => {
				const draft = props.editor.draft();
				if (draft?.target !== props.target) return null;
				return (
					<editor
						key={props.nodeKey}
						sendable={false}
						maxLines={props.maxLines}
						placeholder={props.placeholder}
						text={draft.line.text}
						cursor={draft.line.cursor}
						onEdit={edit => props.editor.edit(props.target, edit)}
						{...vimInputProps(props.editor.vim, draft.line.cursor)}
					/>
				);
			}}
		</col>
	);
}

/** Keep and Save controls with the same bindings as the terminal editor. */
export function NoteActions(props: { readonly keepId: string; readonly hint: string }): JSXNode {
	const keybindings = getKeybindings();
	const [keep] = keybindings.keysFor("tui.select.cancel");
	const [save] = keybindings.keysFor("tui.input.submit");
	return (
		<row key="actions" motionKey="actions" role="omp.actions" align="center" gap="sm">
			<text role="omp.ask.note" text={props.hint} />
			<ActionButton
				id={props.keepId}
				label="Keep"
				title={keep ? `Keep  ${keyTitle(keep)}` : "Keep saved note"}
				keys={keep ? kbdOf(keep) : undefined}
			/>
			<ActionButton
				id="save-note"
				label="Save"
				title={save ? `Save  ${keyTitle(save)}` : "Save note"}
				keys={save ? kbdOf(save) : undefined}
			/>
		</row>
	);
}

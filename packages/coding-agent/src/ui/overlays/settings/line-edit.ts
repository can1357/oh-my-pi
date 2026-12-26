/**
 * Single-line text editing for fields the program owns (search queries,
 * setting drafts): a key applied to `{ text, cursor }` (UTF-16 caret), by
 * the `tui.editor.*` bindings.
 */
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import type { Keybinding } from "../../../config/keybindings/app-keybindings";
import { getKeybindings } from "../../../config/keybindings/keybindings";

/** A line and its caret. */
export interface LineState {
	readonly text: string;
	readonly cursor: number;
}

function graphemeBefore(text: string, at: number): number {
	let previous = 0;
	for (const { index } of segmentGraphemes(text)) {
		if (index >= at) break;
		previous = index;
	}
	return previous;
}

function graphemeAfter(text: string, at: number): number {
	for (const { index, segment } of segmentGraphemes(text)) if (index >= at) return index + segment.length;
	return text.length;
}

function wordBefore(text: string, at: number): number {
	let i = at;
	while (i > 0 && /\s/.test(text[i - 1]!)) i--;
	while (i > 0 && !/\s/.test(text[i - 1]!)) i--;
	return i;
}

/** `text` without `[from, cursor)`, the caret at `from`. */
function deleteBack(text: string, cursor: number, from: number): LineState {
	return { text: text.slice(0, from) + text.slice(cursor), cursor: from };
}

/** `text` without `[cursor, to)`, the caret kept. */
function deleteAhead(text: string, cursor: number, to: number): LineState {
	return { text: text.slice(0, cursor) + text.slice(to), cursor };
}

function wordAfter(text: string, at: number): number {
	let i = at;
	while (i < text.length && /\s/.test(text[i]!)) i++;
	while (i < text.length && !/\s/.test(text[i]!)) i++;
	return i;
}

/** Line edits, in the order a key bound to several resolves. */
const LINE_EDITS: ReadonlyArray<readonly [Keybinding, (text: string, cursor: number, line: LineState) => LineState]> = [
	["tui.editor.cursorLeft", (text, cursor) => ({ text, cursor: graphemeBefore(text, cursor) })],
	["tui.editor.cursorRight", (text, cursor) => ({ text, cursor: graphemeAfter(text, cursor) })],
	["tui.editor.cursorLineStart", text => ({ text, cursor: 0 })],
	["tui.editor.cursorLineEnd", text => ({ text, cursor: text.length })],
	["tui.editor.cursorWordLeft", (text, cursor) => ({ text, cursor: wordBefore(text, cursor) })],
	["tui.editor.cursorWordRight", (text, cursor) => ({ text, cursor: wordAfter(text, cursor) })],
	[
		"tui.editor.deleteCharBackward",
		(text, cursor, line) => (cursor === 0 ? line : deleteBack(text, cursor, graphemeBefore(text, cursor))),
	],
	[
		"tui.editor.deleteCharForward",
		(text, cursor, line) => (cursor >= text.length ? line : deleteAhead(text, cursor, graphemeAfter(text, cursor))),
	],
	["tui.editor.deleteWordBackward", (text, cursor) => deleteBack(text, cursor, wordBefore(text, cursor))],
	["tui.editor.deleteWordForward", (text, cursor) => deleteAhead(text, cursor, wordAfter(text, cursor))],
	["tui.editor.deleteToLineStart", (text, cursor) => deleteBack(text, cursor, 0)],
	["tui.editor.deleteToLineEnd", (text, cursor) => deleteAhead(text, cursor, text.length)],
];

/** `key` applied to `line`; `undefined` when the key is not a line edit. */
export function editLine(line: LineState, key: KeyEvent): LineState | undefined {
	const { text, cursor } = line;
	const keybindings = getKeybindings();
	const edit = LINE_EDITS.find(([action]) => keybindings.matches(key, action));
	if (edit) return edit[1](text, cursor, line);
	const typed = key.text;
	if (typed === undefined || typed === "" || /[\x00-\x1f\x7f]/.test(typed)) return undefined;
	return { text: text.slice(0, cursor) + typed + text.slice(cursor), cursor: cursor + typed.length };
}

/**
 * `key` applied to a type-to-search field; `undefined` when it is not a line edit or would only pad an empty
 * query (Backspace, a leading space), so a list's own bindings get those keys.
 */
export function editSearchLine(line: LineState, key: KeyEvent): LineState | undefined {
	if (line.text.length === 0) {
		if (key.id === "backspace") return undefined;
		if (key.text !== undefined && key.text.trim().length === 0) return undefined;
	}
	return editLine(line, key);
}

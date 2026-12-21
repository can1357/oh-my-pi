/**
 * `editor` and `input` input behaviour: the text editing a terminal does
 * natively for a field, turned into `edit`/`undo` events.
 *
 * - Caret: left/right by grapheme (`ctrl+b`/`ctrl+f`), words (`alt`/`ctrl`
 *   arrows, `alt+b`/`alt+f`), line start/end (`home`/`end`, `ctrl+a`/
 *   `ctrl+e`), rows by the wrap the field was last painted with (`up`/`down`
 *   keep a preferred column; past the first/last row they go to the line's
 *   start/end), pages (`pageUp`/`pageDown`). A caret move is an edit
 *   replacing nothing.
 * - Selection: `super+a` selects the whole field; Shift with a caret key
 *   extends a selection. Typing, deleting and pasting replace it.
 * - Deletion: `backspace`, `delete`/`ctrl+d`, words (`ctrl+w`,
 *   `alt+backspace`, `alt+d`, `alt+delete`), to line start/end (`ctrl+u`/
 *   `ctrl+k`; at the line's edge they take the newline).
 * - Kill ring (per field): word and line deletions are kills (consecutive ones merge);
 *   `ctrl+y` yanks the newest, `alt+y` right after a yank swaps it for the
 *   one before.
 * - `ctrl+-`/`ctrl+_` ask the program to undo (`undo` event).
 * - New line (editor only): `shift+enter`, `alt+enter`, `ctrl+enter`, `ctrl+j`.
 * - Printable keys and bracketed paste insert text (an `input` flattens
 *   pasted newlines to spaces).
 *
 * The keys above are defaults: each motion and edit follows its `editor.*`
 * action in the widget keymap (`../keymap`); `alt+enter`, `ctrl+enter` and a bare LF
 * always insert a new line.
 *
 * `enter`, `tab` and `escape` are left to the program (submit, completion,
 * cancel). A `readonly` field only moves the caret. The `input` kind shares
 * this behaviour (`./input`).
 */
import type { KeyEvent, PasteEvent, TextEdit } from "../../events";
import type { UiNode } from "../../node";
import type { Cell, Hit } from "../paint";
import {
	caretCell,
	caretOf,
	type EditorProps,
	fieldCaretRevision,
	type FieldScroll,
	fieldScrollState,
	graphemes,
	inputScrollState,
	lastLayout,
	lastPaintedField,
	layoutField,
	offsetAt,
	offsetAtRow,
	type PaintedField,
	recordPaintedField,
	rowOf,
} from "../painters/editor";
import { type WidgetAction, widgetActionOf, widgetKeyMatches } from "../keymap";
import { defineWidget, type Widget, type WidgetContext } from "../widgets";
import { stripControl } from "../../text/sanitize";

// ─── Text positions ─────────────────────────────────────────────────────────

/** The grapheme boundary before `offset`. */
export function previousBoundary(text: string, offset: number): number {
	if (offset <= 0) return 0;
	// A grapheme cluster is short; look back far enough to cover the longest emoji sequences.
	const from = Math.max(0, offset - 64);
	let boundary = from;
	for (const g of graphemes(text, from, offset)) boundary = g.at;
	return boundary;
}

/** The grapheme boundary after `offset`. */
export function nextBoundary(text: string, offset: number): number {
	if (offset >= text.length) return text.length;
	const first = graphemes(text, offset, Math.min(text.length, offset + 64))[0];
	return first ? first.at + first.text.length : text.length;
}

/** Word motion groups script and delimiter runs; internal apostrophes and hyphens join words. */
function wordClass(g: string): "blank" | "delimiter" | "cjk" | "word" | "other" {
	if (/^\p{White_Space}/u.test(g)) return "blank";
	if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(g)) return "cjk";
	if (/^[\p{L}\p{N}_]/u.test(g)) return "word";
	if (/^[\p{P}\p{S}]/u.test(g)) return "delimiter";
	return "other";
}

function wordBoundary(text: string, offset: number, step: -1 | 1): number {
	const left = step === -1;
	const edge = left ? lineStart(text, offset) : lineEnd(text, offset);
	// At a logical line edge, move over (or kill) just the newline.
	if (edge === offset) return Math.max(0, Math.min(text.length, offset + step));
	const gs = graphemes(text, left ? edge : offset, left ? offset : edge);
	let i = left ? gs.length - 1 : 0;
	while (gs[i] && wordClass(gs[i]!.text) === "blank") i += step;
	if (!gs[i]) return edge;
	const kind = wordClass(gs[i]!.text);
	i += step;
	while (kind !== "other" && gs[i]) {
		const g = gs[i]!.text;
		if (wordClass(g) !== kind) {
			if (kind !== "word" || !/^['’‐‑-]/u.test(g) || !gs[i + step] || wordClass(gs[i + step]!.text) !== "word")
				break;
			i += step;
		}
		i += step;
	}
	const last = gs[i - step]!;
	return left ? last.at : last.at + last.text.length;
}

/** Start of the preceding word, or the previous line's end at column zero. */
export function wordStartBefore(text: string, offset: number): number {
	return wordBoundary(text, offset, -1);
}

/** End of the following word, or the next line's start at end of line. */
export function wordEndAfter(text: string, offset: number): number {
	return wordBoundary(text, offset, 1);
}

/** Start of the logical line holding `offset`. */
export function lineStart(text: string, offset: number): number {
	return offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
}

/** End of the logical line holding `offset`. */
export function lineEnd(text: string, offset: number): number {
	const at = text.indexOf("\n", offset);
	return at === -1 ? text.length : at;
}

const MULTI_CLICK_MS = 500;
const PATH_JOINERS = "/-+\\~_.";
const TRAILING_JOINER_TRIM = ".-~";
let wordSegmenter: Intl.Segmenter | undefined;

/**
 * Word range `[from, to]` on the logical line holding `offset` (for double-click selection):
 * uses `Intl.Segmenter` word boundaries so CJK words segment naturally, while keeping
 * path prefixes and internal joiners (`~/foo/bar`, `/usr/bin`, `./a.ts`, `../a.ts`,
 * `foo--bar`, `--verbose`, `foo_bar`) together without grabbing trailing sentence punctuation.
 */
function wordRangeAt(text: string, offset: number): [number, number] {
	const ls = lineStart(text, offset);
	const le = lineEnd(text, offset);
	if (ls === le) return [ls, le];
	const line = text.slice(ls, le);
	const rel = Math.max(0, Math.min(line.length - 1, offset - ls));
	wordSegmenter ??= new Intl.Segmenter(undefined, { granularity: "word" });
	const parts = [...wordSegmenter.segment(line)];
	const isWord = (i: number): boolean => Boolean(parts[i]?.isWordLike);
	const isJoiner = (i: number): boolean => {
		const seg = parts[i]?.segment;
		return seg !== undefined && seg.length === 1 && PATH_JOINERS.includes(seg);
	};
	const canJoin = (left: number, right: number): boolean =>
		(isWord(left) || isJoiner(left)) && (isWord(right) || isJoiner(right)) && (isJoiner(left) || isJoiner(right));
	const isBlank = (i: number): boolean => {
		const seg = parts[i]?.segment;
		return seg !== undefined && /^\s+$/u.test(seg);
	};
	let idx = parts.findIndex(p => p.index <= rel && rel < p.index + p.segment.length);
	if (idx < 0) idx = parts.length - 1;
	const target = parts[idx]!;
	if (isBlank(idx)) {
		let start = idx;
		let end = idx;
		while (start > 0 && isBlank(start - 1)) start--;
		while (end + 1 < parts.length && isBlank(end + 1)) end++;
		return [ls + parts[start]!.index, ls + parts[end]!.index + parts[end]!.segment.length];
	}
	if (isWord(idx) || isJoiner(idx)) {
		let start = idx;
		let end = idx;
		while (start > 0 && canJoin(start - 1, start)) start--;
		while (end + 1 < parts.length && canJoin(end, end + 1)) end++;
		let hasWord = false;
		for (let i = start; i <= end; i++) {
			if (isWord(i)) {
				hasWord = true;
				break;
			}
		}
		if (hasWord) {
			while (end > start && isJoiner(end) && TRAILING_JOINER_TRIM.includes(parts[end]!.segment)) end--;
			if (idx > end) return [ls + target.index, ls + target.index + target.segment.length];
		}
		return [ls + parts[start]!.index, ls + parts[end]!.index + parts[end]!.segment.length];
	}
	return [ls + target.index, ls + target.index + target.segment.length];
}

/** Word selection at `offset`, keeping atomic `whole` decoration ranges intact. */
function wordSelectionRange(field: Field, offset: number): [number, number] {
	const ls = lineStart(field.text, offset);
	const le = lineEnd(field.text, offset);
	const probe = le > ls && offset >= le ? le - 1 : offset;
	const wholes = field.props.term?.decor?.filter(range => range.whole === true && range.from < range.to);
	if (wholes && wholes.length > 0) {
		const hit = wholes.find(range => probe >= range.from && probe < range.to);
		if (hit) return [hit.from, hit.to];
	}
	let [from, to] = wordRangeAt(field.text, offset);
	if (wholes && wholes.length > 0) {
		for (const range of wholes) {
			if (range.to <= probe && range.to > from) from = range.to;
			if (range.from > probe && range.from < to) to = range.from;
		}
	}
	return [from, to];
}

// ─── Terminal-side state ────────────────────────────────────────────────────

/** What the field looked like after the widget's last action (a mismatch means something else changed it). */
interface Snapshot {
	readonly text: string;
	readonly cursor: number;
}

interface DragState {
	readonly unit: "char" | "word" | "line";
	readonly text: string;
	readonly originFrom: number;
	readonly originTo: number;
	moved: boolean;
	/** Logical visual row (including split-row hit offsets) and column at press. */
	readonly pressVisualRow: number;
	readonly pressAtCol: number;
	/** Most recent pointer coordinates applied during this drag (avoids re-applying on an in-place release). */
	lastVisualRow: number;
	lastAtCol: number;
}

interface ClickRecord {
	readonly row: number;
	readonly col: number;
	readonly time: number;
	readonly count: 1 | 2 | 3;
	readonly text: string;
	readonly cursor: number;
}

interface FieldState {
	/** The last action, for merging kills and allowing a yank-pop. */
	action: "kill" | "yank" | "vertical" | "other";
	after: Snapshot | null;
	/** Preferred column of vertical moves. */
	column: number;
	/** The range the last yank inserted and the ring entry it came from. */
	yank: { from: number; to: number; index: number } | null;
	/** Killed text, newest last. */
	ring: string[];
	/** Active pointer drag selection inside this field. */
	drag: DragState | null;
	/** Most recent left press for double-click (word) and triple-click (line) detection. */
	lastClick: ClickRecord | null;
}

const KILL_RING_LIMIT = 60;

function fieldState(cx: WidgetContext): FieldState {
	return cx.state<FieldState>("field", () => ({
		action: "other",
		after: null,
		column: 0,
		yank: null,
		ring: [],
		drag: null,
		lastClick: null,
	}))();
}

function pushKill(killRing: string[], text: string, merge: "append" | "prepend" | null): void {
	if (text === "") return;
	if (merge && killRing.length > 0) {
		const last = killRing.length - 1;
		killRing[last] = merge === "append" ? `${killRing[last]}${text}` : `${text}${killRing[last]}`;
		return;
	}
	killRing.push(text);
	if (killRing.length > KILL_RING_LIMIT) killRing.shift();
}

// ─── Behaviour ──────────────────────────────────────────────────────────────

interface Field {
	readonly node: UiNode;
	readonly cx: WidgetContext;
	readonly props: EditorProps;
	readonly text: string;
	readonly cursor: number;
	readonly state: FieldState;
	readonly selection: NonNullable<UiNode["fieldSelection"]>;
	readonly multiline: boolean;
}

function openField(node: UiNode, cx: WidgetContext): Field {
	const props = node.props() as EditorProps;
	const text = props.text ?? "";
	const state = fieldState(cx);
	// A program-side change since our last action ends kill merging and yank-pop.
	const cursor = caretOf(props);
	if (state.after && (state.after.text !== text || state.after.cursor !== cursor)) {
		state.action = "other";
		state.yank = null;
	}
	return { node, cx, props, text, cursor, state, selection: node.fieldSelection!, multiline: node.kind === "editor" };
}

/** Emit an edit replacing `[from, to)` with `insert`, caret to `cursor`; `origin` marks a paste or pointer move. */
function emitEdit(
	field: Field,
	from: number,
	to: number,
	insert: string,
	cursor: number,
	origin: Pick<TextEdit, "paste" | "mouse"> = {},
): void {
	field.cx.emit({
		type: "edit",
		key: field.cx.keypath,
		from,
		to,
		text: insert,
		cursor,
		len: field.text.length,
		...origin,
	});
}

function moveTo(field: Field, cursor: number, anchor: number | null): void {
	const target = Math.max(0, Math.min(field.text.length, cursor));
	if (target !== field.cursor) emitEdit(field, field.cursor, field.cursor, "", target);
	const clampedAnchor = anchor === null ? null : Math.max(0, Math.min(field.text.length, anchor));
	field.selection.anchor = clampedAnchor === target ? null : clampedAnchor;
}

function moveToPointer(field: Field, cursor: number, anchor: number | null): number {
	const target = Math.max(0, Math.min(field.text.length, cursor));
	const moved = target !== field.cursor;
	if (moved) emitEdit(field, field.cursor, field.cursor, "", target, { mouse: true });
	const after = field.node.props() as EditorProps;
	const actual = caretOf(after);
	const maxOffset = Math.min(field.text.length, (after.text ?? "").length);
	const clampedAnchor = anchor === null ? null : Math.max(0, Math.min(maxOffset, anchor));
	if (
		clampedAnchor === null ||
		clampedAnchor === actual ||
		(moved && actual === field.cursor) ||
		field.cx.handlesEdit === false
	) {
		field.selection.anchor = null;
	} else {
		field.selection.anchor = clampedAnchor;
	}
	return actual;
}

function replaceSelectionOr(
	field: Field,
	from: number,
	to: number,
	insert: string,
	origin: Pick<TextEdit, "paste"> = {},
): void {
	const selection = field.selection.range(field.cursor);
	field.selection.anchor = null;
	if (selection) {
		emitEdit(field, selection.from, selection.to, insert, selection.from + insert.length, origin);
		return;
	}
	if (from === to && insert === "") return;
	emitEdit(field, from, to, insert, from + insert.length, origin);
}

function insertText(field: Field, insert: string, origin: Pick<TextEdit, "paste"> = {}): void {
	replaceSelectionOr(field, field.cursor, field.cursor, insert, origin);
}

/** Delete `[from, to)` as a kill (merged into the newest ring entry after another kill). */
function kill(field: Field, from: number, to: number, direction: "append" | "prepend"): void {
	const range = field.selection.range(field.cursor);
	if (range) {
		from = range.from;
		to = range.to;
	}
	if (from >= to) return;
	pushKill(field.state.ring, field.text.slice(from, to), field.state.action === "kill" ? direction : null);
	field.selection.anchor = null;
	emitEdit(field, from, to, "", from);
}

function vertical(field: Field, delta: -1 | 1, anchor: number | null, page = false): void {
	const rows = lastLayout(field.node);
	const at = caretCell(field.text, rows, field.cursor);
	const column = field.state.action === "vertical" ? field.state.column : at.col;
	const step = page ? Math.max(1, Math.min(field.props.maxLines ?? 10, field.cx.pageRows, rows.length) - 1) : 1;
	const target = page ? Math.max(0, Math.min(rows.length - 1, at.row + delta * step)) : at.row + delta;
	if (target < 0) moveTo(field, lineStart(field.text, field.cursor), anchor);
	else if (target >= rows.length) moveTo(field, lineEnd(field.text, field.cursor), anchor);
	else moveTo(field, offsetAt(field.text, rows, target, column), anchor);
	field.state.column = column;
}

function isNewlineKey(key: KeyEvent): boolean {
	return (
		widgetKeyMatches(key, "editor.newLine") ||
		key.id === "alt+enter" ||
		key.id === "ctrl+enter" ||
		(key.id === "enter" && key.raw === "\n")
	);
}

/** Caret motions; Shift with one extends the selection. */
const MOTIONS = [
	"editor.cursorLeft",
	"editor.cursorRight",
	"editor.cursorWordLeft",
	"editor.cursorWordRight",
	"editor.cursorLineStart",
	"editor.cursorLineEnd",
	"editor.cursorUp",
	"editor.cursorDown",
	"editor.pageUp",
	"editor.pageDown",
] as const satisfies readonly WidgetAction[];

/** Edits a writable field makes. */
const EDITS = [
	"editor.deleteCharBackward",
	"editor.deleteCharForward",
	"editor.deleteWordBackward",
	"editor.deleteWordForward",
	"editor.deleteToLineStart",
	"editor.deleteToLineEnd",
	"editor.yank",
	"editor.yankPop",
	"editor.undo",
] as const satisfies readonly WidgetAction[];

/** The motion `key` makes, and whether it extends the selection (a motion key with Shift added). */
function motionOf(key: KeyEvent): { motion: (typeof MOTIONS)[number]; extend: boolean } | undefined {
	const exact = widgetActionOf(key.id, MOTIONS);
	if (exact) return { motion: exact, extend: false };
	const unshifted = key.id.replace(/(^|\+)shift\+(?=.)/, "$1");
	if (unshifted === key.id || key.id === "shift+enter") return undefined;
	const motion = widgetActionOf(unshifted, MOTIONS);
	return motion ? { motion, extend: true } : undefined;
}

/** The edit `key` makes (Shift+Backspace/Delete delete as their bare keys do). */
function editOf(key: KeyEvent): (typeof EDITS)[number] | undefined {
	const exact = widgetActionOf(key.id, EDITS);
	if (exact) return exact;
	if (key.id === "shift+backspace" || key.id === "shift+delete") return widgetActionOf(key.id.slice(6), EDITS);
	return undefined;
}

/** Printable text a key types: text without Ctrl/Alt/Super chords. */
function typedText(key: KeyEvent): string | undefined {
	if (key.text === undefined || key.text === "") return undefined;
	if (/(?:^|\+)(?:ctrl|alt|super)\+/.test(key.id)) return undefined;
	return key.text;
}

/** Handle one key; returns the action kind, or null when the key is not the field's. */
function handleKey(field: Field, key: KeyEvent): FieldState["action"] | null {
	const { text, cursor } = field;
	const editable = field.props.readonly !== true;

	if (widgetKeyMatches(key, "editor.selectAll")) {
		// A modal field (Vim Normal/Visual/Replace, a live PTY) owns its selection.
		if (field.props.mode) return null;
		moveTo(field, text.length, 0);
		return "other";
	}
	const move = motionOf(key);
	if (move) {
		const { motion, extend } = move;
		const anchor = extend ? (field.selection.anchor ?? cursor) : null;
		switch (motion) {
			case "editor.cursorLeft": {
				const selection = field.selection.range(field.cursor);
				if (selection && !extend) moveTo(field, selection.from, null);
				else moveTo(field, previousBoundary(text, cursor), anchor);
				return "other";
			}
			case "editor.cursorRight": {
				const selection = field.selection.range(field.cursor);
				if (selection && !extend) moveTo(field, selection.to, null);
				else moveTo(field, nextBoundary(text, cursor), anchor);
				return "other";
			}
			case "editor.cursorWordLeft":
				moveTo(field, wordStartBefore(text, cursor), anchor);
				return "other";
			case "editor.cursorWordRight":
				moveTo(field, wordEndAfter(text, cursor), anchor);
				return "other";
			case "editor.cursorLineStart":
				moveTo(field, lineStart(text, cursor), anchor);
				return "other";
			case "editor.cursorLineEnd":
				moveTo(field, lineEnd(text, cursor), anchor);
				return "other";
			case "editor.cursorUp":
			case "editor.cursorDown":
				if (!field.multiline) return null;
				vertical(field, motion === "editor.cursorUp" ? -1 : 1, anchor);
				return "vertical";
			case "editor.pageUp":
			case "editor.pageDown":
				if (!field.multiline) return null;
				vertical(field, motion === "editor.pageUp" ? -1 : 1, anchor, true);
				return "vertical";
		}
	}
	if (!editable) return null;

	if (isNewlineKey(key)) {
		if (!field.multiline) return null;
		insertText(field, "\n");
		return "other";
	}
	switch (editOf(key)) {
		case "editor.deleteCharBackward":
			replaceSelectionOr(field, previousBoundary(text, cursor), cursor, "");
			return "other";
		case "editor.deleteCharForward":
			replaceSelectionOr(field, cursor, nextBoundary(text, cursor), "");
			return "other";
		case "editor.deleteWordBackward":
			kill(field, wordStartBefore(text, cursor), cursor, "prepend");
			return "kill";
		case "editor.deleteWordForward":
			kill(field, cursor, wordEndAfter(text, cursor), "append");
			return "kill";
		case "editor.deleteToLineStart": {
			const start = lineStart(text, cursor);
			kill(field, start === cursor ? Math.max(0, cursor - 1) : start, cursor, "prepend");
			return "kill";
		}
		case "editor.deleteToLineEnd": {
			const end = lineEnd(text, cursor);
			kill(field, cursor, end === cursor ? Math.min(text.length, cursor + 1) : end, "append");
			return "kill";
		}
		case "editor.yank": {
			const killRing = field.state.ring;
			const entry = killRing.at(-1);
			if (entry === undefined) return "other";
			const selection = field.selection.range(field.cursor);
			const from = selection?.from ?? cursor;
			replaceSelectionOr(field, cursor, cursor, entry);
			field.state.yank = { from, to: from + entry.length, index: killRing.length - 1 };
			return "yank";
		}
		case "editor.yankPop": {
			const yank = field.state.yank;
			const killRing = field.state.ring;
			if (field.state.action !== "yank" || !yank || killRing.length === 0) return "other";
			const index = (yank.index - 1 + killRing.length) % killRing.length;
			const entry = killRing[index]!;
			emitEdit(field, yank.from, yank.to, entry, yank.from + entry.length);
			field.state.yank = { from: yank.from, to: yank.from + entry.length, index };
			return "yank";
		}
		case "editor.undo":
			field.selection.anchor = null;
			field.cx.emit({ type: "undo", key: field.cx.keypath });
			return "other";
	}
	const typed = typedText(key);
	if (typed === undefined) return null;
	insertText(field, typed);
	return "other";
}

function setFieldScroll(node: UiNode, next: FieldScroll): void {
	const scroll = fieldScrollState(node);
	const prev = scroll.peek();
	if (prev.top === next.top && prev.pinRevision === next.pinRevision) return;
	scroll.set(next);
}

function setInputScrollPin(node: UiNode, left: number, width: number, text: string): void {
	const pin = inputScrollState(node);
	const prev = pin.peek();
	if (left <= 0 || width <= 0) {
		if (prev !== null) pin.set(null);
		return;
	}
	if (prev && prev.left === left && prev.width === width && prev.text === text) return;
	pin.set({ left, width, text });
}

function clearInputScrollPin(node: UiNode): void {
	const pin = inputScrollState(node);
	if (pin.peek() !== null) pin.set(null);
}

function currentScrollTop(node: UiNode, painted: PaintedField | undefined, text: string, maxTop: number): number {
	const stored = fieldScrollState(node).peek();
	if (
		painted &&
		painted.text === text &&
		stored.top === painted.scrollTop &&
		stored.pinRevision === painted.scrollPinRevision
	) {
		return Math.max(0, Math.min(painted.top, maxTop));
	}
	return Math.max(0, Math.min(stored.top, maxTop));
}

function visualRowOf(hit: Hit, at: Cell, visibleRows: number): number {
	const baseRow = hit.field?.hitRow;
	if (baseRow === undefined) return at.row;
	if ((baseRow === 0 && at.row < 0) || (baseRow === visibleRows - 1 && at.row > 0)) return baseRow + at.row;
	return baseRow;
}

/** Record what the field holds now (after the program applied the edit), and keep the caret in the scroll window. */
function settleField(field: Field, action: FieldState["action"], activePainted?: PaintedField): void {
	const props = field.node.props() as EditorProps;
	const state = field.state;
	const text = props.text ?? "";
	const cursor = caretOf(props);
	state.action = action;
	if (action !== "yank") state.yank = null;
	state.after = { text, cursor };
	const painted = activePainted ?? lastPaintedField(field.node);
	const limit = painted && Number.isFinite(painted.limit) ? painted.limit : props.maxLines;
	if (limit !== undefined && limit > 0) {
		const rows = painted ? layoutField(field.node, text, painted.wrapWidth) : lastLayout(field.node);
		const row = rowOf(rows, cursor);
		const maxTop = Math.max(0, rows.length - limit);
		let top = currentScrollTop(field.node, painted, text, maxTop);
		if (row < top) top = row;
		else if (row >= top + limit) top = row - limit + 1;
		setFieldScroll(field.node, { top });
	} else {
		setFieldScroll(field.node, { top: 0 });
	}
}

/** Resolve a pointer cell inside (or dragged past) the field to a document row, text column and offset. */
function resolvePointer(
	field: Field,
	at: Cell,
	hit: Hit,
	phase: "press" | "drag" | "release",
): {
	readonly rowIndex: number;
	readonly visualRow: number;
	readonly textCol: number;
	readonly offset: number;
	readonly painted: PaintedField | undefined;
} {
	const painted = hit.field ?? lastPaintedField(field.node);
	if (painted) recordPaintedField(field.node, painted);
	const rows = painted ? layoutField(field.node, field.text, painted.wrapWidth) : lastLayout(field.node);
	const sameText = painted !== undefined && painted.text === field.text;
	const limit = painted && Number.isFinite(painted.limit) ? painted.limit : field.props.maxLines;
	const visibleRows = sameText ? painted.visibleRows : rows.length;
	const visualRow = visualRowOf(hit, at, visibleRows);
	const maxTop =
		limit !== undefined && Number.isFinite(limit) ? Math.max(0, rows.length - limit) : Number.MAX_SAFE_INTEGER;
	let top = currentScrollTop(field.node, painted, field.text, maxTop);
	let rowIndex = top + visualRow;
	if (phase !== "press") {
		const canScroll =
			phase === "drag" && field.multiline && limit !== undefined && Number.isFinite(limit) && rows.length > limit;
		if (visualRow < 0) {
			if (canScroll && top > 0) {
				top = Math.max(0, top - 1);
				setFieldScroll(field.node, { top });
				rowIndex = top;
			} else if (top > 0) {
				rowIndex = top;
			} else {
				rowIndex = -1;
			}
		} else if (visualRow >= visibleRows) {
			if (canScroll && top < maxTop) {
				top = Math.min(maxTop, top + 1);
				setFieldScroll(field.node, { top });
				rowIndex = Math.min(rows.length - 1, top + visibleRows - 1);
			} else if (top + visibleRows < rows.length) {
				rowIndex = Math.min(rows.length - 1, top + visibleRows - 1);
			} else {
				rowIndex = rows.length;
			}
		}
	}
	const clampedRow = Math.max(0, Math.min(rows.length - 1, rowIndex));
	const promptWidth = painted?.promptWidth ?? 0;
	const scrollCol = sameText ? painted.scrollCol : 0;
	let textCol: number;
	if (phase !== "press" && rowIndex < 0) textCol = 0;
	else if (phase !== "press" && rowIndex >= rows.length) textCol = Number.MAX_SAFE_INTEGER;
	else textCol = Math.max(0, at.col + scrollCol - promptWidth);
	const labelRow = sameText ? clampedRow - painted.top : -1;
	const labels =
		sameText && labelRow >= 0 && labelRow < painted.rowLabels.length ? painted.rowLabels[labelRow] : undefined;
	const offset = offsetAtRow(field.text, rows[clampedRow]!, textCol, labels);
	return { rowIndex: clampedRow, visualRow, textCol, offset, painted };
}

/**
 * When a char-level drag lands strictly inside an atomic `whole` range, snap to
 * its far edge relative to `origin` so column-by-column drags stay monotonic.
 */
function snapWholeDragOffset(field: Field, offset: number, origin: number): number {
	const decor = field.props.term?.decor;
	if (!decor) return offset;
	for (const range of decor) {
		if (range.whole !== true || range.from >= range.to) continue;
		if (range.from < offset && offset < range.to) {
			if (origin <= range.from) return range.to;
			if (origin >= range.to) return range.from;
			return offset;
		}
	}
	return offset;
}

/** Extend an active drag (char, word, or line unit) to `(rowIndex, textCol, offset)`. */
function extendDrag(field: Field, drag: DragState, at: Cell, hit: Hit, phase: "drag" | "release"): void {
	const painted = hit.field ?? lastPaintedField(field.node);
	const visibleRows = painted && painted.text === field.text ? painted.visibleRows : lastLayout(field.node).length;
	const visualRow = visualRowOf(hit, at, visibleRows);
	if (visualRow !== drag.pressVisualRow || at.col !== drag.pressAtCol) {
		drag.moved = true;
		field.state.lastClick = null;
	}
	if (!drag.moved) return;
	if (phase === "release" && visualRow === drag.lastVisualRow && at.col === drag.lastAtCol) return;
	drag.lastVisualRow = visualRow;
	drag.lastAtCol = at.col;
	const { offset, painted: resolvedPainted } = resolvePointer(field, at, hit, phase);
	if (!field.multiline && resolvedPainted)
		setInputScrollPin(field.node, resolvedPainted.scrollCol, hit.width, field.text);
	if (drag.unit === "char") {
		moveToPointer(field, snapWholeDragOffset(field, offset, drag.originFrom), drag.originFrom);
	} else if (drag.unit === "word") {
		const [wFrom, wTo] = wordSelectionRange(field, offset);
		if (wFrom < drag.originFrom) moveToPointer(field, wFrom, drag.originTo);
		else moveToPointer(field, Math.max(drag.originTo, wTo), drag.originFrom);
	} else {
		const lFrom = lineStart(field.text, offset);
		const lTo = lineEnd(field.text, offset);
		if (lFrom < drag.originFrom) moveToPointer(field, lFrom, drag.originTo);
		else moveToPointer(field, Math.max(drag.originTo, lTo), drag.originFrom);
	}
	settleField(field, "other", resolvedPainted);
}

/** The behaviour `editor` and `input` share (an `input` has one line: no rows, no new lines). */
export const fieldWidget: Widget = {
	key(node, key, cx) {
		if (key.kind === "release") return false;
		const field = openField(node, cx);
		field.state.drag = null;
		field.state.lastClick = null;
		const action = handleKey(field, key);
		if (action === null) return false;
		if (!field.multiline) clearInputScrollPin(node);
		settleField(field, action);
		return true;
	},
	paste(node, paste: PasteEvent, cx) {
		const field = openField(node, cx);
		field.state.drag = null;
		field.state.lastClick = null;
		if (field.props.readonly === true) return false;
		// Controls (escapes included) other than tab and newline would reach the terminal as-is.
		const normalized = stripControl(paste.text.replace(/\r\n?/g, "\n"));
		insertText(field, field.multiline ? normalized : normalized.replace(/\n/g, " "), { paste: true });
		if (!field.multiline) clearInputScrollPin(node);
		settleField(field, "other");
		return true;
	},
	mouse(node, mouse, at, cx, hit) {
		const field = openField(node, cx);
		if (mouse.action === "drag" || mouse.action === "release") {
			const drag = field.state.drag;
			if (!drag) return false;
			if (mouse.button !== "left" && mouse.button !== "none") return false;
			if (field.text !== drag.text || Boolean(field.props.mode)) {
				field.state.drag = null;
				field.state.lastClick = null;
				field.selection.anchor = null;
				return false;
			}
			extendDrag(field, drag, at, hit, mouse.action);
			if (mouse.action === "release") field.state.drag = null;
			return true;
		}
		if (mouse.action !== "press") return false;
		if (mouse.button === "wheel-up" || mouse.button === "wheel-down") {
			if (!field.multiline) return false;
			const painted = hit.field ?? lastPaintedField(node);
			if (painted) recordPaintedField(node, painted);
			const rows = painted ? layoutField(node, field.text, painted.wrapWidth) : lastLayout(node);
			const limit = painted && Number.isFinite(painted.limit) ? painted.limit : field.props.maxLines;
			if (limit === undefined || !Number.isFinite(limit) || rows.length <= limit) return false;
			const maxTop = rows.length - limit;
			const current = currentScrollTop(node, painted, field.text, maxTop);
			const direction = mouse.button === "wheel-up" ? -1 : 1;
			const step = mouse.mods.includes("alt") ? Math.max(1, limit - 1) : Math.min(3, Math.max(1, limit - 1));
			const next = Math.max(0, Math.min(maxTop, current + direction * step));
			setFieldScroll(node, { top: next, pinRevision: fieldCaretRevision(node) });
			return true;
		}
		if (mouse.button !== "left") return false;
		const shiftOnly = mouse.mods.length === 1 && mouse.mods[0] === "shift";
		if (mouse.mods.length > 0 && !shiftOnly) return false;
		if (cx.handlesEdit === false) {
			field.state.drag = null;
			field.state.lastClick = null;
			field.selection.anchor = null;
			return false;
		}
		cx.emit({ type: "focus", key: cx.keypath });
		const { rowIndex, visualRow, textCol, offset: target, painted } = resolvePointer(field, at, hit, "press");
		if (!field.multiline && painted) setInputScrollPin(node, painted.scrollCol, hit.width, field.text);
		const modal = Boolean(field.props.mode);
		if (modal) {
			field.state.drag = null;
			field.state.lastClick = null;
			moveToPointer(field, target, null);
			settleField(field, "other", painted);
			return true;
		}
		if (shiftOnly) {
			const anchor = field.selection.anchor ?? field.cursor;
			field.state.lastClick = null;
			const landed = moveToPointer(field, target, anchor);
			const activeAnchor = field.selection.anchor;
			const afterText = (node.props() as EditorProps).text ?? "";
			field.state.drag = {
				unit: "char",
				text: afterText,
				originFrom: activeAnchor ?? landed,
				originTo: activeAnchor ?? landed,
				moved: false,
				pressVisualRow: visualRow,
				pressAtCol: at.col,
				lastVisualRow: visualRow,
				lastAtCol: at.col,
			};
			cx.capturePointer?.(() => {
				field.state.drag = null;
			});
			settleField(field, "other", painted);
			return true;
		}
		const now = cx.now ? cx.now() : performance.now();
		const previous = field.state.lastClick;
		const repeated =
			previous !== null &&
			now - previous.time <= MULTI_CLICK_MS &&
			previous.row === rowIndex &&
			previous.col === textCol &&
			previous.text === field.text &&
			previous.cursor === field.cursor;
		const count = (repeated ? (previous.count % 3) + 1 : 1) as 1 | 2 | 3;
		let landed: number;
		let unit: DragState["unit"];
		let originFrom: number;
		let originTo: number;
		if (count === 2) {
			const [from, to] = wordSelectionRange(field, target);
			landed = moveToPointer(field, to, from);
			unit = "word";
			originFrom = from;
			originTo = to;
		} else if (count === 3) {
			const from = lineStart(field.text, target);
			const to = lineEnd(field.text, target);
			landed = moveToPointer(field, to, from);
			unit = "line";
			originFrom = from;
			originTo = to;
		} else {
			landed = moveToPointer(field, target, null);
			unit = "char";
			originFrom = landed;
			originTo = landed;
		}
		const afterText = (node.props() as EditorProps).text ?? "";
		field.state.drag = {
			unit,
			text: afterText,
			originFrom,
			originTo,
			moved: false,
			pressVisualRow: visualRow,
			pressAtCol: at.col,
			lastVisualRow: visualRow,
			lastAtCol: at.col,
		};
		field.state.lastClick = { row: rowIndex, col: textCol, time: now, count, text: afterText, cursor: landed };
		cx.capturePointer?.(() => {
			field.state.drag = null;
		});
		settleField(field, "other", painted);
		return true;
	},
};

defineWidget("editor", fieldWidget);

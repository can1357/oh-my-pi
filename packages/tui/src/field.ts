/**
 * Editable fields: the `editor`/`input` a surface's typing lands in, found
 * from keyboard focus.
 *
 * A field node rarely holds the focus itself. A dialog or overlay keeps the
 * focus on its own node, turns the keys it receives into edits and draws a
 * field only while that field takes the typing (an ask's open answer, a plan
 * review's note, a `/btw` follow-up). The editable field of the focused node
 * is therefore, first match wins:
 *
 * 1. the focused node itself, when it is an editable `editor`/`input`;
 * 2. the only editable `editor`/`input` inside the innermost container of the
 *    focused node that holds any (a picker's search inside its dialog, an
 *    overlay's one field); when that container holds several, there is none.
 *
 * An {@link EditableField} reads the text the field was last described with
 * and edits it by delivering the `edit` event a terminal widget would emit for
 * that field (bubbling to the nearest handler), so whatever applies the
 * field's own edits applies these.
 *
 * A program redraws a field as it changes (an ask answer's node is rebuilt by
 * each keystroke), so a field is identified by its place (its region node and
 * keypath), not by the node drawing it now.
 */
import { bubbleEvent, keypathOf, pathTo } from "./dispatch";
import type { UiNode } from "./node";
import { signal, untrack } from "./reactive";

/** The props of an `editor`/`input` an {@link EditableField} reads. */
interface FieldProps {
	readonly text?: string;
	readonly cursor?: number;
	readonly readonly?: boolean;
}

/** The field showing a caret glyph (push-to-talk's mic) and the glyph: one at a time, as one field has the typing. */
const caretGlyph = signal<{ readonly field: EditableField; readonly glyph: string } | undefined>(undefined);

/**
 * The caret glyph a painter draws in place of the caret at the end of the text (reactive): the one
 * showing in `node` (the node drawing that field now), or, without `node`, the one showing anywhere
 * (for a look that draws a field from its data, not from its node). Such a look draws the glyph
 * wherever it draws a caret, so it shows on an unfocused field only where that field's caret already did.
 */
export function caretGlyphOf(node?: UiNode): string | undefined {
	const shown = caretGlyph();
	if (!shown || (node !== undefined && shown.field.node !== node)) return undefined;
	return shown.glyph;
}

/** The node at `keypath` below `scope`, or undefined when the region no longer draws it. */
function nodeAt(scope: UiNode, keypath: string): UiNode | undefined {
	let node: UiNode | undefined = scope;
	for (const segment of keypath === "" ? [] : keypath.split("/")) {
		const children: readonly UiNode[] = untrack(node.children);
		node = children.find((child, i) => (untrack(child.key) ?? String(i)) === segment);
		if (!node) return undefined;
	}
	return node;
}

/** An editable `editor`/`input`, at the place its region draws it. */
export class EditableField {
	#node: UiNode;
	readonly #scope: UiNode;
	readonly #keypath: string;
	readonly #roots: () => readonly UiNode[];

	constructor(node: UiNode, scope: UiNode, keypath: string, roots: () => readonly UiNode[]) {
		this.#node = node;
		this.#scope = scope;
		this.#keypath = keypath;
		this.#roots = roots;
	}

	/** The node drawing the field now (a redraw replaces it). */
	get node(): UiNode {
		const drawn = nodeAt(this.#scope, this.#keypath);
		if (drawn && !drawn.disposed) this.#node = drawn;
		return this.#node;
	}

	/**
	 * Draw `glyph` (one cell, ANSI-styled) in place of the caret at the end of the field's text, the
	 * hardware cursor hidden meanwhile; `undefined` restores the caret. Where the field is drawn
	 * by its own region (not by the `editor`/`input` painter) the region's look reads {@link caretGlyphOf}.
	 */
	setCaretGlyph(glyph: string | undefined): void {
		if (glyph !== undefined) {
			caretGlyph.set({ field: this, glyph });
			return;
		}
		if (caretGlyph.peek()?.field === this) caretGlyph.set(undefined);
	}

	/** The field's text. */
	text(): string {
		return (untrack(this.node.props) as FieldProps).text ?? "";
	}

	/** The caret, a UTF-16 offset into {@link text}. */
	cursor(): number {
		const text = this.text();
		const cursor = (untrack(this.node.props) as FieldProps).cursor ?? text.length;
		return Math.max(0, Math.min(text.length, cursor));
	}

	/**
	 * Replace `[from, to)` with `text`, the caret after it. False when the field left the surface or
	 * nothing handled the edit.
	 */
	replace(from: number, to: number, text: string): boolean {
		const path = pathTo(this.#roots(), this.node);
		if (path.length === 0) return false;
		return bubbleEvent(path, {
			type: "edit",
			key: keypathOf(path),
			from,
			to,
			text,
			cursor: from + text.length,
			len: this.text().length,
		});
	}
}

function editable(node: UiNode): boolean {
	if (node.disposed || (node.kind !== "editor" && node.kind !== "input")) return false;
	return (untrack(node.props) as FieldProps).readonly !== true;
}

/** The editable fields under `scope`: none, one, or (at least) two. */
function fieldsIn(scope: UiNode): UiNode[] {
	const found: UiNode[] = [];
	const stack = [scope];
	for (let node = stack.pop(); node && found.length < 2; node = stack.pop()) {
		if (editable(node)) found.push(node);
		stack.push(...untrack(node.children));
	}
	return found;
}

/** The one editable field in the innermost node of `path` (root first) holding any; null when it holds several. */
function nearestField(path: readonly UiNode[]): UiNode | null {
	for (let i = path.length - 1; i >= 0; i--) {
		const fields = fieldsIn(path[i]!);
		if (fields.length > 0) return fields.length === 1 ? fields[0]! : null;
	}
	return null;
}

/** The fields seen in each region node, by keypath. */
const fields = new WeakMap<UiNode, Map<string, EditableField>>();

/**
 * The editable field the keys sent to `from` type into (see the module docs); null when `from` is
 * null, is not on the surface, or has none. `roots` are the surface's region nodes.
 */
export function editableFieldOf(roots: () => readonly UiNode[], from: UiNode | null): EditableField | null {
	if (!from) return null;
	const path = pathTo(roots(), from);
	const scope = path[0];
	if (!scope) return null;
	const node = editable(from) ? from : nearestField(path);
	if (!node) return null;
	const keypath = keypathOf(pathTo([scope], node));
	let seen = fields.get(scope);
	if (!seen) fields.set(scope, (seen = new Map()));
	let field = seen.get(keypath);
	if (!field) seen.set(keypath, (field = new EditableField(node, scope, keypath, roots)));
	return field;
}

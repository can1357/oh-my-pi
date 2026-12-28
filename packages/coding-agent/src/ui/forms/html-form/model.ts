/**
 * State of the HTML form dialog: which field is open (or the Submit row),
 * each field's answer, the highlighted row of a choice field, an open select
 * dropdown, the note being written, and whether the card is collapsed to one
 * line. Answers breaking the form's rules are flagged as warnings only:
 * Submit always sends what the user entered.
 *
 * The form is shown one field at a time inside its section ("group"): the
 * open field's group lists its legend, text and fields (the others folded
 * to their answers); other groups show only their folded fields.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { batch, type KeyEvent, type Signal, signal, type TextEdit, untrack } from "@oh-my-pi/pi-tui";
import { columnOf, layoutText, offsetAt, rowOf } from "@oh-my-pi/pi-tui/term/painters/editor";
import { flattenLine } from "@oh-my-pi/pi-utils";
import { applyEdit, applyMaskedEdit } from "../../overlays/panels/common";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { formatVisionMarker } from "../../../modes/view-model/prompt/composer-attachments";
import { AtomDocument } from "../../composer/atom-doc";
import { compactImageAtoms } from "../../../atoms/transform";
import { imageAttachmentSource } from "../../../utils/image-source";
import { extractImagePastePathsFromText } from "../../../modes/view-model/prompt/custom-editor";
import {
	choiceValue,
	fieldError,
	fieldQuestions,
	type FormImages,
	type HtmlFormData,
	type HtmlFormResult,
	type HtmlFormValue,
	type OptionNote,
	textValue,
} from "../../../tools/html-form/data";
import type { ChoiceField, FormField, HtmlForm, TextField } from "../../../tools/html-form/parse";
import { spansText } from "../../../tools/html-form/parse";
import { type DialogVim, UndoHistory, VimEditor } from "../../composer/vim-editor";
import { editLine, type LineState } from "../../overlays/settings/line-edit";
import type { AskPill } from "../../overlays/panels/ask-dialog";
import { type FormLayout, formLayout } from "./layout";
import { listKeyId, matchesSelectCancel } from "../../../config/keybindings/matchers";

/** The free-text answer row of a choice field. */
export const OTHER_ROW = -1;

/** Action id prefix of an {@link HtmlFormAction} button: `action:<id>`. */
export const ACTION_ACT = "action:";

const WHEEL_ROWS = 3;

/** Where the dialog's keys go: a field (by index) or the Submit row. */
export type Active = number | "submit";

/** Where the terminal card last painted the highlight, in rows: see {@link HtmlFormModel.painted}. */
interface Painted {
	active: Active;
	row: number;
	rows: number;
	above: number;
	below: number;
	questionAbove: number;
	questionBelow: number;
	upReveal: number;
	downReveal: number;
}

/** One field's answer. */
export interface FieldAnswer {
	/** Checked option indices (choice fields). */
	checked: ReadonlySet<number>;
	/** The free-text "Other" answer and whether it is chosen (radio) or checked (checkbox). */
	other: LineState;
	otherChosen: boolean;
	/** Text fields: the text. */
	text: LineState;
	/** Image atoms in the text field or Other answer, with their display ranges and payloads. */
	document?: AtomDocument;
	/** Saved notes by option index. */
	notes: ReadonlyMap<number, string>;
	/** Atom ownership in saved notes, by option index. */
	noteDocuments: ReadonlyMap<number, AtomDocument>;
}

/** A note being written for one option. */
export interface NoteDraft {
	readonly field: number;
	readonly option: number;
	readonly line: LineState;
	/** Image atoms in the draft; discarded with the draft on Escape. */
	readonly document?: AtomDocument;
}

/** A button beside Cancel and Submit that ends the form without submitting it (e.g. Decline): its `label`, and the `id` {@link HtmlFormCallbacks.onAction} receives. */
export interface HtmlFormAction {
	readonly id: string;
	readonly label: string;
}

/** The form's own Cancel button as a Submit-row entry: once a form has actions, ←/→ reaches it too. */
export const CANCEL_ENTRY: HtmlFormAction = { id: "cancel", label: "Cancel" };

/** How the host hears from the dialog. */
export interface HtmlFormCallbacks {
	onSubmit(result: HtmlFormResult): void;
	onCancel(): void;
	/** One of the form's {@link HtmlFormAction}s was pressed. */
	onAction?(id: string): void;
	/** The dialog gives keys back to the composer (Escape, Tab past Submit). */
	releaseKeys?(): void;
	/** A pointer event in the dialog: it takes keys again. */
	claimKeys?(): void;
	/** The countdown ran out: the draft is sent as it is. */
	onTimeout?(result: HtmlFormResult): void;
	/**
	 * The form takes pasted images: called for the image-paste key and an empty bracketed paste (the
	 * terminal's cue for an image-only clipboard) while a box that takes them is open — a note, a
	 * free-text field, or a choice's Other answer. The host attaches what it reads with
	 * {@link HtmlFormModel.attachImage}.
	 */
	onPasteImage?(): void;
	/** With {@link onPasteImage}: each path of a paste made only of image paths, into an image-taking box. */
	onPasteImagePath?(path: string): void;
	/**
	 * The paste key on a text box (a text field, an Other answer, a note without image support): the
	 * host reads the clipboard and delivers its text through {@link HtmlFormModel.paste}, resolving
	 * whether it did. Until it settles that text goes to the box the key was pressed in, and a submit
	 * waits for it.
	 */
	onPasteClipboard?(): Promise<boolean>;
}

/** A box the dialog types into: a text field, a choice field's Other answer, or the open note. */
export type TextBox = { readonly kind: "text" | "other"; readonly field: number } | { readonly kind: "note" };

/** A clipboard paste the host is reading; `open` until its text arrives. */
interface PasteReservation {
	readonly target: TextBox;
	open: boolean;
}

function boxKey(box: TextBox): string {
	return box.kind === "note" ? "note" : `${box.kind}:${box.field}`;
}

function initialAnswer(field: FormField, data: Readonly<HtmlFormData> | undefined): FieldAnswer {
	const saved = data && field.name && Object.hasOwn(data, field.name) ? data[field.name] : undefined;
	const text = field.kind === "text" ? String(saved ?? field.value) : "";
	const checked = new Set<number>();
	let other = "";
	if (field.kind === "choice") {
		if (!data || !field.name) {
			for (const [index, option] of field.options.entries()) {
				if (!option.checked) continue;
				// Several checked radios: the last one wins, as in a browser.
				if (!field.multi) checked.clear();
				checked.add(index);
			}
		} else {
			const values = Array.isArray(saved) ? saved : typeof saved === "string" ? [saved] : [];
			for (const value of values) {
				const index = field.options.findIndex(
					(option, i) => !option.disabled && option.value === value && !checked.has(i),
				);
				if (index !== -1) checked.add(index);
				else if (field.other) other = value;
			}
		}
	}
	return {
		checked,
		other: { text: other, cursor: 0 },
		otherChosen: other !== "",
		text: { text, cursor: 0 },
		notes: new Map(),
		noteDocuments: new Map(),
	};
}

/** Serialize only owned atoms as attachment references, never text that happens to look like a chip. */
function submissionText(text: string, document?: AtomDocument): string {
	if (!document?.atoms.length) return text;
	let wire = "";
	let offset = 0;
	for (const { from, to, data } of document.atoms) {
		if (data.type !== "image") continue;
		wire +=
			text.slice(offset, from) +
			formatVisionMarker("image", data.n, data.dims && { width: data.dims.w, height: data.dims.h });
		offset = to;
	}
	return wire + text.slice(offset);
}

/** Whether `value` leaves its field unanswered, as {@link fieldError} counts emptiness. */
function isBlank(value: HtmlFormValue | undefined): boolean {
	return value === undefined || (Array.isArray(value) ? value.length === 0 : String(value).trim() === "");
}

/** Whether `key` types a character (a dropdown's type-ahead), not a Ctrl/Alt/Super chord. */
function isPrintable(key: KeyEvent): boolean {
	return key.text !== undefined && key.text !== "" && !/(?:^|\+)(?:ctrl|alt|super)\+/.test(key.id);
}

/** Whether `field` draws as a one-row dropdown (a single `<select>`). */
export function isDropdown(field: FormField): boolean {
	return field.kind === "choice" && field.select && !field.multi;
}

export class HtmlFormModel {
	readonly form: HtmlForm;
	readonly questions: Map<FormField, string>;
	/** The intro and the question groups the dialog shows. */
	readonly layout: FormLayout;
	/** The keys reach one field only: Enter on it submits, there being no next field to move to. */
	readonly sole: boolean;
	/** Whether Tern draws the form: it sits in the transcript there, hiding nothing, so it never hides. */
	readonly #native: () => boolean;
	readonly answers = signal<readonly FieldAnswer[]>([]);
	readonly active = signal<Active>(0);
	/** Highlighted row of the active choice field: an option index or {@link OTHER_ROW}. */
	readonly row = signal(0);
	/** Highlighted option of the open dropdown; undefined while it is closed. */
	readonly dropdown = signal<number | undefined>(undefined);
	readonly note = signal<NoteDraft | undefined>(undefined);
	readonly hidden = signal(false);
	/** Rows the card is scrolled past where the highlight anchors it: positive up, negative down. */
	readonly scroll = signal(0);
	/**
	 * The card as the terminal last drew it, for the field and row it drew: rows of the open group
	 * above and below the anchored card, and how far it can scroll with the highlight still on it.
	 * Undefined before the first paint and in Tern, where arrow keys never scroll.
	 */
	painted: Painted | undefined;
	/** Set by a key that scrolled the card or stopped at the top of the form: the scroll stays. */
	#keepScroll = false;
	/**
	 * Cells a textarea's rows wrap at as the terminal card last drew them, so
	 * Up/Down step through the rows on screen; undefined before that paint
	 * (Up/Down then step hard lines).
	 */
	wrapWidth: number | undefined;
	readonly focused: Signal<boolean>;
	/** The buttons beside Cancel and Submit; empty when the host passed none. */
	readonly actions: readonly HtmlFormAction[];
	/** The Submit row's button Enter presses: undefined for Submit, else an action or {@link CANCEL_ENTRY}. */
	readonly pressed = signal<HtmlFormAction | undefined>(undefined);
	readonly #callbacks: HtmlFormCallbacks;
	#done = false;
	/** Clipboard pastes still reading, oldest first; a submit waits for them. */
	readonly #pastes: PasteReservation[] = [];
	#submitAfterPastes = false;
	/** Vim editors of the text boxes by {@link boxKey}; empty without Vim mode. */
	readonly #vims = new Map<string, VimEditor>();
	/** The note editor's undo, cleared as each note opens. */
	#noteHistory: UndoHistory | undefined;

	constructor(
		form: HtmlForm,
		callbacks: HtmlFormCallbacks,
		options: {
			focused?: boolean;
			/** Vim mode: the text boxes take Vim keys (a password stays plain) and `j`/`k` step between option rows. */
			vim?: DialogVim;
			/** Whether Tern draws the form (reactive); a plain terminal when omitted. */
			native?: () => boolean;
			/**
			 * Buttons beside Cancel and Submit that end the form without submitting it. With any, ←/→ on
			 * the Submit row picks among Submit, them and Cancel, and Enter presses the one picked.
			 */
			actions?: readonly HtmlFormAction[];
			/** Saved submission; an absent choice in it was left unselected, even if HTML checked it. */
			initialData?: Readonly<HtmlFormData>;
		} = {},
	) {
		this.actions = options.actions ?? [];
		this.form = form;
		this.questions = fieldQuestions(form);
		this.layout = formLayout(form);
		this.#native = options.native ?? (() => false);
		this.#callbacks = callbacks;
		this.focused = signal(options.focused ?? true);
		this.answers.set(form.fields.map(field => initialAnswer(field, options.initialData)));
		if (options.vim) {
			const vim = options.vim;
			form.fields.forEach((field, index) => {
				if (field.kind === "text" && field.type !== "password") this.#addVim(vim, { kind: "text", field: index });
				else if (field.kind === "choice" && field.other && !isDropdown(field))
					this.#addVim(vim, { kind: "other", field: index });
			});
			this.#addVim(vim, { kind: "note" });
		}
		const reachable = form.fields.flatMap((_, index) => (this.reachable(index) ? [index] : []));
		this.sole = reachable.length === 1;
		// Open where the answer is, so Enter accepts a preselected choice instead of overwriting it.
		if (reachable.length > 0) this.#enter(reachable[0]!);
		else this.active.set("submit");
	}

	#addVim(options: DialogVim, box: TextBox): void {
		const history = new UndoHistory();
		if (box.kind === "note") this.#noteHistory = history;
		const vim = new VimEditor({
			...options,
			text: () => this.#line(box).text,
			cursor: () => this.#line(box).cursor,
			set: (text, cursor) => this.#setLine(box, { text, cursor }),
			document: () => this.#document(box) ?? new AtomDocument(this.#line(box).text),
			setDocument: (doc, cursor) => this.#setDocument(box, doc, cursor),
			clipboardDocument: payload => AtomDocument.fromRichText(payload.richText, undefined, payload.images),
			clipboardSlice: (doc, from, to) => {
				const richText = doc.sliceRichText(from, to);
				const images = doc.atoms.map(atom => atom.image);
				const compacted = compactImageAtoms(richText, images);
				return compacted
					? { richText: compacted.richText, images: compacted.keep.map(i => images[i]) }
					: { richText, images };
			},
			history,
			// `k`/`j` past a field's first or last line step to the previous or next row, as ↑/↓.
			...(box.kind === "note"
				? {}
				: {
						historyStep: (older: boolean) => this.#move(older ? -1 : 1),
					}),
		});
		vim.begin();
		this.#vims.set(boxKey(box), vim);
	}

	/** The Vim editor of `box`; undefined without Vim mode and in a password. */
	vim(box: TextBox): VimEditor | undefined {
		return this.#vims.get(boxKey(box));
	}

	/** The line and caret of `box`. */
	#line(box: TextBox): LineState {
		if (box.kind === "note") return untrack(this.note)?.line ?? { text: "", cursor: 0 };
		const answer = untrack(() => this.answer(box.field));
		return box.kind === "text" ? answer.text : answer.other;
	}

	#document(box: TextBox): AtomDocument | undefined {
		if (box.kind === "note") return this.note.peek()?.document;
		return this.answers.peek()[box.field]?.document;
	}

	#setLine(box: TextBox, line: LineState, document?: AtomDocument): void {
		if (box.kind === "note") {
			const note = this.note.peek();
			if (note) this.note.set({ ...note, line, document });
		} else if (box.kind === "text") this.#update(box.field, answer => ({ ...answer, text: line, document }));
		else this.#editOther(box.field, line, document);
	}

	/** Display numbering follows surviving atoms, including Vim puts and undo; remap the caret when a label changes width. */
	#setDocument(box: TextBox, doc: AtomDocument, cursor: number): void {
		if (doc.atoms.some((atom, i) => atom.data.type === "image" && atom.data.n !== i + 1)) {
			let n = 0;
			const numbered = doc.updateAtom(
				() => true,
				atom => ({ data: atom.data.type === "image" ? { ...atom.data, n: ++n } : atom.data, image: atom.image }),
			);
			doc = numbered.document;
			cursor = numbered.offset(cursor);
		}
		this.#setLine(box, { text: doc.text, cursor: doc.clampCursor(cursor, this.#line(box).cursor) }, doc);
	}

	/** Record one input operation in the box's Vim history, including ownership of the previous image chips. */
	#editBox(box: TextBox, next: LineState | { document: AtomDocument; cursor: number }): void {
		const vim = this.vim(box);
		const before = vim && { ...this.#line(box), document: this.#document(box) };
		if ("document" in next) this.#setDocument(box, next.document, next.cursor);
		else this.#setLine(box, next);
		if (before) vim?.edited(before);
	}

	#splice(box: TextBox, from: number, to: number, insert: string, cursor: number): void {
		const doc = this.#document(box);
		if (doc) {
			this.#editBox(box, doc.applyEdit(from, to, insert, cursor));
		} else {
			const { text } = this.#line(box);
			this.#editBox(box, { text: text.slice(0, from) + insert + text.slice(to), cursor });
		}
	}

	/** An edit from the mounted native field, against the text the terminal actually drew. */
	edit(box: TextBox, edit: TextEdit): void {
		const active = this.#activeBox();
		if (!active || boxKey(box) !== boxKey(active)) return;
		const field = box.kind === "text" ? this.field(box.field) : undefined;
		const apply = field?.kind === "text" && field.type === "password" ? applyMaskedEdit : applyEdit;
		const line = this.#line(box);
		const document = this.#document(box);
		if (document) {
			if (edit.len !== line.text.length) return;
			if (edit.from === edit.to && !edit.text) this.#editBox(box, { document, cursor: edit.cursor });
			else this.#splice(box, edit.from, edit.to, edit.text, edit.cursor);
		} else {
			const next = apply(line, edit);
			if (next) this.#editBox(box, next);
		}
	}

	/**
	 * A key typed into `box`: Vim takes it first in Vim mode, else it edits the line.
	 * False when the key is neither, so an app shortcut passes on.
	 */
	#typeKey(box: TextBox, key: KeyEvent): boolean {
		if (this.vim(box)?.handle(key)) return true;
		const line = this.#line(box);
		const next = editLine(line, key);
		if (!next) return false;
		const document = this.#document(box);
		if (!document) this.#editBox(box, next);
		else if (line.text === next.text) this.#editBox(box, { document, cursor: next.cursor });
		else {
			// editLine inserts at the caret or deletes towards it. Use those offsets, not a string diff:
			// identical characters beside an atom may belong to ordinary text.
			const from = Math.min(line.cursor, next.cursor);
			const removed = Math.max(0, line.text.length - next.text.length);
			this.#splice(box, from, from + removed, next.text.slice(from, next.cursor), next.cursor);
		}
		return true;
	}

	get fields(): readonly FormField[] {
		return this.form.fields;
	}

	field(index: number): FormField {
		return this.form.fields[index]!;
	}

	answer(index: number): FieldAnswer {
		return this.answers()[index]!;
	}

	question(index: number): string {
		return this.questions.get(this.field(index)) ?? this.field(index).name;
	}

	// ─── Answers ────────────────────────────────────────────────────────────

	/** The value field `index` submits (undefined: nothing), its images renumbered to the markers it keeps. */
	value(index: number): HtmlFormValue | undefined {
		const field = this.field(index);
		const answer = this.answer(index);
		if (field.kind === "text") return textValue(field, submissionText(answer.text.text, answer.document));
		const other = answer.otherChosen ? submissionText(answer.other.text, answer.document) : undefined;
		return choiceValue(field, answer.checked, other);
	}

	/** Whether field `index` holds an acceptable, non-empty answer. */
	answered(index: number): boolean {
		const value = this.value(index);
		if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return false;
		return fieldError(this.field(index), value) === undefined;
	}

	/**
	 * Why field `index`'s answer breaks the form's rules, shown as a warning; Submit sends it regardless.
	 * An empty required field is flagged only once the highlight has moved past it.
	 */
	error(index: number): string | undefined {
		if (!this.reachable(index)) return undefined;
		const value = this.value(index);
		const active = this.active();
		if (isBlank(value) && active !== "submit" && active <= index) return undefined;
		return fieldError(this.field(index), value);
	}

	/** How many fields {@link error} flags, for the Submit row. */
	errorCount(): number {
		return this.fields.reduce((count, _, index) => (this.error(index) === undefined ? count : count + 1), 0);
	}

	/**
	 * What choice field `index` shows folded: its options as pills (a disabled one only while it is
	 * checked), its chosen Other answer, and one note: the first checked option's, else the first one written.
	 */
	foldChoice(index: number): { pills: AskPill[]; note: string | undefined; noteDocument?: AtomDocument } {
		const field = this.field(index);
		const answer = this.answer(index);
		if (field.kind !== "choice") return { pills: [], note: undefined };
		const pills: AskPill[] = field.options.flatMap((option, at) =>
			option.disabled && !answer.checked.has(at)
				? []
				: [
						{
							label: flattenLine(spansText(option.label)) || option.value,
							chosen: answer.checked.has(at),
							act: `pick:${index}:${at}`,
						},
					],
		);
		const typed = flattenLine(answer.other.text);
		if (field.other && answer.otherChosen && typed !== "")
			pills.push({ label: `Other: ${typed}`, chosen: true, act: `open:${index}` });
		for (const option of [...answer.checked, ...answer.notes.keys()]) {
			const note = answer.notes.get(option)?.trim();
			if (note) return { pills, note: flattenLine(note), noteDocument: answer.noteDocuments.get(option) };
		}
		return { pills, note: undefined };
	}

	/** `2 of 5 answered`, for forms of two or more named questions the keyboard reaches. */
	progress(): string | undefined {
		const named = this.fields.flatMap((field, index) => (field.name && this.reachable(index) ? [index] : []));
		if (named.length < 2) return undefined;
		return `${named.filter(index => this.answered(index)).length} of ${named.length} answered`;
	}

	#update(index: number, change: (answer: FieldAnswer) => FieldAnswer): void {
		const answers = [...untrack(this.answers)];
		answers[index] = change(answers[index]!);
		this.answers.set(answers);
	}

	/** Choose option `option` of a radio group or select; toggle it in a checkbox group. */
	pick(index: number, option: number): void {
		const field = this.field(index);
		if (field.kind !== "choice" || field.options[option]?.disabled) return;
		this.#update(index, answer => {
			if (field.multi) {
				const checked = new Set(answer.checked);
				if (checked.has(option)) checked.delete(option);
				else checked.add(option);
				return { ...answer, checked };
			}
			return { ...answer, checked: new Set([option]), otherChosen: false };
		});
	}

	/** Choose (radio) or check (checkbox) the free-text answer. */
	chooseOther(index: number): void {
		const field = this.field(index);
		if (field.kind !== "choice" || !field.other) return;
		this.#update(index, answer =>
			field.multi ? { ...answer, otherChosen: true } : { ...answer, checked: new Set(), otherChosen: true },
		);
	}

	#editOther(index: number, next: LineState, document?: AtomDocument): void {
		const field = this.field(index) as ChoiceField;
		this.#update(index, answer => {
			const typed = next.text.trim() !== "";
			if (field.multi) return { ...answer, other: next, document, otherChosen: typed || answer.otherChosen };
			return {
				...answer,
				other: next,
				document,
				...(typed ? { checked: new Set<number>(), otherChosen: true } : {}),
			};
		});
	}

	// ─── Navigation ─────────────────────────────────────────────────────────

	/** Rows of a choice field the highlight moves through: enabled options, then Other. */
	rows(index: number): number[] {
		const field = this.field(index);
		if (field.kind !== "choice") return [];
		const rows = field.options.flatMap((option, i) => (option.disabled ? [] : [i]));
		if (field.other && !isDropdown(field)) rows.push(OTHER_ROW);
		return rows;
	}

	/** Whether the keyboard can reach field `index`: a text field, or a choice with an enabled option or an Other answer. */
	reachable(index: number): boolean {
		return this.field(index).kind === "text" || this.rows(index).length > 0;
	}

	/** The reachable field after (`1`) or before (`-1`) field `from`; undefined past either end. */
	#fieldFrom(from: number, delta: 1 | -1): number | undefined {
		for (let index = from + delta; index >= 0 && index < this.fields.length; index += delta)
			if (this.reachable(index)) return index;
		return undefined;
	}

	/**
	 * Open field `index` with the highlight where its answer is (its checked option, its chosen Other,
	 * else its first row), or on its `first` or `last` row.
	 */
	#enter(index: number, at: "answer" | "first" | "last" = "answer"): void {
		const field = this.field(index);
		let row = 0;
		if (field.kind === "choice") {
			const rows = this.rows(index);
			const answer = untrack(() => this.answer(index));
			if (isDropdown(field)) row = [...answer.checked][0] ?? rows[0] ?? 0;
			else if (at === "first") row = rows[0]!;
			else if (at === "last") row = rows[rows.length - 1]!;
			else {
				const other = field.other && answer.other.text.trim() !== "" && (field.multi || answer.checked.size === 0);
				row = rows.find(option => answer.checked.has(option)) ?? (other ? OTHER_ROW : rows[0]!);
			}
		}
		batch(() => {
			this.active.set(index);
			this.row.set(row);
			this.dropdown.set(undefined);
			// Leaving the Submit row forgets the button picked on it: back on it, Enter submits again.
			this.pressed.set(undefined);
		});
	}

	/** Open field `index` at its answer; nothing for a field the keyboard cannot reach. */
	open(index: number): void {
		if (index >= 0 && index < this.fields.length && this.reachable(index)) this.#enter(index);
	}

	/** The next field at its answer, or the Submit row after the last. */
	next(): void {
		const active = untrack(this.active);
		if (active === "submit") return;
		const target = this.#fieldFrom(active, 1);
		if (target === undefined) this.active.set("submit");
		else this.#enter(target);
	}

	/** The previous field at its answer; on the first field, its own answer. */
	previous(): void {
		const active = untrack(this.active);
		const target = this.#fieldFrom(active === "submit" ? this.fields.length : active, -1);
		if (target !== undefined) this.#enter(target);
		else if (active !== "submit") this.#enter(active);
	}

	/** Enter on a field: the next field, or submit when the form asks only this one. */
	#advance(): void {
		if (this.sole) this.submit();
		else this.next();
	}

	/** Open the next (`1`) or previous (`-1`) question group at its first field's answer; past the last, Submit. */
	jumpQuestion(delta: 1 | -1): void {
		const groups = this.layout.groups;
		const active = untrack(this.active);
		const target =
			(active === "submit" ? groups.length : groups.findIndex(group => group.fields.includes(active))) + delta;
		if (target === groups.length) {
			this.active.set("submit");
			return;
		}
		const field = groups[target]?.fields.find(index => this.reachable(index));
		if (field !== undefined) this.#enter(field);
	}

	/** Page through the open question, then open the neighbouring one. */
	#page(delta: 1 | -1): void {
		const painted = this.painted;
		if (painted !== undefined) {
			const here = this.#paintedHere();
			const step = Math.max(1, painted.rows - 1);
			if (!here) {
				this.scroll.set(untrack(this.scroll) - delta * step);
				this.#keepScroll = true;
				return;
			}
			if (this.#scrollQuestion(here, delta, step)) {
				this.#keepScroll = true;
				return;
			}
		}
		const active = untrack(this.active);
		this.jumpQuestion(delta);
		if (untrack(this.active) === active) this.#keepScroll = true;
	}

	/** A mouse-wheel tick over the terminal card; false once nothing more of the open question is hidden that way. */
	wheel(delta: 1 | -1): boolean {
		const here = this.#paintedHere();
		return here !== undefined && this.#scrollQuestion(here, delta, WHEEL_ROWS);
	}

	/** Scroll `rows` toward `delta` within the open question's painted bounds; false when already at its edge. */
	#scrollQuestion(here: Painted, delta: 1 | -1, rows: number): boolean {
		const shown = Math.max(-here.questionBelow, Math.min(untrack(this.scroll), here.questionAbove));
		const next = Math.max(-here.questionBelow, Math.min(shown - delta * rows, here.questionAbove));
		if (next === shown) return false;
		this.scroll.set(next);
		return true;
	}

	/** Move through the field's rows, scroll through the gap, then enter the neighbouring field's nearest row. */
	#move(delta: 1 | -1): void {
		const active = untrack(this.active);
		if (active !== "submit") {
			if (!isDropdown(this.field(active))) {
				const rows = this.rows(active);
				const next = rows.indexOf(untrack(this.row)) + delta;
				if (next >= 0 && next < rows.length) {
					this.row.set(rows[next]!);
					return;
				}
			}
			const group = this.layout.groups.find(g => g.fields.includes(active));
			if (delta < 0) {
				// Up reads the gap before this field first; at the top of the form the scroll stays.
				// Drawn for another field or row (keys ahead of the frame): scroll, which the painter clamps, rather than skip unseen text.
				const here = this.#paintedHere();
				const scroll = untrack(this.scroll);
				const more = this.painted !== undefined && (!here || scroll < here.above);
				if (more) this.scroll.set(scroll + 1);
				this.#keepScroll =
					more ||
					(group?.fields.find(i => this.reachable(i)) === active && this.#fieldFrom(active, -1) === undefined);
				if (this.#keepScroll) return;
			}
			if (delta > 0) {
				// Down reads the gap after this field before leaving, including keys ahead of the frame.
				const here = this.#paintedHere();
				const scroll = untrack(this.scroll);
				const more = this.painted !== undefined && (!here || scroll > -here.below);
				if (more) {
					this.scroll.set(scroll - 1);
					this.#keepScroll = true;
					return;
				}
			}
		}
		const target = this.#fieldFrom(active === "submit" ? this.fields.length : active, delta);
		if (target !== undefined) this.#enter(target, delta < 0 ? "last" : "first");
		else if (delta > 0 && active !== "submit") this.active.set("submit");
	}

	// ─── Submit ─────────────────────────────────────────────────────────────

	/** Data the form submits now. */
	data(): HtmlFormData {
		const data: HtmlFormData = Object.create(null);
		for (const [name, value] of this.form.hidden) data[name] = value;
		this.fields.forEach((field, index) => {
			if (!field.name) return;
			const value = untrack(() => this.value(index));
			if (value !== undefined) data[field.name] = value;
		});
		return data;
	}

	/** Notes on options, checked or not, in option order. */
	notes(): OptionNote[] {
		const out: OptionNote[] = [];
		this.fields.forEach((field, index) => {
			if (field.kind !== "choice") return;
			const answer = untrack(() => this.answer(index));
			for (const option of [...answer.notes.keys()].sort((a, b) => a - b)) {
				const text = answer.notes.get(option)!;
				const chosen = answer.checked.has(option);
				const document = answer.noteDocuments.get(option);
				out.push({
					name: field.name,
					question: untrack(() => this.question(index)),
					option: spansText(field.options[option]!.label),
					...(chosen ? { value: field.options[option]!.value } : { unchosen: true }),
					text: submissionText(text, document),
					...(document?.atoms.length ? { images: document.atoms.map(atom => atom.image!) } : {}),
				});
			}
		});
		return out;
	}

	/** Images pasted into free-text answers, by control name, each only when that field answers with their text. */
	images(): FormImages {
		const out = new Map<string, readonly ImageContent[]>();
		this.fields.forEach((field, index) => {
			if (!field.name) return;
			const answer = untrack(() => this.answer(index));
			if (answer.document?.atoms.length && (field.kind === "text" || answer.otherChosen))
				out.set(
					field.name,
					answer.document.atoms.map(atom => atom.image!),
				);
		});
		return out;
	}

	/** The answers as submitted: values, plus the option notes and free-text images that ride beside them. */
	result(): HtmlFormResult {
		const notes = this.notes();
		const images = this.images();
		return {
			data: this.data(),
			...(notes.length > 0 ? { notes } : {}),
			...(images.size > 0 ? { images } : {}),
		};
	}

	/** Send the answers as entered, rule breaks included (they were flagged, never blocking). */
	submit(): void {
		if (this.#done) return;
		if (this.#pastes.length > 0) {
			this.#submitAfterPastes = true;
			return;
		}
		if (this.#end()) this.#callbacks.onSubmit(this.result());
	}

	/** End the form unanswered. */
	cancel(): void {
		if (this.#end()) this.#callbacks.onCancel();
	}

	/** End the form with one of its {@link actions}, whatever the fields hold. */
	act(id: string): void {
		if (this.#end()) this.#callbacks.onAction?.(id);
	}

	timeout(): void {
		if (this.#end()) this.#callbacks.onTimeout?.(this.result());
	}

	/**
	 * Mark the form ended: true only the first time, so however it ends (Submit, Cancel, an action, the
	 * countdown) it reports once and ignores what follows, such as a double Enter or an Esc right after.
	 */
	#end(): boolean {
		if (this.#done) return false;
		this.#done = true;
		return true;
	}

	// ─── Notes ──────────────────────────────────────────────────────────────

	/** Start a note for the highlighted option (of the open dropdown, or the choice list). */
	startNote(target?: number): void {
		const active = untrack(this.active);
		if (active === "submit") return;
		const field = this.field(active);
		const option = target ?? untrack(this.dropdown) ?? untrack(this.row);
		if (field.kind !== "choice" || field.options[option]?.disabled !== false) return;
		const draft = untrack(this.note);
		if (draft?.field === active && draft.option === option) return;
		if (draft) this.saveNote();
		if (target !== undefined) {
			this.row.set(target);
			if (untrack(this.dropdown) !== undefined) this.dropdown.set(target);
		}
		const answer = untrack(() => this.answer(active));
		const text = answer.notes.get(option) ?? "";
		const document = answer.noteDocuments.get(option);
		this.note.set({ field: active, option, line: { text, cursor: text.length }, document });
		// Each note opens in the start mode with its own undo, wherever the last one was left.
		this.#noteHistory?.clear();
		this.vim({ kind: "note" })?.begin();
	}

	/** Replace the open box's text (a history pick); false without one. */
	setBoxText(text: string): boolean {
		const box = this.#activeBox();
		if (!box) return false;
		this.#editBox(box, { text, cursor: text.length });
		return true;
	}

	/** Type `text` at the caret of the open box as it is, without {@link paste}'s attachment-path detection. */
	insertText(text: string): void {
		const box = this.#activeBox();
		if (box) this.#pasteInto(box, text);
	}

	/**
	 * Insert an image atom at the caret of the open box (see
	 * {@link HtmlFormCallbacks.onPasteImage}); false when the box takes no images.
	 */
	attachImage(image: ImageContent, dims?: { readonly width: number; readonly height: number }): boolean {
		const box = this.#activeBox();
		if (!box || !this.#takesImages(box)) return false;
		const { text, cursor } = this.#line(box);
		const doc = this.#document(box) ?? new AtomDocument(text);
		const atom = AtomDocument.fromRichText(
			[
				{
					type: "image",
					n: 1,
					dims: dims && { w: dims.width, h: dims.height },
					link: imageAttachmentSource(image)?.path,
				},
			],
			undefined,
			[image],
		);
		this.#editBox(box, doc.insertDocument(cursor, cursor, atom));
		return true;
	}

	/** Save the note (blank removes it). */
	saveNote(): void {
		const note = untrack(this.note);
		if (!note) return;
		batch(() => {
			this.#update(note.field, answer => {
				const notes = new Map(answer.notes);
				const noteDocuments = new Map(answer.noteDocuments);
				if (!note.line.text.trim()) notes.delete(note.option);
				else notes.set(note.option, note.line.text);
				if (note.document?.atoms.length) noteDocuments.set(note.option, note.document);
				else noteDocuments.delete(note.option);
				return { ...answer, notes, noteDocuments };
			});
			this.note.set(undefined);
		});
	}

	/** Close the note editor, keeping the note as it was saved. */
	keepNote(): void {
		this.note.set(undefined);
	}

	// ─── Keys ───────────────────────────────────────────────────────────────

	/**
	 * A key while the form holds focus; true when the form took it. Keys it does not bind return
	 * false so app-wide shortcuts (Alt+L display reset, Ctrl+T, Ctrl+R, …) reach the shell's global
	 * handlers (#11213, #12217, #20771).
	 */
	key(key: KeyEvent): boolean {
		const step = this.#vimRowStep(key);
		const routed: KeyEvent = step ? { id: step, kind: key.kind, raw: key.raw } : key;
		// A key release neither scrolls nor drops the scroll.
		if (key.kind === "release") return this.#key(routed);
		const here = this.#paintedHere();
		const scroll = untrack(this.scroll);
		// The scroll actually on screen: a resize may have shrunk what fits.
		const shown = here ? Math.max(-here.questionBelow, Math.min(scroll, here.questionAbove)) : scroll;
		const box = this.#activeBox();
		const vim = box && this.vim(box);
		const vimNormal = vim && untrack(vim.mode) === "normal" && vim.pendingText() === "";
		const down = listKeyId(routed) === "down" || (vimNormal === true && (key.text === "j" || key.text === "+"));
		const up = listKeyId(routed) === "up" || (vimNormal === true && (key.text === "k" || key.text === "-"));
		// Scroll back until the highlight shows, then move it (including Vim's text-box keys).
		if (down && shown > Math.max(0, here?.upReveal ?? 0)) {
			this.scroll.set(shown - 1);
			return true;
		}
		if (up && shown < -Math.max(0, here?.downReveal ?? 0)) {
			this.scroll.set(shown + 1);
			return true;
		}
		this.#keepScroll = false;
		const handled = this.#key(routed);
		if (!this.#keepScroll) this.scroll.set(0);
		return handled;
	}

	/** {@link painted} when it is of the open field and row; keys since the last frame may have moved on. */
	#paintedHere(): HtmlFormModel["painted"] {
		const painted = this.painted;
		return painted?.active === untrack(this.active) && painted.row === untrack(this.row) ? painted : undefined;
	}

	/**
	 * `j`/`k` in Vim mode on a row that takes no typing (an option, Submit): `down`/`up`. A dropdown,
	 * closed or open, keeps its letter type-ahead; text boxes step on their own (Normal mode's `j`/`k`
	 * past the first or last line).
	 */
	#vimRowStep(key: KeyEvent): "down" | "up" | undefined {
		if (this.#vims.size === 0 || (key.id !== "j" && key.id !== "k")) return undefined;
		if (untrack(this.hidden) || untrack(this.note) || untrack(this.dropdown) !== undefined) return undefined;
		const active = untrack(this.active);
		if (active !== "submit") {
			const field = this.field(active);
			if (field.kind !== "choice" || isDropdown(field) || untrack(this.row) === OTHER_ROW) return undefined;
		}
		return key.id === "j" ? "down" : "up";
	}

	#key(key: KeyEvent): boolean {
		const id = listKeyId(key);
		const hidden = untrack(this.hidden);
		if (getKeybindings().matches(key, "app.ask.hide")) {
			if (!this.#native()) {
				// A hidden form shows no dropdown.
				batch(() => {
					this.hidden.set(!hidden);
					this.dropdown.set(undefined);
				});
			}
			return true;
		}
		if (!hidden) {
			if (getKeybindings().matches(key, "app.clipboard.pasteImage")) {
				this.#pasteKey();
				return true;
			}
			// A box in Vim mode takes Escape first: it leaves Insert or Visual mode, or drops a half-typed command.
			const box = this.#activeBox();
			const vim = box && this.vim(box);
			if (vim?.consumesEscape() && (key.id === "escape" || key.id === "ctrl+[")) {
				vim.handle(key);
				return true;
			}
			if (untrack(this.note)) return this.#noteKey(key);
			if (untrack(this.dropdown) !== undefined) return this.#dropdownKey(key);
		}
		// Esc hands the keys to the composer, where Esc cancels the ask (by interrupting the turn, when one runs).
		if (matchesSelectCancel(key)) {
			this.#callbacks.releaseKeys?.();
			return true;
		}
		if (hidden) {
			if (!getKeybindings().matches(key, "tui.select.confirm")) return false;
			this.hidden.set(false);
			return true;
		}
		const active = untrack(this.active);
		if (id === "pageUp" || id === "pageDown") {
			this.#page(id === "pageDown" ? 1 : -1);
			return true;
		}
		if (active === "submit") return this.#submitKey(key);
		const field = this.field(active);
		if (id === "tab") {
			this.next();
			return true;
		}
		if (id === "shift+tab") {
			this.previous();
			return true;
		}
		if (field.kind === "text") return this.#textKey(active, field, key);
		if (isDropdown(field)) return this.#selectKey(active, field, key);
		return this.#choiceKey(active, field, key);
	}

	#submitKey(key: KeyEvent): boolean {
		const id = listKeyId(key);
		if (this.actions.length > 0 && (id === "left" || id === "right")) {
			const row = [undefined, ...this.actions, CANCEL_ENTRY];
			const at = row.indexOf(untrack(this.pressed));
			this.pressed.set(row[(at + (id === "right" ? 1 : row.length - 1)) % row.length]);
			return true;
		}
		switch (id) {
			case "enter": {
				const pressed = untrack(this.pressed);
				if (pressed === CANCEL_ENTRY) this.cancel();
				else if (pressed) this.act(pressed.id);
				else this.submit();
				return true;
			}
			case "tab":
				this.#callbacks.releaseKeys?.();
				return true;
			case "shift+tab":
				this.previous();
				return true;
			case "up":
				this.#move(-1);
				return true;
			case "left":
				this.jumpQuestion(-1);
				return true;
		}
		return false;
	}

	#choiceKey(index: number, field: ChoiceField, key: KeyEvent): boolean {
		const id = listKeyId(key);
		const row = untrack(this.row);
		if (id === "up" || id === "down") {
			this.#move(id === "up" ? -1 : 1);
			return true;
		}
		const answer = untrack(() => this.answer(index));
		if (row === OTHER_ROW) {
			// The Other row is a text box: every other key types into it.
			if (getKeybindings().matches(key, "tui.select.confirm")) {
				// Back on Other after picking an option: Enter makes the kept text the answer again.
				if (!field.multi && answer.other.text.trim() !== "") this.chooseOther(index);
				this.#advance();
				return true;
			}
			return this.#typeKey({ kind: "other", field: index }, key);
		}
		switch (id) {
			case "left":
			case "right":
				this.jumpQuestion(id === "right" ? 1 : -1);
				return true;
			case "space":
				this.pick(index, row);
				return true;
			case "enter":
				// Enter picks a radio; on a checkbox group with nothing checked yet it checks the highlighted
				// box, so Enter alone never leaves the group empty.
				if (!field.multi || answer.checked.size === 0) this.pick(index, row);
				this.#advance();
				return true;
		}
		if (!getKeybindings().matches(key, "app.ask.note")) return false;
		this.startNote();
		return true;
	}

	#selectKey(index: number, field: ChoiceField, key: KeyEvent): boolean {
		const id = listKeyId(key);
		// Printable keys type ahead here; only a non-printable note key opens a note.
		if (!isPrintable(key) && getKeybindings().matches(key, "app.ask.note")) {
			this.startNote();
			return true;
		}
		const options = this.rows(index);
		const chosen = [...untrack(() => this.answer(index)).checked][0] ?? options[0]!;
		const at = options.indexOf(chosen);
		switch (id) {
			case "space":
				this.dropdown.set(chosen);
				return true;
			case "left":
			case "right": {
				const next = options[Math.max(0, Math.min(options.length - 1, at + (id === "left" ? -1 : 1)))]!;
				this.pick(index, next);
				this.row.set(next);
				return true;
			}
			case "up":
				this.#move(-1);
				return true;
			case "down":
				this.#move(1);
				return true;
			case "enter":
				this.#advance();
				return true;
		}
		// Type-ahead: the next option whose label starts with the letter.
		const typed = key.text?.toLowerCase();
		if (!typed || typed.length !== 1) return false;
		const order = [...options.slice(at + 1), ...options.slice(0, at + 1)];
		const match = order.find(i => spansText(field.options[i]!.label).toLowerCase().startsWith(typed));
		if (match !== undefined) {
			this.pick(index, match);
			this.row.set(match);
		}
		return true;
	}

	#dropdownKey(key: KeyEvent): boolean {
		const id = listKeyId(key);
		// Printable keys type ahead here; only a non-printable note key opens a note.
		if (!isPrintable(key) && getKeybindings().matches(key, "app.ask.note")) {
			this.startNote();
			return true;
		}
		const active = untrack(this.active) as number;
		const options = this.rows(active);
		const at = options.indexOf(untrack(this.dropdown)!);
		const to = (i: number) => this.dropdown.set(options[Math.max(0, Math.min(options.length - 1, i))]);
		switch (id) {
			case "up":
				to(at - 1);
				return true;
			case "down":
				to(at + 1);
				return true;
			case "pageUp":
				to(0);
				return true;
			case "pageDown":
				to(options.length - 1);
				return true;
			case "enter": {
				const option = untrack(this.dropdown)!;
				batch(() => {
					this.pick(active, option);
					this.row.set(option);
					this.dropdown.set(undefined);
				});
				return true;
			}
			case "escape":
				this.dropdown.set(undefined);
				return true;
		}
		const typed = key.text?.toLowerCase();
		if (!typed || typed.length !== 1) return false;
		const field = this.field(active) as ChoiceField;
		const order = [...options.slice(at + 1), ...options.slice(0, at + 1)];
		const match = order.find(i => spansText(field.options[i]!.label).toLowerCase().startsWith(typed));
		if (match !== undefined) this.dropdown.set(match);
		return true;
	}

	#textKey(index: number, field: TextField, key: KeyEvent): boolean {
		const id = listKeyId(key);
		const box: TextBox = { kind: "text", field: index };
		if (id === "up" || id === "down") {
			// A textarea's caret moves between its rows as drawn; from its first or last row the highlight moves on.
			const { text, cursor } = this.#line(box);
			const rows = field.multiline ? layoutText(text, this.wrapWidth ?? Number.MAX_SAFE_INTEGER) : [];
			const row = rowOf(rows, cursor);
			const target = row + (id === "up" ? -1 : 1);
			if (target >= 0 && target < rows.length) {
				const at = offsetAt(text, rows, target, columnOf(text, rows[row]!, cursor));
				const document = this.#document(box);
				this.#editBox(box, document ? { document, cursor: at } : { text, cursor: at });
			} else this.#move(id === "up" ? -1 : 1);
			return true;
		}
		const keybindings = getKeybindings();
		if (field.multiline && keybindings.matches(key, "tui.input.newLine")) {
			const { cursor } = this.#line(box);
			if (!this.vim(box)?.handle(key)) this.#splice(box, cursor, cursor, "\n", cursor + 1);
			return true;
		}
		if (!keybindings.matches(key, "tui.input.submit")) return this.#typeKey(box, key);
		this.#advance();
		return true;
	}

	#noteKey(key: KeyEvent): boolean {
		const box: TextBox = { kind: "note" };
		const id = listKeyId(key);
		if (id === "up" || id === "down") {
			// The caret moves between the note's lines; past its first or last it stays.
			const { text, cursor } = this.#line(box);
			const rows = layoutText(text, Number.MAX_SAFE_INTEGER);
			const row = rowOf(rows, cursor);
			const target = row + (id === "up" ? -1 : 1);
			if (target >= 0 && target < rows.length) {
				const at = offsetAt(text, rows, target, columnOf(text, rows[row]!, cursor));
				const document = this.#document(box);
				this.#editBox(box, document ? { document, cursor: at } : { text, cursor: at });
			}
			return true;
		}
		const keybindings = getKeybindings();
		// A note takes line breaks, as a textarea does.
		if (keybindings.matches(key, "tui.input.newLine")) {
			const { cursor } = this.#line(box);
			if (!this.vim(box)?.handle(key)) this.#splice(box, cursor, cursor, "\n", cursor + 1);
			return true;
		}
		if (keybindings.matches(key, "tui.input.submit")) {
			this.saveNote();
			return true;
		}
		if (matchesSelectCancel(key)) {
			this.keepNote();
			return true;
		}
		return this.#typeKey(box, key);
	}

	/** A paste into the focused editor (text field, Other answer, note). */
	paste(text: string): void {
		// Text the host read for the paste key goes where that key was pressed.
		const reserved = this.#pastes.find(paste => paste.open);
		if (reserved) {
			reserved.open = false;
			if (text !== "") this.#pasteInto(reserved.target, text);
			return;
		}
		const target = this.#activeBox();
		if (target && this.#takesImages(target)) {
			// An empty paste is an image-only clipboard; a paste of image paths attaches them.
			if (text === "") return this.#callbacks.onPasteImage?.();
			const paths = extractImagePastePathsFromText(text);
			if (paths && this.#callbacks.onPasteImagePath) {
				for (const path of paths) this.#callbacks.onPasteImagePath(path);
				return;
			}
		}
		if (target) this.#pasteInto(target, text);
	}

	/**
	 * The box taking keys and pastes, read reactively: the open note, the open text field, or the
	 * highlighted Other answer. Undefined while the form is hidden or the Submit row holds the keys.
	 */
	#openBox(): TextBox | undefined {
		if (this.hidden()) return undefined;
		if (this.note()) return { kind: "note" };
		const active = this.active();
		if (active === "submit") return undefined;
		const field = this.field(active);
		if (field.kind === "text") return { kind: "text", field: active };
		if (!isDropdown(field) && this.dropdown() === undefined && this.row() === OTHER_ROW)
			return { kind: "other", field: active };
		return undefined;
	}

	/** {@link openBox} for the key and paste paths, where a read must not subscribe. */
	#activeBox(): TextBox | undefined {
		return untrack(() => this.#openBox());
	}

	/** Whether `box` takes pasted images: a note, a free-text field, or a choice's Other answer. */
	#takesImages(box: TextBox): boolean {
		if (!this.#callbacks.onPasteImage) return false;
		if (box.kind === "note") return untrack(this.note) !== undefined;
		if (box.kind === "other") return true;
		const field = this.field(box.field);
		return field.kind === "text" && field.type !== "password";
	}

	/** Whether the open box takes pasted images right now, so the host points its image-paste target at the form. */
	imagesTaken(): boolean {
		const box = this.#openBox();
		return box !== undefined && this.#takesImages(box);
	}

	#pasteInto(target: TextBox, text: string): void {
		if (target.kind === "note" && !untrack(this.note)) return;
		const field = target.kind === "note" ? undefined : this.field(target.field);
		// Only a textarea and a note keep line breaks; a note keeps a lone carriage return as pasted.
		const flat =
			target.kind === "note"
				? text.replace(/\r\n/g, "\n")
				: field?.kind === "text" && field.multiline
					? text.replace(/\r\n?/g, "\n")
					: text.replace(/\r?\n/g, " ");
		const { cursor } = this.#line(target);
		this.#splice(target, cursor, cursor, flat, cursor + flat.length);
		// Like typing, a paste into the open box scrolls the card back to its caret; a late one into a box left behind does not.
		const active = this.#activeBox();
		if (active && boxKey(active) === boxKey(target)) this.scroll.set(0);
	}

	/**
	 * The paste key: a box that takes images reads the clipboard through the host's image paste;
	 * any other text box asks the host for the clipboard's text, reserving the box until it arrives.
	 */
	#pasteKey(): void {
		const target = this.#activeBox();
		if (!target) return;
		if (this.#takesImages(target)) return this.#callbacks.onPasteImage?.();
		const read = this.#callbacks.onPasteClipboard;
		if (!read) return;
		const reservation: PasteReservation = { target, open: true };
		this.#pastes.push(reservation);
		read().then(
			pasted => this.#settlePaste(reservation, pasted),
			() => this.#settlePaste(reservation, false),
		);
	}

	/** A clipboard read ended: a submit held behind it goes ahead once the last one lands, or is dropped when one failed. */
	#settlePaste(reservation: PasteReservation, pasted: boolean): void {
		const at = this.#pastes.indexOf(reservation);
		if (at !== -1) this.#pastes.splice(at, 1);
		const delivered = pasted && !reservation.open;
		reservation.open = false;
		if (!delivered) this.#submitAfterPastes = false;
		if (this.#pastes.length === 0 && this.#submitAfterPastes) {
			this.#submitAfterPastes = false;
			this.submit();
		}
	}

	// ─── Pointer / native events ────────────────────────────────────────────

	/** A UI action (`open:<field>`, `pick:<field>:<option>`, `note`, `save-note`, `submit`, `cancel`). */
	action(act: string, key: string): void {
		const note = untrack(this.note);
		if (act === "save-note") {
			// An outside click belongs to its editor, not to the note or focus that the click opened next.
			const editor = /(?:^|\/)f(\d+)\/note(\d+)\/input$/.exec(key);
			if (editor && note && note.field === Number(editor[1]) && note.option === Number(editor[2])) this.saveNote();
			return;
		}
		this.#callbacks.claimKeys?.();
		if (act === "note") {
			const row = /(?:^|\/)f(\d+)\/o(\d+)$/.exec(key);
			if (row && untrack(this.active) === Number(row[1])) this.startNote(Number(row[2]));
			return;
		}
		if (note) {
			if (act === "cancel") this.keepNote();
			return;
		}
		const open = /^open:(\d+)$/.exec(act);
		if (open) return this.open(Number(open[1]));
		const pick = /^pick:(\d+):(\d+)$/.exec(act);
		if (pick) return this.pick(Number(pick[1]), Number(pick[2]));
		if (act.startsWith(ACTION_ACT)) return this.act(act.slice(ACTION_ACT.length));
		switch (act) {
			case "submit":
				return this.submit();
			case "cancel":
				return this.cancel();
		}
	}

	/** A checkbox toggles on select only, not again on the following activation. */
	select(field: number, item: string, activate: boolean): void {
		this.#callbacks.claimKeys?.();
		const target = this.fields[field];
		if (target?.kind !== "choice" || untrack(this.note)) return;
		const option = /^o(\d+)$/.exec(item);
		const index = option ? Number(option[1]) : OTHER_ROW;
		if (index === OTHER_ROW ? item !== "other" || !target.other : target.options[index]?.disabled !== false) return;
		batch(() => {
			if (untrack(this.active) !== field) this.open(field);
			this.row.set(index);
			if (index === OTHER_ROW) {
				if (!target.multi) this.chooseOther(field);
			} else if (!target.multi || !activate) this.pick(field, index);
		});
	}
}

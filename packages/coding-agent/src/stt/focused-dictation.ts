import type { EditableField } from "@oh-my-pi/pi-tui";
import type { DictationTarget } from "./push-to-talk";

/**
 * Dictation into any editable field by editing its text: the not-yet-final words stand in the field
 * as volatile text until the final ones replace them. The mic glyph is shown by the field itself
 * (see `EditableField.setCaretGlyph`); the composer and the `/btw` follow-up draw it on their own.
 */
export class FieldDictationTarget implements DictationTarget {
	readonly #field: EditableField;
	readonly #submit: () => void;
	#volatile: { readonly from: number; readonly text: string } | undefined;

	/** `submit` presses Enter in the field: what a spoken submit command does there. */
	constructor(field: EditableField, submit: () => void) {
		this.#field = field;
		this.#submit = submit;
	}

	setVolatileText(text: string): void {
		const current = this.#volatile;
		this.#volatile = undefined;
		// Typing in front of the volatile text moved it; what no longer matches stays as final text.
		const held = current !== undefined && this.#field.text().startsWith(current.text, current.from);
		const from = held ? current.from : this.#field.cursor();
		const to = held ? from + current.text.length : from;
		if (this.#field.replace(from, to, text) && text) this.#volatile = { from, text };
	}

	clearVolatileText(): void {
		this.setVolatileText("");
	}

	commitVolatileText(text: string): void {
		this.setVolatileText(text);
		this.#volatile = undefined;
	}

	deleteBeforeCursor(count: number): void {
		const at = this.#field.cursor();
		const from = Math.max(0, at - count);
		if (from < at) this.#field.replace(from, at, "");
	}

	submit(): void {
		this.#submit();
	}

	setCaretGlyph(glyph: string | undefined): void {
		this.#field.setCaretGlyph(glyph);
	}
}

/**
 * A dictation target that follows the keyboard focus. Each write goes to the target `resolve`
 * returns at that moment (`fallback` when it returns null): words dictated before the focus moved
 * stay where they were committed, the volatile text and the mic glyph move with the focus.
 */
export class FocusedDictationTarget implements DictationTarget {
	readonly #resolve: () => DictationTarget | null;
	readonly #fallback: DictationTarget;
	/** The target showing the volatile text and the mic glyph. */
	#holder: DictationTarget | undefined;
	/** The target the last committed words went to: where a spoken command's words are. */
	#committed: DictationTarget | undefined;
	#volatile = "";
	#glyph: string | undefined;

	constructor(resolve: () => DictationTarget | null, fallback: DictationTarget) {
		this.#resolve = resolve;
		this.#fallback = fallback;
	}

	/** Move the volatile text and the glyph to the target now focused; returns it. */
	#follow(): DictationTarget {
		const next = this.#resolve() ?? this.#fallback;
		const previous = this.#holder;
		if (next === previous) return next;
		previous?.clearVolatileText();
		previous?.setCaretGlyph(undefined);
		this.#holder = next;
		if (this.#glyph !== undefined) next.setCaretGlyph(this.#glyph);
		if (this.#volatile) next.setVolatileText(this.#volatile);
		return next;
	}

	setVolatileText(text: string): void {
		this.#volatile = "";
		this.#follow().setVolatileText(text);
		this.#volatile = text;
	}

	clearVolatileText(): void {
		this.#volatile = "";
		this.#holder?.clearVolatileText();
	}

	commitVolatileText(text: string): void {
		this.#volatile = "";
		const target = this.#follow();
		target.commitVolatileText(text);
		this.#committed = target;
	}

	deleteBeforeCursor(count: number): void {
		(this.#committed ?? this.#follow()).deleteBeforeCursor(count);
	}

	submit(): void {
		const target = this.#follow();
		if (!this.#committed || this.#committed === target) target.submit();
	}

	setCaretGlyph(glyph: string | undefined): void {
		this.#glyph = glyph;
		this.#follow().setCaretGlyph(glyph);
	}
}

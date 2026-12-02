/**
 * State of the swipe deck: an ask whose form is a `<booldeck>` deck, answered card by card. The top card is
 * swiped right (yes), left (no) or up (skip); undo brings the last one back. A note on the top card says what to
 * do differently about it, or what to know; it goes along with the card's verdict. Once every card is decided
 * the deck shows its tally and Enter sends it.
 */
import { batch, type KeyEvent, type Signal, signal, type TextEdit, untrack } from "@oh-my-pi/pi-tui";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { listKeyId, matchesSelectCancel } from "../../../config/keybindings/matchers";
import { cardQuestion, defaultFormData, type HtmlFormData, type OptionNote } from "../../../tools/html-form/data";
import type { HtmlForm, SwipeCard } from "../../../tools/html-form/parse";
import { applyEdit } from "../../overlays/panels/common";
import { editLine, type LineState } from "../../overlays/settings/line-edit";

/** What the user did with a card: swiped it right, left, or up past it. */
export type Verdict = "yes" | "no" | "skip";

/** The verdict each key gives the top card (list ids, so remapped arrows follow); Vim's `hjkl` lean the same way. */
const KEY_VERDICTS: Readonly<Record<string, Verdict>> = {
	right: "yes",
	l: "yes",
	y: "yes",
	left: "no",
	h: "no",
	n: "no",
	up: "skip",
	k: "skip",
	s: "skip",
};

/** Keys that bring the last decided card back. */
const UNDO_KEYS: Readonly<Record<string, true>> = { down: true, j: true, backspace: true, u: true };

/** The keys of `app.ask.note` the deck leaves to notes: those it does not take to decide or undo (`n` says no). */
export function deckNoteKeys(): string[] {
	return getKeybindings()
		.keysFor("app.ask.note")
		.filter(key => !KEY_VERDICTS[key] && !UNDO_KEYS[key]);
}

/** The top card's node key in the native deck: a throw from it names its card. */
const THROWN_CARD = /(?:^|\/)k(\d+)$/;

/** How the host hears from the deck. */
export interface SwipeDeckCallbacks {
	onSubmit(data: HtmlFormData, notes: OptionNote[]): void;
	onCancel(): void;
	/** The countdown ran out: the verdicts and notes so far are sent. */
	onTimeout?(data: HtmlFormData, notes: OptionNote[]): void;
	/** The deck gives keys back to the composer (Escape, Tab). */
	releaseKeys?(): void;
	/** A pointer action in the deck: it takes keys again. */
	claimKeys?(): void;
}

/** A note being written on one card. */
export interface CardNoteDraft {
	readonly card: number;
	readonly line: LineState;
}

/** A card and the verdict it got. */
export interface Decision {
	readonly card: number;
	readonly verdict: Verdict;
}

export class SwipeDeckModel {
	readonly form: HtmlForm;
	readonly cards: readonly SwipeCard[];
	/** Each card's question ({@link cardQuestion}). */
	readonly questions: readonly string[];
	/** The verdicts so far, in card order: the top card is `cards[verdicts().length]`. */
	readonly verdicts = signal<readonly Verdict[]>([]);
	/** The card a key or button just decided, flying off the deck until the next decision or an undo. */
	readonly leaving = signal<Decision | undefined>(undefined);
	/** The card an undo just brought back, with the verdict it had: the terminal flies it back in. */
	readonly undone = signal<Decision | undefined>(undefined);
	readonly hidden = signal(false);
	/** Saved notes by card index. */
	readonly savedNotes = signal<ReadonlyMap<number, string>>(new Map());
	/** The note being written on the top card; undefined while none is open. */
	readonly note = signal<CardNoteDraft | undefined>(undefined);
	readonly focused: Signal<boolean>;
	/** Whether Tern draws the deck: it sits in the transcript there, hiding nothing, so it never hides. */
	readonly #native: () => boolean;
	readonly #callbacks: SwipeDeckCallbacks;
	#done = false;

	constructor(
		form: HtmlForm,
		callbacks: SwipeDeckCallbacks,
		options: {
			focused?: boolean;
			/** Whether Tern draws the deck (reactive); a plain terminal when omitted. */
			native?: () => boolean;
		} = {},
	) {
		this.form = form;
		this.cards = form.cards;
		this.questions = form.cards.map(cardQuestion);
		this.#callbacks = callbacks;
		this.#native = options.native ?? (() => false);
		this.focused = signal(options.focused ?? true);
	}

	/** Index of the top card; `cards.length` once every card is decided. */
	current(): number {
		return this.verdicts().length;
	}

	finished(): boolean {
		return this.current() >= this.cards.length;
	}

	/** `3 of 10`: the top card's place, `10 of 10` once every card is decided. */
	progress(): string {
		return `${Math.min(this.current() + 1, this.cards.length)} of ${this.cards.length}`;
	}

	/**
	 * What a verdict reads as across the deck: the side label every card shares (`<booldeck yes="Keep">`), else
	 * `Yes`/`No`; `Skip` for a skip.
	 */
	label(verdict: Verdict): string {
		if (verdict === "skip") return "Skip";
		const labels = new Set(this.cards.map(card => (verdict === "yes" ? card.yes : card.no)));
		const [only] = labels;
		return labels.size === 1 && only ? only : verdict === "yes" ? "Yes" : "No";
	}

	/** How many cards got each verdict. */
	tally(): Record<Verdict, number> {
		const counts: Record<Verdict, number> = { yes: 0, no: 0, skip: 0 };
		for (const verdict of this.verdicts()) counts[verdict]++;
		return counts;
	}

	/** The note saved on card `index`. */
	noteOf(index: number): string | undefined {
		return this.savedNotes().get(index);
	}

	/** Give the top card `verdict`; a pointer `thrown` card already flew off, so it does not leave again. */
	decide(verdict: Verdict, options: { thrown?: boolean } = {}): void {
		const verdicts = untrack(this.verdicts);
		const card = verdicts.length;
		if (card >= this.cards.length) return;
		batch(() => {
			this.verdicts.set([...verdicts, verdict]);
			this.leaving.set(options.thrown ? undefined : { card, verdict });
			this.undone.set(undefined);
		});
	}

	/** Bring the last decided card back to the top, undecided. */
	undo(): void {
		const verdicts = untrack(this.verdicts);
		if (verdicts.length === 0) return;
		batch(() => {
			this.verdicts.set(verdicts.slice(0, -1));
			this.leaving.set(undefined);
			this.undone.set({ card: verdicts.length - 1, verdict: verdicts.at(-1)! });
		});
	}

	/** Hidden inputs and any field defaults, then each named card swiped right (`true`) or left (`false`). */
	data(): HtmlFormData {
		const data = defaultFormData(this.form);
		untrack(this.verdicts).forEach((verdict, index) => {
			const name = this.cards[index]!.name;
			if (name && verdict !== "skip") data[name] = verdict === "yes";
		});
		return data;
	}

	/**
	 * The saved notes in card order, each with what its card got: the side it went to (`true`/`false` in the
	 * data), else `Skipped` or `Undecided` with no value.
	 */
	notes(): OptionNote[] {
		const saved = untrack(this.savedNotes);
		const verdicts = untrack(this.verdicts);
		const notes: OptionNote[] = [];
		this.cards.forEach((card, index) => {
			const text = saved.get(index);
			if (text === undefined || !card.name) return;
			const verdict = verdicts[index];
			const decided = verdict === "yes" || verdict === "no";
			notes.push({
				name: card.name,
				question: this.questions[index]!,
				option: decided ? (verdict === "yes" ? card.yes : card.no) : verdict === "skip" ? "Skipped" : "Undecided",
				...(decided ? { value: verdict === "yes" } : {}),
				text,
			});
		});
		return notes;
	}

	submit(): void {
		if (this.#done) return;
		this.#done = true;
		this.#callbacks.onSubmit(this.data(), this.notes());
	}

	cancel(): void {
		this.#callbacks.onCancel();
	}

	timeout(): void {
		if (this.#done) return;
		this.#done = true;
		this.#callbacks.onTimeout?.(this.data(), this.notes());
	}

	// ─── Notes ──────────────────────────────────────────────────────────────

	/** Open a note on the top card, holding what was saved on it. */
	startNote(): void {
		const card = untrack(this.verdicts).length;
		if (card >= this.cards.length) return;
		const text = untrack(this.savedNotes).get(card) ?? "";
		this.note.set({ card, line: { text, cursor: text.length } });
	}

	/** Save the open note on its card (blank removes it). */
	saveNote(): void {
		const draft = untrack(this.note);
		if (!draft) return;
		const saved = new Map(untrack(this.savedNotes));
		if (draft.line.text.trim() === "") saved.delete(draft.card);
		else saved.set(draft.card, draft.line.text);
		batch(() => {
			this.savedNotes.set(saved);
			this.note.set(undefined);
		});
	}

	/** Close the open note, keeping what was saved on its card. */
	keepNote(): void {
		this.note.set(undefined);
	}

	/** An edit from the mounted native note field, against the text the terminal actually drew. */
	edit(edit: TextEdit): void {
		const draft = untrack(this.note);
		if (!draft) return;
		const line = applyEdit(draft.line, edit);
		if (line) this.note.set({ card: draft.card, line });
	}

	/** A paste into the open note, on one line; false without one. */
	paste(text: string): boolean {
		const draft = untrack(this.note);
		if (!draft) return false;
		const flat = text.replace(/\r?\n/g, " ");
		const { text: before, cursor } = draft.line;
		this.note.set({
			card: draft.card,
			line: { text: before.slice(0, cursor) + flat + before.slice(cursor), cursor: cursor + flat.length },
		});
		return true;
	}

	#noteKey(key: KeyEvent): boolean {
		if (getKeybindings().matches(key, "tui.input.submit")) {
			this.saveNote();
			return true;
		}
		if (matchesSelectCancel(key)) {
			this.keepNote();
			return true;
		}
		const draft = untrack(this.note)!;
		const line = editLine(draft.line, key);
		if (!line) return false;
		this.note.set({ card: draft.card, line });
		return true;
	}

	/**
	 * A key while the deck holds focus; true when the deck took it. A held key decides one card only, and keys
	 * the deck does not bind return false so app-wide shortcuts reach the shell.
	 */
	key(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const keybindings = getKeybindings();
		if (keybindings.matches(key, "app.ask.hide")) {
			if (!this.#native()) this.hidden.set(!untrack(this.hidden));
			return true;
		}
		// An open note takes the keys: Enter saves it, Esc closes it, the rest type.
		if (!untrack(this.hidden) && untrack(this.note)) return this.#noteKey(key);
		// Esc hands the keys to the composer, where Esc cancels the ask (by interrupting the turn, when one runs).
		if (matchesSelectCancel(key)) {
			this.#callbacks.releaseKeys?.();
			return true;
		}
		if (untrack(this.hidden)) {
			if (!keybindings.matches(key, "tui.select.confirm")) return false;
			this.hidden.set(false);
			return true;
		}
		const id = listKeyId(key);
		if (id === "tab") {
			this.#callbacks.releaseKeys?.();
			return true;
		}
		if (id === "enter") {
			if (untrack(this.verdicts).length < this.cards.length) return false;
			this.submit();
			return true;
		}
		const verdict = KEY_VERDICTS[id];
		if (verdict) {
			if (key.kind === "press") this.decide(verdict);
			return true;
		}
		if (UNDO_KEYS[id]) {
			if (key.kind === "press") this.undo();
			return true;
		}
		if (!keybindings.matches(key, "app.ask.note")) return false;
		if (key.kind === "press") this.startNote();
		return true;
	}

	/**
	 * A pointer action from node `key` (a key path): a button, or the top card thrown by the pointer. While a
	 * note is open, deciding its card saves it first; undo and submit wait for it to close.
	 */
	action(act: string, key: string): void {
		this.#callbacks.claimKeys?.();
		const writing = untrack(this.note) !== undefined;
		switch (act) {
			case "yes":
			case "no":
			case "skip": {
				// A throw meant for a card keys have decided since is stale.
				const thrown = THROWN_CARD.exec(key);
				if (thrown && Number(thrown[1]) !== untrack(this.verdicts).length) return;
				batch(() => {
					this.saveNote();
					this.decide(act, { thrown: thrown !== null });
				});
				return;
			}
			case "note":
				if (!writing) this.startNote();
				return;
			case "save-note":
				return this.saveNote();
			case "undo":
				if (!writing) this.undo();
				return;
			case "submit":
				if (!writing) this.submit();
				return;
			case "keep-note":
				return this.keepNote();
			case "cancel":
				if (!writing) this.cancel();
				return;
		}
	}
}

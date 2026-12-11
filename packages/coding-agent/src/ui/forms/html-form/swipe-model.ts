/**
 * State of the swipe deck: an ask whose form is a `<booldeck>` deck, answered card by card. The top card is
 * swiped right (yes), left (no) or skipped, and the deck moves on to the next card still undecided; up opens a
 * note on it, which goes along with whatever verdict the card gets. Down steps back a card and a pip (Tern)
 * brings any card on top: a card revisited keeps its verdict and note until changed. Once every card is
 * decided the deck shows its tally and Enter sends it.
 */
import { batch, type KeyEvent, type Signal, signal, type TextEdit, untrack } from "@oh-my-pi/pi-tui";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { listKeyId, matchesSelectCancel } from "../../../config/keybindings/matchers";
import {
	cardQuestion,
	defaultFormData,
	type HtmlFormData,
	type HtmlFormResult,
	type OptionNote,
} from "../../../tools/html-form/data";
import type { HtmlForm, SwipeCard } from "../../../tools/html-form/parse";
import { applyEdit } from "../../overlays/panels/common";
import { editLine, type LineState } from "../../overlays/settings/line-edit";

/** What the user did with a card: swiped it right, left, or skipped it. */
export type Verdict = "yes" | "no" | "skip";

/** The verdict each key gives the top card (list ids, so remapped arrows follow); Vim's `hl` lean the same way. */
const KEY_VERDICTS: Readonly<Record<string, Verdict>> = {
	right: "yes",
	l: "yes",
	y: "yes",
	left: "no",
	h: "no",
	n: "no",
	s: "skip",
};

/** Keys that open the top card's note: up, as back is down (Vim's `k` and `j`). */
const NOTE_KEYS: Readonly<Record<string, true>> = { up: true, k: true };

/** Keys that step back to the previous card. */
const BACK_KEYS: Readonly<Record<string, true>> = { down: true, j: true, backspace: true, u: true };

/** The top card's node key in the native deck: a throw from it names its card. */
const THROWN_CARD = /(?:^|\/)k(\d+)$/;

/** Action id prefix of a pip: `go:<card>` brings that card on top. */
export const GO_ACT = "go:";

/** How the host hears from the deck. */
export interface SwipeDeckCallbacks {
	onSubmit(result: HtmlFormResult): void;
	onCancel(): void;
	/** The countdown ran out: the verdicts and notes saved so far are sent. */
	onTimeout?(result: HtmlFormResult): void;
	/** The deck gives keys back to the composer (Escape, Tab). */
	releaseKeys?(): void;
	/** A pointer action in the deck: it takes keys again. */
	claimKeys?(): void;
}

/** A card and the verdict it got. */
export interface Decision {
	readonly card: number;
	readonly verdict: Verdict;
}

/** A card a step back or a pip brought on top, over the card that was there (`cards.length`: the tally). */
export interface Arrival {
	readonly card: number;
	readonly over: number;
}

export class SwipeDeckModel {
	readonly form: HtmlForm;
	readonly cards: readonly SwipeCard[];
	/** Each card's question ({@link cardQuestion}). */
	readonly questions: readonly string[];
	/** Each card's verdict by index; undefined while undecided. */
	readonly verdicts: Signal<readonly (Verdict | undefined)[]>;
	/** Index of the top card; `cards.length` while the deck shows its tally. */
	readonly current = signal(0);
	/** The card a key or button just decided, flying off the deck until the next decision or a move. */
	readonly leaving = signal<Decision | undefined>(undefined);
	/** The card a step back or a pip just brought on top: the terminal flies it in. */
	readonly arriving = signal<Arrival | undefined>(undefined);
	/** Saved notes by card index; a blank note is never kept. */
	readonly notes = signal<ReadonlyMap<number, string>>(new Map());
	/** The note being written on the top card; undefined while none is open. */
	readonly note = signal<LineState | undefined>(undefined);
	readonly hidden = signal(false);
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
		this.verdicts = signal<readonly (Verdict | undefined)[]>(form.cards.map(() => undefined));
		this.#callbacks = callbacks;
		this.#native = options.native ?? (() => false);
		this.focused = signal(options.focused ?? true);
	}

	/** Whether every card has a verdict: Enter sends them, wherever the deck stands. */
	finished(): boolean {
		return !this.verdicts().includes(undefined);
	}

	/** The card the deck moves on to once the top card is decided; undefined when none would be left undecided. */
	next(): number | undefined {
		const card = this.#after(this.verdicts(), this.current());
		return card < this.cards.length ? card : undefined;
	}

	/** The first undecided card after `card`, wrapping around; `cards.length` when there is none. */
	#after(verdicts: readonly (Verdict | undefined)[], card: number): number {
		const count = this.cards.length;
		for (let step = 1; step < count; step++) {
			const at = (card + step) % count;
			if (verdicts[at] === undefined) return at;
		}
		return count;
	}

	/** `3 of 10`: the top card's place, `10 of 10` while the deck shows its tally. */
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
		for (const verdict of this.verdicts()) if (verdict) counts[verdict]++;
		return counts;
	}

	/** The label card `index` shows for `verdict`: its side's, or `Skip`. */
	cardLabel(index: number, verdict: Verdict): string {
		const card = this.cards[index]!;
		return verdict === "yes" ? card.yes : verdict === "no" ? card.no : "Skip";
	}

	/**
	 * Give the top card `verdict` and move on to the next undecided card, saving a note open on it (a pointer
	 * decides while the keys type into the note); a pointer `thrown` card already flew off, so it does not leave
	 * again.
	 */
	decide(verdict: Verdict, options: { thrown?: boolean } = {}): void {
		const card = untrack(this.current);
		if (card >= this.cards.length) return;
		const verdicts = untrack(this.verdicts).with(card, verdict);
		batch(() => {
			this.saveNote();
			this.verdicts.set(verdicts);
			this.current.set(this.#after(verdicts, card));
			this.leaving.set(options.thrown ? undefined : { card, verdict });
			this.arriving.set(undefined);
		});
	}

	/** Step back to the card before the top one (from the tally, the last card). */
	back(): void {
		const card = untrack(this.current);
		if (card > 0) this.go(card - 1);
	}

	/** Bring card `card` on top, saving a note open on the top card; verdicts stay as they are. */
	go(card: number): void {
		const over = untrack(this.current);
		if (card === over || this.cards[card] === undefined) return;
		batch(() => {
			this.saveNote();
			this.current.set(card);
			this.leaving.set(undefined);
			this.arriving.set({ card, over });
		});
	}

	/** Open the top card's note on its saved text, the caret at its end. */
	startNote(): void {
		const card = untrack(this.current);
		if (card >= this.cards.length) return;
		const text = untrack(this.notes).get(card) ?? "";
		this.note.set({ text, cursor: text.length });
	}

	/** Save the open note on the top card (blank removes it) and close it. */
	saveNote(): void {
		const line = untrack(this.note);
		if (!line) return;
		const card = untrack(this.current);
		const notes = new Map(untrack(this.notes));
		if (line.text.trim()) notes.set(card, line.text);
		else notes.delete(card);
		batch(() => {
			this.notes.set(notes);
			this.note.set(undefined);
		});
	}

	/** Close the open note, keeping the note as it was saved. */
	keepNote(): void {
		this.note.set(undefined);
	}

	/** An edit Tern's editor made to the open note. */
	edit(edit: TextEdit): void {
		const line = untrack(this.note);
		const next = line && applyEdit(line, edit);
		if (next) this.note.set(next);
	}

	/** A paste into the open note at its caret, line breaks as spaces; false with no note open. */
	paste(text: string): boolean {
		const line = untrack(this.note);
		if (!line) return false;
		const flat = text.replace(/\r?\n/g, " ");
		const { cursor } = line;
		this.note.set({
			text: line.text.slice(0, cursor) + flat + line.text.slice(cursor),
			cursor: cursor + flat.length,
		});
		return true;
	}

	/** Hidden inputs and any field defaults, then each named card swiped right (`true`) or left (`false`). */
	data(): HtmlFormData {
		const data = defaultFormData(this.form);
		untrack(this.verdicts).forEach((verdict, index) => {
			const name = this.cards[index]!.name;
			if (name && (verdict === "yes" || verdict === "no")) data[name] = verdict === "yes";
		});
		return data;
	}

	/**
	 * {@link data}, plus each saved note in card order under its card's verdict: `true`/`false` for a swiped card,
	 * no value for one skipped or still undecided.
	 */
	result(): HtmlFormResult {
		const verdicts = untrack(this.verdicts);
		const saved = untrack(this.notes);
		const notes = this.cards.flatMap((card, index): OptionNote[] => {
			const text = saved.get(index);
			if (text === undefined) return [];
			const verdict = verdicts[index] ?? "skip";
			return [
				{
					name: card.name,
					question: this.questions[index]!,
					option: this.cardLabel(index, verdict),
					...(verdict === "skip" ? {} : { value: verdict === "yes" }),
					text,
				},
			];
		});
		return { data: this.data(), ...(notes.length > 0 ? { notes } : {}) };
	}

	submit(): void {
		if (this.#done) return;
		this.#done = true;
		this.#callbacks.onSubmit(this.result());
	}

	cancel(): void {
		this.#callbacks.onCancel();
	}

	timeout(): void {
		if (this.#done) return;
		this.#done = true;
		this.#callbacks.onTimeout?.(this.result());
	}

	/**
	 * A key while the deck holds focus; true when the deck took it. A held key decides one card only, and keys
	 * the deck does not bind return false so app-wide shortcuts reach the shell. While a note is open the keys
	 * type into it.
	 */
	key(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const keybindings = getKeybindings();
		if (keybindings.matches(key, "app.ask.hide")) {
			if (!this.#native()) this.hidden.set(!untrack(this.hidden));
			return true;
		}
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
			if (untrack(this.verdicts).includes(undefined)) return false;
			this.submit();
			return true;
		}
		const verdict = KEY_VERDICTS[id];
		if (verdict) {
			if (key.kind === "press") this.decide(verdict);
			return true;
		}
		if (NOTE_KEYS[id]) {
			if (key.kind === "press") this.startNote();
			return true;
		}
		if (!BACK_KEYS[id]) return false;
		if (key.kind === "press") this.back();
		return true;
	}

	/** A key typed into the open note: Enter saves it, Escape keeps the saved one, the rest edit the line. */
	#noteKey(key: KeyEvent): boolean {
		if (getKeybindings().matches(key, "tui.input.submit")) {
			if (key.kind === "press") this.saveNote();
			return true;
		}
		if (matchesSelectCancel(key)) {
			this.keepNote();
			return true;
		}
		const next = editLine(untrack(this.note)!, key);
		if (!next) return false;
		this.note.set(next);
		return true;
	}

	/**
	 * A pointer action from node `key` (a key path): a button (`note`, `save-note` and `keep-note` for the note,
	 * `undo` stepping back), a pip ({@link GO_ACT}), or the top card thrown by the pointer.
	 */
	action(act: string, key: string): void {
		this.#callbacks.claimKeys?.();
		switch (act) {
			case "note":
				return this.startNote();
			case "save-note":
				return this.saveNote();
			case "keep-note":
				return this.keepNote();
			case "yes":
			case "no":
			case "skip": {
				// A throw meant for a card keys have decided since is stale.
				const thrown = THROWN_CARD.exec(key);
				if (thrown && Number(thrown[1]) !== untrack(this.current)) return;
				this.decide(act, { thrown: thrown !== null });
				return;
			}
			case "undo":
				return this.back();
			case "submit":
				return this.submit();
			case "cancel":
				return this.cancel();
		}
		if (act.startsWith(GO_ACT)) this.go(Number(act.slice(GO_ACT.length)));
	}
}

import type { ReasoningField } from "./reasoning-source";

/** What a hold releases, in arrival order. */
export type HeldReasoningRelease =
	| { type: "trace"; data: string }
	| { type: "thinking"; field: ReasoningField; text: string };

/** The characters each header part accepts. */
const HEADER_CHARS = { fixed: "rt1.", version: "0123456789", tail: "0123456789." } as const;
const NON_BASE64 = /[^A-Za-z0-9+/]/;
const BASE64 = /[A-Za-z0-9+/]/;
/**
 * Where a trace can start: a whole header, or a header prefix ending the delta so it
 * can continue in the next one. A trace never starts inside a word (`smart1.2.3`).
 */
const TRACE_START = /(?<![A-Za-z0-9+/])(?:rt1\.\d+\.|r(?:t(?:1(?:\.\d*)?)?)?$)/g;

/**
 * Holds reasoning text while it can still be an encrypted `rt1.<version>.<base64>`
 * trace, so no fragment of ciphertext renders as thinking. Input is already
 * de-duplicated across mirrored fields. A trace ends at its base64 padding
 * (`==` after 2 mod 4 characters, `=` after 3 mod 4) or at the first character
 * that cannot extend it; the rest of the delta is then scanned for the next
 * trace, so prose or a second trace right behind a trace is not absorbed.
 * Base64 characters right after an unpadded trace cannot be told from more
 * ciphertext and are absorbed. Text that turns out not to be a trace is
 * released unchanged, per field. A switch to another reasoning field ends the
 * hold: a padded trace seals, partial text releases, so independent fields never
 * advance or seal another field's trace.
 *
 * Only new text is validated, so a long trace fragmented into many deltas
 * costs linear time.
 */
export class EncryptedTraceHold {
	#pieces: Array<readonly [ReasoningField, string]> = [];
	/** The field the held text arrived on; a different field ends the hold. */
	#field: ReasoningField | undefined;
	#headerLength = 0;
	#headerDone = false;
	#bodyChars = 0;
	/** `=` still owed once padding has started; 0 closes the trace. */
	#padRemaining: number | undefined;
	/** Last released character, so a trace is not started mid-word across deltas. */
	#lastChar: string | undefined;

	get holding(): boolean {
		return this.#pieces.length > 0;
	}

	push(field: ReasoningField, text: string): HeldReasoningRelease[] {
		const released: HeldReasoningRelease[] = [];
		if (this.holding && field !== this.#field) {
			released.push(...(this.#padRemaining === 0 ? [this.#seal()] : this.#release()));
		}
		let rest = text;
		while (rest) {
			if (!this.holding) {
				const start = this.#findStart(rest);
				if (start > 0) {
					released.push({ type: "thinking", field, text: rest.slice(0, start) });
					this.#lastChar = rest[start - 1];
					rest = rest.slice(start);
					continue;
				}
			}
			const taken = this.#take(rest);
			if (taken > 0) {
				this.#field = field;
				this.#pieces.push([field, rest.slice(0, taken)]);
			}
			if (taken === rest.length) {
				if (taken > 0) this.#lastChar = rest[taken - 1];
				break;
			}
			rest = rest.slice(taken);
			if (this.#headerDone && this.#bodyChars > 0) {
				const data = this.#pieces.map(piece => piece[1]).join("");
				released.push(this.#seal());
				this.#lastChar = data.at(-1);
				continue;
			}
			released.push(...this.#release());
		}
		return released;
	}

	/** Releases whatever is held: a complete trace seals, anything else replays as thinking. */
	flush(): HeldReasoningRelease[] {
		if (!this.holding) return [];
		return this.#headerDone && this.#bodyChars > 0 ? [this.#seal()] : this.#release();
	}

	/**
	 * Where `rest` may start a trace, or its length when it cannot. Matches inside
	 * `rest` already check the word boundary; an index 0 checks the last released
	 * character.
	 */
	#findStart(rest: string): number {
		TRACE_START.lastIndex = 0;
		for (let match = TRACE_START.exec(rest); match; match = TRACE_START.exec(rest)) {
			if (match[0].length === 0) return rest.length;
			if (match.index > 0 || !BASE64.test(this.#lastChar ?? "")) return match.index;
		}
		return rest.length;
	}

	#reset(): void {
		this.#pieces = [];
		this.#field = undefined;
		this.#headerLength = 0;
		this.#headerDone = false;
		this.#bodyChars = 0;
		this.#padRemaining = undefined;
	}

	#seal(): HeldReasoningRelease {
		const data = this.#pieces.map(piece => piece[1]).join("");
		this.#reset();
		return { type: "trace", data };
	}

	#release(): HeldReasoningRelease[] {
		const pieces = this.#pieces;
		this.#reset();
		return pieces.map(([field, text]) => ({ type: "thinking", field, text }));
	}

	/** Length of the longest prefix of `text` that keeps the held text a trace or the start of one. */
	#take(text: string): number {
		let taken = 0;
		// Validated one character at a time against the header's length, never by
		// re-testing the whole header, so a long version number stays linear.
		while (!this.#headerDone && taken < text.length) {
			const character = text[taken];
			if (!this.#accepts(character)) return taken;
			this.#headerLength++;
			taken++;
			this.#headerDone = this.#headerLength > 4 && character === ".";
		}
		return this.#headerDone ? taken + this.#takeBody(text.slice(taken)) : taken;
	}

	/** Whether `character` extends the header: the fixed `rt1.` in order, then digits and one `.`. */
	#accepts(character: string): boolean {
		if (this.#headerLength < 4) return HEADER_CHARS.fixed[this.#headerLength] === character;
		if (this.#headerLength === 4) return HEADER_CHARS.version.includes(character);
		return HEADER_CHARS.tail.includes(character);
	}

	#takeBody(text: string): number {
		let characters = 0;
		let owed = this.#padRemaining ?? 0;
		if (this.#padRemaining === undefined) {
			const stop = text.search(NON_BASE64);
			characters = stop < 0 ? text.length : stop;
			this.#bodyChars += characters;
			const remainder = this.#bodyChars % 4;
			owed = remainder === 2 ? 2 : remainder === 3 ? 1 : 0;
		}
		let padding = 0;
		while (padding < owed && text.startsWith("=", characters + padding)) padding++;
		if (padding > 0) this.#padRemaining = owed - padding;
		return characters + padding;
	}
}

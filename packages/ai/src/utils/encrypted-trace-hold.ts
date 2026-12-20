import { isEncryptedReasoningTracePrefix, type ReasoningField } from "./reasoning-source";

/** What a hold releases, in arrival order. */
export type HeldReasoningRelease =
	| { type: "trace"; data: string }
	| { type: "thinking"; field: ReasoningField; text: string };

const TRACE_HEADER = /^rt1\.\d+\.$/;
const NON_BASE64 = /[^A-Za-z0-9+/]/;

/**
 * Holds reasoning text while it can still be an encrypted `rt1.<version>.<base64>`
 * trace, so no fragment of ciphertext renders as thinking. Input is already
 * de-duplicated across mirrored fields. A trace ends at its base64 padding
 * (`==` after 2 mod 4 characters, `=` after 3 mod 4) or at the first character
 * that cannot extend it; the rest of the delta is then fresh input, so prose or
 * a second trace right behind a trace is not absorbed. Base64 characters right
 * after an unpadded trace cannot be told from more ciphertext and are absorbed.
 * Text that turns out not to be a trace is released unchanged, per field.
 *
 * Only new text is validated, so a long trace fragmented into many deltas
 * costs linear time.
 */
export class EncryptedTraceHold {
	#pieces: Array<readonly [ReasoningField, string]> = [];
	#header = "";
	#headerDone = false;
	#bodyChars = 0;
	/** `=` still owed once padding has started; 0 closes the trace. */
	#padRemaining: number | undefined;

	get holding(): boolean {
		return this.#pieces.length > 0;
	}

	push(field: ReasoningField, text: string): HeldReasoningRelease[] {
		const released: HeldReasoningRelease[] = [];
		let rest = text;
		while (rest) {
			const taken = this.#take(rest);
			if (taken > 0) this.#pieces.push([field, rest.slice(0, taken)]);
			if (taken === rest.length) break;
			rest = rest.slice(taken);
			if (this.#isTrace()) {
				released.push(this.#seal());
				continue;
			}
			released.push(...this.#release(), { type: "thinking", field, text: rest });
			break;
		}
		return released;
	}

	/** Releases whatever is held: a complete trace seals, anything else replays as thinking. */
	flush(): HeldReasoningRelease[] {
		if (!this.holding) return [];
		return this.#isTrace() ? [this.#seal()] : this.#release();
	}

	#isTrace(): boolean {
		return this.#headerDone && this.#bodyChars > 0;
	}

	#reset(): void {
		this.#pieces = [];
		this.#header = "";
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
		while (!this.#headerDone && taken < text.length) {
			const next = this.#header + text[taken];
			if (!isEncryptedReasoningTracePrefix(next)) return taken;
			this.#header = next;
			taken++;
			this.#headerDone = TRACE_HEADER.test(next);
		}
		return this.#headerDone ? taken + this.#takeBody(text.slice(taken)) : taken;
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

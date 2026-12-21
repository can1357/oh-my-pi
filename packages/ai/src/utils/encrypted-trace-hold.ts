import type { ReasoningField } from "./reasoning-source";

/** What a hold releases, in arrival order. */
export type HeldReasoningRelease =
	| { type: "trace"; data: string }
	| { type: "thinking"; field: ReasoningField; text: string };

/** The characters each header part accepts. */
const HEADER_CHARS = { fixed: "rt1.", version: "0123456789", tail: "0123456789." } as const;
const NON_BASE64 = /[^A-Za-z0-9+/]/;
/** A whole header, or a header prefix ending the delta so it can continue in the next one. */
const TRACE_AT = /rt1\.\d+\.|r(?:t(?:1(?:\.\d*)?)?)?$/y;
/** A line break, then a trace header (or its prefix at the end of the delta). */
const TRACE_AFTER_LINE_BREAK = /\n[^\S\n]*(?=rt1\.\d+\.|r(?:t(?:1(?:\.\d*)?)?)?$)/g;
const LINE_BREAK_END = /\n[^\S\n]*$/;

/**
 * Holds reasoning text while it can still be an encrypted `rt1.<version>.<base64>`
 * trace, so no fragment of ciphertext renders as thinking. Input is already
 * de-duplicated across mirrored fields; each remaining field is scanned on its
 * own, so an independent field never advances, seals, or releases another
 * field's trace.
 *
 * A trace starts only where a field's reasoning run starts, right after a
 * sealed trace (whitespace aside), or at the start of a line, so a trace-shaped
 * token inside prose stays prose. A trace ends at its base64 padding (`==`
 * after 2 mod 4 characters, `=` after 3 mod 4) or at the first character that
 * cannot extend it; the rest of the delta is then scanned for the next trace.
 * Base64 characters right after an unpadded trace cannot be told from more
 * ciphertext and are absorbed. Text that turns out not to be a trace is
 * released unchanged.
 *
 * Only new text is validated, so a long trace fragmented into many deltas
 * costs linear time.
 */
export class EncryptedTraceHold {
	#scans = new Map<ReasoningField, TraceScan>();

	get holding(): boolean {
		for (const scan of this.#scans.values()) if (scan.holding) return true;
		return false;
	}

	push(field: ReasoningField, text: string): HeldReasoningRelease[] {
		let scan = this.#scans.get(field);
		if (!scan) {
			scan = new TraceScan(field);
			this.#scans.set(field, scan);
		}
		const released: HeldReasoningRelease[] = [];
		scan.push(text, released);
		return released;
	}

	/** Releases whatever is held: a complete trace seals, anything else replays as thinking. */
	flush(): HeldReasoningRelease[] {
		const released: HeldReasoningRelease[] = [];
		for (const scan of this.#scans.values()) scan.flush(released);
		return released;
	}

	/** Ends the reasoning run: flushes, and the next reasoning on any field may open with a trace. */
	boundary(): HeldReasoningRelease[] {
		const released = this.flush();
		this.#scans.clear();
		return released;
	}
}

/** One field's scan state. */
class TraceScan {
	#pieces: string[] = [];
	#headerLength = 0;
	#headerDone = false;
	#bodyChars = 0;
	/** `=` still owed once padding has started; 0 closes the trace. */
	#padRemaining: number | undefined;
	/** Whether a trace may start at the next character. */
	#canStart = true;

	constructor(readonly field: ReasoningField) {}

	get holding(): boolean {
		return this.#pieces.length > 0;
	}

	get #complete(): boolean {
		return this.#headerDone && this.#bodyChars > 0;
	}

	push(text: string, released: HeldReasoningRelease[]): void {
		let rest = text;
		while (rest) {
			if (!this.holding) {
				const start = this.#findStart(rest);
				if (start > 0) {
					const plain = rest.slice(0, start);
					released.push({ type: "thinking", field: this.field, text: plain });
					this.#canStart = LINE_BREAK_END.test(plain) || (this.#canStart && plain.trim() === "");
					rest = rest.slice(start);
					continue;
				}
			}
			const taken = this.#take(rest);
			if (taken > 0) this.#pieces.push(rest.slice(0, taken));
			if (taken === rest.length) break;
			rest = rest.slice(taken);
			if (this.#complete) {
				released.push(this.#seal());
				this.#canStart = true;
				continue;
			}
			this.#release(released);
			this.#canStart = false;
		}
	}

	flush(released: HeldReasoningRelease[]): void {
		if (!this.holding) return;
		if (this.#complete) {
			released.push(this.#seal());
			this.#canStart = true;
			return;
		}
		this.#release(released);
		this.#canStart = false;
	}

	/** Where `rest` starts a trace, or its length when it cannot. */
	#findStart(rest: string): number {
		if (this.#canStart) {
			const lead = rest.length - rest.trimStart().length;
			TRACE_AT.lastIndex = lead;
			if (TRACE_AT.test(rest)) return lead;
		}
		TRACE_AFTER_LINE_BREAK.lastIndex = 0;
		const match = TRACE_AFTER_LINE_BREAK.exec(rest);
		return match ? match.index + match[0].length : rest.length;
	}

	#reset(): void {
		this.#pieces = [];
		this.#headerLength = 0;
		this.#headerDone = false;
		this.#bodyChars = 0;
		this.#padRemaining = undefined;
	}

	#seal(): HeldReasoningRelease {
		const data = this.#pieces.join("");
		this.#reset();
		return { type: "trace", data };
	}

	#release(released: HeldReasoningRelease[]): void {
		for (const text of this.#pieces) released.push({ type: "thinking", field: this.field, text });
		this.#reset();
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

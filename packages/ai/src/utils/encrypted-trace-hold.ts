import type { ReasoningField } from "./reasoning-source";

/** What a hold releases, in arrival order. */
export type HeldReasoningRelease =
	| { type: "trace"; data: string }
	| { type: "thinking"; field: ReasoningField; text: string };

const TRACE_BODY = /^[A-Za-z0-9+/=]*$/;

/**
 * Classifies each reasoning field's run as a whole: the run is an encrypted
 * trace exactly when its entire text is `rt1.<version>.<base64>`, the
 * contract SubQ's own SDK (`@ai-sdk/subquadratic`) applies per reasoning part.
 * A run is held while its text can still become a trace; once it cannot, the
 * held text and everything after it stream as plain thinking. `end()` closes
 * every run: a complete trace seals, anything else releases as thinking.
 *
 * Fields are classified independently. A field that mirrors another carries
 * the same trace, or a prefix of it when it lags, so at `end()` a trace that
 * is a prefix of another field's trace is the same trace and is dropped.
 */
export class EncryptedTraceHold {
	#runs = new Map<ReasoningField, TraceRun>();

	get holding(): boolean {
		for (const run of this.#runs.values()) if (run.held) return true;
		return false;
	}

	push(field: ReasoningField, text: string): HeldReasoningRelease[] {
		let run = this.#runs.get(field);
		if (!run) {
			run = new TraceRun();
			this.#runs.set(field, run);
		}
		const released = run.push(text);
		return released === undefined ? [] : [{ type: "thinking", field, text: released }];
	}

	/** Ends the reasoning run on every field. */
	end(): HeldReasoningRelease[] {
		if (this.#runs.size === 0) return [];
		const held = [...this.#runs].flatMap(([field, run]) => (run.held ? [{ field, run }] : []));
		this.#runs.clear();
		const released: HeldReasoningRelease[] = [];
		for (const [index, { field, run }] of held.entries()) {
			const mirrored = held.some(
				(other, otherIndex) =>
					other.run.complete &&
					other.run.held.startsWith(run.held) &&
					(other.run.held.length > run.held.length || otherIndex < index),
			);
			if (mirrored) continue;
			released.push(run.complete ? { type: "trace", data: run.held } : { type: "thinking", field, text: run.held });
		}
		return released;
	}
}

/** One field's run: held text plus where it stands in `rt1.<digits>.<base64>`. */
class TraceRun {
	held = "";
	/** The run stopped matching: its text streams as plain thinking. */
	#plain = false;
	/** Characters of the fixed `rt1.` matched so far. */
	#fixed = 0;
	#digits = 0;
	/** Body characters after the second `.`, or -1 before it. */
	#body = -1;

	get complete(): boolean {
		return this.#body > 0;
	}

	/** Holds `text` while the run can still be a trace; otherwise returns what to release. */
	push(text: string): string | undefined {
		if (this.#plain) return text;
		if (this.#extend(text)) {
			this.held += text;
			return undefined;
		}
		const released = this.held + text;
		this.held = "";
		this.#plain = true;
		return released;
	}

	/** Advances the match over `text`; false once the run can no longer be a trace. */
	#extend(text: string): boolean {
		let index = 0;
		for (; index < text.length && this.#body < 0; index++) {
			const character = text[index];
			if (this.#fixed < 4) {
				if (character !== "rt1."[this.#fixed]) return false;
				this.#fixed++;
			} else if (character >= "0" && character <= "9") this.#digits++;
			else if (character === "." && this.#digits > 0) this.#body = 0;
			else return false;
		}
		if (this.#body < 0) return true;
		const body = index === 0 ? text : text.slice(index);
		if (!TRACE_BODY.test(body)) return false;
		this.#body += body.length;
		return true;
	}
}

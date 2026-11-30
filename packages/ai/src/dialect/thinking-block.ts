import { partialSuffixOverlap } from "./coercion";
import type { InbandScanEvent } from "./types";

/**
 * One in-band thinking block being streamed: accumulates its text and emits the
 * `thinkingStart` / `thinkingDelta` / `thinkingEnd` events every tag-delimited
 * scanner shares, so each scanner keeps only its own state transitions.
 */
export class ThinkingBlock {
	#text = "";
	#open = false;

	/** Whether a block is started and not yet ended. */
	get open(): boolean {
		return this.#open;
	}

	/** Starts a block: resets the text and emits `thinkingStart`. */
	start(events: InbandScanEvent[]): void {
		this.#text = "";
		this.#open = true;
		events.push({ type: "thinkingStart" });
	}

	/** Appends `delta` (ignored when empty) and emits it as `thinkingDelta`. */
	append(delta: string, events: InbandScanEvent[]): void {
		if (delta.length === 0) return;
		this.#text += delta;
		events.push({ type: "thinkingDelta", delta });
	}

	/** Ends the block: emits `thinkingEnd` with the whole text and resets it. */
	end(events: InbandScanEvent[]): void {
		events.push({ type: "thinkingEnd", thinking: this.#text });
		this.#text = "";
		this.#open = false;
	}

	/**
	 * Streams `buffer` into the block up to the `close` tag, holding a trailing
	 * partial `close` unless `final`. Ends the block once `close` is found or on
	 * `final`; returns what is left of `buffer`.
	 */
	consumeUntil(buffer: string, close: string, final: boolean, events: InbandScanEvent[]): string {
		const at = buffer.indexOf(close);
		if (at === -1) {
			const keep = buffer.length - (final ? 0 : partialSuffixOverlap(buffer, close));
			this.append(buffer.slice(0, keep), events);
			if (final) this.end(events);
			return buffer.slice(keep);
		}
		this.append(buffer.slice(0, at), events);
		this.end(events);
		return buffer.slice(at + close.length);
	}
}

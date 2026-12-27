/**
 * Pacing of a running card's updates.
 *
 * An update can redact, lay out and publish everything the card holds, so its
 * cost grows with the run. Whoever sends them waits in proportion to what the
 * last one took, which leaves the event loop to input and rendering.
 */

/** Idle time after a live update per unit of the time it took: keeps a growing card near a 10% duty cycle. */
export const LIVE_IDLE_RATIO = 9;
/** Longest wait between two live updates that have something new to show. */
export const LIVE_MAX_MS = 1_000;

/**
 * Merges bursts of update requests: the first goes out at once, those made
 * during the wait after it become one when the wait ends.
 */
export class LiveFrames {
	readonly #emit: () => void;
	readonly #minMs: number;
	#timer: NodeJS.Timeout | undefined;
	#nextAt = 0;
	#stopped = false;

	/** `emit` sends the card as it is when called, at least `minMs` apart. */
	constructor(emit: () => void, minMs: number) {
		this.#emit = emit;
		this.#minMs = minMs;
	}

	/** The card changed: send it now, or with the update already due. */
	request(): void {
		if (this.#stopped || this.#timer) return;
		const wait = this.#nextAt - performance.now();
		if (wait <= 0) {
			this.#send();
			return;
		}
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#send();
		}, wait);
	}

	/** The run ended and its result shows the rest: drop the update still due and ignore later requests. */
	stop(): void {
		this.#stopped = true;
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	#send(): void {
		const started = performance.now();
		this.#emit();
		const now = performance.now();
		this.#nextAt = now + Math.min(LIVE_MAX_MS, Math.max(this.#minMs, (now - started) * LIVE_IDLE_RATIO));
	}
}

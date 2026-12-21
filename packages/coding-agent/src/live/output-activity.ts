/** RMS above which a native output-level window counts as assistant speech. */
export const OUTPUT_ACTIVE_LEVEL = 0.015;

/** Quiet time after the last loud window before assistant speech counts as over. */
export const OUTPUT_RELEASE_MS = 400;

/**
 * Debounced assistant-speech detector over native output-level windows (~50 ms each).
 *
 * Rises on the first loud window and falls only after {@link OUTPUT_RELEASE_MS} without
 * another, so pauses between words do not flip the live phase between `speaking` and
 * `listening`. Used by `LiveSessionController`, which re-derives its phase on `onRelease`.
 */
export class OutputActivity {
	readonly #onRelease: () => void;
	#releaseTimer: NodeJS.Timeout | undefined;

	constructor(onRelease: () => void) {
		this.#onRelease = onRelease;
	}

	/** Whether the assistant is speaking, including the release hold. */
	get active(): boolean {
		return this.#releaseTimer !== undefined;
	}

	/** Records one output-level window; loud windows restart the release hold. */
	observe(level: number): void {
		if (level <= OUTPUT_ACTIVE_LEVEL) return;
		clearTimeout(this.#releaseTimer);
		this.#releaseTimer = setTimeout(() => {
			this.#releaseTimer = undefined;
			this.#onRelease();
		}, OUTPUT_RELEASE_MS);
	}

	/** Cancels a pending release without notifying. */
	dispose(): void {
		clearTimeout(this.#releaseTimer);
		this.#releaseTimer = undefined;
	}
}

/** Quiet time after the assistant's turn ends before it counts as done speaking (transcript signal). */
export const ASSISTANT_TURN_TAIL_MS = 400;

/** Without a new assistant transcript fragment or turn end for this long, the assistant counts as done. */
export const ASSISTANT_TURN_STALE_MS = 5_000;

/**
 * Assistant-speech signal from transcript events, for calls whose audio the controller cannot see
 * (a caller-owned peer carries no output levels). It marks the assistant busy on each transcript
 * fragment and idle after its turn ends or goes stale. Only the context hold reads it; it never
 * drives the live phase, because those calls report no `speaking` phase.
 */
export class AssistantTurnActivity {
	readonly #onRelease: () => void;
	#timer: NodeJS.Timeout | undefined;

	constructor(onRelease: () => void) {
		this.#onRelease = onRelease;
	}

	get active(): boolean {
		return this.#timer !== undefined;
	}

	/** A new assistant transcript fragment arrived. */
	speaking(): void {
		this.#arm(ASSISTANT_TURN_STALE_MS);
	}

	/** The assistant's turn ended or was interrupted. */
	turnEnded(): void {
		if (this.active) this.#arm(ASSISTANT_TURN_TAIL_MS);
	}

	dispose(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	#arm(ms: number): void {
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#onRelease();
		}, ms);
	}
}

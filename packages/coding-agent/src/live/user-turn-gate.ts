/** After the user's turn ends, held context waits this long in case the user goes on speaking. */
export const USER_TURN_HOLD_MS = 700;

/** Without new user words for this long, the user's turn counts as over even without `turn.done`. */
export const USER_TURN_STALE_MS = 3_000;

/** Held context is released this long after the first held item at the latest, even mid-turn. */
export const USER_TURN_MAX_HOLD_MS = 15_000;

/**
 * Holds context for the realtime voice while the user is speaking.
 *
 * Delegation results and progress pushed into a live session mid-utterance make the voice answer
 * them instead of what the user is saying. The gate opens on the user's partial transcript and
 * closes {@link USER_TURN_HOLD_MS} after the user's `turn.done`, or {@link USER_TURN_STALE_MS}
 * after the last partial when no `turn.done` follows. Items submitted while it is open are
 * released in order when it closes, and no later than {@link USER_TURN_MAX_HOLD_MS} after the
 * first of them, so background noise or a missing `turn.done` cannot starve the voice.
 */
export class UserTurnGate<T> {
	readonly #release: (item: T) => void;
	#held: T[] = [];
	#turnTimer: NodeJS.Timeout | undefined;
	#maxTimer: NodeJS.Timeout | undefined;

	constructor(release: (item: T) => void) {
		this.#release = release;
	}

	/** Whether the user's turn is open or in its hold after `turn.done`. */
	get open(): boolean {
		return this.#turnTimer !== undefined;
	}

	/** The user said something new (a partial transcript). */
	speaking(): void {
		this.#arm(USER_TURN_STALE_MS);
	}

	/** The user's turn ended (`turn.done` for the user). */
	turnDone(): void {
		this.#arm(USER_TURN_HOLD_MS);
	}

	/** Releases `item` at once while the user is quiet, otherwise holds it until the turn is over. */
	submit(item: T): void {
		if (!this.open) {
			this.#release(item);
			return;
		}
		this.#held.push(item);
		this.#maxTimer ??= setTimeout(() => this.#flush(), USER_TURN_MAX_HOLD_MS);
	}

	/** Drops held items and timers; nothing is released afterwards. */
	dispose(): void {
		clearTimeout(this.#turnTimer);
		clearTimeout(this.#maxTimer);
		this.#turnTimer = undefined;
		this.#maxTimer = undefined;
		this.#held = [];
	}

	#arm(ms: number): void {
		clearTimeout(this.#turnTimer);
		this.#turnTimer = setTimeout(() => {
			this.#turnTimer = undefined;
			this.#flush();
		}, ms);
	}

	#flush(): void {
		clearTimeout(this.#maxTimer);
		this.#maxTimer = undefined;
		const held = this.#held;
		this.#held = [];
		for (const item of held) this.#release(item);
	}
}

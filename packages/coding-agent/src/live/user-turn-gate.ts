/** After the user's turn ends, held context waits this long in case the user goes on speaking. */
export const USER_TURN_HOLD_MS = 700;

/** Without new user words for this long, the user's turn counts as over even without `turn.done`. */
export const USER_TURN_STALE_MS = 3_000;

/** Held context is released this long after the first held item at the latest, even mid-turn. */
export const USER_TURN_MAX_HOLD_MS = 15_000;

/** An item the gate holds, and whether it also waits for the voice to fall quiet. */
export interface Held<T> {
	readonly item: T;
	readonly waitForQuiet: boolean;
}

/**
 * Holds context for the realtime voice while the user is speaking.
 *
 * Delegation results, progress and updates pushed into a live session mid-utterance make the voice
 * answer them instead of what the user is saying. The gate opens on the user's partial transcript
 * and closes {@link USER_TURN_HOLD_MS} after the user's `turn.done`, or {@link USER_TURN_STALE_MS}
 * after the last partial when no `turn.done` follows. Items submitted while it is open are released
 * in order when it closes, and no later than {@link USER_TURN_MAX_HOLD_MS} after the first of them,
 * so background noise or a missing `turn.done` cannot starve the voice.
 *
 * An item submitted with `waitForQuiet` also waits until `busy()` (the voice speaking) is false;
 * the owner calls {@link recheck} when that changes. Order is always arrival order: nothing
 * overtakes a held item, so a quiet-waiting item blocks the ones behind it until the cap.
 */
export class UserTurnGate<T> {
	readonly #release: (item: T) => void;
	readonly #busy: (() => boolean) | undefined;
	#held: Held<T>[] = [];
	#turnTimer: NodeJS.Timeout | undefined;
	#maxTimer: NodeJS.Timeout | undefined;

	constructor(release: (item: T) => void, busy?: () => boolean) {
		this.#release = release;
		this.#busy = busy;
	}

	/** Whether the user's turn is open or in its hold after `turn.done`. */
	get open(): boolean {
		return this.#turnTimer !== undefined;
	}

	/** Whether items wait for release. */
	get holding(): boolean {
		return this.#held.length > 0;
	}

	/** Releases every held item now, in order, whatever still holds it back. */
	flush(): void {
		this.#releaseWhile(() => true);
	}

	/** The user said something new (a partial transcript). */
	speaking(): void {
		this.#arm(USER_TURN_STALE_MS);
	}

	/** The user's turn ended (`turn.done` for the user). */
	turnDone(): void {
		this.#arm(USER_TURN_HOLD_MS);
	}

	/** Releases `item` at once while nothing holds it back, otherwise holds it, in order, until it may go. */
	submit(item: T, options: { waitForQuiet?: boolean } = {}): void {
		const waitForQuiet = options.waitForQuiet === true;
		if (this.#held.length === 0 && !this.open && !(waitForQuiet && this.#busy?.())) {
			this.#release(item);
			return;
		}
		this.#held.push({ item, waitForQuiet });
		this.#maxTimer ??= setTimeout(() => this.flush(), USER_TURN_MAX_HOLD_MS);
	}

	/** Releases held items that were waiting for the voice to fall quiet; call when its speech state changes. */
	recheck(): void {
		if (!this.open) this.#releaseReady();
	}

	/** Replaces each held item in place (keeping its position) or, when `map` returns undefined, drops it. */
	rewrite(map: (held: Held<T>) => Held<T> | undefined): void {
		const next: Held<T>[] = [];
		for (const held of this.#held) {
			const mapped = map(held);
			if (mapped) next.push(mapped);
		}
		this.#held = next;
		if (next.length === 0) {
			clearTimeout(this.#maxTimer);
			this.#maxTimer = undefined;
		}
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
			this.#releaseReady();
		}, ms);
	}

	/** Releases held items from the front, stopping at one still waiting for the voice to fall quiet. */
	#releaseReady(): void {
		this.#releaseWhile(head => !(head.waitForQuiet && this.#busy?.()));
	}

	#releaseWhile(canRelease: (head: Held<T>) => boolean): void {
		while (this.#held.length > 0) {
			const head = this.#held[0]!;
			if (!canRelease(head)) break;
			this.#held.shift();
			this.#release(head.item);
		}
		if (this.#held.length === 0) {
			clearTimeout(this.#maxTimer);
			this.#maxTimer = undefined;
		}
	}
}

/** How long omp worked in a session, over all its runs; without the waits for the user's answers. */
export interface ActiveTime {
	/** Milliseconds of the stretches that ended. */
	readonly ms: number;
	/** Epoch ms the open stretch began; absent while omp is idle or waits for the user. */
	readonly since?: number;
	/** Set when the session holds replies whose time was never saved: the real total is longer. */
	readonly partial?: true;
}

/** Milliseconds of `time` at epoch ms `now`, the open stretch included. */
export function activeMsAt(time: ActiveTime, now: number): number {
	return time.ms + (time.since === undefined ? 0 : Math.max(0, now - time.since));
}

/** A wall clock this far off the measured time was set; less is rounding. */
const CLOCK_STEP_MS = 1_000;

/** Adds up a session's active time. Measured on the monotonic clock, so setting the system time never changes it. */
export class ActiveTimeClock {
	#endedMs = 0;
	/** Monotonic start of the open stretch. */
	#startedAt: number | undefined;
	/** The same start on the wall clock, for readers on other threads and machines. */
	#since = 0;

	/** Whole milliseconds up to now. */
	get ms(): number {
		return Math.floor(this.#endedMs + this.#openMs());
	}

	get running(): boolean {
		return this.#startedAt !== undefined;
	}

	/** Start or stop counting; repeating the current state changes nothing. */
	setRunning(running: boolean): void {
		if (running === this.running) return;
		if (running) {
			this.#open();
		} else {
			this.#endedMs += this.#openMs();
			this.#startedAt = undefined;
		}
	}

	/** Go on from `ms`, another session's total; an open stretch starts over. */
	restart(ms: number): void {
		this.#endedMs = ms;
		if (this.#startedAt !== undefined) this.#open();
	}

	read(): { ms: number; since?: number } {
		const ms = Math.floor(this.#endedMs);
		if (this.#startedAt === undefined) return { ms };
		const since = Math.round(Date.now() - this.#openMs());
		// Kept while it holds, so an unchanged clock reads the same and is not published again.
		if (Math.abs(since - this.#since) > CLOCK_STEP_MS) this.#since = since;
		return { ms, since: this.#since };
	}

	#open(): void {
		this.#startedAt = performance.now();
		this.#since = Date.now();
	}

	#openMs(): number {
		return this.#startedAt === undefined ? 0 : performance.now() - this.#startedAt;
	}
}

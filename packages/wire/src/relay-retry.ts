const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/**
 * A relay client's pending reconnect: exponential backoff from 1s, jittered ±25% without exceeding the cap (30s by default);
 * shared so the host relay client and the web guest socket reconnect on the same schedule.
 */
export class RelayRetry {
	#timer: Timer | undefined;

	/** Whether a retry is scheduled and has not fired yet. */
	get pending(): boolean {
		return this.#timer !== undefined;
	}

	/** Runs `retry` after the backoff for zero-based `attempt`, capped at `maxMs`. */
	schedule(attempt: number, retry: () => void, maxMs = RETRY_MAX_MS): void {
		const base = Math.min(RETRY_BASE_MS * 2 ** attempt, maxMs);
		const delay = Math.min(base * (0.75 + Math.random() * 0.5), maxMs);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			retry();
		}, delay);
	}

	/** Cancels the pending retry, if any. */
	clear(): void {
		if (this.#timer !== undefined) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}
}

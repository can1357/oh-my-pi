/** Minimum spacing between `live_levels` and `dictation_levels` frames. */
export const RPC_LEVELS_INTERVAL_MS = 100;

/** Sends the latest queued level at most once per interval; intermediate values are dropped. `undefined` marks "nothing queued". */
export class RpcLevelsThrottle<T extends number | object> {
	readonly #intervalMs: number;
	readonly #send: (value: T) => void;
	#pending: T | undefined;
	#timer: NodeJS.Timeout | undefined;
	#lastSentAt = Number.NEGATIVE_INFINITY;

	/**
	 * Creates a throttle that sends through `send`.
	 * @param intervalMs Minimum spacing between two sends.
	 * @param send Receives each value that goes out.
	 */
	constructor(intervalMs: number, send: (value: T) => void) {
		this.#intervalMs = intervalMs;
		this.#send = send;
	}

	/**
	 * Keeps `value` as the latest level and sends it now or when the interval allows.
	 * @param value The level to send.
	 */
	queue(value: T): void {
		this.#pending = value;
		if (this.#timer) {
			return;
		}
		// Send at once when the last send is older than the interval, otherwise wait for the rest of it.
		const wait = this.#lastSentAt + this.#intervalMs - Date.now();
		if (wait <= 0) {
			this.flush();
			return;
		}
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.flush();
		}, wait);
	}

	/** Sends the queued level now, if there is one. */
	flush(): void {
		this.#clearTimer();
		const value = this.#pending;
		if (value === undefined) {
			return;
		}
		this.#pending = undefined;
		this.#lastSentAt = Date.now();
		this.#send(value);
	}

	/** Drops the queued level without sending it. */
	cancel(): void {
		this.#clearTimer();
		this.#pending = undefined;
	}

	/** Stops the pending send timer. */
	#clearTimer(): void {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}
}

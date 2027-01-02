/**
 * The idle countdown of an ask dialog (the HTML form, the swipe deck): any key or pointer action restarts it,
 * and when it runs out the dialog sends what it holds.
 */
import { effect, signal, untrack } from "@oh-my-pi/pi-tui";

/** A running {@link idleCountdown}. */
export interface IdleCountdown {
	/** Milliseconds left (reactive, read against `now`); undefined without a timeout and once it ran out. */
	remaining(): number | undefined;
	/** Current idle deadline, in milliseconds on the same clock as `now`. */
	deadline(): number | undefined;
	/** Start the full `timeout` over: the user is still there. */
	restart(): void;
}

/**
 * Count `timeout` ms down on the clock `now`; `expire` runs once when it reaches zero. Without a timeout it
 * never runs out. Call inside a reactive owner: the expiry watch lives as long as it.
 */
export function idleCountdown(timeout: number | undefined, now: () => number, expire: () => void): IdleCountdown {
	const deadline = signal(timeout === undefined ? undefined : untrack(now) + timeout);
	const expired = signal(false);
	const remaining = (): number | undefined => {
		const end = deadline();
		return end === undefined || expired() ? undefined : Math.max(0, end - now());
	};
	effect(() => {
		const left = remaining();
		if (left !== undefined && left <= 0)
			untrack(() => {
				expired.set(true);
				expire();
			});
	});
	return {
		remaining,
		deadline: () => deadline.peek(),
		restart: () => {
			if (timeout !== undefined && !untrack(expired)) deadline.set(untrack(now) + timeout);
		},
	};
}

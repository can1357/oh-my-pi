import { withTimeout } from "@oh-my-pi/pi-utils";

/** Deadline of a best-effort cleanup (cancel, delete) that runs after its operation has already ended. */
export const CLEANUP_TIMEOUT_MS = 5_000;

/**
 * Run best-effort cleanup under its own deadline. `task` gets a signal that aborts at the deadline, and the returned
 * promise settles by then even when `task` ignores it, so a stalled endpoint never holds the caller. Failures are
 * dropped: cleanup never decides the outcome of the operation it cleans up after.
 */
export async function boundedCleanup(
	task: (signal: AbortSignal) => Promise<unknown>,
	timeoutMs: number = CLEANUP_TIMEOUT_MS,
): Promise<void> {
	const signal = AbortSignal.timeout(timeoutMs);
	await withTimeout(
		Promise.resolve().then(() => task(signal)),
		timeoutMs,
		"best-effort cleanup timed out",
	).catch(() => undefined);
}

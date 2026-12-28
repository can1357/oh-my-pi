import { scheduler } from "node:timers/promises";
import type { Api, Model, ProviderRetry, StreamOptions } from "../types";

/** Longest failure text a {@link ProviderRetry} keeps. */
const MAX_RETRY_REASON_CHARS = 200;

/** Injected retry sleep: `StreamOptions.providerRetryWait` / `UsageFetchContext.retryWait`. */
export type RetryWaitHook = (delayMs: number, signal?: AbortSignal) => Promise<void>;

/**
 * Report a provider-internal retry to `options.onProviderRetry`, stamped with the
 * current time. Call it as the wait before the next attempt begins. The reason
 * keeps its first line, capped at 200 characters; observer failures are ignored.
 */
export function notifyProviderRetry(
	options: Pick<StreamOptions, "onProviderRetry"> | undefined,
	model: Model<Api>,
	retry: Omit<ProviderRetry, "at">,
): void {
	const observer = options?.onProviderRetry;
	if (!observer) return;
	const line = retry.reason?.split("\n", 1)[0]?.trim();
	const reason = line ? line.slice(0, MAX_RETRY_REASON_CHARS) : undefined;
	try {
		observer({ ...retry, reason, at: Date.now() }, model);
	} catch {
		// Diagnostic only: a failing observer must not change the request.
	}
}

/**
 * Waits `delayMs` between retry attempts. Honors the caller's retry-wait hook
 * when one is set (tests and custom transports inject it to avoid real sleeps)
 * and otherwise sleeps on `signal`, so an abort rejects instead of the retry
 * proceeding.
 */
export async function waitForRetry(
	retryWait: RetryWaitHook | undefined,
	delayMs: number,
	signal?: AbortSignal,
): Promise<void> {
	if (retryWait) await retryWait(delayMs, signal);
	else await scheduler.wait(delayMs, { signal });
}

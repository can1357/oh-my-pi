/**
 * Detection for proxy concurrency-admission 429 markers.
 *
 * LiteLLM (and compatible proxies) shed over-concurrency requests before the
 * upstream call with HTTP 429 marked `rate_limit_type: max_parallel_requests`
 * (response header and/or structured body field), sometimes only as the prose
 * `Limit type: max_parallel_requests` inside `error.message`. The marker names
 * a transient gauge, not a rate/quota window: the slot frees as soon as an
 * in-flight request finishes, even when the gateway reports its limiter window
 * as `Retry-After`/`Reset_at`.
 *
 * This module only recognizes the marker. Retry policy lives in
 * `error/rate-limit.ts`; only this marker shortens a 429 retry hint.
 */
export const CONCURRENCY_ADMISSION_LIMITER = "max_parallel_requests";

const CONCURRENCY_ADMISSION_NOTICE = `(rate_limit_type: ${CONCURRENCY_ADMISSION_LIMITER} — concurrency admission limit reached; retry after active requests settle)`;

const CONCURRENCY_ADMISSION_TEXT_PATTERN = new RegExp(
	`(?:"rate_limit_type"|\\brate_limit_type\\b|\\blimit\\s+type)\\s*[:=]\\s*["']?${CONCURRENCY_ADMISSION_LIMITER}\\b`,
	"i",
);

/** True when a header value names the concurrency-admission limiter. */
export function isConcurrencyAdmissionHeaderValue(value: string | null | undefined): boolean {
	return value?.trim().toLowerCase() === CONCURRENCY_ADMISSION_LIMITER;
}

/**
 * True when `text` carries the marker in any observed form: JSON field
 * `"rate_limit_type": "max_parallel_requests"`, prose `Limit type:
 * max_parallel_requests`, or the notice appended by
 * {@link formatConcurrencyAdmissionNotice}. Anchored to that key/value shape so
 * a config error like `max_parallel_requests must be an integer` is not
 * mistaken for a transient admission rejection.
 */
export function isConcurrencyAdmissionText(text: string | undefined): boolean {
	return (
		text !== undefined &&
		text.includes(CONCURRENCY_ADMISSION_LIMITER) &&
		CONCURRENCY_ADMISSION_TEXT_PATTERN.test(text)
	);
}

/**
 * Stable suffix appended to the error message for a concurrency-admission
 * rejection. Headers do not survive into persisted turns, so the marker and
 * its wait semantics travel in the message for text-only classifiers.
 *
 * Avoid the phrase "in-flight requests": `isBillingCapUsageLimit` treats that
 * wording as OpenRouter's credit-reservation exception, which would hide an
 * explicit billing/zero-allowance verdict when this notice is appended.
 */
export function formatConcurrencyAdmissionNotice(): string {
	return CONCURRENCY_ADMISSION_NOTICE;
}

/**
 * Remove every exact occurrence of the appended admission notice, so body
 * classifiers see the proxy's own wording without the notice's marker text.
 */
export function stripConcurrencyAdmissionNotice(text: string): string {
	return text.replaceAll(CONCURRENCY_ADMISSION_NOTICE, "");
}

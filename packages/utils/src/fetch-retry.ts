import { scheduler } from "node:timers/promises";

// Google's structured metadata uses Go duration strings, including abbreviated durations like `30m`.
const GOOGLE_RPC_RESET_DELAY_PATTERN =
	/"quotaResetDelay"\s*:\s*"((?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)(ms|s))?)"/i;
// "reset after 1h2m3s" / "10m15s" / "39s" / "Resets in 71h48m47s" / "835ms"
const QUOTA_RESET_PATTERN = /(?:reset after|resets?\s+in)\s*(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)(ms|s)\b/i;
// "Please retry in 250ms" / "Please retry in 12s"
const PLEASE_RETRY_PATTERN = /Please retry in ([0-9.]+)(ms|s)/i;
// JSON field: "retryDelay": "34.074824224s"
const RETRY_DELAY_FIELD_PATTERN = /"retryDelay":\s*"([0-9.]+)(ms|s)"/i;
// "try again in 250ms" / "try again in 12s" / "try again in 12sec" /
// "try again in 5 min" / "try again in ~158 min." / "try again in 2h" /
// "try again in 90 minutes" / "try again in 1 hour"
const TRY_AGAIN_PATTERN = /try again in\s+~?\s*([0-9.]+)\s*(ms|sec|s|minutes?|mins?|m|hours?|hrs?|h)\b/i;
// "Your limit will reset in 13 minutes" / "reset in 13 minutes" / "will reset in 2h"
// OpenCode Go quota errors use "Resets in …" with day units and compound
// remainders ("Resets in 3 days", "Resets in 2hr 15min", "Resets in 45min").
const WILL_RESET_IN_PATTERN =
	/(?:will\s+)?resets?\s+in\s+~?\s*([0-9.]+)\s*(ms|sec|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i;
// Compound hours-and-minutes remainder: OpenCode Go "Resets in 2hr 15min",
// Devin "Your limit will reset in 9 hours 45 minutes" / "1 hour 1 minute"; likewise any
// two or more units: OpenAI and Groq "try again in 6m50.832s", Gemini "Please retry in
// 1h28m19s", OpenCode Go "resets in 9d 7h".
const COMPOUND_WAIT_PATTERN =
	/(?:(resets?)|try again|please retry)\s+in\s+~?\s*(?=[\d.]+\s*[a-z]+[,\s]*\d)(?:(\d+(?:\.\d+)?)\s*(?:days?|d)[,\s]*)?(?:(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)[,\s]*)?(?:(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|m)[,\s]*)?(?:(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s))?(?![a-z])/gi;
// "Your limit will reset at 2026-09-01 09:44:51" / "reset at 2026-09-01T09:44:51Z" / "rests until 2026-11-25T14:30:00Z"
const WILL_RESET_AT_PATTERN =
	/\b(?:(?:will\s+)?reset at|rests until)\s+([0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)/i;
// Both grammars carry a timezone-naive wall clock. The default reading is UTC;
// a provider-specific offset (Z.AI/Zhipu Beijing time) is applied only through
// `RetryHintOptions.naiveResetTimezoneOffset`, never inferred from the language.
const CN_RESET_AT_PATTERN = /将在\s*([0-9]{4}-[0-9]{2}-[0-9]{2}\s+[0-9]{2}:[0-9]{2}:[0-9]{2})\s*重置/;
const RESET_AT_PATTERNS: readonly RegExp[] = [WILL_RESET_AT_PATTERN, CN_RESET_AT_PATTERN];
// "retry-after-ms=98497000" / "retry-after-ms: 7200000" / "retry-after-ms = 7200000"
const RETRY_AFTER_MS_BODY_PATTERN = /\bretry-after-ms\s*[:=]\s*([0-9]+)\b/i;
// "retry-after: <value>", "retry-after=<value>", or JSON `"retry-after": "<value>"`
const RETRY_AFTER_BODY_LABEL_PATTERN = /\bretry-after['"]?[ \t]*[:=][ \t]*['"]?/gi;
// Value patterns below are sticky: they match at `lastIndex`, right after a label, without slicing the body.
// RFC 9110 §5.6.7 HTTP-date formats: IMF-fixdate, obsolete RFC 850, and asctime (zoneless, always GMT).
const HTTP_DATE_PATTERN =
	/(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),[ \t]+\d{1,2}[ \t]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[ \t]+\d{4}[ \t]+\d{2}:\d{2}:\d{2}[ \t]+(?:GMT|UTC|[+-]\d{4})\b|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),[ \t]+\d{1,2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2,4}[ \t]+\d{2}:\d{2}:\d{2}[ \t]+(?:GMT|UTC)\b/iy;
const ASCTIME_DATE_PATTERN =
	/(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[ \t]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[ \t]+\d{1,2}[ \t]+\d{2}:\d{2}:\d{2}[ \t]+\d{4}\b/iy;
// ISO-8601 timestamp (date-only, or date + time with `T`/space and optional offset).
const ISO_RETRY_DATE_PATTERN =
	/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?(?=$|[\s,;"')\]}]|\.(?:\s|$))/iy;
// Plain delay-seconds value (integer or decimal, optionally negative for elapsed clamping).
const RETRY_AFTER_SECONDS_PATTERN = /-?(?:\d+(?:\.\d+)?|\.\d+)(?=$|[\s,;"')\]}]|\.(?:\s|$))/y;

/** `pattern` (sticky) matched at `at` in `text`. */
function stickyMatch(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
	pattern.lastIndex = at;
	return pattern.exec(text);
}

// A timezone-naive `reset at` stamp (no `Z`/offset) is the provider's
// wall clock in an unknown zone: it cannot be converted to a delay without
// guessing the zone, so it resolves only as a fallback when the body
// carries no unambiguous relative signal.

// A conflict probe needs no new signal: when a naive `reset at` wall stamp
// disagrees with the merged relative wait, the merged wait (which already
// ignores the naive stamp) sleeps first, and the retry after it is the
// probe — success proves skew, a fresh 429 re-anchors with live timing.

/** Provider-specific interpretation for timezone-naive retry timestamps. */
export interface RetryHintOptions {
	/** UTC offset appended to an absolute reset stamp that omits its timezone. */
	naiveResetTimezoneOffset?: string;
}

/**
 * Server-suggested retry delay extraction. Merges the patterns historically used
 *
 * Header sources (checked in order):
 *  - `retry-after-ms` (milliseconds)
 *  - `Retry-After` (numeric seconds, or HTTP date)
 *  - `x-ratelimit-reset-ms` (delta ms, or Unix epoch ms/s for large values)
 *  - `x-ratelimit-reset` (Unix epoch seconds)
 *  - `x-ratelimit-reset-after` (seconds)
 *
 * Body patterns:
 *  - `Your quota will reset after 18h31m10s` / `10m15s` / `39s` / `Resets in 71h48m47s`
 *  - `Please retry in 250ms` / `Please retry in 12s`
 *  - `"retryDelay": "34.074824224s"` / `"quotaResetDelay": "17h48m25.5s"` (JSON error detail fields)
 *  - `try again in 250ms` / `try again in 12s` / `try again in 5 min` / `try again in ~158 min` / `try again in 6m50.832s`
 *  - `retry-after-ms=98497000` / `retry-after-ms: 7200000` / `retry-after-ms = 7200000`
 *  - `Your limit will reset at 2026-09-01 09:44:51` / `rests until 2026-11-25T14:30:00Z` / `将在 2026-09-01 09:44:51 重置`
 *    (a provider offset makes a naive wall clock authoritative; otherwise it
 *    resolves only when no relative signal is present)
 *
 * Returns `undefined` if no signal is found, or `0` when the provider
 * explicitly asks for an immediate retry (`retry-after…=0`, or an absolute
 * reset timestamp that has already elapsed).
 */
export function extractRetryHint(
	source: Response | Headers | null | undefined,
	body?: string,
	options?: RetryHintOptions,
): number | undefined {
	const headers = source instanceof Headers ? source : (source?.headers ?? undefined);
	if (headers) {
		const retryAfterMs = headers.get("retry-after-ms");
		if (retryAfterMs) {
			const ms = Number(retryAfterMs);
			if (Number.isFinite(ms) && ms >= 0) return ms;
		}
		const retryAfter = headers.get("retry-after");
		if (retryAfter) {
			const seconds = Number(retryAfter);
			if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
			const parsedDate = parseHttpDateMs(retryAfter);
			if (!Number.isNaN(parsedDate)) return Math.max(0, parsedDate - Date.now());
		}
		const rateLimitResetMs = headers.get("x-ratelimit-reset-ms");
		if (rateLimitResetMs) {
			const value = Number(rateLimitResetMs);
			if (Number.isFinite(value) && value > 0) {
				// > 1e12 → epoch ms; > 1e9 → epoch s; otherwise a delta in ms.
				const targetMs = value > 1e12 ? value : value > 1e9 ? value * 1000 : undefined;
				if (targetMs === undefined) return value;
				const delta = targetMs - Date.now();
				if (delta > 0) return delta;
			}
		}
		const rateLimitReset = headers.get("x-ratelimit-reset");
		if (rateLimitReset) {
			const resetSeconds = Number.parseInt(rateLimitReset, 10);
			if (!Number.isNaN(resetSeconds)) {
				const delta = resetSeconds * 1000 - Date.now();
				if (delta > 0) return delta;
			}
		}
		const rateLimitResetAfter = headers.get("x-ratelimit-reset-after");
		if (rateLimitResetAfter) {
			const seconds = Number(rateLimitResetAfter);
			if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
		}
	}

	if (!body) return undefined;

	// A body can carry several timing signals at once: the account-reset
	// window plus header timing folded into the message text (already the
	// max across response headers — see getRetryAfterMsFromHeaders in
	// pi-ai). Honor the longest: retrying before either window clears
	// re-hits a still-blocked credential and burns the retry budget.
	let longestMs: number | undefined;
	// A parsed-but-non-positive signal is a provider "retry now": an explicit
	// `retry-after…=0` or an absolute reset that already elapsed. It must
	// survive as 0 rather than collapse into "no hint found" — consumers
	// substitute a heuristic wait (30-minute quota guess, default backoff)
	// when the parse returns undefined, which would sleep a session the
	// provider told to retry immediately.
	let retryNow = false;

	// Timezone-naive `reset at` stamps (no `Z`/offset) are the provider's
	// wall clock in an unknown zone — converting them to a delay requires
	// guessing the zone. They resolve AFTER every unambiguous signal below,
	// and only as a fallback when none was found.
	let longestNaiveMs: number | undefined;
	const considerNaive = (ms: number | undefined): void => {
		if (ms !== undefined && ms > 0 && (longestNaiveMs === undefined || ms > longestNaiveMs)) longestNaiveMs = ms;
	};
	const consider = (ms: number | undefined): void => {
		if (ms !== undefined && ms > 0 && (longestMs === undefined || ms > longestMs)) longestMs = ms;
	};
	const considerClamped = (ms: number | undefined): void => {
		if (ms === undefined) return;
		if (ms > 0) consider(ms);
		else retryNow = true;
	};

	// Prefer structured quota timing to a display-oriented reset message.
	// Independent RetryInfo, timestamp, and header signals still participate.
	const quotaResetDelay = GOOGLE_RPC_RESET_DELAY_PATTERN.exec(body);
	const quotaResetDelayMs = quotaResetDelay?.[1]
		? Math.floor(
				Number(quotaResetDelay[2] ?? 0) * 3_600_000 +
					Number(quotaResetDelay[3] ?? 0) * 60_000 +
					Number(quotaResetDelay[4] ?? 0) * (quotaResetDelay[5]?.toLowerCase() === "ms" ? 1 : 1_000),
			)
		: undefined;
	const hasStructuredQuotaDelay = quotaResetDelayMs !== undefined && Number.isFinite(quotaResetDelayMs);
	if (hasStructuredQuotaDelay) considerClamped(quotaResetDelayMs);

	const quotaMatch = hasStructuredQuotaDelay ? null : QUOTA_RESET_PATTERN.exec(body);
	if (quotaMatch) {
		const hours = quotaMatch[1] ? Number.parseInt(quotaMatch[1], 10) : 0;
		const minutes = quotaMatch[2] ? Number.parseInt(quotaMatch[2], 10) : 0;
		const seconds = Number.parseFloat(quotaMatch[3]!);
		if (!Number.isNaN(seconds)) {
			const subMinuteMs = quotaMatch[4]!.toLowerCase() === "ms" ? seconds : seconds * 1000;
			const totalMs = (hours * 60 + minutes) * 60_000 + subMinuteMs;
			consider(totalMs > 0 ? totalMs : undefined);
		}
	}
	for (const pattern of RESET_AT_PATTERNS) {
		const match = pattern.exec(body);
		if (!match?.[1]) continue;
		// Offset-bearing stamps are unambiguous and compete by longest-wins.
		// A configured provider offset makes an otherwise naive wall clock
		// unambiguous too. Without one, preserve the relative-signal-first
		// fallback and interpret the wall clock as UTC only when it stands alone.
		const normalized = match[1].replace(" ", "T");
		const hasOffset = /(?:Z|[+-][0-9]{2}:?[0-9]{2})$/i.test(normalized);
		const configuredOffset = options?.naiveResetTimezoneOffset;
		const parsed = Date.parse(hasOffset ? normalized : `${normalized}${configuredOffset ?? "Z"}`);
		if (!Number.isNaN(parsed) && parsed > Date.now()) {
			if (hasOffset || configuredOffset !== undefined) consider(parsed - Date.now());
			else considerNaive(parsed - Date.now());
		}
	}
	// Compound remainder ("Resets in 2hr 15min", "try again in 6m50.832s"): the
	// single-unit patterns read at most the leading unit, so add up every part.
	// Only a reset yields to structured quota timing; retry advice still competes.
	for (const [, reset, days = 0, hours = 0, minutes = 0, seconds = 0] of body.matchAll(COMPOUND_WAIT_PATTERN)) {
		if (reset && hasStructuredQuotaDelay) continue;
		const totalMs = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60_000 + Number(seconds) * 1000;
		if (Number.isFinite(totalMs)) consider(totalMs);
	}
	const accountResetMatch = hasStructuredQuotaDelay ? null : WILL_RESET_IN_PATTERN.exec(body);
	if (accountResetMatch?.[1]) {
		const value = Number.parseFloat(accountResetMatch[1]);
		if (Number.isFinite(value) && value > 0) {
			const unitMs = unitToMs(accountResetMatch[2]!);
			if (unitMs !== undefined) consider(value * unitMs);
		}
	}

	const retryAfterMsMatch = RETRY_AFTER_MS_BODY_PATTERN.exec(body);
	if (retryAfterMsMatch?.[1]) {
		const ms = Number(retryAfterMsMatch[1]);
		if (Number.isFinite(ms)) considerClamped(ms);
	}

	for (const pattern of [PLEASE_RETRY_PATTERN, RETRY_DELAY_FIELD_PATTERN, TRY_AGAIN_PATTERN]) {
		const match = pattern.exec(body);
		if (match?.[1]) {
			const value = Number.parseFloat(match[1]);
			if (Number.isFinite(value) && value > 0) {
				const unitMs = unitToMs(match[2]!);
				if (unitMs !== undefined) consider(value * unitMs);
			}
		}
	}

	// Legacy text forms (also honored by older local parsers): a plain
	// `retry-after` delta in seconds or as an HTTP/ISO date, and
	// `x-ratelimit-reset[-ms]` counters. They compete in the same maximum —
	// a longer legacy hint must not lose to a shorter reset phrase. Their
	// non-positive readings (explicit zero, elapsed epoch/date) are the
	// clamped retry-now signals above.
	for (const match of body.matchAll(RETRY_AFTER_BODY_LABEL_PATTERN)) {
		const parsed = parseRetryAfterBodyValue(body, match.index + match[0].length, options);
		if (!parsed) continue;
		if (parsed.naive) considerNaive(parsed.delayMs);
		else considerClamped(parsed.delayMs);
	}

	const resetMsMatch = /x-ratelimit-reset-ms\s*[:=]\s*(\d+)/i.exec(body);
	if (resetMsMatch) {
		const resetMs = Number(resetMsMatch[1]);
		if (!Number.isNaN(resetMs)) {
			considerClamped(resetMs > 1_000_000_000_000 ? resetMs - Date.now() : resetMs);
		}
	}

	const resetMatch = /x-ratelimit-reset\s*[:=]\s*(\d+)/i.exec(body);
	if (resetMatch) {
		const resetSeconds = Number(resetMatch[1]);
		if (!Number.isNaN(resetSeconds)) {
			considerClamped(resetSeconds > 1_000_000_000 ? resetSeconds * 1000 - Date.now() : resetSeconds * 1000);
		}
	}
	// Elapsed naive stamps were ignored before this change and stay ignored:
	// only an explicit zero/expired relative signal is authoritative retry-now.
	return longestMs ?? longestNaiveMs ?? (retryNow ? 0 : undefined);
}

function parseHttpDateMs(value: string): number {
	const trimmed = value.trim();
	// RFC 9110 §5.6.7: obsolete asctime dates omit the zone and always mean GMT.
	const asctime = stickyMatch(ASCTIME_DATE_PATTERN, trimmed, 0);
	return asctime?.[0].length === trimmed.length ? Date.parse(`${trimmed} GMT`) : Date.parse(trimmed);
}

/** The `retry-after` value starting at `at` in `body`, as a delay; `naive` for a zoneless ISO stamp. */
function parseRetryAfterBodyValue(
	body: string,
	at: number,
	options?: RetryHintOptions,
): { delayMs: number; naive: boolean } | undefined {
	let dateMs: number;
	let naive = false;
	const httpDate = stickyMatch(HTTP_DATE_PATTERN, body, at);
	const asctime = httpDate ? null : stickyMatch(ASCTIME_DATE_PATTERN, body, at);
	const iso = httpDate || asctime ? null : stickyMatch(ISO_RETRY_DATE_PATTERN, body, at);
	if (httpDate) {
		dateMs = Date.parse(httpDate[0]);
	} else if (asctime) {
		dateMs = Date.parse(`${asctime[0]} GMT`);
	} else if (iso) {
		const normalized = iso[0].replace(" ", "T");
		const zoneless = normalized.includes("T") && iso[1] === undefined;
		const configuredOffset = options?.naiveResetTimezoneOffset;
		naive = zoneless && configuredOffset === undefined;
		dateMs = Date.parse(zoneless ? `${normalized}${configuredOffset ?? "Z"}` : normalized);
	} else {
		const seconds = Number(stickyMatch(RETRY_AFTER_SECONDS_PATTERN, body, at)?.[0] ?? Number.NaN);
		return Number.isFinite(seconds) ? { delayMs: seconds * 1000, naive: false } : undefined;
	}
	return Number.isNaN(dateMs) ? undefined : { delayMs: dateMs - Date.now(), naive };
}

function unitToMs(unit: string): number | undefined {
	switch (unit.toLowerCase()) {
		case "ms":
			return 1;
		case "s":
		case "sec":
			return 1000;
		case "m":
		case "min":
		case "mins":
		case "minute":
		case "minutes":
			return 60_000;
		case "h":
		case "hr":
		case "hrs":
		case "hour":
		case "hours":
			return 60 * 60_000;
		case "d":
		case "day":
		case "days":
			return 24 * 60 * 60_000;
		default:
			return undefined;
	}
}

/** One retry `fetchWithRetry` is about to wait for, reported to {@link FetchWithRetryOptions.onRetry}. */
export interface FetchRetry {
	/** 1-based number of the attempt that failed. */
	attempt: number;
	/** Total attempt budget (initial + retries). */
	maxAttempts: number;
	/** HTTP status of the retried response; absent for network errors. */
	status?: number;
	/** Network error message, or the response's `statusText` when non-empty. */
	reason?: string;
	/** Backoff before the next attempt. */
	delayMs: number;
}

export interface FetchWithRetryOptions extends RequestInit {
	/** Total fetch attempts (initial + retries). Default `5`. */
	maxAttempts?: number;
	/**
	 * Per-delay cap. Server-provided `Retry-After` hints exceeding this return
	 * the current response immediately — caller deals with the `!response.ok`.
	 * Default `60_000`.
	 */
	maxDelayMs?: number;
	/**
	 * Fallback delay schedule when no server hint is present. Number, array
	 * (indexed by attempt, clamped to last), or function. Default exponential
	 * `500ms * 2 ** attempt` capped at `maxDelayMs`.
	 */
	defaultDelayMs?: number | readonly number[] | ((attempt: number) => number);
	/**
	 * Optional per-attempt overlay merged into the base `RequestInit` each try.
	 * Headers from the overlay shallow-merge over the base. Useful for auth
	 * token refresh or user-agent rotation.
	 */
	prepareInit?: (attempt: number) => RequestInit | Promise<RequestInit>;
	/**
	 * Optional `fetch` implementation override. Defaults to `globalThis.fetch`.
	 * Useful for routing requests through a proxy, instrumented transport, or
	 * mock during tests.
	 */
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	/**
	 * Optional retry gate for HTTP responses whose status is retryable. Receives a
	 * cloned body string so callers can fail fast on deterministic provider
	 * failures that happen to use a 5xx status.
	 */
	shouldRetryResponse?: (response: Response, bodyText: string, attempt: number) => boolean | Promise<boolean>;
	/**
	 * Last gate for a response every other check would retry (status, attempt
	 * budget, `shouldRetryResponse`, a retry hint within `maxDelayMs`, a live
	 * signal), with the delay the retry would wait. Returning `false` returns
	 * the response to the caller instead of retrying it.
	 */
	beforeRetry?: (response: Response, delayMs: number) => boolean;
	/**
	 * Bun extension forwarded verbatim to the underlying `fetch` call. `false`
	 * disables Bun's native ~300s pre-response timeout (callers that own a
	 * configurable first-event/idle watchdog or an external `AbortSignal`
	 * supply this so the runtime ceiling cannot pre-empt them); a positive
	 * number sets a custom ceiling in ms. Bare browser/Node fetch ignores it.
	 */
	timeout?: number | false;
	/**
	 * Observer called right before each retry backoff wait (network error or
	 * retryable status). Diagnostic only; never forwarded to `fetch`.
	 */
	onRetry?: (retry: FetchRetry) => void;
}

const DEFAULT_MAX_DELAY_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 5;

/**
 * Fetch with bounded retries and sensible defaults. Retries on any
 * `isRetryableStatus` (5xx, 408, 429) and on transient network errors. Server
 * `Retry-After`/quota hints are honoured up to `maxDelayMs`; a hint that exceeds
 * the cap returns the current response so the caller can fail fast. Aborts on
 * `init.signal` propagate as `"Request was aborted"`.
 *
 * The caller is responsible for inspecting `!response.ok` once the call returns.
 */
export async function fetchWithRetry(
	url: string | URL | ((attempt: number) => string | URL),
	options: FetchWithRetryOptions = {},
): Promise<Response> {
	const {
		maxAttempts = DEFAULT_MAX_ATTEMPTS,
		maxDelayMs = DEFAULT_MAX_DELAY_MS,
		defaultDelayMs,
		prepareInit,
		shouldRetryResponse,
		beforeRetry,
		fetch: fetchImpl = fetch,
		timeout = false,
		onRetry,
		...baseInit
	} = options;
	const signal = baseInit.signal as AbortSignal | undefined;

	for (let attempt = 0; ; attempt++) {
		if (signal?.aborted) throw new Error("Request was aborted");
		const requestUrl = typeof url === "function" ? url(attempt) : url;
		// `timeout` is destructured out of `baseInit`, so forward it to the underlying
		// fetch on the no-`prepareInit` path too. Without this, callers that pass
		// `timeout: false` (every streaming provider, to disable Bun's native ~300s
		// fetch ceiling in favor of their own first-event/idle watchdog) had it
		// silently dropped, so long-running streams were killed at ~300s (issue #602).
		// Only forward when the caller actually set `timeout`, so callers that never
		// set it keep Bun's default ceiling.
		const init = prepareInit
			? mergeInit(baseInit, await prepareInit(attempt), timeout)
			: "timeout" in options
				? ({ ...baseInit, timeout } as unknown as RequestInit)
				: baseInit;

		let response: Response;
		try {
			response = await fetchImpl(requestUrl, init);
		} catch (error) {
			if (signal?.aborted) throw new Error("Request was aborted");
			const wrapped = wrapNetworkError(error);
			if (attempt + 1 >= maxAttempts) throw wrapped;
			const delayMs = resolveDefaultDelay(defaultDelayMs, attempt, maxDelayMs);
			onRetry?.({ attempt: attempt + 1, maxAttempts, reason: wrapped.message, delayMs });
			await waitForRetry(delayMs, signal);
			continue;
		}

		if (!isRetryableStatus(response.status)) return response;
		if (attempt + 1 >= maxAttempts) return response;

		const retryBody = await response.clone().text();
		if (shouldRetryResponse && !(await shouldRetryResponse(response, retryBody, attempt))) return response;

		const hint = extractRetryHint(response, retryBody);
		if (hint !== undefined && hint > maxDelayMs) return response;
		const delayMs = Math.min(hint ?? resolveDefaultDelay(defaultDelayMs, attempt, maxDelayMs), maxDelayMs);
		if (beforeRetry && !signal?.aborted && !beforeRetry(response, delayMs)) return response;
		// The retried response is discarded; release its unread tee branch.
		if (!response.bodyUsed) response.body?.cancel().catch(() => {});
		onRetry?.({
			attempt: attempt + 1,
			maxAttempts,
			status: response.status,
			reason: response.statusText || undefined,
			delayMs,
		});
		await waitForRetry(delayMs, signal);
	}
}

function mergeInit(base: RequestInit, overlay: RequestInit, timeout: number | false): RequestInit {
	const merged = { ...base, ...overlay, timeout } as unknown as RequestInit;
	if (base.headers || overlay.headers) {
		const baseHeaders = new Headers(base.headers ?? undefined);
		const overlayHeaders = new Headers(overlay.headers ?? undefined);
		overlayHeaders.forEach((value, key) => {
			baseHeaders.set(key, value);
		});
		merged.headers = baseHeaders;
	}
	return merged;
}

async function waitForRetry(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
	try {
		await scheduler.wait(delayMs, { signal });
	} catch (error) {
		if (signal?.aborted) throw new Error("Request was aborted");
		throw error;
	}
}

function wrapNetworkError(error: unknown): Error {
	if (error instanceof Error) {
		if (error.name === "AbortError" || error.message === "Request was aborted") {
			return new Error("Request was aborted");
		}
		if (error.message === "fetch failed" && error.cause instanceof Error) {
			// Keep the original rejection as `cause`: undici nests the errno under
			// `fetch failed` (often through an AggregateError), and
			// classifyNetworkCause (packages/ai/src/error/network-cause.ts) walks
			// `cause`/`errors` off this error. Flattening to text alone loses it.
			return new Error(`Network error: ${error.cause.message}`, { cause: error });
		}
		return error;
	}
	return new Error(String(error));
}

function resolveDefaultDelay(
	option: FetchWithRetryOptions["defaultDelayMs"],
	attempt: number,
	maxDelayMs: number,
): number {
	if (option === undefined) return Math.min(500 * 2 ** attempt, maxDelayMs);
	if (typeof option === "number") return Math.min(option, maxDelayMs);
	if (typeof option === "function") return Math.min(option(attempt), maxDelayMs);
	return Math.min(option[Math.min(attempt, option.length - 1)] ?? 0, maxDelayMs);
}

/**
 * Inspect an arbitrary error value (or its `cause` chain, up to depth 2) for an
 * HTTP status code. Reads `status`, `statusCode`, and `response.status` fields,
 * coerces string values, and falls back to scanning the error message for
 * common patterns like `Error: 401`, `error (429)`, or `HTTP 503`.
 */
export function extractHttpStatusFromError(error: unknown): number | undefined {
	return extractHttpStatusFromErrorInternal(error, 0);
}

type HttpErrorLike = {
	message?: string;
	name?: string;
	status?: number | string;
	statusCode?: number | string;
	response?: { status?: number | string };
	cause?: unknown;
};

function extractHttpStatusFromErrorInternal(error: unknown, depth: number): number | undefined {
	if (!error || typeof error !== "object" || depth > 2) return undefined;
	const info = error as HttpErrorLike;
	const rawStatus = info.status ?? info.statusCode ?? info.response?.status;

	let status: number | undefined;
	if (typeof rawStatus === "number" && Number.isFinite(rawStatus)) {
		status = rawStatus;
	} else if (typeof rawStatus === "string") {
		const parsed = Number(rawStatus);
		if (Number.isFinite(parsed)) status = parsed;
	}
	if (status !== undefined && status >= 100 && status <= 599) return status;

	if (info.message) {
		const extracted = extractStatusFromMessage(info.message);
		if (extracted !== undefined) return extracted;
	}
	if (info.cause) return extractHttpStatusFromErrorInternal(info.cause, depth + 1);
	return undefined;
}

const STATUS_MESSAGE_PATTERNS = [
	/\berror\s*[:=]\s*(\d{3})\b/i,
	/error\s*\((\d{3})\)/i,
	/status\s*[:=]?\s*(\d{3})/i,
	/\bhttp\s*(\d{3})\b/i,
	/\b(\d{3})\s*(?:status|error)\b/i,
] as const;

function extractStatusFromMessage(message: string): number | undefined {
	for (const pattern of STATUS_MESSAGE_PATTERNS) {
		const match = pattern.exec(message);
		if (!match) continue;
		const value = Number(match[1]);
		if (Number.isFinite(value) && value >= 100 && value <= 599) return value;
	}
	return undefined;
}

/**
 * `true` if the given HTTP status code is one we treat as transient: 408
 * (Request Timeout), 429 (Too Many Requests), or any 5xx (server error).
 */
export function isRetryableStatus(status: number): boolean {
	return status >= 500 || status === 408 || status === 429;
}

/**
 * `true` if the message describes an unexpected socket closure — Bun and some
 * proxies surface these for any HTTP/2 stream reset — or pi-ai's rewording of
 * one that hit before the response (`connection lost after 41.0s, 32.0MB request
 * body, no response received`). The Anthropic client's `Connection error:`
 * sentence around that rewording is a connection error, not a socket close.
 */
export function isUnexpectedSocketCloseMessage(message: string): boolean {
	return (
		/\b(?:the\s+)?socket connection (?:was )?closed unexpectedly\b/i.test(message) ||
		/(?<!connection error: )\bconnection lost after [\w.]+(?:, [\w.]+ request body)?, no response received\b/i.test(
			message,
		) ||
		/^(?:error:\s*)?socket is closed\.?$/i.test(message.trim())
	);
}

/** Errno / undici codes for transient network failures; shared by the code and message checks. */
const TRANSIENT_ERRNO_CODES =
	"E(?:PROTO|TIMEOUT|TIMEDOUT|NOTFOUND|NETUNREACH|HOSTUNREACH|AI_AGAIN|CONNABORTED|CONNREFUSED|CONNRESET|PIPE)|UND_ERR_(?:BODY_TIMEOUT|CLOSED|CONNECT_TIMEOUT|HEADERS_TIMEOUT|SOCKET)";

const TRANSIENT_ERRNO_CODE_PATTERN = new RegExp(`^(?:${TRANSIENT_ERRNO_CODES})$`, "i");

/** `true` if the error code string identifies a transient network/socket failure. */
export function isTransientErrnoCode(code: string): boolean {
	return TRANSIENT_ERRNO_CODE_PATTERN.test(code);
}

/** `true` if the error or its cause chain (up to depth 2) carries a transient errno code. */
export function hasTransientErrnoCode(error: unknown, depth = 0): boolean {
	if (depth > 2 || typeof error !== "object" || error === null) return false;
	if ("code" in error && typeof error.code === "string" && isTransientErrnoCode(error.code)) return true;
	return "cause" in error && error.cause !== undefined ? hasTransientErrnoCode(error.cause, depth + 1) : false;
}

const TRANSIENT_MESSAGE_PATTERN = new RegExp(
	String.raw`overloaded|rate.?limit|too many requests|service.?unavailable|server error|internal error|connection.?error|connection reset|unable to connect|fetch failed|network error|stream stall|other side closed|socket hang up|tls handshake (?:failed|timed? ?out|error)|disconnected before secure tls connection was established|\bFailedToOpenSocket\b|\b(?:${TRANSIENT_ERRNO_CODES})\b|HTTP2(?:StreamReset|RefusedStream|EnhanceYourCalm)`,
	"i",
);

const VALIDATION_MESSAGE_PATTERN =
	/invalid|validation|bad request|unsupported|schema|missing required|not found|unauthorized|forbidden/i;

/**
 * Identify errors that should be retried: aborts/timeouts in the error name or
 * message, retryable HTTP statuses (see `isRetryableStatus`), unexpected socket
 * closes, and the standard transient phrases. 4xx statuses other than 408/429
 * and validation-shaped messages short-circuit to `false`.
 */
export function isRetryableError(error: unknown): boolean {
	const info = error as { message?: string; name?: string } | null;
	const message = info?.message ?? "";
	const name = info?.name ?? "";
	if (name === "AbortError" || /timeout|timed out|aborted/i.test(message)) return true;

	const status = extractHttpStatusFromError(error);
	if (status !== undefined) {
		if (isRetryableStatus(status)) return true;
		if (status >= 400 && status < 500) return false;
	}

	if (hasTransientErrnoCode(error)) return true;
	if (VALIDATION_MESSAGE_PATTERN.test(message)) return false;
	return isUnexpectedSocketCloseMessage(message) || TRANSIENT_MESSAGE_PATTERN.test(message);
}

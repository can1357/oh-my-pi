/**
 * JSON-POST → SSE transport for OpenAI-wire streaming endpoints (chat
 * completions, responses, azure responses). Replaces the `openai` SDK client:
 *
 * - Retries: `fetchWithRetry` (Retry-After/quota-hint aware; 5xx/408/429 and
 *   transient network errors; `x-should-retry: false` is terminal). Default 6
 *   total attempts — parity with the SDK's former `maxRetries: 5`.
 * - SSE decode: `readSseJson` (spec-compliant framing, `[DONE]`-aware).
 *   `onSseEvent` observers now receive real wire frames instead of events
 *   re-synthesized from decoded SDK objects.
 * - Errors: {@link OpenAIHttpError} exposes `status`/`headers`/`code`
 *   structurally (ProviderHttpError contract — `extractHttpStatusFromError`,
 *   retry-after extraction, copilot transient classification) and carries the
 *   captured response body for the strict-tools fallback and the responses
 *   chain-state detectors, which regex over `error.message`.
 */
import {
	type FetchRetry,
	fetchWithRetry,
	isRecord,
	readSseJsonOrText,
	type SseEventObserver,
} from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { OpenAIHttpError } from "../error";

export { OpenAIHttpError };

import type { FetchImpl } from "../types";
import type { CapturedHttpErrorResponse } from "./http-inspector";
import { getShouldRetryFromHeaders, getZeroRateLimitHeader } from "./retry-after";

/**
 * Total attempts (initial + retries). Parity with the removed SDK clients'
 * `maxRetries: 5`, i.e. 6 requests. Callers arming a first-event watchdog
 * stay bounded: the watchdog aborts the request `signal`, which
 * `fetchWithRetry` races on every attempt and every backoff sleep, so
 * transient 408/429/5xx retries can never extend the caller's deadline.
 */
const DEFAULT_MAX_ATTEMPTS = 6;

/** Bound the `Error.message` allocation for proxy HTML error pages and the like. */
const MAX_DETAIL_CHARS = 4096;

/**
 * LiteLLM (and compatible proxies) shed over-concurrency requests *before* the
 * upstream call with an immediate HTTP 429 marked `rate_limit_type:
 * max_parallel_requests` — as a response header and/or a structured body field.
 * This is an admission failure, not an upstream rate/quota limit: the request
 * never reached a model. Retrying it inside the transport (honoring the proxy's
 * `Retry-After`, up to {@link DEFAULT_MAX_ATTEMPTS} times) duplicates — worse,
 * at 60s per sleep instead of 5s — the concurrency backoff and model fallback
 * that `TurnRecovery` already owns, stalling one turn for up to ~300s
 * (issue #8854). {@link isConcurrencyAdmissionRejection} lets the transport
 * surface it on the first attempt so session recovery runs promptly. Genuine
 * RPM/quota 429s carry no such marker and keep honoring `Retry-After`.
 */
const CONCURRENCY_ADMISSION_LIMITER = "max_parallel_requests";

/** Body form of the marker: `"rate_limit_type": "max_parallel_requests"` (top level or under `error`). */
const CONCURRENCY_ADMISSION_BODY_PATTERN = /"rate_limit_type"\s*:\s*"max_parallel_requests"/;

/** `true` for a proxy concurrency-admission 429 that must bypass transport-level retry. */
function isConcurrencyAdmissionRejection(response: Response, bodyText: string): boolean {
	return (
		response.headers.get("rate_limit_type")?.trim() === CONCURRENCY_ADMISSION_LIMITER ||
		CONCURRENCY_ADMISSION_BODY_PATTERN.test(bodyText)
	);
}

export interface OpenAIStreamRequestInit {
	url: string;
	headers: Record<string, string>;
	/** JSON request body; serialized once per call (retries resend the same bytes). */
	body: unknown;
	signal: AbortSignal;
	fetch?: FetchImpl;
	/** Override the default transport attempt budget for this request. */
	maxAttempts?: number;
	/** `false`: a 429 ends the request after one attempt (see `StreamOptions.retryRateLimits`). */
	retryRateLimits?: boolean;
	/** See `StreamOptions.onRateLimitRetrySkipped`. */
	onRateLimitRetrySkipped?: (delayMs: number) => void;
	/**
	 * Longest server-stated wait (`Retry-After`/quota hint) the transport sleeps
	 * out; a longer one surfaces the response at once so session retry and
	 * model fallback run. `<= 0` disables the cap. Default `60_000`.
	 */
	maxRetryDelayMs?: number;
	/** Optional caller-specific gate composed with shared transport retry exclusions. */
	shouldRetryResponse?: (response: Response, bodyText: string) => boolean | Promise<boolean>;
	/**
	 * Raw wire-frame observer (`onSseEvent` debug pipeline). Leave it unset
	 * when no diagnostic listener exists: any observer turns on per-line raw
	 * capture for every frame.
	 */
	onSseEvent?: SseEventObserver;
	/** Called when the stream ends on the OpenAI `[DONE]` sentinel; independent of {@link onSseEvent}. */
	onDoneSentinel?: () => void;
	/** Called right before each transport retry wait (see `FetchWithRetryOptions.onRetry`). */
	onRetry?: (retry: FetchRetry) => void;
}

export interface OpenAIStreamHandle<TEvent> {
	/** Decoded `data:` payloads; terminates on `[DONE]` or stream end. */
	events: AsyncGenerator<TEvent>;
	response: Response;
	/** `x-request-id` response header (the SDK's former `request_id`). */
	requestId: string | null;
}

/**
 * POST a JSON body and stream back decoded SSE events.
 *
 * Throws {@link OpenAIHttpError} on a non-2xx terminal response. Aborts on
 * `signal` propagate from `fetchWithRetry`/`readSseJson`; callers own the
 * watchdog timers and abort-reason bookkeeping.
 */
export async function postOpenAIStream<TEvent>(init: OpenAIStreamRequestInit): Promise<OpenAIStreamHandle<TEvent>> {
	let response: Response;
	try {
		response = await fetchWithRetry(init.url, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...init.headers },
			body: JSON.stringify(init.body),
			signal: init.signal,
			fetch: init.fetch,
			maxAttempts: init.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
			maxDelayMs:
				init.maxRetryDelayMs === undefined || init.maxRetryDelayMs > 0
					? init.maxRetryDelayMs
					: Number.POSITIVE_INFINITY,
			onRetry: init.onRetry,
			// A server/gateway `x-should-retry: false` verdict is terminal, as it was
			// under the removed SDK client. A proxy concurrency-admission 429
			// (`rate_limit_type: max_parallel_requests`) surfaces immediately instead of
			// being slept-and-retried here; session recovery owns its backoff/fallback
			// (issue #8854). So does a 429 with a zero `x-ratelimit-limit-*`
			// allowance: the plan cannot serve this model, so no replay succeeds (#19300).
			// So does every 429 under `retryRateLimits: false`: the caller has another
			// model. A caller that asks to hear about a skipped resend gets the 429
			// from `beforeRetry` instead, once every other check has passed.
			shouldRetryResponse: async (response, bodyText) =>
				getShouldRetryFromHeaders(response.headers) !== false &&
				!(response.status === 429 && getZeroRateLimitHeader(response.headers) !== undefined) &&
				!(
					response.status === 429 &&
					init.retryRateLimits === false &&
					init.onRateLimitRetrySkipped === undefined
				) &&
				!isConcurrencyAdmissionRejection(response, bodyText) &&
				// A relayed 5xx carrying a usage-policy refusal fails identically on replay.
				!AIError.isPromptPolicyRefusal(bodyText) &&
				(init.shouldRetryResponse === undefined || (await init.shouldRetryResponse(response, bodyText))),
			beforeRetry: (response, delayMs) => {
				if (response.status !== 429 || init.retryRateLimits !== false) return true;
				init.onRateLimitRetrySkipped?.(delayMs);
				return false;
			},
			// Bun's native fetch enforces a hard ~300s pre-response timeout (issue #2422).
			// Cold large-context streams legitimately exceed it; the caller's
			// `firstEventTimeoutMs`/`AbortSignal` already govern stuck requests.
			timeout: false,
		});
	} catch (error) {
		// Transport rejection after the retry budget: name the host and the cause
		// instead of surfacing the runtime's bare `getaddrinfo …` text.
		throw AIError.networkFailureError(error, init.url);
	}
	if (!response.ok) {
		throw await captureOpenAIHttpError(response);
	}
	if (!response.body) {
		throw new AIError.ProviderResponseError(`OpenAI stream response has no body (status ${response.status})`, {
			kind: "envelope",
		});
	}
	return {
		events: decodeStream<TEvent>(response.body, init.signal, init.onSseEvent, init.onDoneSentinel),
		response,
		requestId: response.headers.get("x-request-id"),
	};
}

/**
 * Consume `readSseJsonOrText` and turn a non-JSON `data:` frame into a
 * classified in-band error. A reverse proxy that already committed to an HTTP
 * 200 stream (so the status line can no longer carry the failure) answers with
 * plain text — `data: 429 Too Many Requests`, an nginx throttle page — and
 * that has to advance the fallback chain like a real 429 (body-error.ts).
 * Frames that are not recognisable throttles rethrow the original parse error,
 * preserving the pre-existing loud failure for genuinely malformed payloads.
 * `readSseJsonOrText` also yields a frame that was a JSON-encoded *string* on the
 * wire (a double-encoded proxy error page); it is not a usable event either, so
 * it is classified the same way and then dropped — every consumer here already
 * ignored a string chunk, the completions loop by its `typeof !== "object"` test.
 */
async function* decodeStream<TEvent>(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
	onSseEvent: SseEventObserver | undefined,
	onDoneSentinel: (() => void) | undefined,
): AsyncGenerator<TEvent> {
	for await (const frame of readSseJsonOrText<TEvent>(body, signal, onSseEvent, onDoneSentinel)) {
		if (typeof frame === "string") {
			const inBand = AIError.createInBandProviderErrorFromText(frame);
			if (inBand) throw inBand;
			// Not a recognisable throttle: reproduce the exact strict-parse failure the
			// previous reader raised, so genuinely malformed payloads stay equally
			// loud. A frame that parses again was a JSON string, not a malformed one.
			JSON.parse(frame);
			continue;
		}
		yield frame;
	}
}

/**
 * Message and machine code of a failed OpenAI-compatible response, for the
 * nested `{ error: { message, code | type } }` envelope and the flat
 * `{ error: "text", code }` / `{ message, code }` shapes. `detail` is the raw
 * body when none of them parses, and empty when the envelope is present but
 * carries no text anywhere.
 */
export async function readOpenAIErrorEnvelope(
	response: Response,
): Promise<{ detail: string | undefined; code: string | undefined }> {
	const bodyText = await response.text();
	let bodyJson: unknown;
	try {
		bodyJson = JSON.parse(bodyText);
	} catch {}
	const parsed = OpenAIHttpError.parseEnvelope(bodyJson, bodyText);
	if (!isRecord(bodyJson)) return parsed;

	const { error, message } = bodyJson;
	const topMessage = typeof message === "string" && message.length > 0 ? message : undefined;
	if (isRecord(error)) {
		// A nested envelope without usable text: a top-level message is the next
		// best thing. Failing that, an empty message reports no detail and a
		// missing one keeps the raw body.
		if (typeof error.message === "string" && error.message.length > 0) return parsed;
		if (topMessage !== undefined) return { detail: topMessage, code: parsed.code };
		return error.message === "" ? { detail: "", code: parsed.code } : parsed;
	}
	// Flat shapes. `parseEnvelope` drops their machine code, which credential
	// rotation reads (`insufficient_quota`), so carry it through.
	const code = typeof bodyJson.code === "string" ? bodyJson.code : undefined;
	const text = typeof error === "string" && error.length > 0 ? error : topMessage;
	if (text !== undefined) return { detail: text, code };
	return { detail: error === "" ? "" : parsed.detail, code };
}

/** Decode a non-2xx response into an {@link OpenAIHttpError} without consuming it twice. */
export async function captureOpenAIHttpError(response: Response): Promise<AIError.OpenAIHttpError> {
	let bodyText: string | undefined;
	let bodyJson: unknown;
	try {
		bodyText = await response.text();
		if (bodyText.trim().length > 0) {
			try {
				bodyJson = JSON.parse(bodyText);
			} catch {}
		} else {
			bodyText = undefined;
		}
	} catch {}
	const sanitizedBodyText =
		bodyJson === undefined && bodyText !== undefined
			? (AIError.summarizeHtmlErrorBody(bodyText, response.status, response.headers.get("content-type")) ?? bodyText)
			: bodyText;
	const captured: CapturedHttpErrorResponse = {
		status: response.status,
		headers: response.headers,
		bodyText: sanitizedBodyText,
		bodyJson,
	};
	const { detail, code } = OpenAIHttpError.parseEnvelope(bodyJson, sanitizedBodyText);
	// "status code (no body)" matches the SDK's former APIError phrasing;
	// `finalizeErrorMessage` keys a repair path on that exact wording.
	let message = detail
		? `${response.status} ${detail.length > MAX_DETAIL_CHARS ? detail.slice(0, MAX_DETAIL_CHARS) : detail}`
		: `${response.status} status code (no body)`;
	// Headers do not reach persisted turns; carry a zero allowance in the text so
	// retry/rotation classifiers and the user both see it (#19300).
	const zeroLimitHeader = response.status === 429 ? getZeroRateLimitHeader(response.headers) : undefined;
	if (zeroLimitHeader) message += ` ${AIError.formatZeroAllowanceNotice(zeroLimitHeader)}`;
	return new AIError.OpenAIHttpError(message, captured, code);
}

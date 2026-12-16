import { hasTransientErrnoCode, isRetryableError, isUnexpectedSocketCloseMessage } from "@oh-my-pi/pi-utils";
import { getHeadersFromError, getShouldRetryFromHeaders } from "../utils/retry-after";
import {
	ALIYUN_MM_GATEWAY_PATTERN,
	CODEX_HTTP_BODY_READ_ERROR_PATTERN,
	Flag,
	is,
	isPromptPolicyRefusalError,
	isRetryableStreamEnvelopeError,
	isTransientStreamDropError,
	isTransientStreamParseError,
	isUsageLimit,
	MALFORMED_RESPONSE_FINISH_PATTERN,
	retriable,
	status,
	TRANSIENT_TRANSPORT_PATTERN,
} from "./flags";

/**
 * Whether a numeric HTTP status is in the canonical transient/retryable set:
 * 408 (Request Timeout), 429 (Too Many Requests), and any 5xx.
 *
 * This is a pure predicate over a status code already in hand — distinct from
 * {@link classify}, which inspects a whole error (including message text) and
 * may match more. Use this when you only have a `status: number`.
 */
export function isTransientStatus(status: number | undefined): boolean {
	return status !== undefined && (status === 408 || status === 429 || status >= 500);
}

// Provider-stream transient phrasings not covered by the shared
// TRANSIENT_TRANSPORT_PATTERN (TLS record corruption, HTTP/2 peer stream
// errors, upstream code 1302). The shared pattern already covers rate-limit /
// overloaded / 5xx / timeout / first-event wording.
const PROVIDER_TRANSIENT_EXTRA_PATTERN = /bad record mac|stream error.*received from peer|1302/i;

function isTransientTransportMessage(message: string): boolean {
	return message.includes("tls: bad record mac") || message.includes("type=server_error");
}

/**
 * Whether a provider stream error should be retried against the same credential.
 *
 * Account-level usage/quota limits are deliberately treated as **non**-retryable
 * here — they are owned by the credential-rotation layer (auth-gateway /
 * `streamSimple` a/b/c policy), not this seconds-scale provider backoff.
 *
 * Every 4xx other than 408/429 is terminal: a request the provider rejected
 * as malformed, unauthorized, or unentitled fails identically on replay.
 *
 * A captured `x-should-retry` response header overrides the status and text
 * heuristics below: a server or gateway that already retried and answered
 * `false` must not be replayed by provider retry loops.
 */
export function isProviderRetryableError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	// An explicit prompt-policy refusal fails identically on every replay, whatever 5xx carried it.
	if (isUsageLimit(error) || isPromptPolicyRefusalError(error)) return false;
	if (
		"errorId" in error &&
		typeof error.errorId === "number" &&
		(is(error.errorId, Flag.RetriesExhausted) ||
			is(error.errorId, Flag.ContentBlocked) ||
			is(error.errorId, Flag.PayloadRejected))
	) {
		return false;
	}
	const verdict = getShouldRetryFromHeaders(getHeadersFromError(error));
	if (verdict !== undefined) return verdict;
	const httpStatus = status(error);
	if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429) {
		// Aliyun's multimodal gateway 400s are flaky, not malformed — the same
		// payload succeeds on replay (see the pattern's rationale in flags.ts).
		return ALIYUN_MM_GATEWAY_PATTERN.test(error.message);
	}
	const msg = error.message.toLowerCase();
	if (
		isUnexpectedSocketCloseMessage(msg) ||
		isTransientTransportMessage(msg) ||
		TRANSIENT_TRANSPORT_PATTERN.test(msg) ||
		MALFORMED_RESPONSE_FINISH_PATTERN.test(error.message) ||
		CODEX_HTTP_BODY_READ_ERROR_PATTERN.test(msg) ||
		PROVIDER_TRANSIENT_EXTRA_PATTERN.test(msg) ||
		isTransientStreamParseError(error) ||
		isTransientStreamDropError(error) ||
		isRetryableStreamEnvelopeError(error) ||
		hasTransientErrnoCode(error) ||
		("errorId" in error &&
			typeof error.errorId === "number" &&
			is(error.errorId, Flag.Transient) &&
			retriable(error.errorId))
	) {
		return true;
	}
	return isRetryableError(error);
}

import { extractRetryHint } from "@oh-my-pi/pi-utils";
import type { Api } from "../types";
import { callerAbortReason } from "./abort";
import { OpenAIHttpError } from "./classes";
import { MissingApiKeyError } from "./auth";
import type { AbortSourceTracker } from "../utils/abort";
import {
	type CapturedHttpErrorResponse,
	type RawHttpRequestDump,
	stripRawHttpRequestDiagnostics,
} from "../utils/http-inspector";
import { getHeadersFromError, getShouldRetryFromHeaders, stripRetryAfterHint } from "../utils/retry-after";
import { addFlag, classify, classifyMessage, Flag, is, status } from "./flags";
import { formatMessage } from "./format";
import { isModelScopedLimit, isUsageLimitOutcome } from "./rate-limit";

/** Context a provider catch block hands to {@link finalize}. */
export interface FinalizeOptions {
	/** Wire API, for api-specific text classification (e.g. stale-responses items). */
	api?: Api;
	/** Provider id; forwarded to the message formatter for copilot rewrites. */
	provider?: string;
	/** Requested model id; paired with provider for model-entitlement classification. */
	model?: string;
	/** Caller signal, for providers that don't run an abort tracker. */
	signal?: AbortSignal;
	/** Abort tracker, preferred over `signal`: distinguishes caller vs. local aborts. */
	abortTracker?: AbortSourceTracker;
	/** Raw request, dumped into the message for 400-class failures. */
	rawRequestDump?: RawHttpRequestDump;
	/** Captured non-2xx response body, used for status fallback and message detail. */
	capturedErrorResponse?: CapturedHttpErrorResponse;
}

/** The full bundle a provider assigns onto its `AssistantMessage` error fields. */
export interface FinalizeResult {
	/** Structured flag id from {@link classify}. */
	id: number;
	/** HTTP status, from the error or the captured response. */
	status: number | undefined;
	errorType?: string;
	errorCode?: string;
	errorResetAt?: number;
	/** `"aborted"` when the caller cancelled, otherwise `"error"`. */
	stopReason: "aborted" | "error";
	/**
	 * User-facing message: a local abort reason, else the caller's abort reason, else from {@link formatMessage}.
	 * Never blank: an error that formats to nothing is described by {@link describeBlankError}.
	 */
	message: string;
	/** The error is a usage limit for the requested model alone ({@link isModelScopedLimit}). */
	modelScoped: boolean;
}

/**
 * Build the complete error bundle for a provider catch block, replacing the
 * `stopReason` / `errorStatus` / `errorId` / `errorMessage` boilerplate.
 *
 * `stopReason` comes from the abort tracker (caller intent dominates) or, when
 * no tracker is supplied, the raw `signal.aborted`. The message is, in order, a
 * local abort reason (e.g. a first-event timeout), the reason the caller passed
 * to `abort()` (e.g. "Interrupted by user"), or the formatted error. Message
 * formatting is wrapped so a formatter throw can never skip the caller's `stream.end()`.
 */
export async function finalize(error: unknown, opts: FinalizeOptions = {}): Promise<FinalizeResult> {
	const aborted = opts.abortTracker ? opts.abortTracker.wasCallerAbort() : opts.signal?.aborted === true;
	const errorStatus = status(error);
	const currentStatus = errorStatus ?? opts.capturedErrorResponse?.status;

	let message: string;
	try {
		const localReason = opts.abortTracker?.getLocalAbortReason();
		const callerReason = opts.abortTracker
			? opts.abortTracker.getCallerAbortReason()
			: callerAbortReason(opts.signal);
		message = localReason?.message ?? callerReason ?? (await formatMessage(error, opts));
	} catch {
		message = error instanceof Error ? error.message : String(error);
	}
	// Judge only the cause: the retry hint and local request-dump lines after it name none, and stay.
	const withoutDump = stripRawHttpRequestDiagnostics(message);
	const cause = stripRetryAfterHint(withoutDump);
	let blankUsageLimit = false;
	if (!cause.trim()) {
		// A blank 429/402 body is a usage limit on status alone, unless it says when to retry: that is a
		// throttle, which stays transient like a worded 429.
		blankUsageLimit = cause === withoutDump && isUsageLimitOutcome(currentStatus, cause);
		const description = describeBlankError(error, opts.provider, currentStatus, blankUsageLimit);
		message = `${description}${message.slice(cause.length)}`;
	}

	// A captured status is transport context for the original error. Put it at
	// the root of the classification cause chain so terminal 4xx policy governs
	// nested diagnostics before they can contribute transient flags.
	const classificationError =
		errorStatus === undefined && currentStatus !== undefined ? { status: currentStatus, cause: error } : error;

	const id = classifyMessage({
		api: opts.api,
		provider: opts.provider,
		model: opts.model,
		errorId: classify(classificationError, opts.api),
		errorMessage: message,
		errorStatus: currentStatus,
	});
	let finalId = blankUsageLimit ? addFlag(id, Flag.UsageLimit) : id;
	// A server or gateway that answered `x-should-retry: false` already ruled out
	// replaying this transient failure: spend the model's retry budget so turn
	// recovery walks the fallback chain instead (#22735). Usage limits stay with
	// credential rotation, which sends a different request.
	if (
		is(finalId, Flag.Transient) &&
		!is(finalId, Flag.UsageLimit) &&
		getShouldRetryFromHeaders(getHeadersFromError(error) ?? opts.capturedErrorResponse?.headers) === false
	) {
		finalId = addFlag(finalId, Flag.RetriesExhausted);
	}

	const raw =
		error !== null && typeof error === "object"
			? (error as { code?: unknown; type?: unknown; headers?: Headers })
			: undefined;
	const body =
		opts.capturedErrorResponse?.bodyJson ?? (error instanceof OpenAIHttpError ? error.captured.bodyJson : undefined);
	const envelope =
		body !== null && typeof body === "object"
			? (body as { error?: unknown; type?: unknown; code?: unknown; param?: unknown })
			: undefined;
	const detail =
		envelope?.error !== null && typeof envelope?.error === "object"
			? (envelope.error as { type?: unknown; code?: unknown; param?: unknown })
			: envelope;
	const errorType =
		typeof detail?.type === "string" ? detail.type : typeof raw?.type === "string" ? raw.type : undefined;
	const errorCode =
		typeof detail?.code === "string"
			? detail.code
			: typeof detail?.param === "string"
				? detail.param
				: typeof raw?.code === "string"
					? raw.code
					: error instanceof MissingApiKeyError
						? "missing_api_key"
						: undefined;
	const resetDelay = extractRetryHint(opts.capturedErrorResponse?.headers ?? raw?.headers);
	return {
		id: finalId,
		errorResetAt: resetDelay === undefined ? undefined : Date.now() + resetDelay,
		errorType,
		errorCode,
		status: currentStatus,
		stopReason: aborted ? "aborted" : "error",
		message,
		modelScoped: isModelScopedLimit(error),
	};
}

/**
 * Cause text for a failure that formats to nothing: an `Error` with an empty
 * message, an error frame without a payload, or a thrown `undefined`. Names the
 * provider and whatever the error still carries (HTTP status, error code or
 * type, its cause's message), else the kind of value thrown. A blank usage-limit
 * status names only the status, in a form `isOpaqueStatusBody` still reads as
 * opaque, so text-based usage and billing checks keep their verdict.
 */
function describeBlankError(
	error: unknown,
	provider: string | undefined,
	httpStatus: number | undefined,
	usageLimit: boolean,
): string {
	const prefix = `${provider ?? "Provider"} request failed:`;
	if (usageLimit) return `${prefix} HTTP ${httpStatus} (no body)`;
	const details: string[] = [];
	if (httpStatus !== undefined) details.push(`HTTP ${httpStatus}`);
	if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && error.code) {
		details.push(error.code);
	}
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message.trim() : "";
	if (cause) details.push(cause);
	if (details.length === 0) {
		details.push(error instanceof Error ? `${error.name} without a message` : `${String(error)} thrown`);
	}
	return `${prefix} ${details.join(", ")}`;
}

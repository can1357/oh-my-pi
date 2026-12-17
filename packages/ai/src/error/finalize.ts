import { errorMessage } from "@oh-my-pi/pi-utils";
import type { Api } from "../types";
import type { AbortSourceTracker } from "../utils/abort";
import {
	type CapturedHttpErrorResponse,
	type RawHttpRequestDump,
	stripRawHttpRequestDiagnostics,
} from "../utils/http-inspector";
import { getHeadersFromError, getShouldRetryFromHeaders, stripRetryAfterHint } from "../utils/retry-after";
import { callerAbortReason, isAbortError, isBareAbortReason } from "./abort";
import { addFlag, classify, classifyMessage, create, Flag, is, retriable, status } from "./flags";
import { formatMessage } from "./format";
import { isModelScopedLimit, isUsageLimitOutcome, isUsageLimitStatus } from "./rate-limit";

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
	/** `"aborted"` when the caller cancelled, otherwise `"error"`. */
	stopReason: "aborted" | "error";
	/**
	 * User-facing message: a local abort reason, else the caller's abort reason, generic text for a bare caller
	 * abort, else from {@link formatMessage}. Never blank: an error that formats to nothing is described by
	 * {@link describeBlankError}.
	 */
	message: string;
	/** The error is a usage limit for the requested model alone ({@link isModelScopedLimit}). */
	modelScoped: boolean;
}

function safeStatus(error: unknown, structuralOnly = false): number | undefined {
	try {
		return status(error, structuralOnly ? { structural: true } : undefined);
	} catch {
		return undefined;
	}
}

function safeErrorText(error: unknown): string {
	try {
		return errorMessage(error);
	} catch {
		return "Unknown error";
	}
}

/**
 * Whether `error`'s cause chain carries the caller's own cancellation reason. A transport
 * can wrap the reason instead of copying its text (Node's `scheduler.wait(…, { signal })`
 * rejects with an `AbortError` whose `cause` is the reason), and `status()` reads the message
 * text of the error and its first two causes: a label such as "Stopped after HTTP 404" found
 * there would become a status the provider never sent.
 */
function hasCallerCancellationCause(error: unknown, callerError: unknown, callerReason: string | undefined): boolean {
	if (callerError === undefined && callerReason === undefined) return false;
	const seen = new Set<object>();
	let link: unknown = error;
	for (let depth = 0; depth < 2 && typeof link === "object" && link !== null; depth++) {
		if (seen.has(link)) return false;
		seen.add(link);
		let cause: unknown;
		try {
			cause = Reflect.get(link, "cause");
		} catch {
			return false;
		}
		if (cause !== undefined && cause !== null && (cause === callerError || cause === callerReason)) return true;
		link = cause;
	}
	return false;
}

function isCallerCancellationError(
	error: unknown,
	callerError: unknown,
	callerReason: string | undefined,
	bareAbort: boolean,
): boolean {
	if (error === undefined || error === null) return true;
	if (error === callerError) return true;
	if (hasCallerCancellationCause(error, callerError, callerReason)) return true;
	if (!isAbortError(error)) return false;
	if (bareAbort) return true;
	try {
		const message = error instanceof Error ? error.message : Reflect.get(error as object, "message");
		return message === callerReason || message === callerError;
	} catch {
		return false;
	}
}

/** The server's explicit `x-should-retry: false` on `error` or the captured response; never throws. */
function headersDenyRetry(error: unknown, opts: FinalizeOptions): boolean {
	try {
		return getShouldRetryFromHeaders(getHeadersFromError(error) ?? opts.capturedErrorResponse?.headers) === false;
	} catch {
		return false;
	}
}

/**
 * Classify `error` with captured-status precedence: when `error` carries no
 * status of its own, put `currentStatus` at the root of the cause chain so
 * terminal 4xx policy governs nested diagnostics before they can contribute
 * transient flags.
 */
function classifyProviderError(
	error: unknown,
	errorStatus: number | undefined,
	currentStatus: number | undefined,
	api: Api | undefined,
): number {
	return classify(
		errorStatus === undefined && currentStatus !== undefined ? { status: currentStatus, cause: error } : error,
		api,
	);
}

/**
 * The provider's own classification of a failure, both phases ordinary finalization runs: structural
 * classification of `error` — the captured status stands in when that throws — then message
 * classification of the formatted failure, which keeps the structural id when that throws. The message
 * phase carries the structural id's flags forward, so a structural verdict survives either fallback.
 */
function classifyProviderFailure(
	error: unknown,
	opts: FinalizeOptions,
	errorStatus: number | undefined,
	currentStatus: number | undefined,
	message: string,
): number {
	let errorId: number;
	try {
		errorId = classifyProviderError(error, errorStatus, currentStatus, opts.api);
	} catch {
		errorId = currentStatus ?? 0;
	}
	try {
		return classifyMessage({
			api: opts.api,
			provider: opts.provider,
			model: opts.model,
			errorId,
			errorMessage: message,
			errorStatus: currentStatus,
		});
	} catch {
		return errorId;
	}
}

function safeModelScopedLimit(error: unknown): boolean {
	try {
		return isModelScopedLimit(error);
	} catch {
		return false;
	}
}

/**
 * Classify a caller's abort reason structurally. Bare cancellations get
 * {@link Flag.Abort}; non-bare reasons keep only explicit classification flags
 * (`Flag.Class`) so status-looking text never invents a raw HTTP status code.
 * Shared by provider stream finalization and synthesized agent aborts.
 */
export function classifyCallerAbort(reason: unknown, api?: Api): number {
	if (isBareAbortReason(reason)) return create(Flag.Abort);
	try {
		const classified = classify(reason, api);
		return is(classified, Flag.Class) ? classified : 0;
	} catch {
		return 0;
	}
}

/**
 * Whether a classified failure carries a provider retry veto: either its own
 * spent retry budget or `x-should-retry: false` on a transient non-usage-limit
 * status. Shared by normal and caller-aborted finalization paths.
 */
function deniesRetryForId(id: number, error: unknown, opts: FinalizeOptions): boolean {
	return (
		is(id, Flag.RetriesExhausted) ||
		(is(id, Flag.Transient) && !is(id, Flag.UsageLimit) && headersDenyRetry(error, opts))
	);
}

/** The markers of a cancellation itself. A provider error carrying one is another cancellation, not a verdict. */
const CANCELLATION_FLAGS = Flag.Abort | Flag.UserInterrupt | Flag.SilentAbort;

/** The provider's classification of a failure a cancellation raced; see {@link classifyRacedProviderFailure}. */
interface RacedProviderFailure {
	id: number;
	blankUsageLimit: boolean;
}

/**
 * The classification a cancellation's result takes when the provider's verdict on the
 * failure it raced outranks the cancellation, else `undefined`. Replaying this model is no
 * recovery for such a verdict, so it must not be reduced to a bare abort that turn recovery
 * replays: a retry veto (a spent budget, or `x-should-retry: false`) sends recovery down the
 * fallback chain, an exhausted quota to another credential, and a classification
 * {@link retriable} refuses — a content filter, a dead credential or grant, a rejected
 * payload — ends the turn. The verdict is read off the provider's full classification, body
 * text included, as the ordinary path reads it. A raw HTTP status is no verdict: a terminal
 * 4xx stays terminal through the status itself.
 */
function outrankingProviderVerdict(
	raced: RacedProviderFailure,
	error: unknown,
	opts: FinalizeOptions,
): number | undefined {
	const { id } = raced;
	const quota = is(id, Flag.UsageLimit) || raced.blankUsageLimit;
	const verdict = raced.blankUsageLimit ? addFlag(id, Flag.UsageLimit) : id;
	const vetoed = deniesRetryForId(verdict, error, opts);
	const terminal = is(verdict, Flag.Class) && (verdict & CANCELLATION_FLAGS) === 0 && !retriable(verdict);
	if (!quota && !vetoed && !terminal) return undefined;
	return vetoed ? addFlag(verdict, Flag.RetriesExhausted) : verdict;
}

/**
 * Normalize a failure text for quota judgement, shared by {@link finalize}'s blank-body path and
 * {@link classifyRacedProviderFailure}. Local request-dump lines and the retry-after hint name no
 * quota, so they are stripped first; `cause` is what remains. `blankUsageLimit` is the blank-body
 * quota decision: a blank 429/402 body is a usage limit on status alone, unless it named a retry
 * window — the stripped hint makes `cause !== withoutDump`, so such a body is a throttle, not a quota.
 */
function normalizeFailureBody(text: string, status: number | undefined): { cause: string; blankUsageLimit: boolean } {
	const withoutDump = stripRawHttpRequestDiagnostics(text);
	const cause = stripRetryAfterHint(withoutDump);
	return {
		cause,
		blankUsageLimit: cause === withoutDump && !cause.trim() && isUsageLimitOutcome(status, cause),
	};
}

/**
 * The provider's own classification of a failure a cancellation raced, for {@link outrankingProviderVerdict}.
 * Classify the full formatted failure, including a captured body beyond the thrown message's cap, as
 * the ordinary path does: one that cannot be formatted is classified from its own text. A blank 429/402
 * body is also a limit on status alone, as on {@link finalize}'s blank-body path, unless it names a retry
 * window — that is a throttle, which stays a plain cancellation. Never throws.
 */
async function classifyRacedProviderFailure(
	error: unknown,
	opts: FinalizeOptions,
	errorStatus: number | undefined,
	currentStatus: number | undefined,
): Promise<RacedProviderFailure> {
	let message: string;
	try {
		message = await formatMessage(error, opts);
	} catch {
		message = safeErrorText(error);
	}
	return {
		id: classifyProviderFailure(error, opts, errorStatus, currentStatus, message),
		blankUsageLimit:
			isUsageLimitStatus(currentStatus) && normalizeFailureBody(message, currentStatus).blankUsageLimit,
	};
}

/**
 * Build the complete error bundle for a provider catch block, replacing the
 * `stopReason` / `errorStatus` / `errorId` / `errorMessage` boilerplate.
 *
 * `stopReason` comes from the abort tracker (caller intent dominates) or, when
 * no tracker is supplied, the raw `signal.aborted`. The message is, in order, a
 * local abort reason (e.g. a first-event timeout), the reason the caller passed
 * to `abort()` (e.g. "Interrupted by user"), generic text for a bare caller
 * abort, or the formatted error. Caller-supplied reasons are classified from
 * their original value so attached flags survive even with empty display text.
 * A caller cancellation does not take a status from its label — or from a cause
 * that is the caller's own reason — but a structured status on the error or its
 * cause is kept. The provider's verdict on the failure the cancellation raced
 * takes the cancellation's place whenever replaying this model is no recovery for
 * it ({@link outrankingProviderVerdict}), so nothing replays, as a reasonless
 * cancellation, a model the provider ruled out, a credential it refused, or a
 * request it blocked. Classification, formatting, and header-inspection errors
 * fall back so the stream always settles.
 */
export async function finalize(error: unknown, opts: FinalizeOptions = {}): Promise<FinalizeResult> {
	const aborted = opts.abortTracker ? opts.abortTracker.wasCallerAbort() : opts.signal?.aborted === true;
	let callerReason: string | undefined;
	let callerError: unknown;
	let bareAbort = true;

	let message: string;
	try {
		const localReason = opts.abortTracker?.getLocalAbortReason();
		// The tracker keeps the caller's own signal, so the caller's reason and any
		// flags attached to it survive; providers without a tracker pass the signal.
		const callerSignal = opts.abortTracker ? opts.abortTracker.callerSignal : opts.signal;
		callerError = callerSignal?.reason;
		bareAbort = isBareAbortReason(callerError);
		callerReason = opts.abortTracker ? opts.abortTracker.getCallerAbortReason() : callerAbortReason(opts.signal);
		message =
			localReason?.message ?? callerReason ?? (aborted ? "Request was aborted" : await formatMessage(error, opts));
	} catch {
		message = aborted ? (callerReason ?? "Request was aborted") : safeErrorText(error);
	}
	// A label such as "Stopped after HTTP 404" is not a provider status. A status field on
	// the error or its cause still is, including when the provider wrapped it in an AbortError.
	const callerCancellation = aborted && isCallerCancellationError(error, callerError, callerReason, bareAbort);
	const errorStatus = safeStatus(error, callerCancellation);
	const currentStatus = errorStatus ?? opts.capturedErrorResponse?.status;

	// Judge only the cause: the retry hint and local request-dump lines after it name none, and stay.
	const { cause, blankUsageLimit } = normalizeFailureBody(message, currentStatus);
	if (!cause.trim()) {
		const description = describeBlankError(error, opts.provider, currentStatus, blankUsageLimit);
		message = `${description}${message.slice(cause.length)}`;
	}

	let id: number;
	if (aborted) {
		id = classifyCallerAbort(callerError, opts.api);
	} else {
		id = classifyProviderFailure(error, opts, errorStatus, currentStatus, message);
	}
	let finalId = blankUsageLimit ? addFlag(id, Flag.UsageLimit) : id;
	// A server or gateway that answered `x-should-retry: false` already ruled out
	// replaying this transient failure: spend the model's retry budget so turn
	// recovery walks the fallback chain instead (#22735). Usage limits stay with
	// credential rotation, which sends a different request. A throwing headers
	// accessor must not reject finalization: the stream still has to settle.
	if (!is(finalId, Flag.RetriesExhausted) && deniesRetryForId(finalId, error, opts)) {
		finalId = addFlag(finalId, Flag.RetriesExhausted);
	}
	if (aborted) {
		const verdict = outrankingProviderVerdict(
			await classifyRacedProviderFailure(error, opts, errorStatus, currentStatus),
			error,
			opts,
		);
		if (verdict !== undefined) finalId = verdict;
	}

	return {
		id: finalId,
		status: currentStatus,
		stopReason: aborted ? "aborted" : "error",
		message,
		modelScoped: safeModelScopedLimit(error),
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
		details.push(
			error instanceof Error
				? `${error.name} without a message`
				: typeof error === "string"
					? "blank string thrown"
					: `${String(error)} thrown`,
		);
	}
	return `${prefix} ${details.join(", ")}`;
}

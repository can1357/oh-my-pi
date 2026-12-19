/**
 * Replay-safe retries for provider streams.
 *
 * A provider attempt can be discarded only until meaningful assistant output is
 * emitted. Pre-output markers are buffered so transient transport failures and
 * benign empty completions can re-issue a fresh request without duplicating
 * content; the first text, thinking, image, or tool-call-delta event commits
 * the attempt and restores live streaming. `toolcall_start` and `toolcall_end`
 * markers alone do not commit — if the stream dies before any argument content
 * arrives, the buffered markers are discarded and the attempt retried.
 *
 * Empty-completion retries remain opt-in because a normal empty stop can be a
 * valid provider result. Transient-error retries use the shared provider error
 * classifier and are separately bounded by the caller's policy.
 */
import * as AIError from "../error";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	DiscardedAttemptReason,
	Model,
	StreamOptions,
} from "../types";
import { AssistantMessageEventStream } from "./event-stream";
import { notifyProviderRetry, waitForRetry } from "./retry-wait";

export const MAX_EMPTY_COMPLETION_RETRIES = 2;
export const EMPTY_COMPLETION_BASE_DELAY_MS = 500;

const NON_WHITESPACE_RE = /\S/;

/**
 * Whether a completed assistant message carries content worth delivering: an
 * image, tool call, or any non-whitespace text. An empty/whitespace-only message
 * — or one that only ever produced thinking — is the "empty response" failure.
 */
export function hasVisibleAssistantContent(message: AssistantMessage): boolean {
	for (const block of message.content) {
		if (block.type === "image") return true;
		if (block.type === "toolCall") return true;
		if (block.type === "text" && NON_WHITESPACE_RE.test(block.text)) return true;
	}
	return false;
}

/** A streamed event that delivers content worth committing the attempt for. `toolcall_start` and `toolcall_end` markers are excluded: they carry no argument data, so a stream that dies after the start but before any delta content should be retried rather than committed. A `toolcall_delta` with a non-empty delta string is what commits a tool call — string-arg hosts emit `{}` itself as a delta, so completed zero-argument calls commit on their args. Object-arg hosts merge `{}` delta-free (the flush is suppressed and both sweeps finalize through the same `finishToolCallBlock`), so a completed call there is event-identical to an unfilled one and bounded-retries instead. Committing on `toolcall_end` would also commit mid-args transport failures that today recover invisibly via retry. Safe either way: buffered output never reached the consumer and the tool never executed. */
function isMeaningfulCompletionEvent(event: AssistantMessageEvent): boolean {
	switch (event.type) {
		case "text_delta":
		case "thinking_delta":
		case "toolcall_delta":
			return event.delta.length > 0;
		case "text_end":
		case "thinking_end":
			return event.content.length > 0;
		case "image_end":
			return true;
		case "toolcall_start":
		case "toolcall_end":
			return false;
		default:
			return false;
	}
}

export interface StreamRetryOptions {
	signal?: AbortSignal;
	onProviderRetry?: StreamOptions["onProviderRetry"];
	providerRetryWait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
	acceptEmptyResponse?: boolean;
	onDiscardedAttempt?: (message: AssistantMessage, reason: DiscardedAttemptReason) => void;
}

/**
 * Error messages whose transient HTTP status (408, 429, 5xx) the transport
 * owned: it either spent its retry budget on it or declined to retry it
 * (`x-should-retry: false`, a zero-limit 429). A replay would multiply or
 * override that decision, so the provider marks them. In-band errors inside a
 * 200 stream are not marked and keep their one replay.
 */
export const transportExhaustedMessages = new WeakSet<AssistantMessage>();

/** Controls which replay-safe provider results may issue a fresh request. */
export interface ReplaySafeStreamRetryPolicy<O extends StreamRetryOptions = StreamRetryOptions> {
	/** Retry benign terminal stops that contain no visible output. */
	retryEmptyCompletion?: boolean | (() => boolean);
	/** Retry transient provider errors before output is committed. */
	retryProviderErrors?: boolean;
	/** Maximum transient provider-error retries; empty completions keep their shared fixed budget. */
	maxProviderErrorRetries?: number;
	/**
	 * Revise the request options after a pre-output provider error: return
	 * replacement options for exactly one extra attempt with zero delay, or
	 * `undefined` to surface the error. Never used twice.
	 */
	reviseOptionsAfterError?: (failed: AssistantMessage) => O | undefined;
}

class FinalizedProviderStreamError extends Error {
	readonly status?: number;
	readonly errorId?: number;

	constructor(message: string, status: number | undefined, errorId?: number) {
		super(message);
		this.name = "FinalizedProviderStreamError";
		this.status = status;
		this.errorId = errorId;
	}
}

/**
 * Re-issues a fresh provider request only while the current attempt remains
 * replay-safe. Buffered pre-output events from discarded attempts never reach
 * consumers.
 */
export function withReplaySafeStreamRetry<M extends Model<Api>, O extends StreamRetryOptions>(
	model: M,
	context: Context,
	options: O | undefined,
	attempt: (model: M, context: Context, options?: O) => AssistantMessageEventStream,
	policy: ReplaySafeStreamRetryPolicy<O>,
): AssistantMessageEventStream {
	const outer = new AssistantMessageEventStream();
	const signal = options?.signal;
	void (async () => {
		let emptyRetries = 0;
		let providerErrorRetries = 0;
		let revisedRetries = 0;
		let currentOptions = options;
		while (true) {
			const buffered: AssistantMessageEvent[] = [];
			let committed = options?.acceptEmptyResponse === true;
			let terminal: AssistantMessageEvent | undefined;
			const flush = (): void => {
				for (const event of buffered) outer.push(event);
				buffered.length = 0;
			};
			let inner: AssistantMessageEventStream;
			try {
				// The attempt factory can throw synchronously (e.g. a config error
				// raised before it creates its stream); surface it on the outer stream
				// rather than leaking an unhandled rejection that never settles.
				inner = attempt(model, context, currentOptions);
				for await (const event of inner) {
					if (event.type === "done" || event.type === "error") {
						terminal = event;
						break;
					}
					if (!committed && !isMeaningfulCompletionEvent(event)) {
						buffered.push(event);
						continue;
					}
					committed = true;
					flush();
					outer.push(event);
					if (outer.done) return;
				}
			} catch (error) {
				flush();
				outer.fail(error);
				return;
			}

			const completedMessage = terminal?.type === "done" ? terminal.message : undefined;
			const retryEmpty =
				(typeof policy.retryEmptyCompletion === "function"
					? policy.retryEmptyCompletion()
					: policy.retryEmptyCompletion === true) &&
				options?.acceptEmptyResponse !== true &&
				!committed &&
				completedMessage !== undefined &&
				completedMessage.stopReason === "stop" &&
				completedMessage.stopDetails?.type !== "pause_turn" &&
				completedMessage.stopDetails?.type !== "compaction" &&
				!completedMessage.errorMessage &&
				(completedMessage.usage?.output ?? 0) <= 1 &&
				!hasVisibleAssistantContent(completedMessage) &&
				emptyRetries < MAX_EMPTY_COMPLETION_RETRIES;
			const failedMessage = terminal?.type === "error" ? terminal.error : undefined;
			const retryProviderError =
				policy.retryProviderErrors === true &&
				!committed &&
				failedMessage?.stopReason === "error" &&
				failedMessage.errorMessage !== undefined &&
				providerErrorRetries < (policy.maxProviderErrorRetries ?? 0) &&
				!transportExhaustedMessages.has(failedMessage) &&
				AIError.isProviderRetryableError(
					new FinalizedProviderStreamError(
						failedMessage.errorMessage,
						failedMessage.errorStatus,
						failedMessage.errorId,
					),
				);
			const revisedOptions =
				!committed &&
				revisedRetries === 0 &&
				!signal?.aborted &&
				failedMessage?.stopReason === "error" &&
				failedMessage.errorMessage !== undefined &&
				!transportExhaustedMessages.has(failedMessage)
					? policy.reviseOptionsAfterError?.(failedMessage)
					: undefined;
			const retryRevised = revisedOptions !== undefined;

			let delayMs: number | undefined;
			if (retryEmpty) {
				delayMs = EMPTY_COMPLETION_BASE_DELAY_MS * 2 ** emptyRetries;
				emptyRetries++;
			} else if (retryRevised) {
				delayMs = 0;
				revisedRetries++;
			} else if (retryProviderError) {
				delayMs = EMPTY_COMPLETION_BASE_DELAY_MS * 2 ** providerErrorRetries;
				providerErrorRetries++;
			}

			if (delayMs !== undefined && !signal?.aborted) {
				notifyProviderRetry(
					options,
					model,
					retryEmpty
						? {
								attempt: emptyRetries,
								maxAttempts: MAX_EMPTY_COMPLETION_RETRIES + 1,
								reason: "empty completion",
								delayMs,
							}
						: retryRevised
							? {
									attempt: 1,
									maxAttempts: 2,
									status: failedMessage?.errorStatus,
									reason: failedMessage?.errorMessage,
									delayMs,
								}
							: {
									attempt: providerErrorRetries,
									maxAttempts: (policy.maxProviderErrorRetries ?? 0) + 1,
									status: failedMessage?.errorStatus,
									reason: failedMessage?.errorMessage,
									delayMs,
								},
				);
				try {
					await waitForRetry(options?.providerRetryWait, delayMs, signal);
				} catch (waitError) {
					flush();
					if (signal?.aborted) {
						if (terminal) outer.push(terminal);
					} else {
						outer.fail(waitError);
					}
					return;
				}
				// The discarded attempt reached the provider and may be billed; report it before replacing
				// it. One that carried no token and no billing frame (a bare 429 or 5xx) billed nothing.
				// Accounting never fails the request it accounts for.
				const discarded = retryEmpty ? completedMessage : failedMessage;
				try {
					if (discarded && ((discarded.usage?.totalTokens ?? 0) > 0 || discarded.usage?.aiu !== undefined))
						options?.onDiscardedAttempt?.(discarded, retryEmpty ? "empty-completion" : "provider-error");
				} catch {}
				if (retryRevised) currentOptions = revisedOptions;
				continue;
			}

			flush();
			if (terminal) {
				outer.push(terminal);
			} else if (!outer.done) {
				try {
					outer.end(await inner.result());
				} catch (error) {
					outer.fail(error);
				}
			}
			return;
		}
	})();
	return outer;
}

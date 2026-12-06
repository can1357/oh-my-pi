import { $env } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import type { LocalWorkSource } from "./event-stream";

const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 900_000;
const DEFAULT_STREAM_FIRST_EVENT_TIMEOUT_MS = 900_000;
/** Re-mint persistent race promises every N iterations (see hoisted-racer comment). */
const RACER_REMINT_INTERVAL = 1024;

function normalizeIdleTimeoutMs(value: string | undefined, fallback: number): number | undefined {
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	if (parsed <= 0) return undefined;
	return Math.trunc(parsed);
}

/**
 * Returns the idle timeout used for provider streaming transports.
 *
 * `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` is accepted as a backward-compatible alias.
 * Set `PI_STREAM_IDLE_TIMEOUT_MS=0` to disable the watchdog.
 *
 * Providers that legitimately stream much slower than the global default can pass
 * `fallbackMs` to widen the floor used when neither env var nor caller option is set.
 * Caller options still take precedence; env overrides still trump the fallback.
 */
export function getStreamIdleTimeoutMs(fallbackMs: number = DEFAULT_STREAM_IDLE_TIMEOUT_MS): number | undefined {
	return normalizeIdleTimeoutMs($env.PI_STREAM_IDLE_TIMEOUT_MS ?? $env.PI_OPENAI_STREAM_IDLE_TIMEOUT_MS, fallbackMs);
}

/**
 * Returns the idle timeout used for OpenAI-family streaming transports.
 *
 * `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` takes precedence over the generic
 * `PI_STREAM_IDLE_TIMEOUT_MS` because some deployments tune OpenAI-compatible
 * backends separately from Anthropic/Gemini-style transports.
 *
 * Set `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS=0` to disable the watchdog.
 */
export function getOpenAIStreamIdleTimeoutMs(fallbackMs: number = DEFAULT_STREAM_IDLE_TIMEOUT_MS): number | undefined {
	return normalizeIdleTimeoutMs($env.PI_OPENAI_STREAM_IDLE_TIMEOUT_MS ?? $env.PI_STREAM_IDLE_TIMEOUT_MS, fallbackMs);
}

/**
 * Returns the timeout used while waiting for the first stream event.
 * The first token can legitimately take longer than later inter-event gaps,
 * so the default never undershoots the steady-state idle timeout.
 *
 * Set `PI_STREAM_FIRST_EVENT_TIMEOUT_MS=0` to disable the watchdog.
 *
 * Providers whose first response can legitimately take longer (heavy reasoning,
 * slow cold-start proxies) can pass `fallbackMs` to widen the floor used when
 * neither env var nor caller option is set. Caller options still take precedence;
 * env overrides still trump the fallback.
 */
export function getStreamFirstEventTimeoutMs(
	idleTimeoutMs?: number,
	fallbackMs: number = DEFAULT_STREAM_FIRST_EVENT_TIMEOUT_MS,
): number | undefined {
	const fallback = idleTimeoutMs === undefined ? fallbackMs : Math.max(fallbackMs, idleTimeoutMs);
	return normalizeIdleTimeoutMs($env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS, fallback);
}

/**
 * Returns the first-event timeout used for OpenAI-family streaming transports.
 *
 * Precedence: explicit `PI_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS` (including a
 * `"0"` disable) wins outright. Otherwise the resolved idle (caller-supplied
 * `idleTimeoutMs` — which itself already encompasses per-call
 * `streamIdleTimeoutMs` or `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` resolved
 * upstream) floors the first-event budget so slow OpenAI-compatible servers
 * are not undercut by a shorter `PI_STREAM_FIRST_EVENT_TIMEOUT_MS` or the
 * global default during prompt processing. A zero per-provider fallback
 * disables the first-event watchdog unless an environment override is set.
 *
 * Returns `0` when an explicit env knob or per-provider fallback disables the
 * watchdog, preserving the sentinel through iterator timeout resolution.
 */
export function getOpenAIStreamFirstEventTimeoutMs(
	idleTimeoutMs?: number,
	fallbackMs: number = DEFAULT_STREAM_FIRST_EVENT_TIMEOUT_MS,
): number | undefined {
	const openAIFirstEventRaw = $env.PI_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS;
	if (openAIFirstEventRaw !== undefined) {
		return normalizeIdleTimeoutMs(openAIFirstEventRaw, fallbackMs) ?? 0;
	}
	const base = normalizeIdleTimeoutMs($env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS, fallbackMs);
	if (base === undefined || base <= 0) return 0;
	if (idleTimeoutMs === undefined || idleTimeoutMs <= 0) return base;
	return Math.max(base, idleTimeoutMs);
}

/**
 * Arms a clearable pre-response (time-to-first-byte) abort guard for a streaming
 * fetch, combined with the caller's signal.
 *
 * `AbortSignal.timeout(ms)` is an *absolute* wall-clock deadline: once handed to
 * `fetch` it keeps governing the request after the response headers arrive, so
 * it aborts an actively-streaming body the moment it fires — not just a stalled
 * pre-response request (issue #2422 regression: large `write` tool-call streams
 * died at the budget with `TimeoutError: The operation timed out.` despite
 * deltas actively flowing). This arms a `clearTimeout`-able timer instead;
 * callers MUST `clear()` as soon as the guarded transport attempt settles so
 * the body stream is left to the iterator-level idle watchdog.
 *
 * Retrying callers MUST arm a fresh guard for each transport attempt and keep
 * the retry loop's base signal reserved for caller cancellation. Reusing the
 * guard as the loop signal makes its timeout indistinguishable from cancellation.
 *
 * Returns the caller signal unchanged (and a no-op `clear`) when no positive
 * timeout is configured.
 */
export function armPreResponseTimeout(
	callerSignal: AbortSignal | undefined,
	timeoutMs: number | undefined,
): { signal: AbortSignal | undefined; clear: () => void } {
	if (timeoutMs === undefined || timeoutMs <= 0) return { signal: callerSignal, clear: () => {} };
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
	}, timeoutMs);
	timer.unref?.();
	const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
	return { signal, clear: () => clearTimeout(timer) };
}

export interface IdleTimeoutIteratorOptions {
	idleTimeoutMs?: number;
	firstItemTimeoutMs?: number;
	errorMessage: string;
	firstItemErrorMessage?: string;
	onIdle?: () => void;
	onFirstItemTimeout?: () => void;
	/**
	 * Optional semantic-progress predicate. Non-progress items are still yielded,
	 * but they do not reset the idle deadline. This prevents provider
	 * keepalive/no-op events from keeping a stalled tool call alive forever.
	 */
	isProgressItem?: (item: unknown) => boolean;
	/**
	 * Consumer-side local work in flight for the stream: the provider transport
	 * is waiting on a server-requested local tool bridge (e.g. the Cursor exec
	 * channel) before anything can flow upstream again. While work is pending,
	 * an expired idle / first-item deadline slides forward instead of aborting —
	 * the silence is ours, not a provider stall. The provider cannot respond
	 * before it receives the local result, so both deadlines are measured from
	 * no earlier than `localWorkSettledAt`: a tool that finishes just before the
	 * deadline gets a full budget, and a provider that stalls afterwards is
	 * still caught.
	 */
	localWork?: LocalWorkSource;
	/**
	 * Cancel iteration as soon as this signal aborts. Required for caller-driven
	 * cancellation (ESC) when the underlying transport does not surface signal
	 * aborts to the iterator (HTTP/2 proxies, native sockets, mocked fetch).
	 * Without this, the consumer sleeps on iterator.next() until the idle/first
	 * -event watchdog fires — observable as the issue #912 "Working… forever"
	 * symptom on the github-copilot provider.
	 */
	abortSignal?: AbortSignal;
}

/**
 * Yields items from an async iterable while enforcing a maximum idle gap between items.
 *
 * The first item may use a shorter timeout so stuck requests can be aborted and retried
 * before any user-visible content has streamed.
 */
export async function* iterateWithIdleTimeout<T>(
	iterable: AsyncIterable<T>,
	options: IdleTimeoutIteratorOptions,
): AsyncGenerator<T> {
	const firstItemTimeoutMs = options.firstItemTimeoutMs ?? options.idleTimeoutMs;
	let firstItemDeadlineMs =
		firstItemTimeoutMs !== undefined && firstItemTimeoutMs > 0 ? Date.now() + firstItemTimeoutMs : undefined;
	const abortSignal = options.abortSignal;
	const iterator = iterable[Symbol.asyncIterator]();
	let iteratorClosed = false;

	const closeIterator = (): void => {
		if (iteratorClosed) return;
		iteratorClosed = true;
		const returnPromise = iterator.return?.();
		if (returnPromise) {
			void returnPromise.catch(() => {});
		}
	};

	if (abortSignal?.aborted) {
		closeIterator();
		throw abortReason(abortSignal);
	}

	const withRacy = <T>(promise: Promise<T>) =>
		promise.then(
			result => ({ kind: "next" as const, result }),
			error => ({ kind: "error" as const, error }),
		);

	let awaitingFirstItem = true;
	const markFirstItemReceived = () => {
		awaitingFirstItem = false;
	};
	const isProgressItem = (item: T): boolean => {
		if (!options.isProgressItem) return true;
		try {
			return options.isProgressItem(item);
		} catch {
			return true;
		}
	};
	let lastProgressAt = Date.now();

	const hasPendingLocalWork = (): boolean => options.localWork?.hasPendingLocalWork ?? false;
	const localWorkSettledAt = (): number => options.localWork?.localWorkSettledAt ?? 0;
	// Local work means the current gap is attributable to the consumer side,
	// not the provider: slide the active deadline a full budget past now
	// instead of aborting. Completion restarts the budget via
	// `localWorkSettledAt`, so a provider that stalls afterwards is still caught.
	const extendDeadlineForLocalWork = (): void => {
		if (awaitingFirstItem) {
			if (firstItemDeadlineMs !== undefined && firstItemTimeoutMs !== undefined) {
				firstItemDeadlineMs = Date.now() + firstItemTimeoutMs;
			}
		} else {
			lastProgressAt = Date.now();
		}
	};
	// Deadlines as seen by the provider: never earlier than a full budget after
	// the last local tool result became available to send upstream.
	const firstItemDeadline = (): number | undefined => {
		if (firstItemDeadlineMs === undefined || firstItemTimeoutMs === undefined) return firstItemDeadlineMs;
		const settledAt = localWorkSettledAt();
		return settledAt > 0 ? Math.max(firstItemDeadlineMs, settledAt + firstItemTimeoutMs) : firstItemDeadlineMs;
	};

	const noTimeoutEnforced =
		(firstItemTimeoutMs === undefined || firstItemTimeoutMs <= 0) &&
		(options.idleTimeoutMs === undefined || options.idleTimeoutMs <= 0);

	// Persistent racers, hoisted out of the per-item loop. The abort promise can
	// only ever resolve once (abort latches), and a timeout resolution always
	// precedes a throw — so neither needs per-item re-creation. This keeps the
	// token hot path free of timer create/destroy and listener churn.
	//
	// Each Promise.race() call still attaches a reaction record to every pending
	// racer, and those records live until the racer settles — so a never-firing
	// abort/timeout promise would accumulate one record per streamed item for
	// the stream's whole life. The loop re-mints both promises every
	// RACER_REMINT_INTERVAL iterations to keep that retention bounded; the
	// listener and timer callbacks resolve through late-bound variables so a
	// re-mint never strands them.
	let abortPromise: Promise<{ kind: "abort" }> | undefined;
	let abortListener: (() => void) | undefined;
	let resolveAbort: ((value: { kind: "abort" }) => void) | undefined;
	if (abortSignal) {
		const { promise, resolve } = Promise.withResolvers<{ kind: "abort" }>();
		resolveAbort = resolve;
		abortListener = () => resolveAbort?.({ kind: "abort" });
		abortSignal.addEventListener("abort", abortListener, { once: true });
		abortPromise = promise;
	}

	let timeoutPromise: Promise<{ kind: "timeout" }> | undefined;
	let resolveTimeout: ((value: { kind: "timeout" }) => void) | undefined;
	let timeoutFired = false;
	let timer: NodeJS.Timeout | undefined;
	let timerFireAtMs = Infinity;

	const currentDeadlineMs = (): number | undefined => {
		if (awaitingFirstItem) return firstItemDeadline();
		if (options.idleTimeoutMs !== undefined && options.idleTimeoutMs > 0) {
			return Math.max(lastProgressAt, localWorkSettledAt()) + options.idleTimeoutMs;
		}
		return undefined;
	};
	const onTimerFire = (): void => {
		timer = undefined;
		timerFireAtMs = Infinity;
		const deadlineMs = currentDeadlineMs();
		if (deadlineMs === undefined) return;
		const remainingMs = deadlineMs - Date.now();
		if (remainingMs > 0) {
			// Progress moved the deadline since this timer was armed — re-arm for
			// the remainder. One stale wake per idle period, not one per item.
			timerFireAtMs = deadlineMs;
			timer = setTimeout(onTimerFire, remainingMs);
			return;
		}
		timeoutFired = true;
		resolveTimeout?.({ kind: "timeout" });
	};
	const armTimer = (deadlineMs: number): void => {
		if (timeoutPromise === undefined || timeoutFired) {
			// A fired-but-unconsumed resolution (the item won the same race) is
			// stale — racing it again would fake a timeout, so mint a fresh one.
			const { promise, resolve } = Promise.withResolvers<{ kind: "timeout" }>();
			timeoutPromise = promise;
			resolveTimeout = resolve;
			timeoutFired = false;
		}
		if (timer !== undefined) {
			// An armed timer firing at or before the new deadline re-arms itself.
			if (timerFireAtMs <= deadlineMs) return;
			clearTimeout(timer);
		}
		timerFireAtMs = deadlineMs;
		timer = setTimeout(onTimerFire, Math.max(0, deadlineMs - Date.now()));
	};

	// The in-flight iterator.next() promise, persisted across loop iterations:
	// a deadline extension for pending local work loops without consuming it,
	// and issuing a second next() while one is outstanding would drop an item.
	let pendingNext:
		| Promise<{ kind: "next"; result: IteratorResult<T> } | { kind: "error"; error: unknown }>
		| undefined;
	try {
		let raceCount = 0;
		while (true) {
			if (++raceCount % RACER_REMINT_INTERVAL === 0) {
				if (abortPromise !== undefined && !abortSignal!.aborted) {
					const { promise, resolve } = Promise.withResolvers<{ kind: "abort" }>();
					resolveAbort = resolve;
					abortPromise = promise;
				}
				if (timeoutPromise !== undefined && !timeoutFired) {
					const { promise, resolve } = Promise.withResolvers<{ kind: "timeout" }>();
					resolveTimeout = resolve;
					timeoutPromise = promise;
				}
			}
			let activeTimeoutMs: number | undefined;
			if (awaitingFirstItem) {
				const deadlineMs = firstItemDeadline();
				if (deadlineMs !== undefined) {
					activeTimeoutMs = deadlineMs - Date.now();
					if (activeTimeoutMs <= 0) {
						if (!hasPendingLocalWork()) {
							options.onFirstItemTimeout?.();
							closeIterator();
							throw new AIError.StreamTimeoutError(options.firstItemErrorMessage ?? options.errorMessage);
						}
						extendDeadlineForLocalWork();
						activeTimeoutMs = firstItemDeadline()! - Date.now();
					}
				}
			} else if (options.idleTimeoutMs !== undefined && options.idleTimeoutMs > 0) {
				activeTimeoutMs = options.idleTimeoutMs - (Date.now() - Math.max(lastProgressAt, localWorkSettledAt()));
				if (activeTimeoutMs <= 0) {
					if (!hasPendingLocalWork()) {
						options.onIdle?.();
						closeIterator();
						throw new AIError.StreamTimeoutError(options.errorMessage);
					}
					extendDeadlineForLocalWork();
					activeTimeoutMs = options.idleTimeoutMs;
				}
			}

			pendingNext ??= withRacy(iterator.next());

			const racers: Array<
				Promise<
					| { kind: "next"; result: IteratorResult<T> }
					| { kind: "error"; error: unknown }
					| { kind: "timeout" }
					| { kind: "abort" }
				>
			> = [pendingNext];

			const enforceTimeout = !noTimeoutEnforced && activeTimeoutMs !== undefined && activeTimeoutMs > 0;
			if (enforceTimeout) {
				armTimer(Date.now() + activeTimeoutMs!);
				racers.push(timeoutPromise!);
			}
			if (abortPromise) {
				racers.push(abortPromise);
			}

			// Tracks whether this iteration handed an item to the consumer and resumed
			// normally. Any other exit — internal throw, `done` return, or the consumer
			// abandoning us via `.return()`/`.throw()` at the `yield` below — must close
			// the upstream iterator so the underlying SSE body / SDK stream (and its
			// socket) is released instead of being left suspended.
			let continuing = false;
			try {
				const outcome = await Promise.race(racers);
				if (outcome.kind === "next" || outcome.kind === "error") {
					pendingNext = undefined;
				}
				if (outcome.kind === "abort") {
					closeIterator();
					throw abortReason(abortSignal!);
				}
				if (outcome.kind === "timeout") {
					if (hasPendingLocalWork()) {
						// A local tool is still running; the provider cannot make
						// progress until we hand its result back. Keep waiting.
						extendDeadlineForLocalWork();
						continuing = true;
						continue;
					}
					if (!awaitingFirstItem) {
						options.onIdle?.();
					} else {
						options.onFirstItemTimeout?.();
					}
					closeIterator();
					throw new AIError.StreamTimeoutError(
						!awaitingFirstItem ? options.errorMessage : (options.firstItemErrorMessage ?? options.errorMessage),
					);
				}
				if (outcome.kind === "error") {
					throw outcome.error;
				}
				if (outcome.result.done) {
					markFirstItemReceived();
					return;
				}
				const item = outcome.result.value;
				// Non-progress items (e.g. provider keepalives, synthetic `start` events that
				// arrive before the model has produced any tokens) MUST NOT flip us out of
				// `awaitingFirstItem`. Otherwise the next iteration switches from the (longer)
				// first-item watchdog to the (shorter) idle watchdog while we're still waiting
				// on the model's first real output.
				if (isProgressItem(item)) {
					markFirstItemReceived();
					lastProgressAt = Date.now();
				}
				yield item;
				continuing = true;
			} finally {
				if (!continuing) closeIterator();
			}
		}
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		// Settle the persistent racers so the final Promise.race releases them.
		resolveTimeout?.({ kind: "timeout" });
		if (abortListener && abortSignal) {
			abortSignal.removeEventListener("abort", abortListener);
		}
		resolveAbort?.({ kind: "abort" });
	}
}

let backgroundTerminalDrainEnabled = false;

/**
 * Lets {@link iterateWithTerminalGrace} keep reading a finished source in the
 * background past its grace window, up to the caller's `drainMs`, so a server
 * still sending its tail sees it read instead of a disconnect. Off by default:
 * an open HTTP response keeps the process alive, so a script that awaits its
 * result and then exits naturally would otherwise wait on a host that never
 * closes. Enable it only in hosts that outlive their requests or exit
 * explicitly.
 */
export function configureBackgroundTerminalDrain(enabled: boolean): void {
	backgroundTerminalDrainEnabled = enabled;
}

export interface TerminalGraceIteratorOptions {
	/**
	 * Epoch-ms timestamp at which the consumer observed a logically terminal
	 * item (e.g. a chat-completions chunk carrying `finish_reason`), or
	 * `undefined` while the stream is still mid-response. Read before every
	 * pull, so the consumer can flip it between yields.
	 */
	finishedAtMs: () => number | undefined;
	/**
	 * Post-terminal budget: how long after `finishedAtMs()` to keep draining
	 * trailing items (e.g. a usage-only chunk or the `[DONE]` sentinel) before
	 * ending the iteration cleanly. The deadline is fixed at
	 * `finishedAtMs() + graceMs`; trailing items do not extend it, so
	 * keepalive-only servers cannot hold the stream open.
	 */
	graceMs: number;
	/**
	 * Post-terminal budget for reading the source in the background once the
	 * consumer is done with it: it stopped early, or its grace window closed
	 * mid-read. Until `finishedAtMs() + drainMs` the source keeps draining to
	 * `[DONE]`/EOF, so a server still sending its tail sees it read rather than
	 * a disconnect. Applies only once {@link configureBackgroundTerminalDrain}
	 * enabled background drains, and never with `awaitDrainOnReturn`, since the
	 * consumer waits for that drain; otherwise the drain ends within `graceMs`.
	 */
	drainMs?: number;
	/**
	 * Invoked when draining stops with the source still open. Use it to abort
	 * the underlying request: the source generator is typically parked
	 * mid-`next()` (not at a yield), so a queued `.return()` alone cannot reach
	 * the transport until that pending read settles.
	 */
	onGraceEnd?: () => void;
	/**
	 * Wait for the bounded drain when the consumer returns early. Capped
	 * requests must not release their in-flight permit while the transport
	 * still owns a live connection.
	 */
	awaitDrainOnReturn?: boolean;
}

/**
 * Yields items from an async iterable until the consumer marks the stream
 * logically finished AND the source stays silent past a short grace window.
 *
 * Misbehaving OpenAI-compatible servers deliver the terminal chunk but never
 * send `[DONE]` nor close the connection; without this guard the consumer
 * hangs on `iterator.next()` until the idle watchdog converts an
 * already-successful turn into a timeout error. Grace expiry is a clean end
 * of iteration, never an error.
 *
 * Once the consumer is done after `finishedAtMs()` is set — it stopped early
 * (`break`), or the grace window closed mid-read — the source keeps draining
 * until `[DONE]`/EOF or the drain deadline (see `drainMs`). Without
 * `awaitDrainOnReturn`, the consumer is not held up; capped requests await
 * the drain before completing and releasing their in-flight permit.
 */
export async function* iterateWithTerminalGrace<T>(
	iterable: AsyncIterable<T>,
	options: TerminalGraceIteratorOptions,
): AsyncGenerator<T> {
	const iterator = iterable[Symbol.asyncIterator]();
	const drainWindowMs =
		backgroundTerminalDrainEnabled && !options.awaitDrainOnReturn
			? (options.drainMs ?? options.graceMs)
			: options.graceMs;
	// Set while suspended at `yield`, where the consumer may stop early, and when
	// the grace window closes mid-read with drain time left (`pendingRead` is that
	// read): `finally` then drains the source instead of releasing it outright.
	let drainOnExit = false;
	let pendingRead: Promise<IteratorResult<T, unknown>> | undefined;
	try {
		while (true) {
			const finishedAtMs = options.finishedAtMs();
			let result: IteratorResult<T, unknown>;
			if (finishedAtMs === undefined) {
				result = await iterator.next();
			} else {
				const pull = await pullBefore(iterator, finishedAtMs + options.graceMs);
				if (pull.expired) {
					if (drainWindowMs > options.graceMs) {
						drainOnExit = true;
						pendingRead = pull.pending;
					} else {
						abandonRead(pull.pending, options);
					}
					return;
				}
				result = pull.result;
			}
			if (result.done) return;
			drainOnExit = true;
			yield result.value;
			drainOnExit = false;
		}
	} finally {
		const finishedAtMs = options.finishedAtMs();
		if (drainOnExit && finishedAtMs !== undefined) {
			const drained = drainUntil(iterator, finishedAtMs + drainWindowMs, options, pendingRead);
			if (options.awaitDrainOnReturn) await drained;
			else void drained;
		} else {
			releaseIterator(iterator);
		}
	}
}

/** A pull raced against a deadline: the settled read, or expiry with the read it left in flight. */
type DeadlinePull<T> =
	| { expired: false; result: IteratorResult<T, unknown> }
	| { expired: true; pending: Promise<IteratorResult<T, unknown>> | undefined };

/** Settles `pending` (a read already in flight) or pulls the next item, unless `deadlineMs` passes first. */
async function pullBefore<T>(
	iterator: AsyncIterator<T>,
	deadlineMs: number,
	pending?: Promise<IteratorResult<T, unknown>>,
): Promise<DeadlinePull<T>> {
	const remainingMs = deadlineMs - Date.now();
	if (remainingMs <= 0) return { expired: true, pending };
	const next = pending ?? iterator.next();
	const timeout = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => timeout.resolve("timeout"), remainingMs);
	try {
		const outcome = await Promise.race([next, timeout.promise]);
		return outcome === "timeout" ? { expired: true, pending: next } : { expired: false, result: outcome };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Discards the source's trailing items, starting with `pending` when a read is
 * already in flight, until it ends or `deadlineMs` passes, then releases it.
 * Failures are swallowed: the consumer already accepted the response.
 */
async function drainUntil<T>(
	iterator: AsyncIterator<T>,
	deadlineMs: number,
	options: TerminalGraceIteratorOptions,
	pending: Promise<IteratorResult<T, unknown>> | undefined,
): Promise<void> {
	try {
		while (true) {
			const pull = await pullBefore(iterator, deadlineMs, pending);
			pending = undefined;
			if (pull.expired) {
				abandonRead(pull.pending, options);
				return;
			}
			if (pull.result.done) return;
		}
	} catch {
		// Transport errors after the consumer finished cannot change its result.
	} finally {
		releaseIterator(iterator);
	}
}

/**
 * Gives up on a source still open at its deadline: `onGraceEnd` aborts the
 * transport, and the abandoned read — which then settles, likely rejecting —
 * is marked handled so it cannot surface as an unhandled rejection.
 */
function abandonRead<T>(
	pending: Promise<IteratorResult<T, unknown>> | undefined,
	options: TerminalGraceIteratorOptions,
): void {
	pending?.catch(() => {});
	options.onGraceEnd?.();
}

function releaseIterator<T>(iterator: AsyncIterator<T>): void {
	const returnPromise = iterator.return?.();
	if (returnPromise) {
		void Promise.resolve(returnPromise).catch(() => {});
	}
}

function abortReason(signal: AbortSignal): Error {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	if (typeof reason === "string") return new AIError.AbortError(reason);
	return new AIError.AbortError();
}

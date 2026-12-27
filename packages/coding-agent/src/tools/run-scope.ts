import { AsyncLocalStorage } from "node:async_hooks";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { isThenable } from "../utils/ipc";
import { throwIfAborted } from "./tool-errors";
import { ToolError } from "./tool-errors";

const browserRunRejections = new WeakMap<object, object>();

/** Associates a browser operation failure with its owning evaluated run. */
export function markBrowserRunRejection<T>(reason: T, owner: object): T {
	if (reason !== null && (typeof reason === "object" || typeof reason === "function")) {
		browserRunRejections.set(reason, owner);
	}
	return reason;
}

/** Returns whether a rejection was marked for the specified evaluated run. */
export function isBrowserRunRejection(reason: unknown, owner: object): boolean {
	return (
		reason !== null &&
		(typeof reason === "object" || typeof reason === "function") &&
		browserRunRejections.get(reason) === owner
	);
}

/**
 * Returns whether a rejection belongs to the marked browser run or its evaluated source file.
 * Callers ask only while the run is active. A non-`Error` value has no stack to attribute, and
 * library code rejects with `Error`s, so the active run claims it; left unclaimed, it would kill
 * the tab worker or the host process.
 */
export function isBrowserRunOwnedRejection(reason: unknown, owner: object, filename: string): boolean {
	if (isBrowserRunRejection(reason, owner)) return true;
	if (!(reason instanceof Error)) return true;
	return typeof reason.stack === "string" && reason.stack.includes(filename);
}

type FloatingRejectionHandler = (reason: unknown) => void;

interface ObservedPromiseState {
	handled: boolean;
	userContinuationFailed: boolean;
}

const observedBrowserPromises = new WeakMap<Promise<unknown>, ObservedPromiseState>();
// Thenable facade handles (`desktop.ref("e5")`) settle through an observed promise once awaited;
// combinators treat them as observed inputs, like the promises themselves.
const observedBrowserThenables = new WeakSet<object>();
const observedPromiseConstructor = { [Symbol.species]: Promise };

type PromiseCombinatorName = "all" | "race" | "allSettled" | "any";
type PromiseCombinator = (this: PromiseConstructor, values: Iterable<unknown>) => Promise<unknown>;

interface PromiseCombinatorTrackingContext {
	owner: object;
	onFloatingRejection: FloatingRejectionHandler;
	promise: PromiseConstructor;
}

const PROMISE_COMBINATORS: readonly PromiseCombinatorName[] = ["all", "race", "allSettled", "any"];
const NativePromise = Promise;
const nativePromiseCombinators: Record<PromiseCombinatorName, PromiseCombinator> = {
	all: Promise.all,
	race: Promise.race,
	allSettled: Promise.allSettled,
	any: Promise.any,
};
const promiseCombinatorTracking = new AsyncLocalStorage<PromiseCombinatorTrackingContext>();
let previousPromiseDescriptor: PropertyDescriptor | undefined;
let promiseCombinatorTrackingScopes = 0;

/**
 * Observes native promise-combinator results derived from browser promises for
 * the duration of one evaluated run. Native `await` remains unchanged; dropped
 * user continuations from `Promise.all` and `Promise.race` are routed to the
 * owning run.
 */
export async function withBrowserPromiseCombinatorTracking<T>(
	owner: object,
	onFloatingRejection: FloatingRejectionHandler,
	run: () => Promise<T>,
): Promise<T> {
	installPromiseCombinatorTracking();
	try {
		const scope = { owner, onFloatingRejection, promise: createTrackedPromiseConstructor() };
		return await promiseCombinatorTracking.run(scope, run);
	} finally {
		restorePromiseCombinatorTracking();
	}
}

function installPromiseCombinatorTracking(): void {
	if (promiseCombinatorTrackingScopes > 0) {
		promiseCombinatorTrackingScopes++;
		return;
	}
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Promise");
	if (!descriptor) throw new Error("Global Promise descriptor is unavailable");
	// Only evaluated browser code gets the tracking constructor. A sibling model request
	// must still recognize the intrinsic promise returned by an async stream factory.
	Object.defineProperty(globalThis, "Promise", {
		configurable: descriptor.configurable,
		enumerable: descriptor.enumerable,
		get() {
			const scope = promiseCombinatorTracking.getStore();
			return scope ? scope.promise : descriptor.value;
		},
		set(this: unknown, value: PromiseConstructor) {
			// JavaScriptCore calls this setter without a receiver for a bare `Promise = …` and with the global for
			// `globalThis.Promise = …`. Any other receiver inherits from the global, and the data property this
			// accessor stands in for would have given that object its own `Promise`.
			if (this !== undefined && this !== globalThis) {
				Object.defineProperty(this, "Promise", { value, writable: true, enumerable: true, configurable: true });
				return;
			}
			const scope = promiseCombinatorTracking.getStore();
			if (scope) scope.promise = value;
			else descriptor.value = value;
		},
	});
	previousPromiseDescriptor = descriptor;
	promiseCombinatorTrackingScopes = 1;
}

function restorePromiseCombinatorTracking(): void {
	if (promiseCombinatorTrackingScopes > 1) {
		promiseCombinatorTrackingScopes--;
		return;
	}
	const descriptor = previousPromiseDescriptor;
	try {
		if (!descriptor) throw new Error("Global Promise tracking scope is not installed");
		Object.defineProperty(globalThis, "Promise", descriptor);
	} finally {
		previousPromiseDescriptor = undefined;
		promiseCombinatorTrackingScopes = 0;
	}
}

function createTrackedPromiseConstructor(): PromiseConstructor {
	class TrackedPromise<T> extends NativePromise<T> {
		static override [Symbol.hasInstance](value: unknown): boolean {
			return this === TrackedPromise ? value instanceof NativePromise : super[Symbol.hasInstance](value);
		}
	}
	for (const name of PROMISE_COMBINATORS) {
		const original = nativePromiseCombinators[name];
		Object.defineProperty(TrackedPromise, name, {
			configurable: true,
			writable: true,
			value(this: PromiseConstructor, values: Iterable<unknown>): Promise<unknown> {
				let hasObservedInput = false;
				const result = Reflect.apply(original, this, [
					tapObservedBrowserPromises(values, () => {
						hasObservedInput = true;
					}),
				]) as Promise<unknown>;
				const context = promiseCombinatorTracking.getStore();
				return hasObservedInput && context
					? observeBrowserRunPromise(result, context.owner, context.onFloatingRejection)
					: result;
			},
		});
	}
	return TrackedPromise;
}

function* tapObservedBrowserPromises(
	values: Iterable<unknown>,
	onObserved: () => void,
): Generator<unknown, void, undefined> {
	for (const value of values) {
		if (
			observedBrowserPromises.has(value as Promise<unknown>) ||
			(typeof value === "object" && value !== null && observedBrowserThenables.has(value))
		) {
			onObserved();
		}
		yield value;
	}
}

/**
 * Observes every explicit continuation of a browser promise without replacing
 * the native promise. Browser failures remain contained; an unhandled error
 * created by user continuation code is reported to the owning run.
 */
export function observeBrowserRunPromise<T>(
	promise: Promise<T>,
	owner: object,
	onFloatingRejection: FloatingRejectionHandler,
): Promise<T> {
	return observeBrowserRunPromiseWithState(promise, owner, onFloatingRejection, {
		handled: false,
		userContinuationFailed: false,
	});
}

function observeBrowserRunPromiseWithState<T>(
	promise: Promise<T>,
	owner: object,
	onFloatingRejection: FloatingRejectionHandler,
	state: ObservedPromiseState,
): Promise<T> {
	if (observedBrowserPromises.has(promise)) return promise;
	observedBrowserPromises.set(promise, state);
	const originalThen = promise.then.bind(promise);
	const originalFinally = promise.finally.bind(promise);
	void originalThen(undefined, reason => {
		setTimeout(() => {
			if (!state.handled && (state.userContinuationFailed || !isBrowserRunRejection(reason, owner))) {
				onFloatingRejection(reason);
			}
		}, 0);
	});
	Object.defineProperties(promise, {
		constructor: { configurable: true, value: observedPromiseConstructor },
		// oxlint-disable-next-line unicorn/no-thenable -- native Promise continuations must remain thenable.
		then: {
			configurable: true,
			value: <R1 = T, R2 = never>(
				onFulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
				onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
			): Promise<R1 | R2> => {
				state.handled = true;
				const childState = createContinuationState();
				return observeBrowserRunPromiseWithState(
					originalThen(
						recordContinuationFailure(onFulfilled, childState),
						recordContinuationFailure(onRejected, childState),
					),
					owner,
					onFloatingRejection,
					childState,
				);
			},
		},
		catch: {
			configurable: true,
			value: <R = never>(onRejected?: ((reason: unknown) => R | PromiseLike<R>) | null): Promise<T | R> => {
				state.handled = true;
				const childState = createContinuationState();
				return observeBrowserRunPromiseWithState(
					originalThen(undefined, recordContinuationFailure(onRejected, childState)),
					owner,
					onFloatingRejection,
					childState,
				);
			},
		},
		finally: {
			configurable: true,
			value: (onFinally?: (() => void) | null): Promise<T> => {
				state.handled = true;
				const childState = createContinuationState();
				return observeBrowserRunPromiseWithState(
					originalFinally(recordContinuationFailure(onFinally, childState)),
					owner,
					onFloatingRejection,
					childState,
				);
			},
		},
	});
	return promise;
}

function createContinuationState(): ObservedPromiseState {
	return { handled: false, userContinuationFailed: false };
}

function recordContinuationFailure<TArgs extends unknown[], R>(
	continuation: ((...args: TArgs) => R | PromiseLike<R>) | null | undefined,
	state: ObservedPromiseState,
): ((...args: TArgs) => R | PromiseLike<R>) | null | undefined {
	if (!continuation) return continuation;
	return (...args) => {
		try {
			const result = continuation(...args);
			if (!isThenable(result)) return result;
			return Promise.resolve(result).catch(reason => {
				state.userContinuationFailed = true;
				throw reason;
			}) as PromiseLike<R>;
		} catch (reason) {
			state.userContinuationFailed = true;
			throw reason;
		}
	};
}

function trackBrowserRunPromise<T>(
	promise: Promise<T>,
	owner?: object,
	onFloatingRejection?: FloatingRejectionHandler,
): Promise<T> {
	if (!owner) return markHandled(promise);
	const tracked = promise.catch(error => {
		throw markBrowserRunRejection(error, owner);
	});
	return onFloatingRejection ? observeBrowserRunPromise(tracked, owner, onFloatingRejection) : tracked;
}

/**
 * Installs worker-realm rejection routing. Consumed browser-run failures stay in
 * the worker; unrelated failures retain the default fatal worker behavior.
 */
export function installBrowserWorkerRejectionGuard(consume: (reason: unknown) => boolean): () => void {
	const onRejection = (reason: unknown): void => {
		if (postmortem.isExpectedCleanupError(reason) || consume(reason)) return;
		setTimeout(() => {
			throw reason;
		}, 0);
	};
	process.on("unhandledRejection", onRejection);
	return () => process.off("unhandledRejection", onRejection);
}

/**
 * Marks a run-scoped promise as observed without changing its behavior for awaited callers.
 *
 * Run teardown aborts can reject promises created for evaluated code after user code
 * has stopped observing them (for example fire-and-forget `wait()`/facade calls). In 16.3.0
 * those zero-consumer rejections reached the process-level `unhandledRejection` handler and
 * killed every subagent sharing the process (issues #4499/#4672). Attaching a no-op rejection
 * handler at creation makes the promise observed while returning the original promise so callers
 * that do await it still receive the rejection.
 */
export function markHandled<T>(promise: Promise<T>): Promise<T> {
	void promise.catch(() => undefined);
	return promise;
}

/** Headroom subtracted from the cell budget so an in-run deadline fires before the opaque whole-cell timeout. */
export const CELL_BUDGET_SLACK_MS = 1_000;

/** Default poll deadline for `wait(predicate)` before clamping to the cell budget. */
export const DEFAULT_PREDICATE_TIMEOUT_MS = 30_000;

/** Options for the predicate form of the run-scoped `wait()` helper. */
export interface WaitPredicateOptions {
	/** Max time to poll before failing, in ms (default 30s, clamped to the cell budget). */
	timeout?: number;
	/** Poll interval in ms (default 100, floor 10). */
	interval?: number;
	/** What the predicate waits for, named in the timeout error. */
	label?: string;
}

/**
 * Effective `wait(predicate)` deadline for a given cell budget. Always strictly below
 * the cell budget so the named `wait(predicate) timed out` error wins the race against
 * the opaque whole-cell execution timeout. `0`/`Infinity` ("disable") map to the largest
 * bounded deadline; negative/NaN garbage falls back to the default.
 */
export function resolvePredicateTimeout(cellTimeoutMs: number, explicit?: number): number {
	const budgetBound = Math.max(1, cellTimeoutMs - CELL_BUDGET_SLACK_MS);
	if (explicit === 0 || explicit === Number.POSITIVE_INFINITY) return budgetBound;
	if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) return Math.min(explicit, budgetBound);
	return Math.min(DEFAULT_PREDICATE_TIMEOUT_MS, budgetBound);
}

/**
 * Run-scoped `wait()` helper for evaluated code (browser and computer workers), honoring
 * the owning run's cancellation signal.
 *
 * - `wait(ms)` sleeps for `ms` milliseconds.
 * - `wait(fn, { timeout?, interval? })` polls `fn` (sync or async) until it returns a
 *   truthy value and resolves with that value; throws a named `ToolError` on timeout
 *   instead of stalling into the whole-cell deadline. Predicate errors propagate.
 */
export function waitForRun(
	msOrPredicate: number | (() => unknown),
	signal: AbortSignal,
	opts?: WaitPredicateOptions,
): Promise<unknown> {
	const promise = (async (): Promise<unknown> => {
		throwIfAborted(signal);
		if (typeof msOrPredicate === "number") {
			await untilAborted(signal, async () => await Bun.sleep(msOrPredicate));
			throwIfAborted(signal);
			return undefined;
		}
		if (typeof msOrPredicate !== "function") {
			throw new ToolError("wait(...) expects milliseconds (number) or a predicate function to poll");
		}
		const timeout =
			opts?.timeout !== undefined && Number.isFinite(opts.timeout) && opts.timeout > 0
				? opts.timeout
				: DEFAULT_PREDICATE_TIMEOUT_MS;
		const interval = Math.max(opts?.interval ?? 100, 10);
		const started = Date.now();
		const deadline = started + timeout;
		for (let polls = 1; ; polls++) {
			const value = await untilAborted(signal, async () => await msOrPredicate());
			throwIfAborted(signal);
			if (value) return value;
			if (Date.now() + interval > deadline) {
				const label = opts?.label?.trim() ? ` waiting for ${JSON.stringify(opts.label.trim())}` : "";
				throw new ToolError(
					`wait(predicate) timed out after ${timeout}ms${label}: the predicate stayed false through ${polls} ${polls === 1 ? "poll" : "polls"} over ${Date.now() - started}ms. That alone does not show earlier input failed or went undelivered; read the current state once before deciding what to do next.`,
				);
			}
			await untilAborted(signal, async () => await Bun.sleep(interval));
		}
	})();
	return trackBrowserRunPromise(promise);
}

/** Binds a long-lived scope facade (page/tab/desktop objects) to one evaluated run's abort signal. */
export function bindRunFacade<T extends object>(
	target: T,
	signal: AbortSignal,
	rejectionOwner?: object,
	onFloatingRejection?: FloatingRejectionHandler,
): T {
	const cache = new Map<PropertyKey, unknown>();
	return new Proxy(target, {
		get(current, prop) {
			throwIfAborted(signal);
			const cached = cache.get(prop);
			if (cached) return cached;
			const value = Reflect.get(current, prop, current);
			if (typeof value === "function") {
				const wrapped = (...args: unknown[]): unknown => {
					throwIfAborted(signal);
					const result = Reflect.apply(value, current, args);
					if (result && typeof result === "object") {
						const then = Reflect.get(result, "then");
						if (typeof then === "function") {
							let settled: Promise<unknown> | undefined;
							const settle = (): Promise<unknown> => {
								settled ??= trackBrowserRunPromise(
									Promise.resolve(result).then(resolved => {
										throwIfAborted(signal);
										return resolved;
									}),
									rejectionOwner,
									onFloatingRejection,
								);
								return settled;
							};
							if (result instanceof NativePromise) return settle();
							// A handle that is also thenable (`desktop.ref("e5")`) keeps its gated methods,
							// and awaiting it settles through the same tracked, abort-checked promise.
							const handle = bindRunFacade(result, signal, rejectionOwner, onFloatingRejection);
							const tracked = new Proxy(handle, {
								get(target, key) {
									if (key === "then" || key === "catch" || key === "finally") {
										const promise = settle();
										return Reflect.get(promise, key, promise).bind(promise);
									}
									return Reflect.get(target, key);
								},
							});
							if (rejectionOwner && onFloatingRejection) observedBrowserThenables.add(tracked);
							return tracked;
						}
					}
					throwIfAborted(signal);
					return result;
				};
				cache.set(prop, wrapped);
				return wrapped;
			}
			if (value && typeof value === "object") {
				// Never proxy AbortSignals: native combinators (AbortSignal.any, fetch)
				// brand-check internal slots that a Proxy cannot forward, and reading a
				// signal needs no abort gating anyway.
				if (value instanceof AbortSignal) return value;
				const wrapped = bindRunFacade(value, signal, rejectionOwner, onFloatingRejection);
				cache.set(prop, wrapped);
				return wrapped;
			}
			return value;
		},
	});
}

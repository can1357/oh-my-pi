import * as AIError from "../error";
import type { AssistantMessage, AssistantMessageEvent } from "../types";

/** Anything a stream watchdog can consult for in-flight consumer-side local work. */
export interface LocalWorkSource {
	readonly hasPendingLocalWork: boolean;
	/**
	 * Epoch ms at which tracked local work last drained to zero, or 0 if none
	 * has completed. The provider cannot answer until it receives the local
	 * result, so idle watchdogs measure provider silence from this instant.
	 */
	readonly localWorkSettledAt: number;
}

/** Consumed head slots tolerated before the backlog is compacted (see {@link EventStream.queue}). */
const QUEUE_COMPACT_MIN_HEAD = 64;

// Generic event stream class for async iteration
export class EventStream<T, R = T> implements AsyncIterable<T> {
	/**
	 * Events pushed while no consumer was waiting. The iterator dequeues by
	 * advancing {@link #queueHead} instead of `shift()` — O(remaining) per event,
	 * quadratic for a consumer draining a backlog — so while it drains, the
	 * slots before the head are consumed (cleared) placeholders. Do not mutate
	 * the array while the stream is being iterated.
	 */
	queue: T[] = [];
	/** Index of the next undelivered event in {@link queue}; 0 whenever the queue is empty. */
	#queueHead = 0;
	waiting: Array<{ resolve: (value: IteratorResult<T>) => void; reject: (err: unknown) => void }> = [];
	done = false;
	/** True once finalResultPromise has been resolved or rejected. */
	resultSettled = false;
	#failed = false;
	#error: unknown = undefined;
	/**
	 * Consumer-side local operations currently in flight for this stream — a
	 * provider transport waiting on a server-requested local tool bridge
	 * (e.g. the Cursor exec channel) before it can send the result upstream.
	 * While non-zero, event silence is attributable to our own pending work,
	 * not a provider stall; idle watchdogs consult {@link hasPendingLocalWork}.
	 */
	#pendingLocalWork = 0;
	#localWorkSettledAt = 0;
	/**
	 * A downstream stream whose local work also counts as ours — set when this
	 * stream forwards another stream's events (e.g. the Cursor discovered-id
	 * retry drains an inner stream), so the watchdog on this stream sees the
	 * inner exec bridge's busy state instead of aborting a healthy tool run.
	 */
	#localWorkDelegate: LocalWorkSource | undefined;
	finalResultPromise: Promise<R>;
	resolveFinalResult!: (result: R) => void;
	rejectFinalResult!: (err: unknown) => void;
	isComplete: (event: T) => boolean;
	extractResult: (event: T) => R;

	constructor(isComplete: (event: T) => boolean, extractResult: (event: T) => R) {
		const { promise, resolve, reject } = Promise.withResolvers<R>();
		// Prevent an unhandled rejection when fail() is called but nobody awaits result().
		// Callers who do await result() still receive the rejection normally.
		promise.catch(() => {});
		this.finalResultPromise = promise;
		this.resolveFinalResult = resolve;
		this.rejectFinalResult = reject;
		this.isComplete = isComplete;
		this.extractResult = extractResult;
	}

	push(event: T): void {
		if (this.done) return;

		if (this.isComplete(event)) {
			this.done = true;
			this.resultSettled = true;
			this.resolveFinalResult(this.extractResult(event));
		}

		// Deliver to waiting consumer or queue it
		const waiter = this.waiting.shift();
		if (waiter) {
			waiter.resolve({ value: event, done: false });
		} else {
			this.queue.push(event);
		}
	}

	deliver(event: T): void {
		const waiter = this.waiting.shift();
		if (waiter) {
			waiter.resolve({ value: event, done: false });
		} else {
			this.queue.push(event);
		}
	}

	end(result?: R): void {
		this.done = true;
		if (result !== undefined) {
			this.resultSettled = true;
			this.resolveFinalResult(result);
		} else if (!this.resultSettled) {
			// end() without a terminal value must still settle result() —
			// otherwise complete()/result() awaits hang forever.
			this.resultSettled = true;
			this.rejectFinalResult(
				new AIError.ProviderResponseError("Stream ended without a final result", { kind: "envelope" }),
			);
		}
		// Notify all waiting consumers that we're done
		while (this.waiting.length > 0) {
			const waiter = this.waiting.shift()!;
			waiter.resolve({ value: undefined, done: true });
		}
	}

	endWaiting(): void {
		while (this.waiting.length > 0) {
			const waiter = this.waiting.shift()!;
			waiter.resolve({ value: undefined, done: true });
		}
	}

	fail(err: unknown): void {
		if (this.done) return;
		this.done = true;
		this.#failed = true;
		this.#error = err;
		this.resultSettled = true;
		this.rejectFinalResult(err);
		while (this.waiting.length > 0) {
			const waiter = this.waiting.shift()!;
			waiter.reject(err);
		}
	}

	/**
	 * Take the event at the queue head. Clears the consumed slot so it stops
	 * retaining the event, resets the queue once drained, and compacts it once
	 * consumed slots are at least half of it (amortized O(1) per event).
	 */
	#dequeue(): T {
		const queue = this.queue;
		const head = this.#queueHead;
		const event = queue[head];
		if (head + 1 === queue.length) {
			queue.length = 0;
			this.#queueHead = 0;
			return event;
		}
		// The slot is dead once the head moves past it; `undefined` only drops the reference.
		queue[head] = undefined as T;
		this.#queueHead = head + 1;
		if (this.#queueHead >= QUEUE_COMPACT_MIN_HEAD && this.#queueHead * 2 >= queue.length) {
			queue.splice(0, this.#queueHead);
			this.#queueHead = 0;
		}
		return event;
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		while (true) {
			if (this.#queueHead < this.queue.length) {
				yield this.#dequeue();
			} else if (this.#failed) {
				throw this.#error;
			} else if (this.done) {
				return;
			} else {
				const result = await new Promise<IteratorResult<T>>((resolve, reject) =>
					this.waiting.push({ resolve, reject }),
				);
				if (result.done) return;
				yield result.value;
			}
		}
	}

	result(): Promise<R> {
		return this.finalResultPromise;
	}

	/** True while local work tracked via {@link trackLocalWork} — on this stream or a forwarded delegate — is pending. */
	get hasPendingLocalWork(): boolean {
		return this.#pendingLocalWork > 0 || (this.#localWorkDelegate?.hasPendingLocalWork ?? false);
	}

	/** Latest {@link LocalWorkSource.localWorkSettledAt} across this stream and a forwarded delegate. */
	get localWorkSettledAt(): number {
		return Math.max(this.#localWorkSettledAt, this.#localWorkDelegate?.localWorkSettledAt ?? 0);
	}

	/**
	 * Count `source`'s pending local work as this stream's own. Used when this
	 * stream forwards another's events (Cursor discovered-id retry) so the
	 * watchdog does not abort a live tool run happening on the inner stream.
	 * Pass `undefined` to detach once forwarding ends.
	 */
	forwardLocalWorkFrom(source: LocalWorkSource | undefined): void {
		this.#localWorkDelegate = source;
	}

	/**
	 * Track a local-work promise so idle watchdogs on this stream do not treat
	 * the event silence while it is pending as a provider stall.
	 */
	async trackLocalWork<TWork>(work: Promise<TWork>): Promise<TWork> {
		this.#pendingLocalWork++;
		try {
			return await work;
		} finally {
			this.#pendingLocalWork--;
			if (this.#pendingLocalWork === 0) this.#localWorkSettledAt = Date.now();
		}
	}
}

interface OpenAppendBlock {
	kind: "text" | "thinking";
	text: string;
}

let compactSubscribers = 0;
const appendOnlyDeltas = new WeakSet<AssistantMessageEvent>();

/**
 * Enable push-time append-only delta tracking while a compact encoder is active.
 * Returns an idempotent unsubscribe callback; when no compact encoder is active,
 * `AssistantMessageEventStream.push()` skips tracking completely.
 */
export function subscribeCompactDeltas(): () => void {
	compactSubscribers++;
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		compactSubscribers--;
	};
}

/** Whether `event` was verified at push time to be a pure append onto an empty-started block. */
export function isAppendOnlyDelta(event: AssistantMessageEvent): boolean {
	return appendOnlyDeltas.has(event);
}

export class AssistantMessageEventStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	/** When each open thinking block's `thinking_start` passed (`performance.now()`), by content index. */
	readonly #thinkingSince = new Map<number, number>();
	/** Each ended thinking block's duration (ms), by content index, for the final message. */
	readonly #thinkingTook = new Map<number, number>();
	readonly #openAppend = new Map<number, OpenAppendBlock>();

	constructor() {
		super(
			event => event.type === "done" || event.type === "error",
			event => {
				if (event.type === "done") {
					return event.message;
				} else if (event.type === "error") {
					return event.error;
				}
				throw new AIError.ProviderResponseError("Unexpected event type for final result", { kind: "envelope" });
			},
		);
	}

	#trackAppend(event: AssistantMessageEvent): void {
		switch (event.type) {
			case "text_start":
			case "thinking_start":
				this.#openAppend.set(event.contentIndex, {
					kind: event.type === "text_start" ? "text" : "thinking",
					text: "",
				});
				return;
			case "text_end":
			case "thinking_end":
				this.#openAppend.delete(event.contentIndex);
				return;
			case "text_delta":
			case "thinking_delta": {
				if (appendOnlyDeltas.has(event)) return;
				const state = this.#openAppend.get(event.contentIndex);
				if (!state) return;
				const kind = event.type === "text_delta" ? "text" : "thinking";
				const block = event.partial.content[event.contentIndex];
				const value =
					state.kind === kind && block?.type === kind
						? block.type === "text"
							? block.text
							: block.thinking
						: undefined;
				if (
					value !== undefined &&
					value.length === state.text.length + event.delta.length &&
					value.startsWith(state.text) &&
					value.startsWith(event.delta, state.text.length)
				) {
					state.text = value;
					appendOnlyDeltas.add(event);
				} else {
					this.#openAppend.delete(event.contentIndex);
				}
				return;
			}
		}
	}

	override push(event: AssistantMessageEvent): void {
		if (this.done) return;
		this.#timeThinking(event);
		if (compactSubscribers > 0) this.#trackAppend(event);

		if (event.type === "error" && event.error.stopReason === "error") {
			AIError.classifyMessage(event.error);
		}

		// Completion resolves the final result and still emits the terminal event.
		if (this.isComplete(event)) {
			this.done = true;
			this.resultSettled = true;
			this.resolveFinalResult(this.extractResult(event));
		}

		this.deliver(event);
	}

	/**
	 * Stamps each thinking block's {@link ThinkingContent.duration}: every provider's reasoning
	 * passes here, so the persisted message keeps how long the model thought. The final message
	 * gets the stamps too, by content index, when the provider built it from fresh blocks.
	 */
	#timeThinking(event: AssistantMessageEvent): void {
		switch (event.type) {
			case "thinking_start":
				this.#thinkingSince.set(event.contentIndex, performance.now());
				return;
			case "thinking_end": {
				const since = this.#thinkingSince.get(event.contentIndex);
				if (since === undefined) return;
				this.#thinkingSince.delete(event.contentIndex);
				const took = Math.round(performance.now() - since);
				this.#thinkingTook.set(event.contentIndex, took);
				stampThinking(event.partial, event.contentIndex, took);
				return;
			}
			case "done":
			case "error": {
				const message = event.type === "done" ? event.message : event.error;
				for (const [index, took] of this.#thinkingTook) stampThinking(message, index, took);
				return;
			}
		}
	}

	override end(result?: AssistantMessage): void {
		this.done = true;
		if (result !== undefined) {
			if (result.stopReason === "error") {
				AIError.classifyMessage(result);
			}
			this.resultSettled = true;
			this.resolveFinalResult(result);
		} else if (!this.resultSettled) {
			// Mirror the base class: a result-less end() must not leave
			// result() pending forever.
			this.resultSettled = true;
			this.rejectFinalResult(
				new AIError.ProviderResponseError("Stream ended without a final result", { kind: "envelope" }),
			);
		}
		this.endWaiting();
	}
}

/** Sets the duration of `message`'s thinking block at `index` when it has none yet. */
function stampThinking(message: AssistantMessage, index: number, took: number): void {
	const block = message.content[index];
	if (block?.type === "thinking" && block.duration === undefined) block.duration = took;
}

/** Create an assistant-message event stream for legacy extension providers. */
export function createAssistantMessageEventStream(): AssistantMessageEventStream {
	return new AssistantMessageEventStream();
}

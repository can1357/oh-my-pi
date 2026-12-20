import {
	type AgentMessage,
	AgentBusyError,
	ASIDE_MESSAGE_COMMIT,
	ASIDE_MESSAGE_DISCARD,
	type AsideThunk,
} from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import { restoreHeldAt } from "./refusal-hold";

function dispatcherFailureText(value: unknown): string {
	try {
		return value instanceof Error ? value.message : String(value);
	} catch {
		return "<unprintable yield dispatcher failure>";
	}
}

/** Rejection message for a queued entry whose dispatcher's `isStale` dropped it. */
export function yieldQueueStaleMessage(kind: string): string {
	return `Yield queue entry became stale: ${kind}`;
}

export interface YieldDispatcher<P> {
	/** Drop entries already delivered through another path. Called per-entry at flush time. */
	isStale?(entry: P): boolean;
	/** Produce one batched AgentMessage from non-stale entries. Return null to skip. */
	build(survivors: P[]): AgentMessage | null;
	/** If true, entries for this kind are drained only by {@link drainLazy} and never trigger the idle flush. */
	skipIdleFlush?: boolean;
	/**
	 * Entries are outside input (a background job's result or notice): a refusal's hold never holds them, so they still
	 * start a turn of their own after a refused run.
	 */
	outside?: boolean;
}

/** Refusal generations as the host counts them: each accepted refusal is one more. */
interface YieldRefusals {
	/** The latest accepted refusal. */
	readonly latest: number;
	/** The latest refusal whose hold stands, if any: no accepted explicit request after it has ended it yet. */
	readonly holding: number | undefined;
}

export interface YieldQueueOptions {
	isStreaming: () => boolean;
	injectStreaming?(msg: AgentMessage): void;
	injectIdle(messages: AgentMessage[]): Promise<void>;
	scheduleIdleFlush(run: () => Promise<void>): void;
	/** @internal The host's refusals; without it nothing is held. Only AgentSession passes it. */
	refusals?(): YieldRefusals;
	/**
	 * Records messages in the transcript without starting a turn. An idle flush whose turn failed to start for another
	 * reason than a busy agent hands it the entries without a receipt: no sender sends them again, and another start
	 * would fail the same way.
	 */
	recordWithoutTurn(messages: AgentMessage[]): void;
}

type YieldFlushMode = "streaming" | "idle";

interface StoredDispatcher {
	isStale?: (entry: unknown) => boolean;
	build: (survivors: unknown[]) => AgentMessage | null;
	skipIdleFlush?: boolean;
	outside?: boolean;
}

interface StoredEntry {
	value: unknown;
	resolve?: () => void;
	reject?: (error: Error) => void;
	/**
	 * The refusal generation whose hold holds it: no flush or drain delivers it; a request carrying an explicit item
	 * stamped at or after it takes it ({@link YieldQueue.takeHeld}).
	 */
	heldUnder?: number;
	/** The latest refusal accepted when it last became deliverable: only a later refusal's hold holds it. */
	deliverableSince?: number;
}

interface BuiltMessage {
	message: AgentMessage;
	entries: StoredEntry[];
}

interface Settlement {
	commit(): void;
	discard(error: Error): void;
}

/**
 * Messages {@link YieldQueue.takeIdle} built for a turn about to start. The agent loop settles
 * their entries as it commits the messages; `commit` settles them when no loop does.
 * For a turn that never started, `restore` puts every entry back at the head of its kind's queue,
 * unsettled, in order; `restoreReceiptless` puts back only entries without a receipt and rejects
 * each receipt with `error`, so its sender decides whether to send again. For a start that another
 * try would fail the same way, `takeReceiptless` rejects the receipts likewise and returns the entries
 * without one, built without the others, for its caller to record without a turn; an entry a refusal
 * accepted since the take holds goes back to its queue, held, as a drain would leave it.
 */
export interface IdleDelivery {
	readonly messages: AgentMessage[];
	commit(): void;
	/** @internal */
	restore(): void;
	/** @internal */
	restoreReceiptless(error: Error): void;
	/** @internal */
	takeReceiptless(error: Error): AgentMessage[];
}

export class YieldQueue {
	readonly #options: YieldQueueOptions;
	readonly #dispatchers = new Map<string, StoredDispatcher>();
	readonly #entries = new Map<string, StoredEntry[]>();
	#idleFlushPending = false;

	constructor(options: YieldQueueOptions) {
		this.#options = options;
	}

	register<P>(kind: string, dispatcher: YieldDispatcher<P>): () => void {
		const stored: StoredDispatcher = {
			...(dispatcher.isStale ? { isStale: entry => dispatcher.isStale?.(entry as P) ?? false } : {}),
			build: survivors => dispatcher.build(survivors as P[]),
			...(dispatcher.skipIdleFlush ? { skipIdleFlush: true } : {}),
			...(dispatcher.outside ? { outside: true } : {}),
		};
		this.#dispatchers.set(kind, stored);
		return () => {
			if (this.#dispatchers.get(kind) !== stored) return;
			this.#dispatchers.delete(kind);
			this.#rejectEntries(this.#entries.get(kind) ?? [], new Error(`Yield queue dispatcher removed: ${kind}`));
			this.#entries.delete(kind);
		};
	}

	enqueue<P>(kind: string, entry: P): void {
		this.#enqueue(kind, { value: entry });
	}

	enqueueWithReceipt<P>(kind: string, entry: P): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		if (!this.#enqueue(kind, { value: entry, resolve, reject })) {
			reject(new Error(`Yield queue entry ignored for unregistered kind: ${kind}`));
		}
		return promise;
	}

	#enqueue(kind: string, entry: StoredEntry): boolean {
		if (!this.#dispatchers.has(kind)) {
			logger.warn("Yield queue entry ignored for unregistered kind", { kind });
			return false;
		}
		let entries = this.#entries.get(kind);
		if (!entries) {
			entries = [];
			this.#entries.set(kind, entries);
		}
		const dispatcher = this.#dispatchers.get(kind)!;
		this.#syncHold();
		const holding = this.#standingHold();
		entry.deliverableSince = this.#options.refusals?.().latest ?? 0;
		if (holding !== undefined && !dispatcher.outside) entry.heldUnder = holding;
		entries.push(entry);
		if (entry.heldUnder === undefined && !this.#options.isStreaming() && !dispatcher.skipIdleFlush) {
			this.#scheduleIdleFlush();
		}
		return true;
	}

	has(kind?: string): boolean {
		if (kind !== undefined) return (this.#entries.get(kind)?.length ?? 0) > 0;
		for (const entries of this.#entries.values()) {
			if (entries.length > 0) return true;
		}
		return false;
	}

	/**
	 * Non-consuming check for an entry of `kind` that the drain would deliver.
	 * Unlike {@link has}, it skips entries a refusal holds and entries the
	 * dispatcher reports stale, since the drain drops those without a message.
	 */
	hasDeliverable(kind: string): boolean {
		this.#syncHold();
		const entries = this.#entries.get(kind);
		if (!entries) return false;
		const isStale = this.#dispatchers.get(kind)?.isStale;
		return entries.some(entry => {
			if (entry.heldUnder !== undefined) return false;
			if (!isStale) return true;
			try {
				return !isStale(entry.value);
			} catch {
				// The drain rejects an entry whose stale check throws.
				return false;
			}
		});
	}

	/** The refusal whose hold stands for entries queued now, if any. */
	#standingHold(): number | undefined {
		return this.#options.refusals?.().holding;
	}

	/**
	 * Hold the entries a refusal accepted since they became deliverable holds, under the first such refusal, the one
	 * that came while they waited. Read before every delivery decision, since a refusal can be accepted where the host
	 * runs no code (a dequeue before any run).
	 */
	#syncHold(): void {
		const holding = this.#standingHold();
		if (holding === undefined) return;
		for (const [kind, entries] of this.#entries) this.#holdEntries(kind, entries, holding);
	}

	/** Holds `kind`'s `entries` that the standing refusal `holding` holds, as {@link #syncHold} does for queued ones. */
	#holdEntries(kind: string, entries: readonly StoredEntry[], holding: number): void {
		if (this.#dispatchers.get(kind)?.outside) return;
		for (const entry of entries) {
			const since = entry.deliverableSince ?? 0;
			if (entry.heldUnder === undefined && since < holding) entry.heldUnder = since + 1;
		}
	}

	/** Arrange an idle flush for entries queued near the end of a streaming run. */
	requestIdleFlush(): void {
		this.#syncHold();
		for (const [kind, dispatcher] of this.#dispatchers) {
			if (!dispatcher.skipIdleFlush && this.#entries.get(kind)?.some(entry => entry.heldUnder === undefined)) {
				this.#scheduleIdleFlush();
				return;
			}
		}
	}

	async flush(mode: YieldFlushMode): Promise<void> {
		if (mode === "idle") {
			this.#idleFlushPending = false;
			const delivery = this.takeIdle();
			if (delivery.messages.length === 0) return;
			try {
				await this.#options.injectIdle(delivery.messages);
				delivery.commit();
			} catch (error) {
				const failure = error instanceof Error ? error : new Error(dispatcherFailureText(error));
				if (error instanceof AgentBusyError) {
					// Lost the race for the agent before its run started, so nothing was sent.
					delivery.restoreReceiptless(failure);
					this.requestIdleFlush();
				} else {
					// Sent again, the entries without a receipt would only meet a start that fails the same way.
					const unsent = delivery.takeReceiptless(failure);
					if (unsent.length > 0) this.#options.recordWithoutTurn(unsent);
				}
				logger.warn("Yield queue idle dispatch failed", { error });
			}
			return;
		}
		for (const [kind, dispatcher] of this.#dispatchers) {
			const entries = this.#drain(kind);
			if (entries.length === 0) continue;
			const built = this.#build(kind, dispatcher, entries);
			if (!built) continue;
			try {
				if (!this.#options.injectStreaming) throw new Error("Streaming injection is unavailable");
				this.#options.injectStreaming(built.message);
				this.#resolveEntries(built.entries);
			} catch (error) {
				const dispatchError = error instanceof Error ? error : new Error(dispatcherFailureText(error));
				this.#rejectEntries(built.entries, dispatchError);
				logger.warn("Yield queue streaming dispatch failed", { kind, error });
			}
		}
	}

	/**
	 * Removes and builds every entry an idle flush would deliver, for a turn about to start:
	 * the idle flush's own, or another path's (an IRC wake) that takes them along. Leaves the
	 * idle-flush latch to the scheduled flush.
	 */
	takeIdle(): IdleDelivery {
		const messages: AgentMessage[] = [];
		const taken: Array<{ kind: string; settlement: Settlement & { take(): StoredEntry[] | undefined } }> = [];
		for (const [kind, dispatcher] of this.#dispatchers) {
			if (dispatcher.skipIdleFlush) continue;
			const entries = this.#drain(kind);
			if (entries.length === 0) continue;
			const built = this.#build(kind, dispatcher, entries);
			if (!built) continue;
			messages.push(built.message);
			taken.push({ kind, settlement: this.#attachEntrySettlement(built) });
		}
		const rejectReceipts = (error: Error) =>
			taken.map(({ kind, settlement }) => {
				const entries = settlement.take() ?? [];
				this.#rejectEntries(
					entries.filter(entry => entry.reject),
					error,
				);
				return { kind, receiptless: entries.filter(entry => !entry.reject) };
			});
		return {
			messages,
			commit: () => {
				for (const { settlement } of taken) settlement.commit();
			},
			restore: () => {
				for (const { kind, settlement } of taken) this.#putBack(kind, settlement.take() ?? []);
			},
			restoreReceiptless: error => {
				for (const { kind, receiptless } of rejectReceipts(error)) this.#putBack(kind, receiptless);
			},
			takeReceiptless: error => {
				const holding = this.#standingHold();
				const unsent: AgentMessage[] = [];
				for (const { kind, receiptless } of rejectReceipts(error)) {
					if (holding !== undefined) this.#holdEntries(kind, receiptless, holding);
					this.#putBack(
						kind,
						receiptless.filter(entry => entry.heldUnder !== undefined),
					);
					const dispatcher = this.#dispatchers.get(kind);
					const deliverable = receiptless.filter(entry => entry.heldUnder === undefined);
					const built = dispatcher && this.#build(kind, dispatcher, deliverable);
					if (built) unsent.push(built.message);
				}
				return unsent;
			},
		};
	}

	/** Puts `entries` back at the head of `kind`'s queue, in order. */
	#putBack(kind: string, entries: StoredEntry[]): void {
		if (entries.length > 0) this.#entries.set(kind, [...entries, ...(this.#entries.get(kind) ?? [])]);
	}

	/**
	 * Removes and builds the entries refusals up to `generation` hold, for the request about to carry the explicit
	 * input stamped at `generation`: one message per kind. `commit` settles its entries once that request is accepted;
	 * `restore` puts them back where they were, held as they were, when it is not.
	 * @internal Only AgentSession calls it.
	 */
	takeHeld(generation: number): Array<{ message: AgentMessage; commit(): void; restore(): void }> {
		this.#syncHold();
		const taken: Array<{ message: AgentMessage; commit(): void; restore(): void }> = [];
		for (const [kind, dispatcher] of this.#dispatchers) {
			if (dispatcher.outside) continue;
			const entries = this.#entries.get(kind);
			if (!entries) continue;
			const carried = entries.filter(entry => entry.heldUnder !== undefined && entry.heldUnder <= generation);
			if (carried.length === 0) continue;
			const kept = entries.filter(entry => !carried.includes(entry));
			if (kept.length === 0) this.#entries.delete(kind);
			else this.#entries.set(kind, kept);
			const built = this.#build(kind, dispatcher, carried);
			if (!built) continue;
			const survivors = built.entries;
			taken.push({
				message: built.message,
				commit: () => this.#resolveEntries(survivors),
				restore: () => {
					let restored = this.#entries.get(kind) ?? [];
					for (const entry of survivors) restored = restoreHeldAt(restored, entries, entry);
					this.#entries.set(kind, restored);
				},
			});
		}
		return taken;
	}

	/**
	 * Snapshot and remove all queued entries, returning one lazy thunk per kind.
	 * Each thunk applies the dispatcher's staleness filter and builds the batched
	 * message only when called — so the consumer (the agent loop) decides, at the
	 * moment it injects, whether the message is still worth delivering (a thunk may
	 * return null to skip). Background-job completions and late diagnostics reach
	 * the model between requests without the agent having to stop. A thunk the loop
	 * drops unbuilt puts its entries back at the head of their queue, unchanged, as
	 * if never drained.
	 */
	drainLazy(): AsideThunk[] {
		const thunks: AsideThunk[] = [];
		for (const [kind, dispatcher] of this.#dispatchers) {
			const entries = this.#drain(kind);
			if (entries.length === 0) continue;
			let taken = false;
			const build = () => {
				taken = true;
				const built = this.#build(kind, dispatcher, entries);
				if (!built) return null;
				this.#attachEntrySettlement(built);
				return built.message;
			};
			const putBack = () => {
				if (taken) return;
				taken = true;
				this.#putBack(kind, entries);
			};
			thunks.push(Object.assign(build, { [ASIDE_MESSAGE_DISCARD]: putBack }));
		}
		return thunks;
	}

	/** Drop queued entries. With `kind`, drop only that kind's entries (leaving
	 *  any pending idle-flush for other kinds intact); otherwise drop everything. */
	clear(kind?: string): void {
		const error = new Error("Yield queue entry cleared before dispatch");
		if (kind !== undefined) {
			this.#rejectEntries(this.#entries.get(kind) ?? [], error);
			this.#entries.delete(kind);
			return;
		}
		for (const entries of this.#entries.values()) this.#rejectEntries(entries, error);
		this.#entries.clear();
		this.#idleFlushPending = false;
	}

	/** Clear a scheduled-flush latch when its host task is cancelled before running. */
	cancelIdleFlushScheduling(): void {
		this.#idleFlushPending = false;
	}

	#scheduleIdleFlush(): void {
		if (this.#idleFlushPending) return;
		this.#idleFlushPending = true;
		try {
			this.#options.scheduleIdleFlush(async () => {
				this.#idleFlushPending = false;
				if (this.#options.isStreaming()) return;
				await this.flush("idle");
			});
		} catch (error) {
			this.#idleFlushPending = false;
			logger.warn("Yield queue idle flush scheduling failed", { error });
		}
	}

	/** Remove and return `kind`'s entries no refusal holds; held ones keep their place. */
	#drain(kind: string): StoredEntry[] {
		this.#syncHold();
		const entries = this.#entries.get(kind);
		if (!entries || entries.length === 0) return [];
		const held = entries.filter(entry => entry.heldUnder !== undefined);
		if (held.length === 0) {
			this.#entries.delete(kind);
			return entries;
		}
		this.#entries.set(kind, held);
		return entries.filter(entry => entry.heldUnder === undefined);
	}

	#build(kind: string, dispatcher: StoredDispatcher, entries: StoredEntry[]): BuiltMessage | null {
		const survivors: StoredEntry[] = [];
		for (const entry of entries) {
			if (dispatcher.isStale) {
				let stale: boolean;
				try {
					stale = dispatcher.isStale(entry.value);
				} catch (error) {
					const staleError = error instanceof Error ? error : new Error(dispatcherFailureText(error));
					entry.reject?.(staleError);
					logger.warn("Yield queue stale check failed", { kind, error });
					continue;
				}
				if (stale) {
					entry.reject?.(new Error(yieldQueueStaleMessage(kind)));
					continue;
				}
			}
			survivors.push(entry);
		}
		if (survivors.length === 0) return null;
		try {
			const message = dispatcher.build(survivors.map(entry => entry.value));
			if (!message) {
				this.#rejectEntries(survivors, new Error(`Yield queue dispatcher skipped entry: ${kind}`));
				return null;
			}
			return { message, entries: survivors };
		} catch (error) {
			const buildError = error instanceof Error ? error : new Error(dispatcherFailureText(error));
			this.#rejectEntries(survivors, buildError);
			logger.warn("Yield queue build failed", { kind, error });
			return null;
		}
	}

	#attachEntrySettlement(built: BuiltMessage): Settlement & { take(): StoredEntry[] | undefined } {
		const { message } = built;
		// The message stays in the agent's context for the session's life, and an idle flush holds
		// `built` until the whole turn its injection started has ended. Once the message settles, the
		// message, `built` and these hooks must no longer reach the entries: an entry's value can hold
		// a finished job and everything that job references.
		let pending: StoredEntry[] | undefined = built.entries;
		const settle = (): StoredEntry[] | undefined => {
			const entries = pending;
			// Settled already. A saved hook called again must leave alone the hooks a later delivery of
			// the same message object attached.
			if (!entries) return undefined;
			pending = undefined;
			built.entries = [];
			Reflect.deleteProperty(message, ASIDE_MESSAGE_COMMIT);
			Reflect.deleteProperty(message, ASIDE_MESSAGE_DISCARD);
			return entries;
		};
		const settlement = {
			commit: () => {
				const entries = settle();
				if (entries) this.#resolveEntries(entries);
			},
			discard: (error: Error) => {
				const entries = settle();
				if (entries) this.#rejectEntries(entries, error);
			},
			/** Detaches the entries unsettled, for a delivery no turn took. */
			take: settle,
		};
		Object.defineProperties(message, {
			[ASIDE_MESSAGE_COMMIT]: { configurable: true, value: settlement.commit },
			[ASIDE_MESSAGE_DISCARD]: { configurable: true, value: settlement.discard },
		});
		return settlement;
	}

	#resolveEntries(entries: StoredEntry[]): void {
		for (const entry of entries) entry.resolve?.();
	}

	#rejectEntries(entries: StoredEntry[], error: Error): void {
		for (const entry of entries) entry.reject?.(error);
	}
}

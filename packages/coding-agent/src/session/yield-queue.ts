import {
	type AgentMessage,
	AgentBusyError,
	ASIDE_MESSAGE_COMMIT,
	ASIDE_MESSAGE_DISCARD,
} from "@oh-my-pi/pi-agent-core";
import { errorMessage, logger, toError } from "@oh-my-pi/pi-utils";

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
}

export interface YieldQueueOptions {
	isStreaming: () => boolean;
	injectStreaming?(msg: AgentMessage): void;
	injectIdle(messages: AgentMessage[]): Promise<void>;
	/**
	 * Keeps in context, without a turn, the receiptless deliveries of an idle turn that could not start
	 * for another reason than a busy agent. Without it they are dropped.
	 */
	recordWithoutTurn?(messages: AgentMessage[]): void;
	scheduleIdleFlush(run: () => Promise<void>): void;
}

type YieldFlushMode = "streaming" | "idle";

interface StoredDispatcher {
	isStale?: (entry: unknown) => boolean;
	build: (survivors: unknown[]) => AgentMessage | null;
	skipIdleFlush?: boolean;
}

interface StoredEntry {
	value: unknown;
	resolve?: () => void;
	reject?: (error: Error) => void;
}

interface BuiltMessage {
	message: AgentMessage;
	entries: StoredEntry[];
}

interface Settlement {
	commit(): void;
	discard(error: Error): void;
}

interface EntrySettlement extends Settlement {
	/** Unhooks the entries without settling them; undefined once they have settled. */
	take(): StoredEntry[] | undefined;
}

/**
 * Messages {@link YieldQueue.takeIdle} built for a turn about to start. The agent loop settles
 * their entries as it commits the messages; `commit`, `discard` and `takeReceiptless` settle them
 * when no loop does.
 */
export interface IdleDelivery extends Settlement {
	readonly messages: AgentMessage[];
	/**
	 * Settles the entries of a turn that could not start: rejects those with a receipt, whose senders
	 * resend them, and returns the others rebuilt for the caller to record.
	 */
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
		entries.push(entry);
		if (!this.#options.isStreaming() && !this.#dispatchers.get(kind)!.skipIdleFlush) {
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
	 * Unlike {@link has}, it skips entries the dispatcher reports stale, since
	 * the drain drops those without a message.
	 */
	hasDeliverable(kind: string): boolean {
		const entries = this.#entries.get(kind);
		if (!entries || entries.length === 0) return false;
		const isStale = this.#dispatchers.get(kind)?.isStale;
		if (!isStale) return true;
		return entries.some(entry => {
			try {
				return !isStale(entry.value);
			} catch {
				// The drain rejects an entry whose stale check throws.
				return false;
			}
		});
	}

	/** Arrange an idle flush for entries queued near the end of a streaming run. */
	requestIdleFlush(): void {
		for (const [kind, dispatcher] of this.#dispatchers) {
			if (!dispatcher.skipIdleFlush && this.has(kind)) {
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
				const failure = toError(error);
				const recordWithoutTurn = this.#options.recordWithoutTurn;
				// A busy agent is streaming a turn of its own: a record now would land inside that turn.
				if (error instanceof AgentBusyError || !recordWithoutTurn) {
					delivery.discard(failure);
				} else {
					const unsent = delivery.takeReceiptless(failure);
					if (unsent.length > 0) recordWithoutTurn(unsent);
				}
				logger.warn("Yield queue idle dispatch failed", { error: errorMessage(error) });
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
				const dispatchError = toError(error);
				this.#rejectEntries(built.entries, dispatchError);
				logger.warn("Yield queue streaming dispatch failed", { kind, error: errorMessage(error) });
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
		const taken: { kind: string; dispatcher: StoredDispatcher; settlement: EntrySettlement }[] = [];
		for (const [kind, dispatcher] of this.#dispatchers) {
			if (dispatcher.skipIdleFlush) continue;
			const entries = this.#drain(kind);
			if (entries.length === 0) continue;
			const built = this.#build(kind, dispatcher, entries);
			if (!built) continue;
			messages.push(built.message);
			taken.push({ kind, dispatcher, settlement: this.#attachEntrySettlement(built) });
		}
		return {
			messages,
			commit: () => {
				for (const { settlement } of taken) settlement.commit();
			},
			discard: error => {
				for (const { settlement } of taken) settlement.discard(error);
			},
			takeReceiptless: error => {
				const unsent: AgentMessage[] = [];
				for (const { kind, dispatcher, settlement } of taken) {
					const receiptless: StoredEntry[] = [];
					for (const entry of settlement.take() ?? []) {
						if (entry.reject) entry.reject(error);
						else receiptless.push(entry);
					}
					if (receiptless.length === 0) continue;
					// Rebuilt without the receipted entries; a source that went stale since is dropped.
					const rebuilt = this.#build(kind, dispatcher, receiptless);
					if (rebuilt) unsent.push(rebuilt.message);
				}
				return unsent;
			},
		};
	}

	/**
	 * Snapshot and remove all queued entries, returning one lazy thunk per kind.
	 * Each thunk applies the dispatcher's staleness filter and builds the batched
	 * message only when called — so the consumer (the agent loop) decides, at the
	 * moment it injects, whether the message is still worth delivering (a thunk may
	 * return null to skip). Background-job completions and late diagnostics reach
	 * the model between requests without the agent having to stop.
	 */
	drainLazy(): Array<() => AgentMessage | null> {
		const thunks: Array<() => AgentMessage | null> = [];
		for (const [kind, dispatcher] of this.#dispatchers) {
			const entries = this.#drain(kind);
			if (entries.length === 0) continue;
			thunks.push(() => {
				const built = this.#build(kind, dispatcher, entries);
				if (!built) return null;
				this.#attachEntrySettlement(built);
				return built.message;
			});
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
			logger.warn("Yield queue idle flush scheduling failed", { error: errorMessage(error) });
		}
	}

	#drain(kind: string): StoredEntry[] {
		const entries = this.#entries.get(kind);
		if (!entries || entries.length === 0) return [];
		this.#entries.delete(kind);
		return entries;
	}

	#build(kind: string, dispatcher: StoredDispatcher, entries: StoredEntry[]): BuiltMessage | null {
		const survivors: StoredEntry[] = [];
		for (const entry of entries) {
			if (dispatcher.isStale) {
				let stale: boolean;
				try {
					stale = dispatcher.isStale(entry.value);
				} catch (error) {
					const staleError = toError(error);
					entry.reject?.(staleError);
					logger.warn("Yield queue stale check failed", { kind, error: errorMessage(error) });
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
			const buildError = toError(error);
			this.#rejectEntries(survivors, buildError);
			logger.warn("Yield queue build failed", { kind, error: errorMessage(error) });
			return null;
		}
	}

	#attachEntrySettlement(built: BuiltMessage): EntrySettlement {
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
		const settlement: EntrySettlement = {
			commit: () => {
				const entries = settle();
				if (entries) this.#resolveEntries(entries);
			},
			discard: error => {
				const entries = settle();
				if (entries) this.#rejectEntries(entries, error);
			},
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

import { type AgentMessage, ASIDE_MESSAGE_COMMIT, ASIDE_MESSAGE_DISCARD } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";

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
	 * Entries are outside input (a background job's result or notice): a refusal's hold ({@link YieldQueue.hold})
	 * never holds them, so they still start a turn of their own after a refused run.
	 */
	outside?: boolean;
}

export interface YieldQueueOptions {
	isStreaming: () => boolean;
	injectStreaming?(msg: AgentMessage): void;
	injectIdle(messages: AgentMessage[]): Promise<void>;
	scheduleIdleFlush(run: () => Promise<void>): void;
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
	/** Held by a refusal ({@link YieldQueue.hold}): no flush or drain delivers it until {@link YieldQueue.release}. */
	held?: boolean;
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
 * their entries as it commits the messages; `commit` and `discard` settle them when no loop does.
 */
export interface IdleDelivery extends Settlement {
	readonly messages: AgentMessage[];
}

export class YieldQueue {
	readonly #options: YieldQueueOptions;
	readonly #dispatchers = new Map<string, StoredDispatcher>();
	readonly #entries = new Map<string, StoredEntry[]>();
	#idleFlushPending = false;
	/** A refusal's hold stands: entries of kinds that are not outside are held as they are queued. */
	#holding = false;
	/** The refusal whose hold explicit input released ({@link release}); that refusal holds nothing again. */
	#released: number | undefined;

	constructor(options: YieldQueueOptions) {
		this.#options = options;
	}

	/** Whether a refusal's hold stands: from {@link hold} until explicit input ends it ({@link release}). */
	get holding(): boolean {
		return this.#holding;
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
		if (this.#holding && !dispatcher.outside) entry.held = true;
		entries.push(entry);
		if (!entry.held && !this.#options.isStreaming() && !dispatcher.skipIdleFlush) {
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
		const entries = this.#entries.get(kind);
		if (!entries) return false;
		const isStale = this.#dispatchers.get(kind)?.isStale;
		return entries.some(entry => {
			if (entry.held) return false;
			if (!isStale) return true;
			try {
				return !isStale(entry.value);
			} catch {
				// The drain rejects an entry whose stale check throws.
				return false;
			}
		});
	}

	/**
	 * Hold every queued entry of a kind that is not {@link YieldDispatcher.outside}, and each one queued until
	 * {@link release}: `refusal` (the refused run) was accepted, so no flush or drain delivers them before the next
	 * explicit request. A refusal whose hold explicit input already released holds nothing.
	 */
	hold(refusal: number): void {
		if (refusal === this.#released) return;
		this.#holding = true;
		this.#holdQueued();
	}

	/**
	 * End the hold for explicit input: every held entry becomes deliverable to the next run. `refusal` is the refusal
	 * in force when the input came, if any; a later {@link hold} for it (its run still unwinding) holds nothing.
	 * Returns how to put the hold back, for a request that stops before its run starts: the entries it released and
	 * those queued since are held again.
	 */
	release(refusal: number | undefined): () => void {
		const holding = this.#holding;
		const released = this.#released;
		this.#holding = false;
		this.#released = refusal;
		for (const entries of this.#entries.values()) {
			for (const entry of entries) entry.held = false;
		}
		return () => {
			this.#holding = holding;
			this.#released = released;
			if (holding) this.#holdQueued();
		};
	}

	/** Hold every queued entry of a kind that is not {@link YieldDispatcher.outside}. */
	#holdQueued(): void {
		for (const [kind, entries] of this.#entries) {
			if (this.#dispatchers.get(kind)?.outside) continue;
			for (const entry of entries) entry.held = true;
		}
	}

	/** Arrange an idle flush for entries queued near the end of a streaming run. */
	requestIdleFlush(): void {
		for (const [kind, dispatcher] of this.#dispatchers) {
			if (!dispatcher.skipIdleFlush && this.#entries.get(kind)?.some(entry => !entry.held)) {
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
				delivery.discard(error instanceof Error ? error : new Error(dispatcherFailureText(error)));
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
		const settlements: Settlement[] = [];
		for (const [kind, dispatcher] of this.#dispatchers) {
			if (dispatcher.skipIdleFlush) continue;
			const entries = this.#drain(kind);
			if (entries.length === 0) continue;
			const built = this.#build(kind, dispatcher, entries);
			if (!built) continue;
			messages.push(built.message);
			settlements.push(this.#attachEntrySettlement(built));
		}
		return {
			messages,
			commit: () => {
				for (const settlement of settlements) settlement.commit();
			},
			discard: error => {
				for (const settlement of settlements) settlement.discard(error);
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
			logger.warn("Yield queue idle flush scheduling failed", { error });
		}
	}

	/** Remove and return `kind`'s entries no refusal holds; held ones keep their place. */
	#drain(kind: string): StoredEntry[] {
		const entries = this.#entries.get(kind);
		if (!entries || entries.length === 0) return [];
		const held = entries.filter(entry => entry.held);
		if (held.length === 0) {
			this.#entries.delete(kind);
			return entries;
		}
		this.#entries.set(kind, held);
		return entries.filter(entry => !entry.held);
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

	#attachEntrySettlement(built: BuiltMessage): Settlement {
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
		const settlement: Settlement = {
			commit: () => {
				const entries = settle();
				if (entries) this.#resolveEntries(entries);
			},
			discard: error => {
				const entries = settle();
				if (entries) this.#rejectEntries(entries, error);
			},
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

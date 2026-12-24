/**
 * The output lease: one terminal driver's right to write to the terminal, with the controls of its sink.
 *
 * Claiming the terminal makes a lease the terminal's lease and revokes the one held before, inside the claim. A
 * revoked lease writes nothing, drops what its sink still queues, and its built-in sink submits nothing more of its
 * own. A lease refers to its driver only through the waits that driver's hand-back keeps on its sink, while the
 * hand-back awaits them.
 */
import { type QueuedBytes, type StreamSink, type SyncWritesResult, streamSink, type TtyStream } from "./output/sink";
import type { OutputSink } from "./output/writer";

/** A supplied or built-in sink: every control a {@link StreamSink} has is optional. */
type LeaseSink = OutputSink & Partial<Omit<StreamSink, keyof OutputSink>>;

let current: OutputLease | null = null;
let outputError: ((error: unknown) => void) | undefined;

/** A sink failure reaches the error handler of the claim that made `lease` current, while it still is. */
function reportOutputError(lease: OutputLease, error: unknown): void {
	if (current === lease) outputError?.(error);
}

const ALWAYS = (): boolean => true;

/** A relayed flush. Each path that ends it clears all three fields. */
interface FlushWait {
	resolve: (() => void) | undefined;
	reject: ((error: unknown) => void) | undefined;
	/** Removes the abort listener; set when the flush has a signal. */
	abort: (() => void) | undefined;
}

/** Waits relayed through one sink: drain callbacks and flushes. */
export class SinkWaits {
	readonly #sink: LeaseSink;
	/** False once the relay must run none of its entries: an entry the sink settles is then dropped. */
	readonly #live: () => boolean;
	readonly #flushes = new Set<FlushWait>();
	#drains: (() => void)[] = [];
	#closed = false;

	constructor(sink: LeaseSink, live: () => boolean) {
		this.#sink = sink;
		this.#live = live;
	}

	/** Entries waiting now: drain callbacks and flushes. */
	get size(): number {
		return this.#flushes.size + this.#drains.length;
	}

	/** Runs `callback` once the sink drained: at once without a sink backlog, or when closed. */
	onDrain(callback: () => void): void {
		if (this.#closed || !this.#sink.onDrain) {
			callback();
			return;
		}
		this.#drains.push(callback);
		// One registration with the sink while callbacks wait.
		if (this.#drains.length === 1) this.#sink.onDrain(this.#drained);
	}

	/**
	 * Relays the sink's flush, its fulfilment and its rejection. An abort of `signal`, before or after the call, drops
	 * the wait: its promise never settles.
	 */
	flush(signal?: AbortSignal): Promise<void> {
		if (this.#closed) return Promise.resolve();
		return this.#relayFlush(signal);
	}

	/** Runs every drain callback, fulfils every flush and clears every entry. */
	settle(): void {
		for (const wait of this.#flushes) this.#endFlush(wait, "fulfil", undefined);
		const drains = this.#drains;
		this.#drains = [];
		for (const callback of drains) callback();
	}

	/** Drops every entry without running it, and takes no new entry until {@link SinkWaits.open}. */
	close(): void {
		this.#closed = true;
		for (const wait of this.#flushes) this.#endFlush(wait, "drop", undefined);
		this.#drains = [];
	}

	open(): void {
		this.#closed = false;
	}

	readonly #drained = (): void => {
		const drains = this.#drains;
		this.#drains = [];
		if (!this.#live()) return;
		for (const callback of drains) callback();
	};

	/** Makes the wait and returns its promise; no closure is made here. */
	#relayFlush(signal: AbortSignal | undefined): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		// A wait given up before it began is dropped at once: no entry, and its promise never settles.
		if (signal?.aborted) return promise;
		const wait: FlushWait = { resolve, reject, abort: undefined };
		this.#flushes.add(wait);
		try {
			this.#watch(wait, signal);
		} catch (error) {
			this.#endFlush(wait, "reject", error);
		}
		return promise;
	}

	/** The reactions and the abort listener are made here: their scope holds `wait`, `signal` and this relay. */
	#watch(wait: FlushWait, signal: AbortSignal | undefined): void {
		if (signal) {
			const onAbort = (): void => this.#endFlush(wait, "drop", undefined);
			signal.addEventListener("abort", onAbort, { once: true });
			wait.abort = () => signal.removeEventListener("abort", onAbort);
		}
		this.#sink.flush().then(
			() => this.#endFlush(wait, this.#live() ? "fulfil" : "drop", undefined),
			(error: unknown) => this.#endFlush(wait, this.#live() ? "reject" : "drop", error),
		);
	}

	#endFlush(wait: FlushWait, end: "fulfil" | "reject" | "drop", error: unknown): void {
		if (!this.#flushes.delete(wait)) return;
		const { resolve, reject, abort } = wait;
		wait.resolve = undefined;
		wait.reject = undefined;
		wait.abort = undefined;
		abort?.();
		if (end === "fulfil") resolve?.();
		else if (end === "reject") reject?.(error);
	}
}

/**
 * One driver's right to write to the terminal, with the controls of its sink. Its only references into its driver
 * are that driver's hand-back waits, while the hand-back awaits the sink.
 */
export class OutputLease {
	readonly #sink: LeaseSink;
	#state: "new" | "granted" | "revoked" | "released" = "new";
	/** The flushes of the hand-back in progress. */
	#window: SinkWaits | undefined;
	#cancelIdle: (() => void) | undefined;
	/** A Windows pseudoconsole reads the terminal: the built-in sink writes in pieces it takes whole. */
	conpty = false;
	/** The sink reports its backlog (`pending()`). */
	readonly reportsBacklog: boolean;
	/** The sink drops its queue without writing synchronously (`dropQueued()`). */
	readonly dropsAsync: boolean;

	/** Use {@link OutputLease.overStream} or {@link OutputLease.overSink}. */
	constructor(sink: (lease: OutputLease) => LeaseSink) {
		this.#sink = sink(this);
		this.reportsBacklog = this.#sink.pending !== undefined;
		this.dropsAsync = this.#sink.dropQueued !== undefined;
	}

	/** A lease over the built-in sink on `stream`, which submits nothing of its own once the lease is not granted. */
	static overStream(stream: TtyStream, options: { readonly logPath?: string }): OutputLease {
		return new OutputLease(lease =>
			streamSink(stream, {
				admits: () => lease.#state === "granted",
				conpty: () => lease.conpty,
				logPath: options.logPath,
				onError: error => reportOutputError(lease, error),
			}),
		);
	}

	/** A lease over a sink supplied from outside. */
	static overSink(sink: OutputSink | StreamSink): OutputLease {
		return new OutputLease(() => sink);
	}

	/** Makes this the terminal's lease; `onError` gets its sink's failures while it is. Revokes the lease held before. */
	claim(onError: (error: unknown) => void): void {
		const previous = current;
		current = this;
		outputError = onError;
		this.#stopIdle();
		this.#state = "granted";
		if (previous !== null && previous !== this) previous.#revoke();
	}

	/** Whether this lease holds the terminal. */
	holds(): boolean {
		return current === this;
	}

	/** Its driver let the terminal go: its error handler goes. */
	release(): void {
		if (current === this) outputError = undefined;
	}

	/** A hand-back starts: its flushes are kept until it ends. A window already open is kept, with its flushes. */
	beginHandBack(): void {
		if (this.#state !== "granted") return;
		this.#stopIdle();
		this.#window ??= new SinkWaits(this.#sink, ALWAYS);
	}

	/** The hand-back ends: its flushes settle, and the lease holds the terminal until its sink is idle. */
	endHandBack(): void {
		this.#closeWindow();
		if (current === this && this.#sink.onIdle) {
			this.#cancelIdle = this.#sink.onIdle(() => {
				if (current === this) {
					current = null;
					this.#state = "released";
				}
			});
		}
	}

	get revoked(): boolean {
		return this.#state === "revoked";
	}

	/** The hand-back's flushes waiting now. */
	get waits(): number {
		return this.#window?.size ?? 0;
	}

	/** An open relay over this lease's sink for its running driver; once the lease is revoked it runs no entry. */
	newWaits(): SinkWaits {
		return new SinkWaits(this.#sink, () => !this.revoked);
	}

	/** Writes `data` while the lease is granted; drops it otherwise. */
	write(data: string): void {
		if (this.#state === "granted") this.#sink.write(data);
	}

	/** Relays the sink's flush inside a hand-back; resolves at once outside one. */
	flush(signal?: AbortSignal): Promise<void> {
		return this.#window ? this.#window.flush(signal) : Promise.resolve();
	}

	pending(): number {
		return this.#sink.pending?.() ?? 0;
	}

	/** {@link StreamSink.syncWrites}, while the lease is granted. */
	syncWrites(queued: QueuedBytes): SyncWritesResult | undefined {
		if (this.#state !== "granted") return undefined;
		return this.#sink.syncWrites?.(queued) || undefined;
	}

	/** {@link StreamSink.dropQueued}, while the lease is granted. */
	dropQueued(): SyncWritesResult | undefined {
		if (this.#state !== "granted") return undefined;
		return this.#sink.dropQueued?.();
	}

	/** {@link StreamSink.asyncWrites}, while the lease is granted. */
	asyncWrites(): void {
		if (this.#state === "granted") this.#sink.asyncWrites?.();
	}

	#revoke(): void {
		this.#state = "revoked";
		this.#stopIdle();
		// Its drain waiters run now, and whatever they write meets the closed gate.
		this.#sink.discardQueued?.();
		this.#closeWindow();
	}

	#closeWindow(): void {
		const window = this.#window;
		this.#window = undefined;
		window?.settle();
	}

	#stopIdle(): void {
		this.#cancelIdle?.();
		this.#cancelIdle = undefined;
	}
}

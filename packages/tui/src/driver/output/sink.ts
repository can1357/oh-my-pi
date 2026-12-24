import * as fs from "node:fs";
import { STREAM_RESET } from "./ansi";
import type { OutputSink } from "./writer";

/** The stream surface a sink writes to (process.stdout satisfies it). */
export interface TtyStream {
	write(data: string): boolean;
	readonly isTTY?: boolean;
	readonly fd?: number;
	readonly writableNeedDrain?: boolean;
	/** Bytes queued and not yet handed to the terminal. */
	readonly writableLength?: number;
	once(event: "drain", listener: () => void): unknown;
}

/** Configuration of {@link streamSink}. */
export interface StreamSinkOptions {
	/**
	 * A Windows pseudoconsole reads the stream: writes larger than
	 * {@link CONPTY_CHUNK_BYTES} go out in line-bounded pieces (one oversized
	 * write makes conhost misplace its viewport).
	 */
	readonly conpty?: () => boolean;
	/** Append every write to this file (debugging; `PI_TUI_WRITE_LOG`). OSC 52 clipboard payloads are logged by length only. */
	readonly logPath?: string;
	/** Called when an asynchronous fd write fails fatally (e.g. `EPIPE`/`EIO`/`EBADF`). */
	readonly onError?: (error: unknown) => void;
	/**
	 * Whether the sink may still write on its own: while this returns false it starts no queued write, writes no replay
	 * after a write it cut off, and hands no unsent bytes to the stream when it falls back to stream writes.
	 */
	readonly admits?: () => boolean;
}

/** An {@link OutputSink} that also reports its backlog. */
export interface StreamSink extends OutputSink {
	/** Bytes written but not yet consumed by the terminal. */
	pending(): number;
	/** Run `callback` once the backlog drained (at once when there is none). */
	onDrain(callback: () => void): void;
	/**
	 * Run `callback` once this sink will write nothing more on its own: nothing queued, no write in flight and no
	 * replay armed to follow one (at once when idle). That holds after the drain callbacks ran: output one of them
	 * queues keeps the wait. A sink writing through a Node stream queues nothing of its own: it is idle at once, and
	 * what it handed the stream is the stream's. `pending()` counts the queued bytes only. The returned function
	 * cancels the wait: the sink drops `callback` without calling it.
	 */
	onIdle?(callback: () => void): () => void;
	/**
	 * Write synchronously from now on, for teardown that cannot await (a crash, a hard exit).
	 * `"flush"` first writes every queued byte, blocking, and if an async write is still in
	 * flight, closes it with {@link STREAM_RESET} and replays {@link STREAM_RESET} after it
	 * completes without repeating stack-modifying sequences;
	 * `"drop"` discards a stale frame backlog (a tail of at most 8 KiB still goes out) and closes
	 * what it cut off ({@link STREAM_RESET}) before the next write. A write the OS already holds
	 * completes either way; `flush()` awaits it.
	 */
	syncWrites?(queued: QueuedBytes): SyncWritesResult | void;
	/** Queue writes asynchronously again: the session restarted after {@link StreamSink.syncWrites}. */
	asyncWrites?(): void;
	/**
	 * Drop queued bytes without entering synchronous write mode or calling `fs.writeSync`.
	 * Returns `"flushed"` when nothing is in flight and the unsent tail is small enough to keep.
	 */
	dropQueued?(): SyncWritesResult;
	/**
	 * Drop every queued byte and write nothing for it, no tail and no {@link STREAM_RESET}: for a writer that no
	 * longer owns the terminal. A write the OS already holds completes. A sink writing through a Node stream keeps
	 * what that stream buffered.
	 */
	discardQueued?(): void;
}

/** What {@link StreamSink.syncWrites} does with bytes queued but not yet handed to the OS. */
export type QueuedBytes = "flush" | "drop";

/** Outcome of {@link StreamSink.syncWrites}. */
export type SyncWritesResult = "flushed" | "dropped" | "in-flight";

/** Largest single write a ConPTY host gets. */
export const CONPTY_CHUNK_BYTES = 16 * 1024;

const OSC52 = /\x1b\]52;([^;\x07\x1b]*);([^\x07\x1b]*)(\x07|\x1b\\)/g;

/** Whether the ESC at `at` is a real one, not the second of a pair a tmux passthrough doubles. */
function realEsc(code: (i: number) => number, at: number): boolean {
	let run = 0;
	for (let i = at - 1; i >= 0 && code(i) === 0x1b; i--) run++;
	return run % 2 === 0;
}

/**
 * Whether a write may end right before `at` of the output `code` reads: past a line terminator
 * (`\n`, or a `\r` not opening `\r\n`), past a string terminator (`ESC \`), or before a CSI. The
 * terminal reads a write's end as nothing special, but another process writing to the same
 * terminal lands its bytes there: inside a row they garble it, inside an escape sequence they
 * corrupt it, and inside a TSP message the terminal rejects the whole message.
 */
function mayEndBefore(code: (i: number) => number, at: number): boolean {
	const prev = code(at - 1);
	if (prev === 0x0a) return true;
	if (prev === 0x0d) return code(at) !== 0x0a;
	if (prev === 0x5c) return code(at - 2) === 0x1b && realEsc(code, at - 2);
	return code(at) === 0x1b && code(at + 1) === 0x5b && realEsc(code, at);
}

/**
 * Split `data` into pieces of at most `max` UTF-8 bytes, each ending where a write may end
 * ({@link mayEndBefore}) so escape sequences and rows stay whole; a window without such a point is
 * cut at a code point boundary.
 */
export function chunkForConPTY(data: string, max: number = CONPTY_CHUNK_BYTES): string[] {
	if (Buffer.byteLength(data, "utf8") <= max) return [data];
	const code = (i: number): number => data.charCodeAt(i);
	const chunks: string[] = [];
	let pos = 0;
	while (pos < data.length) {
		// Furthest code point boundary `i` whose UTF-8 prefix from `pos` fits `max` (at least one code point).
		let bytes = 0;
		let i = pos;
		while (i < data.length) {
			const cu = data.charCodeAt(i);
			let unitBytes = 3;
			let units = 1;
			if (cu < 0x80) unitBytes = 1;
			else if (cu < 0x800) unitBytes = 2;
			else if (cu >= 0xd800 && cu < 0xdc00) {
				const next = data.charCodeAt(i + 1);
				if (next >= 0xdc00 && next < 0xe000) {
					unitBytes = 4;
					units = 2;
				}
			}
			if (bytes + unitBytes > max && i > pos) break;
			bytes += unitBytes;
			i += units;
		}
		if (i >= data.length) {
			chunks.push(data.slice(pos));
			break;
		}
		// Latest point a write may end at, searched back from the window's end: it sits near the end
		// for row-structured output. A split surrogate pair never qualifies, so every index is safe to probe.
		let cut = i;
		while (cut > pos && !mayEndBefore(code, cut)) cut--;
		let end = cut > pos ? cut : i;
		// A hard cut between `\r` and `\n` moves before the `\r`.
		if (end === i && data.charCodeAt(i) === 0x0a && data.charCodeAt(i - 1) === 0x0d && i - 1 > pos) end = i - 1;
		chunks.push(data.slice(pos, end));
		pos = end;
	}
	return chunks;
}

const ASYNC_WRITE_CHUNK_BYTES = 64 * 1024;

/**
 * Where an asynchronous write of `buf` from `from` ends when it cannot reach past `end`, short of
 * the buffer's end: at the last point a write may end ({@link mayEndBefore}), else at `end`.
 */
function asyncWriteEnd(buf: Uint8Array, from: number, end: number): number {
	const code = (i: number): number => buf[i] ?? -1;
	for (let at = end; at > from; at--) if (mayEndBefore(code, at)) return at;
	return end;
}

const EAGAIN_RETRY_MS = 4;
const SYNC_EAGAIN_SLEEP_MS = 2;
const MAX_SYNC_EAGAIN_MS = 500;
const SMALL_SYNC_TAIL_BYTES = 8 * 1024;
const SYNC_SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

/** What {@link StreamSink.onIdle} returns for a wait that already ended. */
const NO_WAIT = (): void => {};

function resolveWaiters(waiters: (() => void)[]): void {
	if (waiters.length === 0) return;
	const pending = waiters.splice(0, waiters.length);
	for (const cb of pending) cb();
}

function writeSyncAll(fd: number, buf: Buffer): void {
	let offset = 0;
	let eagainSince = -1;
	while (offset < buf.byteLength) {
		try {
			const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset, null);
			if (written <= 0) {
				throw new Error("fs.writeSync wrote 0 bytes");
			}
			offset += written;
			eagainSince = -1;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "EINTR") continue;
			if (code === "EAGAIN" || code === "EWOULDBLOCK") {
				const now = performance.now();
				if (eagainSince < 0) eagainSince = now;
				if (now - eagainSince < MAX_SYNC_EAGAIN_MS) {
					Atomics.wait(SYNC_SLEEP_CELL, 0, 0, SYNC_EAGAIN_SLEEP_MS);
					continue;
				}
			}
			throw err;
		}
	}
}

function appendWriteLog(logPath: string, data: string): void {
	try {
		fs.appendFileSync(
			logPath,
			data.replace(OSC52, (_seq, selection: string, payload: string, end: string) => {
				return `\x1b]52;${selection};<${payload.length} bytes>${end}`;
			}),
		);
	} catch {
		// Logging is best-effort.
	}
}

/**
 * An {@link OutputSink} over a tty stream; `flush` waits for a pending drain. On a TTY (a Windows
 * console included) writes queue and go out as asynchronous fd writes of up to 64 KiB, so a slow or
 * stalled terminal never blocks the event loop; elsewhere they go straight to the stream.
 */
export function streamSink(stream: TtyStream = process.stdout, options: StreamSinkOptions = {}): StreamSink {
	const { conpty, logPath, onError, admits } = options;
	let useAsyncFd = stream.isTTY === true && typeof stream.fd === "number";
	const fd = stream.fd ?? -1;

	/**
	 * Runs `callback` on the stream's next "drain", or at once while it needs none. If a drain callback backpressures the
	 * stream again, a wait it registers runs on the next drain: Node does not add a new listener to the emission already
	 * in progress.
	 */
	const drained = (callback: () => void): void => {
		if (!stream.writableNeedDrain) callback();
		else stream.once("drain", callback);
	};

	if (!useAsyncFd) {
		return {
			write(data) {
				if (data.length > CONPTY_CHUNK_BYTES / 4 && conpty?.()) {
					for (const chunk of chunkForConPTY(data)) stream.write(chunk);
				} else {
					stream.write(data);
				}
				if (logPath) appendWriteLog(logPath, data);
			},
			flush() {
				const { promise, resolve } = Promise.withResolvers<void>();
				drained(resolve);
				return promise;
			},
			pending: () => stream.writableLength ?? 0,
			onDrain: drained,
			// Nothing is queued here and nothing is written on its own: what the stream still buffers is the stream's.
			onIdle(callback) {
				callback();
				return NO_WAIT;
			},
			// Each write went to the stream at once: nothing is queued here.
			discardQueued() {},
		};
	}

	const queue: Buffer[] = [];
	let headOffset = 0;
	let queuedBytes = 0;
	/** Bytes of `queue[0]` from `headOffset` the OS is writing now; 0 when no write is in flight. */
	let inFlightBytes = 0;
	let syncMode = false;
	let needsSyncReset = false;
	let queueGen = 0;
	let completedAsyncWrite = false;
	let writeError: unknown;
	let retryTimer: Timer | undefined;
	let syncReplayTail = "";
	const drainWaiters: (() => void)[] = [];
	const flushWaiters: (() => void)[] = [];
	const idleWaiters: (() => void)[] = [];
	/** {@link StreamSink.onIdle}'s wait in `idleWaiters`: cancelling it drops `callback`. */
	const waitIdle = (callback: () => void): (() => void) => {
		idleWaiters.push(callback);
		return () => {
			const at = idleWaiters.indexOf(callback);
			if (at >= 0) idleWaiters.splice(at, 1);
		};
	};

	/** Nothing queued, no write in flight and no replay armed, or the sink failed: it writes nothing more on its own. */
	const idle = (): boolean =>
		writeError !== undefined || (queuedBytes === 0 && inFlightBytes === 0 && syncReplayTail === "");
	/**
	 * Run the idle waiters if the sink is idle. Callers run it after the drain callbacks: one of them may have queued
	 * more output, and the waiters then wait for it too. After a fallback to stream writes the array is empty: the
	 * fallback settled it, and the stream transport keeps no idle wait.
	 */
	const settleIdle = (): void => {
		if (useAsyncFd && idle()) resolveWaiters(idleWaiters);
	};

	/** Queued bytes not yet handed to the OS, in order. */
	const unsent = (): Buffer[] => {
		const parts: Buffer[] = [];
		for (let i = 0; i < queue.length; i++) {
			const from = i === 0 ? headOffset + inFlightBytes : 0;
			if (from < queue[i]!.byteLength) parts.push(from === 0 ? queue[i]! : queue[i]!.subarray(from));
		}
		return parts;
	};

	const fallbackToStreamWrite = (): void => {
		useAsyncFd = false;
		const parts = unsent();
		queue.length = 0;
		headOffset = 0;
		queuedBytes = 0;
		let ok = true;
		if (parts.length > 0 && admits?.() !== false) {
			try {
				const text = Buffer.concat(parts).toString("utf8");
				if (text.length > CONPTY_CHUNK_BYTES / 4 && conpty?.()) {
					for (const piece of chunkForConPTY(text)) ok = stream.write(piece);
				} else {
					ok = stream.write(text);
				}
			} catch (err) {
				writeError = err;
				resolveWaiters(drainWaiters);
				resolveWaiters(flushWaiters);
				resolveWaiters(idleWaiters);
				onError?.(err);
				return;
			}
		}
		// The stream transport keeps no wait of its own: the fd transport's waits leave its arrays, where an fd control
		// could settle them. Idle waits end now, because a sink that writes through a stream is idle at once. Drain
		// callbacks and flushes end on the stream's next drain, or now when the stream took the handed-over bytes
		// without backpressure and needs no drain.
		const drains = drainWaiters.splice(0, drainWaiters.length);
		const flushes = flushWaiters.splice(0, flushWaiters.length);
		resolveWaiters(idleWaiters);
		const settle = (): void => {
			for (const callback of drains) callback();
			for (const callback of flushes) callback();
		};
		if (!ok || stream.writableNeedDrain) stream.once("drain", settle);
		else settle();
	};

	const failAsync = (err: unknown): void => {
		if (retryTimer !== undefined) {
			clearTimeout(retryTimer);
			retryTimer = undefined;
		}
		syncReplayTail = "";
		queue.length = 0;
		writeError = err;
		headOffset = 0;
		queuedBytes = 0;
		inFlightBytes = 0;
		resolveWaiters(drainWaiters);
		resolveWaiters(flushWaiters);
		settleIdle();
		onError?.(err);
	};

	const pump = (): void => {
		if (!useAsyncFd || inFlightBytes > 0 || syncMode || writeError !== undefined || queue.length === 0) return;
		if (admits?.() === false) return;

		const isConpty = conpty?.() ?? false;
		const first = queue[0]!;
		const firstRemaining = first.byteLength - headOffset;
		// Whole writes only: one ends where its sequences do, a cut into the next might not.
		if (!isConpty && queue.length > 1 && firstRemaining + queue[1]!.byteLength <= ASYNC_WRITE_CHUNK_BYTES) {
			const parts: Buffer[] = [headOffset === 0 ? first : first.subarray(headOffset)];
			let total = firstRemaining;
			let removeCount = 1;
			for (let i = 1; i < queue.length && total + queue[i]!.byteLength <= ASYNC_WRITE_CHUNK_BYTES; i++) {
				parts.push(queue[i]!);
				total += queue[i]!.byteLength;
				removeCount++;
			}
			const merged = Buffer.concat(parts, total);
			queue.splice(0, removeCount, merged);
			headOffset = 0;
		}

		const buf = queue[0]!;
		const offset = headOffset;
		const end = offset + ASYNC_WRITE_CHUNK_BYTES;
		const len = (end < buf.byteLength ? asyncWriteEnd(buf, offset, end) : buf.byteLength) - offset;
		const gen = queueGen;
		inFlightBytes = len;

		try {
			fs.write(fd, buf, offset, len, null, (err, written) => {
				inFlightBytes = 0;
				if (gen !== queueGen) {
					if (syncMode && syncReplayTail !== "" && writeError === undefined) {
						const replay = syncReplayTail;
						syncReplayTail = "";
						if (admits?.() !== false) {
							try {
								writeSyncAll(fd, Buffer.from(replay, "utf8"));
								needsSyncReset = false;
							} catch (err) {
								writeError = err;
							}
						}
					}
					if (queuedBytes === 0) {
						const flushes = flushWaiters.splice(0, flushWaiters.length);
						resolveWaiters(drainWaiters);
						for (const cb of flushes) cb();
						settleIdle();
					} else if (!syncMode && writeError === undefined) {
						pump();
					}
					return;
				}
				if (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (!completedAsyncWrite && (code === "EINVAL" || code === "ENOSYS")) {
						fallbackToStreamWrite();
						return;
					}
					if (code === "EINTR") {
						pump();
						return;
					}
					if (code === "EAGAIN" || code === "EWOULDBLOCK") {
						retryTimer ??= setTimeout(() => {
							retryTimer = undefined;
							pump();
						}, EAGAIN_RETRY_MS);
						return;
					}
					failAsync(err);
					return;
				}
				if (written <= 0) {
					failAsync(new Error("fs.write wrote 0 bytes"));
					return;
				}

				completedAsyncWrite = true;
				queuedBytes -= written;
				headOffset += written;
				if (headOffset >= queue[0]!.byteLength) {
					queue.shift();
					headOffset = 0;
				}
				if (queue.length > 0 && !syncMode) {
					pump();
				}
				if (queuedBytes === 0) {
					const flushes = flushWaiters.splice(0, flushWaiters.length);
					resolveWaiters(drainWaiters);
					for (const cb of flushes) cb();
					settleIdle();
				}
			});
		} catch (err) {
			inFlightBytes = 0;
			const code = (err as NodeJS.ErrnoException).code;
			if (!completedAsyncWrite && (code === "EINVAL" || code === "ENOSYS")) {
				fallbackToStreamWrite();
				return;
			}
			failAsync(err);
		}
	};

	const finishPendingWrites = (sync: boolean, queued: QueuedBytes): SyncWritesResult => {
		const parts = writeError === undefined ? unsent() : [];
		let unsentBytes = 0;
		for (const part of parts) unsentBytes += part.byteLength;
		// An async drop keeps a small idle tail queued; its EAGAIN retry must stay armed to write it.
		if (!sync && inFlightBytes === 0 && unsentBytes <= SMALL_SYNC_TAIL_BYTES) return "flushed";
		if (retryTimer !== undefined) {
			clearTimeout(retryTimer);
			retryTimer = undefined;
		}
		let result: SyncWritesResult = "flushed";
		if (!sync) {
			// Discarded or cut-off bytes may leave a synchronized update (`?2026h`) open.
			needsSyncReset = true;
			result = unsentBytes > 0 ? "dropped" : "in-flight";
		} else if (queued === "flush") {
			if (inFlightBytes > 0) {
				if (unsentBytes > 0) {
					const resetBuf = Buffer.from(STREAM_RESET, "utf8");
					try {
						writeSyncAll(fd, Buffer.concat([resetBuf, ...parts], resetBuf.byteLength + unsentBytes));
					} catch (err) {
						writeError = err;
					}
				} else {
					needsSyncReset = true;
				}
				syncReplayTail = STREAM_RESET;
				result = "in-flight";
			} else if (unsentBytes > 0) {
				try {
					writeSyncAll(fd, Buffer.concat(parts, unsentBytes));
				} catch (err) {
					writeError = err;
				}
			}
		} else if (inFlightBytes === 0 && unsentBytes <= SMALL_SYNC_TAIL_BYTES) {
			if (unsentBytes > 0) {
				try {
					writeSyncAll(fd, Buffer.concat(parts, unsentBytes));
				} catch (err) {
					writeError = err;
				}
			}
		} else {
			needsSyncReset = true;
			if (inFlightBytes > 0) syncReplayTail = STREAM_RESET;
			result = unsentBytes > 0 ? "dropped" : "in-flight";
		}
		queueGen++;
		queue.length = 0;
		headOffset = 0;
		queuedBytes = 0;
		resolveWaiters(drainWaiters);
		if (inFlightBytes === 0) resolveWaiters(flushWaiters);
		settleIdle();
		return result;
	};
	return {
		write(data) {
			if (writeError !== undefined) throw writeError;
			if (logPath) appendWriteLog(logPath, data);
			if (data.length === 0) return;
			const chunks = data.length > CONPTY_CHUNK_BYTES / 4 && conpty?.() ? chunkForConPTY(data) : [data];
			if (!useAsyncFd) {
				for (const chunk of chunks) stream.write(chunk);
				return;
			}
			const takePrefix = (): string => {
				if (!needsSyncReset) return "";
				needsSyncReset = false;
				return STREAM_RESET;
			};
			if (syncMode) {
				try {
					for (const chunk of chunks) {
						if (chunk.length === 0) continue;
						const prefix = takePrefix();
						const payload = prefix ? `${prefix}${chunk}` : chunk;
						if (inFlightBytes > 0 && syncReplayTail.length + payload.length <= SMALL_SYNC_TAIL_BYTES) {
							syncReplayTail += prefix && syncReplayTail === STREAM_RESET ? chunk : payload;
						}
						writeSyncAll(fd, Buffer.from(payload, "utf8"));
					}
				} catch (err) {
					writeError = err;
					throw err;
				}
				return;
			}
			for (const chunk of chunks) {
				if (chunk.length === 0) continue;
				const prefix = takePrefix();
				const buf = Buffer.from(prefix ? `${prefix}${chunk}` : chunk, "utf8");
				queue.push(buf);
				queuedBytes += buf.byteLength;
			}
			pump();
		},
		flush() {
			if (!useAsyncFd) {
				const { promise, resolve } = Promise.withResolvers<void>();
				drained(resolve);
				return promise;
			}
			if (queuedBytes === 0 && inFlightBytes === 0) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			flushWaiters.push(resolve);
			return promise;
		},
		pending: () => (useAsyncFd ? queuedBytes : (stream.writableLength ?? 0)),
		onDrain(callback) {
			if (!useAsyncFd) {
				drained(callback);
				return;
			}
			if (queuedBytes === 0 || writeError !== undefined) {
				callback();
				return;
			}
			drainWaiters.push(callback);
		},
		onIdle(callback) {
			// After a fallback to stream writes the sink queues nothing of its own.
			if (!useAsyncFd || idle()) {
				callback();
				return NO_WAIT;
			}
			return waitIdle(callback);
		},
		syncWrites(queued) {
			syncMode = true;
			return finishPendingWrites(true, queued);
		},
		dropQueued() {
			if (!useAsyncFd) return "flushed";
			return finishPendingWrites(false, "drop");
		},
		discardQueued() {
			if (!useAsyncFd) return;
			if (retryTimer !== undefined) {
				clearTimeout(retryTimer);
				retryTimer = undefined;
			}
			// Discarded bytes may leave a synchronized update (`?2026h`) open: the sink's next write closes it, unless
			// asyncWrites() clears this first, as a driver's restart does.
			needsSyncReset = true;
			syncReplayTail = "";
			queueGen++;
			queue.length = 0;
			headOffset = 0;
			queuedBytes = 0;
			resolveWaiters(drainWaiters);
			if (inFlightBytes === 0) resolveWaiters(flushWaiters);
			settleIdle();
		},
		asyncWrites() {
			syncMode = false;
			needsSyncReset = false;
			syncReplayTail = "";
		},
	};
}

/**
 * Tells a stalled terminal (a reader that stopped consuming for good) from a
 * slow one draining a huge write. An episode starts once the backlog exceeds
 * `armBytes` and ends when it drains to `clearBytes`; during it, the terminal
 * counts as gone only after `stallMs` without a new low-water mark.
 */
export class StallWatchdog {
	#armed = false;
	#lowWater = Number.POSITIVE_INFINITY;
	#since = 0;

	constructor(
		readonly armBytes = 64 * 1024 * 1024,
		readonly clearBytes = 256 * 1024,
		readonly stallMs = 60_000,
	) {}

	/** An episode is running: keep sampling until it ends. */
	get armed(): boolean {
		return this.#armed;
	}

	/** Feed the backlog at `now`; true once the terminal stalled. */
	sample(pending: number, now: number): boolean {
		if (!this.#armed) {
			if (pending <= this.armBytes) return false;
			this.#armed = true;
			this.#lowWater = pending;
			this.#since = now;
			return false;
		}
		if (pending <= this.clearBytes) {
			this.reset();
			return false;
		}
		if (pending < this.#lowWater) {
			this.#lowWater = pending;
			this.#since = now;
			return false;
		}
		return now - this.#since >= this.stallMs;
	}

	reset(): void {
		this.#armed = false;
		this.#lowWater = Number.POSITIVE_INFINITY;
		this.#since = 0;
	}
}

/** Process-local rotating file sink: local-day and size rotation with bounded retention. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { localDay } from "../dirs";

/**
 * Longest that blocking flushes wait, in total, for one background write. A
 * blocked thread cannot see a write fail, so one that has already failed costs a
 * flush in the same event-loop turn this long too.
 */
const BACKGROUND_WAIT_MS = 2_000;
/** Buffered bytes at which records waiting behind a stuck background write are dropped. */
const MAX_WAITING_BYTES = 4 * 1024 * 1024;
/** How long a background write runs before it counts as stuck: a fast burst outruns a healthy disk for a moment. */
const STUCK_AFTER_MS = 250;
/** Bytes a look reads beyond the records it looks for, so a little redirected output before them costs no second look. */
const LOOK_AHEAD_BYTES = 256 * 1024;
/** How long a look gets before records are dropped because it found nothing; a healthy disk answers far sooner. */
const LOOK_GRACE_MS = 50;
/** Longest a blocking flush waits before it looks again. */
const MAX_LOOK_INTERVAL_MS = 100;
/** Fills a look's window; never part of a record, because UTF-8 has no such byte. */
const UNREAD = 0xff;

/** The active file's descriptor. */
interface OpenLogFile {
	readonly fd: number;
	/** Background operations that have not reported back. */
	pending: number;
	/** The sink is done with it; the last background operation closes it. */
	closing: boolean;
}

/** A background write that has not made way for the next one. */
interface BackgroundWrite {
	readonly records: Buffer;
	readonly file: OpenLogFile;
	readonly startedAt: number;
	/** Its callback has run; only the file's new size is still being asked for. */
	reported: boolean;
	/** `records` do not start before this file offset. */
	lookFrom: number;
	/** What looks read from `lookFrom` on; a pool thread fills it even while this thread is blocked. */
	window: Buffer | undefined;
	/** When the last look into `window` started. */
	lookedAt: number;
	/** When flushes stop waiting for it; set by the first one that waits. */
	deadline: number | undefined;
}

/** A record not yet written. */
interface QueuedRecord {
	/** Ends in EOL. */
	readonly text: string;
	readonly bytes: number;
	readonly day: string;
}

function closeQuietly(fd: number): void {
	try {
		fs.closeSync(fd);
	} catch {
		// Best-effort: the fd may already be invalid after rotation.
	}
}

/** Write batching for {@link RotatingFileSink}. */
export interface RotatingFileBatchOptions {
	/** Longest a buffered record waits before an unref'd timer writes it. */
	readonly intervalMs: number;
	/** Buffered UTF-8 bytes at which the batch is written immediately. */
	readonly maxBytes: number;
}

/** Configuration for a process-local rotating file sink. */
export interface RotatingFileOptions {
	readonly directory: string;
	readonly filenamePrefix: string;
	readonly filenameSuffix: string;
	readonly maxBytes: number;
	readonly maxFiles: number;
	/**
	 * Buffer records and write them together instead of one write per record.
	 * Without it every record is written as it arrives.
	 */
	readonly batch?: RotatingFileBatchOptions;
	/** Limit how long flushes wait, as {@link RotatingFileSink.background} mode does, without that mode ever being on. */
	readonly boundedFlush?: boolean;
	/**
	 * Called with the new active file path whenever the sink opens a different
	 * file — first write, local-day rotation, and size rotation alike.
	 *
	 * Consumers that hold their own descriptor on the active log (the macOS
	 * stderr guard dup2s it onto fd 2) use this to follow the sink instead of
	 * staying pinned to a file the sink later prunes.
	 */
	readonly onRotate?: (filePath: string) => void;
}

/**
 * Synchronous append sink with local-day and size rotation plus bounded retention.
 *
 * Construction performs no filesystem I/O: the first file is created when the
 * first record is written out, so a process that never logs leaves nothing on
 * disk. Every file name embeds the owning process's suffix (its PID), so the
 * set of files this sink created is tracked in memory; files left by earlier
 * processes are pruned by name pattern in the logger, not by this sink.
 *
 * With {@link RotatingFileOptions.batch}, records are buffered and written in
 * one `write` per batch and file. A record's file is chosen when its batch is
 * written, in order, so file selection matches an unbatched sink record for record.
 *
 * While {@link RotatingFileSink.background} is set, batches are written off the
 * calling thread, one at a time.
 */
export class RotatingFileSink {
	#background = false;
	/** Set by the first {@link background} mode, or from the start: from then on flushes wait for the disk only so long. */
	#boundedFlush: boolean;
	readonly #directory: string;
	readonly #filenamePrefix: string;
	readonly #filenameSuffix: string;
	readonly #maxBytes: number;
	readonly #maxFiles: number;
	readonly #batch: RotatingFileBatchOptions | undefined;
	readonly #onRotate: ((filePath: string) => void) | undefined;
	/** Files this sink created, oldest first. */
	readonly #files: string[] = [];
	#activeDay: string | undefined;
	#activeIndex = 0;
	#activePath: string | undefined;
	/** Size of the active file including the batch being written. */
	#activeBytes = 0;
	/**
	 * Size the active file is known to have reached, so the next batch starts
	 * there or later. Unlike `#activeBytes` it leaves out batches that failed.
	 */
	#landedBytes = 0;
	#closed = false;
	// Held append fd: one descriptor per active file instead of
	// open+write+close per line. It is reopened on rotation and closed on
	// close()/rotation (required for Windows delete-on-prune semantics).
	#file: OpenLogFile | undefined;
	/** Records not yet handed to a write, oldest first; they may belong to several files. */
	#queue: QueuedRecord[] = [];
	#queuedBytes = 0;
	/** Bytes dropped from the queue that no notice has reported yet. */
	#droppedBytes = 0;
	/** Records were lost since the last {@link flush}. */
	#lost = false;
	#flushTimer: NodeJS.Timeout | undefined;
	/** The background write everything buffered waits for. */
	#writing: BackgroundWrite | undefined;

	constructor(options: RotatingFileOptions) {
		this.#directory = options.directory;
		this.#filenamePrefix = options.filenamePrefix;
		this.#filenameSuffix = options.filenameSuffix;
		this.#maxBytes = options.maxBytes;
		this.#maxFiles = options.maxFiles;
		this.#batch = options.batch;
		this.#boundedFlush = options.boundedFlush ?? false;
		this.#onRotate = options.onRotate;
	}

	/** Write batches without blocking the caller; {@link flush} and {@link close} still block. */
	get background(): boolean {
		return this.#background;
	}

	set background(on: boolean) {
		this.#background = on;
		if (on) this.#boundedFlush = true;
	}

	/** The file currently open for records, including any size-rotation suffix. */
	get currentPath(): string | undefined {
		return this.#file && this.#activePath;
	}

	#openFd(filePath: string): void {
		this.#closeFd();
		const fd = fs.openSync(filePath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND);
		this.#file = { fd, pending: 0, closing: false };
		// A closed sink may still write out what waited for a stuck write, but its successor has the active log.
		if (this.#closed) return;
		try {
			this.#onRotate?.(filePath);
		} catch {
			// A rotation observer must never break logging.
		}
	}

	/** Close the active file, or leave that to its last background operation: a closed number is soon another file's. */
	#closeFd(): void {
		const file = this.#file;
		if (!file) return;
		this.#file = undefined;
		file.closing = true;
		if (file.pending === 0) closeQuietly(file.fd);
	}

	/** A background operation on `file` reported back. */
	#release(file: OpenLogFile): void {
		if (--file.pending === 0 && file.closing) closeQuietly(file.fd);
	}

	/**
	 * Append one already-formatted log record. A batching sink buffers it unless
	 * `flushNow` is set or the buffer reached its size threshold; either way the
	 * whole buffer, this record included, is then written in order. `day` is the
	 * record's `localDay` key, so callers that already took the record's `Date`
	 * reuse it.
	 */
	write(line: string, flushNow = false, day = localDay(new Date())): void {
		if (this.#closed) return;
		const text = `${line}${os.EOL}`;
		const bytes = Buffer.byteLength(text, "utf8");
		this.#queue.push({ text, bytes, day });
		this.#queuedBytes += bytes;
		const batch = this.#batch;
		if (flushNow || !batch || this.#queuedBytes >= batch.maxBytes) {
			this.#writeOut(flushNow || !batch);
		} else if (!this.#writing && this.#flushTimer === undefined) {
			this.#flushTimer = setTimeout(this.#flushFromTimer, batch.intervalMs);
			this.#flushTimer.unref();
		}
		// Halfway to the limit, so a look has had time to run before anything is dropped.
		if (this.#writing && this.#queuedBytes > MAX_WAITING_BYTES / 2) this.#relieve(this.#writing);
	}

	/**
	 * Start writing the queued records. Outside {@link background} mode it is done before returning, except that a
	 * sink that was ever in that mode only waits for a record that must be on disk (`now`): a stuck disk must not
	 * keep the process from its exit.
	 */
	#writeOut(now = false): void {
		if (!this.#background && (now || !this.#boundedFlush)) {
			this.#flushBlocking();
			return;
		}
		while (!this.#writing && this.#queue.length > 0) this.#writeInBackground();
	}

	/**
	 * Write every queued record to its file now; false when some record written
	 * since the last flush may not have reached it. A sink that was ever in
	 * {@link background} mode waits at most {@link BACKGROUND_WAIT_MS} for its
	 * writes, and what they hold up stays queued.
	 */
	flush(): boolean {
		try {
			const done = this.#boundedFlush ? this.#flushBounded() : this.#flushBlocking();
			return done && !this.#lost;
		} finally {
			this.#lost = false;
		}
	}

	/** Flush through background writes, which this thread can stop waiting for; false when it did. */
	#flushBounded(): boolean {
		let deadline = performance.now() + BACKGROUND_WAIT_MS;
		for (;;) {
			const writing = this.#writing;
			if (writing) {
				writing.deadline = Math.min(deadline, writing.deadline ?? deadline);
				if (!this.#awaitBackgroundWrite()) return false;
				deadline = writing.deadline;
			}
			if (this.#queue.length === 0) return true;
			this.#writeInBackground();
		}
	}

	/**
	 * Records behind a background write that is still not done at its deadline stay
	 * queued, and this returns false: a blocking write to the same file could hang
	 * as long as it does.
	 */
	#flushBlocking(): boolean {
		if (!this.#awaitBackgroundWrite()) return false;
		let complete = false;
		try {
			const buf = this.#takeBatch();
			let off = 0;
			while (buf && off < buf.length) {
				const written = fs.writeSync(this.#file!.fd, buf, off);
				if (written <= 0) break;
				off += written;
				this.#landedBytes += written;
			}
			complete = !buf || off === buf.length;
		} finally {
			if (!complete) this.#lost = true;
			// What is left belongs to the next file.
			if (this.#queue.length > 0) this.#flushBlocking();
		}
		return true;
	}

	/**
	 * The queued records up to the next rotation, removed from the queue even if
	 * writing them fails, so a broken file cannot make it grow without bound. Their
	 * file is open. Only called while no background write runs.
	 */
	#takeBatch(): Buffer | undefined {
		if (this.#flushTimer !== undefined) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = undefined;
		}
		const queue = this.#queue;
		const first = queue[0];
		if (!first) return undefined;
		if (this.#rotationDue(first.day)) this.#rotate(first.day);
		let text = "";
		let count = 0;
		do {
			const record = queue[count++]!;
			text += record.text;
			this.#activeBytes += record.bytes;
			this.#queuedBytes -= record.bytes;
		} while (count < queue.length && !this.#rotationDue(queue[count]!.day));
		this.#queue = queue.slice(count);
		if (!this.#file) {
			const activePath = this.#activePath!;
			this.#registerFile(activePath);
			this.#openFd(activePath);
		}
		if (this.#droppedBytes > 0) {
			const notice = `[log] dropped ${this.#droppedBytes} bytes: the disk did not keep up${os.EOL}`;
			this.#droppedBytes = 0;
			this.#activeBytes += Buffer.byteLength(notice, "utf8");
			text = notice + text;
		}
		return Buffer.from(text, "utf8");
	}

	/** Hand the next batch to a pool thread; what is logged meanwhile follows it. */
	#writeInBackground(): void {
		let buf: Buffer | undefined;
		try {
			buf = this.#takeBatch();
		} catch {
			// A file that cannot be opened loses its own batch, not the ones after it.
			this.#lost = true;
		}
		if (!buf) return;
		const records = buf;
		const file = this.#file!;
		const writing: BackgroundWrite = {
			records,
			file,
			startedAt: performance.now(),
			reported: false,
			lookFrom: this.#landedBytes,
			window: undefined,
			lookedAt: 0,
			deadline: undefined,
		};
		this.#writing = writing;
		file.pending++;
		const writeFrom = (off: number): void => {
			fs.write(file.fd, records, off, records.length - off, null, (error, written) => {
				// Once the records were seen in the file, only the descriptor is left to settle.
				if (this.#writing !== writing) return this.#release(file);
				if (!error) {
					this.#landedBytes += written;
					if (written > 0 && off + written < records.length) return writeFrom(off + written);
				}
				if (error || off + written < records.length) this.#lost = true;
				writing.reported = true;
				// Redirected output may have moved the end of the file. The next batch must
				// not be looked for before it, where an equal batch may already be.
				fs.fstat(file.fd, (statError, stats) => {
					this.#release(file);
					if (this.#writing !== writing) return;
					if (!statError) this.#landedBytes = stats.size;
					this.#writing = undefined;
					this.#flushFromTimer();
					if (this.#closed && !this.#writing) this.#closeFd();
				});
			});
		};
		writeFrom(0);
	}

	/**
	 * Read the part of the file where the background write's records belong, on a
	 * pool thread: on a slow disk even asking for the file's size can block.
	 */
	#look(writing: BackgroundWrite): void {
		const { file, records } = writing;
		const window = (writing.window ??= Buffer.alloc(records.length + LOOK_AHEAD_BYTES, UNREAD));
		writing.lookedAt = performance.now();
		file.pending++;
		fs.read(file.fd, window, 0, window.length, writing.lookFrom, () => this.#release(file));
	}

	/**
	 * Whether the background write is done, as far as its callback or a {@link #look}
	 * shows; the callback cannot run before this thread is idle. Never touches the disk.
	 */
	#hasLanded(writing: BackgroundWrite): boolean {
		if (writing.reported) return true;
		const { records, window } = writing;
		if (!window || window[records.length - 1] === UNREAD) return false;
		// Read before the search: a look may fill the rest of the window meanwhile.
		const full = window[window.length - 1] !== UNREAD;
		// Redirected terminal output is appended to the same file, so its size alone proves nothing.
		const at = window.indexOf(records);
		if (at >= 0) {
			this.#landedBytes = writing.lookFrom + at + records.length;
			return true;
		}
		if (full) {
			// All of it is other output: look further on, from where the records could still start.
			writing.lookFrom += window.length - records.length + 1;
			writing.window = undefined;
		}
		return false;
	}

	/**
	 * Block until no background write is running; false when it is still not done at its deadline. Time slept counts
	 * even when the clock does not show it: fake timers stop the clock, and nothing could interrupt an endless wait.
	 */
	#awaitBackgroundWrite(): boolean {
		const writing = this.#writing;
		if (!writing) return true;
		const waitingSince = performance.now();
		writing.deadline ??= waitingSince + BACKGROUND_WAIT_MS;
		const limitMs = Math.min(BACKGROUND_WAIT_MS, writing.deadline - waitingSince);
		let sleptMs = 0;
		let waitedMs = 0;
		let nextLookMs = 0;
		while (!this.#hasLanded(writing)) {
			if (waitedMs >= limitMs) return false;
			if (!writing.window || waitedMs >= nextLookMs) {
				this.#look(writing);
				// Ever less often: on a stuck disk each look may hold a pool thread.
				nextLookMs = waitedMs + Math.min(MAX_LOOK_INTERVAL_MS, 1 + waitedMs / 2);
			}
			Bun.sleepSync(1);
			sleptMs++;
			const now = performance.now();
			waitedMs = Math.max(sleptMs, now - waitingSince);
			// Unchanged while the clock runs; on a stopped one, later waits must not start over.
			writing.deadline = now + limitMs - waitedMs;
		}
		this.#writing = undefined;
		return true;
	}

	/**
	 * Much waits for the background write. If it is done, go on with the next
	 * batch; if it is stuck and too much waits, keep only the newest record, which
	 * says why a process ended.
	 */
	#relieve(writing: BackgroundWrite): void {
		if (this.#hasLanded(writing)) {
			this.#writing = undefined;
			this.#flushFromTimer();
			return;
		}
		const now = performance.now();
		const stuckAt = writing.startedAt + STUCK_AFTER_MS;
		// One look now and one once the write counts as stuck, not one per record: on
		// a stuck disk each may hold a pool thread.
		if (!writing.window || (now >= stuckAt && writing.lookedAt < stuckAt)) this.#look(writing);
		if (now < stuckAt || now - writing.lookedAt < LOOK_GRACE_MS || this.#queuedBytes <= MAX_WAITING_BYTES) return;
		const newest = this.#queue.at(-1);
		if (!newest || this.#queue.length === 1) return;
		this.#lost = true;
		this.#droppedBytes += this.#queuedBytes - newest.bytes;
		this.#queue = [newest];
		this.#queuedBytes = newest.bytes;
	}

	#flushFromTimer = (): void => {
		this.#flushTimer = undefined;
		try {
			this.#writeOut();
		} catch {
			// A background flush has no caller to report to; logging never throws.
		}
	};

	/**
	 * Write buffered records, then stop accepting records. What waits for a stuck
	 * write follows it, then the file closes. Returns what the final {@link flush} did.
	 */
	close(): boolean {
		if (this.#closed) return true;
		let complete = false;
		try {
			complete = this.flush();
		} catch {
			// Best-effort: a failed final write must not keep the descriptor open.
		}
		this.#closed = true;
		if (!this.#writing) this.#closeFd();
		return complete;
	}

	#rotationDue(day: string): boolean {
		return day !== this.#activeDay || this.#activeBytes > this.#maxBytes;
	}

	/** Move on to the file for a record of `day`. */
	#rotate(day: string): void {
		const dayChanged = day !== this.#activeDay;
		// Close the descriptor BEFORE the next file is registered, because
		// registration prunes beyond maxFiles — on Windows the pruned
		// predecessor cannot be deleted while still open, which would leak it.
		this.#closeFd();
		if (dayChanged) {
			this.#activeDay = day;
			this.#activeIndex = 0;
			this.#setActivePath(day, 0);
		}
		while (this.#activeBytes > this.#maxBytes) {
			this.#activeIndex++;
			this.#setActivePath(day, this.#activeIndex);
		}
	}

	#setActivePath(day: string, index: number): void {
		const suffix = index === 0 ? "" : `.${index}`;
		this.#activePath = path.join(
			this.#directory,
			`${this.#filenamePrefix}.${day}.${this.#filenameSuffix}.log${suffix}`,
		);
		try {
			this.#activeBytes = fs.statSync(this.#activePath).size;
		} catch {
			this.#activeBytes = 0;
		}
		this.#landedBytes = this.#activeBytes;
	}

	#registerFile(filePath: string): void {
		if (this.#files.includes(filePath)) return;
		this.#files.push(filePath);
		while (this.#files.length > this.#maxFiles) {
			const removed = this.#files.shift();
			if (!removed) break;
			try {
				fs.rmSync(removed, { force: true });
			} catch {
				// Retention is best-effort; the current record must still be written.
			}
		}
	}
}

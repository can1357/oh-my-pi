import * as fs from "node:fs";
import type { Writable } from "node:stream";
import { isRecord, logger, TempDir, toError } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";

const READ_BYTES = 64 * 1024;
// Undelivered bytes above which delivery must keep progressing; fits a maximum (64 MiB) v2 logical frame, about
// 87 MiB of chunk lines.
const DEFAULT_MAX_SPOOL_BYTES = 128 * 1024 * 1024;
// Appends move to a fresh spool file at this size, so delivered bytes are freed while a reader lags.
const DEFAULT_SEGMENT_BYTES = 16 * 1024 * 1024;
const DEFAULT_STALL_MS = 30_000;

export interface RpcOutputWriterOptions {
	/** Undelivered bytes above which delivery fails once it makes no progress for `stallMs`. */
	maxSpoolBytes?: number;
	/** Spool file size at which appends move to a new file. */
	segmentBytes?: number;
	/** While closing or over `maxSpoolBytes`, how long delivery may make no progress before it fails. */
	stallMs?: number;
}

/**
 * One streamed increment of a content block. Increments of the same block concatenate, so while the reader lags
 * consecutive ones collapse into a single frame instead of queueing a full message snapshot per token.
 */
export interface RpcStreamDelta {
	/** The message stream the increment belongs to; increments of different streams never merge. */
	key: string;
	type: string;
	contentIndex: number;
	delta: string;
	/** Encodes this increment's frame carrying `delta` in place of its own. */
	encode(delta: string): Iterable<string>;
}

interface HeldDelta {
	type: string;
	contentIndex: number;
	delta: string;
	lines: Iterable<string>;
}

function deltaEventOf(value: unknown): { type: string; contentIndex: number; delta: string } | undefined {
	if (!isRecord(value)) return undefined;
	const { type, contentIndex, delta } = value;
	if (type !== "text_delta" && type !== "thinking_delta" && type !== "toolcall_delta") return undefined;
	if (typeof contentIndex !== "number" || typeof delta !== "string") return undefined;
	return { type, contentIndex, delta };
}

/**
 * The streamed increment a session `message_update` or forwarded subagent `message_update` carries, or `undefined`
 * for any other frame. The returned `encode` rebuilds the same frame with a merged `delta`; every other field,
 * snapshots included, is this frame's.
 */
export function streamDeltaOf(frame: object, encode: (frame: object) => Iterable<string>): RpcStreamDelta | undefined {
	if (!isRecord(frame)) return undefined;
	if (frame.type === "message_update" && typeof frame.messageId === "string") {
		const event = frame.assistantMessageEvent;
		const increment = deltaEventOf(event);
		if (!increment || !isRecord(event)) return undefined;
		return {
			key: `message:${frame.messageId}`,
			...increment,
			encode: delta =>
				encode(delta === increment.delta ? frame : { ...frame, assistantMessageEvent: { ...event, delta } }),
		};
	}
	if (frame.type === "subagent_event" && isRecord(frame.payload) && typeof frame.payload.id === "string") {
		const payload = frame.payload;
		const update = payload.event;
		if (!isRecord(update) || update.type !== "message_update") return undefined;
		const event = update.assistantMessageEvent;
		const increment = deltaEventOf(event);
		if (!increment || !isRecord(event)) return undefined;
		return {
			key: `subagent:${payload.id}`,
			...increment,
			encode: delta =>
				encode(
					delta === increment.delta
						? frame
						: {
								...frame,
								payload: { ...payload, event: { ...update, assistantMessageEvent: { ...event, delta } } },
							},
				),
		};
	}
	return undefined;
}

interface Spool {
	dir: TempDir;
	file: BunFile;
	fd: number;
	read: number;
	written: number;
}

/**
 * Synchronous event producers spill to disk while the RPC reader applies backpressure. A burst may spool past
 * `maxSpoolBytes` before the pump gets an event-loop turn, so the limit fails only a reader that also stops
 * accepting writes; a reader that keeps draining is never cut off.
 */
export class RpcOutputWriter {
	/** Oldest first: the pump reads the head, appends go to the tail. */
	readonly #spools: Spool[] = [];
	#unread = 0;
	#blocked = false;
	#pumping = false;
	#pendingWrites = 0;
	#failure: Error | undefined;
	#closing = false;
	/** Latest merged increment per stream, encoded, held back while output is backlogged. */
	readonly #held = new Map<string, HeldDelta>();
	readonly #maxSpoolBytes: number;
	readonly #segmentBytes: number;
	readonly #stallMs: number;
	/** Armed while closing or over the spool limit; every completed write re-arms it. */
	#stallTimer: NodeJS.Timeout | undefined;
	#completion: { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | undefined;

	constructor(
		private readonly sink: Writable,
		private readonly onFailure: (error: Error) => void,
		options: RpcOutputWriterOptions = {},
	) {
		this.#maxSpoolBytes = options.maxSpoolBytes ?? DEFAULT_MAX_SPOOL_BYTES;
		this.#segmentBytes = options.segmentBytes ?? DEFAULT_SEGMENT_BYTES;
		this.#stallMs = options.stallMs ?? DEFAULT_STALL_MS;
		sink.on("drain", this.#onDrain);
		sink.on("error", this.#onError);
		sink.on("close", this.#onClose);
		process.once("exit", this.#onExit);
	}

	write(frames: Iterable<string>): void {
		if (this.#failure || this.#closing) return;
		try {
			this.#releaseHeld();
			this.#emit(frames);
		} catch (error) {
			this.#fail(error);
		}
	}

	/**
	 * Writes a streamed increment. While output is backlogged, consecutive increments of the same block merge into
	 * one held frame (concatenated `delta`, latest snapshots) that is written before any other frame or once the
	 * backlog drains, so the spool never stores a full snapshot per token. Increments of different streams may be
	 * reordered relative to each other; order within a stream and against every other frame is kept.
	 */
	writeDelta(update: RpcStreamDelta): void {
		if (this.#failure || this.#closing) return;
		try {
			const held = this.#held.get(update.key);
			if (held && held.type === update.type && held.contentIndex === update.contentIndex) {
				held.delta += update.delta;
				// Superseded lines are dropped unread; nothing has been emitted from them.
				held.lines = update.encode(held.delta);
				return;
			}
			if (held) {
				this.#held.delete(update.key);
				this.#emit(held.lines);
			}
			if (this.#backlogged) {
				const { type, contentIndex, delta } = update;
				this.#held.set(update.key, { type, contentIndex, delta, lines: update.encode(delta) });
			} else {
				this.#emit(update.encode(update.delta));
			}
		} catch (error) {
			this.#fail(error);
		}
	}

	async close(): Promise<void> {
		this.#closing = true;
		if (this.#failure) throw this.#failure;
		try {
			this.#releaseHeld();
		} catch (error) {
			this.#fail(error);
		}
		if (this.#failure) throw this.#failure;
		if (this.#pendingWrites || this.#spools.length || this.#pumping) {
			this.#completion ??= Promise.withResolvers<void>();
			this.#armStall();
			await this.#completion.promise;
		}
		this.sink.off("drain", this.#onDrain);
		this.sink.off("error", this.#onError);
		this.sink.off("close", this.#onClose);
		process.off("exit", this.#onExit);
	}

	get #backlogged(): boolean {
		return this.#blocked || this.#pumping || this.#spools.length > 0;
	}

	#emit(frames: Iterable<string>): void {
		for (const line of frames) {
			// A write callback can fail the output mid-batch; nothing after that may be spooled.
			if (this.#failure) return;
			if (this.#backlogged) this.#append(line);
			else this.#write(line);
		}
	}

	#releaseHeld(): void {
		if (this.#held.size === 0) return;
		for (const held of this.#held.values()) this.#emit(held.lines);
		this.#held.clear();
	}

	#write(bytes: string | Uint8Array): void {
		this.#pendingWrites++;
		this.#blocked = !this.sink.write(bytes, error => {
			this.#pendingWrites--;
			if (error) {
				this.#fail(error);
				return;
			}
			this.#stallTimer?.refresh();
			this.#settle();
		});
	}

	#append(line: string): void {
		const bytes = Buffer.from(line);
		let spool = this.#spools.at(-1);
		if (!spool || spool.written >= this.#segmentBytes) {
			const dir = TempDir.createSync("omp-rpc-output-");
			try {
				const file = dir.join("output");
				const handle = Bun.file(file);
				const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
				spool = { dir, file: handle, fd, read: 0, written: 0 };
			} catch (error) {
				dir.removeSync();
				throw error;
			}
			this.#spools.push(spool);
		}
		let offset = 0;
		// Event callbacks cannot await a disk write without retaining an unbounded queue.
		while (offset < bytes.length) {
			const written = fs.writeSync(spool.fd, bytes, offset, bytes.length - offset, spool.written);
			if (written === 0) throw new Error("RPC output spool write made no progress");
			offset += written;
			spool.written += written;
			this.#unread += written;
		}
		if (this.#unread > this.#maxSpoolBytes) this.#armStall();
	}

	#armStall(): void {
		this.#stallTimer ??= setTimeout(() => {
			this.#fail(new Error(`RPC output delivery made no progress for ${this.#stallMs}ms`));
		}, this.#stallMs);
	}

	#disarmStall(): void {
		clearTimeout(this.#stallTimer);
		this.#stallTimer = undefined;
	}

	#onDrain = (): void => {
		this.#blocked = false;
		void this.#pump();
	};

	#onError = (error: Error): void => this.#fail(error);
	#onClose = (): void => this.#fail(new Error("RPC output closed before delivery completed"));
	#onExit = (): void => {
		try {
			this.#removeSpools();
		} catch (error) {
			logger.warn("RPC output spool cleanup failed", { error: String(error) });
		}
	};

	async #pump(): Promise<void> {
		if (this.#pumping || this.#failure) return;
		this.#pumping = true;
		try {
			while (this.#spools.length && !this.#blocked && !this.#failure) {
				const spool = this.#spools[0];
				const end = Math.min(spool.written, spool.read + READ_BYTES);
				const bytes = await spool.file.slice(spool.read, end).bytes();
				if (this.#failure) break;
				if (bytes.length !== end - spool.read) throw new Error("RPC output spool ended before delivery completed");
				this.#unread -= end - spool.read;
				spool.read = end;
				if (!this.#closing && this.#unread <= this.#maxSpoolBytes) this.#disarmStall();
				this.#write(bytes);
				if (spool.read === spool.written) this.#removeSpool(spool);
			}
		} catch (error) {
			this.#fail(error);
		} finally {
			this.#pumping = false;
			// The backlog drained: held increments must not wait for the next frame.
			if (!this.#backlogged && !this.#failure) {
				try {
					this.#releaseHeld();
				} catch (error) {
					this.#fail(error);
				}
			}
			this.#settle();
		}
	}

	#removeSpool(spool: Spool): void {
		const index = this.#spools.indexOf(spool);
		if (index < 0) return;
		this.#spools.splice(index, 1);
		this.#unread -= spool.written - spool.read;
		try {
			fs.closeSync(spool.fd);
		} finally {
			spool.dir.removeSync();
		}
	}

	#removeSpools(): void {
		let failure: unknown;
		// Newest first: removal splices the array.
		for (let i = this.#spools.length - 1; i >= 0; i--) {
			try {
				this.#removeSpool(this.#spools[i]);
			} catch (error) {
				failure ??= error;
			}
		}
		if (failure !== undefined) throw failure;
	}

	#settle(): void {
		if (!this.#pendingWrites && !this.#spools.length && !this.#pumping && !this.#failure) {
			this.#disarmStall();
			this.#completion?.resolve();
		}
	}

	#fail(error: unknown): void {
		if (this.#failure) return;
		this.#disarmStall();
		this.#failure = toError(error);
		this.#held.clear();
		try {
			this.#removeSpools();
		} catch (cleanupError) {
			this.#failure = new AggregateError(
				[this.#failure, cleanupError],
				"RPC output failed and spool cleanup failed",
			);
		}
		this.#completion?.reject(this.#failure);
		process.off("exit", this.#onExit);
		this.onFailure(this.#failure);
	}
}

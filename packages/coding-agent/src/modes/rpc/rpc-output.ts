import * as fs from "node:fs";
import type { Writable } from "node:stream";
import { isRecord, logger, TempDir, toError } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";

const READ_BYTES = 64 * 1024;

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

/** Synchronous event producers spill to disk while the RPC reader applies backpressure. */
export class RpcOutputWriter {
	#spool: Spool | undefined;
	#blocked = false;
	#pumping = false;
	#pendingWrites = 0;
	#failure: Error | undefined;
	#closing = false;
	/** Latest merged increment per stream, encoded, held back while output is backlogged. */
	readonly #held = new Map<string, HeldDelta>();
	#completion: { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | undefined;

	constructor(
		private readonly sink: Writable,
		private readonly onFailure: (error: Error) => void,
	) {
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
		if (this.#pendingWrites || this.#spool || this.#pumping) {
			this.#completion ??= Promise.withResolvers<void>();
			await this.#completion.promise;
		}
		this.sink.off("drain", this.#onDrain);
		this.sink.off("error", this.#onError);
		this.sink.off("close", this.#onClose);
		process.off("exit", this.#onExit);
	}

	get #backlogged(): boolean {
		return this.#blocked || this.#pumping || this.#spool !== undefined;
	}

	#emit(frames: Iterable<string>): void {
		for (const line of frames) {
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
			if (error) this.#fail(error);
			else this.#settle();
		});
	}

	#append(line: string): void {
		if (!this.#spool) {
			const dir = TempDir.createSync("@omp-rpc-output-");
			try {
				const file = dir.join("output");
				const handle = Bun.file(file);
				const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
				this.#spool = { dir, file: handle, fd, read: 0, written: 0 };
			} catch (error) {
				dir.removeSync();
				throw error;
			}
		}
		const spool = this.#spool;
		const bytes = Buffer.from(line);
		let offset = 0;
		// Event callbacks cannot await a disk write without retaining an unbounded queue.
		while (offset < bytes.length) {
			const written = fs.writeSync(spool.fd, bytes, offset, bytes.length - offset, spool.written);
			if (written === 0) throw new Error("RPC output spool write made no progress");
			offset += written;
			spool.written += written;
		}
	}

	#onDrain = (): void => {
		this.#blocked = false;
		void this.#pump();
	};

	#onError = (error: Error): void => this.#fail(error);
	#onClose = (): void => this.#fail(new Error("RPC output closed before delivery completed"));
	#onExit = (): void => {
		try {
			this.#removeSpool();
		} catch (error) {
			logger.warn("RPC output spool cleanup failed", { error: String(error) });
		}
	};

	async #pump(): Promise<void> {
		if (this.#pumping || this.#failure) return;
		this.#pumping = true;
		try {
			while (this.#spool && !this.#blocked && !this.#failure) {
				const spool = this.#spool;
				const end = Math.min(spool.written, spool.read + READ_BYTES);
				const bytes = await spool.file.slice(spool.read, end).bytes();
				if (this.#failure) break;
				if (bytes.length !== end - spool.read) throw new Error("RPC output spool ended before delivery completed");
				spool.read = end;
				this.#write(bytes);
				if (spool.read === spool.written) this.#removeSpool();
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

	#removeSpool(): void {
		const spool = this.#spool;
		if (!spool) return;
		this.#spool = undefined;
		try {
			fs.closeSync(spool.fd);
		} finally {
			spool.dir.removeSync();
		}
	}

	#settle(): void {
		if (!this.#pendingWrites && !this.#spool && !this.#pumping && !this.#failure) this.#completion?.resolve();
	}

	#fail(error: unknown): void {
		if (this.#failure) return;
		this.#failure = toError(error);
		this.#held.clear();
		try {
			this.#removeSpool();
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

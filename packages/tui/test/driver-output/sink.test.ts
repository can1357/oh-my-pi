import { describe, expect, it, spyOn, vi } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { STREAM_RESET } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { CONPTY_CHUNK_BYTES, chunkForConPTY, streamSink } from "@oh-my-pi/pi-tui/driver/output/sink";
import { encodeTsp } from "@oh-my-pi/pi-tui/native/apc";
import { KittyTerminal } from "kitty-vt-wasm";

function fakeStream() {
	const writes: string[] = [];
	return {
		writes,
		stream: { write: (data: string) => (writes.push(data), true), writableLength: 42, once: () => {} },
	};
}

/** A Node-like stream that every write backpressures until the test calls `drain()`. */
function backpressuredStream(extra: { isTTY?: boolean; fd?: number } = {}) {
	const events = new EventEmitter();
	const writes: string[] = [];
	const stream = {
		...extra,
		writableNeedDrain: false,
		write(data: string) {
			writes.push(data);
			stream.writableNeedDrain = true;
			return false;
		},
		once: (event: "drain", listener: () => void) => events.once(event, listener),
	};
	const drain = (): void => {
		stream.writableNeedDrain = false;
		events.emit("drain");
	};
	return { stream, writes, drain };
}

/** A file in a new temporary directory, opened for writing, to give a sink its fd; disposal closes and removes both. */
async function outputFile() {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ui-sink-"));
	const file = path.join(dir, "out.bin");
	const handle = await fs.promises.open(file, "w");
	return {
		fd: handle.fd,
		text: () => Bun.file(file).text(),
		size: async () => (await fs.promises.stat(file)).size,
		async [Symbol.asyncDispose]() {
			await handle.close();
			await fs.promises.rm(dir, { recursive: true, force: true });
		},
	};
}

/**
 * Fails the next fd write with `code`. `failed` settles right after the sink's completion callback ran; disposal
 * restores `fs.write`.
 */
function failNextWrite(code: string): { readonly failed: Promise<void>; [Symbol.dispose](): void } {
	const failed = Promise.withResolvers<void>();
	const write = spyOn(fs, "write").mockImplementationOnce(
		Object.assign(
			(...args: unknown[]) => {
				const callback = args.at(-1);
				queueMicrotask(() => {
					if (typeof callback === "function") callback(Object.assign(new Error(code), { code }), 0);
					failed.resolve();
				});
			},
			{ __promisify__: fs.write.__promisify__ },
		),
	);
	return { failed: failed.promise, [Symbol.dispose]: () => write.mockRestore() };
}

/** A TTY stream that takes every write and never needs a drain. */
function acceptingStream(fd: number) {
	const writes: string[] = [];
	const stream = {
		isTTY: true,
		fd,
		writableNeedDrain: false,
		write: (data: string) => (writes.push(data), true),
		once: () => {},
	};
	return { stream, writes, drain: () => {} };
}

/**
 * A TTY stream sink whose first fd write fails with EINVAL, so it falls back to stream writes. The stream backpressures
 * every write until `drain()`; with `backpressure: false` it is an {@link acceptingStream}.
 */
async function fallbackSink(options: { admits?: () => boolean; backpressure?: boolean } = {}) {
	const { backpressure = true, ...sinkOptions } = options;
	const out = await outputFile();
	const failing = failNextWrite("EINVAL");
	const { stream, writes, drain } = backpressure
		? backpressuredStream({ isTTY: true, fd: out.fd })
		: acceptingStream(out.fd);
	return {
		sink: streamSink(stream, { conpty: () => false, ...sinkOptions }),
		writes,
		drain,
		failed: failing.failed,
		async [Symbol.asyncDispose]() {
			failing[Symbol.dispose]();
			await out[Symbol.asyncDispose]();
		},
	};
}

/**
 * Makes the OS hold the next fd write: its bytes land at once, and its completion waits for `release()`. `completed`
 * settles right after the sink's completion callback ran; `calls()` counts every `fs.write` from now on. Disposal
 * releases the write and restores `fs.write`.
 */
function holdNextWrite(): {
	readonly release: () => void;
	readonly completed: Promise<void>;
	readonly calls: () => number;
	[Symbol.dispose](): void;
} {
	const released = Promise.withResolvers<void>();
	const completed = Promise.withResolvers<void>();
	const write = spyOn(fs, "write").mockImplementationOnce(
		Object.assign(
			(...args: unknown[]) => {
				const callback = args.at(-1);
				if (typeof callback !== "function") throw new Error("fs.write without a callback");
				const written: unknown = Reflect.apply(fs.writeSync, fs, args.slice(0, -1));
				void released.promise.then(() => {
					Reflect.apply(callback, undefined, [null, written, args[1]]);
					completed.resolve();
				});
			},
			{ __promisify__: fs.write.__promisify__ },
		),
	);
	return {
		release: () => released.resolve(),
		completed: completed.promise,
		calls: () => write.mock.calls.length,
		[Symbol.dispose]() {
			released.resolve();
			write.mockRestore();
		},
	};
}

describe("streamSink", () => {
	it("splits large writes for a ConPTY host at line terminators, keeping every byte", () => {
		const row = `\x1b[2;1Hrow ${"é".repeat(30)}\r`;
		const text = row.repeat(1 + Math.floor(CONPTY_CHUNK_BYTES / Buffer.byteLength(row)));
		const { writes, stream } = fakeStream();
		streamSink(stream, { conpty: () => true }).write(text);
		expect(writes).toHaveLength(2);
		expect(writes.join("")).toBe(text);
		for (const chunk of writes) {
			expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(CONPTY_CHUNK_BYTES);
			expect(chunk).toEndWith("\r");
		}
	});

	it("never splits a CRLF pair or a surrogate pair", () => {
		const text = `${"a".repeat(9)}\r\n${"😀".repeat(10)}`;
		const chunks = chunkForConPTY(text, 10);
		for (const chunk of chunks) {
			expect(chunk.endsWith("\r")).toBe(false);
			expect(/[\ud800-\udbff]$/.test(chunk)).toBe(false);
		}
		expect(chunks.join("")).toBe(text);
	});

	it("writes once outside ConPTY and reports the backlog", () => {
		const { writes, stream } = fakeStream();
		const sink = streamSink(stream, { conpty: () => false });
		sink.write("x".repeat(CONPTY_CHUNK_BYTES * 2));
		expect(writes).toHaveLength(1);
		expect(sink.pending()).toBe(42);
	});

	it("logs writes to PI_TUI_WRITE_LOG with clipboard payloads reduced to their length", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-"));
		const log = path.join(dir, "writes.log");
		try {
			const { stream } = fakeStream();
			streamSink(stream, { logPath: log }).write("a\x1b]52;c;c2VjcmV0\x07b");
			expect(fs.readFileSync(log, "utf8")).toBe("a\x1b]52;c;<8 bytes>\x07b");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("coalesces async fd writes in FIFO order, propagates fatal fd errors, and drops a stale backlog for sync writes", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-fd-"));
		try {
			const outPath = path.join(dir, "fifo.bin");
			const fd = fs.openSync(outPath, "w");
			try {
				const errors: unknown[] = [];
				const sink = streamSink(
					{ write: () => true, once: () => {}, isTTY: true, fd },
					{ conpty: () => false, onError: err => errors.push(err) },
				);
				sink.write("first-");
				sink.write("second-");
				sink.write("third");
				let drainCalled = false;
				sink.onDrain(() => {
					drainCalled = true;
				});
				await sink.flush();
				expect(drainCalled).toBe(true);
				expect(sink.pending()).toBe(0);
				expect(fs.readFileSync(outPath, "utf8")).toBe("first-second-third");
				expect(errors).toEqual([]);

				// Switching to sync writes drops unstarted async chunks and writes synchronously.
				sink.write("A".repeat(80 * 1024));
				sink.syncWrites?.("drop");
				expect(sink.pending()).toBe(0);
				await sink.flush();
				sink.write("!RESTORE!");
				const content = fs.readFileSync(outPath, "utf8");
				expect(content).toContain(`${STREAM_RESET}!RESTORE!`);
				// At most the single 64KB chunk already in-flight + reset prefix was written; the trailing 16KB was discarded.
				expect(content.length).toBeLessThan(`first-second-third${STREAM_RESET}!RESTORE!`.length + 64 * 1024 + 1);
				sink.write("!SYNC_TAIL!");
				expect(fs.readFileSync(outPath, "utf8")).toEndWith("!SYNC_TAIL!");

				// Even when a sync write runs immediately while an async write is still in-flight,
				// reset prefix and payload are emitted in one writeSync call without interleaving.
				sink.asyncWrites?.();
				sink.write("B".repeat(70 * 1024));
				sink.syncWrites?.("drop");
				sink.write("!AFTER_DISCARD!");
				await sink.flush();
				const after = fs.readFileSync(outPath, "utf8");
				expect(after).toContain(`${STREAM_RESET}!AFTER_DISCARD!`);
				expect(after).toEndWith("!AFTER_DISCARD!");

				// A flush() registered inside an onDrain callback for a second write must not resolve on the first drain.
				sink.asyncWrites?.();
				let secondFlushed = false;
				let secondFlushPromise: Promise<void> | undefined;
				sink.write("batch-one-");
				sink.onDrain(() => {
					sink.write("batch-two");
					secondFlushPromise = sink.flush().then(() => {
						secondFlushed = true;
					});
					expect(secondFlushed).toBe(false);
				});
				await sink.flush();
				await secondFlushPromise;
				expect(secondFlushed).toBe(true);
				expect(fs.readFileSync(outPath, "utf8")).toEndWith("batch-one-batch-two");
			} finally {
				fs.closeSync(fd);
			}

			// "flush" delivers a teardown queued behind a backlog instead of dropping it. Appending keeps the
			// in-flight async write and the sync remainder from overwriting each other, whichever lands first.
			const flushPath = path.join(dir, "flush.bin");
			const appendFd = fs.openSync(flushPath, "a");
			try {
				const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd: appendFd });
				sink.write("F".repeat(100 * 1024));
				sink.write("!TEARDOWN!");
				sink.syncWrites?.("flush");
				expect(sink.pending()).toBe(0);
				await sink.flush();
				const flushed = await Bun.file(flushPath).text();
				expect(flushed).toContain(STREAM_RESET);
				expect(flushed.split("!TEARDOWN!").length - 1).toBe(1);
				expect(flushed).toEndWith(STREAM_RESET);
			} finally {
				fs.closeSync(appendFd);
			}

			// Sub-check: syncWrites("flush") with inFlightBytes > 0 and unsentBytes === 0 arms needsSyncReset for a subsequent write.
			const flushResetPath = path.join(dir, "flush-reset.bin");
			const resetFd = fs.openSync(flushResetPath, "a");
			try {
				const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd: resetFd });
				sink.write("F".repeat(100 * 1024));
				sink.syncWrites?.("flush");
				sink.write("!RESTORE!");
				await sink.flush();
				const resetFlushed = await Bun.file(flushResetPath).text();
				expect(resetFlushed).toContain(`${STREAM_RESET}!RESTORE!`);
			} finally {
				fs.closeSync(resetFd);
			}

			// Read-only fd triggers fatal EBADF via onError without racing on closed fd reuse.
			const roPath = path.join(dir, "readonly.bin");
			fs.writeFileSync(roPath, "");
			const roFd = fs.openSync(roPath, "r");
			try {
				const errors: unknown[] = [];
				const brokenSink = streamSink(
					{ write: () => true, once: () => {}, isTTY: true, fd: roFd },
					{ onError: err => errors.push(err) },
				);
				brokenSink.write("hello");
				await brokenSink.flush();
				expect(errors.length).toBe(1);
				expect(() => brokenSink.write("after-error")).toThrow();
			} finally {
				fs.closeSync(roFd);
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("ends asynchronous writes between escape sequences, never inside a TSP chunk another writer would corrupt", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-cut-"));
		const write = spyOn(fs, "write");
		try {
			const outPath = path.join(dir, "out.bin");
			const fd = fs.openSync(outPath, "w");
			try {
				const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd }, { conpty: () => false });
				const frame = encodeTsp("f", JSON.stringify({ text: "é".repeat(100 * 1024) }), undefined, 15 * 1024);
				sink.write("prompt\r\n");
				sink.write(frame);
				await sink.flush();
				expect(fs.readFileSync(outPath, "utf8")).toBe(`prompt\r\n${frame}`);
				const writes = write.mock.calls.map((call: unknown[]) => {
					const [, buf, offset, length] = call;
					if (!(buf instanceof Uint8Array) || typeof offset !== "number" || typeof length !== "number")
						throw new Error("fs.write was called without a buffer slice");
					return Buffer.from(buf).toString("latin1", offset, offset + length);
				});
				expect(writes.length).toBeGreaterThan(3);
				for (const written of writes) expect(written.endsWith("\x1b\\") || written.endsWith("\r\n")).toBe(true);
			} finally {
				fs.closeSync(fd);
			}
		} finally {
			write.mockRestore();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("still delivers a small tail kept by dropQueued() while an EAGAIN retry is pending", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-tail-"));
		const eagain = Promise.withResolvers<void>();
		const failWithEagain = Object.assign(
			(...args: unknown[]) => {
				const callback = args.at(-1);
				queueMicrotask(() => {
					if (typeof callback === "function") callback(Object.assign(new Error("EAGAIN"), { code: "EAGAIN" }), 0);
					eagain.resolve();
				});
			},
			{ __promisify__: fs.write.__promisify__ },
		);
		const write = spyOn(fs, "write").mockImplementationOnce(failWithEagain);
		vi.useFakeTimers();
		try {
			const outPath = path.join(dir, "out.bin");
			const fd = fs.openSync(outPath, "w");
			try {
				const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd }, { conpty: () => false });
				sink.write("restore");
				await eagain.promise;
				expect(sink.dropQueued?.()).toBe("flushed");
				// The EAGAIN retry must still be armed to write the kept tail.
				vi.advanceTimersByTime(10);
				await sink.flush();
				expect(fs.readFileSync(outPath, "utf8")).toBe("restore");
			} finally {
				fs.closeSync(fd);
			}
		} finally {
			vi.useRealTimers();
			write.mockRestore();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes nothing of a small tail discardQueued() drops while an EAGAIN retry is pending", async () => {
		await using out = await outputFile();
		const eagain = Promise.withResolvers<void>();
		const failWithEagain = Object.assign(
			(...args: unknown[]) => {
				const callback = args.at(-1);
				queueMicrotask(() => {
					if (typeof callback === "function") callback(Object.assign(new Error("EAGAIN"), { code: "EAGAIN" }), 0);
					eagain.resolve();
				});
			},
			{ __promisify__: fs.write.__promisify__ },
		);
		const write = spyOn(fs, "write").mockImplementationOnce(failWithEagain);
		vi.useFakeTimers();
		try {
			const sink = streamSink(
				{ write: () => true, once: () => {}, isTTY: true, fd: out.fd },
				{ conpty: () => false },
			);
			sink.write("stale frame");
			await eagain.promise;
			sink.discardQueued?.();
			vi.advanceTimersByTime(10);
			await sink.flush();
			expect(sink.pending()).toBe(0);
		} finally {
			vi.useRealTimers();
			write.mockRestore();
		}
		expect(await out.text()).toBe("");
	});

	it("calls onIdle back only once a batch its drain callback queued has gone out", async () => {
		await using out = await outputFile();
		using held = holdNextWrite();
		const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd: out.fd }, { conpty: () => false });
		const batch = "Z".repeat(100 * 1024);
		sink.write("first");
		sink.onDrain(() => sink.write(batch));
		// pending() reads 0 also before the drain callback queued the batch: what has gone out is on disk.
		const idle = Promise.withResolvers<number>();
		sink.onIdle?.(() => idle.resolve(fs.fstatSync(out.fd).size));
		held.release();
		expect(await idle.promise).toBe("first".length + batch.length);
		expect(await out.text()).toBe(`first${batch}`);
	});

	it("keeps a flush a drain callback started pending until the write it queued completes", async () => {
		await using out = await outputFile();
		const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd: out.fd }, { conpty: () => false });
		sink.write("batch-one-");
		// The first write is already with the OS; the hold takes the write the drain callback queues.
		using held = holdNextWrite();
		const callbackRan = Promise.withResolvers<void>();
		let flushed = false;
		sink.onDrain(() => {
			sink.write("batch-two");
			void sink.flush().then(() => {
				flushed = true;
			});
			callbackRan.resolve();
		});
		await callbackRan.promise;
		await Promise.resolve();
		expect(held.calls()).toBe(1);
		expect(flushed).toBe(false);
		held.release();
		await held.completed;
		await Promise.resolve();
		expect(flushed).toBe(true);
		expect(await out.text()).toBe("batch-one-batch-two");
	});

	it("never calls an idle callback whose wait was cancelled", async () => {
		await using out = await outputFile();
		using held = holdNextWrite();
		const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd: out.fd }, { conpty: () => false });
		sink.write("first");
		let cancelledRan = false;
		const cancel = sink.onIdle?.(() => {
			cancelledRan = true;
		});
		const idle = Promise.withResolvers<void>();
		sink.onIdle?.(idle.resolve);
		cancel?.();
		held.release();
		await idle.promise;
		expect(cancelledRan).toBe(false);
	});

	it("calls an idle callback back once a fatal write error ends it", async () => {
		await using out = await outputFile();
		using failing = failNextWrite("EIO");
		const errors: unknown[] = [];
		const sink = streamSink(
			{ write: () => true, once: () => {}, isTTY: true, fd: out.fd },
			{ conpty: () => false, onError: error => errors.push(error) },
		);
		sink.write("first");
		let idle = 0;
		sink.onIdle?.(() => idle++);
		expect(idle).toBe(0);
		await failing.failed;
		expect(errors).toHaveLength(1);
		expect(idle).toBe(1);
	});

	it("calls an idle callback back once dropQueued drops a backlog no write carries", async () => {
		await using out = await outputFile();
		using failing = failNextWrite("EAGAIN");
		vi.useFakeTimers();
		try {
			const sink = streamSink(
				{ write: () => true, once: () => {}, isTTY: true, fd: out.fd },
				{ conpty: () => false },
			);
			sink.write("F".repeat(16 * 1024));
			await failing.failed;
			let idle = 0;
			sink.onIdle?.(() => idle++);
			expect(idle).toBe(0);
			expect(sink.dropQueued?.()).toBe("dropped");
			expect(idle).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("calls an idle callback back once discardQueued drops its queue", async () => {
		await using out = await outputFile();
		using failing = failNextWrite("EAGAIN");
		vi.useFakeTimers();
		try {
			const sink = streamSink(
				{ write: () => true, once: () => {}, isTTY: true, fd: out.fd },
				{ conpty: () => false },
			);
			sink.write("F".repeat(16 * 1024));
			await failing.failed;
			let idle = 0;
			sink.onIdle?.(() => idle++);
			expect(idle).toBe(0);
			sink.discardQueued?.();
			expect(idle).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("settles its waits and reports the error when its fallback's stream write throws", async () => {
		await using out = await outputFile();
		using failing = failNextWrite("EINVAL");
		const errors: unknown[] = [];
		const sink = streamSink(
			{
				isTTY: true,
				fd: out.fd,
				write() {
					throw new Error("EPIPE");
				},
				once: () => {},
			},
			{ conpty: () => false, onError: error => errors.push(error) },
		);
		sink.write("first");
		let idle = 0;
		sink.onIdle?.(() => idle++);
		let flushed = false;
		void sink.flush().then(() => {
			flushed = true;
		});
		await failing.failed;
		await Promise.resolve();
		expect(idle).toBe(1);
		expect(flushed).toBe(true);
		expect(errors).toHaveLength(1);
	});

	it("reports a stream sink idle at once while its stream still needs drain", () => {
		const { stream, writes, drain } = backpressuredStream();
		const sink = streamSink(stream);
		sink.write("first");
		sink.onDrain(() => sink.write("second"));
		let idle = 0;
		sink.onIdle?.(() => idle++);
		expect(idle).toBe(1);
		drain();
		expect(writes).toEqual(["first", "second"]);
		expect(idle).toBe(1);
	});

	it("settles at its fallback to stream writes an idle wait made before it, while the stream still needs drain", async () => {
		await using fallback = await fallbackSink();
		const { sink, writes, drain } = fallback;
		sink.write("first");
		sink.onDrain(() => sink.write("second"));
		let idle = 0;
		sink.onIdle?.(() => idle++);
		expect(idle).toBe(0);
		await fallback.failed;
		expect(idle).toBe(1);
		drain();
		expect(writes).toEqual(["first", "second"]);
		expect(idle).toBe(1);
	});

	it("settles a flush that a stream sink's drain callback started only once the batch it wrote has drained", async () => {
		const { stream, writes, drain } = backpressuredStream();
		const sink = streamSink(stream);
		sink.write("first");
		let flushed = false;
		sink.onDrain(() => {
			sink.write("second");
			void sink.flush().then(() => {
				flushed = true;
			});
		});
		drain();
		await Promise.resolve();
		expect(writes).toEqual(["first", "second"]);
		expect(flushed).toBe(false);
		drain();
		await Promise.resolve();
		expect(flushed).toBe(true);
	});

	it("after falling back to stream writes, settles a flush its drain callback started only once the batch it wrote has drained", async () => {
		await using fallback = await fallbackSink();
		const { sink, writes, drain } = fallback;
		sink.write("first");
		let flushed = false;
		sink.onDrain(() => {
			sink.write("second");
			void sink.flush().then(() => {
				flushed = true;
			});
		});
		await fallback.failed;
		expect(writes).toEqual(["first"]);
		drain();
		await Promise.resolve();
		expect(writes).toEqual(["first", "second"]);
		expect(flushed).toBe(false);
		drain();
		await Promise.resolve();
		expect(flushed).toBe(true);
	});

	it("reports idle at once after falling back to stream writes while its stream still needs drain", async () => {
		await using fallback = await fallbackSink();
		const { sink, drain } = fallback;
		sink.write("first");
		await fallback.failed;
		let idle = 0;
		sink.onIdle?.(() => idle++);
		expect(idle).toBe(1);
		drain();
		expect(idle).toBe(1);
	});

	it("keeps a stream flush and drain callback pending when syncWrites is called after fd fallback", async () => {
		await using fallback = await fallbackSink();
		const { sink, drain } = fallback;
		sink.write("A");
		await fallback.failed;
		let flushed = false;
		void sink.flush().then(() => {
			flushed = true;
		});
		let drains = 0;
		sink.onDrain(() => drains++);
		sink.syncWrites?.("flush");
		sink.syncWrites?.("drop");
		await Promise.resolve();
		expect(flushed).toBe(false);
		expect(drains).toBe(0);
		drain();
		await Promise.resolve();
		expect(flushed).toBe(true);
		expect(drains).toBe(1);
	});

	it("keeps a flush made before its fallback to stream writes pending through syncWrites until the stream drains", async () => {
		await using fallback = await fallbackSink();
		const { sink, drain } = fallback;
		sink.write("first");
		let flushed = false;
		void sink.flush().then(() => {
			flushed = true;
		});
		await fallback.failed;
		sink.syncWrites?.("flush");
		sink.syncWrites?.("drop");
		await Promise.resolve();
		expect(flushed).toBe(false);
		drain();
		await Promise.resolve();
		expect(flushed).toBe(true);
	});

	it("settles a flush made before its fallback to stream writes at once when the stream needs no drain", async () => {
		await using fallback = await fallbackSink({ backpressure: false });
		const { sink, writes } = fallback;
		sink.write("first");
		let flushed = false;
		void sink.flush().then(() => {
			flushed = true;
		});
		await fallback.failed;
		await Promise.resolve();
		expect(writes).toEqual(["first"]);
		expect(flushed).toBe(true);
	});

	it("starts no write of its queue while its owner does not admit its writes", async () => {
		await using out = await outputFile();
		using held = holdNextWrite();
		let open = true;
		const sink = streamSink(
			{ write: () => true, once: () => {}, isTTY: true, fd: out.fd },
			{ conpty: () => false, admits: () => open },
		);
		sink.write("F".repeat(256 * 1024));
		open = false;
		held.release();
		await held.completed;
		expect(held.calls()).toBe(1);
		expect(await out.size()).toBe(64 * 1024);
		sink.discardQueued?.();
		await sink.flush();
	});

	it("writes no replay after a write it cut off while its owner does not admit its writes", async () => {
		await using out = await outputFile();
		using held = holdNextWrite();
		let open = true;
		const sink = streamSink(
			{ write: () => true, once: () => {}, isTTY: true, fd: out.fd },
			{ conpty: () => false, admits: () => open },
		);
		sink.write("first");
		expect(sink.syncWrites?.("flush")).toBe("in-flight");
		const size = await out.size();
		open = false;
		held.release();
		await held.completed;
		expect(await out.size()).toBe(size);
		await sink.flush();
	});

	it("hands its unsent bytes to no stream when it falls back while its owner does not admit its writes", async () => {
		let open = true;
		await using fallback = await fallbackSink({ admits: () => open });
		fallback.sink.write("frame");
		open = false;
		await fallback.failed;
		expect(fallback.writes).toEqual([]);
	});

	it("closes a hyperlink a dropped backlog cut off without moving the cursor", () => {
		const term = KittyTerminal.createSync({ columns: 20, rows: 6, scrollback: 0 });
		term.write("\x1b[4;6H");
		// A dropped backlog can end inside a hyperlink: its OSC never terminated.
		term.write("\x1b]8;;https://example.com/a");
		term.write(`${STREAM_RESET}X`);
		expect({ x: term.cursor.x, y: term.cursor.y }).toEqual({ x: 6, y: 3 });
		expect(term.line(3).trimEnd()).toBe("     X");
		expect(term.cell(5, 3)?.hyperlinkId).toBe(0);
	});
});

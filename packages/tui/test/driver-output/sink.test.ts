import { describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { STREAM_RESET } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { CONPTY_CHUNK_BYTES, chunkForConPTY, streamSink } from "@oh-my-pi/pi-tui/driver/output/sink";
import { encodeTsp } from "@oh-my-pi/pi-tui/native/apc";
import { KittyTerminal } from "kitty-vt-wasm";

function fakeStream() {
	const writes: string[] = [];
	const callbacks: (() => void)[] = [];
	return {
		writes,
		callbacks,
		stream: {
			write: (data: string, callback?: () => void) => {
				writes.push(data);
				if (callback) callbacks.push(callback);
				return true;
			},
			writableLength: 42,
			once: () => {},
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

	it("writes once outside ConPTY and reports pending bytes until the write completes", () => {
		const { writes, stream, callbacks } = fakeStream();
		const sink = streamSink(stream, { conpty: () => false });
		const data = "x".repeat(CONPTY_CHUNK_BYTES * 2);
		sink.write(data);
		expect(writes).toHaveLength(1);
		expect(writes[0]).toBe(data);
		expect(sink.pending()).toBe(Buffer.byteLength(data));
		for (const callback of callbacks.splice(0)) callback();
		expect(sink.pending()).toBe(0);
	});

	it("waits for the last stream write completion even when backpressure flags read drained", () => {
		const callbacks: (() => void)[] = [];
		const stream = {
			write: (_data: string, callback?: () => void) => {
				if (callback) callbacks.push(callback);
				return true;
			},
			writableLength: 32 * 1024,
			writableNeedDrain: false,
			once: () => {},
		};
		const sink = streamSink(stream, { conpty: () => false });
		sink.write("x".repeat(32 * 1024));
		expect(sink.pending()).toBe(32 * 1024);
		let drained = false;
		sink.onDrain(() => {
			drained = true;
		});
		expect(drained).toBe(false);
		callbacks.shift()!();
		expect(drained).toBe(true);
		expect(sink.pending()).toBe(0);
	});

	it("runs drain callbacks when a stream invokes write completion inline", () => {
		const stream = {
			write: (_data: string, callback?: () => void) => {
				callback?.();
				return true;
			},
			once: () => {},
		};
		const sink = streamSink(stream, { conpty: () => false });
		sink.write("inline");
		expect(sink.pending()).toBe(0);
		const drained = vi.fn();
		sink.onDrain(drained);
		expect(drained).toHaveBeenCalledTimes(1);
	});

	it("keeps drain waiters pending until a dropped in-flight fd write completes", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-held-"));
		const fd = fs.openSync(path.join(dir, "held.bin"), "w");
		let release: (() => void) | undefined;
		const write = spyOn(fs, "write").mockImplementationOnce(((...args: unknown[]) => {
			const callback = args.at(-1) as (error: null, written: number) => void;
			const length = args[3] as number;
			release = () => callback(null, length);
		}) as typeof fs.write);
		try {
			const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd }, { conpty: () => false });
			sink.write("x".repeat(60 * 1024));
			expect(release).toBeDefined();
			let drained = false;
			sink.onDrain(() => {
				drained = true;
			});
			expect(sink.dropQueued?.()).toBe("in-flight");
			expect(drained).toBe(false);
			release!();
			await sink.flush();
			expect(drained).toBe(true);
			expect(sink.pending()).toBe(0);
		} finally {
			write.mockRestore();
			fs.closeSync(fd);
			fs.rmSync(dir, { recursive: true, force: true });
		}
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

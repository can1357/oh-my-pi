import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { OutputLease } from "@oh-my-pi/pi-tui/driver/lease";
import { CONPTY_CHUNK_BYTES, type StreamSink, type TtyStream } from "@oh-my-pi/pi-tui/driver/output/sink";
import { startProcessDriver } from "@oh-my-pi/pi-tui/testing/process-driver";
import { heldFileSink } from "./held-file-sink";

/** A tty stream on `fd`: a `streamSink` over it writes asynchronously to the descriptor. */
function ttyOn(fd: number): TtyStream {
	return { write: () => true, once: () => {}, isTTY: true, fd };
}

/** A file in a fresh directory, opened with `flags`; `cleanup()` closes and removes both. */
function tempFile(flags: string) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-lease-"));
	const file = path.join(dir, "out.bin");
	fs.writeFileSync(file, "");
	const fd = fs.openSync(file, flags);
	return {
		fd,
		text: () => fs.readFileSync(file, "utf8"),
		cleanup: () => {
			fs.closeSync(fd);
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

/**
 * A terminal that reads nothing until `drain()`: writes queue, `flush()` waits on a gate that `open()` opens, drain
 * callbacks run at `drain()`, and idle callbacks run once nothing is queued after them.
 */
function busySink() {
	let queued = 0;
	let drains: (() => void)[] = [];
	let idlers: (() => void)[] = [];
	const gate = Promise.withResolvers<void>();
	const sink: StreamSink = {
		write: () => {
			queued++;
		},
		flush: () => gate.promise,
		pending: () => queued,
		onDrain: callback => {
			if (queued === 0) callback();
			else drains.push(callback);
		},
		onIdle: callback => {
			if (queued === 0) {
				callback();
				return () => {};
			}
			idlers.push(callback);
			return () => {
				idlers = idlers.filter(idler => idler !== callback);
			};
		},
		discardQueued: () => {
			queued = 0;
		},
	};
	return {
		sink,
		drain: () => {
			queued = 0;
			const drained = drains;
			drains = [];
			for (const callback of drained) callback();
			if (queued > 0) return;
			const idle = idlers;
			idlers = [];
			for (const idler of idle) idler();
		},
		open: () => gate.resolve(),
	};
}

interface Settlement {
	state: "pending" | "fulfilled" | "rejected";
	reason: unknown;
}

/** Where `promise` stands, read without awaiting it. */
function track(promise: Promise<void>): Settlement {
	const seen: Settlement = { state: "pending", reason: undefined };
	promise.then(
		() => {
			seen.state = "fulfilled";
		},
		(reason: unknown) => {
			seen.state = "rejected";
			seen.reason = reason;
		},
	);
	return seen;
}

/** Lets `count` microtask turns run. */
async function turns(count: number): Promise<void> {
	for (let i = 0; i < count; i++) await Promise.resolve();
}

describe("OutputLease", () => {
	it("is revoked by a driver's claim after its own driver released it and its hand-back ended", async () => {
		const held = heldFileSink();
		try {
			const lease = OutputLease.overSink(held.sink);
			lease.claim(() => {});
			await held.sink.flush();
			const submitted = held.holdNext();
			lease.write("F".repeat(256 * 1024));
			await submitted;
			lease.release();
			lease.endHandBack();
			const term = await startProcessDriver();
			const claimed = held.size();
			held.release();
			await held.sink.flush();
			expect(held.size()).toBe(claimed);
			expect(lease.revoked).toBe(true);
			expect(lease.holds()).toBe(false);
			await term.driver.stop();
		} finally {
			held.cleanup();
		}
	});

	it("reports a sink failure to no handler once a later lease claimed inside that failure", async () => {
		const target = tempFile("r");
		try {
			const stale = OutputLease.overStream(ttyOn(target.fd), {});
			const next = OutputLease.overSink({ write: () => {}, flush: async () => {} });
			const staleErrors: unknown[] = [];
			const nextErrors: unknown[] = [];
			stale.claim(error => staleErrors.push(error));
			stale.write("x");
			const claimed = Promise.withResolvers<void>();
			stale.newWaits().onDrain(() => {
				next.claim(error => nextErrors.push(error));
				claimed.resolve();
			});
			await claimed.promise;
			await turns(2);
			expect(staleErrors).toEqual([]);
			expect(nextErrors).toEqual([]);
			expect(next.holds()).toBe(true);
		} finally {
			target.cleanup();
		}
	});

	it("reports a sink failure to the driver holding it and settles its hand-back's flush", async () => {
		const target = tempFile("r");
		try {
			const lease = OutputLease.overStream(ttyOn(target.fd), {});
			const errors: unknown[] = [];
			lease.claim(error => errors.push(error));
			lease.beginHandBack();
			lease.write("x");
			await lease.flush();
			expect(errors.map(error => (error as NodeJS.ErrnoException).code)).toEqual(["EBADF"]);
			expect(lease.waits).toBe(0);
		} finally {
			target.cleanup();
		}
	});

	it("writes in ConPTY-sized pieces once its driver says a pseudoconsole reads the terminal", async () => {
		const target = tempFile("w");
		const write = spyOn(fs, "write");
		try {
			const lease = OutputLease.overStream(ttyOn(target.fd), {});
			lease.claim(() => {});
			lease.conpty = true;
			const row = `\x1b[2;1H${"r".repeat(120)}\r\n`;
			const data = row.repeat(Math.ceil((40 * 1024) / row.length));
			lease.write(data);
			await lease.newWaits().flush();
			expect(target.text()).toBe(data);
			const lengths = write.mock.calls.map((call: unknown[]) => call[3]);
			expect(lengths.length).toBeGreaterThanOrEqual(3);
			for (const length of lengths) expect(length).toBeLessThanOrEqual(CONPTY_CHUNK_BYTES);
		} finally {
			write.mockRestore();
			target.cleanup();
		}
	});

	it("settles its hand-back's flush when the hand-back ends over a sink that never reports idle", async () => {
		const gate = Promise.withResolvers<void>();
		const lease = OutputLease.overSink({ write: () => {}, flush: () => gate.promise });
		lease.claim(() => {});
		lease.beginHandBack();
		const flushed = track(lease.flush());
		lease.endHandBack();
		await turns(1);
		expect(flushed.state).toBe("fulfilled");
		expect(lease.waits).toBe(0);
		gate.resolve();
	});

	it("keeps a hand-back's flush until its sink's flush completes, then nothing", async () => {
		const held = heldFileSink();
		try {
			const lease = OutputLease.overSink(held.sink);
			lease.claim(() => {});
			lease.beginHandBack();
			await held.sink.flush();
			const submitted = held.holdNext();
			lease.write("F".repeat(256 * 1024));
			await submitted;
			const flushed = lease.flush();
			expect(lease.waits).toBe(1);
			held.release();
			await flushed;
			expect(lease.waits).toBe(0);
		} finally {
			held.cleanup();
		}
	});

	it("settles its hand-back's flush when the hand-back ends, and lets the terminal go once its sink is idle", async () => {
		const busy = busySink();
		const lease = OutputLease.overSink(busy.sink);
		lease.claim(() => {});
		lease.beginHandBack();
		lease.write("x");
		const flushed = track(lease.flush());
		lease.endHandBack();
		await turns(1);
		expect(flushed.state).toBe("fulfilled");
		expect(lease.waits).toBe(0);
		expect(lease.holds()).toBe(true);
		busy.drain();
		expect(lease.holds()).toBe(false);
		busy.open();
		await turns(2);
		expect(lease.holds()).toBe(false);
		expect(lease.waits).toBe(0);
	});

	it("forwards a rejected sink flush to its hand-back", async () => {
		const failure = new Error("EPIPE");
		const lease = OutputLease.overSink({ write: () => {}, flush: () => Promise.reject(failure) });
		lease.claim(() => {});
		lease.beginHandBack();
		const flushed = track(lease.flush());
		await turns(5);
		expect(flushed).toEqual({ state: "rejected", reason: failure });
		expect(lease.waits).toBe(0);
	});

	it("settles its hand-back's flush when a later lease claims the terminal", async () => {
		const held = heldFileSink();
		try {
			const lease = OutputLease.overSink(held.sink);
			lease.claim(() => {});
			lease.beginHandBack();
			await held.sink.flush();
			const submitted = held.holdNext();
			lease.write("F".repeat(256 * 1024));
			await submitted;
			const flushed = track(lease.flush());
			OutputLease.overSink({ write: () => {}, flush: async () => {} }).claim(() => {});
			await turns(1);
			expect(lease.waits).toBe(0);
			expect(flushed.state).toBe("fulfilled");
		} finally {
			held.cleanup();
		}
	});

	it("keeps holding the terminal when a hand-back begins again before its sink was idle", async () => {
		const busy = busySink();
		const lease = OutputLease.overSink(busy.sink);
		lease.claim(() => {});
		lease.write("x");
		lease.beginHandBack();
		lease.endHandBack();
		lease.beginHandBack();
		const flushed = track(lease.flush());
		busy.drain();
		await turns(1);
		expect(lease.holds()).toBe(true);
		expect(flushed.state).toBe("pending");
	});

	it("drops a flush whose signal aborts, before or after the call, without settling it", async () => {
		const held = heldFileSink();
		try {
			const lease = OutputLease.overSink(held.sink);
			lease.claim(() => {});
			lease.beginHandBack();
			await held.sink.flush();
			const submitted = held.holdNext();
			lease.write("F".repeat(256 * 1024));
			await submitted;
			const giveUp = new AbortController();
			const given = track(lease.flush(giveUp.signal));
			giveUp.abort();
			expect(lease.waits).toBe(0);
			const late = track(lease.flush(giveUp.signal));
			expect(lease.waits).toBe(0);
			held.release();
			await held.sink.flush();
			await turns(2);
			expect(given.state).toBe("pending");
			expect(late.state).toBe("pending");
		} finally {
			held.cleanup();
		}
	});
});

describe("SinkWaits", () => {
	it("relays a running driver's drain callbacks and flushes until its sink drains, then holds none", async () => {
		const held = heldFileSink();
		try {
			const lease = OutputLease.overSink(held.sink);
			lease.claim(() => {});
			const waits = lease.newWaits();
			await held.sink.flush();
			const submitted = held.holdNext();
			lease.write("F".repeat(256 * 1024));
			await submitted;
			let drained = 0;
			waits.onDrain(() => drained++);
			const flushed = waits.flush();
			expect(waits.size).toBe(2);
			held.release();
			await flushed;
			expect(drained).toBe(1);
			expect(waits.size).toBe(0);
			let idle = 0;
			waits.onDrain(() => idle++);
			expect(idle).toBe(1);
			expect(waits.size).toBe(0);
		} finally {
			held.cleanup();
		}
	});

	it("takes no entry once closed", async () => {
		const busy = busySink();
		const lease = OutputLease.overSink(busy.sink);
		lease.claim(() => {});
		lease.write("x");
		const waits = lease.newWaits();
		waits.close();
		const flushed = track(waits.flush());
		expect(waits.size).toBe(0);
		await turns(1);
		expect(flushed.state).toBe("fulfilled");
		let drained = 0;
		waits.onDrain(() => drained++);
		expect(drained).toBe(1);
		expect(waits.size).toBe(0);
	});
});

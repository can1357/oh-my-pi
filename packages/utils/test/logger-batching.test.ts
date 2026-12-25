import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as logger from "../src/logger";
import { RotatingFileSink } from "../src/logger/rotating-file";

const FLUSH_BYTES = 64 * 1024;
/** The real calls, for the simulated disk; the tests spy on the ones in `fs`. */
const { writeSync, readSync, fstatSync } = fs;

let dir: string;
let writeSpy: Mock<typeof fs.writeSync>;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-logger-batching-"));
	writeSpy = spyOn(fs, "writeSync");
});

afterEach(() => {
	vi.useRealTimers();
	writeSpy.mockRestore();
	logger.setTransports({ console: false, file: false });
	fs.rmSync(dir, { recursive: true, force: true });
});

/** Bytes passed to each `fs.writeSync` call so far (the sink passes Buffers with an offset). */
function writtenSizes(): number[] {
	return writeSpy.mock.calls.map(([, data, offset]: unknown[]) => {
		const size =
			typeof data === "string" ? Buffer.byteLength(data) : data instanceof Uint8Array ? data.byteLength : 0;
		return size - (typeof offset === "number" ? offset : 0);
	});
}

/** The `message` of every record in `directory`'s log files, in file order. */
function messages(directory: string): string[] {
	return fs
		.readdirSync(directory)
		.sort()
		.flatMap(name => fs.readFileSync(path.join(directory, name), "utf8").split(os.EOL))
		.filter(line => line.length > 0)
		.map(line => {
			const entry: { message: string } = JSON.parse(line);
			return entry.message;
		});
}

describe("logger file batching", () => {
	test("buffers debug records and writes them in one call, creating the file only then", () => {
		logger.setTransports({ console: false, file: dir });
		for (let index = 0; index < 200; index++) logger.debug("batched-debug", { index });
		expect(writeSpy).not.toHaveBeenCalled();
		expect(fs.readdirSync(dir)).toEqual([]);
		logger.flush();
		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect(messages(dir)).toHaveLength(200);
	});

	test("the flush timer writes a pending batch once, one second after the first buffered record", () => {
		vi.useFakeTimers();
		logger.setTransports({ console: false, file: dir });
		for (let index = 0; index < 50; index++) logger.debug("timer-debug", { index });
		vi.advanceTimersByTime(999);
		expect(writeSpy).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect(messages(dir)).toHaveLength(50);
		vi.advanceTimersByTime(5_000);
		expect(writeSpy).toHaveBeenCalledTimes(1);
	});

	test("a burst above the size threshold writes once per 64 KiB, not once per record", () => {
		logger.setTransports({ console: false, file: dir });
		const count = 5_000;
		for (let index = 0; index < count; index++) logger.debug("burst-debug", { index, padding: "p".repeat(64) });
		const burstWrites = writtenSizes();
		logger.flush();
		const fileBytes = fs.readdirSync(dir).reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
		expect(burstWrites.length).toBeGreaterThan(0);
		expect(burstWrites.length).toBeLessThanOrEqual(Math.floor(fileBytes / FLUSH_BYTES));
		for (const size of burstWrites) expect(size).toBeGreaterThanOrEqual(FLUSH_BYTES);
		expect(messages(dir)).toHaveLength(count);
	});

	test("warn and error records reach disk at once, after the records buffered before them", () => {
		logger.setTransports({ console: false, file: dir });
		logger.debug("debug-1");
		logger.info("info-2");
		expect(writeSpy).not.toHaveBeenCalled();
		logger.warn("warn-3");
		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect(messages(dir)).toEqual(["debug-1", "info-2", "warn-3"]);
		logger.debug("debug-4");
		logger.error("error-5");
		expect(writeSpy).toHaveBeenCalledTimes(2);
		expect(messages(dir)).toEqual(["debug-1", "info-2", "warn-3", "debug-4", "error-5"]);
	});

	test("closing the transport writes the pending records", () => {
		logger.setTransports({ console: false, file: dir });
		logger.debug("pending-1");
		logger.info("pending-2");
		expect(fs.readdirSync(dir)).toEqual([]);
		logger.setTransports({ console: false, file: false });
		expect(messages(dir)).toEqual(["pending-1", "pending-2"]);
	});
});

describe("background log writes", () => {
	type Done = (error: Error | null, result: number) => void;
	/** Background writes the disk has not finished: `land` puts one in the file, `report` tells the sink, `finish` does both, `fail` reports an error. */
	let stuck: { fd: number; land(): number; report(written: number): void; finish(): void; fail(): void }[];
	/** Finished background reads whose callbacks wait until the thread is idle. */
	let reads: (() => void)[];
	/** Blocking calls that can wait for the disk without writing a record. */
	let blockingLooks: Mock<(...args: never[]) => unknown>[];
	let sink: RotatingFileSink;

	const DAY = "2026-01-01";
	const log = (day = DAY, directory = dir) => path.join(directory, `omp.${day}.1234.log`);
	const lines = (file = log()) => fs.readFileSync(file, "utf8").split(os.EOL).slice(0, -1);

	function openSink(directory = dir, maxBytes = 100 * 1024 * 1024, batchBytes = FLUSH_BYTES): RotatingFileSink {
		const opened = new RotatingFileSink({
			directory,
			filenamePrefix: "omp",
			filenameSuffix: "1234",
			maxBytes,
			maxFiles: 20,
			batch: { intervalMs: 60_000, maxBytes: batchBytes },
		});
		opened.background = true;
		return opened;
	}

	/** The oldest background write; fails the test when records were written some other way. */
	function takeStuck() {
		expect(stuck.length, "background writes running").toBeGreaterThan(0);
		return stuck.shift()!;
	}

	/** Run `body` on a clock that only `sleepSync` and `body` itself advance; `onSleep` runs in each sleep. */
	function withClock(body: (clock: { ms: number }) => void, onSleep?: (clock: { ms: number }) => void): void {
		const clock = { ms: 0 };
		const now = spyOn(performance, "now").mockImplementation(() => clock.ms);
		const sleep = spyOn(Bun, "sleepSync").mockImplementation(ms => {
			clock.ms += Number(ms);
			onSleep?.(clock);
		});
		try {
			body(clock);
		} finally {
			sleep.mockRestore();
			now.mockRestore();
		}
	}

	beforeEach(() => {
		stuck = [];
		reads = [];
		const idle = () => {
			for (const report of reads.splice(0)) report();
		};
		spyOn(fs, "write").mockImplementation(((
			fd: number,
			data: Uint8Array,
			offset: number,
			length: number,
			_position: null,
			done: Done,
		) => {
			const land = () => writeSync(fd, data, offset, length);
			const report = (written: number) => {
				idle();
				done(null, written);
			};
			stuck.push({
				fd,
				land,
				report,
				finish: () => report(land()),
				fail: () => {
					idle();
					done(new Error("ENOSPC: no space left on device"), 0);
				},
			});
		}) as unknown as typeof fs.write);
		// A pool thread fills the buffer at once, but its callback needs this thread.
		spyOn(fs, "read").mockImplementation(((
			fd: number,
			data: Uint8Array,
			offset: number,
			length: number,
			position: number,
			done: Done,
		) => {
			const read = readSync(fd, data, offset, length, position);
			reads.push(() => done(null, read));
		}) as unknown as typeof fs.read);
		spyOn(fs, "fstat").mockImplementation(((fd: number, done: (error: null, stats: fs.Stats) => void) =>
			done(null, fstatSync(fd))) as unknown as typeof fs.fstat);
		blockingLooks = [spyOn(fs, "fstatSync"), spyOn(fs, "readSync")];
		sink = openSink();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sink.background = false;
		sink.close();
	});

	test("a warning does not block on the disk, and later records follow it in order", () => {
		sink.write("first", false, DAY);
		sink.write("second", true, DAY);
		sink.write("third", true, DAY);
		expect(writeSpy).not.toHaveBeenCalled();
		expect(stuck).toHaveLength(1);
		takeStuck().finish();
		takeStuck().finish();
		expect(lines()).toEqual(["first", "second", "third"]);
	});

	test("no log call asks the disk anything on the calling thread, not even with too much waiting", () => {
		const padding = "p".repeat(1024 * 1024);
		withClock(clock => {
			for (const record of ["one", "two", "three"]) {
				sink.write(record, true, DAY);
				takeStuck().finish();
			}
			sink.write("running", true, DAY);
			clock.ms += 1_000;
			for (let index = 0; index < 6; index++) {
				sink.write(padding, true, DAY);
				clock.ms += 100;
			}
			sink.flush();
		});
		expect(writeSpy).not.toHaveBeenCalled();
		for (const look of blockingLooks) expect(look).not.toHaveBeenCalled();
		while (stuck.length > 0) takeStuck().finish();
	});

	test("flush waits for the running write and puts the newest record after it", () => {
		sink.write("running", true, DAY);
		sink.write("fatal", true, DAY);
		// The write lands while flush blocks this thread, so its callback cannot run.
		withClock(
			() => sink.flush(),
			() => stuck.shift()?.land(),
		);
		expect(lines()).toEqual(["running", "fatal"]);
	});

	test.each([
		["closing during a stuck write keeps its batch out of the next opened file", ""],
		["closing does so too when redirected output has grown the log past the batch", "o".repeat(4096)],
	])("%s", (_name, redirected) => {
		sink.write("late", true, DAY);
		sink.write("behind it", true, DAY);
		fs.appendFileSync(log(), redirected);
		withClock(() => sink.close());
		const other = fs.openSync(path.join(dir, "other"), "w");
		const first = takeStuck();
		first.finish();
		takeStuck().finish();
		fs.closeSync(other);
		expect(fs.readFileSync(path.join(dir, "other"), "utf8")).toBe("");
		expect(fs.readFileSync(log(), "utf8")).toBe(`${redirected}late${os.EOL}behind it${os.EOL}`);
		expect(() => fs.fstatSync(first.fd)).toThrow("EBADF");
	});

	test.each([
		["while background mode is on", true],
		["after it was turned off", false],
	])("flush gives up on a stuck disk with only buffered records waiting, %s", (_name, background) => {
		sink.write("buffered", false, DAY);
		sink.background = background;
		withClock(clock => {
			expect(sink.flush()).toBe(false);
			expect(sink.flush()).toBe(false);
			expect(clock.ms).toBeWithin(1_990, 2_010);
		});
		expect(writeSpy).not.toHaveBeenCalled();
		takeStuck().finish();
		expect(lines()).toEqual(["buffered"]);
		expect(sink.flush()).toBe(true);
	});

	test.each<[string, () => void]>([
		[
			"a background write failed",
			() => {
				sink.write("lost", true, DAY);
				takeStuck().fail();
			},
		],
		[
			"a blocking write fell short",
			() => {
				sink.background = false;
				writeSpy.mockReturnValueOnce(0);
				sink.write("lost", true, DAY);
				sink.background = true;
			},
		],
		[
			"the log could not be opened",
			() => {
				spyOn(fs, "openSync").mockImplementationOnce(() => {
					throw new Error("EMFILE: too many open files");
				});
				sink.write("lost", true, DAY);
			},
		],
		[
			"waiting records were dropped",
			() => {
				withClock(clock => {
					sink.write("running", true, DAY);
					clock.ms += 1_000;
					for (let index = 0; index < 5; index++) {
						sink.write("p".repeat(1024 * 1024), false, DAY);
						clock.ms += 100;
					}
				});
				while (stuck.length > 0) takeStuck().finish();
			},
		],
	])("the next flush, and only that one, reports a loss from before it: %s", (_name, lose) => {
		lose();
		expect(sink.flush()).toBe(false);
		sink.write("kept", true, DAY);
		takeStuck().finish();
		expect(sink.flush()).toBe(true);
		expect(lines().at(-1)).toBe("kept");
	});

	test("one flush waits 2 s in total, not once for each write", () => {
		sink.write("running", true, DAY);
		sink.write("next day", false, "2026-01-02");
		withClock(
			clock => {
				expect(sink.flush()).toBe(false);
				expect(clock.ms).toBeWithin(1_990, 2_010);
			},
			clock => {
				if (clock.ms >= 1_500 && stuck.length === 1 && lines().length === 0) stuck.shift()!.land();
			},
		);
		takeStuck().finish();
		expect(lines(log("2026-01-02"))).toEqual(["next day"]);
	});

	test("flush finds its running write behind any amount of redirected output", () => {
		sink.write("running", true, DAY);
		sink.write("fatal", true, DAY);
		fs.appendFileSync(log(), `${"x".repeat(1024 * 1024)}${os.EOL}`);
		withClock(
			() => sink.flush(),
			clock => {
				if (clock.ms >= 50) stuck.shift()?.land();
			},
		);
		expect(lines().slice(1)).toEqual(["running", "fatal"]);
	});

	test("flush does not mistake an earlier equal record for its running write", () => {
		sink.write("same", true, DAY);
		fs.appendFileSync(log(), `redirected${os.EOL}`);
		takeStuck().finish();
		sink.write("same", true, DAY);
		sink.write("fatal", true, DAY);
		withClock(() => sink.flush());
		expect(writeSpy).not.toHaveBeenCalled();
		takeStuck().finish();
		takeStuck().finish();
		expect(lines()).toEqual(["redirected", "same", "same", "fatal"]);
	});

	test("after background mode ends, a warning is on disk when the call returns, behind the write still running", () => {
		sink.write("running", true, DAY);
		sink.background = false;
		withClock(
			() => sink.write("after", true, DAY),
			() => stuck.shift()?.land(),
		);
		expect(lines()).toEqual(["running", "after"]);
	});

	test("after a failed write, flush still waits for a slow one, so the fatal record is saved", () => {
		sink.write("lost", true, DAY);
		takeStuck().fail();
		sink.write("slow", true, DAY);
		sink.write("fatal", true, DAY);
		withClock(
			() => sink.flush(),
			clock => {
				if (clock.ms >= 150) stuck.shift()?.land();
			},
		);
		expect(lines()).toEqual(["slow", "fatal"]);
	});

	test("flushes behind a stuck write give up after 2 s in total, without a blocking write to the same file", () => {
		sink.write("running", true, DAY);
		sink.write("fatal", true, DAY);
		withClock(clock => {
			sink.flush();
			sink.flush();
			expect(clock.ms).toBeLessThanOrEqual(2_000);
		});
		expect(writeSpy).not.toHaveBeenCalled();
		takeStuck().finish();
		takeStuck().finish();
		expect(lines()).toEqual(["running", "fatal"]);
	});

	describe("while the clock stands still, as under fake timers", () => {
		/** Run `body` on a clock that never moves; `onSleep` gets the number of sleeps so far. */
		function withFrozenClock(body: () => void, onSleep?: (sleeps: number) => void): void {
			let sleeps = 0;
			withClock(body, clock => {
				clock.ms = 0;
				// The wait blocks the thread, so the runner's timeout could not end it.
				if (++sleeps > 10_000) throw new Error("the flush never ends");
				onSleep?.(sleeps);
			});
		}

		test("a warning still finds a running write that lands after the first look", () => {
			sink.write("running", true, DAY);
			sink.background = false;
			withFrozenClock(
				() => sink.write("after", true, DAY),
				sleeps => {
					if (sleeps === 5) stuck.shift()!.land();
				},
			);
			expect(lines()).toEqual(["running", "after"]);
		});

		test("flushes still give up on a stuck write after 2 s of sleeping in total", () => {
			let slept = 0;
			sink.write("running", true, DAY);
			withFrozenClock(
				() => {
					expect(sink.flush()).toBe(false);
					expect(sink.flush()).toBe(false);
				},
				sleeps => {
					slept = sleeps;
				},
			);
			expect(slept).toBeWithin(1_990, 2_010);
			takeStuck().finish();
			expect(lines()).toEqual(["running"]);
		});
	});

	test("a full file rotates although records keep arriving during every write", () => {
		const records = Array.from({ length: 40 }, (_, index) => `${index}`.padEnd(300, "x"));
		const writeAll = (name: string, background: boolean) => {
			const directory = path.join(dir, name);
			fs.mkdirSync(directory);
			const rotating = openSink(directory, 1_000, 500);
			rotating.background = background;
			records.forEach((record, index) => {
				rotating.write(record);
				if (index % 3 === 2) stuck.shift()?.finish();
			});
			withClock(
				() => rotating.close(),
				() => stuck.shift()?.land(),
			);
			return fs
				.readdirSync(directory)
				.sort()
				.map(file => [file, fs.readFileSync(path.join(directory, file), "utf8")]);
		};
		expect(writeAll("background", true)).toEqual(writeAll("foreground", false));
	});

	test("at a day change each record goes to the file of its own day", () => {
		sink.write("old", false, DAY);
		sink.write("new", true, "2026-01-02");
		while (stuck.length > 0) takeStuck().finish();
		expect(lines()).toEqual(["old"]);
		expect(lines(log("2026-01-02"))).toEqual(["new"]);
	});

	test("a day change behind a stuck write keeps the order and never writes to a closed descriptor", () => {
		sink.write("old 1", true, DAY);
		sink.write("old 2", false, DAY);
		sink.write("new", true, "2026-01-02");
		withClock(() => sink.flush());
		expect(writeSpy).not.toHaveBeenCalled();
		// The first write reaches the file, but its callback is still due when flush moves on to the next day.
		const first = takeStuck();
		const landed = first.land();
		const reports = [() => first.report(landed)];
		withClock(
			() => expect(sink.flush()).toBe(true),
			() => {
				const next = stuck.shift();
				if (!next) return;
				const written = next.land();
				reports.push(() => next.report(written));
			},
		);
		expect(lines(log("2026-01-02"))).toEqual(["new"]);
		const other = fs.openSync(path.join(dir, "other"), "w");
		expect(other).not.toBe(first.fd);
		for (const report of reports) report();
		expect(() => fs.fstatSync(first.fd)).toThrow("EBADF");
		sink.write("newer", true, "2026-01-02");
		takeStuck().finish();
		fs.closeSync(other);
		expect(fs.readFileSync(path.join(dir, "other"), "utf8")).toBe("");
		expect(lines()).toEqual(["old 1", "old 2"]);
		expect(lines(log("2026-01-02"))).toEqual(["new", "newer"]);
	});

	test("a burst in one turn loses nothing on a healthy disk", () => {
		vi.restoreAllMocks();
		const records = Array.from({ length: 6_000 }, (_, index) => `${index}`.padEnd(1_000, "x"));
		for (const record of records) sink.write(record, false, DAY);
		sink.close();
		expect(lines()).toEqual(records);
	});

	test("a burst after a long turn loses nothing when its write landed, although a pool thread needs time to see it", () => {
		const records = Array.from({ length: 8 }, (_, index) => `${index}`.padEnd(1024 * 1024, "x"));
		const readNow = (fs.read as unknown as Mock<(...args: unknown[]) => void>).getMockImplementation()!;
		const waiting: { due: number; args: unknown[] }[] = [];
		withClock(
			clock => {
				const settle = () => {
					while (waiting[0] && waiting[0].due <= clock.ms) readNow(...waiting.shift()!.args);
				};
				spyOn(fs, "read").mockImplementation(((...args: unknown[]) => {
					waiting.push({ due: clock.ms + 20, args });
				}) as unknown as typeof fs.read);
				sink.write("running", true, DAY);
				takeStuck().land();
				clock.ms += 1_000;
				for (const record of records) {
					sink.write(record, false, DAY);
					stuck.shift()?.land();
					clock.ms += 5;
					settle();
				}
				spyOn(fs, "read").mockImplementation(readNow as unknown as typeof fs.read);
				for (const { args } of waiting.splice(0)) readNow(...args);
				sink.close();
			},
			() => stuck.shift()?.land(),
		);
		expect(lines()).toEqual(["running", ...records]);
	});

	test("a stuck disk drops waiting records but keeps the newest one", () => {
		const padding = "p".repeat(1024 * 1024);
		withClock(clock => {
			sink.write("running", true, DAY);
			clock.ms += 1_000;
			for (let index = 0; index < 4; index++) {
				sink.write(padding, false, DAY);
				clock.ms += 100;
			}
			sink.write("fatal", true, DAY);
		});
		takeStuck().finish();
		takeStuck().finish();
		const text = fs.readFileSync(log(), "utf8");
		expect(text).toContain("[log] dropped ");
		expect(lines().at(-1)).toBe("fatal");
		expect(text.length).toBeLessThan(padding.length * 2);
	});

	test("the notice counts every byte dropped behind one stuck write, and the next one starts at zero", () => {
		const record = "x".repeat(1024 * 1024);
		const notices = () =>
			[...fs.readFileSync(log(), "utf8").matchAll(/dropped (\d+) bytes/g)].map(match => Number(match[1]));
		/** Bytes logged behind one stuck write that are not in the file after it. */
		const missingBehindStuckWrite = (count: number): number => {
			const before = fs.existsSync(log()) ? fs.readFileSync(log(), "utf8").split(record).length : 1;
			withClock(clock => {
				sink.write("running", true, DAY);
				clock.ms += 1_000;
				for (let index = 0; index < count; index++) {
					sink.write(record, false, DAY);
					clock.ms += 100;
				}
			});
			while (stuck.length > 0) takeStuck().finish();
			const kept = fs.readFileSync(log(), "utf8").split(record).length - before;
			return (count - kept) * (record.length + os.EOL.length);
		};
		// Four records exceed the limit; after a drop one is kept, so 14 records drop four times.
		const first = missingBehindStuckWrite(14);
		expect(first).toBeGreaterThan(3 * 3 * record.length);
		expect(notices()).toEqual([first]);
		const second = missingBehindStuckWrite(5);
		expect(notices()).toEqual([first, second]);
	});
});

test("RotatingFileSink batching rotates at maxBytes exactly as an unbatched sink does, with one write per file", () => {
	const records = Array.from({ length: 10 }, (_, index) => `${index}`.padEnd(300, "x"));
	const writeAll = (name: string, batched: boolean) => {
		const directory = path.join(dir, name);
		fs.mkdirSync(directory);
		writeSpy.mockClear();
		const sink = new RotatingFileSink({
			directory,
			filenamePrefix: "omp",
			filenameSuffix: "1234",
			maxBytes: 1_000,
			maxFiles: 5,
			batch: batched ? { intervalMs: 60_000, maxBytes: FLUSH_BYTES } : undefined,
		});
		for (const record of records) sink.write(record);
		sink.close();
		const names = fs.readdirSync(directory).sort();
		return {
			writes: writeSpy.mock.calls.length,
			files: names.map(file => [file, fs.readFileSync(path.join(directory, file), "utf8")]),
		};
	};
	const unbatched = writeAll("unbatched", false);
	const batched = writeAll("batched", true);
	expect(batched.files).toEqual(unbatched.files);
	expect(batched.files).toHaveLength(3);
	expect(unbatched.writes).toBe(records.length);
	expect(batched.writes).toBe(batched.files.length);
});

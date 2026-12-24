import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as logger from "../src/logger";
import { RotatingFileSink } from "../src/logger/rotating-file";

const FLUSH_BYTES = 64 * 1024;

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
	type WriteDone = (error: Error | null, written: number) => void;
	/** Background writes the disk has not finished: `land` puts one in the file, `report` tells the sink, `finish` does both, `fail` reports an error. */
	let stuck: { land(): number; report(written: number): void; finish(): void; fail(): void }[];
	let asyncSpy: Mock<typeof fs.write>;

	/** Run `body` on a clock that only `sleepSync` and `body` itself advance; `onSleep` runs in each sleep. */
	function withClock(body: (clock: { ms: number }) => void, onSleep?: () => void): void {
		const clock = { ms: 0 };
		const now = spyOn(performance, "now").mockImplementation(() => clock.ms);
		const sleep = spyOn(Bun, "sleepSync").mockImplementation(ms => {
			clock.ms += Number(ms);
			onSleep?.();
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
		asyncSpy = spyOn(fs, "write").mockImplementation(((
			fd: number,
			data: Uint8Array,
			offset: number,
			length: number,
			_position: null,
			done: WriteDone,
		) => {
			const land = () => fs.writeSync(fd, data, offset, length);
			stuck.push({
				land,
				report: written => done(null, written),
				finish: () => done(null, land()),
				fail: () => done(new Error("ENOSPC: no space left on device"), 0),
			});
		}) as unknown as typeof fs.write);
		logger.setTransports({ console: false, file: dir });
		logger.setBackgroundWrites(true);
	});

	afterEach(() => {
		logger.setBackgroundWrites(false);
		asyncSpy.mockRestore();
	});

	test("a warning does not block on the disk, and later records follow it in order", () => {
		logger.debug("first");
		logger.warn("second");
		logger.error("third");
		expect(writeSpy).not.toHaveBeenCalled();
		expect(stuck).toHaveLength(1);
		stuck.shift()!.finish();
		stuck.shift()!.finish();
		expect(messages(dir)).toEqual(["first", "second", "third"]);
	});

	test("flush waits for the running write and puts the newest record after it", () => {
		logger.warn("running");
		logger.error("fatal");
		// The write lands while flush blocks this thread, so its callback cannot run.
		const sleep = spyOn(Bun, "sleepSync").mockImplementation(() => {
			stuck.shift()?.land();
		});
		try {
			logger.flush();
		} finally {
			sleep.mockRestore();
		}
		expect(messages(dir)).toEqual(["running", "fatal"]);
	});

	test.each([
		["closing during a stuck write keeps its batch out of the next opened file", ""],
		["closing does so too when redirected output has grown the log past the batch", "o".repeat(4096)],
	])("%s", (_name, redirected) => {
		logger.warn("late");
		logger.warn("behind it");
		const log = logger.currentLogFile()!;
		const fd = asyncSpy.mock.calls[0]![0];
		fs.appendFileSync(log, redirected);
		let clock = 0;
		const now = spyOn(performance, "now").mockImplementation(() => (clock += 1_500));
		try {
			logger.setTransports({ console: false, file: false });
		} finally {
			now.mockRestore();
		}
		const other = fs.openSync(path.join(dir, "other"), "w");
		stuck.shift()!.finish();
		stuck.shift()!.finish();
		fs.closeSync(other);
		expect(fs.readFileSync(path.join(dir, "other"), "utf8")).toBe("");
		expect(fs.readFileSync(log, "utf8")).toMatch(/"message":"late".*\n.*"message":"behind it"/);
		expect(() => fs.fstatSync(fd)).toThrow("EBADF");
	});

	test("flush does not mistake redirected output for its running write", () => {
		logger.warn("running");
		logger.error("fatal");
		fs.appendFileSync(logger.currentLogFile()!, `${JSON.stringify({ message: "x".repeat(4096) })}${os.EOL}`);
		const sleep = spyOn(Bun, "sleepSync").mockImplementation(() => {
			stuck.shift()?.land();
		});
		try {
			logger.flush();
		} finally {
			sleep.mockRestore();
		}
		expect(messages(dir).slice(1)).toEqual(["running", "fatal"]);
	});

	test("after background mode ends, a warning is on disk when the call returns, behind the write still running", () => {
		logger.warn("running");
		logger.setBackgroundWrites(false);
		withClock(
			() => logger.warn("after"),
			() => stuck.shift()?.land(),
		);
		expect(messages(dir)).toEqual(["running", "after"]);
	});

	test("after a failed write, flush still waits for a slow one, so the fatal record is saved", () => {
		withClock(clock => {
			logger.warn("lost");
			stuck.shift()!.fail();
			logger.error("slow");
			logger.error("fatal");
			clock.ms = 0;
			const sleep = spyOn(Bun, "sleepSync").mockImplementation(ms => {
				clock.ms += Number(ms);
				if (clock.ms >= 150) stuck.shift()?.land();
			});
			try {
				logger.flush();
			} finally {
				sleep.mockRestore();
			}
		});
		expect(messages(dir)).toEqual(["slow", "fatal"]);
	});

	test("flushes behind a stuck write give up after 2 s in total, without a blocking write to the same file", () => {
		logger.warn("running");
		logger.error("fatal");
		withClock(clock => {
			logger.flush();
			logger.flush();
			expect(clock.ms).toBeLessThanOrEqual(2_000);
		});
		expect(writeSpy).not.toHaveBeenCalled();
		stuck.shift()!.finish();
		stuck.shift()!.finish();
		expect(messages(dir)).toEqual(["running", "fatal"]);
	});

	test("a full file rotates although records keep arriving during every write", () => {
		const records = Array.from({ length: 40 }, (_, index) => `${index}`.padEnd(300, "x"));
		const writeAll = (name: string, background: boolean) => {
			const directory = path.join(dir, name);
			fs.mkdirSync(directory);
			const sink = new RotatingFileSink({
				directory,
				filenamePrefix: "omp",
				filenameSuffix: "1234",
				maxBytes: 1_000,
				maxFiles: 20,
				batch: { intervalMs: 60_000, maxBytes: 500 },
			});
			sink.background = background;
			records.forEach((record, index) => {
				sink.write(record);
				if (index % 3 === 2) stuck.shift()?.finish();
			});
			withClock(
				() => sink.close(),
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
		const sink = new RotatingFileSink({
			directory: dir,
			filenamePrefix: "omp",
			filenameSuffix: "1234",
			maxBytes: 1_000,
			maxFiles: 5,
			batch: { intervalMs: 60_000, maxBytes: FLUSH_BYTES },
		});
		sink.background = true;
		sink.write("old", false, "2026-01-01");
		sink.write("new", true, "2026-01-02");
		while (stuck.length > 0) stuck.shift()!.finish();
		sink.close();
		expect(fs.readFileSync(path.join(dir, "omp.2026-01-01.1234.log"), "utf8")).toBe(`old${os.EOL}`);
		expect(fs.readFileSync(path.join(dir, "omp.2026-01-02.1234.log"), "utf8")).toBe(`new${os.EOL}`);
	});

	test("a day change behind a stuck write keeps the order and never writes to a closed descriptor", () => {
		const sink = new RotatingFileSink({
			directory: dir,
			filenamePrefix: "omp",
			filenameSuffix: "1234",
			maxBytes: 1_000,
			maxFiles: 5,
			batch: { intervalMs: 60_000, maxBytes: FLUSH_BYTES },
		});
		sink.background = true;
		sink.write("old 1", true, "2026-01-01");
		sink.write("old 2", false, "2026-01-01");
		sink.write("new", true, "2026-01-02");
		const oldFd = asyncSpy.mock.calls[0]![0];
		withClock(() => sink.flush());
		expect(writeSpy).not.toHaveBeenCalled();
		// The first write reaches the file, but its callback is still due when flush moves on to the next day.
		const first = stuck.shift()!;
		const landed = first.land();
		sink.flush();
		const other = fs.openSync(path.join(dir, "other"), "w");
		expect(other).not.toBe(oldFd);
		first.report(landed);
		expect(() => fs.fstatSync(oldFd)).toThrow("EBADF");
		sink.write("newer", true, "2026-01-02");
		stuck.shift()!.finish();
		sink.close();
		fs.closeSync(other);
		expect(fs.readFileSync(path.join(dir, "other"), "utf8")).toBe("");
		expect(fs.readFileSync(path.join(dir, "omp.2026-01-01.1234.log"), "utf8")).toBe(`old 1${os.EOL}old 2${os.EOL}`);
		expect(fs.readFileSync(path.join(dir, "omp.2026-01-02.1234.log"), "utf8")).toBe(`new${os.EOL}newer${os.EOL}`);
	});

	test("a burst in one turn loses nothing on a healthy disk", () => {
		asyncSpy.mockRestore();
		const sink = new RotatingFileSink({
			directory: dir,
			filenamePrefix: "omp",
			filenameSuffix: "1234",
			maxBytes: 10 * 1024 * 1024,
			maxFiles: 5,
			batch: { intervalMs: 60_000, maxBytes: FLUSH_BYTES },
		});
		sink.background = true;
		const records = Array.from({ length: 6_000 }, (_, index) => `${index}`.padEnd(1_000, "x"));
		for (const record of records) sink.write(record, false, "2026-01-01");
		sink.close();
		const written = fs.readFileSync(path.join(dir, "omp.2026-01-01.1234.log"), "utf8").split(os.EOL);
		expect(written.length - 1).toBe(records.length);
		expect(written.slice(0, -1)).toEqual(records);
	});

	test("a stuck disk drops waiting records but keeps the newest one", () => {
		const padding = "p".repeat(1024 * 1024);
		withClock(clock => {
			logger.warn("running");
			clock.ms += 1_000;
			for (let index = 0; index < 4; index++) logger.debug("waiting", { index, padding });
			logger.error("fatal");
		});
		stuck.shift()!.finish();
		stuck.shift()!.finish();
		const text = fs
			.readdirSync(dir)
			.map(name => fs.readFileSync(path.join(dir, name), "utf8"))
			.join("");
		expect(text).toContain("[log] dropped ");
		expect(text).toContain('"message":"fatal"');
		expect(text.length).toBeLessThan(padding.length * 2);
	});

	test("the notice counts every byte dropped behind one stuck write, and the next one starts at zero", () => {
		const sink = new RotatingFileSink({
			directory: dir,
			filenamePrefix: "omp",
			filenameSuffix: "1234",
			maxBytes: 100 * 1024 * 1024,
			maxFiles: 5,
			batch: { intervalMs: 60_000, maxBytes: FLUSH_BYTES },
		});
		sink.background = true;
		const file = path.join(dir, "omp.2026-01-01.1234.log");
		const record = "x".repeat(1024 * 1024);
		const notices = () =>
			[...fs.readFileSync(file, "utf8").matchAll(/dropped (\d+) bytes/g)].map(match => Number(match[1]));
		/** Bytes logged behind one stuck write that are not in the file after it. */
		const missingBehindStuckWrite = (count: number): number => {
			const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(record).length : 1;
			withClock(clock => {
				sink.write("running", true, "2026-01-01");
				clock.ms += 1_000;
				for (let index = 0; index < count; index++) sink.write(record, false, "2026-01-01");
			});
			while (stuck.length > 0) stuck.shift()!.finish();
			const kept = fs.readFileSync(file, "utf8").split(record).length - before;
			return (count - kept) * (record.length + os.EOL.length);
		};
		// Four records exceed the limit; after a drop one is kept, so 14 records drop four times.
		const first = missingBehindStuckWrite(14);
		expect(first).toBeGreaterThan(3 * 3 * record.length);
		expect(notices()).toEqual([first]);
		const second = missingBehindStuckWrite(5);
		expect(notices()).toEqual([first, second]);
		sink.close();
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

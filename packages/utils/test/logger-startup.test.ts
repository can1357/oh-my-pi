import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { moduleLoadBuffer } from "@oh-my-pi/pi-utils/timing-buffer";

/** Runs `fn` with PI_DEBUG_STARTUP set (or unset), capturing the `[startup]` markers written to stderr. */
function withMarkerCapture<T>(fn: () => T, enabled = true): { result: T; markers: string[] } {
	const prev = process.env.PI_DEBUG_STARTUP;
	if (enabled) process.env.PI_DEBUG_STARTUP = "1";
	else delete process.env.PI_DEBUG_STARTUP;
	const markers: string[] = [];
	const writeSpy = spyOn(fs, "writeSync").mockImplementation(((_fd: number, data: string) => {
		const text = String(data);
		if (text.startsWith("[startup]")) markers.push(text.trimEnd());
		return text.length;
	}) as typeof fs.writeSync);
	try {
		return { result: fn(), markers };
	} finally {
		writeSpy.mockRestore();
		if (prev === undefined) delete process.env.PI_DEBUG_STARTUP;
		else process.env.PI_DEBUG_STARTUP = prev;
	}
}

// With PI_DEBUG_STARTUP set, every logger.time phase leaves a synchronous `:start` marker before running, so a phase
// that hangs the process forever is still identified by the last marker on stderr — without startTiming().
describe("PI_DEBUG_STARTUP streaming markers", () => {
	it("brackets a phase with start/done markers", () => {
		const { result, markers } = withMarkerCapture(() => logger.time("phase:test", () => 42));
		expect(result).toBe(42);
		expect(markers).toEqual(["[startup] phase:test:start", "[startup] phase:test:done"]);
	});

	it("marks a throwing phase as failed and rethrows", () => {
		const fail = () =>
			logger.time("phase:boom", () => {
				throw new Error("boom");
			});
		const { markers } = withMarkerCapture(() => expect(fail).toThrow("boom"));
		expect(markers).toEqual(["[startup] phase:boom:start", "[startup] phase:boom:fail"]);
	});

	it("emits a single marker for point spans, and nothing when PI_DEBUG_STARTUP is unset", () => {
		expect(withMarkerCapture(() => logger.time("phase:point")).markers).toEqual(["[startup] phase:point"]);
		const silent = withMarkerCapture(() => logger.time("phase:silent", () => "ok"), false);
		expect(silent).toEqual({ result: "ok", markers: [] });
	});
});

/** Records timings on a fake clock starting at `start`; `run` advances it via `at(ms)` and returns the report. */
async function timingReport(start: number, run: (at: (ms: number) => void) => Promise<void> | void): Promise<string> {
	let now = start;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	const reports: string[] = [];
	const sink = spyOn(console, "error").mockImplementation(text => reports.push(String(text)));
	logger.startTiming();
	try {
		await run(ms => {
			now = ms;
		});
		logger.printTimings();
		return reports[0]!;
	} finally {
		logger.endTiming();
		sink.mockRestore();
		clock.mockRestore();
	}
}

describe("startup wall-clock accounting", () => {
	it("clips detached work at its parent's end and counts overlapping and unfinished work once at the snapshot", async () => {
		const gate = Promise.withResolvers<void>();
		let tail: Promise<void> | undefined;
		const report = await timingReport(10, at => {
			at(15);
			logger.time("parent", () => {
				at(17);
				tail = logger.time("detached", () => gate.promise);
				at(25);
			});
			at(30);
			logger.time("next", () => at(40));
			at(50);
		});
		gate.resolve();
		await tail;
		expect(report).toContain("parent: 10.0ms (2.0ms outside child spans)");
		expect(report).toContain("detached: 33.0ms [open at snapshot]");
		expect(report).toContain("next: 10.0ms @30.0ms");
		expect(report).toContain("App timing window: 40.0ms (35.0ms in spans; 5.0ms unmarked)");
		expect(report).toContain("Total: 50.0ms");
	});

	it("keeps module observations out of app accounting and excludes gaps between reads and evaluations", async () => {
		const report = await timingReport(50, async at => {
			const gate = Promise.withResolvers<void>();
			at(60);
			const first = logger.time("first", () => gate.promise);
			at(65);
			logger.time("second", () => at(70));
			at(75);
			gate.resolve();
			await first;
			at(80);
			logger.time("last", () => at(85));
			moduleLoadBuffer().push(
				{ path: "a.ts", readStart: 2, readEnd: 3, bodyStart: 20, bodyEnd: 25 },
				{ path: "b.ts", readStart: 60, readEnd: 62, bodyStart: 82, bodyEnd: 86 },
				{ path: "c.ts", readStart: 62, readEnd: 63, bodyStart: 83, bodyEnd: 85 },
			);
			at(100);
		});
		expect(report).toContain("first: 15.0ms [overlaps sibling]");
		expect(report).toContain("second: 5.0ms [overlaps sibling]");
		expect(report).toContain("last: 5.0ms @80.0ms");
		expect(report).toContain("App timing window: 50.0ms (20.0ms in spans; 30.0ms unmarked)");
		expect(report).toContain("Source reads: 4.0ms covered; evaluation including top-level await: 9.0ms covered");
		expect(report).toContain("Total: 100.0ms");
	});
});

// The startup watchdog prints openSpanPath (root → deepest open span) to name the phase a stalled startup is stuck in.
it("openSpanPath names the deepest in-flight span, clears once settled, and is empty when not recording", async () => {
	expect(logger.openSpanPath()).toEqual([]);
	logger.startTiming();
	try {
		const gate = Promise.withResolvers<void>();
		const running = logger.time("outer", async () => {
			await logger.time("inner", () => gate.promise);
		});
		expect(logger.openSpanPath()).toEqual(["outer", "inner"]);
		gate.resolve();
		await running;
		expect(logger.openSpanPath()).toEqual([]);
	} finally {
		logger.endTiming();
	}
});

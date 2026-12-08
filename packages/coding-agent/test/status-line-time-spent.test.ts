/**
 * `time_spent` status segment: how long the agent has actively worked this
 * session (not wall-clock). The status line accumulates only across
 * markActivityStart/markActivityEnd windows; an open window counts up live,
 * and `resetActiveTime` zeroes the meter for `/clear` and fresh sessions.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { disposeStatusLines, segmentText, statusFacts, statusLine, statusSession } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.useRealTimers();
});

describe("time_spent segment", () => {
	it.each([
		// Active time, not wall-clock.
		{ activeMs: 10_000, now: 999_999_999, text: "10.0s" },
		{ activeMs: 5 * 60_000, text: "5m" },
		{ activeMs: 2 * 3_600_000, text: "2h" },
	])("renders $activeMs ms of activity as $text", ({ activeMs, now, text }) => {
		expect(segmentText("time_spent", statusFacts({ activeMs, now }))).toContain(text);
	});

	it("hides under one second of activity so the segment does not flash 0s at session start", () => {
		expect(segmentText("time_spent", statusFacts({ activeMs: 999 }))).toBeNull();
		expect(segmentText("time_spent", statusFacts({ activeMs: 1000 }))).not.toBeNull();
	});
});

describe("status line active-time accounting", () => {
	/** A status line showing `time_spent` on a clock the test moves. */
	function timedLine(start: number) {
		vi.useFakeTimers({ now: start });
		const line = statusLine(statusSession(), { preset: "custom", leftSegments: ["time_spent"], rightSegments: [] });
		return { line, activeMs: () => line.facts().activeMs, advance: (ms: number) => vi.advanceTimersByTime(ms) };
	}

	it("accumulates only across activity windows, ticking live while one is open", () => {
		const { line, activeMs, advance } = timedLine(1_000_000_000);
		advance(10_000);
		expect(activeMs()).toBe(0);

		line.markActivityStart();
		advance(1_000);
		expect(activeMs()).toBe(1_000);
		expect(line.facts().turnStartedAt).toBe(1_000_010_000);
		advance(2_000);
		line.markActivityEnd();
		advance(300_000);
		expect(activeMs()).toBe(3_000);

		line.markActivityStart();
		advance(2_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(5_000);
	});

	it("stops the spinner and time spent when the session goes idle without agent_end", () => {
		vi.useFakeTimers({ now: 2_000_000_000 });
		let onRunState: ((state: "running" | "idle") => void) | undefined;
		const session = statusSession({
			subscribeRunState(listener: (state: "running" | "idle") => void) {
				onRunState = listener;
				return () => {
					onRunState = undefined;
				};
			},
		});
		const line = statusLine(session, { preset: "custom", leftSegments: ["pi", "time_spent"], rightSegments: [] });
		line.markActivityStart();
		vi.advanceTimersByTime(3_000);
		expect(line.facts().turnStartedAt).toBe(2_000_000_000);

		onRunState?.("idle");
		vi.advanceTimersByTime(60_000);
		expect(line.facts().turnStartedAt).toBeUndefined();
		expect(line.facts().activeMs).toBe(3_000);
	});

	it("is idempotent: reentrant markActivityStart and unmatched markActivityEnd never double-count", () => {
		const { line, activeMs, advance } = timedLine(3_000_000_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(0);

		line.markActivityStart();
		advance(5_000);
		// A second start while already running must not reset the anchor.
		line.markActivityStart();
		advance(2_000);
		line.markActivityEnd();
		advance(92_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(7_000);
	});

	it("resetActiveTime zeroes the total and drops an in-flight window for /clear", () => {
		const { line, activeMs, advance } = timedLine(4_000_000_000);
		line.markActivityStart();
		advance(10_000);
		line.markActivityEnd();
		line.resetActiveTime();
		expect(activeMs()).toBe(0);

		// Starting after reset begins from zero, not the prior total.
		line.markActivityStart();
		advance(1_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(1_000);

		line.markActivityStart();
		advance(4_000);
		line.resetActiveTime();
		// A stale markActivityEnd after the reset must not re-credit the dropped window.
		advance(5_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(0);
	});
});

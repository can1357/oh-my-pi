/**
 * `time_spent` status segment: how long the agent has actively worked this
 * session (not wall-clock). What counts is in `session/active-time.test.ts`; here is what the bar makes of it.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { CollabSessionState } from "../src/modes/view-model/status-line/types";
import type { ActiveTime } from "../src/session/active-time-clock";
import {
	disposeStatusLines,
	lineText,
	segmentText,
	statusFacts,
	statusLine,
	statusSession,
} from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

const START = 1_700_000_000_000;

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

describe("status line active-time readout", () => {
	/** A status line showing `time_spent` for a session with `activeTime`, on a clock the test moves. */
	function timedLine(activeTime: ActiveTime) {
		vi.useFakeTimers({ now: START });
		const state = { activeTime };
		const session = statusSession({ sessionManager: { getActiveTime: () => state.activeTime } as never });
		const line = statusLine(session, { preset: "custom", leftSegments: ["time_spent"], rightSegments: [] });
		return { line, state };
	}

	it("ticks once a second during a run and stands still while the run waits for the user", () => {
		const { line, state } = timedLine({ ms: 60_000, since: START });
		line.markActivityStart();
		vi.advanceTimersByTime(5_000);
		expect(lineText(line)).toContain("1m5s");

		state.activeTime = { ms: 65_000 };
		line.refresh();
		vi.advanceTimersByTime(30_000);
		expect(lineText(line)).toContain("1m5s");
		expect(line.facts().turnStartedAt).toBe(START);
	});

	it("advances a guest's lower bound while the host's run waits for background work, until the run ends", () => {
		const { line } = timedLine({ ms: 0 });
		const hostTime = (activeTime: ActiveTime) =>
			line.setCollabStatus({
				role: "guest",
				participantCount: 2,
				stateOverride: { isStreaming: false, activeTime } as CollabSessionState,
			});
		hostTime({ ms: 4 * 60_000, since: START, partial: true });
		expect(lineText(line)).toContain("≥ 4m");
		vi.advanceTimersByTime(10 * 60_000);
		expect(lineText(line)).toContain("≥ 14m");

		hostTime({ ms: 14 * 60_000, partial: true });
		const { now } = line.facts();
		vi.advanceTimersByTime(60_000);
		expect(lineText(line)).toContain("≥ 14m");
		expect(line.facts().now).toBe(now);
	});

	it("stops ticking when a switch to another session ends the open run", () => {
		vi.useFakeTimers({ now: START });
		let activeTime: ActiveTime = { ms: 0, since: START };
		let onRunState = (_state: "running" | "idle") => {};
		const session = statusSession({
			sessionFile: "/s/first.jsonl",
			runStartedAt: START,
			subscribeRunState: (listener: typeof onRunState) => {
				onRunState = listener;
				return () => {};
			},
			sessionManager: { getActiveTime: () => activeTime },
		});
		const line = statusLine(session, { preset: "custom", leftSegments: ["time_spent"], rightSegments: [] });
		vi.advanceTimersByTime(2_000);
		expect(lineText(line)).toContain("2.0s");

		activeTime = { ms: 60_000 };
		Object.assign(session, { sessionFile: "/s/second.jsonl", runStartedAt: undefined });
		onRunState("idle");
		line.refresh();
		const { now } = line.facts();
		vi.advanceTimersByTime(5_000);
		expect(line.facts().now).toBe(now);
	});

	it("shows a guest the host's time on the main session, and a viewed subagent's own", () => {
		const { line } = timedLine({ ms: 1_000 });
		line.setCollabStatus({
			role: "guest",
			participantCount: 2,
			stateOverride: { activeTime: { ms: 120_000, since: START - 60_000 } } as CollabSessionState,
		});
		expect(lineText(line)).toContain("3m");
		line.setSession(statusSession({ sessionManager: { getActiveTime: () => ({ ms: 7_000 }) } as never }), "Worker");
		expect(lineText(line)).toContain("7.0s");
	});
});

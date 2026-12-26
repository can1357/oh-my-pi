/**
 * Status line behaviours carried over from the old bar: the jobs badge glances at the freshest live
 * job widget, the cost repaints at a time-based tariff change while idle, and each viewed session
 * works or idles on its own (a session file swapped in place starts over).
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { StatusLineSettings } from "../src/modes/view-model/status-line/types";
import type { JobWidgetView } from "../src/tools/details/job-widget";
import { disposeStatusLines, statusFacts, statusLine, statusSession, statusText } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.useRealTimers();
	setSystemTime();
});

const BARE: StatusLineSettings = {
	preset: "custom",
	leftSegments: [],
	rightSegments: [],
	separator: "none",
	transparent: true,
};

function widget(updatedAt: number, headline: string, values: number[]): JobWidgetView {
	return {
		title: "loadtest",
		state: "live",
		updatedAt,
		headline: { text: headline },
		blocks: [{ kind: "spark", label: "decode", values, min: 0, max: 10, last: String(values.at(-1)) }],
	};
}

describe("jobs badge glance", () => {
	it("appends the freshest live widget's sparkline after the count, without its unlabelled figure", () => {
		const running = [{ id: "j1", type: "bash", status: "running", label: "j1", startTime: 0 }];
		const line = statusLine(
			statusSession({
				getAsyncJobSnapshot: () => ({ running }),
				getRunningJobWidgets: () => [
					{ id: "j1", type: "bash", view: widget(1, "old 1 tok/s", [1, 2]) },
					{ id: "j2", type: "bash", view: widget(5, "new 9 tok/s", [0, 5, 10]) },
				],
			}),
			BARE,
		);
		const facts = line.facts();
		expect(facts.jobGlance?.updatedAt).toBe(5);
		const text = statusText(line.settings(), facts);
		expect(text).toContain(`${currentTheme().symbols.symbol("icon.job")} 1`);
		expect(text).not.toContain("9 tok/s");
		expect(text).toMatch(/[▁▂▃▄▅▆▇█]{3}/);
	});

	it("shows the bare count without a live widget", () => {
		const facts = statusFacts({ jobs: 2 });
		expect(facts.jobGlance).toBeUndefined();
		expect(statusText(BARE, facts)).not.toMatch(/[▁▂▃▄▅▆▇█]/);
	});
});

describe("tariff boundary", () => {
	it("repaints the cost at the next peak/off-peak change while idle", () => {
		vi.useFakeTimers();
		const start = Date.UTC(2026, 0, 5, 7, 59, 0); // a Monday, a minute before the peak window opens
		setSystemTime(start);
		const peakWindows = [{ weekdays: [1], startMinute: 8 * 60, endMinute: 17 * 60 }];
		const cost = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			timeBased: { offPeakMultiplier: 0.5, peakWindows },
		};
		const model = { id: "m", provider: "p", input: ["text"], contextWindow: 1000, cost };
		const line = statusLine(statusSession({ state: { messages: [], model }, model }), {
			...BARE,
			leftSegments: ["cost"],
		});
		expect(line.facts().pricingPeriod).toBe("off-peak");
		setSystemTime(start + 60_000);
		vi.advanceTimersByTime(60_000);
		expect(line.facts().pricingPeriod).toBe("peak");
	});
});

describe("the open run per session", () => {
	it("never makes main look busy while a viewed subagent works", () => {
		vi.useFakeTimers();
		setSystemTime(2_000_000);
		const main = statusSession({ sessionFile: "/s/main.jsonl" });
		const sub = statusSession({ sessionFile: "/s/sub.jsonl", runStartedAt: 2_000_000 });
		const line = statusLine(main, BARE);
		line.setSession(sub, "sub");
		line.markActivityStart();
		setSystemTime(2_003_000);
		line.setSession(main);
		expect(line.facts().turnStartedAt).toBeUndefined();
		line.setSession(sub, "sub");
		expect(line.facts().turnStartedAt).toBe(2_000_000);
	});

	it("carries an open window over the file change only while the session's run goes on", () => {
		vi.useFakeTimers();
		setSystemTime(2_000_000);
		// `/fork` or `/wt` while the run waits on background work: same session, new file, run still open.
		const forked = statusSession({ sessionFile: "/s/main.jsonl", runStartedAt: 2_000_000 });
		const forkedLine = statusLine(forked, BARE);
		forkedLine.markActivityStart();
		setSystemTime(2_005_000);
		Object.assign(forked, { sessionFile: "/s/forked.jsonl" });
		forkedLine.refresh();
		expect(forkedLine.facts().turnStartedAt).toBe(2_005_000);

		// `/resume` after a run that closed without `agent_end`: its window was left open, the run is over.
		const resumed = statusSession({ sessionFile: "/s/main.jsonl" });
		const resumedLine = statusLine(resumed, BARE);
		resumedLine.markActivityStart();
		Object.assign(resumed, { sessionFile: "/s/resumed.jsonl" });
		resumedLine.refresh();
		expect(resumedLine.facts().turnStartedAt).toBeUndefined();
	});

	it("shows a run that starts on the new file before the status line reads it", () => {
		vi.useFakeTimers({ now: 3_000_000 });
		const session = statusSession({ sessionFile: "/s/main.jsonl" });
		const line = statusLine(session, { ...BARE, leftSegments: ["time_spent"] });
		expect(line.facts().turnStartedAt).toBeUndefined();
		// An idle `/fork` whose `session_switch` hook starts a turn: the file changes, then the run starts.
		Object.assign(session, { sessionFile: "/s/forked.jsonl", runStartedAt: 3_000_000 });
		line.markActivityStart();
		vi.advanceTimersByTime(3_000);
		expect(line.facts().turnStartedAt).toBe(3_000_000);
	});
});

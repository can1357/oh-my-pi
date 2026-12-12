import { describe, expect, it } from "bun:test";
import { describeInflight, describeScreenshot } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";

describe("browser op tracking — timeout diagnostics", () => {
	it("labels a screenshot op by its distinguishing argument", () => {
		expect(describeScreenshot({ selector: ".x" })).toBe('tab.screenshot({ selector: ".x" })');
		expect(describeScreenshot({ fullPage: true })).toBe("tab.screenshot({ fullPage: true })");
		expect(describeScreenshot({})).toBe("tab.screenshot()");
	});

	it("names every still-running helper oldest first with its elapsed time, and nothing when idle", () => {
		const now = Date.now();
		// Inserted newest-first: the summary sorts by start time, not insertion order.
		const summary = describeInflight(
			new Map([
				[1, { label: "tab.observe()", startedAt: now - 1_000 }],
				[0, { label: 'tab.screenshot({ selector: ".x" })', startedAt: now - 3_000 }],
			]),
		);
		expect(summary).toMatch(
			/tab\.screenshot\(\{ selector: "\.x" \}\) \(\d+\.\d+s\)[\s\S]*tab\.observe\(\) \(\d+\.\d+s\)/,
		);
		expect(describeInflight(new Map())).toBe("");
	});
});

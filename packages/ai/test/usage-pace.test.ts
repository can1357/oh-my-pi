import { describe, expect, it } from "bun:test";
import { computeUsagePace, enrichReportWithPace, type UsageLimit, type UsageWindow } from "@oh-my-pi/pi-ai";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WINDOW = 10 * HOUR;
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

/** A percent limit `usedFraction` spent, `elapsedMs` into a 10-hour window. */
function limit(usedFraction: number | undefined, elapsedMs: number, window: Partial<UsageWindow> = {}): UsageLimit {
	return {
		id: "test:10h",
		label: "10 Hour",
		scope: { provider: "anthropic", windowId: "10h" },
		window: { id: "10h", label: "10 Hour", durationMs: WINDOW, resetsAt: NOW + WINDOW - elapsedMs, ...window },
		amount: usedFraction === undefined ? { unit: "percent" } : { unit: "percent", usedFraction },
	};
}

describe("computeUsagePace", () => {
	it("expects linear usage by elapsed share of the window", () => {
		const pace = computeUsagePace(limit(0.4, 4 * HOUR), NOW);
		expect(pace?.expectedUsedPercent).toBeCloseTo(40);
		expect(pace?.actualUsedPercent).toBeCloseTo(40);
		expect(pace?.stage).toBe("on_track");
	});

	it.each([
		[0.44, "on_track"],
		[0.36, "on_track"],
		[0.5, "ahead"],
		[0.3, "behind"],
	] as const)("classifies %d used at 40%% elapsed as %s", (used, stage) => {
		expect(computeUsagePace(limit(used, 4 * HOUR), NOW)?.stage).toBe(stage);
	});

	it.each([
		[0.55, "on_track"],
		[0.45, "on_track"],
		[0.5501, "ahead"],
		[0.4499, "behind"],
	] as const)("treats exactly five points off linear as on track (%d used at half the window)", (used, stage) => {
		expect(computeUsagePace(limit(used, 5 * HOUR), NOW)?.stage).toBe(stage);
	});

	it("projects when the allowance runs out before the reset at the current burn rate", () => {
		// 50% in 2h burns 25%/h, so the remaining 50% lasts 2h of the 8h left.
		const pace = computeUsagePace(limit(0.5, 2 * HOUR), NOW);
		expect(pace?.etaMs).toBeCloseTo(2 * HOUR);
		expect(pace?.willLastToReset).toBe(false);
		expect(pace?.deltaPercent).toBeCloseTo(30);
	});

	it("reports no ETA when the current rate lasts until the reset", () => {
		const pace = computeUsagePace(limit(0.2, 4 * HOUR), NOW);
		expect(pace?.etaMs).toBeUndefined();
		expect(pace?.willLastToReset).toBe(true);
	});

	it("lets an exactly linear burn last to the reset despite float rounding", () => {
		// 7% after 21 minutes of a 5-hour window rounds its projection a hair before the reset.
		const fiveHour = limit(0.07, 0, { durationMs: 5 * HOUR, resetsAt: NOW + 5 * HOUR - 21 * 60_000 });
		expect(computeUsagePace(fiveHour, NOW)?.willLastToReset).toBe(true);
	});

	it("reports an ETA of zero once the allowance is spent", () => {
		const pace = computeUsagePace(limit(1.2, 4 * HOUR), NOW);
		expect(pace?.etaMs).toBe(0);
		expect(pace?.actualUsedPercent).toBe(100);
		expect(pace?.willLastToReset).toBe(false);
	});

	it.each([
		["7-day window after 10 minutes", 7 * DAY, 10 * 60_000],
		["5-hour window after 1 minute", 5 * HOUR, 60_000],
		["5-hour window after 2 seconds", 5 * HOUR, 2_000],
	] as const)("gives no projection for one rounded percent in a %s", (_name, durationMs, elapsedMs) => {
		const early = limit(0.01, 0, { durationMs, resetsAt: NOW + durationMs - elapsedMs });
		expect(computeUsagePace(early, NOW)).toBeUndefined();
	});

	it("starts projecting once 3% of the window has elapsed", () => {
		const start = 0.03 * WINDOW;
		expect(computeUsagePace(limit(0.2, start - 1_000), NOW)).toBeUndefined();
		// 20% in 18 minutes leaves 72 minutes for the other 80%.
		expect(computeUsagePace(limit(0.2, start + 1_000), NOW)?.etaMs).toBeCloseTo(4 * (start + 1_000));
	});

	it("still reports an allowance spent right after the window starts", () => {
		expect(computeUsagePace(limit(1, 60_000), NOW)).toMatchObject({ etaMs: 0, willLastToReset: false });
	});

	it("treats a provider-reported exhaustion below 100% as exhausted", () => {
		const pace = computeUsagePace({ ...limit(0.99, 9 * HOUR), status: "exhausted" }, NOW);
		expect(pace?.etaMs).toBe(0);
		expect(pace?.willLastToReset).toBe(false);
	});

	it("gives no projection for a full counter the provider still reports usable", () => {
		expect(computeUsagePace({ ...limit(1, 4 * HOUR), status: "warning" }, NOW)).toBeUndefined();
	});

	it.each([
		["no window", { ...limit(0.5, HOUR), window: undefined }],
		["no resetsAt", limit(0.5, HOUR, { resetsAt: undefined })],
		["no durationMs", limit(0.5, HOUR, { durationMs: undefined })],
		["a reset already passed", limit(0.5, HOUR, { resetsAt: NOW - 1 })],
		["a reset beyond the window", limit(0.5, HOUR, { resetsAt: NOW + 2 * WINDOW })],
		["an unknown used fraction", limit(undefined, HOUR)],
		["a regeneration tick", limit(0.5, HOUR, { resetLabel: "regen" })],
		["a rolling-window tick", limit(0.5, HOUR, { resetLabel: "tick" })],
	] as const)("returns undefined for %s", (_name, input) => {
		expect(computeUsagePace(input, NOW)).toBeUndefined();
	});

	it("gives no pace for a calendar month reported as 30 days", () => {
		// 4% spent 1.5 days into a 31-day December lasts to the reset; a 30-day month would project a false run-out.
		const month = limit(0.04, 0, { durationMs: 30 * DAY, resetsAt: Date.parse("2027-01-01T00:00:00Z") });
		expect(computeUsagePace(month, Date.parse("2026-12-02T12:00:00Z"))).toBeUndefined();
	});

	it.each([
		["5-hour", 5 * HOUR, true],
		["7-day", 7 * DAY, true],
		["60-day", 60 * DAY, false],
	] as const)("decides pace for a %s window by its length", (_name, durationMs, paced) => {
		const input = limit(0.5, 0, { durationMs, resetsAt: NOW + durationMs / 2 });
		expect(computeUsagePace(input, NOW) !== undefined).toBe(paced);
	});
});

describe("enrichReportWithPace", () => {
	it("projects each limit at the report's fetch time without mutating the input", () => {
		const paced = limit(0.5, 2 * HOUR);
		const unpaced = { ...limit(0.5, HOUR), window: undefined };
		const report = { provider: "anthropic", fetchedAt: NOW, limits: [paced, unpaced] };
		const snapshot = structuredClone(report);

		const enriched = enrichReportWithPace(report, NOW);

		expect(report).toEqual(snapshot);
		expect(enriched.limits[0]?.pace).toEqual(computeUsagePace(paced, NOW));
		expect(enriched.limits[1]).toEqual(unpaced);
		expect(enriched.limits[1]).not.toHaveProperty("pace");
	});

	it("drops a previously attached pace once the window has reset", () => {
		const before = enrichReportWithPace({ fetchedAt: NOW, limits: [limit(0.5, 2 * HOUR)] }, NOW);
		expect(before.limits[0]?.pace).toBeDefined();

		const after = enrichReportWithPace({ ...before, fetchedAt: NOW + WINDOW }, NOW + WINDOW);

		expect(after.limits[0]).not.toHaveProperty("pace");
	});

	it("omits pace for a cached sample whose window has reset by now", () => {
		const cached = { fetchedAt: NOW, limits: [limit(0.5, 2 * HOUR)] };
		expect(enrichReportWithPace(cached, NOW + 7 * HOUR).limits[0]?.pace).toBeDefined();
		expect(enrichReportWithPace(cached, NOW + 8 * HOUR).limits[0]).not.toHaveProperty("pace");
	});

	it("projects a row a merge retained at its own sample time, not the report's", () => {
		// 50% two hours in runs out early; replaying that at hour 6 would read as behind.
		const retained = { ...limit(0.5, 2 * HOUR), sampledAt: NOW };
		const enriched = enrichReportWithPace({ fetchedAt: NOW + 4 * HOUR, limits: [retained] }, NOW + 4 * HOUR);
		expect(enriched.limits[0]?.pace).toEqual(computeUsagePace(retained, NOW));
		expect(enriched.limits[0]?.pace?.stage).toBe("ahead");
	});
});

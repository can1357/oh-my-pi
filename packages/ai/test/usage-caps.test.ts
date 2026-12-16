import { describe, expect, it } from "bun:test";
import { evaluateUsageCaps, findUsageCap, parseMaxUsedPct, usageCapLiftsAt } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function limit(id: string, usedFraction: number, resetsAt?: number): UsageLimit {
	return {
		id,
		label: id,
		scope: { provider: "anthropic" },
		window: { id: id.replace(/^anthropic:/, ""), label: id, ...(resetsAt === undefined ? {} : { resetsAt }) },
		amount: { usedFraction, unit: "percent" },
	};
}

function report(...limits: UsageLimit[]): UsageReport {
	return { provider: "anthropic", fetchedAt: NOW, limits };
}

describe("evaluateUsageCaps", () => {
	it("breaches a window at or above its cap, keyed without the provider prefix", () => {
		const breaches = evaluateUsageCaps(
			"anthropic",
			{ "7d": 60 },
			report(limit("anthropic:5h", 0.95, NOW + HOUR), limit("anthropic:7d", 0.61, NOW + 40 * HOUR)),
			NOW,
		);
		// The 5h window is nearly spent but uncapped: only the capped window breaches.
		expect(breaches).toEqual([
			{ window: "7d", limitId: "anthropic:7d", usedFraction: 0.61, capPct: 60, resetsAt: NOW + 40 * HOUR },
		]);
	});

	it("matches the full limit id and model-tier ids, and never a key that names no limit", () => {
		const reports = report(limit("anthropic:7d", 0.7), limit("anthropic:7d:fable", 0.7), limit("anthropic:5h", 0.7));
		const keys = (caps: Record<string, number>) =>
			evaluateUsageCaps("anthropic", caps, reports, NOW).map(breach => breach.limitId);
		expect(keys({ "anthropic:7d": 60 })).toEqual(["anthropic:7d"]);
		expect(keys({ "7d:fable": 60 })).toEqual(["anthropic:7d:fable"]);
		// "7d" does not spill onto the "7d:fable" tier row, and a typo caps nothing.
		expect(keys({ "7d": 60 })).toEqual(["anthropic:7d"]);
		expect(keys({ "7day": 10, "30d": 10 })).toEqual([]);
	});

	it("breaches exactly at the cap but not a hair below it", () => {
		const at = evaluateUsageCaps("anthropic", { "7d": 60 }, report(limit("anthropic:7d", 0.6)), NOW);
		const below = evaluateUsageCaps("anthropic", { "7d": 60 }, report(limit("anthropic:7d", 0.599)), NOW);
		expect(at).toHaveLength(1);
		expect(below).toEqual([]);
	});

	it("does not breach once the window has reset, and treats a window without a reset as still open", () => {
		const caps = { "7d": 60 };
		const stale = evaluateUsageCaps("anthropic", caps, report(limit("anthropic:7d", 0.9, NOW - 1)), NOW);
		const resettingNow = evaluateUsageCaps("anthropic", caps, report(limit("anthropic:7d", 0.9, NOW)), NOW);
		const open = evaluateUsageCaps("anthropic", caps, report(limit("anthropic:7d", 0.9)), NOW);
		expect(stale).toEqual([]);
		expect(resettingNow).toEqual([]);
		expect(open).toEqual([{ window: "7d", limitId: "anthropic:7d", usedFraction: 0.9, capPct: 60 }]);
	});

	it("never breaches without caps, a report, or a measurable used fraction", () => {
		const hot = report(limit("anthropic:7d", 0.99));
		expect(evaluateUsageCaps("anthropic", undefined, hot, NOW)).toEqual([]);
		expect(evaluateUsageCaps("anthropic", {}, hot, NOW)).toEqual([]);
		expect(evaluateUsageCaps("anthropic", { "7d": 60 }, undefined, NOW)).toEqual([]);
		const unmeasured: UsageLimit = { ...limit("anthropic:7d", 0), amount: { unit: "percent" } };
		expect(evaluateUsageCaps("anthropic", { "7d": 60 }, report(unmeasured), NOW)).toEqual([]);
	});

	it("derives the used fraction from used/limit amounts like the usage views do", () => {
		const counted: UsageLimit = {
			...limit("anthropic:7d", 0),
			amount: { used: 70, limit: 100, unit: "requests" },
		};
		expect(evaluateUsageCaps("anthropic", { "7d": 60 }, report(counted), NOW)).toEqual([
			{ window: "7d", limitId: "anthropic:7d", usedFraction: 0.7, capPct: 60 },
		]);
	});

	it("ignores cap entries outside (0, 100]", () => {
		const hot = report(limit("anthropic:7d", 1));
		expect(evaluateUsageCaps("anthropic", { "7d": 0 }, hot, NOW)).toEqual([]);
		expect(evaluateUsageCaps("anthropic", { "7d": 101 }, hot, NOW)).toEqual([]);
		expect(evaluateUsageCaps("anthropic", { "7d": Number.NaN }, hot, NOW)).toEqual([]);
		expect(evaluateUsageCaps("anthropic", { "7d": 100 }, hot, NOW)).toHaveLength(1);
	});
});

describe("findUsageCap", () => {
	it("picks the stricter cap when both the short and the full key are configured", () => {
		const target = limit("anthropic:7d", 0.5);
		expect(findUsageCap("anthropic", { "7d": 80, "anthropic:7d": 50 }, target)).toEqual({
			window: "anthropic:7d",
			capPct: 50,
		});
		expect(findUsageCap("anthropic", { "7d": 40, "anthropic:7d": 50 }, target)).toEqual({ window: "7d", capPct: 40 });
		expect(findUsageCap("anthropic", { "5h": 40 }, target)).toBeUndefined();
		expect(findUsageCap("anthropic", undefined, target)).toBeUndefined();
	});
});

describe("parseMaxUsedPct", () => {
	it("rejects malformed caps through the shared config validator", () => {
		const path = "auth.accountPolicies[0].maxUsedPct";
		expect(parseMaxUsedPct(undefined, path)).toBeUndefined();
		expect(parseMaxUsedPct({ "5h": 90, "7d": 60 }, path)).toEqual({ "5h": 90, "7d": 60 });
		expect(() => parseMaxUsedPct("60%", path)).toThrow(
			`${path} must be an object mapping usage windows to percentages`,
		);
		expect(() => parseMaxUsedPct({ "": 60 }, path)).toThrow(`${path} keys must be non-empty usage window ids`);
		expect(() => parseMaxUsedPct({ "7d": 0 }, path)).toThrow(
			`${path}.7d must be a finite number above 0 and at most 100`,
		);
		expect(() => parseMaxUsedPct({ "7d": 100.5 }, path)).toThrow("at most 100");
	});
});

describe("usageCapLiftsAt", () => {
	it("is the latest reset once every breach reports one, and unknown otherwise", () => {
		const base = { limitId: "x", usedFraction: 0.9, capPct: 60 };
		expect(usageCapLiftsAt([])).toBeUndefined();
		expect(
			usageCapLiftsAt([
				{ ...base, window: "5h", resetsAt: NOW + HOUR },
				{ ...base, window: "7d", resetsAt: NOW + 40 * HOUR },
			]),
		).toBe(NOW + 40 * HOUR);
		expect(
			usageCapLiftsAt([
				{ ...base, window: "5h", resetsAt: NOW + HOUR },
				{ ...base, window: "7d" },
			]),
		).toBeUndefined();
	});
});

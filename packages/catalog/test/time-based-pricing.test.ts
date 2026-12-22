import { describe, expect, it, spyOn } from "bun:test";
import { fixtureModel, withTempDir } from "./helpers/ucatalog1";
import * as path from "node:path";
import { applyCatalogCorrections, buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import {
	calculateCost,
	calculateUncachedInputCost,
	calculateUsageCost,
	getBundledModel,
	getEffectiveTokenCost,
	getNextTimeBasedPricingTransition,
	getTimeBasedPricingPeriod,
} from "@oh-my-pi/pi-catalog/models";
import {
	isUsageUnbilled,
	type ModelCost,
	type ModelSpec,
	type TokenCost,
	type Usage,
} from "@oh-my-pi/pi-catalog/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { isTimeBasedCost, materializeTimeBasedCost } from "../src/pricing";

describe("isUsageUnbilled", () => {
	const usage = (overrides: Partial<Usage> = {}): Usage => ({
		input: 1,
		output: 0,
		cacheRead: 1,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	});

	it("accepts zero-cost usage with no unknown or non-zero billing dimensions", () => {
		expect(isUsageUnbilled(usage())).toBe(true);
	});

	for (const [name, overrides] of [
		["cost", { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } }],
		["tokensMissing", { tokensMissing: true }],
		["aiuMissing", { aiuMissing: true }],
		["aiu nano", { aiu: { nano: 1 } }],
		["premiumRequests", { premiumRequests: 1 }],
		["credits cost", { credits: { cost: 1 } }],
		["credits committedCost", { credits: { committedCost: 1 } }],
		["credits acuCost", { credits: { acuCost: 1 } }],
	] as const) {
		it(`rejects ${name}`, () => {
			expect(isUsageUnbilled(usage(overrides as Partial<Usage>))).toBe(false);
		});
	}
});

const card = (input: number, output: number, cacheRead: number, cacheWrite = 0): TokenCost => ({
	input,
	output,
	cacheRead,
	cacheWrite,
});

function spec(id = "deepseek-v4-flash", provider = "deepseek"): ModelSpec<"openai-completions"> {
	return fixtureModel(id, "openai-completions", provider, {
		baseUrl: "https://api.deepseek.com",
		contextWindow: 1_000_000,
		maxTokens: 384_000,
		cost: card(9, 8, 7, 6),
	});
}

function usage(input = 1_000_000, output = 1_000_000, cacheRead = 1_000_000, cacheWrite = 1_000_000): Usage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

const monday = Date.parse("2026-09-07T00:00:00Z");
const peak = Date.parse("2026-09-10T02:00:00Z");
const offPeak = Date.parse("2026-09-10T05:00:00Z");

describe("time-based token pricing", () => {
	it("ends TypeSafe Jev 1.16 introductory pricing at midnight UTC without charging for output", () => {
		const bundled = getBundledModel("typesafe", "jev-1.16.0");
		// TypeSafe discovery reports zero rates when it lists a model without pricing.
		const discovered = buildModel({ ...bundled, cost: card(0, 0, 0) });
		const cutoff = Date.parse("2027-01-01T00:00:00Z");
		for (const model of [bundled, discovered]) {
			expect(calculateCost(model, usage(), cutoff - 1).total).toBeCloseTo(0.021, 12);
			expect(calculateCost(model, usage(), cutoff).total).toBeCloseTo(0.042, 12);
		}
	});

	it("uses half-open intervals at every UTC window edge", () => {
		const model = buildModel(spec());
		for (const [minute, before, at] of [
			[60, 0.15, 0.3],
			[240, 0.3, 0.15],
			[360, 0.15, 0.3],
			[600, 0.3, 0.15],
		] as const) {
			const timestamp = monday + minute * 60_000;
			expect(calculateUncachedInputCost(model.cost, 1_000_000, timestamp - 1)).toBeCloseTo(before, 12);
			expect(calculateUncachedInputCost(model.cost, 1_000_000, timestamp)).toBeCloseTo(at, 12);
		}
	});

	it("charges peak on every weekday and off-peak all weekend, independent of local date", () => {
		const model = buildModel(spec());
		for (let day = 0; day < 7; day++) {
			for (const minute of [120, 420]) {
				expect(
					calculateUncachedInputCost(model.cost, 1_000_000, monday + day * 86_400_000 + minute * 60_000),
				).toBeCloseTo(day < 5 ? 0.3 : 0.15, 12);
			}
		}
		// Both describe Monday 01:00 UTC, despite different local weekdays/hours.
		for (const instant of ["2026-09-06T18:00:00-07:00", "2026-09-07T10:00:00+09:00"]) {
			expect(calculateUncachedInputCost(model.cost, 1_000_000, Date.parse(instant))).toBeCloseTo(0.3, 12);
		}
	});

	it("prices mixed uncached, cached, and output tokens at each request's frozen timestamp", () => {
		const model = buildModel(spec());
		const first = usage();
		const second = usage();
		calculateCost(model, first, peak);
		calculateCost(model, second, offPeak);
		const rates = { ...card(0.3, 1.2, 0.006), total: 1.506 };
		for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
			expect(first.cost[field]).toBeCloseTo(rates[field], 12);
			expect(second.cost[field]).toBeCloseTo(rates[field] * 0.5, 12);
		}
		expect(first.cost.total + second.cost.total).toBeCloseTo(2.259, 12);
	});

	it("keeps Pro billing distinct from Flash after the canceled September transition", () => {
		const cutoff = Date.parse("2026-09-14T04:00:00Z");
		const nextPeak = Date.parse("2026-09-14T06:00:00Z");
		const proCard = { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 };
		const flashCard = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 };
		for (const pro of [buildModel(spec("deepseek-v4-pro")), getBundledModel("deepseek", "deepseek-v4-pro")]) {
			expect(getEffectiveTokenCost(pro.cost, cutoff)).toMatchObject(proCard);
			expect(getEffectiveTokenCost(pro.cost, nextPeak)).toMatchObject(proCard);
			expect(calculateCost(pro, usage(), cutoff - 1).total).toBeCloseTo(5.324, 12);
			expect(calculateCost(pro, usage(), cutoff).total).toBeCloseTo(2.662, 12);
			expect(calculateCost(pro, usage(), nextPeak).total).toBeCloseTo(5.324, 12);
		}
		expect(getEffectiveTokenCost(buildModel(spec("deepseek-flash")).cost, nextPeak)).toMatchObject(flashCard);
	});

	it("applies first-party policies to documented aliases but not reseller or expiring products", () => {
		for (const id of ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]) {
			expect(calculateCost(buildModel(spec(id)), usage(), offPeak).total).toBeCloseTo(0.753, 12);
		}
		for (const candidate of [
			spec("deepseek-v4-flash", "openrouter"),
			spec("deepseek/deepseek-v4-pro", "together"),
			spec("deepseek-v4.1-flash-expires-on-0910"),
		]) {
			const model = buildModel(candidate);
			expect(calculateCost(model, usage(), offPeak).total).toBeCloseTo(30, 12);
		}
		// Bundled rows must carry the same materialized pricing as discovery-built rows.
		expect(calculateCost(getBundledModel("deepseek", "deepseek-v4-flash"), usage(), offPeak).total).toBeCloseTo(
			0.753,
			12,
		);
	});

	it("selects effective rates before context tiers and discounts all billable token dimensions", () => {
		const cost: ModelCost = {
			...card(1, 2, 0.1, 1.25),
			longContext: { ...card(2, 4, 0.2, 2.5), inputThreshold: 100 },
			timeBased: {
				offPeakMultiplier: 0.5,
				peakWindows: [],
				effectiveRates: [
					{ ...card(5, 6, 0.5, 6.25), effectiveFrom: 2000 },
					{
						...card(3, 4, 0.3, 3.75),
						effectiveFrom: 1000,
						longContext: { ...card(4, 8, 0.4, 5), inputThreshold: 100, inputThresholdInclusive: true },
					},
				],
			},
		};
		const atThreshold = usage(40, 10, 20, 20);
		atThreshold.orchestration = { input: 10, output: 5, cacheRead: 10 };
		atThreshold.cttl = { ephemeral5m: 10, ephemeral1h: 5 };
		const charged = calculateUsageCost(cost, atThreshold, 1000);
		expect(charged.input).toBeCloseTo(((50 * 4) / 1e6) * 0.5, 12);
		expect(charged.output).toBeCloseTo(((15 * 8) / 1e6) * 0.5, 12);
		expect(charged.cacheRead).toBeCloseTo(((30 * 0.4) / 1e6) * 0.5, 12);
		expect(charged.cacheWrite).toBeCloseTo(((15 * 5 + 5 * 8) / 1e6) * 0.5, 12);
		expect(calculateUncachedInputCost(cost, 100, 999)).toBeCloseTo(((100 * 1) / 1e6) * 0.5, 12);
		expect(calculateUncachedInputCost(cost, 101, 999)).toBeCloseTo(((101 * 2) / 1e6) * 0.5, 12);
		expect(calculateUncachedInputCost(cost, 99, 1000)).toBeCloseTo(((99 * 3) / 1e6) * 0.5, 12);
		// A later full replacement without a tier must not inherit the base/previous tier.
		expect(calculateUncachedInputCost(cost, 101, 2000)).toBeCloseTo(((101 * 5) / 1e6) * 0.5, 12);
	});

	it("defaults scheduled pricing to now but never consults the clock for flat cards", () => {
		const clock = spyOn(Date, "now").mockReturnValue(offPeak);
		try {
			const flat = spec().cost;
			expect(calculateUsageCost(flat, usage()).total).toBeCloseTo(30, 12);
			expect(calculateUncachedInputCost(flat, 1_000_000)).toBeCloseTo(9, 12);
			expect(clock).not.toHaveBeenCalled();
			const scheduled = buildModel(spec()).cost;
			expect(calculateUsageCost(scheduled, usage()).total).toBeCloseTo(0.753, 12);
		} finally {
			clock.mockRestore();
		}
	});
});

const minute = 60_000;
const day = 86_400_000;
const week = 7 * day;
const weekdays = [1, 2, 3, 4, 5];

function scheduled(windows: [number[], number, number][], offPeakMultiplier = 0.5): ModelCost {
	return {
		...spec().cost,
		timeBased: {
			offPeakMultiplier,
			peakWindows: windows.map(([weekdays, startMinute, endMinute]) => ({ weekdays, startMinute, endMinute })),
		},
	};
}

describe("recurring tariff period and transitions", () => {
	it("uses half-open recurring boundaries even when both periods charge the same rate", () => {
		const cost = scheduled([[[1], 60, 120]], 1);
		const start = monday + 60 * minute;
		const end = monday + 120 * minute;
		for (const [at, period, next] of [
			[start - 1, "off-peak", start],
			[start, "peak", end],
			[end - 1, "peak", end],
			[end, "off-peak", start + week],
		] as const) {
			expect(getTimeBasedPricingPeriod(cost, at)).toBe(period);
			expect(getNextTimeBasedPricingTransition(cost, at)).toBe(next);
		}
	});

	it("does not wake at an overlapping or touching edge when the period cannot change", () => {
		const cost = scheduled([
			[[1], 180, 240],
			[[1], 60, 120],
			[[1], 90, 180],
		]);
		const start = monday + 60 * minute;
		const end = monday + 240 * minute;
		expect(getNextTimeBasedPricingTransition(cost, monday)).toBe(start);
		for (const at of [start, monday + 120 * minute, monday + 180 * minute]) {
			expect(getNextTimeBasedPricingTransition(cost, at)).toBe(end);
		}
	});

	it("crosses the weekend and merges midnight windows across UTC week rollover", () => {
		const business = scheduled([
			[weekdays, 60, 240],
			[weekdays, 360, 600],
		]);
		const fridayEnd = monday + 4 * day + 600 * minute;
		const sunday = monday + 6 * day;
		expect(getTimeBasedPricingPeriod(business, fridayEnd)).toBe("off-peak");
		for (const at of [fridayEnd, sunday])
			expect(getNextTimeBasedPricingTransition(business, at)).toBe(monday + week + 60 * minute);
		const midnight = scheduled([
			[[6], 1380, 1440],
			[[0], 0, 60],
		]);
		expect(getTimeBasedPricingPeriod(midnight, sunday)).toBe("peak");
		for (const at of [sunday - minute, sunday])
			expect(getNextTimeBasedPricingTransition(midnight, at)).toBe(sunday + 60 * minute);
	});

	it("does not set a timer if the period never changes", () => {
		const allWeek = scheduled([[[0, 1, 2, 3, 4, 5, 6], 0, 1440]]);
		const noWindows = scheduled([]);
		expect(getTimeBasedPricingPeriod(allWeek, monday)).toBe("peak");
		expect(getTimeBasedPricingPeriod(noWindows, monday)).toBe("off-peak");
		for (const cost of [allWeek, noWindows])
			expect(getNextTimeBasedPricingTransition(cost, monday + 1)).toBeUndefined();
	});

	it("consults the clock only for scheduled cards with no supplied timestamp", () => {
		const clock = spyOn(Date, "now").mockReturnValue(peak);
		try {
			const flat = spec().cost;
			const cost = scheduled([
				[weekdays, 60, 240],
				[weekdays, 360, 600],
			]);
			expect(getTimeBasedPricingPeriod(flat)).toBeUndefined();
			expect(getNextTimeBasedPricingTransition(flat)).toBeUndefined();
			expect(getTimeBasedPricingPeriod(cost, offPeak)).toBe("off-peak");
			expect(getNextTimeBasedPricingTransition(cost, offPeak)).toBe(Date.parse("2026-09-10T06:00:00Z"));
			expect(clock).not.toHaveBeenCalled();
			expect(getTimeBasedPricingPeriod(cost)).toBe("peak");
			expect(getNextTimeBasedPricingTransition(cost)).toBe(Date.parse("2026-09-10T04:00:00Z"));
		} finally {
			clock.mockRestore();
		}
	});
});

function schedulePayload() {
	return {
		offPeakMultiplier: 0.5,
		peakWindows: { morning: { weekdays: "1,2,3,4,5", startMinute: 60, endMinute: 240 } },
		effectiveRates: {
			next: { effectiveFrom: "2026-09-14T04:00:00Z", input: 3, output: 4, cacheRead: 0.1, cacheWrite: 0 },
		},
	};
}

describe("financial schedule validation", () => {
	it("normalizes named KDL objects into an executable schedule", () => {
		const model = spec("custom-model", "custom");
		applyCatalogCorrections(model, { timeBased: schedulePayload() });
		expect(calculateUncachedInputCost(model.cost, 1_000_000, Date.parse("2026-09-14T04:00:00Z"))).toBeCloseTo(
			1.5,
			12,
		);
	});

	it("rejects malformed financial payloads instead of silently changing billing", () => {
		const valid = schedulePayload();
		const { morning } = valid.peakWindows;
		const { next } = valid.effectiveRates;
		const invalid = [
			{ ...valid, offPeakMultiplier: -0.5 },
			{ ...valid, offPeakMultiplier: Number.NaN },
			{ ...valid, peakWindows: [] },
			{ ...valid, peakWindow: valid.peakWindows },
			{ ...valid, effectiveRates: { first: next, second: next } },
			...[{ weekdays: "1,7" }, { weekdays: "1,1" }, { startMinute: 240 }, { endMinute: 1441 }].map(outside => ({
				...valid,
				peakWindows: { morning: { ...morning, ...outside } },
			})),
			...[
				{ effectiveFrom: "2026-02-30T04:00:00Z" },
				{ input: Infinity },
				{ longContext: { inputThreshold: 10 } },
			].map(outside => ({
				...valid,
				effectiveRates: { next: { ...next, ...outside } },
			})),
		];
		for (const payload of invalid) expect(() => materializeTimeBasedCost(payload)).toThrow("Invalid time-based-cost");
		const serialized = materializeTimeBasedCost(valid);
		expect(
			isTimeBasedCost({
				...serialized,
				effectiveRates: [{ ...serialized.effectiveRates?.[0], effectiveFrom: Infinity }],
			}),
		).toBe(false);
	});

	it("rejects malformed cost-patch and cost-fallback dated cards instead of keeping the old price", () => {
		const card = { effectiveFrom: "2026-12-01T08:00:00Z", input: 4, output: 20 };
		const invalid = [
			{ ...card, effectiveFrom: "2026-12-01" },
			{ ...card, effectiveFrom: "2026-02-30T08:00:00Z" },
			{ ...card, input: -1 },
			{ ...card, cache_read: 0.2 },
		];
		for (const axis of ["costPatch", "costFallback"] as const) {
			const name = axis === "costPatch" ? "cost-patch" : "cost-fallback";
			for (const effectiveRate of invalid) {
				const catalog = { [axis]: { input: 2, output: 10, effectiveRates: { listPrice: effectiveRate } } };
				expect(() => applyCatalogCorrections(spec("custom-model", "custom"), catalog)).toThrow(`Invalid ${name}`);
			}
			const duplicate = { [axis]: { input: 2, output: 10, effectiveRates: { first: card, second: card } } };
			expect(() => applyCatalogCorrections(spec("custom-model", "custom"), duplicate)).toThrow(`Invalid ${name}`);
		}
	});
});

describe("pricing discovery and cache", () => {
	it("retains custom static schedules when merging discovery ratecards and restoring cache", async () => {
		await withTempDir(async tempDir => {
			const base = spec("scheduled-model", "custom-scheduled");
			base.cost.timeBased = { offPeakMultiplier: 0.5, peakWindows: [] };
			const dynamic = { ...base, cost: { input: 4, output: 3, cacheRead: 2, cacheWrite: 1 } };
			const options = {
				providerId: base.provider,
				staticModels: [base],
				cacheDbPath: path.join(tempDir, "models.db"),
			};
			const online = await resolveProviderModels<"openai-completions">(
				{ ...options, fetchDynamicModels: async () => [dynamic] },
				"online",
			);
			expect(calculateCost(online.models[0]!, usage(), offPeak).total).toBeCloseTo(5, 12);
			const offline = await resolveProviderModels<"openai-completions">(options, "offline");
			expect(calculateCost(offline.models[0]!, usage(), offPeak).total).toBeCloseTo(5, 12);
		});
	});
});

describe("DeepSeek provider metadata corrections", () => {
	const id = "deepseek-flash";
	const efforts = [Effort.Low, Effort.High, Effort.Max];

	it("keeps the bare alias's V4.1 limits, effort ladder, and tool replay through provider resolution", async () => {
		const bundled = getBundledModel<"openai-completions">("deepseek", id);
		const { models } = await resolveProviderModels<"openai-completions">(
			{
				providerId: "deepseek",
				staticModels: [bundled as ModelSpec<"openai-completions">],
				cacheDbPath: ":memory:",
			},
			"offline",
		);
		const model = models.find(model => model.id === id);
		expect(model).toMatchObject({
			contextWindow: 1_000_000,
			maxTokens: 384_000,
			reasoning: true,
			thinking: { mode: "effort", efforts },
			compat: {
				supportsToolChoice: false,
				maxTokensField: "max_tokens",
				reasoningContentField: "reasoning_content",
				requiresReasoningContentForToolCalls: true,
				requiresAssistantContentForToolCalls: true,
				allowsSyntheticReasoningContentForToolCalls: false,
			},
		});
	});

	it("upgrades stale non-reasoning alias specs to V4.1", () => {
		const model = buildModel({ ...spec(id), reasoning: false });
		expect(model).toMatchObject({ reasoning: true, thinking: { efforts } });
	});
});

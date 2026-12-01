import { describe, expect, it } from "bun:test";
import { getClaudeCodeVersion } from "@oh-my-pi/pi-ai/providers/claude-code-fingerprint";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { claudeRankingStrategy } from "@oh-my-pi/pi-ai/usage/claude";
import { CANONICAL_USAGE_URL, claudeUsage, jsonResponse, plainUsageUrls, recordingFetch } from "./helpers/tai12";

const HOUR = 3_600_000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

/** Poll once against a payload served for every URL; returns the report and the `/usage` URLs hit. */
async function usageFor(payload: Record<string, unknown>) {
	const { fetch, urls } = recordingFetch(() => jsonResponse(200, payload));
	return { report: await claudeUsage(fetch), usageUrls: plainUsageUrls(urls) };
}

const limitRow = (kind: string, percent: number, resets_at: string, scope: unknown = null, is_active = true) => ({
	kind,
	group: kind === "session" ? "session" : "weekly",
	percent,
	severity: "normal",
	resets_at,
	scope,
	is_active,
});
const fableScope = { model: { display_name: "Fable", id: null }, surface: null };

describe("claude usage request headers", () => {
	it("sends aligned anthropic fingerprint and bearer auth headers", async () => {
		const { fetch, urls, inits } = recordingFetch(() => jsonResponse(200, { five_hour: { utilization: 42 } }));
		await claudeUsage(fetch);

		expect(plainUsageUrls(urls)).toEqual([CANONICAL_USAGE_URL]);
		const headers = new Headers(inits[urls.indexOf(CANONICAL_USAGE_URL)]?.headers);
		expect(headers.get("authorization")).toBe("Bearer oat-test");
		expect(headers.get("user-agent")).toBe(`claude-cli/${getClaudeCodeVersion()} (external, cli)`);
		expect(
			headers
				.get("anthropic-beta")
				?.split(",")
				.map(token => token.trim()),
		).toEqual(
			expect.arrayContaining([
				"claude-code-20250219",
				"oauth-2025-04-20",
				"interleaved-thinking-2025-05-14",
				"redact-thinking-2026-02-12",
				"context-management-2025-06-27",
				"prompt-caching-scope-2026-01-05",
				"advanced-tool-use-2025-11-20",
				"effort-2025-11-24",
				"extended-cache-ttl-2025-04-11",
			]),
		);
	});

	it("does not invent reset timestamps when Claude omits them", async () => {
		const { report } = await usageFor({ five_hour: { utilization: 42 } });
		expect(report?.limits[0]?.id).toBe("anthropic:5h");
		expect(report?.limits[0]?.window?.resetsAt).toBeUndefined();
	});

	it("surfaces the Fable weekly scoped limit from the limits array as a tiered UsageLimit", async () => {
		const [fiveHourReset, sevenDayReset, fableReset] = [inHours(5), inHours(72), inHours(96)];
		const { report } = await usageFor({
			five_hour: { utilization: 16, resets_at: fiveHourReset },
			seven_day: { utilization: 18, resets_at: sevenDayReset },
			seven_day_opus: null,
			seven_day_sonnet: null,
			limits: [
				limitRow("session", 16, fiveHourReset),
				limitRow("weekly_all", 18, sevenDayReset),
				limitRow("weekly_scoped", 28, fableReset, fableScope),
			],
		});

		expect(report?.limits.map(limit => limit.id)).toEqual(["anthropic:5h", "anthropic:7d", "anthropic:7d:fable"]);
		const fable = report?.limits.find(limit => limit.id === "anthropic:7d:fable");
		expect(fable).toMatchObject({
			label: "Claude 7 Day (Fable)",
			scope: { provider: "anthropic", tier: "fable", windowId: "7d" },
			window: { durationMs: 7 * 24 * HOUR, label: "7 Day", resetsAt: Date.parse(fableReset) },
			amount: { used: 28, limit: 100, remaining: 72, unit: "percent" },
			status: "ok",
		});
		expect(fable?.scope.shared).toBeUndefined();
		expect(fable?.amount.remainingFraction).toBeCloseTo(0.72);
		expect(fable?.amount.usedFraction).toBeCloseTo(0.28);
		const weekly = report?.limits.find(limit => limit.id === "anthropic:7d");
		expect(weekly?.amount.used).toBe(18);
		expect(weekly?.scope.shared).toBe(true);
	});

	it("surfaces inactive scoped limits and skips unnamed ones", async () => {
		const reset = inHours(96);
		const { report } = await usageFor({
			five_hour: { utilization: 16, resets_at: inHours(5) },
			limits: [
				// Only the binding limit is `is_active`; an idle scoped bucket still carries real utilization.
				limitRow("weekly_scoped", 5, reset, fableScope, false),
				limitRow("weekly_scoped", 40, reset, { model: null, surface: null }),
			],
		});

		expect(report?.limits.map(limit => limit.id)).toEqual(["anthropic:5h", "anthropic:7d:fable"]);
		expect(report?.limits[1]).toMatchObject({
			amount: { used: 5 },
			window: { resetsAt: Date.parse(reset) },
			status: "ok",
		});
	});

	it.each([
		[
			"session/weekly_all limits",
			{ limits: [limitRow("session", 16, inHours(5)), limitRow("weekly_all", 18, inHours(72))] },
			["anthropic:5h", "anthropic:7d"],
		],
		["current spend", { spend: { enabled: true, used: money(1_234), limit: null } }, ["anthropic:extra"]],
		[
			"legacy extra_usage",
			{ extra_usage: { is_enabled: true, used_credits: 1_234, monthly_limit: 10_000 } },
			["anthropic:extra"],
		],
	])("accepts a %s-only payload on the first usage fetch", async (_name, payload, ids) => {
		const { report, usageUrls } = await usageFor(payload);
		expect(usageUrls).toEqual([CANONICAL_USAGE_URL]);
		expect(report?.limits.map(limit => limit.id)).toEqual(ids);
	});

	it("marks session/weekly_all fallback limits as shared", async () => {
		const { report } = await usageFor({
			limits: [limitRow("session", 16, inHours(5)), limitRow("weekly_all", 18, inHours(72))],
		});
		expect(report?.limits.map(limit => [limit.scope.shared, limit.amount.used])).toEqual([
			[true, 16],
			[true, 18],
		]);
	});
});

function money(amount_minor: number, currency = "USD", exponent: number | null = 2) {
	return exponent === null ? { amount_minor, currency } : { amount_minor, currency, exponent };
}
const spendOf = (used: unknown, limit: unknown = null) => ({ enabled: true, used, limit });
const legacy = (overrides: Record<string, unknown> = {}) => ({
	is_enabled: true,
	monthly_limit: 10_000,
	used_credits: 1_234,
	...overrides,
});
const USD_12_34_OF_100 = { used: 12.34, limit: 100, remaining: 87.66, unit: "usd" };
const UNSAFE = Number.MAX_SAFE_INTEGER + 1;

describe("claude extra usage", () => {
	async function extraFor(payload: Record<string, unknown>): Promise<UsageLimit | undefined> {
		const { report } = await usageFor({ five_hour: { utilization: 42 }, ...payload });
		return report?.limits.find(limit => limit.id === "anthropic:extra");
	}

	it("normalizes capped zero spend without inventing a reset window", async () => {
		expect(await extraFor({ spend: spendOf(money(0), money(50_000)) })).toEqual({
			id: "anthropic:extra",
			label: "Claude Extra Usage",
			scope: { provider: "anthropic", windowId: "extra" },
			amount: { used: 0, limit: 500, remaining: 500, usedFraction: 0, remainingFraction: 1, unit: "usd" },
			status: "ok",
		});
	});

	it.each<[number, Partial<UsageLimit["amount"]>, UsageLimit["status"]]>([
		[45_000, { used: 450, remaining: 50, usedFraction: 0.9, remainingFraction: 0.1 }, "warning"],
		[50_000, { used: 500, remaining: 0, usedFraction: 1, remainingFraction: 0 }, "exhausted"],
		[62_500, { used: 625, remaining: 0, usedFraction: 1.25, remainingFraction: 0 }, "exhausted"],
	])("derives capped spend fractions and status from dollars (used %p of 50000)", async (used, amount, status) => {
		// The upstream percent is ignored in favour of the dollar amounts.
		const extra = await extraFor({ spend: { ...spendOf(money(used), money(50_000)), percent: 0 } });
		expect(extra?.amount).toEqual({ ...amount, limit: 500, unit: "usd" });
		expect(extra?.status).toBe(status);
	});

	it.each([
		["current spend", { spend: { ...spendOf(money(1_234)), percent: 0 } }],
		["legacy extra_usage", { extra_usage: legacy({ monthly_limit: null }) }],
	])("normalizes uncapped %s without fabricating a cap or status", async (_name, payload) => {
		const extra = await extraFor(payload);
		expect(extra?.amount).toEqual({ used: 12.34, unit: "usd" });
		expect(extra).not.toHaveProperty("status");
	});

	it("honors the current spend exponent and case-insensitive USD currency", async () => {
		expect((await extraFor({ spend: spendOf(money(12_345, "usd", 3)) }))?.amount).toEqual({
			used: 12.345,
			unit: "usd",
		});
	});

	it("uses valid current spend instead of legacy extra_usage", async () => {
		const extra = await extraFor({ spend: spendOf(money(500), money(1_000)), extra_usage: legacy() });
		expect(extra?.amount).toEqual({
			used: 5,
			limit: 10,
			remaining: 5,
			usedFraction: 0.5,
			remainingFraction: 0.5,
			unit: "usd",
		});
	});

	it.each([
		["disabled", { enabled: false, used: money(500), limit: null }],
		["non-object", "unavailable"],
		["non-true gate", { enabled: "yes", used: money(500), limit: null }],
		["invalid used", spendOf({ amount_minor: "invalid", currency: "USD", exponent: 2 })],
		["fractional used", spendOf(money(1.5))],
		["negative used", spendOf(money(-1))],
		["fractional exponent", spendOf(money(500, "USD", 1.5))],
		["negative exponent", spendOf(money(500, "USD", -1))],
		["non-USD used", spendOf(money(500, "EUR"))],
		["missing used exponent", spendOf(money(500, "USD", null))],
		["missing used currency", spendOf({ amount_minor: 500, exponent: 2 })],
		["missing limit key", { enabled: true, used: money(500) }],
		["invalid limit", spendOf(money(500), { amount_minor: "invalid", currency: "USD", exponent: 2 })],
		["zero limit", spendOf(money(500), money(0))],
		["negative limit", spendOf(money(500), money(-100))],
		["non-USD limit", spendOf(money(500), money(1_000, "EUR"))],
		["unsafe used minor units", spendOf(money(UNSAFE))],
		["unsafe used exponent", spendOf(money(1, "USD", UNSAFE))],
		["non-finite used divisor", spendOf(money(1, "USD", 309))],
		["unsafe limit minor units", spendOf(money(1), money(UNSAFE))],
		["unsafe limit exponent", spendOf(money(1), money(1, "USD", UNSAFE))],
		["infinite fraction", spendOf(money(Number.MAX_SAFE_INTEGER, "USD", 0), money(1, "USD", 308))],
	])("treats %s current spend as authoritative, without legacy fallback", async (_name, spend) => {
		expect(await extraFor({ spend, extra_usage: legacy() })).toBeUndefined();
	});

	it.each([
		["absent", { extra_usage: legacy({ decimal_places: 2, currency: "USD" }) }],
		["null", { spend: null, extra_usage: legacy({ decimal_places: 2, currency: "USD" }) }],
		["absent, legacy defaulting to cents", { extra_usage: legacy() }],
	])("falls back to legacy extra_usage when current spend is %s", async (_name, payload) => {
		const amount = (await extraFor(payload))?.amount;
		expect(amount).toMatchObject(USD_12_34_OF_100);
		expect(amount?.usedFraction).toBeCloseTo(0.1234);
		expect(amount?.remainingFraction).toBeCloseTo(0.8766);
	});

	it("honors non-default legacy decimal_places scaling", async () => {
		const extra_usage = legacy({ monthly_limit: 50_000, used_credits: 12_345, decimal_places: 3, currency: "usd" });
		expect((await extraFor({ extra_usage }))?.amount).toEqual({
			used: 12.345,
			limit: 50,
			remaining: 37.655,
			usedFraction: 0.2469,
			remainingFraction: 0.7531,
			unit: "usd",
		});
	});

	it.each([
		["disabled gate", legacy({ is_enabled: false })],
		["non-true gate", legacy({ is_enabled: "yes" })],
		["missing monthly_limit", legacy({ monthly_limit: undefined })],
		["non-USD currency", legacy({ currency: "EUR" })],
		["invalid used", legacy({ used_credits: "invalid" })],
		["fractional used", legacy({ used_credits: 1.5 })],
		["unsafe used", legacy({ used_credits: UNSAFE })],
		["fractional decimal_places", legacy({ decimal_places: 1.5 })],
		["unsafe decimal_places", legacy({ decimal_places: UNSAFE })],
		["non-finite decimal divisor", legacy({ decimal_places: 309 })],
		["zero cap", legacy({ monthly_limit: 0, used_credits: 0 })],
		["negative cap", legacy({ monthly_limit: -100, used_credits: 0 })],
	])("rejects disabled or malformed legacy extra_usage: %s", async (_name, extra_usage) => {
		expect(await extraFor({ extra_usage })).toBeUndefined();
	});
});

describe("claude ranking strategy", () => {
	function usageLimit(
		windowId: "5h" | "7d",
		usedFraction: number,
		extra: { tier?: "fable"; durationMs?: number; resetsAt?: number } = {},
	): UsageLimit {
		const { tier, ...windowExtra } = extra;
		const used = usedFraction * 100;
		return {
			id: tier ? `anthropic:${windowId}:${tier}` : `anthropic:${windowId}`,
			label: tier ? "Claude 7 Day (Fable)" : `Claude ${windowId === "5h" ? "5 Hour" : "7 Day"}`,
			scope: { provider: "anthropic", windowId, ...(tier ? { tier } : { shared: true }) },
			window: { id: windowId, label: windowId === "5h" ? "5 Hour" : "7 Day", ...windowExtra },
			amount: {
				used,
				limit: 100,
				remaining: 100 - used,
				usedFraction,
				remainingFraction: 1 - usedFraction,
				unit: "percent",
			},
			status: "ok",
		};
	}

	function report(sharedWeeklyUsed: number, fableWeeklyUsed: number): UsageReport {
		return {
			provider: "anthropic",
			fetchedAt: Date.now(),
			limits: [
				usageLimit("5h", 0.2),
				usageLimit("7d", sharedWeeklyUsed),
				usageLimit("7d", fableWeeklyUsed, { tier: "fable" }),
				{
					id: "anthropic:extra",
					label: "Claude Extra Usage",
					scope: { provider: "anthropic", windowId: "extra" },
					amount: { used: 100, unit: "usd", limit: 100, remaining: 0, usedFraction: 1, remainingFraction: 0 },
					status: "exhausted",
				},
			],
		};
	}

	it("gates on shared umbrella limits only, keeping capped extra usage display-only", () => {
		const capped = report(0.18, 0.64);
		const scopeLimits = claudeRankingStrategy.scopeLimits;
		if (!scopeLimits) throw new Error("expected claude scopeLimits");
		const windows = claudeRankingStrategy.findWindowLimits(capped, { modelId: "claude-opus-4-8" });

		expect([windows.primary?.id, windows.secondary?.id]).toEqual(["anthropic:5h", "anthropic:7d"]);
		for (const modelId of [undefined, "claude-opus-4-8", "claude-fable-5"]) {
			expect(scopeLimits(capped, modelId ? { modelId } : undefined).map(limit => limit.id)).toEqual([
				"anthropic:5h",
				"anthropic:7d",
			]);
		}
		expect(claudeRankingStrategy.blockScope?.({ modelId: "claude-fable-5" })).toBe("tier:fable");
		expect(claudeRankingStrategy.blockScope?.({ modelId: "claude-mythos-5" })).toBe("tier:mythos");
		expect(claudeRankingStrategy.blockScope?.({ modelId: "claude-opus-4-8" })).toBeUndefined();
		expect(claudeRankingStrategy.blockScope?.({})).toBeUndefined();
	});

	it.each([
		["the more used Fable cap for Fable", 0.18, 0.64, "claude-fable-5", "anthropic:7d:fable"],
		["the more used shared cap for Fable", 0.74, 0.31, "claude-fable-5", "anthropic:7d"],
		["the shared cap for Opus", 0.18, 0.64, "claude-opus-4-8", "anthropic:7d"],
		["the shared cap without a model", 0.18, 0.64, undefined, "anthropic:7d"],
	])("picks %s as secondary", (_name, shared, fable, modelId, expected) => {
		const windows = claudeRankingStrategy.findWindowLimits(report(shared, fable), modelId ? { modelId } : undefined);
		expect(windows.secondary?.id).toBe(expected);
	});

	it("ranks the Fable weekly secondary by drain pressure instead of raw used fraction", () => {
		const now = Date.now();
		const durationMs = 7 * 24 * HOUR;
		const drained: UsageReport = {
			provider: "anthropic",
			fetchedAt: now,
			limits: [
				usageLimit("5h", 0.2),
				usageLimit("7d", 0.4, { durationMs, resetsAt: now + 160 * HOUR }),
				usageLimit("7d", 0.9, { tier: "fable", durationMs, resetsAt: now + HOUR }),
			],
		};

		expect(claudeRankingStrategy.findWindowLimits(drained, { modelId: "claude-fable-5" }).secondary?.id).toBe(
			"anthropic:7d",
		);
	});
});

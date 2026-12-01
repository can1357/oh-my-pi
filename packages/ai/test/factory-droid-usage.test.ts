import { describe, expect, it } from "bun:test";
import { quotaTierFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { factoryDroidRegistry } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import type { UsageFetchContext, UsageReport } from "../src/usage";
import {
	factoryDroidRankingStrategy as strategy,
	factoryDroidUsageProvider,
	parseFactoryDroidUsage,
} from "../src/usage/factory-droid";

function modelInPool(pool: "core" | "standard"): string {
	const model = factoryDroidRegistry().find(({ spec }) => quotaTierFor("factory-droid", spec.id) === pool);
	if (!model) throw new Error(`no ${pool} model in the Factory registry`);
	return model.spec.id;
}

const limit = (report: UsageReport | null, id: string) =>
	report?.limits.find(entry => entry.id === `factory-droid:${id}`);
const window = (usedPercent: number, windowEnd: string | null, secondsRemaining: number | null = null) => ({
	usedPercent,
	windowEnd,
	secondsRemaining,
});

/** Live shape captured from GET /api/billing/limits (droid 0.189.0 account). */
const LIVE_PAYLOAD = {
	usesTokenRateLimitsBilling: true,
	limits: {
		standard: {
			fiveHour: window(10, "2026-08-07T07:04:42.775Z"),
			weekly: window(4, "2026-08-14T02:04:42.775Z", 551078),
			monthly: window(1, "2026-09-06T02:04:42.775Z", 2538278),
		},
		core: { fiveHour: window(0, null), weekly: window(0, null), monthly: window(0, null) },
	},
	extraUsageBalanceCents: 0,
	overagePreference: "droidCore",
	extraUsageAllowed: true,
};

describe("parseFactoryDroidUsage", () => {
	it("maps pool × window percent limits with reset timestamps", () => {
		// Pin the fetch time just after the capture date so its windowEnds are live (past windowEnds read as lapsed).
		const report = parseFactoryDroidUsage(LIVE_PAYLOAD, Date.parse("2026-08-07T06:00:00.000Z"));
		expect(report?.provider).toBe("factory-droid");
		expect(report?.limits).toHaveLength(6); // 2 pools × 3 windows; no zero balance row
		const standard5h = limit(report, "standard:5h");
		expect(standard5h?.amount).toMatchObject({ used: 10, limit: 100, unit: "percent" });
		expect(standard5h?.status).toBe("ok");
		expect(standard5h?.window?.resetsAt).toBe(Date.parse("2026-08-07T07:04:42.775Z"));
		const coreMonthly = limit(report, "core:monthly");
		expect(coreMonthly?.amount.used).toBe(0);
		expect(coreMonthly?.window?.resetsAt).toBeUndefined(); // windowEnd was null
	});

	it("marks near-exhausted windows and includes a positive extra balance", () => {
		const payload = {
			limits: {
				standard: {
					fiveHour: window(97, "2026-08-25T16:00:00.000Z"),
					weekly: window(100, "2026-08-29T12:00:00.000Z"),
				},
			},
			extraUsageBalanceCents: 1250,
		};
		const report = parseFactoryDroidUsage(payload, Date.parse("2026-08-25T12:00:00.000Z"));
		expect(limit(report, "standard:5h")?.status).toBe("warning");
		expect(limit(report, "standard:weekly")?.status).toBe("exhausted");
		expect(limit(report, "extra-balance")?.amount).toMatchObject({ limit: 12.5, remaining: 12.5, unit: "usd" });
	});

	it("reads lapsed windows as fresh, even when frozen at 100% used", () => {
		// Live shape captured 2026-08-25 (droid 0.203.0): ended Core windows keep reporting their final 100% with a
		// past windowEnd; the droid CLI (windowEnd >= now = active) and dashboard both show 0%.
		const payload = {
			limits: {
				standard: { fiveHour: window(85, "2026-08-25T23:28:38.072Z", 10536) },
				core: {
					fiveHour: window(100, "2026-08-14T05:41:54.205Z"),
					weekly: window(100, "2026-08-15T02:53:13.005Z"),
					monthly: window(38, "2026-09-07T02:53:13.005Z", 1059610),
				},
			},
		};
		const report = parseFactoryDroidUsage(payload, Date.parse("2026-08-25T20:30:00.000Z"));
		for (const lapsed of [limit(report, "core:5h"), limit(report, "core:weekly")]) {
			expect(lapsed?.amount).toMatchObject({ used: 0, remaining: 100 });
			expect(lapsed?.status).toBe("ok");
			expect(lapsed?.window?.resetsAt).toBeUndefined();
		}
		expect(limit(report, "core:monthly")?.amount.used).toBe(38);
		expect(limit(report, "core:monthly")?.window?.resetsAt).toBe(Date.parse("2026-09-07T02:53:13.005Z"));
		expect(limit(report, "standard:5h")).toMatchObject({ amount: { used: 85 }, status: "ok" });
	});

	it("treats a window ending exactly at fetch time as active but a past end as lapsed", () => {
		const end = Date.parse("2026-08-25T12:00:00.000Z");
		const payload = { limits: { core: { fiveHour: window(100, new Date(end).toISOString()) } } };
		const atEnd = parseFactoryDroidUsage(payload, end)?.limits[0];
		const afterEnd = parseFactoryDroidUsage(payload, end + 1)?.limits[0];
		expect(atEnd?.status).toBe("exhausted");
		expect(atEnd?.window?.resetsAt).toBe(end);
		expect(afterEnd?.status).toBe("ok");
		expect(afterEnd?.window?.resetsAt).toBeUndefined();
	});

	it("keeps a valid non-window-billed account visible without inventing quota, and rejects windowless payloads", () => {
		const fetchedAt = 123456;
		const nonWindowBilled = { usesTokenRateLimitsBilling: false, overagePreference: null, canManageOverage: false };
		expect(parseFactoryDroidUsage(nonWindowBilled, fetchedAt)).toMatchObject({
			provider: "factory-droid",
			fetchedAt,
			limits: [],
		});
		expect(parseFactoryDroidUsage({ ...LIVE_PAYLOAD, usesTokenRateLimitsBilling: false }, fetchedAt)?.limits).toEqual(
			[],
		);
		for (const windowless of [{ usesTokenRateLimitsBilling: true }, {}, { limits: {} }, "nope"]) {
			expect(parseFactoryDroidUsage(windowless, fetchedAt)).toBeNull();
		}
	});
});

describe("Factory Droid model quota routing", () => {
	it("scopes ranking and blocking to the model's billing pool", () => {
		const fetchedAt = Date.parse("2026-08-07T06:00:00.000Z");
		const soon = "2026-08-07T07:00:00.000Z";
		const later = "2026-08-10T07:00:00.000Z";
		const report = parseFactoryDroidUsage(
			{
				limits: {
					standard: { fiveHour: window(100, soon), weekly: window(95, later) },
					core: { fiveHour: window(20, soon), weekly: window(30, later) },
				},
			},
			fetchedAt,
		);
		if (!report) throw new Error("expected usage windows");
		const core = { modelId: modelInPool("core") };
		const standard = { modelId: modelInPool("standard") };
		expect(strategy.blockScope?.(core)).toBe("pool:core");
		expect(strategy.findWindowLimits(report, core).primary?.amount.usedFraction).toBe(0.2);
		expect(strategy.scopeLimits?.(report, core).every(entry => entry.id.includes(":core:"))).toBe(true);
		expect(strategy.blockScope?.(standard)).toBe("pool:standard");
		expect(strategy.findWindowLimits(report, standard).primary?.status).toBe("exhausted");
		expect(strategy.scopeLimits?.(report, standard).every(entry => entry.id.includes(":standard:"))).toBe(true);
		const healable = strategy.healableBlockScopes?.(report);
		const scope = (name: string) => healable?.find(entry => entry.blockScope === name)?.limits ?? [];
		expect(scope("pool:core").every(entry => entry.status !== "exhausted")).toBe(true);
		expect(scope("pool:standard").some(entry => entry.status === "exhausted")).toBe(true);
		expect(strategy.blockScope?.({ modelId: "unknown-model" })).toBe("pool:unknown");
		expect(strategy.scopeLimits?.(report, { modelId: "unknown-model" })).toHaveLength(4);
		// A paid balance does not heal exhausted pools.
		const funded = parseFactoryDroidUsage(
			{
				limits: { standard: { fiveHour: window(100, soon) }, core: { fiveHour: window(100, soon) } },
				extraUsageBalanceCents: 200,
			},
			fetchedAt,
		);
		if (!funded) throw new Error("expected funded windows");
		expect(strategy.findWindowLimits(funded, core).primary?.status).toBe("exhausted");
		expect(strategy.healableBlockScopes?.(funded)?.some(entry => entry.healthy === true)).toBe(false);
	});
});

describe("factoryDroidUsageProvider.fetchUsage", () => {
	const fetchUsage = (accessToken: string, ctx: UsageFetchContext, scope: Record<string, string> = {}) =>
		factoryDroidUsageProvider.fetchUsage(
			{ provider: "factory-droid", credential: { type: "oauth", accessToken, ...scope } },
			ctx,
		);

	it("fetches billing for the credential's residency and canonical organization", async () => {
		let seen: { url: string; headers: Headers } | undefined;
		const report = await fetchUsage(
			"workos-token",
			{
				fetch: async (url, init) => {
					seen = { url: String(url), headers: new Headers(init?.headers) };
					return Response.json(LIVE_PAYLOAD);
				},
			},
			{ orgId: "canonical-org", region: "eu", inferenceRegion: "us" },
		);
		expect(limit(report, "core:5h")?.status).toBe("ok");
		expect(seen?.url).toBe("https://api.eu.factory.ai/api/billing/limits");
		expect(Object.fromEntries(seen?.headers ?? [])).toMatchObject({
			authorization: "Bearer workos-token",
			"x-factory-client": "cli",
			"x-factory-request-surface": "cli_tui",
			"x-factory-org-id": "canonical-org",
		});
	});

	it.each([401, 403])("surfaces revoked access (%i) so cached quota is purged", async status => {
		await expect(fetchUsage("workos-token", { fetch: async () => new Response("nope", { status }) })).rejects.toThrow(
			`Factory Droid usage endpoint returned ${status}`,
		);
	});

	it("treats transient failures and missing tokens as unknown quota", async () => {
		expect(await fetchUsage("workos-token", { fetch: async () => new Response("busy", { status: 503 }) })).toBeNull();
		expect(await fetchUsage("", { fetch: async () => Response.json(LIVE_PAYLOAD) })).toBeNull();
	});
});

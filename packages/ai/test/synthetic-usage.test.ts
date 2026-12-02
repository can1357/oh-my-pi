import { describe, expect, it } from "bun:test";

import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { syntheticUsageProvider } from "@oh-my-pi/pi-ai/usage/synthetic";

const PLAN_FIXTURE = {
	planWeeklyLimit: {
		nextRegenAt: "2026-07-10T08:17:04.000Z",
		percentRemaining: 7.615,
		nextRegenPercent: 2,
	},
};

const auth: UsageFetchParams = {
	provider: "synthetic",
	credential: { type: "api_key", apiKey: "key" },
	signal: undefined,
};
const usage = (fetch: FetchImpl, params = auth) => syntheticUsageProvider.fetchUsage!(params, { fetch });
const fetchUsage = (payload: unknown) => usage(async () => Response.json(payload));

describe("synthetic usage provider", () => {
	it("planWeeklyLimit is the whole quota surface", async () => {
		const report = await fetchUsage(PLAN_FIXTURE);

		expect(report).not.toBeNull();
		expect(report!.limits).toHaveLength(1);
		const weekly = report!.limits[0];
		expect(weekly.id).toBe("synthetic:usd:7d");
		expect(weekly.label).toBe("Synthetic Credits");
		expect(weekly.scope.windowId).toBe("7d");
		expect(weekly.window?.durationMs).toBe(7 * 24 * 60 * 60 * 1000);
		// usedFraction = 1 - 7.615/100 ≈ 0.92385
		expect(weekly.amount.usedFraction).toBeCloseTo(1 - 7.615 / 100, 6);
		expect(weekly.amount.unit).toBe("percent");
		expect(weekly.status).toBe("warning");
		expect(weekly.window?.label).toBe("7d · regen 2%/tick");
		expect(weekly.window?.resetsAt).toBe(Date.parse("2026-07-10T08:17:04.000Z"));
		expect(weekly.window?.resetLabel).toBe("regen");
	});

	it("omits regen metadata when the plan does not report it", async () => {
		const report = await fetchUsage({ planWeeklyLimit: { percentRemaining: 50 } });

		const weekly = report!.limits[0];
		expect(weekly.id).toBe("synthetic:usd:7d");
		expect(weekly.window?.label).toBe("7d");
		expect(weekly.window?.resetsAt).toBeUndefined();
		expect(weekly.window?.resetLabel).toBeUndefined();
	});

	it("fully drained weekly credits (percentRemaining 0) → exhausted", async () => {
		const payload = { planWeeklyLimit: { ...PLAN_FIXTURE.planWeeklyLimit, percentRemaining: 0 } };
		const report = await fetchUsage(payload);

		const weekly = report!.limits[0];
		expect(weekly.amount.usedFraction).toBe(1);
		expect(weekly.status).toBe("exhausted");
	});

	it.each([
		{},
		{ subscription: { limit: 500 } },
		{ planWeeklyLimit: { nextRegenAt: "2026-07-10T08:17:04.000Z" } },
		{ planWeeklyLimit: "nope" },
	])("rejects payload without a usable weekly limit: %j", async payload => {
		expect(await fetchUsage(payload)).toBeNull();
	});

	it("rejects unrelated providers or credentials before probing", async () => {
		const fetch: FetchImpl = async () => Response.json(PLAN_FIXTURE);
		expect(await usage(fetch, { ...auth, provider: "openai" })).toBeNull();
		expect(
			await usage(fetch, { ...auth, credential: { type: "oauth" } as UsageFetchParams["credential"] }),
		).toBeNull();
	});

	it.each([
		["HTTP failure", async () => Response.json(PLAN_FIXTURE, { status: 401 })],
		[
			"network failure",
			async () => {
				throw new Error("offline");
			},
		],
		["malformed JSON", async () => new Response("not-json{{{{")],
	] as const)("returns no quota data for %s", async (_case, fetch) => {
		expect(await usage(fetch)).toBeNull();
	});
});

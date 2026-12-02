import { describe, expect, it } from "bun:test";

import { type } from "@oh-my-pi/omptype";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { type UsageFetchParams, usageReportSchema } from "@oh-my-pi/pi-ai/usage";
import { veniceUsageProvider } from "@oh-my-pi/pi-ai/usage/venice";
import { captureFetch, expectBearerProbe } from "./helpers/uai9";

const RATE_LIMITS_FIXTURE = {
	data: {
		accessPermitted: true,
		apiTier: { id: "ultra", isCharged: true },
		balances: { USD: 0, DIEM: 0.03181079, BUNDLED_CREDITS: 12.5 },
		keyExpiration: null,
		nextEpochBegins: "2026-11-24T00:00:00.000Z",
		rateLimits: [{ apiModelId: "qwen3-4b", rateLimits: [{ amount: 100, type: "RPM" }] }],
	},
};

function makeParams(provider: "venice" | "openai" = "venice", type: "api_key" | "oauth" = "api_key"): UsageFetchParams {
	return { provider, credential: { type, apiKey: type === "api_key" ? "vapi_test" : undefined } };
}

describe("venice usage provider", () => {
	it("reads balances from the regular key endpoint without requesting billing data", async () => {
		const { fetch, requests } = captureFetch(() => Response.json(RATE_LIMITS_FIXTURE));
		const report = await veniceUsageProvider.fetchUsage(makeParams(), { fetch });
		expectBearerProbe(requests, "https://api.venice.ai/api/v1/api_keys/rate_limits", "vapi_test");
		expect(report?.limits).toMatchObject([
			{ id: "venice:usd", label: "USD balance", amount: { remaining: 0, unit: "usd" }, status: "ok" },
			{
				label: "DIEM balance",
				amount: { remaining: 0.03181079, unit: "credits" },
				status: "ok",
				window: { resetsAt: Date.parse("2026-11-24T00:00:00.000Z") },
			},
			{ label: "Bundled credits", amount: { remaining: 12.5, unit: "usd" }, status: "ok" },
		]);
		expect(report?.limits[1].amount.usedFraction).toBeUndefined();
	});

	it("keeps reported balances visible when Venice denies inference, without adding a zero bundled balance", async () => {
		const fetch: FetchImpl = async () =>
			Response.json({
				data: {
					...RATE_LIMITS_FIXTURE.data,
					accessPermitted: false,
					balances: { USD: 10, DIEM: 1, BUNDLED_CREDITS: 0 },
					nextEpochBegins: "unknown",
				},
			});
		const report = await veniceUsageProvider.fetchUsage(makeParams(), { fetch });
		const validated = usageReportSchema(report);
		expect(validated instanceof type.errors ? validated.summary : "valid").toBe("valid");
		expect(report?.limits).toMatchObject([
			{ label: "USD balance", amount: { remaining: 10 }, status: "exhausted" },
			{ label: "DIEM balance", amount: { remaining: 1 }, status: "exhausted" },
		]);
	});

	it.each([401, 403])(
		"throws a typed auth error for HTTP %i so the usage cache can discard stale balances",
		async status => {
			const fetch: FetchImpl = async () => new Response(null, { status });
			expect(await veniceUsageProvider.fetchUsage(makeParams(), { fetch }).catch(error => error)).toMatchObject({
				name: "ProviderHttpError",
				status,
			});
		},
	);

	it.each([
		["other provider", makeParams("openai")],
		["OAuth credential", makeParams("venice", "oauth")],
		["HTTP 500", makeParams()],
		["network error", makeParams()],
	] as const)("does not publish a fresh Venice report for %s", async (scenario, params) => {
		const { fetch, requests } = captureFetch(() => {
			if (scenario === "network error") throw new Error("Network error");
			return new Response("boom", { status: 500 });
		});
		expect(await veniceUsageProvider.fetchUsage(params, { fetch })).toBeNull();
		expect(requests).toHaveLength(scenario === "network error" || scenario === "HTTP 500" ? 1 : 0);
	});
});

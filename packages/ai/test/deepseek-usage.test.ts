import { describe, expect, it } from "bun:test";

import { type } from "@oh-my-pi/omptype";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { type UsageFetchParams, usageReportSchema } from "@oh-my-pi/pi-ai/usage";
import { deepseekUsageProvider } from "@oh-my-pi/pi-ai/usage/deepseek";
import { defaultUsageProvider } from "@oh-my-pi/pi-ai/usage/registry";
import { seededAuthStore } from "./helpers/uai1";
import { captureFetch, expectBearerProbe } from "./helpers/uai9";

const BALANCE_FIXTURE = {
	is_available: true,
	balance_infos: [
		{
			currency: "CNY",
			total_balance: "110.00",
			granted_balance: "10.00",
			topped_up_balance: "100.00",
		},
	],
};

function makeParams(
	provider = "deepseek",
	credentialType: "api_key" | "oauth" = "api_key",
	baseUrl?: string,
): UsageFetchParams {
	return {
		provider,
		credential: { type: credentialType, apiKey: credentialType === "api_key" ? "sk_test" : undefined },
		...(baseUrl ? { baseUrl } : {}),
	};
}

describe("deepseek usage provider", () => {
	it("reads the account balance from /user/balance and labels CNY via the optional currency field", async () => {
		const { fetch, requests } = captureFetch(() => Response.json(BALANCE_FIXTURE));
		const report = await deepseekUsageProvider.fetchUsage(makeParams(), { fetch });
		expectBearerProbe(requests, "https://api.deepseek.com/user/balance", "sk_test");
		expect(report?.limits).toMatchObject([
			{
				id: "deepseek:cny",
				label: "CNY balance",
				scope: { provider: "deepseek", windowId: "balance", shared: true },
				amount: { remaining: 110, unit: "unknown", currency: "CNY" },
				status: "ok",
				notes: ["Granted 10.00 CNY · topped up 100.00 CNY"],
			},
		]);
		expect(report?.limits[0].amount.usedFraction).toBeUndefined();
		expect(report?.metadata).toEqual({ endpoint: "https://api.deepseek.com/user/balance" });
		const validated = usageReportSchema(report);
		expect(validated instanceof type.errors ? validated.summary : "valid").toBe("valid");
	});

	it("derives one account-wide status from is_available rather than per-currency totals", async () => {
		const available: FetchImpl = async () =>
			Response.json({
				is_available: true,
				balance_infos: [
					{ currency: "CNY", total_balance: "0.00", granted_balance: "0.00", topped_up_balance: "0.00" },
					{ currency: "USD", total_balance: "5.00", granted_balance: "0.00", topped_up_balance: "5.00" },
				],
			});
		const report = await deepseekUsageProvider.fetchUsage(makeParams(), { fetch: available });
		expect(report?.limits).toMatchObject([
			{
				id: "deepseek:cny",
				label: "CNY balance",
				amount: { remaining: 0, unit: "unknown", currency: "CNY" },
				status: "ok",
			},
			{
				id: "deepseek:usd",
				label: "USD balance",
				amount: { remaining: 5, unit: "usd" },
				status: "ok",
			},
		]);
		expect(report?.limits[0].notes).toBeUndefined();
		expect(report?.limits[1].notes).toBeUndefined();

		const unavailable: FetchImpl = async () =>
			Response.json({
				is_available: false,
				balance_infos: [
					{ currency: "CNY", total_balance: "0.00" },
					{ currency: "USD", total_balance: "5.00" },
				],
			});
		const exhausted = await deepseekUsageProvider.fetchUsage(makeParams(), { fetch: unavailable });
		expect(exhausted?.limits).toMatchObject([{ status: "exhausted" }, { status: "exhausted" }]);
	});

	it("reports each valid ISO 4217 currency once and skips malformed codes", async () => {
		const { fetch, requests } = captureFetch(() =>
			Response.json({
				is_available: true,
				balance_infos: [
					{ currency: "EUR", total_balance: "7.00" },
					{ currency: "CNY", total_balance: "12.50" },
					{ currency: "cny", total_balance: "1.00" },
					{ currency: "EURO", total_balance: "3.00" },
				],
			}),
		);
		const report = await deepseekUsageProvider.fetchUsage(makeParams(), { fetch });
		expect(requests).toHaveLength(1);
		expect(report?.limits.map(limit => [limit.id, limit.amount])).toEqual([
			["deepseek:eur", { remaining: 7, unit: "unknown", currency: "EUR" }],
			["deepseek:cny", { remaining: 12.5, unit: "unknown", currency: "CNY" }],
		]);

		const malformedOnly = captureFetch(() =>
			Response.json({
				is_available: true,
				balance_infos: [{ currency: "EURO", total_balance: "7.00" }],
			}),
		);
		expect(await deepseekUsageProvider.fetchUsage(makeParams(), { fetch: malformedOnly.fetch })).toBeNull();
	});

	it.each([
		["non-object payload", null],
		["missing is_available", { balance_infos: [{ currency: "CNY", total_balance: "1.00" }] }],
		[
			"non-boolean is_available",
			{ is_available: "true", balance_infos: [{ currency: "CNY", total_balance: "1.00" }] },
		],
		["missing balance_infos", { is_available: true }],
		["non-array balance_infos", { is_available: true, balance_infos: { CNY: "1.00" } }],
		["empty balance_infos", { is_available: true, balance_infos: [] }],
		["unparseable total_balance", { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "n/a" }] }],
		["missing currency", { is_available: true, balance_infos: [{ total_balance: "1.00" }] }],
	])("does not publish a report for %s", async (_scenario, payload) => {
		const { fetch } = captureFetch(() => Response.json(payload));
		expect(await deepseekUsageProvider.fetchUsage(makeParams(), { fetch })).toBeNull();
	});

	it.each([401, 403])(
		"throws a typed auth error for HTTP %i so the usage cache can discard stale balances",
		async status => {
			const fetch: FetchImpl = async () => new Response(null, { status });
			expect(await deepseekUsageProvider.fetchUsage(makeParams(), { fetch }).catch(error => error)).toMatchObject({
				name: "ProviderHttpError",
				status,
			});
		},
	);

	it("reports endpoint-wide 429s and keeps transient failures from publishing a report", async () => {
		const retryAfter: Array<string | null> = [];
		const rateLimited: FetchImpl = async () => new Response(null, { status: 429, headers: { "retry-after": "30" } });
		expect(
			await deepseekUsageProvider.fetchUsage(makeParams(), {
				fetch: rateLimited,
				onRateLimit: value => retryAfter.push(value),
			}),
		).toBeNull();
		expect(retryAfter).toEqual(["30"]);

		const failed: FetchImpl = async () => new Response("boom", { status: 500 });
		expect(await deepseekUsageProvider.fetchUsage(makeParams(), { fetch: failed })).toBeNull();

		const offline: FetchImpl = async () => {
			throw new Error("Network error");
		};
		expect(await deepseekUsageProvider.fetchUsage(makeParams(), { fetch: offline })).toBeNull();
	});

	it.each([
		["other provider", makeParams("openai")],
		["OAuth credential", makeParams("deepseek", "oauth")],
	] as const)("does not probe upstream for %s", async (_scenario, params) => {
		const { fetch, requests } = captureFetch(() => Response.json(BALANCE_FIXTURE));
		expect(await deepseekUsageProvider.fetchUsage(params, { fetch })).toBeNull();
		expect(requests).toHaveLength(0);
	});

	it.each([
		"https://api.deepseek.com/v1/",
		"https://api.deepseek.com/beta",
		"https://api.deepseek.com/anthropic",
		"https://api.deepseek.com/anthropic/v1/",
	])("normalizes inference base URL %s to the balance API root", async baseUrl => {
		const { fetch, requests } = captureFetch(() => Response.json(BALANCE_FIXTURE));
		await deepseekUsageProvider.fetchUsage(makeParams("deepseek", "api_key", baseUrl), { fetch });
		expectBearerProbe(requests, "https://api.deepseek.com/user/balance", "sk_test");
	});

	it("honors custom gateway base URLs", async () => {
		const gateway = captureFetch(() => Response.json(BALANCE_FIXTURE));
		await deepseekUsageProvider.fetchUsage(
			makeParams("deepseek", "api_key", "https://gateway.example.test/deepseek"),
			{
				fetch: gateway.fetch,
			},
		);
		expectBearerProbe(gateway.requests, "https://gateway.example.test/deepseek/user/balance", "sk_test");
	});

	it("registers DeepSeek as a default API-key usage provider", () => {
		expect(defaultUsageProvider("deepseek")).toBe(deepseekUsageProvider);
		expect(defaultUsageProvider("no-such-provider")).toBeUndefined();
		expect(deepseekUsageProvider.supports?.(makeParams())).toBe(true);
		expect(deepseekUsageProvider.supports?.(makeParams("deepseek", "oauth"))).toBe(false);
		expect(deepseekUsageProvider.validatesCredentials).toBe(true);
	});

	it("reports the saved key's balance through AuthStorage usage reports", async () => {
		const { fetch: usageFetch, requests } = captureFetch(() => Response.json(BALANCE_FIXTURE));
		const store = seededAuthStore([
			{ id: 1, provider: "deepseek", credential: { type: "api_key", key: "sk_test" }, disabledCause: null },
		]);
		const auth = new AuthStorage(store, { usageFetch: usageFetch as unknown as typeof globalThis.fetch });
		try {
			await auth.credentials.reload();
			const reports = await auth.usage.reports({ provider: "deepseek" });
			expectBearerProbe(requests, "https://api.deepseek.com/user/balance", "sk_test");
			expect(reports?.map(report => report.limits[0]?.id)).toEqual(["deepseek:cny"]);
			expect(reports?.[0].limits[0]).toMatchObject({
				amount: { remaining: 110, unit: "unknown", currency: "CNY" },
				status: "ok",
			});
		} finally {
			auth.close();
		}
	});
});

import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { openRouterUsageProvider } from "@oh-my-pi/pi-ai/usage/openrouter";
import { seededAuthStore } from "./helpers/uai1";
import { captureFetch, expectBearerProbe } from "./helpers/uai9";

const provider = "openrouter";
const params: UsageFetchParams = { provider, credential: { type: "api_key", apiKey: "sk-test" } };
const response = (quota: unknown) =>
	Response.json({ data: { free_model_daily_requests: quota, usage_daily: 5, limit: 20 } });

describe("OpenRouter free requests", () => {
	afterEach(() => setSystemTime());

	it("shares the daily cap across free variants, not paid models, until midnight UTC", async () => {
		const midnight = Date.parse("2026-12-19T00:00:00Z");
		setSystemTime(midnight - 60_000);
		let quota = { used: 1004, limit: 1000 };
		const { fetch: probe, requests } = captureFetch(({ url }) =>
			url.endsWith("/credits") ? Response.json({ data: { total_credits: 12, total_usage: 9 } }) : response(quota),
		);
		const credential = { type: "api_key", key: "sk-test", source: "login" } as const;
		const store = seededAuthStore([{ id: 1, provider, credential, disabledCause: null }]);
		const auth = new AuthStorage(store, { usageFetch: probe as typeof fetch });
		const health = (modelId?: string) => auth.health.model(provider, { modelId, reserveFraction: 0.1 });
		try {
			await auth.credentials.reload();
			const reports = await auth.usage.reports({ provider });
			expectBearerProbe(requests.slice(0, 1), "https://openrouter.ai/api/v1/key", "sk-test");
			expectBearerProbe(requests.slice(1, 2), "https://openrouter.ai/api/v1/credits", "sk-test");
			expect(reports?.[0].metadata).toMatchObject({ balanceUsd: 3, credentialId: 1 });
			expect(reports?.[0].limits[0]).toMatchObject({
				amount: { used: 1004, limit: 1000, remaining: 0, usedFraction: 1, unit: "requests" },
				window: { resetsAt: midnight },
			});
			expect((await health("vendor/model:free")).state).toBe("depleted");
			await auth.limits.markReached(provider, undefined, { credentialId: 1, modelId: "vendor/model:free" });
			expect((await health("openrouter/free")).state).toBe("depleted");
			expect((await health("vendor/model")).state).toBe("unknown");
			expect((await health("vendor/model:freestyle")).state).toBe("unknown");
			expect((await health()).state).toBe("unknown");

			setSystemTime(midnight + 600_000);
			quota = { used: 0, limit: 1000 };
			await auth.usage.reports({ provider });
			expect((await health("openrouter/free")).state).toBe("healthy");
		} finally {
			auth.close();
		}
	});

	it("derives usage from the daily counter, never from credit spend or malformed counts", async () => {
		const read = (quota: unknown) => {
			const { fetch, requests } = captureFetch(({ url }) =>
				url.endsWith("/credits") ? Response.json({ data: { total_credits: 4, total_usage: 4 } }) : response(quota),
			);
			return { report: openRouterUsageProvider.fetchUsage(params, { fetch }), requests };
		};
		const valid = read({ limit: 50, remaining: 42 });
		expect((await valid.report)?.limits[0].amount).toMatchObject({
			used: 8,
			usedFraction: 0.16,
		});
		expect(valid.requests).toHaveLength(2);
		for (const quota of [
			undefined,
			{ limit: 50 },
			{ limit: 0, used: 1 },
			{ limit: 50, used: 1.5 },
			{ limit: 50, used: 8, remaining: 0 },
		]) {
			const invalid = read(quota);
			expect(await invalid.report).toBeNull();
			expect(invalid.requests).toHaveLength(1);
		}
	});

	it("reports zero or negative account balance without changing the free quota", async () => {
		for (const [total_credits, total_usage, balanceUsd] of [
			[4, 4, 0],
			[4, 7, -3],
		]) {
			const { fetch, requests } = captureFetch(({ url }) =>
				url.endsWith("/credits")
					? Response.json({ data: { total_credits, total_usage } })
					: response({ used: 8, limit: 50 }),
			);
			const report = await openRouterUsageProvider.fetchUsage(params, { fetch });
			expect(report?.metadata).toEqual({ balanceUsd });
			expect(report?.limits[0].amount).toMatchObject({ used: 8, limit: 50, remaining: 42 });
			expect(requests).toHaveLength(2);
		}
	});

	it("keeps the free quota when account credits are unavailable or malformed", async () => {
		for (const credits of [
			() => new Response(null, { status: 403 }),
			() => new Response("{", { headers: { "content-type": "application/json" } }),
			() => Response.json({ data: { total_credits: "5", total_usage: 1 } }),
			() => new Response('{"data":{"total_credits":5,"total_usage":1e309}}'),
			() => Response.json({ data: { total_credits: 1e308, total_usage: -1e308 } }),
			(): Response => {
				throw new Error("credits unavailable");
			},
		]) {
			const { fetch, requests } = captureFetch(({ url }) =>
				url.endsWith("/credits") ? credits() : response({ used: 8, limit: 50 }),
			);
			const report = await openRouterUsageProvider.fetchUsage(params, { fetch });
			expect(report?.metadata).toBeUndefined();
			expect(report?.limits[0].amount).toMatchObject({ used: 8, limit: 50, remaining: 42 });
			expect(requests).toHaveLength(2);
		}
	});

	it("bounds the optional credits request and honors parent cancellation", async () => {
		const parent = new AbortController();
		const cancelled = new Error("parent cancelled");
		const { fetch, requests } = captureFetch(({ url, signal }) => {
			if (!url.endsWith("/credits")) return response({ used: 0, limit: 50 });
			expect(signal).toBeInstanceOf(AbortSignal);
			expect(signal).not.toBe(parent.signal);
			parent.abort(cancelled);
			throw cancelled;
		});
		await expect(openRouterUsageProvider.fetchUsage({ ...params, signal: parent.signal }, { fetch })).rejects.toBe(
			cancelled,
		);
		expect(requests).toHaveLength(2);
	});

	it("never probes custom gateways and distinguishes an invalid key from absent quota", async () => {
		const { fetch, requests } = captureFetch(() => new Response(null, { status: 401 }));
		await openRouterUsageProvider.fetchUsage({ ...params, baseUrl: "https://gateway.example/v1" }, { fetch });
		expect(requests).toHaveLength(0);
		await expect(openRouterUsageProvider.fetchUsage(params, { fetch })).rejects.toMatchObject({ status: 401 });
	});
});

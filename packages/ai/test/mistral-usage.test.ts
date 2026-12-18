import { describe, expect, it } from "bun:test";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { mistralUsageProvider } from "../src/usage/mistral";
import { recordingFetch } from "./helpers/tai12";

const params = { provider: "mistral", credential: { type: "api_key", apiKey: "test-key" } } as const;
const monthly = { initial_budget: 300, usage_percentage: 42.5, reset_at: "2027-01-01T00:00:00Z" };

function usage(body: unknown, status = 200, subscription: unknown = {}) {
	const ctx = recordingFetch(url => {
		if (!url.endsWith("/subscription")) return Response.json(body, { status });
		if (subscription instanceof Error) throw subscription;
		return Response.json(subscription);
	});
	return mistralUsageProvider.fetchUsage(params, ctx);
}

describe("Mistral billing usage", () => {
	it("shows Vibe Code month, week and five-hour limits before separate API credit", async () => {
		const report = await usage({
			vibe_budget: {
				...monthly,
				payg_enabled: true,
				windows: [
					{ name: "5h", amount: 10, usage_percentage: 0, resets_at: null },
					{ name: "week", amount: 70, usage_percentage: 93, resets_at: "2026-12-21T09:00:00Z" },
					{ name: "month", amount: 300, usage_percentage: 42.5, resets_at: monthly.reset_at },
				],
			},
			api_budget: { ...monthly, usage_percentage: 130 },
		});
		expect(report?.limits.map(limit => [limit.id, limit.amount.remaining, limit.status])).toEqual([
			["vibe-monthly", 57.5, "ok"],
			["vibe-7d", 7, "warning"],
			["vibe-5h", 100, "ok"],
			["api-monthly", 0, "exhausted"],
		]);
		expect(report?.limits.map(limit => limit.window?.resetsAt)).toEqual([
			Date.parse(monthly.reset_at),
			Date.parse("2026-12-21T09:00:00Z"),
			undefined,
			Date.parse(monthly.reset_at),
		]);
		expect(report?.limits[0]?.scope.windowId).not.toBe(report?.limits[3]?.scope.windowId);
		expect(report?.limits[0]?.notes).toContain("Vibe Code pay-as-you-go: enabled");
		expect(report?.limits[3]?.notes).toContain("API pay-as-you-go: unknown");
	});

	it("shows a monthly-only API budget without inventing a zero-allocation Vibe allowance", async () => {
		const report = await usage({ vibe_budget: { ...monthly, initial_budget: 0 }, api_budget: monthly });
		expect(report?.limits.map(limit => limit.label)).toEqual(["Included API usage"]);
	});

	it("reports the actual API spend and independent extra usage setting even with a full Vibe quota", async () => {
		const report = await usage(
			{
				vibe_budget: {
					...monthly,
					usage_percentage: 0,
					currency: "USD",
					windows: [{ name: "month", amount: 300, used: 0.01 }],
				},
				api_budget: {
					...monthly,
					initial_budget: 30,
					currency: "USD",
					usage_percentage: 100,
					windows: [{ name: "month", amount: 30, used: 30 }],
				},
			},
			200,
			{ payg_enabled: false, vibe_payg_enabled: true },
		);
		expect(report?.limits[0]).toMatchObject({
			status: "ok",
			amount: { unit: "usd", used: 0.01, limit: 300, remaining: 299.99 },
			notes: ["100% left", "Vibe Code pay-as-you-go: enabled"],
		});
		expect(report?.limits[1]).toMatchObject({
			status: "exhausted",
			amount: { unit: "usd", used: 30, limit: 30, remaining: 0 },
			notes: ["0% left", "API pay-as-you-go: off"],
		});
	});

	it("does not label non-dollar spend as USD or equate pay-as-you-go with available credit", async () => {
		const report = await usage(
			{
				api_budget: { ...monthly, currency: "EUR", windows: [{ name: "month", amount: 300, used: 127.51 }] },
			},
			200,
			{ payg_enabled: true },
		);
		expect(report?.limits[0]?.amount.unit).toBe("percent");
		expect(report?.limits[0]?.notes).toEqual(["57.5% left", "127.51 / 300.00 EUR", "API pay-as-you-go: enabled"]);
	});

	it("keeps the included allowance when subscription access fails", async () => {
		const report = await usage({ api_budget: monthly }, 200, new Error("offline"));
		expect(report?.limits[0]?.notes).toEqual(["57.5% left", "API pay-as-you-go: unknown"]);
	});

	it("keeps both budgets when the subscription lookup outlasts the usage deadline", async () => {
		const report = await mistralUsageProvider.fetchUsage(
			{ ...params, signal: AbortSignal.timeout(20) },
			{
				fetch: async (url, init) => {
					if (String(url).endsWith("/subscription")) {
						return untilAborted(init?.signal, Promise.withResolvers<Response>().promise);
					}
					return Response.json({ vibe_budget: { ...monthly, payg_enabled: false }, api_budget: monthly });
				},
			},
		);
		expect(report?.limits.map(limit => limit.notes)).toEqual([
			["57.5% left", "Vibe Code pay-as-you-go: off"],
			["57.5% left", "API pay-as-you-go: unknown"],
		]);
	});

	it("propagates explicit cancellation while waiting for the subscription", async () => {
		const controller = new AbortController();
		const result = mistralUsageProvider.fetchUsage(
			{ ...params, signal: controller.signal },
			{
				fetch: async (url, init) => {
					if (String(url).endsWith("/subscription")) {
						controller.abort(new Error("cancelled usage"));
						init?.signal?.throwIfAborted();
					}
					return Response.json({ api_budget: monthly });
				},
			},
		);
		await expect(result).rejects.toThrow("cancelled usage");
	});

	it("does not treat missing or malformed data as available quota", async () => {
		expect(await usage({ vibe_budget: { ...monthly, usage_percentage: null }, api_budget: null })).toBeNull();
	});

	it("does not reject an inference key for missing billing permission", async () => {
		expect(await usage({}, 403)).toBeNull();
		await expect(usage({}, 401)).rejects.toThrow(/401/);
	});

	it("honors the billing endpoint's retry delay", async () => {
		let retryAfter: string | null | undefined;
		const report = await mistralUsageProvider.fetchUsage(params, {
			fetch: async () => new Response(null, { status: 429, headers: { "Retry-After": "60" } }),
			onRateLimit: value => {
				retryAfter = value;
			},
		});
		expect(report).toBeNull();
		expect(retryAfter).toBe("60");
	});

	it("only uses the first-party key for Mistral billing", async () => {
		const ctx = recordingFetch(() => Response.json({ vibe_budget: monthly }));
		await mistralUsageProvider.fetchUsage({ ...params, baseUrl: "https://gateway.example/v1" }, ctx);
		await mistralUsageProvider.fetchUsage({ ...params, baseUrl: "https://api.mistral.ai/v1" }, ctx);
		expect(ctx.urls).toEqual([
			"https://api.mistral.ai/v1/billing/budget",
			"https://api.mistral.ai/v1/billing/subscription",
		]);
		expect(new Headers(ctx.inits[0]?.headers).get("authorization")).toBe("Bearer test-key");
	});
});

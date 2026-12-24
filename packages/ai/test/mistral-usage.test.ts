import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import type { UsageFetchContext, UsageReport } from "../src/usage";
import { mistralUsageProvider } from "../src/usage/mistral";

// Live `/v1/billing/*` answer shape for a Mistral Education (EDU) plan key.
const EDU_BUDGET = {
	vibe_budget: {
		usage_percentage: 6.0,
		initial_budget: 150.0,
		currency: "USD",
		reset_at: "2026-12-01T00:00:00Z",
		payg_enabled: false,
	},
	api_budget: {
		usage_percentage: 0.0,
		initial_budget: 15.0,
		currency: "USD",
		reset_at: "2026-12-01T00:00:00Z",
		payg_enabled: false,
	},
};
const EDU_SUBSCRIPTION = { plan_name: "EDU", payg_enabled: false, vibe_payg_enabled: false, enterprise: false };

type Route = { status: number; body: unknown };
type Seen = { url: string; authorization: string | null };

function makeCtx(
	routes: { budget: Route; subscription?: Route; whoami?: Route },
	seen: Seen[] = [],
): UsageFetchContext {
	const fetch: FetchImpl = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		seen.push({ url, authorization: new Headers(init?.headers).get("authorization") });
		const route = url.endsWith("/billing/budget")
			? routes.budget
			: url.endsWith("/billing/subscription")
				? (routes.subscription ?? { status: 404, body: {} })
				: (routes.whoami ?? { status: 404, body: {} });
		return new Response(JSON.stringify(route.body), { status: route.status });
	};
	return { fetch };
}

function fetchUsage(ctx: UsageFetchContext, baseUrl?: string): Promise<unknown> {
	return mistralUsageProvider.fetchUsage(
		{ provider: "mistral", credential: { type: "api_key", apiKey: "mistral-key" }, baseUrl },
		ctx,
	);
}

describe("mistral usage provider", () => {
	it("reports USD budgets with amounts, the plan title, and a workspace identity", async () => {
		const seen: Seen[] = [];
		const report = (await fetchUsage(
			makeCtx(
				{
					budget: { status: 200, body: EDU_BUDGET },
					subscription: { status: 200, body: EDU_SUBSCRIPTION },
					whoami: { status: 200, body: { plan_type: "CHAT", customer_id: "cust_123" } },
				},
				seen,
			),
			"https://api.mistral.ai/v1/",
		)) as { metadata: Record<string, unknown>; limits: Array<{ amount: Record<string, unknown> }> };

		expect(seen.map(request => request.url).sort()).toEqual([
			"https://api.mistral.ai/v1/billing/budget",
			"https://api.mistral.ai/v1/billing/subscription",
			"https://console.mistral.ai/api/vibe/whoami",
		]);
		expect(seen.every(request => request.authorization === "Bearer mistral-key")).toBe(true);
		expect(report.metadata.subscriptionPlan).toBe("Student");
		expect(report.metadata.accountId).toBe("cust_123");
		expect(report.limits.map(limit => limit.amount.unit)).toEqual(["usd", "usd"]);
	});

	it("stops at an exhausted allowance only without pay-as-you-go", async () => {
		const overBudget = {
			vibe_budget: { usage_percentage: 105, initial_budget: 150, currency: "USD", reset_at: "2026-12-01T00:00:00Z" },
			api_budget: { usage_percentage: 0, initial_budget: 0, currency: "USD", reset_at: "2026-12-01T00:00:00Z" },
		};
		const capped = (await fetchUsage(
			makeCtx({ budget: { status: 200, body: overBudget }, subscription: { status: 200, body: EDU_SUBSCRIPTION } }),
		)) as { limits: Array<{ id: string; status: string; amount: Record<string, unknown>; notes?: string[] }> };
		// The bucket omits payg_enabled, so the subscription's vibe_payg_enabled decides.
		const billed = (await fetchUsage(
			makeCtx({
				budget: { status: 200, body: overBudget },
				subscription: { status: 200, body: { ...EDU_SUBSCRIPTION, vibe_payg_enabled: true } },
			}),
		)) as { limits: Array<{ id: string; status: string; amount: Record<string, unknown>; notes?: string[] }> };

		// A zero API allowance is no budget at all, not an exhausted one.
		expect(capped.limits.map(limit => limit.id)).toEqual(["mistral:vibe-budget"]);
		expect(capped.limits[0]?.status).toBe("exhausted");
		// Overage is preserved in the amounts, not clamped to 100%.
		expect(capped.limits[0]?.amount).toMatchObject({ used: 157.5, limit: 150, remaining: 0, usedFraction: 1.05 });
		expect(billed.limits[0]?.status).toBe("warning");
		expect(billed.limits[0]?.amount).toMatchObject({ used: 157.5, limit: 150, usedFraction: 1.05 });
		expect(billed.limits[0]?.notes?.some(note => /pay[- ]as[- ]you[- ]go/i.test(note))).toBe(true);
	});

	it("uses absolute amounts only when that bucket explicitly reports USD", async () => {
		const mixed = {
			vibe_budget: { usage_percentage: 40, initial_budget: 300, currency: "EUR", reset_at: "2026-12-01T00:00:00Z" },
			api_budget: { usage_percentage: 10, initial_budget: 20, currency: "USD", reset_at: "2026-12-01T00:00:00Z" },
		};
		const report = (await fetchUsage(
			makeCtx({ budget: { status: 200, body: mixed }, subscription: { status: 200, body: EDU_SUBSCRIPTION } }),
		)) as { limits: Array<{ amount: Record<string, unknown>; notes?: string[] }> };

		const [vibe, api] = report.limits;
		expect(vibe?.amount).toMatchObject({ used: 40, limit: 100, usedFraction: 0.4, unit: "percent" });
		expect(vibe?.notes?.some(note => note.includes("300") && note.includes("EUR"))).toBe(true);
		expect(api?.amount).toMatchObject({ used: 2, limit: 20, usedFraction: 0.1, unit: "usd" });
		// A USD bucket carries no currency caveat.
		expect(api?.notes).toBeUndefined();
	});

	it("names an unknown currency and sanitizes the one the API returns", async () => {
		const hostile = {
			vibe_budget: {
				usage_percentage: 40,
				initial_budget: 300,
				currency: "EUR\nFAKE ACCOUNT",
				reset_at: "2026-12-01T00:00:00Z",
			},
			api_budget: { usage_percentage: 10, initial_budget: 20, reset_at: "2026-12-01T00:00:00Z" },
		};
		const report = (await fetchUsage(
			makeCtx({ budget: { status: 200, body: hostile }, subscription: { status: 200, body: EDU_SUBSCRIPTION } }),
		)) as { limits: Array<{ notes?: string[] }> };

		const mixedCurrencyNote = report.limits[0]?.notes?.[0] ?? "";
		expect(mixedCurrencyNote).toContain("300");
		expect(mixedCurrencyNote).toContain("EURFAKE ACCOUNT");
		expect(mixedCurrencyNote).not.toContain("\n");
		const unknownCurrencyNote = report.limits[1]?.notes?.[0] ?? "";
		expect(unknownCurrencyNote).toContain("20");
		expect(unknownCurrencyNote).toMatch(/unknown currency/i);
	});

	it("omits buckets without a readable percentage or a positive allowance", async () => {
		const broken = {
			vibe_budget: { usage_percentage: "not-a-number", initial_budget: 150, currency: "USD" },
			api_budget: { usage_percentage: 10, initial_budget: -5, currency: "USD" },
		};
		const report = await fetchUsage(
			makeCtx({ budget: { status: 200, body: broken }, subscription: { status: 200, body: EDU_SUBSCRIPTION } }),
		);
		expect(report).toBeNull();
	});

	it("keeps the budget when the auxiliary reads fail or reject", async () => {
		const report = (await fetchUsage(
			makeCtx({
				budget: { status: 200, body: EDU_BUDGET },
				subscription: { status: 401, body: { detail: "Invalid API Key" } },
				whoami: { status: 500, body: {} },
			}),
		)) as { metadata: Record<string, unknown>; limits: unknown[] };

		expect(report.limits).toHaveLength(2);
		expect(report.metadata.subscriptionPlan).toBeUndefined();
		expect(report.metadata.accountId).toBeUndefined();
	});

	it("never sends a proxy-scoped key to the console origin", async () => {
		const seen: Seen[] = [];
		const report = (await fetchUsage(
			makeCtx(
				{ budget: { status: 200, body: EDU_BUDGET }, subscription: { status: 200, body: EDU_SUBSCRIPTION } },
				seen,
			),
			"https://proxy.example.com/v1",
		)) as { metadata: Record<string, unknown>; limits: unknown[] };

		expect(seen.length).toBe(2);
		expect(seen.every(request => new URL(request.url).origin === "https://proxy.example.com")).toBe(true);
		expect(report.limits).toHaveLength(2);
		expect(report.metadata.accountId).toBeUndefined();
	});

	it("rejects a revoked key so the cached report is purged instead of re-served", async () => {
		await expect(
			fetchUsage(makeCtx({ budget: { status: 401, body: { detail: "Invalid API Key" } } })),
		).rejects.toMatchObject({ status: 401 });
	});

	it("shows no usage when the key may not read the organization's budget", async () => {
		expect(await fetchUsage(makeCtx({ budget: { status: 403, body: { detail: "Forbidden" } } }))).toBeNull();
		expect(await fetchUsage(makeCtx({ budget: { status: 404, body: { detail: "Not Found" } } }))).toBeNull();
	});

	it("keeps the last PAYG state when the subscription refresh fails", async () => {
		const overBudget = {
			vibe_budget: { usage_percentage: 105, initial_budget: 150, currency: "USD", reset_at: "2026-12-01T00:00:00Z" },
			api_budget: { usage_percentage: 0, initial_budget: 0, currency: "USD", reset_at: "2026-12-01T00:00:00Z" },
		};
		const previousReport: UsageReport = {
			provider: "mistral",
			fetchedAt: 0,
			limits: [],
			metadata: { vibePaygEnabled: true },
		};
		const freshCtx = makeCtx({
			budget: { status: 200, body: overBudget },
			subscription: { status: 500, body: {} },
		});
		const retried = (await fetchUsage({ ...freshCtx, previousReport })) as {
			limits: Array<{ status: string }>;
			metadata: Record<string, unknown>;
		};
		const fresh = (await fetchUsage(freshCtx)) as { limits: Array<{ status: string }> };

		// A failed subscription read cannot turn PAYG into a hard cap.
		expect(retried.limits[0]?.status).toBe("warning");
		expect(retried.metadata.vibePaygEnabled).toBe(true);
		// Without a remembered flag the overage state is unknown, not exhausted.
		expect(fresh.limits[0]?.status).toBe("unknown");
	});

	it("keeps the workspace identity when the official whoami probe fails", async () => {
		const previousReport: UsageReport = {
			provider: "mistral",
			fetchedAt: 0,
			limits: [],
			metadata: { accountId: "cust_123" },
		};
		const failingCtx = {
			...makeCtx({
				budget: { status: 200, body: EDU_BUDGET },
				subscription: { status: 200, body: EDU_SUBSCRIPTION },
				whoami: { status: 500, body: {} },
			}),
			previousReport,
		};
		const official = (await fetchUsage(failingCtx, "https://api.mistral.ai/v1")) as {
			metadata: Record<string, unknown>;
		};
		const proxied = (await fetchUsage(failingCtx, "https://proxy.example.com/v1")) as {
			metadata: Record<string, unknown>;
		};

		expect(official.metadata.accountId).toBe("cust_123");
		// A proxy report must not claim the identity learned on the official host.
		expect(proxied.metadata.accountId).toBeUndefined();
	});
});

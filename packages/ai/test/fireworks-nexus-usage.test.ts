import { describe, expect, it } from "bun:test";
import { ProviderHttpError } from "../src/error/classes";
import { type UsageFetchContext, type UsageFetchParams, usageSubscriptionPlan } from "../src/usage";
import { fireworksNexusRankingStrategy, fireworksNexusUsageProvider } from "../src/usage/fireworks-nexus";
import { defaultRankingStrategy, defaultUsageProvider } from "../src/usage/registry";

function makeContext(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): {
	ctx: UsageFetchContext;
	urls: string[];
} {
	const urls: string[] = [];
	const ctx: UsageFetchContext = {
		fetch: async (input, init) => {
			const url = String(input);
			urls.push(url);
			return handler(url, init);
		},
	};
	return { ctx, urls };
}

describe("Fireworks Nexus usage provider", () => {
	it("is registered in the default usage and ranking registries", () => {
		expect(defaultUsageProvider("fireworks-nexus")).toBe(fireworksNexusUsageProvider);
		expect(defaultRankingStrategy("fireworks-nexus")).toBe(fireworksNexusRankingStrategy);
	});

	it("reads monthly and rolling windows directly when OAuth credential already holds accounts/{a}/users/{u}", async () => {
		const { ctx, urls } = makeContext(url => {
			if (url.endsWith("/v1/accounts/acct-1/users/user-1/nexusPlanUsage")) {
				return Response.json({
					name: "accounts/acct-1/users/user-1/nexusPlanUsage",
					monthly: {
						startTime: "2026-12-21T00:00:00Z",
						endTime: "2027-01-21T00:00:00Z",
						usedPercent: 12.5,
					},
					rollingWindow: {
						startTime: "2026-12-22T00:00:00Z",
						endTime: "2026-12-22T05:00:00Z",
						usedPercent: 40,
					},
					overageStatus: "OVERAGE_STATUS_ACTIVE",
				});
			}
			if (url.endsWith("/v1/accounts/acct-1/nexusPlans")) {
				return Response.json({
					nexusPlans: [{ state: "ACTIVE", tier: "PRO", level: "ULTRA" }],
				});
			}
			return new Response(null, { status: 404 });
		});

		const params: UsageFetchParams = {
			provider: "fireworks-nexus",
			credential: {
				type: "oauth",
				accessToken: "fw_oauth",
				accountId: "accounts/acct-1/users/user-1",
				email: "dev@example.com",
				expiresAt: Date.now() + 60_000,
			},
		};
		expect(fireworksNexusUsageProvider.supports?.(params)).toBe(true);
		const report = await fireworksNexusUsageProvider.fetchUsage(params, ctx);

		expect(urls).toEqual([
			"https://api.fireworks.ai/v1/accounts/acct-1/users/user-1/nexusPlanUsage",
			"https://api.fireworks.ai/v1/accounts/acct-1/nexusPlans",
		]);
		expect(report).not.toBeNull();
		expect(report?.limits.map(limit => [limit.id, limit.window?.id, limit.amount.used, limit.status])).toEqual([
			["fireworks-nexus:5h", "5h", 40, "ok"],
			["fireworks-nexus:monthly", "monthly", 12.5, "ok"],
		]);
		expect(report?.metadata).toMatchObject({
			accountId: "accounts/acct-1/users/user-1",
			email: "dev@example.com",
			subscriptionPlan: "Ultra",
			overageStatus: "OVERAGE_STATUS_ACTIVE",
		});
		expect(usageSubscriptionPlan(report)).toBe("Ultra");

		const ranked = fireworksNexusRankingStrategy.findWindowLimits(report!);
		expect(ranked.primary?.id).toBe("fireworks-nexus:5h");
		expect(ranked.secondary?.id).toBe("fireworks-nexus:monthly");
	});

	it("resolves user resource via /verifyApiKey and ListUsers for API-key credentials when rollingWindow is null", async () => {
		const { ctx, urls } = makeContext(url => {
			if (url.endsWith("/verifyApiKey")) {
				return new Response(null, {
					status: 200,
					headers: {
						"x-fireworks-account-id": "accounts/acct-2",
						"x-fireworks-developer-email": "user@example.com",
					},
				});
			}
			if (url.includes("/v1/accounts/acct-2/users?")) {
				return Response.json({
					users: [{ name: "accounts/acct-2/users/acct-2", email: "user@example.com" }],
				});
			}
			if (url.endsWith("/v1/accounts/acct-2/users/acct-2/nexusPlanUsage")) {
				return Response.json({
					monthly: {
						startTime: "2026-12-21T00:00:00Z",
						endTime: "2027-01-21T00:00:00Z",
						usedPercent: 95,
					},
					rollingWindow: null,
					overageStatus: "OVERAGE_STATUS_DISABLED",
				});
			}
			if (url.endsWith("/v1/accounts/acct-2/nexusPlans")) {
				return Response.json({ nexusPlans: [{ state: "ACTIVE", tier: "TEAM" }] });
			}
			return new Response(null, { status: 404 });
		});

		const report = await fireworksNexusUsageProvider.fetchUsage(
			{
				provider: "fireworks-nexus",
				baseUrl: "https://api.fireworks.ai/inference/v1",
				credential: { type: "api_key", apiKey: "fw_key" },
			},
			ctx,
		);

		expect(urls[0]).toBe("https://api.fireworks.ai/verifyApiKey");
		expect(urls[1]).toContain("/v1/accounts/acct-2/users?");
		expect(report?.limits).toHaveLength(1);
		expect(report?.limits[0]).toMatchObject({
			id: "fireworks-nexus:monthly",
			status: "warning",
			amount: { used: 95, limit: 100, remaining: 5, usedFraction: 0.95, unit: "percent" },
		});
		expect(report?.limits[0]?.amount.remainingFraction).toBeCloseTo(0.05, 10);
		expect(report?.metadata).toMatchObject({
			accountId: "accounts/acct-2/users/acct-2",
			email: "user@example.com",
			subscriptionPlan: "Team",
		});
		expect(usageSubscriptionPlan(report)).toBe("Team");
	});

	it("throws ProviderHttpError on 401/403 so bad credentials are invalidated", async () => {
		const { ctx } = makeContext(() => new Response("unauthorized", { status: 401, statusText: "Unauthorized" }));
		await expect(
			fireworksNexusUsageProvider.fetchUsage(
				{ provider: "fireworks-nexus", credential: { type: "api_key", apiKey: "fw_bad" } },
				ctx,
			),
		).rejects.toThrow(ProviderHttpError);
	});

	it("returns null on 404 from nexusPlanUsage when the account has no active Nexus plan", async () => {
		const { ctx } = makeContext(() => new Response("not found", { status: 404 }));
		const report = await fireworksNexusUsageProvider.fetchUsage(
			{
				provider: "fireworks-nexus",
				credential: {
					type: "oauth",
					accessToken: "fw_noplan",
					accountId: "accounts/acct-3/users/u-3",
					expiresAt: Date.now() + 60_000,
				},
			},
			ctx,
		);
		expect(report).toBeNull();
	});
});

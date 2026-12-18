import { describe, expect, it } from "bun:test";
import type { UsageFetchContext, UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { parseStencilRateLimitHeaders, stencilUsageProvider } from "@oh-my-pi/pi-ai/usage/stencil";

const BASE = "https://cloud.example.test";

const USAGE_BODY = {
	workspaceId: "wrk_test",
	plan: { status: "active", tier: "pro", name: "omp pass Pro", interval: "month", exempt: false },
	windows: {
		rolling5h: { usedFraction: 0.42, resetsAt: 1_900_000_000, state: "ok" },
		weekly7d: { usedFraction: 0.93, resetsAt: 1_900_500_000, state: "warning" },
	},
	generatedAt: 1_899_999_000_000,
	pollAfter: 15,
};

function params(): UsageFetchParams {
	// A row's `/v1` base URL resolves to the same origin.
	return { provider: "stencil", credential: { type: "oauth", accessToken: "omp-token" }, baseUrl: `${BASE}/v1` };
}

describe("Stencil Cloud usage", () => {
	it("reads both window gauges, then revalidates with If-None-Match and keeps the report on 304", async () => {
		const sent: { url: string; headers: Headers }[] = [];
		let status = 200;
		const ctx: UsageFetchContext = {
			fetch: async (input, init) => {
				sent.push({ url: String(input), headers: new Headers(init?.headers) });
				return status === 304
					? new Response(null, { status: 304, headers: { etag: '"v1"' } })
					: Response.json(USAGE_BODY, { headers: { etag: '"v1"' } });
			},
		};

		const first = await stencilUsageProvider.fetchUsage(params(), ctx);
		expect(sent[0].url).toBe(`${BASE}/v1/usage`);
		expect(sent[0].headers.get("authorization")).toBe("Bearer omp-token");
		expect(sent[0].headers.get("if-none-match")).toBeNull();
		expect(first?.limits.map(limit => [limit.window?.id, limit.amount.usedFraction, limit.status])).toEqual([
			["5h", 0.42, "ok"],
			["7d", 0.93, "warning"],
		]);
		expect(first?.limits[0].window?.resetsAt).toBe(1_900_000_000_000);
		expect(first?.metadata).toMatchObject({
			subscriptionPlan: "omp pass Pro",
			workspaceId: "wrk_test",
			pollAfterMs: 15_000,
		});

		status = 304;
		const second = await stencilUsageProvider.fetchUsage(params(), { ...ctx, previousReport: first ?? undefined });
		expect(sent[1].headers.get("if-none-match")).toBe('"v1"');
		expect(second?.limits).toEqual(first?.limits ?? []);
	});

	it("keeps the workspace account label for API keys but not unidentified OAuth members", async () => {
		const ctx = { fetch: async () => Response.json(USAGE_BODY) };
		const keyed = await stencilUsageProvider.fetchUsage(
			{ ...params(), credential: { type: "api_key", apiKey: "key" } },
			ctx,
		);
		expect(keyed?.metadata).toMatchObject({ accountId: "wrk_test", workspaceId: "wrk_test" });
		const anonymous = await stencilUsageProvider.fetchUsage(params(), ctx);
		expect(anonymous?.metadata?.accountId).toBeUndefined();
	});

	it("refreshes legacy workspace-attributed OAuth reports instead of revalidating them indefinitely", async () => {
		const member = { accountId: "sub", email: "member@example.com" };
		const report = await stencilUsageProvider.fetchUsage(
			{ ...params(), credential: { ...params().credential, ...member } },
			{
				previousReport: {
					provider: "stencil",
					fetchedAt: 1,
					limits: [],
					metadata: { accountId: "wrk_test", email: member.email, etag: '"v1"' },
				},
				fetch: async (_, init) =>
					new Headers(init?.headers).has("if-none-match")
						? new Response(null, { status: 304 })
						: Response.json(USAGE_BODY),
			},
		);
		expect(report?.metadata).toMatchObject({ ...member, workspaceId: "wrk_test" });
	});

	it("parses the passive Stencil-Limit headers of an inference response", () => {
		const report = parseStencilRateLimitHeaders({
			"stencil-limit-5h-used": "1",
			"stencil-limit-5h-reset": "1900000000",
			"stencil-limit-7d-used": "0.25",
		});
		expect(report?.limits.map(limit => [limit.window?.id, limit.status, limit.window?.resetsAt])).toEqual([
			["5h", "exhausted", 1_900_000_000_000],
			["7d", "ok", undefined],
		]);
		expect(parseStencilRateLimitHeaders({ "x-ratelimit-remaining": "3", "stencil-limit-7d-used": "" })).toBeNull();
	});
});

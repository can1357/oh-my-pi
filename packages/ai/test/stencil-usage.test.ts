import { describe, expect, it } from "bun:test";
import { matchesUsageAccount, reserveUsageLimits } from "@oh-my-pi/pi-ai/auth/usage-report";
import type { UsageFetchContext, UsageFetchParams, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { resolveSampledPace } from "@oh-my-pi/pi-ai/usage/pace";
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
			accountId: "wrk_test",
			pollAfterMs: 15_000,
		});

		status = 304;
		const second = await stencilUsageProvider.fetchUsage(params(), { ...ctx, previousReport: first ?? undefined });
		expect(sent[1].headers.get("if-none-match")).toBe('"v1"');
		expect(second?.limits).toEqual(first?.limits ?? []);
	});

	it("paces a row kept by a partial header merge from the 304 that confirms it", async () => {
		const DAY = 86_400_000;
		const now = Date.now();
		const body = {
			...USAGE_BODY,
			windows: { weekly7d: { usedFraction: 0.5, resetsAt: (now + 3 * DAY) / 1000, state: "ok" } },
		};
		const polled = await stencilUsageProvider.fetchUsage(params(), {
			fetch: async () => Response.json(body, { headers: { etag: '"v1"' } }),
		});
		if (!polled) throw new Error("expected a usage report");
		// A later response carried only the 5h gauge, so the weekly row kept its two-day-old sample time.
		const previousReport = {
			...polled,
			limits: polled.limits.map(limit => ({ ...limit, sampledAt: now - 2 * DAY })),
		};

		const revalidated = await stencilUsageProvider.fetchUsage(params(), {
			fetch: async () => new Response(null, { status: 304 }),
			previousReport,
		});
		if (!revalidated) throw new Error("expected the cached report on 304");
		const pace = resolveSampledPace(revalidated.limits[0]!, revalidated.fetchedAt, revalidated.fetchedAt);
		expect(pace?.expectedUsedPercent).toBeCloseTo((4 / 7) * 100, 1);
		expect(pace?.willLastToReset).toBe(true);
	});

	it("attributes the report to the OAuth login's sub and email, not the workspace", async () => {
		const credential = {
			type: "oauth" as const,
			accessToken: "omp-token",
			accountId: "a3fb62",
			email: "dev@example.com",
		};
		const login = { provider: "stencil", accountId: credential.accountId, email: credential.email };
		let status = 200;
		const ctx: UsageFetchContext = {
			fetch: async () =>
				status === 304
					? new Response(null, { status: 304 })
					: Response.json(USAGE_BODY, { headers: { etag: '"v1"' } }),
		};

		const report = await stencilUsageProvider.fetchUsage({ ...params(), credential }, ctx);
		if (!report) throw new Error("expected a usage report");
		expect(report.metadata).toMatchObject({ accountId: "a3fb62", email: "dev@example.com", workspaceId: "wrk_test" });
		expect(matchesUsageAccount(report, login)).toBe(true);

		// Reports cached before the fix keyed the workspace as the account; revalidation re-attributes them.
		status = 304;
		const legacy: UsageReport = {
			...report,
			metadata: { ...report.metadata, accountId: "wrk_test", email: undefined },
		};
		const revalidated = await stencilUsageProvider.fetchUsage(
			{ ...params(), credential },
			{ ...ctx, previousReport: legacy },
		);
		if (!revalidated) throw new Error("expected the cached report on 304");
		expect(matchesUsageAccount(revalidated, login)).toBe(true);
	});

	it("reports a separate media budget as its own 30-day limit that leaves chat healthy", async () => {
		const shared = {
			rolling5h: { usedFraction: 0.1, state: "ok" },
			weekly7d: { usedFraction: 0.2, state: "ok" },
		};
		const media30d = { usedFraction: 1, resetsAt: 1_902_000_000, state: "exhausted" };
		let windows: object = shared;
		await using server = Bun.serve({ port: 0, fetch: () => Response.json({ ...USAGE_BODY, windows }) });
		const poll = () =>
			stencilUsageProvider.fetchUsage({ ...params(), baseUrl: `http://127.0.0.1:${server.port}` }, { fetch });
		expect((await poll())?.limits.map(limit => limit.window?.id)).toEqual(["5h", "7d"]);

		windows = { ...shared, media30d };
		const report = await poll();
		if (!report) throw new Error("expected a usage report");
		expect(report.limits[2]).toMatchObject({
			label: "omp pass media",
			window: { id: "30d", label: "30 Day", durationMs: 30 * 86_400_000, resetsAt: 1_902_000_000_000 },
			status: "exhausted",
		});
		expect(report.limits[2].scope.shared).toBeUndefined();
		expect(reserveUsageLimits(undefined, report, {}).map(limit => limit.window?.id)).toEqual(["5h", "7d"]);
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

import { describe, expect, it } from "bun:test";
import { ProviderHttpError } from "../src/error";
import { defaultRankingStrategy, defaultUsageProvider } from "../src/usage/registry";
import { openkodoUsageProvider } from "../src/usage/openkodo";
import { fiveHourWeeklyRankingStrategy } from "../src/usage/shared";
import { recordingFetch } from "./helpers/tai12";

const DEFAULT_USAGE_URL = "https://api.openkodo.ai/api/plugin/usage";
const RESET_5H = "2026-12-18T15:00:00.000Z";
const RESET_7D = Date.parse("2026-12-25T00:00:00.000Z");
const PERIOD_END = "2027-01-01T00:00:00.000Z";

function usagePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		credits_included_micros: 10_000_000,
		credits_remaining_micros: 1_000_000,
		cost_5h_micros: 1_000_000,
		credits_per_5h_micros: 5_000_000,
		window_5h_used_pct: 40,
		resets_5h_at: RESET_5H,
		cost_7d_micros: 4_000_000,
		credits_per_week_micros: 5_000_000,
		window_7d_used_pct: 92,
		resets_7d_at: RESET_7D,
		plan_used_pct: 90,
		period_end: PERIOD_END,
		plan: "OpenKodo Pro",
		plan_code: "pro",
		email: "user@example.com",
		...overrides,
	};
}

function usage(payload: unknown = usagePayload(), status = 200) {
	return openkodoUsageProvider.fetchUsage(
		{ provider: "openkodo", credential: { type: "api_key", apiKey: "sk-test" } },
		{ fetch: async () => Response.json(payload, { status }) },
	);
}

describe("openkodo usage provider", () => {
	it("parses the three windows into USD limits with authoritative percent fractions", async () => {
		const report = await usage();
		expect(report?.limits.map(limit => [limit.id, limit.scope.windowId, limit.label])).toEqual([
			["rolling-5h", "5h", "5 Hour limit"],
			["weekly", "7d", "Weekly limit"],
			["monthly", "monthly", "Monthly allowance"],
		]);

		const rolling = report?.limits.find(limit => limit.id === "rolling-5h");
		// Percent (40%) is authoritative over the cost/limit ratio (1/5 = 20%).
		expect(rolling?.amount.unit).toBe("usd");
		expect(rolling?.amount.used).toBeCloseTo(1, 5);
		expect(rolling?.amount.limit).toBeCloseTo(5, 5);
		expect(rolling?.amount.remaining).toBeCloseTo(4, 5);
		expect(rolling?.amount.usedFraction).toBeCloseTo(0.4, 5);
		expect(rolling?.amount.remainingFraction).toBeCloseTo(0.6, 5);
		expect(rolling?.status).toBe("ok");
		expect(rolling?.window?.id).toBe("5h");
		expect(rolling?.window?.durationMs).toBe(5 * 3_600_000);
		expect(rolling?.window?.resetsAt).toBe(Date.parse(RESET_5H));

		const weekly = report?.limits.find(limit => limit.id === "weekly");
		expect(weekly?.amount.used).toBeCloseTo(4, 5);
		expect(weekly?.amount.limit).toBeCloseTo(5, 5);
		expect(weekly?.amount.usedFraction).toBeCloseTo(0.92, 5);
		expect(weekly?.status).toBe("warning");
		expect(weekly?.window?.durationMs).toBe(7 * 24 * 3_600_000);
		expect(weekly?.window?.resetsAt).toBe(RESET_7D);

		const monthly = report?.limits.find(limit => limit.id === "monthly");
		expect(monthly?.amount.used).toBeCloseTo(9, 5);
		expect(monthly?.amount.limit).toBeCloseTo(10, 5);
		expect(monthly?.amount.remaining).toBeCloseTo(1, 5);
		expect(monthly?.amount.usedFraction).toBeCloseTo(0.9, 5);
		expect(monthly?.status).toBe("warning");
		expect(monthly?.window?.durationMs).toBeUndefined();
		expect(monthly?.window?.resetsAt).toBe(Date.parse(PERIOD_END));

		expect(report?.metadata).toMatchObject({
			plan: "OpenKodo Pro",
			planCode: "pro",
			email: "user@example.com",
			creditsRemainingUsd: 1,
			creditsIncludedUsd: 10,
		});
	});

	it("clamps exhausted percent and falls back to used/limit when a percent is absent", async () => {
		const report = await usage(
			usagePayload({
				plan_used_pct: 120,
				window_5h_used_pct: undefined,
				credits_remaining_micros: undefined,
			}),
		);
		const rolling = report?.limits.find(limit => limit.id === "rolling-5h");
		expect(rolling?.amount.usedFraction).toBeCloseTo(0.2, 5);
		expect(rolling?.status).toBe("ok");

		const monthly = report?.limits.find(limit => limit.id === "monthly");
		expect(monthly?.amount.usedFraction).toBe(1);
		expect(monthly?.amount.remainingFraction).toBe(0);
		expect(monthly?.status).toBe("exhausted");
		// Remaining falls back to included when credits_remaining_micros is absent.
		expect(report?.metadata?.creditsRemainingUsd).toBe(10);
	});

	it("omits the monthly window when the account has no included credits", async () => {
		const report = await usage(
			usagePayload({
				credits_included_micros: 0,
				credits_remaining_micros: 0,
			}),
		);
		expect(report?.limits.map(limit => limit.id)).toEqual(["rolling-5h", "weekly"]);
	});

	it.each([401, 403] as const)("rejects auth status %s with ProviderHttpError", async status => {
		const promise = usage({ error: "denied" }, status);
		await expect(promise).rejects.toMatchObject({ name: "ProviderHttpError", status });
		await expect(promise).rejects.toBeInstanceOf(ProviderHttpError);
		await expect(promise).rejects.toThrow(new RegExp(String(status)));
	});

	it("returns null on transient HTTP and network failures", async () => {
		expect(await usage({ message: "internal server error" }, 500)).toBeNull();
		expect(
			await openkodoUsageProvider.fetchUsage(
				{ provider: "openkodo", credential: { type: "api_key", apiKey: "sk-test" } },
				{
					fetch: async () => {
						throw new Error("network down");
					},
				},
			),
		).toBeNull();
	});

	it.each([
		usagePayload({ credits_per_week_micros: null }),
		usagePayload({ cost_7d_micros: undefined }),
		usagePayload({ window_5h_used_pct: "abc" }),
		usagePayload({ resets_5h_at: "not-a-timestamp" }),
		usagePayload({ plan_used_pct: "abc" }),
		usagePayload({ period_end: undefined }),
		{},
	])("rejects the entire payload when a window fails to decode: %j", async payload => {
		expect(await usage(payload)).toBeNull();
	});

	it.each([undefined, "https://api.openkodo.ai/v1", "https://gateway.example/v1"] as const)(
		"sends credential and accept headers to the usage endpoint for base %s",
		async baseUrl => {
			const expected =
				baseUrl === "https://gateway.example/v1" ? "https://gateway.example/api/plugin/usage" : DEFAULT_USAGE_URL;
			let headers: Headers | undefined;
			let signal: AbortSignal | undefined;
			const controller = new AbortController();
			const { fetch, urls } = recordingFetch((_url, init) => {
				headers = new Headers(init?.headers);
				signal = init?.signal ?? undefined;
				return Response.json(usagePayload());
			});
			const report = await openkodoUsageProvider.fetchUsage(
				{
					provider: "openkodo",
					credential: { type: "api_key", apiKey: "sk-test" },
					baseUrl,
					signal: controller.signal,
				},
				{ fetch },
			);
			expect(urls).toEqual([expected]);
			expect(headers?.get("authorization")).toBe("Bearer sk-test");
			expect(headers?.get("accept")).toBe("application/json");
			expect(signal).toBe(controller.signal);
			expect(report?.limits.map(limit => limit.scope.windowId)).toEqual(["5h", "7d", "monthly"]);
		},
	);
});

describe("openkodo ranking strategy", () => {
	it("ranks on rolling/weekly and keeps the monthly window display-only", async () => {
		const report = await usage();
		if (!report) throw new Error("expected report");

		const windows = fiveHourWeeklyRankingStrategy.findWindowLimits(report);
		expect(windows.primary?.id).toBe("rolling-5h");
		expect(windows.secondary?.id).toBe("weekly");
		expect(fiveHourWeeklyRankingStrategy.scopeLimits?.(report).map(limit => limit.id)).toEqual([
			"rolling-5h",
			"weekly",
		]);
		expect(fiveHourWeeklyRankingStrategy.windowDefaults).toEqual({
			primaryMs: 5 * 3_600_000,
			secondaryMs: 7 * 24 * 3_600_000,
		});
	});

	it("is wired into the default registries alongside opencode-go", () => {
		expect(defaultUsageProvider("openkodo")).toBe(openkodoUsageProvider);
		expect(defaultRankingStrategy("openkodo")).toBe(fiveHourWeeklyRankingStrategy);
		expect(defaultRankingStrategy("opencode-go")).toBe(fiveHourWeeklyRankingStrategy);
		expect(defaultRankingStrategy("openkodo")).toBe(defaultRankingStrategy("opencode-go"));
		expect(openkodoUsageProvider.supports?.({ provider: "openkodo", credential: { type: "api_key" } })).toBe(true);
		expect(openkodoUsageProvider.validatesCredentials).toBe(true);
	});
});

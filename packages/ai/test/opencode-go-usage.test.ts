import { describe, expect, it } from "bun:test";
import { recordingFetch } from "./helpers/tai12";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { opencodeGoRankingStrategy, opencodeGoUsageProvider } from "../src/usage/opencode-go";

const DEFAULT_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

/** Live capture from `GET /zen/go/v1/usage`, 2026-08-12. */
function usagePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		usage: {
			rolling: { status: "ok", percent: 12, resetsAt: "2026-08-12T15:09:04.847Z" },
			weekly: { status: "ok", percent: 8, resetsAt: "2026-08-17T00:00:00.847Z" },
			monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-08-19T00:31:53.847Z" },
			...overrides,
		},
	};
}

function usage(payload: unknown = usagePayload(), status = 200) {
	return opencodeGoUsageProvider.fetchUsage(
		{ provider: "opencode-go", credential: { type: "api_key", apiKey: "sk-test" } },
		{ fetch: async () => Response.json(payload, { status }) },
	);
}

describe("opencode-go usage provider", () => {
	it("parses the three windows into percent limits with canonical window ids", async () => {
		const report = await usage();
		expect(report?.limits.map(limit => [limit.id, limit.scope.windowId, limit.amount.used])).toEqual([
			["rolling-5h", "5h", 12],
			["weekly", "7d", 8],
			["monthly", "monthly", 100],
		]);
		const rolling = report?.limits.find(limit => limit.id === "rolling-5h");
		expect(rolling?.amount.usedFraction).toBeCloseTo(0.12, 5);
		expect(rolling?.amount.unit).toBe("percent");
		expect(rolling?.window?.durationMs).toBe(5 * 3_600_000);
		expect(rolling?.window?.resetsAt).toBe(Date.parse("2026-08-12T15:09:04.847Z"));
		// Monthly anchors on the subscription anniversary, not a 30d span.
		const monthly = report?.limits.find(limit => limit.id === "monthly");
		expect(monthly?.window?.durationMs).toBeUndefined();
		expect(monthly?.window?.resetsAt).toBe(Date.parse("2026-08-19T00:31:53.847Z"));
	});

	it("maps rate-limited windows to exhausted and high usage to warning", async () => {
		const report = await usage(
			usagePayload({
				rolling: { status: "ok", percent: 85, resetsAt: "2026-08-12T15:09:04.847Z" },
			}),
		);
		expect(report?.limits.find(limit => limit.id === "rolling-5h")?.status).toBe("warning");
		expect(report?.limits.find(limit => limit.id === "weekly")?.status).toBe("ok");
		expect(report?.limits.find(limit => limit.id === "monthly")?.status).toBe("exhausted");
	});

	it.each([
		[undefined, DEFAULT_USAGE_URL],
		["https://opencode.ai/inference/go", DEFAULT_USAGE_URL],
		["https://opencode.ai/inference/go/v1", DEFAULT_USAGE_URL],
		["https://gateway.example/opencode-go/v1", "https://gateway.example/opencode-go/v1/usage"],
	] as const)(
		"sends credential and attribution headers to the account endpoint for base %s",
		async (baseUrl, expected) => {
			let headers: Headers | undefined;
			const { fetch, urls } = recordingFetch((_url, init) => {
				headers = new Headers(init?.headers);
				return Response.json(usagePayload());
			});
			const report = await opencodeGoUsageProvider.fetchUsage(
				{ provider: "opencode-go", credential: { type: "api_key", apiKey: "sk-test" }, baseUrl },
				{ fetch },
			);
			expect(urls).toEqual([expected]);
			expect(headers?.get("authorization")).toBe("Bearer sk-test");
			expect(headers?.get("user-agent")).toBe(USER_AGENT);
			expect(headers?.get("x-opencode-session")).toMatch(/\S/);
			expect(report?.limits.map(limit => limit.scope.windowId)).toEqual(["5h", "7d", "monthly"]);
		},
	);

	it.each([
		[401, "AuthError", "Unauthorized", /401.*Unauthorized/],
		[403, "EntitlementError", "OpenCode Go subscription required.", /403.*subscription required/],
	] as const)("surfaces the upstream reason for auth status %s", async (status, type, message, expected) => {
		await expect(usage({ type: "error", error: { type, message } }, status)).rejects.toThrow(expected);
	});

	it("returns no usage on a transient HTTP failure", async () => {
		expect(await usage({ message: "internal server error" }, 500)).toBeNull();
	});

	// Partial results must not overwrite the complete last-good report in the cache.
	it.each([
		usagePayload({ weekly: null }),
		usagePayload({ rolling: { status: "ok", percent: "abc" } }),
		usagePayload({ rolling: { status: "unknown", percent: 12, resetsAt: "2026-08-12T15:09:04.847Z" } }),
		usagePayload({ rolling: { status: "ok", percent: 101, resetsAt: "2026-08-12T15:09:04.847Z" } }),
		usagePayload({ rolling: { status: "ok", percent: 12, resetsAt: "not-a-timestamp" } }),
		{ usage: {} },
		{},
	])("rejects the entire payload when a usage window fails to decode: %j", async payload => {
		expect(await usage(payload)).toBeNull();
	});
});

describe("opencode-go ranking strategy", () => {
	it("ranks on rolling/weekly while including monthly in paid reserve health", async () => {
		const report = await usage();
		if (!report) throw new Error("expected report");

		const windows = opencodeGoRankingStrategy.findWindowLimits(report);
		expect(windows.primary?.id).toBe("rolling-5h");
		expect(windows.secondary?.id).toBe("weekly");

		// "Use balance" can permit overage, so monthly must not hard-block.
		const scoped = opencodeGoRankingStrategy.scopeLimits?.(report);
		expect(scoped?.map(limit => limit.id)).toEqual(["rolling-5h", "weekly"]);
		expect(opencodeGoRankingStrategy.scopeLimitsForReserve?.(report, { modelId: "example-free" })).toEqual([]);
	});
});

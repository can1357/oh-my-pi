import { describe, expect, test } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageFetchParams, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { minimaxCodeUsageProvider } from "@oh-my-pi/pi-ai/usage/minimax-code";

const INTERVAL_START = 1_785_009_600_000;
const INTERVAL_END = 1_785_024_000_000;
const WEEKLY_END = 1_785_110_400_000;
const PARAMS: UsageFetchParams = {
	provider: "minimax-code",
	credential: { type: "api_key", apiKey: "sk-cp-test" },
	accountKey: "account-1",
};

type Bucket = Record<string, number | string | undefined>;

/** One `model_remains[]` entry; defaults are a live plan bucket (zero totals, status 1, real percentages). */
function bucket(model_name: string, overrides: Bucket = {}): Bucket {
	return {
		model_name,
		start_time: INTERVAL_START,
		end_time: INTERVAL_END,
		current_interval_total_count: 0,
		current_interval_usage_count: 0,
		current_interval_remaining_percent: 90,
		current_interval_status: 1,
		weekly_start_time: 1_784_505_600_000,
		weekly_end_time: WEEKLY_END,
		current_weekly_total_count: 0,
		current_weekly_usage_count: 0,
		current_weekly_remaining_percent: 78,
		current_weekly_status: 1,
		...overrides,
	};
}

/** A metered bucket: request counts on both windows over a 24h interval. */
const video = (overrides: Bucket = {}) =>
	bucket("video", {
		start_time: INTERVAL_END - 86_400_000,
		current_interval_total_count: 3,
		current_interval_usage_count: 1,
		current_interval_remaining_percent: 100,
		current_weekly_total_count: 21,
		current_weekly_usage_count: 1,
		current_weekly_remaining_percent: 100,
		...overrides,
	});

/** The bucket shape MiniMax returns for a model the plan does not include (MiniMax-AI/cli#173). */
const notInPlan = (name: string, overrides: Bucket = {}) =>
	bucket(name, {
		current_interval_remaining_percent: 100,
		current_interval_status: 3,
		current_weekly_remaining_percent: 100,
		current_weekly_status: 3,
		...overrides,
	});

const payloadOf = (...buckets: Bucket[]) => ({
	model_remains: buckets,
	base_resp: { status_code: 0, status_msg: "success" },
});

async function usage(
	body: unknown,
	params: UsageFetchParams = PARAMS,
	requests: { url: string; headers: Headers }[] = [],
) {
	return minimaxCodeUsageProvider.fetchUsage(params, {
		fetch: async (input, init) => {
			requests.push({ url: String(input), headers: new Headers(init?.headers) });
			return Response.json(body);
		},
	});
}

const ids = (report: UsageReport | null) => report?.limits.map(limit => limit.id);

async function withStorage(fn: (storage: AuthStorage) => void): Promise<void> {
	const store = await SqliteAuthCredentialStore.open(":memory:");
	const storage = new AuthStorage(store);
	await storage.credentials.reload();
	try {
		fn(storage);
	} finally {
		storage.close();
	}
}

describe("MiniMax Token Plan usage", () => {
	test("maps each quota bucket to its rolling and weekly windows", async () => {
		const requests: { url: string; headers: Headers }[] = [];
		const report = await usage(payloadOf(bucket("general"), video()), PARAMS, requests);

		expect(requests.map(r => [r.url, r.headers.get("Authorization")])).toEqual([
			["https://api.minimax.io/v1/token_plan/remains", "Bearer sk-cp-test"],
		]);
		expect(report?.provider).toBe("minimax-code");
		expect(report?.metadata).toMatchObject({ source: "minimax-token-plan", models: ["general", "video"] });
		expect(ids(report)).toEqual(["general:4h", "general:7d", "video:24h", "video:7d"]);
		const [interval, weekly, videoInterval, videoWeekly] = report!.limits;
		expect(interval).toMatchObject({
			label: "General 4 Hour",
			status: "ok",
			window: { id: "4h", label: "4 Hour", durationMs: 14_400_000, resetsAt: INTERVAL_END },
			amount: { used: 10, usedFraction: 0.1, remaining: 90, remainingFraction: 0.9, unit: "percent" },
		});
		expect(interval?.notes).toBeUndefined();
		expect(weekly).toMatchObject({
			window: { id: "7d", label: "7 Day", durationMs: 604_800_000, resetsAt: WEEKLY_END },
			amount: { used: 22, usedFraction: 0.22, remaining: 78, remainingFraction: 0.78, unit: "percent" },
		});
		expect(videoInterval).toMatchObject({
			label: "Video 24 Hour",
			amount: { usedFraction: 0 },
			notes: ["Requests: 1/3"],
		});
		expect(videoWeekly?.notes).toEqual(["Requests: 1/21"]);
		// Without a MiniMax ranking strategy AuthStorage matches `shared` or an exact catalog id,
		// so a bucket-name scope would report no models at all.
		expect(interval?.scope).toEqual({ provider: "minimax-code", shared: true, windowId: "4h" });
		expect(videoInterval?.scope).toEqual({ provider: "minimax-code", modelId: "video", windowId: "24h" });
		await withStorage(storage => {
			expect(storage.usage.reportingModelIds("minimax-code", ["MiniMax-M3", "MiniMax-M2"], [report!])).toEqual([
				"MiniMax-M3",
				"MiniMax-M2",
			]);
		});
	});

	// One case per trim: trailing slash, trailing `/v1`, both, and the Anthropic-route base URLs of bundled rows.
	test.each([
		"https://proxy.example",
		"https://proxy.example/",
		"https://proxy.example/v1/",
		"https://proxy.example/anthropic",
		"https://proxy.example/anthropic/v1",
	])("honors the configured base URL %s for the quota request", async baseUrl => {
		const requests: { url: string; headers: Headers }[] = [];
		expect((await usage(payloadOf(bucket("general")), { ...PARAMS, baseUrl }, requests))?.provider).toBe(
			"minimax-code",
		);
		expect(requests.map(r => r.url)).toEqual(["https://proxy.example/v1/token_plan/remains"]);
	});

	test.each<[string, unknown]>([
		[
			"MiniMax rejects the key inside a 200 response",
			{ base_resp: { status_code: 1004, status_msg: "login fail: Please carry the API secret key" } },
		],
		["the plan reports no quota buckets", { model_remains: [], base_resp: { status_code: 0 } }],
		["every model is outside the plan", payloadOf(notInPlan("general"), notInPlan("video"))],
		["the payload has no base_resp envelope", { model_remains: [bucket("general")] }],
	])("returns null when %s", async (_label, body) => {
		expect(await usage(body)).toBeNull();
	});

	test("does not fetch without an API key credential", async () => {
		const params: UsageFetchParams = { provider: "minimax-code", credential: { type: "oauth" } };
		const requests: { url: string; headers: Headers }[] = [];
		expect(minimaxCodeUsageProvider.supports?.(params)).toBe(false);
		expect(await usage(payloadOf(bucket("general")), params, requests)).toBeNull();
		expect(requests).toHaveLength(0);
	});

	test("marks a spent window exhausted and drops buckets with no percentage", async () => {
		const report = await usage(
			payloadOf(
				bucket("general", { current_interval_remaining_percent: 0 }),
				video({ current_interval_remaining_percent: undefined, current_weekly_remaining_percent: undefined }),
			),
		);
		expect(ids(report)).toEqual(["general:4h", "general:7d"]);
		expect(report?.limits[0]).toMatchObject({ status: "exhausted", amount: { usedFraction: 1 } });
	});

	test.each([
		["without a percentage", undefined],
		["with a stale percentage", 90],
	])("reports a window the endpoint marks exhausted %s", async (_label, percent) => {
		const report = await usage(
			payloadOf(bucket("general", { current_interval_status: 2, current_interval_remaining_percent: percent })),
		);
		expect(report?.limits).toMatchObject([
			{ id: "general:4h", status: "exhausted", amount: { usedFraction: 1, remainingFraction: 0 } },
			{ id: "general:7d", status: "ok" },
		]);
	});

	test("keeps a model that is not in the plan out of the reported quota", async () => {
		const report = await usage(payloadOf(bucket("general"), notInPlan("video")));
		expect(ids(report)).toEqual(["general:4h", "general:7d"]);
		expect(report?.metadata).toMatchObject({ models: ["general", "video"], unavailableModels: ["video"] });
	});

	test.each(["weekly", "interval"])(
		"keeps a bucket whose %s window is metered though the other is not in the plan",
		async window => {
			const report = await usage(
				payloadOf(
					notInPlan("video", {
						[`current_${window}_status`]: 1,
						[`current_${window}_total_count`]: window === "weekly" ? 21 : 3,
						[`current_${window}_usage_count`]: 1,
						[`current_${window}_remaining_percent`]: 40,
					}),
				),
			);
			expect(ids(report)).toEqual(["video:4h", "video:7d"]);
			expect(report?.metadata).not.toHaveProperty("unavailableModels");
		},
	);

	test("registers the Token Plan id in AuthStorage's default usage resolver", async () => {
		await withStorage(storage => {
			expect(storage.usage.providerFor("minimax-code")).toBe(minimaxCodeUsageProvider);
			expect(storage.usage.providerFor("minimax-code-cn")).toBeUndefined();
		});
	});
});

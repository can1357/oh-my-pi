import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchParams, UsageStatus, UsageUnavailableDetail } from "@oh-my-pi/pi-ai/usage";
import { googleAiUltraRankingStrategy, googleAiUltraUsageProvider } from "@oh-my-pi/pi-ai/usage/google-ai-ultra";
import { USER_AGENT } from "@oh-my-pi/pi-utils";

const params: UsageFetchParams = {
	provider: "google-ai-ultra",
	credential: { type: "oauth", accessToken: "ya29.access", accountId: "sub-1", email: "user@example.com" },
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
};

const RESET = "2027-01-01T08:00:00Z";

describe("Google AI Ultra plan usage", () => {
	it("reads the pooled allowance and model shares in one Bearer GET without a model path or DPoP", async () => {
		const requests: Request[] = [];
		const fetch: FetchImpl = async (input, init) => {
			requests.push(input instanceof Request ? input : new Request(input.toString(), init));
			return Response.json({
				remainingPercentage: 20,
				resetTime: RESET,
				modelUsages: [
					{ modelId: "gemini-4-hydrogen", usedPercentage: 50 },
					{ modelId: "gemini-4-neon", usedPercentage: 50 },
				],
			});
		};
		const report = await googleAiUltraUsageProvider.fetchUsage(params, { fetch });

		expect(requests).toHaveLength(1);
		const [request] = requests;
		expect(request.url).toBe("https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota");
		expect(request.method).toBe("GET");
		expect(request.headers.get("authorization")).toBe("Bearer ya29.access");
		expect(request.headers.get("user-agent")).toBe(USER_AGENT);
		expect(request.headers.has("dpop")).toBe(false);
		expect(report?.metadata).toMatchObject({ accountId: "sub-1", email: "user@example.com" });
		expect(report?.limits).toHaveLength(1);
		const limit = report?.limits[0];
		expect(limit?.scope.modelId).toBeUndefined();
		expect(limit?.window?.resetsAt).toBe(Date.parse(RESET));
		expect(limit?.amount.usedFraction).toBe(0.8);
		expect(limit?.status).toBe("warning");
		expect(limit?.modelUsages).toEqual([
			{ modelId: "gemini-4-hydrogen", usedPercentage: 50 },
			{ modelId: "gemini-4-neon", usedPercentage: 50 },
		]);
	});

	it("ranks the used and unused models by the same 5.1% consumption, not the 100% model share", async () => {
		const report = await googleAiUltraUsageProvider.fetchUsage(params, {
			fetch: async () =>
				Response.json({
					remainingPercentage: 94.9,
					modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }, { modelId: "missing-share" }, null],
				}),
		});
		if (!report) throw new Error("expected a usage report");
		expect(report.limits[0].modelUsages).toEqual([{ modelId: "gemini-4-neon", usedPercentage: 100 }]);
		for (const modelId of ["gemini-4-neon", "gemini-4-carbon"]) {
			const { secondary } = googleAiUltraRankingStrategy.findWindowLimits(report, { modelId });
			expect(secondary?.amount.usedFraction).toBeCloseTo(0.051);
			expect(secondary?.status).toBe("ok");
		}
	});

	it.each<[number, number, UsageStatus]>([
		[100, 0, "ok"],
		[100.5, 0, "ok"],
		[20.1, 79.9, "ok"],
		[0.1, 99.9, "warning"],
		[0, 100, "exhausted"],
		[-1, 100, "exhausted"],
	])("handles %s%% remaining without inventing a model limit", async (remainingPercentage, used, status) => {
		const report = await googleAiUltraUsageProvider.fetchUsage(params, {
			fetch: async () => Response.json({ remainingPercentage, resetTime: "unknown" }),
		});
		const limit = report?.limits[0];
		expect(limit?.amount.used).toBe(used);
		expect(limit?.status).toBe(status);
		expect(limit?.window?.resetsAt).toBeUndefined();
		expect(limit?.modelUsages).toBeUndefined();
	});

	it("omits stale shares when the allowance resets and honors the configured origin", async () => {
		const urls: string[] = [];
		const report = await googleAiUltraUsageProvider.fetchUsage(
			{ ...params, baseUrl: "https://example.test:8443/v1beta" },
			{
				fetch: async input => {
					urls.push(String(input));
					return Response.json({
						remainingPercentage: 100,
						modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }],
					});
				},
			},
		);
		expect(urls).toEqual(["https://example.test:8443/v1alpha:getUsagePerUserQuota"]);
		expect(report?.limits[0].amount.used).toBe(0);
		expect(report?.limits[0].modelUsages).toBeUndefined();
	});

	it.each<[string, FetchImpl]>([
		["empty object", async () => Response.json({})],
		["missing percentage", async () => Response.json({ resetTime: RESET })],
		["non-numeric percentage", async () => Response.json({ remainingPercentage: "0" })],
		["HTTP failure", async () => Response.json({ remainingPercentage: 0 }, { status: 503 })],
		["malformed JSON", async () => new Response("broken")],
		[
			"network error",
			async () => {
				throw new TypeError("offline");
			},
		],
	])("reports unavailable instead of blocking the account on %s", async (_name, fetch) => {
		expect(await googleAiUltraUsageProvider.fetchUsage(params, { fetch })).toBeNull();
	});

	it.each<[string, FetchImpl, Partial<UsageUnavailableDetail>]>([
		[
			"200 {} empty payload",
			async () => Response.json({}),
			{
				code: "empty-payload",
				httpStatus: 200,
				reason: "Empty quota payload (HTTP 200 {}): account has no active AI Ultra quota data",
			},
		],
		["HTTP 503", async () => Response.json({}, { status: 503 }), { code: "http-error", httpStatus: 503 }],
		["HTTP 401", async () => Response.json({}, { status: 401 }), { code: "auth-rejected", httpStatus: 401 }],
		["malformed JSON", async () => new Response("broken", { status: 200 }), { code: "parse-error", httpStatus: 200 }],
		[
			"network error",
			async () => {
				throw new TypeError("offline");
			},
			{ code: "network-error", reason: "offline" },
		],
	])(
		"emits structured unavailable detail via ctx.onUnavailable on %s while returning null",
		async (_name, fetch, expected) => {
			const details: UsageUnavailableDetail[] = [];
			const report = await googleAiUltraUsageProvider.fetchUsage(params, {
				fetch,
				onUnavailable: detail => details.push(detail),
			});
			expect(report).toBeNull();
			expect(details).toHaveLength(1);
			expect(details[0]).toMatchObject(expected);
		},
	);
});

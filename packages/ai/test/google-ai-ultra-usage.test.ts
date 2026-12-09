import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { googleAiUltraRankingStrategy, googleAiUltraUsageProvider } from "@oh-my-pi/pi-ai/usage/google-ai-ultra";

const params: UsageFetchParams = {
	provider: "google-ai-ultra",
	credential: { type: "oauth", accessToken: "ya29.access", accountId: "sub-1", email: "user@example.com" },
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
};

const RESET = "2026-12-09T08:00:00Z";

/** Answers `getUsagePerUserQuota` per model id from `replies`; anything else 404s. */
function quotaFetch(replies: Record<string, () => Response>, urls: string[] = []): FetchImpl {
	return async input => {
		const url = String(input);
		urls.push(url);
		const model = /\/models\/([^/:]+):getUsagePerUserQuota$/.exec(url)?.[1];
		return replies[model ?? ""]?.() ?? new Response("Not Found", { status: 404 });
	};
}

describe("Google AI Ultra plan usage", () => {
	it("reports each plan model's allowance from the v1alpha usage method", async () => {
		const urls: string[] = [];
		const fetch = quotaFetch(
			{
				"gemini-4-neon": () =>
					Response.json({ quotaItems: [{ type: "TOKENS", resetTime: RESET, remainingPercentage: 99.9 }] }),
				// Proto3 JSON drops a zero remainingPercentage: this model's allowance is spent.
				"gemini-4-hydrogen": () => Response.json({ quotaItems: [{ type: "TOKENS", resetTime: RESET }] }),
				"gemini-4-carbon": () =>
					Response.json({ error: { code: 400, message: "not supported for per-user quota" } }, { status: 400 }),
			},
			urls,
		);

		const report = await googleAiUltraUsageProvider.fetchUsage(params, { fetch });

		expect(urls).toContain(
			"https://generativelanguage.googleapis.com/v1alpha/models/gemini-4-neon:getUsagePerUserQuota",
		);
		const byModel = new Map(report?.limits.map(limit => [limit.scope.modelId, limit]));
		expect([...byModel.keys()].sort()).toEqual(["gemini-4-hydrogen", "gemini-4-neon"]);
		expect(byModel.get("gemini-4-neon")?.label).toBe("Neon");
		expect(byModel.get("gemini-4-neon")?.amount.usedFraction).toBeCloseTo(0.001, 6);
		expect(byModel.get("gemini-4-neon")?.status).toBe("ok");
		expect(byModel.get("gemini-4-neon")?.window?.resetsAt).toBe(Date.parse(RESET));
		expect(byModel.get("gemini-4-hydrogen")?.status).toBe("exhausted");
		expect(report?.metadata).toMatchObject({ accountId: "sub-1", email: "user@example.com" });
	});

	it("gates a request on its own model's allowance and ranks by it", async () => {
		const fetch = quotaFetch({
			"gemini-4-neon": () =>
				Response.json({ quotaItems: [{ type: "TOKENS", resetTime: RESET, remainingPercentage: 40 }] }),
			"gemini-4-hydrogen": () => Response.json({ quotaItems: [{ type: "TOKENS", resetTime: RESET }] }),
		});
		const report = await googleAiUltraUsageProvider.fetchUsage(params, { fetch });
		if (!report) throw new Error("expected a usage report");

		const neon = { modelId: "gemini-4-neon" };
		const neonLimits = googleAiUltraRankingStrategy.scopeLimits?.(report, neon) ?? [];
		expect(neonLimits.map(limit => limit.scope.modelId)).toEqual(["gemini-4-neon"]);
		expect(googleAiUltraRankingStrategy.findWindowLimits(report, neon).secondary?.amount.usedFraction).toBeCloseTo(
			0.6,
			6,
		);
		expect(googleAiUltraRankingStrategy.findWindowLimits(report).secondary?.scope.modelId).toBe("gemini-4-hydrogen");
	});

	it("returns no report when no model answers", async () => {
		const report = await googleAiUltraUsageProvider.fetchUsage(params, { fetch: quotaFetch({}) });

		expect(report).toBeNull();
	});
});

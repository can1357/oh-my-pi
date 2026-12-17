import { expect, it } from "bun:test";
import { applyProviderReportedCost } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Usage } from "@oh-my-pi/pi-ai/types";
import { completionsModel } from "./helpers/tai8";

function usageEstimate(total = 0.125): Usage {
	return {
		input: 3,
		output: 382,
		cacheRead: 0,
		cacheWrite: 47_326,
		totalTokens: 47_711,
		cost: { input: total / 4, output: 0, cacheRead: 0, cacheWrite: total * 0.75, total },
	};
}

const byok = { cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 0.5 } };
const costModel = (provider: string) =>
	completionsModel({ id: "cost-test", provider, baseUrl: "https://example.test/v1" });

it.each([
	["byok only", "openrouter", byok, 0.5],
	["byok with credits", "openrouter", { ...byok, cost: 0.025 }, 0.525],
	["non-byok", "openrouter", { ...byok, cost: 0.2, is_byok: false }, 0.2],
	["byok lacking upstream details", "openrouter", { cost: 0.02, is_byok: true }, 0.02],
	["Cline Pass charge", "cline-pass", { cost: 0.02 }, 0.02],
	["non-gateway", "openai", byok, 0.125],
] as const)("reconciles gateway spend for %s", (scenario, provider, reported, expected) => {
	const usage = usageEstimate();
	applyProviderReportedCost(costModel(provider), usage, reported);
	expect(usage.cost.total).toBe(expected);
	if (scenario === "byok only") expect(usage.cost).toMatchObject({ input: 0.125, cacheWrite: 0.375 });
});

it("allocates upstream cost even when the local estimate has no priced tokens", () => {
	const usage = usageEstimate(0);
	applyProviderReportedCost(costModel("openrouter"), usage, byok);
	expect(usage.cost).toMatchObject({ input: 0.5, total: 0.5 });
});

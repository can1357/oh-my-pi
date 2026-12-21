import { expect, it } from "bun:test";
import { applyProviderReportedCost } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Usage } from "@oh-my-pi/pi-ai/types";
import { chunk, completionsModel, deltaChunk, runStream, userContext } from "./helpers/tai8";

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

it.each([
	["byok only", "openrouter", byok, 0.5],
	["byok with credits", "openrouter", { ...byok, cost: 0.025 }, 0.525],
	["Cline Pass with credits", "cline-pass", { ...byok, cost: 0.025 }, 0.525],
	["LiteLLM total", "litellm", { ...byok, cost: 0.025 }, 0.025],
	["LiteLLM free request", "litellm", byok, 0],
	["non-byok", "openrouter", { ...byok, cost: 0.2, is_byok: false }, 0.2],
	["byok lacking upstream details", "openrouter", { cost: 0.02, is_byok: true }, 0.02],
	["non-gateway", "openai", byok, 0.125],
] as const)("records reported spend for %s", (scenario, provider, reported, expected) => {
	const usage = usageEstimate();
	applyProviderReportedCost({ provider }, usage, reported);
	expect(usage.cost.total).toBe(expected);
	if (scenario === "byok only") expect(usage.cost).toMatchObject({ input: 0.125, cacheWrite: 0.375 });
});

it("allocates upstream cost even when the local estimate has no priced tokens", () => {
	const usage = usageEstimate(0);
	applyProviderReportedCost({ provider: "openrouter" }, usage, byok);
	expect(usage.cost).toMatchObject({ input: 0.5, total: 0.5 });
});

it.each([{}, { cost: -1 }, { cost: NaN }, { cost: Infinity }, { cost: "0.01" }, { cost: null }])(
	"keeps the catalog estimate for missing or invalid LiteLLM cost %p",
	reported => {
		const usage = usageEstimate();
		applyProviderReportedCost({ provider: "litellm" }, usage, reported);
		expect(usage.cost).toEqual(usageEstimate().cost);
	},
);

it("counts the final LiteLLM usage-only chunk once for an unpriced routing alias", async () => {
	const model = completionsModel({ id: "auto-router", provider: "litellm", baseUrl: "https://example.com/v1" });
	const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.0000035 };
	const { result } = await runStream(model, userContext(), [
		[
			deltaChunk({ content: "Hi" }),
			{ ...deltaChunk({}, "stop"), usage: { ...usage, cost: 0.000002 } },
			chunk({ choices: [], usage }),
		],
	]);

	expect(result.usage).toMatchObject({
		input: 10,
		output: 5,
		totalTokens: 15,
		cost: { input: usage.cost, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost },
	});
});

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
	["non-byok", "openrouter", { ...byok, cost: 0.2, is_byok: false }, 0.2],
	["byok lacking upstream details", "openrouter", { cost: 0.02, is_byok: true }, 0.02],
	["non-gateway", "openai", byok, 0.125],
] as const)("records reported OpenRouter spend for %s", (scenario, provider, reported, expected) => {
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

it.each([
	[
		"positive cost with zero catalog estimate",
		0,
		{ cost: 0.0000035 },
		{ input: 0.0000035, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0000035 },
	],
	[
		"positive cost scaling catalog estimate",
		0.125,
		{ cost: 0.25 },
		{ input: 0.0625, output: 0, cacheRead: 0, cacheWrite: 0.1875, total: 0.25 },
	],
	[
		"explicit zero overriding catalog estimate",
		0.125,
		{ cost: 0 },
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	],
	[
		"ignoring OpenRouter BYOK fields",
		0.125,
		{ cost: 0.0625, is_byok: true, cost_details: { upstream_inference_cost: 0.5 } },
		{ input: 0.015625, output: 0, cacheRead: 0, cacheWrite: 0.046875, total: 0.0625 },
	],
] as const)("records LiteLLM server-reported cost for %s", (_scenario, initialTotal, reported, expected) => {
	const usage = usageEstimate(initialTotal);
	applyProviderReportedCost({ provider: "litellm" }, usage, reported);
	expect(usage.cost).toEqual(expected);
});

it.each([
	["absent cost", {}],
	["null cost", { cost: null }],
	["string cost", { cost: "0.5" }],
	["NaN cost", { cost: Number.NaN }],
	["infinite cost", { cost: Number.POSITIVE_INFINITY }],
	["negative cost", { cost: -0.01 }],
	["BYOK upstream cost without direct cost", { is_byok: true, cost_details: { upstream_inference_cost: 0.5 } }],
] as const)("falls back to catalog estimate for LiteLLM on %s", (_scenario, reported) => {
	const usage = usageEstimate(0.125);
	applyProviderReportedCost({ provider: "litellm" }, usage, reported);
	expect(usage.cost).toEqual({ input: 0.03125, output: 0, cacheRead: 0, cacheWrite: 0.09375, total: 0.125 });
});

it("records LiteLLM usage.cost from final streaming SSE usage chunk", async () => {
	const model = completionsModel({
		id: "auto-router",
		provider: "litellm",
		baseUrl: "http://127.0.0.1:4000/v1",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const { result } = await runStream(model, userContext("hi"), [
		[
			deltaChunk({ role: "assistant", content: "hello" }),
			chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
			chunk({
				choices: [],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.0000035 },
			}),
		],
	]);
	expect(result.usage.input).toBe(10);
	expect(result.usage.output).toBe(5);
	expect(result.usage.totalTokens).toBe(15);
	expect(result.usage.cost).toEqual({
		input: 0.0000035,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0.0000035,
	});
});

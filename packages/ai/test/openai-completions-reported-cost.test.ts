import { expect, it } from "bun:test";
import { chunk, completionsModel, deltaChunk, runStream, userContext } from "./helpers/tai8";

const promptUsage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const baseUrl = "http://127.0.0.1:4000/v1";
// Uncached 8 input tokens + 5 output + 2 cache reads = $0.0205.
const rates = { input: 1000, output: 2400, cacheRead: 250, cacheWrite: 1000 };
const estimated = { input: 0.008, output: 0.012, cacheRead: 0.0005, cacheWrite: 0, total: 0.0205 };
const byok = { is_byok: true, cost_details: { upstream_inference_cost: 0.5 } };
const text = deltaChunk({ role: "assistant", content: "Hello" });

it.each([{ provider: "litellm" }, { provider: "office-gateway", providerType: "litellm" }])(
	"charges the trailing LiteLLM usage once for an unpriced alias on $provider",
	async identity => {
		const model = completionsModel({ id: "auto-router", baseUrl, ...identity });
		const trailingCost = 0.0000035;
		const { result } = await runStream(model, userContext(), [
			[
				text,
				chunk({ ...deltaChunk({}, "stop"), usage: { ...promptUsage, cost: 0.12345 } }),
				chunk({ choices: [], usage: { ...promptUsage, ...byok, cost: trailingCost } }),
			],
		]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
		expect(result.usage).toMatchObject({ input: 10, output: 5, totalTokens: 15 });
		expect(result.usage.cost).toEqual({
			input: trailingCost,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: trailingCost,
		});
	},
);

it.each([
	["zero", "0", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }],
	["valid nonzero", "0.041", { input: 0.016, output: 0.024, cacheRead: 0.001, cacheWrite: 0, total: 0.041 }],
	["missing", undefined, estimated],
	["null", "null", estimated],
	["string", '"0.041"', estimated],
	["negative", "-1", estimated],
	["non-finite", "1e400", estimated],
] as const)("uses the correct cost for %s from a priced LiteLLM model", async (_label, wireCost, expected) => {
	const model = completionsModel({ id: "priced-model", provider: "litellm", baseUrl, cost: rates });
	const usage = {
		...promptUsage,
		prompt_tokens_details: { cached_tokens: 2 },
		...byok,
		...(wireCost === undefined ? {} : { cost: "<cost>" }),
	};
	const trailer = JSON.stringify(chunk({ choices: [], usage })).replace('"<cost>"', wireCost ?? "");
	const { result } = await runStream(model, userContext(), [[text, deltaChunk({}, "stop"), trailer]]);
	expect(result.stopReason).toBe("stop");
	expect(result.usage).toMatchObject({ input: 8, output: 5, cacheRead: 2, totalTokens: 15 });
	expect(result.usage.cost.total).toBeCloseTo(expected.total, 12);
	expect(result.usage.cost.input).toBeCloseTo(expected.input, 12);
	expect(result.usage.cost.output).toBeCloseTo(expected.output, 12);
	expect(result.usage.cost.cacheRead).toBeCloseTo(expected.cacheRead, 12);
	expect(result.usage.cost.cacheWrite).toBe(expected.cacheWrite);
});

it("keeps LiteLLM cost components finite and proportional for a large reported total", async () => {
	const model = completionsModel({ id: "priced-model", provider: "litellm", baseUrl, cost: rates });
	const usage = { ...promptUsage, prompt_tokens_details: { cached_tokens: 2 }, cost: 1e308 };
	const { result } = await runStream(model, userContext(), [
		[text, deltaChunk({}, "stop"), chunk({ choices: [], usage })],
	]);
	const { cost } = result.usage;
	expect(cost.total).toBe(1e308);
	expect(cost.input / cost.total).toBeCloseTo(16 / 41, 12);
	expect(cost.output / cost.total).toBeCloseTo(24 / 41, 12);
	expect(cost.cacheRead / cost.total).toBeCloseTo(1 / 41, 12);
	expect(cost.cacheWrite).toBe(0);
});

it.each([
	["openrouter", 0.75],
	["cline-pass", 0.75],
	["generic-openai-gateway", estimated.total],
] as const)("preserves existing streaming cost handling for %s", async (provider, expected) => {
	const model = completionsModel({ id: "priced-model", provider, baseUrl, cost: rates });
	const usage = { ...promptUsage, prompt_tokens_details: { cached_tokens: 2 }, ...byok, cost: 0.25 };
	const { result } = await runStream(model, userContext(), [
		[text, deltaChunk({}, "stop"), chunk({ choices: [], usage })],
	]);
	expect(result.stopReason).toBe("stop");
	expect(result.usage.cost.total).toBeCloseTo(expected, 12);
});

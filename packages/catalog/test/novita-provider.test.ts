import { expect, test } from "bun:test";
import { novitaModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch } from "./helpers/ucatalog2";

test("maps Novita catalog metadata, keeping only live serverless chat rows with an output limit", async () => {
	const chat = { status: 1, context_size: 32000, endpoints: ["chat/completions"], input_modalities: ["text"] };
	const { fetch, calls } = listFetch([
		{
			...chat,
			id: "moonshotai/kimi-k2.7-code",
			display_name: "Kimi K2.7 Code",
			context_size: 262144,
			max_output_tokens: 131072,
			input_token_price_per_m: 9500,
			output_token_price_per_m: 40000,
			pricing: { input_cache_read: { price_per_m: 1900 } },
			features: ["serverless", "function-calling", "reasoning"],
			input_modalities: ["text", "image", "video"],
		},
		{ ...chat, id: "qwen/qwen3-8b-fp8", status: 4, max_output_tokens: 20000 },
		{ ...chat, id: "ai_infer_test_1", max_output_tokens: 200000, features: ["function-calling"] },
		{ ...chat, id: "minimax/m2-her", features: ["serverless"] },
		{ ...chat, id: "test/zero-output", max_output_tokens: 0, features: ["serverless"] },
	]);
	const options = novitaModelManagerOptions({ fetch });
	const models = await options.fetchDynamicModels?.();

	expect(calls.map(call => call.url)).toEqual(["https://api.novita.ai/openai/v1/models"]);
	expect(options.dynamicModelsAuthoritative).toBe(true);
	expect(models).toMatchObject([
		{
			id: "moonshotai/kimi-k2.7-code",
			provider: "novita",
			baseUrl: "https://api.novita.ai/openai/v1",
			name: "Kimi K2.7 Code",
			reasoning: true,
			supportsTools: true,
			input: ["text", "image", "video"],
			cost: { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 },
			contextWindow: 262144,
			maxTokens: 131072,
		},
	]);
	expect(models).toHaveLength(1);
});

import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { sambanovaModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch, spec, withTempDir } from "./helpers/ucatalog2";

const BASE_URL = "https://api.sambanova.ai/v1";
const DEEPSEEK = { id: "DeepSeek-V3.1", pricing: { prompt: "0.00000300", completion: "0.00000450" } };
const buildSambaNova = (id: string) =>
	buildModel(spec("openai-completions", "sambanova", id, { baseUrl: BASE_URL, contextWindow: 131072 }));

describe("SambaNova discovery", () => {
	test("maps per-token prices and limits, drops non-chat SKUs, and classifies pricing status", async () => {
		const { fetch, calls } = listFetch([
			{ ...DEEPSEEK, context_length: 131072, max_completion_tokens: 7168 },
			{
				id: "MiniMax-M3",
				pricing: {
					prompt: "0.00000060",
					completion: "0.00000240",
					input_cache_read: "0.00000006",
					input_cache_write: "0",
				},
			},
			{ id: "E5-Mistral-7B-Instruct", pricing: { prompt: "0.0000001", completion: "0" } },
			{ id: "Whisper-large-v3", pricing: { prompt: "0.0000001", completion: "0" } },
			// An all-zero card is free; an unreadable card is unpriced.
			{ id: "free", pricing: { prompt: "0", completion: "0" } },
			{ id: "bad-required", pricing: { prompt: "0.00000300", completion: "abc" } },
			{ id: "negative", pricing: { prompt: "-1", completion: "0.00000300" } },
			{ id: "bad-cache", pricing: { prompt: "0.00000022", completion: "0.00000059", input_cache_read: "abc" } },
			{ id: "missing" },
		]);
		const models =
			(await sambanovaModelManagerOptions({ apiKey: "sambanova-test-key", fetch }).fetchDynamicModels?.()) ?? [];

		expect(calls).toMatchObject([{ url: `${BASE_URL}/models`, authorization: "Bearer sambanova-test-key" }]);
		const byId = new Map(models.map(model => [model.id, model]));
		expect(byId.get("DeepSeek-V3.1")).toMatchObject({
			contextWindow: 131072,
			maxTokens: 7168,
			cost: { input: 3, output: 4.5, cacheRead: 0, cacheWrite: 0 },
		});
		expect(byId.get("MiniMax-M3")?.cost).toEqual({ input: 0.6, output: 2.4, cacheRead: 0.06, cacheWrite: 0 });
		expect(Object.fromEntries(models.map(model => [model.id, getModelPricingStatus(model)]))).toEqual({
			"DeepSeek-V3.1": "fixed",
			"MiniMax-M3": "fixed",
			free: "free",
			"bad-required": "unknown",
			negative: "unknown",
			"bad-cache": "unknown",
			missing: "unknown",
		});
	});

	test("the seed shows without a key and the live roster replaces it", async () => {
		await withTempDir(async dir => {
			// No staticModels: resolution falls back to the committed bundle, which must carry the seed row.
			const keyless = await resolveProviderModels(
				{ ...sambanovaModelManagerOptions({}), cacheDbPath: path.join(dir, "keyless.db") },
				"online-if-uncached",
			);
			const seed = keyless.models.find(model => model.id === "gpt-oss-120b");
			expect(seed && getModelPricingStatus(seed)).toBe("fixed");

			const live = await resolveProviderModels(
				{
					...sambanovaModelManagerOptions({ apiKey: "k", fetch: listFetch([DEEPSEEK]).fetch }),
					cacheDbPath: path.join(dir, "live.db"),
				},
				"online",
			);
			expect(live.models.map(model => model.id)).toEqual(["DeepSeek-V3.1"]);
		});
	});
});

describe("SambaNova capability rules", () => {
	test.each([
		// gpt-oss and MiniMax M3 take reasoning_effort.
		["gpt-oss-120b", [Effort.Low, Effort.Medium, Effort.High], "openai"],
		["MiniMax-M3", [Effort.Low, Effort.Medium, Effort.High], "openai"],
		["MiniMax-M3.1", [Effort.Low, Effort.Medium, Effort.High], "openai"],
		// DeepSeek V3.1+ and Gemma 4 toggle thinking through the chat template.
		["DeepSeek-V3.1", [Effort.High], "qwen-chat-template"],
		["DeepSeek-V3.1-Terminus", [Effort.High], "qwen-chat-template"],
		["deepseek-v3.2", [Effort.High], "qwen-chat-template"],
		["gemma-4-31B-it", [Effort.High], "qwen-chat-template"],
		["Gemma-4-12B-it", [Effort.High], "qwen-chat-template"],
	])("%s reasons with %p over %s", (id, efforts, thinkingFormat) => {
		expect(buildSambaNova(id)).toMatchObject({ reasoning: true, thinking: { efforts }, compat: { thinkingFormat } });
	});

	test("MiniMax M2, Gemma 3, and Llama do not reason; only Gemma 4+ gains image input", () => {
		for (const id of ["MiniMax-M2", "gemma-3-27b-it", "Meta-Llama-3.3-70B-Instruct"]) {
			expect(buildSambaNova(id).reasoning).toBe(false);
		}
		expect(buildSambaNova("gemma-4-31B-it").input).toEqual(["text", "image"]);
		expect(buildSambaNova("gemma-3-27b-it").input).toEqual(["text"]);
	});
});

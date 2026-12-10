import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { carriesReasoning } from "@oh-my-pi/pi-catalog/compat/reasoning-carry";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { bf16ModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch } from "./helpers/ucatalog2";

/** Rows mirror `GET https://api.bf16.ai/v1/models` (2026-12-10). */
const DEEPSEEK_ROW = {
	id: "deepseek/deepseek-v4.1-flash-uncensored",
	name: "DeepSeek V4.1 Flash (Uncensored)",
	context_window: 1048576,
	max_output_tokens: 130000,
	input_modalities: ["text", "image"],
	supports_reasoning: true,
	supports_vision: true,
	bf16: {
		pricing_usd_per_1m: { input: "0.26", cached_input: "0.045", output: "1.00" },
	},
};

const GLM_FLAGSHIP_ROW = {
	id: "zai-org/glm-5.3-uncensored",
	name: "GLM-5.3 Flagship (Uncensored)",
	context_window: 1048576,
	max_output_tokens: 131072,
	input_modalities: ["text"],
	supports_reasoning: true,
	supports_vision: false,
	pricing: { prompt: "0.00000135", completion: "0.0000042", input_cache_read: "0.00000025" },
};

const KIMI_ROW = {
	id: "moonshotai/kimi-k3.1-pro-uncensored",
	name: "Kimi K3.1 Pro (Uncensored)",
	context_window: 1048576,
	max_output_tokens: 131072,
	input_modalities: ["text", "image"],
	supports_reasoning: true,
	supports_vision: true,
	bf16: {
		pricing_usd_per_1m: { input: "1.95", cached_input: "0.28", output: "6.90" },
	},
};

const QWEN_ROW = {
	id: "qwen/qwen4-35b-a3b-uncensored",
	name: "Qwen4 35B-A3B (Uncensored)",
	context_window: 1048576,
	max_output_tokens: 131072,
	input_modalities: ["text", "image"],
	supports_reasoning: true,
	supports_vision: true,
	bf16: {
		pricing_usd_per_1m: { input: "0.058", cached_input: "0.02", output: "0.34" },
	},
};

describe("BF16 provider support", () => {
	test("bundles the 6 GA 1M-context uncensored models with expected lineage", () => {
		const bundled = getBundledModels("bf16");
		expect(bundled.length).toBeGreaterThanOrEqual(6);

		const kimi = getBundledModel<"openai-completions">("bf16", "moonshotai/kimi-k3.1-pro-uncensored");
		expect(kimi?.identity).toMatchObject({ class: "kimi", family: "k3", revision: "3.1.0" });
		expect(kimi?.compat?.reasoningContentField).toBe("reasoning_content");
		expect(kimi?.compat?.requiresReasoningContentForToolCalls).toBe(true);

		const deepseek = getBundledModel<"openai-completions">("bf16", "deepseek/deepseek-v4.1-flash-uncensored");
		expect(deepseek?.identity).toMatchObject({ class: "deepseek", family: "flash", revision: "4.1.0" });
		expect(deepseek?.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(deepseek?.input).toEqual(["text", "image"]);
		expect(deepseek?.compat?.stripImageInput).not.toBe(true);
		expect(deepseek?.contextWindow).toBe(1048576);
		expect(deepseek?.maxTokens).toBe(130000);
	});

	test("maps live /v1/models pricing, modalities, and limits with seed fallback", async () => {
		const { fetch, calls } = listFetch([
			DEEPSEEK_ROW,
			GLM_FLAGSHIP_ROW,
			KIMI_ROW,
			QWEN_ROW,
			{ id: "zai-org/glm-5.3-flash-uncensored" },
		]);
		const specs = (await bf16ModelManagerOptions({ apiKey: "sk-bf16-v1-test", fetch }).fetchDynamicModels?.()) ?? [];
		const models = new Map(specs.map(spec => [spec.id, buildModel(spec)]));

		expect(calls).toMatchObject([{ url: "https://api.bf16.ai/v1/models", authorization: "Bearer sk-bf16-v1-test" }]);

		expect(models.get(DEEPSEEK_ROW.id)).toMatchObject({
			name: "DeepSeek V4.1 Flash (Uncensored)",
			input: ["text", "image"],
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 130000,
			cost: { input: 0.26, output: 1, cacheRead: 0.045, cacheWrite: 0 },
		});

		expect(models.get(GLM_FLAGSHIP_ROW.id)).toMatchObject({
			name: "GLM-5.3 Flagship (Uncensored)",
			input: ["text"],
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 1.35, output: 4.2, cacheRead: 0.25, cacheWrite: 0 },
		});

		expect(models.get(QWEN_ROW.id)).toMatchObject({
			name: "Qwen4 35B-A3B (Uncensored)",
			input: ["text", "image"],
			cost: { input: 0.058, output: 0.34, cacheRead: 0.02, cacheWrite: 0 },
		});

		// Minimal row inherits bundled seed pricing, modalities, and limits.
		expect(models.get("zai-org/glm-5.3-flash-uncensored")).toMatchObject({
			name: "GLM-5.3 Flash Vision (Uncensored)",
			input: ["text", "image"],
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 0.3, output: 1.12, cacheRead: 0.065, cacheWrite: 0 },
		});
	});

	test("falls back to bundled seed without a key", () => {
		const options = bf16ModelManagerOptions({ fetch: async () => new Response(null, { status: 503 }) });
		expect(options.fetchDynamicModels).toBeUndefined();
		expect(options.dynamicModelsAuthoritative).toBe(true);
	});

	test("uncensored reasoning is not carried to the base model's host", () => {
		const target = { provider: "deepseek", api: "openai-completions", id: "deepseek-v4.1-flash" };
		const source = {
			provider: "bf16",
			api: "openai-completions",
			model: "deepseek/deepseek-v4.1-flash-uncensored",
		};
		expect(carriesReasoning(source, target)).toBe(false);
	});
});

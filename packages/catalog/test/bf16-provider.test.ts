import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { carriesReasoning } from "@oh-my-pi/pi-catalog/compat/reasoning-carry";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { bf16ModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch, withTempDir } from "./helpers/ucatalog2";

const SEED_IDS = [
	"bf16/auto",
	"bf16/auto:coding",
	"bf16/auto:fast",
	"bf16/auto:reasoning",
	"deepseek/deepseek-v4.1-flash-uncensored",
	"deepseek/deepseek-v4.1-flash-uncensored-fast",
	"moonshotai/kimi-k3.1-pro-uncensored",
	"qwen/qwen4-35b-a3b-uncensored",
	"zai-org/glm-5.3-flash-uncensored",
	"zai-org/glm-5.3-uncensored",
	"zai-org/glm-5.4-uncensored",
];

/** Rows mirror `GET https://api.bf16.ai/v1/models` (2026-12-27). */
const DEEPSEEK_ROW = {
	id: "deepseek/deepseek-v4.1-flash-uncensored",
	name: "DeepSeek V4.1 Flash 1214 (Uncensored)",
	context_window: 1048576,
	max_output_tokens: 131072,
	input_modalities: ["text", "image"],
	supports_reasoning: true,
	supports_vision: true,
	bf16: {
		pricing_usd_per_1m: { input: "0.0765", cached_input: "0.03", output: "0.342" },
	},
};

const DEEPSEEK_FAST_ROW = {
	id: "deepseek/deepseek-v4.1-flash-uncensored-fast",
	name: "DeepSeek V4.1 Flash 1214 Fast (Uncensored)",
	context_window: 1048576,
	max_output_tokens: 131072,
	input_modalities: ["text", "image"],
	supports_reasoning: true,
	supports_vision: true,
	bf16: {
		pricing_usd_per_1m: { input: "0.108", cached_input: "0.05", output: "0.405" },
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

const GLM_54_ROW = {
	id: "zai-org/glm-5.4-uncensored",
	name: "GLM-5.4 (Uncensored)",
	context_window: 1048576,
	max_output_tokens: 131072,
	input_modalities: ["text", "image"],
	supports_reasoning: true,
	supports_vision: true,
	bf16: {
		pricing_usd_per_1m: { input: "2.00", cached_input: "0.28", output: "4.40" },
	},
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

const AUTO_ROUTER_ROW = {
	id: "bf16/auto",
	name: "Smart Router (Balanced)",
	context_window: 1048576,
	max_output_tokens: 131072,
	input_modalities: ["text", "image"],
	supports_reasoning: true,
	supports_vision: true,
};

describe("BF16 provider support", () => {
	test("bundles the 11 live 1M-context models and smart routers with expected lineage", () => {
		const bundled = getBundledModels("bf16");
		expect(bundled.map(model => model.id).sort()).toEqual(SEED_IDS);

		const router = getBundledModel<"openai-completions">("bf16", "bf16/auto");
		expect(router?.pricingStatus).toBe("variable");
		expect(router?.contextWindow).toBe(1048576);
		expect(router?.maxTokens).toBe(131072);
		expect(router?.input).toEqual(["text", "image"]);

		const kimi = getBundledModel<"openai-completions">("bf16", "moonshotai/kimi-k3.1-pro-uncensored");
		expect(kimi?.identity).toMatchObject({ class: "kimi", family: "k3", revision: "3.1.0" });
		expect(kimi?.compat?.reasoningContentField).toBe("reasoning_content");
		expect(kimi?.compat?.replayReasoningContent).toBe(true);

		const deepseek = getBundledModel<"openai-completions">("bf16", "deepseek/deepseek-v4.1-flash-uncensored");
		expect(deepseek?.identity).toMatchObject({ class: "deepseek", family: "flash", revision: "4.1.0" });
		expect(deepseek?.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(deepseek?.input).toEqual(["text", "image"]);
		expect(deepseek?.compat?.stripImageInput).not.toBe(true);
		expect(deepseek?.contextWindow).toBe(1048576);
		expect(deepseek?.maxTokens).toBe(131072);
		expect(deepseek?.cost).toEqual({ input: 0.0765, output: 0.342, cacheRead: 0.03, cacheWrite: 0 });

		const deepseekFast = getBundledModel<"openai-completions">(
			"bf16",
			"deepseek/deepseek-v4.1-flash-uncensored-fast",
		);
		expect(deepseekFast?.contextWindow).toBe(1048576);
		expect(deepseekFast?.maxTokens).toBe(131072);
		expect(deepseekFast?.cost).toEqual({ input: 0.108, output: 0.405, cacheRead: 0.05, cacheWrite: 0 });

		const glm54 = getBundledModel<"openai-completions">("bf16", "zai-org/glm-5.4-uncensored");
		expect(glm54?.identity).toMatchObject({ class: "glm", revision: "5.4.0" });
		expect(glm54?.input).toEqual(["text", "image"]);
		expect(glm54?.contextWindow).toBe(1048576);
		expect(glm54?.maxTokens).toBe(131072);
		expect(glm54?.cost).toEqual({ input: 2, output: 4.4, cacheRead: 0.28, cacheWrite: 0 });
	});

	test("maps live /v1/models pricing, modalities, and limits with seed fallback", async () => {
		const { fetch, calls } = listFetch([
			AUTO_ROUTER_ROW,
			DEEPSEEK_ROW,
			DEEPSEEK_FAST_ROW,
			GLM_FLAGSHIP_ROW,
			GLM_54_ROW,
			KIMI_ROW,
			QWEN_ROW,
			{ id: "zai-org/glm-5.3-flash-uncensored" },
		]);
		const specs = (await bf16ModelManagerOptions({ apiKey: "sk-bf16-v1-test", fetch }).fetchDynamicModels?.()) ?? [];
		const models = new Map(specs.map(spec => [spec.id, buildModel(spec)]));

		expect(calls).toMatchObject([{ url: "https://api.bf16.ai/v1/models", authorization: "Bearer sk-bf16-v1-test" }]);

		expect(models.get(AUTO_ROUTER_ROW.id)).toMatchObject({
			name: "Smart Router (Balanced)",
			input: ["text", "image"],
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 131072,
			pricingStatus: "variable",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});

		expect(models.get(DEEPSEEK_ROW.id)).toMatchObject({
			name: "DeepSeek V4.1 Flash 1214 (Uncensored)",
			input: ["text", "image"],
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 0.0765, output: 0.342, cacheRead: 0.03, cacheWrite: 0 },
		});

		expect(models.get(DEEPSEEK_FAST_ROW.id)).toMatchObject({
			name: "DeepSeek V4.1 Flash 1214 Fast (Uncensored)",
			input: ["text", "image"],
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 0.108, output: 0.405, cacheRead: 0.05, cacheWrite: 0 },
		});

		expect(models.get(GLM_FLAGSHIP_ROW.id)).toMatchObject({
			name: "GLM-5.3 Flagship (Uncensored)",
			input: ["text"],
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: expect.closeTo(1.35, 8), output: expect.closeTo(4.2, 8), cacheRead: 0.25, cacheWrite: 0 },
		});

		expect(models.get(GLM_54_ROW.id)).toMatchObject({
			name: "GLM-5.4 (Uncensored)",
			input: ["text", "image"],
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 2, output: 4.4, cacheRead: 0.28, cacheWrite: 0 },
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

	test("keeps an explicit live reasoning false over the seed's reasoning and effort ladder", async () => {
		const { fetch } = listFetch([{ ...DEEPSEEK_ROW, supports_reasoning: false }, { id: KIMI_ROW.id }]);
		await withTempDir(async dir => {
			const options = bf16ModelManagerOptions({ apiKey: "test-key", fetch });
			const { models } = await resolveProviderModels(
				{ ...options, cacheDbPath: path.join(dir, "models.db") },
				"online",
			);
			const deepseek = models.find(model => model.id === DEEPSEEK_ROW.id);
			expect(deepseek?.reasoning).toBe(false);
			expect(deepseek?.thinking).toBeUndefined();
			expect(models.find(model => model.id === KIMI_ROW.id)?.reasoning).toBe(true);
		});
	});

	test("ignores negative prices per leg, preserves zero, and honors the fallback unit", async () => {
		const { fetch } = listFetch([
			{
				...DEEPSEEK_ROW,
				bf16: { pricing_usd_per_1m: { input: "-1", output: -1, cached_input: "0" } },
				pricing: { prompt: "0.0000005", completion: "-1", input_cache_read: "0.0000001" },
			},
			{
				...GLM_FLAGSHIP_ROW,
				pricing: { unit: "per_million_tokens", prompt: "0", completion: "3.5" },
			},
		]);
		const specs = (await bf16ModelManagerOptions({ apiKey: "test-key", fetch }).fetchDynamicModels?.()) ?? [];
		const models = new Map(specs.map(spec => [spec.id, buildModel(spec)]));

		expect(models.get(DEEPSEEK_ROW.id)?.cost).toEqual({ input: 0.5, output: 0.342, cacheRead: 0, cacheWrite: 0 });
		expect(models.get(GLM_FLAGSHIP_ROW.id)?.cost).toEqual({ input: 0, output: 3.5, cacheRead: 0.25, cacheWrite: 0 });
	});

	test("isolates authenticated rosters by key and returns the exact seed with no key", async () => {
		const { fetch, calls } = listFetch([DEEPSEEK_ROW]);
		await withTempDir(async dir => {
			const cacheDbPath = path.join(dir, "models.db");
			const configured = bf16ModelManagerOptions({ apiKey: "test-key", fetch });
			const live = await resolveProviderModels({ ...configured, cacheDbPath }, "online");
			expect(live.models.map(model => model.id)).toEqual([DEEPSEEK_ROW.id]);

			const other = listFetch([KIMI_ROW]);
			const otherKey = bf16ModelManagerOptions({ apiKey: "other-test-key", fetch: other.fetch });
			const otherLive = await resolveProviderModels({ ...otherKey, cacheDbPath }, "online-if-uncached");
			expect(otherLive.models.map(model => model.id)).toEqual([KIMI_ROW.id]);

			const noKey = bf16ModelManagerOptions({ fetch });
			const result = await resolveProviderModels({ ...noKey, cacheDbPath }, "online");
			expect(result.models.map(model => model.id).sort()).toEqual(SEED_IDS);
			expect(result.source).toBe("bundled");
			expect(calls).toHaveLength(1);
		});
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

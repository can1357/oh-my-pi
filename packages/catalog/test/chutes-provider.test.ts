import { describe, expect, test } from "bun:test";
import { createModelManager } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { chutesModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";
import { retainModelCacheConnection } from "@oh-my-pi/pi-catalog/model-cache";

// Mirrors live `llm.chutes.ai/v1/models` rows; `chutes-test/` ids are never bundled.
const FULL_ROW = {
	id: "chutes-test/Full",
	pricing: { prompt: 0.44, completion: 1.32, input_cache_read: 0.044 },
	context_length: 1048576,
	max_output_length: 131072,
	input_modalities: ["text", "image"],
	supported_features: ["json_mode", "tools", "reasoning"],
};
const TOOLS_ONLY = { supported_features: ["tools"], input_modalities: ["text"] };
const FULL_COST = { input: 0.44, output: 1.32, cacheRead: 0.044, cacheWrite: 0 };

describe("Chutes provider discovery", () => {
	test("a live row drops bundled reasoning and vision, fresh and from cache", async () => {
		const bundled = getBundledModels("chutes").find(model => model.reasoning && model.input.includes("image"))!;
		expect(bundled.thinking).toBeDefined();
		const { fetch } = listFetch([{ ...FULL_ROW, ...TOOLS_ONLY, id: bundled.id }]);
		using _cache = retainModelCacheConnection(":memory:");
		const options = {
			...chutesModelManagerOptions({ apiKey: "k", fetch }),
			cacheDbPath: ":memory:",
		};
		for (const strategy of ["online", "offline"] as const) {
			const { models } = await createModelManager(options).refresh(strategy);
			const model = models.find(entry => entry.id === bundled.id);
			expect(model).toMatchObject({ reasoning: false, input: ["text"] });
			expect(model?.thinking).toBeUndefined();
		}
	});

	test("maps catalog metadata, missing features, and bare rows", async () => {
		const { supported_features: _features, ...noFeatures } = FULL_ROW;
		const { fetch, calls } = listFetch([
			FULL_ROW,
			{ ...FULL_ROW, ...TOOLS_ONLY, id: "chutes-test/Tools" },
			{ ...noFeatures, id: "chutes-test/NoFeatures" },
			{ id: "chutes-test/Bare", owned_by: "chutes", chute_id: "00000000-0000-0000-0000-000000000000" },
		]);
		const models = await discoverById(chutesModelManagerOptions({ apiKey: "cpk_test", fetch }));

		expect(calls[0]).toMatchObject({ url: "https://llm.chutes.ai/v1/models", authorization: "Bearer cpk_test" });
		expect(models.get("chutes-test/Full")).toMatchObject({
			provider: "chutes",
			api: "openai-completions",
			baseUrl: "https://llm.chutes.ai/v1",
			reasoning: true,
			supportsTools: true,
			input: ["text", "image"],
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: FULL_COST,
		});
		// No reasoning feature → no effort ladder.
		const tools = models.get("chutes-test/Tools");
		expect(tools).toMatchObject({ reasoning: false, supportsTools: true, input: ["text"] });
		expect(tools?.thinking).toBeUndefined();
		// A missing feature list keeps the row's other live metadata.
		expect(models.get("chutes-test/NoFeatures")).toMatchObject({
			input: ["text", "image"],
			maxTokens: 131072,
			cost: FULL_COST,
		});
		// A metadata-less unbundled row invents no capabilities.
		const bare = models.get("chutes-test/Bare");
		expect(bare).toMatchObject({ input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
		expect(bare?.reasoning).toBeUndefined();
		expect(bare?.thinking).toBeUndefined();
	});
});

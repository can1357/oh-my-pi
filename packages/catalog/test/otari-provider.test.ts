import { describe, expect, test } from "bun:test";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { otariModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";
import { retainModelCacheConnection } from "@oh-my-pi/pi-catalog/model-cache";

const BASE_URL = "https://api.otari.ai/api/v1";
// Otari's `/models` serves OpenRouter-style metadata where it has models.dev data, bare id + pricing otherwise.
const HAIKU = {
	id: "anthropic/claude-haiku-4.5",
	supported_parameters: ["tools", "reasoning"],
	architecture: { input_modalities: ["text", "image", "pdf"], output_modalities: ["text"] },
	context_window: 200000,
	max_output_tokens: 64000,
	pricing: {
		input_price_per_million: 1,
		output_price_per_million: 5,
		cache_read_price_per_million: 0.1,
		cache_write_price_per_million: 1.25,
	},
};
const MISTRAL = {
	id: "mistralai/mistral-medium-3",
	pricing: { input_price_per_million: 1.5, output_price_per_million: 7.5 },
};

describe("Otari discovery", () => {
	test("maps the live roster and drops rows that cannot answer a chat completion", async () => {
		const { fetch, calls } = listFetch([
			HAIKU,
			MISTRAL,
			// Metadata says it writes no text.
			{
				id: "google/gemini-2.5-flash-preview-tts",
				architecture: { input_modalities: ["text"], output_modalities: ["audio"] },
			},
			// No metadata: KDL exclusion patterns, including model names behind the `<upstream>/` prefix.
			{ id: "alibaba/qwen3-embedding-4b" },
			{ id: "baai/bge-m3" },
			// No metadata, but a chat model: kept.
			{ id: "openai/gpt-5.1-codex" },
		]);
		const models = await discoverById(otariModelManagerOptions({ apiKey: "otari-test-key", fetch }));

		expect(calls).toMatchObject([{ url: `${BASE_URL}/models`, authorization: "Bearer otari-test-key" }]);
		expect([...models.keys()].sort()).toEqual([
			"anthropic/claude-haiku-4.5",
			"mistralai/mistral-medium-3",
			"openai/gpt-5.1-codex",
		]);
		expect(models.get(HAIKU.id)).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 200000,
			maxTokens: 64000,
			cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
		});
		// No models.dev metadata: text-only, non-reasoning, unknown limits.
		expect(models.get(MISTRAL.id)).toMatchObject({
			reasoning: false,
			input: ["text"],
			contextWindow: null,
			maxTokens: null,
			cost: { input: 1.5, output: 7.5, cacheRead: 0, cacheWrite: 0 },
		});
	});

	test("a region stored at login wins the discovery endpoint and sends only the key", async () => {
		const eu = "https://eu.api.otari.ai/api/v1";
		const { fetch, calls } = listFetch([HAIKU]);
		const apiKey = JSON.stringify({ token: "otari-eu-key", baseUrl: eu });
		const models = await otariModelManagerOptions({ apiKey, baseUrl: BASE_URL, fetch }).fetchDynamicModels?.();
		expect(calls).toMatchObject([{ url: `${eu}/models`, authorization: "Bearer otari-eu-key" }]);
		expect(models?.[0]?.baseUrl).toBe(eu);
	});

	test("a second workspace key never reads the first workspace's cached roster", async () => {
		using _cache = retainModelCacheConnection(":memory:");
		const cacheDbPath = ":memory:";
		const a = await resolveProviderModels(
			{ ...otariModelManagerOptions({ apiKey: "key-a", fetch: listFetch([HAIKU]).fetch }), cacheDbPath },
			"online",
		);
		expect(a.models.map(model => model.id)).toEqual([HAIKU.id]);

		// Within A's TTL, B's normal startup must still fetch its own roster.
		const { fetch, calls } = listFetch([{ id: MISTRAL.id }]);
		const b = await resolveProviderModels(
			{ ...otariModelManagerOptions({ apiKey: "key-b", fetch }), cacheDbPath },
			"online-if-uncached",
		);
		expect(calls).toMatchObject([{ url: `${BASE_URL}/models`, authorization: "Bearer key-b" }]);
		expect(b.models.map(model => model.id)).toEqual([MISTRAL.id]);
	});
});

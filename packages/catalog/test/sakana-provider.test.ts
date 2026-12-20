import { describe, expect, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER, PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { sakanaModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch, restoreEnvAfterEach, spec } from "./helpers/ucatalog2";
import { retainModelCacheConnection } from "@oh-my-pi/pi-catalog/model-cache";

restoreEnvAfterEach("SAKANA_API_KEY", "FUGU_API_KEY", "SAKANA_BASE_URL", "FUGU_BASE_URL");

const FUGU_IDS = ["fugu", "fugu-ultra", "fugu-ultra-20260615"];
const FUGU_SURFACE = { reasoning: true, compat: { includeEncryptedReasoning: false } };

describe("Sakana AI provider support", () => {
	test("registers env fallbacks, descriptor, default model, bundled Fugu models, and login provider", () => {
		delete Bun.env.SAKANA_API_KEY;
		Bun.env.FUGU_API_KEY = "fugu-test-key";
		expect(getEnvApiKey("sakana")).toBe("fugu-test-key");
		Bun.env.SAKANA_API_KEY = "sakana-test-key";
		expect(getEnvApiKey("sakana")).toBe("sakana-test-key");

		expect(PROVIDER_DESCRIPTORS.find(item => item.providerId === "sakana")).toMatchObject({
			defaultModel: "fugu",
			catalogDiscovery: { envVars: ["SAKANA_API_KEY", "FUGU_API_KEY"] },
			dynamicModelsAuthoritative: true,
		});
		expect(DEFAULT_MODEL_PER_PROVIDER.sakana).toBe("fugu");
		expect(seedModels("sakana").map(model => model.id)).toEqual(FUGU_IDS);
		const bundled = getBundledModels("sakana");
		expect(bundled.map(model => model.id).sort()).toEqual(FUGU_IDS);
		for (const model of bundled) {
			expect(model).toMatchObject({
				...FUGU_SURFACE,
				api: "openai-responses",
				contextWindow: 1_000_000,
				thinking: { efforts: [Effort.High, Effort.Max] },
				compat: { streamIdleTimeoutMs: 0 },
			});
			expect(model.thinking?.effortMap).toBeUndefined();
		}
		expect(getOAuthProviders().find(item => item.id === "sakana")?.name).toBe("Sakana AI");
	});

	test("discovers models with the FUGU_BASE_URL alias and curated Fugu metadata", async () => {
		delete Bun.env.SAKANA_BASE_URL;
		Bun.env.FUGU_BASE_URL = "https://gateway.sakana.test";
		const { fetch, calls } = listFetch([{ id: "fugu" }, { id: "fugu-ultra" }, { id: "fugu-next" }]);
		const options = sakanaModelManagerOptions({ apiKey: "sakana-key", fetch });
		expect(options.dynamicModelsAuthoritative).toBe(true);
		const models = await options.fetchDynamicModels?.();

		expect(calls).toMatchObject([
			{ url: "https://gateway.sakana.test/v1/models", authorization: "Bearer sakana-key" },
		]);
		expect(models?.map(model => model.id)).toEqual(["fugu", "fugu-next", "fugu-ultra"]);
		const next = models?.find(model => model.id === "fugu-next");
		expect(next).toMatchObject({ ...FUGU_SURFACE, thinking: { efforts: [Effort.High, Effort.Max] } });
		expect(next?.thinking?.effortMap).toBeUndefined();
	});

	test("prefers explicit model-manager base URL over environment aliases", async () => {
		Bun.env.SAKANA_BASE_URL = "https://env.sakana.test";
		const { fetch, calls } = listFetch([{ id: "fugu" }]);
		await sakanaModelManagerOptions({
			apiKey: "k",
			baseUrl: "https://config.sakana.test/api",
			fetch,
		}).fetchDynamicModels?.();
		expect(calls[0]?.url).toBe("https://config.sakana.test/api/v1/models");
	});

	test("drops stale cached Fugu rows when bundled context metadata changes", async () => {
		const stale = spec("openai-responses", "sakana", "fugu", {
			baseUrl: "https://api.sakana.ai/v1",
			reasoning: true,
			contextWindow: 272_000,
		});
		using _cache = retainModelCacheConnection(":memory:");
		const cacheDbPath = ":memory:";
		const seedCache = {
			providerId: "sakana",
			staticModels: [stale],
			fetchDynamicModels: async () => [stale],
			cacheDbPath,
		};
		await resolveProviderModels({ ...seedCache, dynamicModelsAuthoritative: true }, "online");

		const unavailable = sakanaModelManagerOptions({
			apiKey: "k",
			fetch: async () => new Response(null, { status: 503 }),
		});
		const offline = await resolveProviderModels(
			{ ...unavailable, staticModels: [{ ...stale, contextWindow: 1_000_000 }], cacheDbPath },
			"offline",
		);
		expect(offline.models.find(model => model.id === "fugu")?.contextWindow).toBe(1_000_000);
	});
});

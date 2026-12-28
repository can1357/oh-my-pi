import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import {
	DEFAULT_MODEL_PER_PROVIDER,
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	mapModelsDevToModels,
	modelsDevCatalogFallback,
	PROVIDER_DESCRIPTORS,
} from "@oh-my-pi/pi-catalog/provider-models";
import { spec } from "./helpers/ucatalog2";
import { retainModelCacheConnection } from "@oh-my-pi/pi-catalog/model-cache";

const azureSpec = (id: string, overrides = {}) => spec("azure-openai-responses", "azure", id, overrides);

describe("azure catalog provider", () => {
	test("is catalog-only (no runtime discovery) with an env-var-backed default model", () => {
		// Mirrors Bedrock: bundled models + env auth, no model-manager factory.
		expect(PROVIDER_DESCRIPTORS.some(d => d.providerId === "azure")).toBe(false);
		expect(DEFAULT_MODEL_PER_PROVIDER.azure).toBe("gpt-5.5");
	});

	test("stencil.so descriptor keeps only OpenAI-family Responses models, baseUrl resolved at runtime", () => {
		const payload = {
			azure: {
				models: {
					"gpt-4o": { name: "GPT-4o", tool_call: true, limit: { context: 128000, output: 16384 } },
					o3: { name: "o3", tool_call: true, reasoning: true },
					// No tool_call → dropped.
					"gpt-3.5-turbo-instruct": { name: "GPT-3.5 Turbo Instruct", tool_call: false },
					// Foundry-hosted third party via per-model provider override → dropped.
					"claude-opus-4-5": {
						name: "Claude Opus 4.5",
						tool_call: true,
						provider: { npm: "@ai-sdk/anthropic", api: "https://x.services.ai.azure.com/anthropic/v1" },
					},
				},
			},
		};
		const azure = mapModelsDevToModels(payload, MODELS_DEV_PROVIDER_DESCRIPTORS).filter(m => m.provider === "azure");
		expect(azure.map(model => model.id).sort()).toEqual(["gpt-4o", "o3"]);
		for (const model of azure) expect(model).toMatchObject({ api: "azure-openai-responses", baseUrl: "" });
	});

	test("discovers and caches Azure models with runtime-resolved endpoints", async () => {
		using _cache = retainModelCacheConnection(":memory:");
		const options = {
			providerId: "azure",
			staticModels: [],
			cacheDbPath: ":memory:",
			modelsDev: {
				...modelsDevCatalogFallback("azure")!,
				fetch: async () => ({ azure: { models: { "gpt-6.1-terra": { name: "Terra", tool_call: true } } } }),
			},
		};
		for (const mode of ["online", "offline"] as const) {
			const { models } = await resolveProviderModels(options, mode);
			expect(models.map(model => [model.provider, model.id, model.baseUrl])).toEqual([
				["azure", "gpt-6.1-terra", ""],
			]);
		}
	});

	test("bundled-shape specs resolve Azure compat flags, effort vocabulary, and computer use", () => {
		// The deployment host is only known at request time: detection keys off the provider id.
		expect(resolveModelPolicy(azureSpec("gpt-5")).compat).toMatchObject({
			strictResponsesPairing: true,
			supportsStrictMode: true,
			supportsDeveloperRole: true,
		});
		const o3 = buildModel(azureSpec("o3", { reasoning: true }));
		expect(o3.thinking?.mode).toBe("effort");
		expect(o3.thinking?.efforts).toContain(Effort.XHigh);

		const base = azureSpec("gpt-5.4", { reasoning: true, input: ["text", "image"] });
		expect(buildModel(base).supportsComputerUse).toBe(true);
		expect(buildModel({ ...base, id: "gpt-5.3" }).supportsComputerUse).toBe(false);
		expect(buildModel({ ...base, supportsComputerUse: false }).supportsComputerUse).toBe(false);
		expect(buildModel({ ...base, id: "deployment-alias", requestModelId: "gpt-5.4" }).supportsComputerUse).toBe(true);
	});
});

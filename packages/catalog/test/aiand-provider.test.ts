import { describe, expect, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER, PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { aiandModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch, restoreEnvAfterEach } from "./helpers/ucatalog2";

restoreEnvAfterEach("AIAND_API_KEY", "AIAND_BASE_URL");

describe("ai& provider support", () => {
	test("registers env key, descriptor, default model, bundled seed, and login provider", () => {
		Bun.env.AIAND_API_KEY = "aiand-test-key";
		expect(getEnvApiKey("aiand")).toBe("aiand-test-key");
		expect(PROVIDER_DESCRIPTORS.find(item => item.providerId === "aiand")).toMatchObject({
			defaultModel: "moonshotai/kimi-k3",
			dynamicModelsAuthoritative: true,
		});
		expect(DEFAULT_MODEL_PER_PROVIDER.aiand).toBe("moonshotai/kimi-k3");
		const bundled = getBundledModels("aiand");
		expect(bundled.some(model => model.id === "moonshotai/kimi-k3")).toBe(true);
		for (const model of bundled) {
			expect(model).toMatchObject({ api: "openai-completions", baseUrl: "https://api.aiand.com/v1" });
		}
		expect(getOAuthProviders().find(item => item.id === "aiand")?.name).toBe("ai&");
	});

	test("maps /v1/models metadata: context, capabilities, efforts, and USD-only pricing", async () => {
		delete Bun.env.AIAND_BASE_URL;
		const { fetch, calls } = listFetch([
			{
				id: "openai/gpt-oss-120b",
				name: "GPT OSS 120B",
				description: "Open GPT reasoning model for self-hosted agents",
				context_window: 131072,
				capabilities: ["reasoning", "tool_calling"],
				reasoning_efforts: ["low", "medium", "high"],
				reasoning_effort_default: "medium",
				currency: "usd",
				input_per_1m: "0.150000",
				output_per_1m: "0.600000",
			},
			{ id: "google/gemma-4-31b-it", capabilities: ["tool_calling", "vision", "video"], reasoning_efforts: null },
			// Non-USD pricing must not corrupt USD cost accounting.
			{ id: "zai-org/glm-5.2", currency: "jpy", input_per_1m: "150.000000", output_per_1m: "600.000000" },
		]);
		const options = aiandModelManagerOptions({ apiKey: "aiand-key", fetch });
		expect(options.dynamicModelsAuthoritative).toBe(true);
		const models = await discoverById(options);

		expect(calls).toMatchObject([{ url: "https://api.aiand.com/v1/models", authorization: "Bearer aiand-key" }]);
		expect(models.get("openai/gpt-oss-120b")).toMatchObject({
			name: "GPT OSS 120B",
			description: "Open GPT reasoning model for self-hosted agents",
			reasoning: true,
			thinking: { efforts: [Effort.Low, Effort.Medium, Effort.High], defaultLevel: Effort.Medium },
			contextWindow: 131072,
			cost: { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0 },
			input: ["text"],
		});
		expect(models.get("google/gemma-4-31b-it")).toMatchObject({ reasoning: false, input: ["text", "image"] });
		expect(models.get("google/gemma-4-31b-it")?.thinking).toBeUndefined();
		expect(models.get("zai-org/glm-5.2")?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	test("prefers explicit base URL over AIAND_BASE_URL and appends /v1", async () => {
		Bun.env.AIAND_BASE_URL = "https://env.aiand.test";
		const { fetch, calls } = listFetch([{ id: "openai/gpt-oss-120b" }]);
		await aiandModelManagerOptions({
			apiKey: "k",
			baseUrl: "https://config.aiand.test/",
			fetch,
		}).fetchDynamicModels?.();
		expect(calls[0]?.url).toBe("https://config.aiand.test/v1/models");
	});
});

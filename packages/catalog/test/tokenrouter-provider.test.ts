import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { tokenRouterModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch, withTempDir } from "./helpers/ucatalog2";

const BASE_URL = "https://api.tokenrouter.com/v1";

describe("TokenRouter provider support", () => {
	test("discovers only openai-completions models with Bearer auth and merges bundled metadata", async () => {
		const { fetch, calls } = listFetch([
			{ id: "openai/gpt-6-sol", object: "model", supported_endpoint_types: ["openai", "openai-response"] },
			{ id: "deepseek/deepseek-v4-pro", object: "model", supported_endpoint_types: ["openai"] },
			{ id: "proxy/plain-model", object: "model" },
			{ id: "openai/gpt-5.3-codex", object: "model", supported_endpoint_types: ["openai-response"] },
			{ id: "anthropic/claude-opus-5.5", object: "model", supported_endpoint_types: ["anthropic"] },
			{ id: "kling-3.0-turbo", object: "model", supported_endpoint_types: ["video-generation"] },
		]);

		await withTempDir(async tempDir => {
			const { models } = await resolveProviderModels(
				{
					...tokenRouterModelManagerOptions({ apiKey: "tr-test-key", fetch }),
					cacheDbPath: path.join(tempDir, "models.db"),
				},
				"online",
			);

			expect(calls).toEqual([
				{ url: `${BASE_URL}/models`, init: calls[0]?.init, authorization: "Bearer tr-test-key" },
			]);
			expect(models.map(model => model.id)).toEqual([
				"deepseek/deepseek-v4-pro",
				"openai/gpt-6-sol",
				"proxy/plain-model",
			]);
			expect(models.every(model => model.api === "openai-completions")).toBe(true);
			expect(models.every(model => model.baseUrl === BASE_URL)).toBe(true);

			const bundled = getBundledModels("tokenrouter").find(model => model.id === "openai/gpt-6-sol");
			const discovered = models.find(model => model.id === "openai/gpt-6-sol");
			expect(bundled).toBeDefined();
			expect(discovered?.name).toBe(bundled?.name);
			expect(discovered?.cost).toEqual(bundled?.cost);
			expect(discovered?.contextWindow).toBe(bundled?.contextWindow);
			expect(discovered?.maxTokens).toBe(bundled?.maxTokens);
		});
	});

	test("does not fetch /v1/models without an API key", async () => {
		const { fetch, calls } = listFetch([
			{ id: "openai/gpt-6-sol", object: "model", supported_endpoint_types: ["openai"] },
		]);
		const options = tokenRouterModelManagerOptions({ fetch });
		expect(options.fetchDynamicModels).toBeUndefined();

		await withTempDir(async tempDir => {
			await resolveProviderModels({ ...options, cacheDbPath: path.join(tempDir, "models.db") }, "online");
			expect(calls).toEqual([]);
		});
	});
});

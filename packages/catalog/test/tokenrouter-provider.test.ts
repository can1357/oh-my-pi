import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { isCredentialScopedModelCacheProvider } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { tokenRouterModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { jsonFetch, withTempDir } from "./helpers/ucatalog2";

const BASE_URL = "https://api.tokenrouter.com/v1";
const PRICING_URL = "https://api.tokenrouter.com/api/pricing";

const PRICING_PAYLOAD = {
	success: true,
	data: [
		{
			model_name: "openai/gpt-6-sol",
			quota_type: 0,
			model_ratio: 1,
			completion_ratio: 5,
			cache_ratio: 0.1,
			create_cache_ratio: 1.25,
		},
		{
			model_name: "deepseek/deepseek-v4-pro",
			quota_type: 0,
			model_ratio: 0.66,
			completion_ratio: 3,
			cache_ratio: 0.03333333333333333,
		},
		{
			model_name: "deepseek/deepseek-v4.1-flash-1214-free",
			quota_type: 0,
			model_ratio: 0,
			completion_ratio: 1,
		},
	],
};

function tokenRouterStub(models: readonly unknown[], pricing: unknown = PRICING_PAYLOAD) {
	return jsonFetch(url => (url === PRICING_URL ? pricing : { object: "list", success: true, data: models }));
}

describe("TokenRouter provider support", () => {
	test("filters out image, video, and unlabelled rows and applies real TokenRouter pricing", async () => {
		const { fetch, calls } = tokenRouterStub([
			{
				id: "openai/gpt-6-sol",
				object: "model",
				supported_endpoint_types: ["openai", "openai-response"],
				tags: "Text",
			},
			{ id: "deepseek/deepseek-v4-pro", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
			{
				id: "deepseek/deepseek-v4.1-flash-1214-free",
				object: "model",
				supported_endpoint_types: ["openai"],
				tags: "\bText",
			},
			{ id: "qwen/qwen3.5-vl", object: "model", supported_endpoint_types: ["openai"], tags: "Text,Image" },
			{ id: "microsoft/mai-image-2.7-flash", object: "model", supported_endpoint_types: ["openai"], tags: "Image" },
			{ id: "openai/gpt-5-image-mini", object: "model", supported_endpoint_types: ["openai"], tags: " Image" },
			{ id: "dreamina-seedance-2-0-eva", object: "model", supported_endpoint_types: ["openai"], tags: "Video" },
			{ id: "anthropic/claude-opus-5-6-os", object: "model", supported_endpoint_types: ["openai"], tags: "" },
			{ id: "missing/tags-model", object: "model", supported_endpoint_types: ["openai"] },
			{ id: "missing/endpoints-model", object: "model", tags: "Text" },
			{ id: "malformed/endpoints-model", object: "model", supported_endpoint_types: "openai", tags: "Text" },
			{ id: "openai/gpt-5.3-codex", object: "model", supported_endpoint_types: ["openai-response"], tags: "Text" },
			{ id: "anthropic/claude-opus-5.5", object: "model", supported_endpoint_types: ["anthropic"], tags: "Text" },
		]);

		await withTempDir(async tempDir => {
			const { models } = await resolveProviderModels(
				{
					...tokenRouterModelManagerOptions({ apiKey: "tr-test-key", fetch }),
					cacheDbPath: path.join(tempDir, "models.db"),
				},
				"online",
			);

			expect(calls.map(call => ({ url: call.url, authorization: call.authorization }))).toEqual([
				{ url: `${BASE_URL}/models`, authorization: "Bearer tr-test-key" },
				{ url: PRICING_URL, authorization: null },
			]);
			expect(models.map(model => model.id)).toEqual([
				"openai/gpt-6-sol",
				"deepseek/deepseek-v4-pro",
				"deepseek/deepseek-v4.1-flash-1214-free",
				"qwen/qwen3.5-vl",
			]);
			expect(models.every(model => model.api === "openai-completions")).toBe(true);
			expect(models.every(model => model.baseUrl === BASE_URL)).toBe(true);

			const deepseek = models.find(model => model.id === "deepseek/deepseek-v4-pro");
			expect(deepseek?.cost).toEqual({ input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 });

			const free = models.find(model => model.id === "deepseek/deepseek-v4.1-flash-1214-free");
			expect(free?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

			const bundled = getBundledModels("tokenrouter").find(model => model.id === "openai/gpt-6-sol");
			const sol = models.find(model => model.id === "openai/gpt-6-sol");
			expect(bundled).toBeDefined();
			expect(sol?.name).toBe(bundled?.name);
			expect(sol?.cost).toEqual({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
			expect(sol?.contextWindow).toBe(bundled?.contextWindow);
			expect(sol?.maxTokens).toBe(bundled?.maxTokens);
		});
	});

	test("isolates cached rosters per API key when switching between disjoint allowlists", async () => {
		expect(isCredentialScopedModelCacheProvider("tokenrouter")).toBe(true);

		await withTempDir(async tempDir => {
			const cacheDbPath = path.join(tempDir, "shared.db");
			const keyA = tokenRouterStub([
				{ id: "deepseek/deepseek-v4-pro", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
			]);
			const first = await resolveProviderModels(
				{ ...tokenRouterModelManagerOptions({ apiKey: "tr-key-a", fetch: keyA.fetch }), cacheDbPath },
				"online",
			);
			expect(first.models.map(model => model.id)).toEqual(["deepseek/deepseek-v4-pro"]);

			const keyB = tokenRouterStub([
				{ id: "openai/gpt-6-sol", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
			]);
			const second = await resolveProviderModels(
				{ ...tokenRouterModelManagerOptions({ apiKey: "tr-key-b", fetch: keyB.fetch }), cacheDbPath },
				"online-if-uncached",
			);
			expect(keyB.calls.map(call => ({ url: call.url, authorization: call.authorization }))).toEqual([
				{ url: `${BASE_URL}/models`, authorization: "Bearer tr-key-b" },
				{ url: PRICING_URL, authorization: null },
			]);
			expect(second.models.map(model => model.id)).toEqual(["openai/gpt-6-sol"]);
		});
	});

	test("applies group_ratio from /api/pricing when it differs from 1", async () => {
		const { fetch } = tokenRouterStub(
			[
				{ id: "deepseek/deepseek-v4-pro", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
				{ id: "vip/only-model", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
			],
			{
				success: true,
				group_ratio: { default: 0.5, vip: 1.5 },
				data: [
					{
						model_name: "deepseek/deepseek-v4-pro",
						quota_type: 0,
						model_ratio: 0.66,
						completion_ratio: 3,
						cache_ratio: 0.1,
						enable_groups: ["default", "vip"],
					},
					{
						model_name: "vip/only-model",
						quota_type: 0,
						model_ratio: 1,
						completion_ratio: 2,
						enable_groups: ["vip"],
					},
				],
			},
		);

		await withTempDir(async tempDir => {
			const { models } = await resolveProviderModels(
				{
					...tokenRouterModelManagerOptions({ apiKey: "tr-group-key", fetch }),
					cacheDbPath: path.join(tempDir, "models.db"),
				},
				"online",
			);
			expect(models.find(model => model.id === "deepseek/deepseek-v4-pro")?.cost).toEqual({
				input: 0.66,
				output: 1.98,
				cacheRead: 0.066,
				cacheWrite: 0,
			});
			expect(models.find(model => model.id === "vip/only-model")?.cost).toEqual({
				input: 3,
				output: 6,
				cacheRead: 0,
				cacheWrite: 0,
			});
		});
	});

	test.each(["http-500", "network-error"] as const)(
		"still discovers models and preserves bundled costs when /api/pricing fails (%s)",
		async failureMode => {
			const { fetch } = jsonFetch(url => {
				if (url === PRICING_URL) {
					if (failureMode === "network-error") throw new Error("pricing unreachable");
					return new Response("upstream error", { status: 500 });
				}
				return {
					object: "list",
					success: true,
					data: [
						{ id: "openai/gpt-6-sol", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
						{
							id: "deepseek/deepseek-v4-pro",
							object: "model",
							supported_endpoint_types: ["openai"],
							tags: "Text",
						},
					],
				};
			});

			await withTempDir(async tempDir => {
				const { models } = await resolveProviderModels(
					{
						...tokenRouterModelManagerOptions({ apiKey: "tr-fallback-key", fetch }),
						cacheDbPath: path.join(tempDir, "models.db"),
					},
					"online",
				);
				expect(models.map(model => model.id)).toEqual(["openai/gpt-6-sol", "deepseek/deepseek-v4-pro"]);
				expect(models.find(model => model.id === "openai/gpt-6-sol")?.cost).toEqual({
					input: 2,
					output: 10,
					cacheRead: 0.2,
					cacheWrite: 2.5,
				});
			});
		},
	);

	test("does not fetch /v1/models without an API key", async () => {
		const { fetch, calls } = tokenRouterStub([
			{ id: "openai/gpt-6-sol", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
		]);
		const options = tokenRouterModelManagerOptions({ fetch });
		expect(options.fetchDynamicModels).toBeUndefined();

		await withTempDir(async tempDir => {
			await resolveProviderModels({ ...options, cacheDbPath: path.join(tempDir, "models.db") }, "online");
			expect(calls).toEqual([]);
		});
	});
});

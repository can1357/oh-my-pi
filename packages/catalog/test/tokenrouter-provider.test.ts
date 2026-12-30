import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { calculateCost, getBundledModels } from "@oh-my-pi/pi-catalog/models";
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
			{
				id: "google/gemini-nano-banana-3",
				object: "model",
				supported_endpoint_types: ["openai"],
				tags: "Text,Image",
			},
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
			expect(deepseek?.cost).toEqual({ input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 1.65 });

			const free = models.find(model => model.id === "deepseek/deepseek-v4.1-flash-1214-free");
			expect(free?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

			const bundled = getBundledModels("tokenrouter").find(model => model.id === "openai/gpt-6-sol");
			const sol = models.find(model => model.id === "openai/gpt-6-sol");
			expect(bundled).toBeDefined();
			expect(sol?.name).toBe(bundled?.name);
			expect(sol?.cost).toEqual({
				input: 2,
				output: 10,
				cacheRead: 0.2,
				cacheWrite: 2.5,
				longContext: {
					inputThreshold: 272_000,
					input: 4,
					output: 15,
					cacheRead: 0.4,
					cacheWrite: 5,
				},
			});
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
				cacheWrite: 0.825,
			});
			expect(models.find(model => model.id === "vip/only-model")?.cost).toEqual({
				input: 3,
				output: 6,
				cacheRead: 3,
				cacheWrite: 3.75,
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
					longContext: {
						inputThreshold: 272_000,
						input: 4,
						output: 15,
						cacheRead: 0.4,
						cacheWrite: 5,
					},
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

	test("gives unbundled models canonical metadata and lets live context_length win with maxTokens clamping", async () => {
		const { fetch } = tokenRouterStub(
			[
				{ id: "openai/gpt-5.4", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
				{
					id: "anthropic/claude-sonnet-4.5",
					object: "model",
					supported_endpoint_types: ["openai"],
					tags: "Text",
					context_length: 32_000,
				},
				{
					id: "openai/gpt-6-sol",
					object: "model",
					supported_endpoint_types: ["openai"],
					tags: "Text",
					context_length: 64_000,
				},
			],
			{ success: true, data: [] },
		);

		await withTempDir(async tempDir => {
			const { models } = await resolveProviderModels(
				{
					...tokenRouterModelManagerOptions({ apiKey: "tr-meta-key", fetch }),
					cacheDbPath: path.join(tempDir, "models.db"),
				},
				"online",
			);

			const gpt54 = models.find(model => model.id === "openai/gpt-5.4");
			expect(gpt54?.contextWindow).toBeGreaterThan(0);
			expect(gpt54?.maxTokens).toBeGreaterThan(0);
			expect(gpt54?.input).toContain("image");
			expect(gpt54?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

			const sonnet = models.find(model => model.id === "anthropic/claude-sonnet-4.5");
			expect(sonnet?.contextWindow).toBe(32_000);
			expect(sonnet?.maxTokens).toBe(32_000);
			expect(sonnet?.input).toContain("image");

			const sol = models.find(model => model.id === "openai/gpt-6-sol");
			expect(sol?.contextWindow).toBe(64_000);
			expect(sol?.maxTokens).toBe(64_000);
		});
	});

	test("still returns the model list when /api/pricing stalls past the discovery timeout", async () => {
		let pricingAborted = false;
		const fetch: typeof globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === PRICING_URL) {
				const { promise, reject } = Promise.withResolvers<Response>();
				init?.signal?.addEventListener(
					"abort",
					() => {
						pricingAborted = true;
						reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
					},
					{ once: true },
				);
				return promise;
			}
			return Response.json({
				object: "list",
				success: true,
				data: [
					{ id: "openai/gpt-6-sol", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
					{ id: "deepseek/deepseek-v4-pro", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
				],
			});
		}) as typeof globalThis.fetch;

		await withTempDir(async tempDir => {
			const { models } = await resolveProviderModels(
				{
					...tokenRouterModelManagerOptions({ apiKey: "tr-timeout-key", fetch }),
					cacheDbPath: path.join(tempDir, "models.db"),
				},
				"online",
			);
			expect(pricingAborted).toBe(true);
			expect(models.map(model => model.id)).toEqual(["openai/gpt-6-sol", "deepseek/deepseek-v4-pro"]);
			expect(models.find(model => model.id === "openai/gpt-6-sol")?.cost.longContext?.inputThreshold).toBe(272_000);
		});
	}, 10_000);

	test("charges prompts above the tiered_pricing threshold at the long-context tier", async () => {
		const { fetch } = tokenRouterStub(
			[
				{ id: "openai/gpt-6-sol", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
				{ id: "qwen/qwen3.6-plus", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
			],
			{
				success: true,
				group_ratio: { default: 1 },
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
						model_name: "qwen/qwen3.6-plus",
						quota_type: 0,
						model_ratio: 0.138,
						completion_ratio: 5.981884057971014,
					},
				],
				tiered_pricing: {
					"openai/gpt-6-sol": {
						input: [
							{ minTokens: 0, maxTokens: 272_000, pricePerUnit: 2, ratio: 1 },
							{ minTokens: 272_000, maxTokens: null, pricePerUnit: 4, ratio: 2 },
						],
						output: [
							{ minTokens: 0, maxTokens: 272_000, pricePerUnit: 10, ratio: 5 },
							{ minTokens: 272_000, maxTokens: null, pricePerUnit: 15, ratio: 7.5 },
						],
						cache_read: [
							{ minTokens: 0, maxTokens: 272_000, pricePerUnit: 0.2, ratio: 0.1 },
							{ minTokens: 272_000, maxTokens: null, pricePerUnit: 0.4, ratio: 0.2 },
						],
						cache_write: [
							{ minTokens: 0, maxTokens: 272_000, pricePerUnit: 2.5, ratio: 1.25 },
							{ minTokens: 272_000, maxTokens: null, pricePerUnit: 5, ratio: 2.5 },
						],
					},
					"qwen/qwen3.6-plus": {
						input: [
							{ minTokens: 0, maxTokens: 256_000, pricePerUnit: 0.54, ratio: 0.26765 },
							{ minTokens: 256_000, maxTokens: null, pricePerUnit: 2.14, ratio: 1.0706 },
						],
						output: [
							{ minTokens: 0, maxTokens: 256_000, pricePerUnit: 3.21, ratio: 6 },
							{ minTokens: 256_000, maxTokens: null, pricePerUnit: 6.42, ratio: 12 },
						],
					},
				},
			},
		);

		await withTempDir(async tempDir => {
			const { models } = await resolveProviderModels(
				{
					...tokenRouterModelManagerOptions({ apiKey: "tr-tier-key", fetch }),
					cacheDbPath: path.join(tempDir, "models.db"),
				},
				"online",
			);

			const sol = models.find(model => model.id === "openai/gpt-6-sol");
			expect(sol).toBeDefined();

			const atThreshold = calculateCost(sol!, {
				input: 272_000,
				output: 10_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 282_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			});
			expect(atThreshold.input).toBeCloseTo(0.544, 6);
			expect(atThreshold.output).toBeCloseTo(0.1, 6);

			const aboveThreshold = calculateCost(sol!, {
				input: 272_001,
				output: 10_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 282_001,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			});
			expect(aboveThreshold.input).toBeCloseTo(1.088004, 6);
			expect(aboveThreshold.output).toBeCloseTo(0.15, 6);

			const longCost = calculateCost(sol!, {
				input: 500_000,
				output: 100_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 600_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			});
			expect(longCost.input).toBeCloseTo(2, 6);
			expect(longCost.output).toBeCloseTo(1.5, 6);

			const qwen = models.find(model => model.id === "qwen/qwen3.6-plus");
			expect(qwen?.cost.longContext).toEqual({
				inputThreshold: 256_000,
				input: 2.14,
				output: 6.42,
				cacheRead: 2.14,
				cacheWrite: 2.675,
			});
		});
	});

	test("defaults missing cache_ratio to 1.0 and create_cache_ratio to 1.25 on paid models", async () => {
		const { fetch } = tokenRouterStub(
			[
				{ id: "paid/no-cache-ratios", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
				{ id: "free/no-cache-ratios", object: "model", supported_endpoint_types: ["openai"], tags: "Text" },
			],
			{
				success: true,
				data: [
					{ model_name: "paid/no-cache-ratios", quota_type: 0, model_ratio: 1, completion_ratio: 3 },
					{ model_name: "free/no-cache-ratios", quota_type: 0, model_ratio: 0, completion_ratio: 1 },
				],
			},
		);

		await withTempDir(async tempDir => {
			const { models } = await resolveProviderModels(
				{
					...tokenRouterModelManagerOptions({ apiKey: "tr-cache-default-key", fetch }),
					cacheDbPath: path.join(tempDir, "models.db"),
				},
				"online",
			);

			expect(models.find(model => model.id === "paid/no-cache-ratios")?.cost).toEqual({
				input: 2,
				output: 6,
				cacheRead: 2,
				cacheWrite: 2.5,
			});
			expect(models.find(model => model.id === "free/no-cache-ratios")?.cost).toEqual({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
			});
		});
	});

	test("keeps free models free even when tiered_pricing contains non-zero tiers", async () => {
		const { fetch } = tokenRouterStub(
			[{ id: "free/with-tiered", object: "model", supported_endpoint_types: ["openai"], tags: "Text" }],
			{
				success: true,
				group_ratio: { default: 1 },
				data: [{ model_name: "free/with-tiered", quota_type: 0, model_ratio: 0, completion_ratio: 1 }],
				tiered_pricing: {
					"free/with-tiered": {
						input: [
							{ minTokens: 0, maxTokens: 200_000, pricePerUnit: 2, ratio: 1 },
							{ minTokens: 200_000, maxTokens: null, pricePerUnit: 4, ratio: 2 },
						],
						output: [
							{ minTokens: 0, maxTokens: 200_000, pricePerUnit: 10, ratio: 5 },
							{ minTokens: 200_000, maxTokens: null, pricePerUnit: 15, ratio: 7.5 },
						],
					},
				},
			},
		);

		await withTempDir(async tempDir => {
			const { models } = await resolveProviderModels(
				{
					...tokenRouterModelManagerOptions({ apiKey: "tr-free-tiered-key", fetch }),
					cacheDbPath: path.join(tempDir, "models.db"),
				},
				"online",
			);

			const free = models.find(model => model.id === "free/with-tiered");
			expect(free?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
			expect(free?.cost.longContext).toBeUndefined();
		});
	});

	test("applies non-unit group_ratio once to both base and tiered_pricing long-context rates", async () => {
		const { fetch } = tokenRouterStub(
			[{ id: "qwen/qwen3.6-plus", object: "model", supported_endpoint_types: ["openai"], tags: "Text" }],
			{
				success: true,
				group_ratio: { default: 0.5 },
				data: [
					{
						model_name: "qwen/qwen3.6-plus",
						quota_type: 0,
						model_ratio: 1,
						completion_ratio: 5,
						cache_ratio: 0.1,
						enable_groups: ["default"],
					},
				],
				tiered_pricing: {
					"qwen/qwen3.6-plus": {
						input: [
							{ minTokens: 0, maxTokens: 256_000, pricePerUnit: 2, ratio: 1 },
							{ minTokens: 256_000, maxTokens: null, pricePerUnit: 4, ratio: 2 },
						],
						output: [
							{ minTokens: 0, maxTokens: 256_000, pricePerUnit: 10, ratio: 5 },
							{ minTokens: 256_000, maxTokens: null, pricePerUnit: 15, ratio: 7.5 },
						],
						cache_read: [
							{ minTokens: 0, maxTokens: 256_000, pricePerUnit: 0.2, ratio: 0.1 },
							{ minTokens: 256_000, maxTokens: null, pricePerUnit: 0.4, ratio: 0.2 },
						],
					},
				},
			},
		);

		await withTempDir(async tempDir => {
			const { models } = await resolveProviderModels(
				{
					...tokenRouterModelManagerOptions({ apiKey: "tr-group-tiered-key", fetch }),
					cacheDbPath: path.join(tempDir, "models.db"),
				},
				"online",
			);

			expect(models.find(model => model.id === "qwen/qwen3.6-plus")?.cost).toEqual({
				input: 1,
				output: 5,
				cacheRead: 0.1,
				cacheWrite: 1.25,
				longContext: {
					inputThreshold: 256_000,
					input: 2,
					output: 7.5,
					cacheRead: 0.2,
					cacheWrite: 2.5,
				},
			});
		});
	});
});

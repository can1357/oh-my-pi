import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { carriesReasoning } from "@oh-my-pi/pi-catalog/compat/reasoning-carry";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import {
	aesotericModelManagerOptions,
	allowsUnauthenticatedCatalogDiscovery,
	isCatalogDescriptor,
	PROVIDER_DESCRIPTORS,
} from "@oh-my-pi/pi-catalog/provider-models";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

/** Row mirrors live `GET https://api.aesoteric.ai/v1/models` (2026-12-31). */
const DEEPSEEK_ROW = {
	id: "DeepSeek-V4.1-Flash-1214-aeso",
	object: "model",
	created: 1677610602,
	owned_by: "aesoteric",
	description:
		"Liberated reasoning model with tool calling and image input. Built on DeepSeek V4.1 Flash for coding agents and apps that need unrestricted answers.",
	pricing: {
		prompt: "0.00000032",
		input_cache_read: "0.000000008",
		completion: "0.00000131",
	},
	context_length: 1048576,
	max_completion_tokens: 1048576,
	architecture: {
		input_modalities: ["text", "image"],
		output_modalities: ["text"],
	},
	reasoning: {
		supported_efforts: ["none", "low", "medium", "high", "xhigh", "max"],
		default_effort: "none",
		mandatory: false,
	},
	zero_data_retention: true,
};

async function discover(data: Record<string, unknown>[], apiKey?: string) {
	const requests: { url: string; authorization: string | null }[] = [];
	const fetch: FetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
		requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return Response.json({ object: "list", data });
	};
	const specs = await aesotericModelManagerOptions({ apiKey, fetch }).fetchDynamicModels?.();
	return { requests, models: (specs ?? []).map(spec => buildModel(spec)) };
}

const AUTHORED_SEED = buildModel(seedModels<"openai-completions">("aesoteric")[0]!);
const DISCOVERY_REFERENCE = getBundledModels("aesoteric").find(model => model.id === DEEPSEEK_ROW.id) ?? AUTHORED_SEED;

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("Aesoteric discovery", () => {
	test("authored seed and descriptor enable public catalog discovery without anonymous inference", () => {
		const descriptor = PROVIDER_DESCRIPTORS.find(item => item.providerId === "aesoteric");
		expect(descriptor).toBeDefined();
		expect(descriptor).toMatchObject({
			defaultModel: DEEPSEEK_ROW.id,
			dynamicModelsAuthoritative: true,
			skipCrossProviderReferenceFills: true,
			catalogDiscovery: {
				label: "Aesoteric",
				allowUnauthenticated: true,
				envVars: ["AESOTERIC_API_KEY"],
			},
		});
		expect(descriptor?.allowUnauthenticated).toBeUndefined();
		expect(descriptor && isCatalogDescriptor(descriptor) && allowsUnauthenticatedCatalogDiscovery(descriptor)).toBe(
			true,
		);

		const seeds = seedModels<"openai-completions">("aesoteric").map(spec => buildModel(spec));
		expect(seeds.map(model => model.id)).toEqual([DEEPSEEK_ROW.id]);
		expect(seeds[0]).toMatchObject({
			name: "DeepSeek V4.1 Flash 1214 Abliterated",
			input: ["text", "image"],
			contextWindow: 1048576,
			maxTokens: 131072,
			reasoning: true,
			cost: { input: 0.32, output: 1.31, cacheRead: 0.008, cacheWrite: 0 },
			identity: { class: "deepseek", family: "flash", revision: "4.1.0" },
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			},
			compat: {
				reasoningDisableMode: "none-effort",
				supportsStore: false,
			},
		});
		expect(seeds[0]?.thinking?.requiresEffort).not.toBe(true);
	});

	test("maps live /v1/models pricing, modalities, effort ladder, and output ceiling", async () => {
		const { requests, models } = await discover([DEEPSEEK_ROW], "sk-aeso-test");

		expect(requests).toEqual([{ url: "https://api.aesoteric.ai/v1/models", authorization: "Bearer sk-aeso-test" }]);
		const model = models.find(item => item.id === DEEPSEEK_ROW.id);
		expect(model).toMatchObject({
			name: DISCOVERY_REFERENCE.name,
			input: ["text", "image"],
			contextWindow: 1048576,
			maxTokens: 131072,
			reasoning: true,
			cost: { input: 0.32, output: 1.31, cacheRead: 0.008, cacheWrite: DISCOVERY_REFERENCE.cost.cacheWrite },
			identity: { class: "deepseek", family: "flash", revision: "4.1.0" },
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
				requiresEffort: false,
			},
		});
		expect(model?.compat).toMatchObject({
			reasoningDisableMode: "none-effort",
			supportsStore: false,
		});
		expect(model?.compat?.stripImageInput).not.toBe(true);
		expect(model && getModelPricingStatus(model)).toBe("fixed");
	});

	test("discovery HTTP request works without an Authorization header when no key is passed", async () => {
		const { requests, models } = await discover([DEEPSEEK_ROW]);

		expect(requests).toEqual([{ url: "https://api.aesoteric.ai/v1/models", authorization: null }]);
		expect(models.map(model => model.id)).toEqual([DEEPSEEK_ROW.id]);
	});

	test("partial pricing preserves omitted fallback legs and explicit zero overrides stale rates", async () => {
		const { models: partialModels } = await discover([
			{
				...DEEPSEEK_ROW,
				pricing: { prompt: "0.0000004" },
			},
		]);
		expect(partialModels[0]?.cost).toEqual({ ...DISCOVERY_REFERENCE.cost, input: 0.4 });

		const { models: freeModels } = await discover([
			{
				...DEEPSEEK_ROW,
				pricing: { prompt: "0", completion: "0", input_cache_read: "0", input_cache_write: "0" },
			},
		]);
		expect(freeModels[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(freeModels[0] && getModelPricingStatus(freeModels[0])).toBe("free");

		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-aesoteric-free-"));
		const resolvedFree = await resolveProviderModels(
			{
				...aesotericModelManagerOptions({
					apiKey: "sk-aeso-test",
					fetch: async () =>
						Response.json({
							object: "list",
							data: [
								{
									...DEEPSEEK_ROW,
									pricing: { prompt: "0", completion: "0", input_cache_read: "0", input_cache_write: "0" },
								},
							],
						}),
				}),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);
		expect(resolvedFree.models[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(resolvedFree.models[0] && getModelPricingStatus(resolvedFree.models[0])).toBe("free");
	});

	test("classifies live pricing status across free, paid, and absent/invalid non-seeded cards", async () => {
		const { models } = await discover([
			{ id: "aesoteric-free", object: "model", pricing: { prompt: "0", completion: "0" } },
			{ id: "aesoteric-paid", object: "model", pricing: { prompt: "0.000001", completion: "0.000002" } },
			{ id: "aesoteric-missing", object: "model" },
			{ id: "aesoteric-partial-zero", object: "model", pricing: { prompt: "0" } },
			{ id: "aesoteric-bad-required", object: "model", pricing: { prompt: "0", completion: "abc" } },
			{ id: "aesoteric-negative", object: "model", pricing: { prompt: "-1", completion: "0" } },
			{
				id: "aesoteric-bad-cache",
				object: "model",
				pricing: { prompt: "0", completion: "0", input_cache_read: "abc" },
			},
		]);

		expect(Object.fromEntries(models.map(model => [model.id, getModelPricingStatus(model)]))).toEqual({
			"aesoteric-free": "free",
			"aesoteric-paid": "fixed",
			"aesoteric-missing": "unknown",
			"aesoteric-partial-zero": "unknown",
			"aesoteric-bad-required": "unknown",
			"aesoteric-negative": "unknown",
			"aesoteric-bad-cache": "unknown",
		});
	});

	test("a minimal row without optional fields falls back to its reference values", async () => {
		const { models } = await discover([{ id: DEEPSEEK_ROW.id, object: "model" }]);

		expect(models[0]).toMatchObject({
			name: DISCOVERY_REFERENCE.name,
			input: DISCOVERY_REFERENCE.input,
			contextWindow: DISCOVERY_REFERENCE.contextWindow,
			maxTokens: 131072,
			cost: DISCOVERY_REFERENCE.cost,
			thinking: {
				efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			},
		});
	});

	test("mandatory reasoning and non-reasoning rows follow the live metadata", async () => {
		const { models } = await discover([
			{
				...DEEPSEEK_ROW,
				id: "aesoteric-test-mandatory",
				max_completion_tokens: 262144,
				reasoning: { supported_efforts: ["low", "high", "max"], default_effort: "high", mandatory: true },
				architecture: { input_modalities: ["text"], output_modalities: ["text"] },
			},
			{
				...DEEPSEEK_ROW,
				id: "aesoteric-test-plain",
				reasoning: { supported_efforts: ["none"], default_effort: "none", mandatory: false },
			},
		]);

		const mandatory = models.find(model => model.id === "aesoteric-test-mandatory");
		expect(mandatory?.input).toEqual(["text"]);
		expect(mandatory?.maxTokens).toBe(262144);
		expect(mandatory?.thinking).toMatchObject({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.High,
			requiresEffort: true,
		});

		const plain = models.find(model => model.id === "aesoteric-test-plain");
		expect(plain?.reasoning).toBe(false);
		expect(plain?.thinking).toBeUndefined();
	});

	test("abliterated reasoning is not carried to the base DeepSeek host", () => {
		const target = { provider: "deepseek", api: "openai-completions", id: "deepseek-v4.1-flash" };
		const source = { provider: "aesoteric", api: "openai-completions", model: DEEPSEEK_ROW.id };

		expect(carriesReasoning(source, target)).toBe(false);
	});

	test("offline fallback serves the authored seed and live discovery replaces it while filtering non-text outputs", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-aesoteric-"));
		const cacheDbPath = path.join(tempDir, "models.db");

		const offline = await resolveProviderModels(
			{
				...aesotericModelManagerOptions({
					apiKey: "sk-aeso-test",
					fetch: async () => new Response(null, { status: 503 }),
				}),
				cacheDbPath,
			},
			"online",
		);
		expect(offline.models.map(model => model.id)).toEqual([AUTHORED_SEED.id]);
		expect(offline.models[0]?.cost).toEqual(AUTHORED_SEED.cost);
		expect(offline.models[0]?.maxTokens).toBe(AUTHORED_SEED.maxTokens);

		const fetch: FetchImpl = async () =>
			Response.json({
				object: "list",
				data: [
					{
						...DEEPSEEK_ROW,
						id: "Aesoteric-Next-Model",
						max_completion_tokens: 65536,
						architecture: { input_modalities: ["text"], output_modalities: ["text"] },
					},
					{
						id: "Aesoteric-Image-Only",
						object: "model",
						architecture: { input_modalities: ["text"], output_modalities: ["image"] },
					},
				],
			});
		const { models } = await resolveProviderModels(
			{
				...aesotericModelManagerOptions({ apiKey: "sk-aeso-test", fetch }),
				cacheDbPath,
			},
			"online",
		);
		expect(models.map(model => model.id)).toEqual(["Aesoteric-Next-Model"]);
		expect(models[0]?.maxTokens).toBe(65536);
	});
});

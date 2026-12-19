import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { DEEPINFRA_BASE_URL, deepinfraModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, jsonFetch, spec, withTempDir } from "./helpers/ucatalog2";

const row = (id: string, metadata: Record<string, unknown>) => ({ id, object: "model", metadata });
const catalog = (...data: unknown[]) => jsonFetch({ object: "list", data });

describe("DeepInfra built-in provider", () => {
	test("maps chat models from tagged catalog metadata and drops non-chat surfaces", async () => {
		const { fetch, calls } = catalog(
			row("vendor/vision-thinker", {
				context_length: 262144,
				max_tokens: 131072,
				pricing: { input_tokens: 0.68, output_tokens: 3.4, cache_read_tokens: 0.136 },
				tags: ["chat", "vlm", "vision", "prompt_cache", "reasoning_effort"],
			}),
			// `max_tokens` restating the context ceiling is not an output cap.
			row("vendor/a-plain-chat", {
				context_length: 131072,
				max_tokens: 131072,
				pricing: { input_tokens: 0.09, output_tokens: 0.18 },
				tags: ["chat", "reasoning"],
			}),
			row("vendor/embedder", { context_length: 512, pricing: { input_tokens: 0.005 }, tags: ["embed"] }),
			row("vendor/speaker", { pricing: { input_characters: 5 }, tags: ["tts"] }),
			row("vendor/painter", { pricing: { per_image_unit: 0.04 }, tags: ["image-gen"] }),
		);
		const options = deepinfraModelManagerOptions({ fetch });
		const models = await options.fetchDynamicModels?.();

		expect(calls).toMatchObject([
			{ url: "https://api.deepinfra.com/v1/openai/models?filter=with_meta&sort_by=omp", authorization: null },
		]);
		expect(options.dynamicModelsAuthoritative).toBe(true);
		// Response order (endpoint priority) is preserved, not id order.
		expect(models?.map(item => item.id)).toEqual(["vendor/vision-thinker", "vendor/a-plain-chat"]);
		expect(models?.[0]).toMatchObject({
			provider: "deepinfra",
			baseUrl: "https://api.deepinfra.com/v1/openai",
			input: ["text", "image"],
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
			cost: { input: 0.68, output: 3.4, cacheRead: 0.136, cacheWrite: 0 },
			contextWindow: 262144,
			maxTokens: 131072,
		});
		expect(models?.[1]).toMatchObject({
			input: ["text"],
			reasoning: true,
			cost: { input: 0.09, output: 0.18, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131072,
			maxTokens: null,
		});
		expect(models?.[1]?.thinking).toBeUndefined();
	});

	test("clamps a bundled output cap to the context window DeepInfra serves", async () => {
		// `Qwen/Qwen3.7-Max`: a 500K reference cap against a 256K DeepInfra context.
		const id = "Qwen/Qwen3.7-Max";
		expect(getBundledModels("deepinfra").some(model => model.id === id)).toBe(true);
		const { fetch } = catalog(row(id, { context_length: 256000, max_tokens: 256000, tags: ["chat"] }));
		const models = await discoverById(deepinfraModelManagerOptions({ fetch }));
		expect(models.get(id)).toMatchObject({ contextWindow: 256000, maxTokens: 256000 });
	});

	test("applies metadata.discount to the token rate card and sends a bearer token when keyed", async () => {
		// Billed `pricing * (1 - discount)`; `discount: null` keeps list price.
		const { fetch, calls } = catalog(
			row("vendor/on-promo", {
				pricing: { input_tokens: 0.75, output_tokens: 2.4, cache_read_tokens: 0.14 },
				discount: 0.35,
				tags: ["chat", "prompt_cache"],
			}),
			row("vendor/full-price", {
				pricing: { input_tokens: 0.09, output_tokens: 0.18 },
				discount: null,
				tags: ["chat"],
			}),
		);
		const models = await discoverById(deepinfraModelManagerOptions({ apiKey: "di-test-key", fetch }));

		expect(calls.map(call => call.authorization)).toEqual(["Bearer di-test-key"]);
		const promo = models.get("vendor/on-promo")!.cost;
		expect(promo.input).toBeCloseTo(0.4875, 10);
		expect(promo.output).toBeCloseTo(1.56, 10);
		expect(promo.cacheRead).toBeCloseTo(0.091, 10);
		expect(promo.cacheWrite).toBe(0);
		expect(models.get("vendor/full-price")?.cost).toEqual({ input: 0.09, output: 0.18, cacheRead: 0, cacheWrite: 0 });
	});

	test("ships no bundled row whose output cap exceeds its context window", () => {
		const offenders = getBundledModels("deepinfra")
			.filter(
				model => model.maxTokens !== null && model.contextWindow !== null && model.maxTokens > model.contextWindow,
			)
			.map(model => `${model.id}: ${model.maxTokens} > ${model.contextWindow}`);
		expect(offenders).toEqual([]);
	});

	test("keeps a live modality removal authoritative through the production manager merge", async () => {
		// `mergeDynamicModel` ORs image support when both sides share a base URL (every DeepInfra
		// row does); without the provider override a model that lost its vision tags keeps images.
		const { fetch } = catalog(row("vendor/was-vision", { context_length: 131072, tags: ["chat"] }));
		const bundled = spec("openai-completions", "deepinfra", "vendor/was-vision", {
			baseUrl: DEEPINFRA_BASE_URL,
			input: ["text", "image"],
		});
		await withTempDir(async dir => {
			const { models } = await resolveProviderModels<"openai-completions">(
				{
					...deepinfraModelManagerOptions({ fetch }),
					staticModels: [bundled],
					cacheDbPath: path.join(dir, "models.db"),
				},
				"online",
			);
			expect(models.find(item => item.id === "vendor/was-vision")?.input).toEqual(["text"]);
		});
	});
	test("preserves bundled audio and video modalities while keeping live image authority", async () => {
		const { fetch } = catalog(
			row("Qwen/Qwen3.5-9B", { context_length: 131072, tags: ["chat", "vision", "vlm"] }),
			row("vendor/dropped-vision-av", { context_length: 131072, tags: ["chat"] }),
		);
		const qwenBundled = spec("openai-completions", "deepinfra", "Qwen/Qwen3.5-9B", {
			baseUrl: DEEPINFRA_BASE_URL,
			input: ["text", "image", "video"],
		});
		const droppedVisionAv = spec("openai-completions", "deepinfra", "vendor/dropped-vision-av", {
			baseUrl: DEEPINFRA_BASE_URL,
			input: ["text", "image", "audio", "video"],
		});
		await withTempDir(async dir => {
			const { models } = await resolveProviderModels<"openai-completions">(
				{
					...deepinfraModelManagerOptions({ fetch }),
					staticModels: [qwenBundled, droppedVisionAv],
					cacheDbPath: path.join(dir, "models.db"),
				},
				"online",
			);
			expect(models.find(item => item.id === "Qwen/Qwen3.5-9B")?.input).toEqual(["text", "image", "video"]);
			expect(models.find(item => item.id === "vendor/dropped-vision-av")?.input).toEqual(["text", "audio", "video"]);
		});
	});
});

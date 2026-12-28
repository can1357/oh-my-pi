import { expect, it } from "bun:test";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { kiloModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch, withTempDir } from "./helpers/ucatalog2";

it("prices rows from the gateway's per-token pricing and leaves router-priced rows unpriced", async () => {
	const { fetch } = listFetch([
		{
			id: "google/gemini-4-argon",
			pricing: {
				prompt: "0.000002000000",
				completion: "0.000010000000",
				input_cache_read: "0.000000100000",
				input_cache_write: "0.000000187500",
				discount: 0,
			},
		},
		// Routers publish `-1`: no fixed rate, so the manager falls back to its reference sources.
		{ id: "kilo-auto/efficient", pricing: { prompt: "-1", completion: "-1" } },
	]);
	const models = await discoverById(kiloModelManagerOptions({ fetch }));
	const argon = models.get("google/gemini-4-argon")!.cost;
	expect(argon.input).toBeCloseTo(2, 10);
	expect(argon.output).toBeCloseTo(10, 10);
	expect(argon.cacheRead).toBeCloseTo(0.1, 10);
	expect(argon.cacheWrite).toBeCloseTo(0.1875, 10);
	expect(models.get("kilo-auto/efficient")?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

it("takes listed limits and image input for a model omp has none for, and keeps bundled limits", async () => {
	const bundled = getBundledModel("kilo", "anthropic/claude-opus-5.6");
	const { fetch } = listFetch([
		{
			id: "nimbz/vision-1",
			context_length: 1_000_000,
			architecture: { input_modalities: ["text", "image", "file"] },
			top_provider: { max_completion_tokens: 4096 },
		},
		{
			id: bundled.id,
			context_length: bundled.contextWindow! * 2,
			top_provider: { max_completion_tokens: bundled.maxTokens! * 2 },
		},
	]);
	await withTempDir(async dir => {
		const options = { ...kiloModelManagerOptions({ fetch }), cacheDbPath: path.join(dir, "models.db") };
		const { models } = await resolveProviderModels(options, "online");
		expect(models.find(model => model.id === "nimbz/vision-1")).toMatchObject({
			input: ["text", "image"],
			contextWindow: 1_000_000,
			maxTokens: 4096,
		});
		expect(models.find(model => model.id === bundled.id)).toMatchObject({
			contextWindow: bundled.contextWindow,
			maxTokens: bundled.maxTokens,
		});
	});
});

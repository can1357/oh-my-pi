import { expect, it } from "bun:test";
import { kiloModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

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

it("takes the window, output limit and image input a row reports", async () => {
	const { fetch } = listFetch([
		{
			id: "nimbz/vision-1",
			context_length: 1_000_000,
			architecture: { input_modalities: ["text", "image", "file"] },
			top_provider: { max_completion_tokens: 128_000 },
		},
		{
			id: "nimbz/text-1",
			context_length: 32_768,
			architecture: { input_modalities: ["text"] },
			top_provider: { max_completion_tokens: null },
		},
	]);
	const models = await discoverById(kiloModelManagerOptions({ fetch }));
	expect(models.get("nimbz/vision-1")).toMatchObject({
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
	});
	expect(models.get("nimbz/text-1")).toMatchObject({ input: ["text"], contextWindow: 32_768, maxTokens: null });
});

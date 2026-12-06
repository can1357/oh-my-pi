import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { subqModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { discoverById, jsonFetch, listFetch } from "./helpers/ucatalog2";

const savant = (id: string): ModelSpec => ({
	id,
	name: "SubQ Savant",
	api: "openai-completions",
	provider: "subq",
	baseUrl: "https://api.subq.ai/v1",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 },
	contextWindow: 4_000_000,
	maxTokens: 128_000,
});

describe("SubQ native provider", () => {
	test("seeds Savant chat and Snap judge rows on their separate wires", () => {
		const rows = seedModels("subq");
		const chat = rows.find(row => row.id === "subq-savant-1.4");
		const judge = rows.find(row => row.id === "subq-snap-1.3");
		expect(chat).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://api.subq.ai/v1",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 4_000_000,
			maxTokens: 128_000,
			cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 },
		});
		expect(judge).toMatchObject({
			api: "subq-systemone",
			baseUrl: "https://api.subq.ai",
			reasoning: false,
			input: ["text", "image"],
			contextWindow: 393_216,
			maxTokens: null,
			cost: { input: 0.04, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		expect(buildModel(chat!).kind).toBeUndefined();
		expect(buildModel(judge!).kind).toBe("judge");
	});

	test("classifies the key-scoped roster by family and sends the bearer", async () => {
		const { fetch, calls } = listFetch([
			{ id: "subq-savant-1.4", name: "SubQ Savant 1.4" },
			{ id: "subq-snap-1.3", name: "SubQ Snap 1.3" },
			{ id: "subq-future-model", name: "SubQ Future Model" },
		]);
		const options = subqModelManagerOptions({ apiKey: "subq-test-key", fetch });
		const models = await discoverById(options);

		expect(calls).toMatchObject([{ url: "https://api.subq.ai/v1/models", authorization: "Bearer subq-test-key" }]);
		expect(options.dynamicModelsAuthoritative).toBe(true);
		expect(models.get("subq-savant-1.4")).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://api.subq.ai/v1",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 4_000_000,
			maxTokens: 128_000,
		});
		expect(models.get("subq-snap-1.3")).toMatchObject({
			api: "subq-systemone",
			baseUrl: "https://api.subq.ai",
			reasoning: false,
			input: ["text", "image"],
			supportsTools: false,
			contextWindow: 393_216,
			maxTokens: null,
		});
		expect(buildModel(models.get("subq-snap-1.3")!).kind).toBe("judge");
		// An unclassified family stays a plain chat row instead of inheriting
		// Snap's decision wire or Savant's documented limits.
		expect(models.get("subq-future-model")).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://api.subq.ai/v1",
			input: ["text"],
			contextWindow: null,
		});
	});

	test("applies the Savant effort ladder to discovered and bundled rows", () => {
		const expected = {
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			requiresEffort: true,
		};
		const discovered = buildModel(savant("subq-savant-latest"));
		const bundled = getBundledModel("subq", "subq-savant-latest");
		expect(discovered.thinking).toMatchObject(expected);
		expect(bundled.thinking).toMatchObject(expected);
		expect(bundled.compat).toMatchObject({
			maxTokensField: "max_tokens",
			supportsSamplingParams: false,
			supportsStore: false,
			supportsForcedToolChoice: false,
			supportsStrictMode: false,
			reasoningContentField: "reasoning",
			streamFirstEventTimeoutMs: 600_000,
			streamIdleTimeoutMs: 600_000,
		});
	});

	test("falls back to authored rows when discovery is unreachable", async () => {
		const { fetch } = jsonFetch(() => new Response("unavailable", { status: 503 }));
		const options = subqModelManagerOptions({ apiKey: "subq-test-key", fetch });
		await expect(options.fetchDynamicModels?.()).resolves.toBeNull();
		expect(options.staticModels?.map(model => model.id)).toEqual([
			"subq-savant-1.4",
			"subq-savant-latest",
			"subq-snap-1.3",
			"subq-snap-latest",
		]);
	});

	test("bundles both current families and classifies Snap as the judge role", () => {
		expect(getBundledModel("subq", "subq-savant-1.4")?.api).toBe("openai-completions");
		expect(getBundledModel("subq", "subq-snap-1.3")).toMatchObject({
			api: "subq-systemone",
			kind: "judge",
		});
		expect(getBundledModel("subq", "subq-snap-latest")?.kind).toBe("judge");
	});
});

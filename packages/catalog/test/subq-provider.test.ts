import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { rejectsRemoteImageUrls } from "@oh-my-pi/pi-catalog/compat/remote-image-urls";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId, subqModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models";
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
		expect(buildModel(models.get("subq-savant-1.4")!)).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://api.subq.ai/v1",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 4_000_000,
			maxTokens: 128_000,
			cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 },
		});
		expect(buildModel(models.get("subq-snap-1.3")!)).toMatchObject({
			api: "subq-systemone",
			baseUrl: "https://api.subq.ai",
			reasoning: false,
			input: ["text", "image"],
			supportsTools: false,
			contextWindow: 393_216,
			maxTokens: null,
			cost: { input: 0.04, output: 0, cacheRead: 0, cacheWrite: 0 },
			kind: "judge",
		});
		// An unclassified family stays a plain chat row instead of inheriting
		// Snap's decision wire or Savant's documented limits.
		expect(buildModel(models.get("subq-future-model")!)).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://api.subq.ai/v1",
			input: ["text"],
			contextWindow: null,
		});
	});

	test("honors a configured base URL for discovery, static rows, and cache scoping", async () => {
		const baseUrl = "https://proxy.example/subq/v1";
		const { fetch, calls } = listFetch([{ id: "subq-snap-1.3" }]);
		const options = subqModelManagerOptions({ apiKey: "subq-test-key", baseUrl, fetch });
		const models = await discoverById(options);

		expect(calls).toMatchObject([{ url: `${baseUrl}/models`, authorization: "Bearer subq-test-key" }]);
		expect(options.cacheProviderId).toBe(resolveModelCacheProviderId("subq", { apiKey: "subq-test-key", baseUrl }));
		expect(options.staticModels?.find(model => model.id === "subq-snap-1.3")?.baseUrl).toBe(
			"https://proxy.example/subq",
		);
		expect(models.get("subq-snap-1.3")?.baseUrl).toBe("https://proxy.example/subq");
	});

	test("prunes authored judge rows the keyed roster omits", async () => {
		const { fetch } = listFetch([{ id: "subq-savant-1.4" }]);
		const options = subqModelManagerOptions({ apiKey: "subq-test-key", fetch });
		const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
		expect(models.map(model => model.id)).toEqual(["subq-savant-1.4"]);
	});

	test("scopes the cache by the APIs the base URL override covers", () => {
		const baseUrl = "https://proxy.example/subq/v1";
		const wide = subqModelManagerOptions({ apiKey: "subq-test-key", baseUrl });
		const chat = subqModelManagerOptions({
			apiKey: "subq-test-key",
			baseUrl,
			baseUrlApis: ["openai-completions"],
		});
		const both = subqModelManagerOptions({
			apiKey: "subq-test-key",
			baseUrl,
			baseUrlApis: ["openai-completions", "subq-systemone"],
		});
		const reversed = subqModelManagerOptions({
			apiKey: "subq-test-key",
			baseUrl,
			baseUrlApis: ["subq-systemone", "openai-completions"],
		});
		expect(chat.cacheProviderId).not.toBe(wide.cacheProviderId);
		expect(both.cacheProviderId).toBe(reversed.cacheProviderId);
	});

	test("keeps Snap rows on the authored root when the base URL is chat-scoped", async () => {
		const baseUrl = "https://proxy.example/subq/v1";
		const { fetch, calls } = listFetch([{ id: "subq-savant-1.4" }, { id: "subq-snap-1.3" }]);
		const options = subqModelManagerOptions({
			apiKey: "subq-test-key",
			baseUrl,
			baseUrlApis: ["openai-completions"],
			fetch,
		});
		const models = await discoverById(options);

		expect(calls).toMatchObject([{ url: `${baseUrl}/models`, authorization: "Bearer subq-test-key" }]);
		// Chat rows follow the proxy; Snap judgment stays on SubQ's own host.
		expect(models.get("subq-savant-1.4")?.baseUrl).toBe(baseUrl);
		expect(models.get("subq-snap-1.3")?.baseUrl).toBe("https://api.subq.ai");
		expect(options.staticModels?.find(model => model.id === "subq-savant-1.4")?.baseUrl).toBe(baseUrl);
		expect(options.staticModels?.find(model => model.id === "subq-snap-1.3")?.baseUrl).toBe("https://api.subq.ai");
	});

	test("applies the Savant effort ladder to discovered and bundled rows", () => {
		const expected = {
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			requiresEffort: true,
			effortMap: {
				[Effort.Minimal]: "low",
				[Effort.Medium]: "high",
				[Effort.XHigh]: "max",
			},
		};
		const discovered = buildModel(savant("subq-savant-latest"));
		const bundled = getBundledModel("subq", "subq-savant-latest");
		expect(discovered.thinking).toMatchObject(expected);
		expect(bundled.thinking).toMatchObject(expected);
	});

	test("falls back to authored rows when discovery is unreachable", async () => {
		const { fetch } = jsonFetch(() => new Response("unavailable", { status: 503 }));
		const options = subqModelManagerOptions({ apiKey: "subq-test-key", fetch });
		const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
		expect(models.map(model => model.id)).toEqual([
			"subq-savant-1.4",
			"subq-savant-latest",
			"subq-snap-1.3",
			"subq-snap-latest",
		]);
	});

	test("keeps image payloads inline instead of attaching a remote mirror URL", () => {
		// SubQ Chat Completions returns 400 for an http(s) image_url; the blob
		// broker must not replace the inline data URL.
		expect(rejectsRemoteImageUrls(getBundledModel("subq", "subq-savant-1.4")!)).toBe(true);
		expect(rejectsRemoteImageUrls(getBundledModel("subq", "subq-snap-1.3")!)).toBe(true);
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

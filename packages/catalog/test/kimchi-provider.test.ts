import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { kimchiModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch, withTempDir } from "./helpers/ucatalog2";

// Mirrors live `llm.kimchi.dev/openai/v1/models` rows; `kimchi-test/` ids are never bundled.
const PRICED_ROW = {
	id: "kimchi-test/priced",
	name: "Priced Model",
	provider_endpoints: [
		{
			provider: "ai-enabler",
			pricing: { input: "0.0000003", output: "0.0000012", cached_input: "0.000000006" },
			max_input_tokens: 1048576,
			max_output_tokens: 512000,
		},
	],
	type: "chat",
	tool_call: true,
	reasoning: true,
};

describe("Kimchi provider discovery", () => {
	test("sends bearer auth to the gateway's models endpoint", async () => {
		const { fetch, calls } = listFetch([PRICED_ROW]);
		const models = await discoverById(kimchiModelManagerOptions({ apiKey: "kk_test", fetch }));
		expect(calls[0]).toMatchObject({
			url: "https://llm.kimchi.dev/openai/v1/models",
			authorization: "Bearer kk_test",
		});
		expect(models.size).toBe(1);
	});

	test("maps endpoint limits, per-token pricing, and reasoning flags", async () => {
		const { fetch } = listFetch([
			PRICED_ROW,
			// A bundled row reporting no reasoning must drop its reference effort ladder.
			{
				...PRICED_ROW,
				id: "deepseek-v4.1-flash-1017",
				reasoning: false,
				provider_endpoints: [],
			},
			// A router row with an empty price card costs nothing until the gateway prices it.
			{
				...PRICED_ROW,
				id: "auto",
				name: "Auto",
				provider_endpoints: [{ max_input_tokens: 1048576, max_output_tokens: 131072, pricing: {} }],
			},
			// A metadata-less unbundled row invents no capabilities and keeps discovery defaults.
			{ id: "kimchi-test/bare", owned_by: "castai", created: 0, permission: null, root: "", parent: "" },
			// An explicit tool_call:false must suppress native tool dialects.
			{ ...PRICED_ROW, id: "kimchi-test/no-tools", tool_call: false },
		]);
		const models = await discoverById(kimchiModelManagerOptions({ apiKey: "kk_test", fetch }));

		expect(models.get("kimchi-test/priced")).toMatchObject({
			provider: "kimchi",
			api: "openai-completions",
			baseUrl: "https://llm.kimchi.dev/openai/v1",
			name: "Priced Model",
			reasoning: true,
			contextWindow: 1048576,
			maxTokens: 512000,
			cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
		});
		// No reasoning → no effort ladder, even against a bundled reference.
		const flat = models.get("deepseek-v4.1-flash-1017");
		expect(flat).toMatchObject({ reasoning: false });
		expect(flat?.thinking).toBeUndefined();
		// Empty price card: zero cost, limits still mapped from the endpoint record.
		expect(models.get("auto")).toMatchObject({
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		// Bare row: nothing invented — unknown limits, zero cost, no capabilities.
		const bare = models.get("kimchi-test/bare");
		expect(bare).toMatchObject({
			contextWindow: null,
			maxTokens: null,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		expect(bare?.reasoning).toBeUndefined();
		expect(bare?.thinking).toBeUndefined();
		// Explicit no-tool support suppresses the native tool dialect.
		expect(models.get("kimchi-test/no-tools")).toMatchObject({ supportsTools: false });
	});

	test("a live reasoning:false row wins over the bundled auto reference", async () => {
		await withTempDir(async dir => {
			const { fetch } = listFetch([
				{
					id: "auto",
					name: "Auto",
					provider_endpoints: [
						{ max_input_tokens: 1048576, max_output_tokens: 131072, pricing: {} },
					],
					type: "chat",
					tool_call: true,
					reasoning: false,
				},
			]);
			const { models } = await resolveProviderModels(
				{ ...kimchiModelManagerOptions({ apiKey: "kk", fetch }), cacheDbPath: path.join(dir, "cache.db") },
				"online",
			);
			const auto = models.find(model => model.id === "auto");
			expect(auto).toMatchObject({ reasoning: false, contextWindow: 1048576 });
			expect(auto?.thinking).toBeUndefined();
		});
	});

	test("a second org key never reads the first org's cached roster", async () => {
		await withTempDir(async dir => {
			const cacheDbPath = path.join(dir, "shared.db");
			const a = await resolveProviderModels(
				{ ...kimchiModelManagerOptions({ apiKey: "key-a", fetch: listFetch([PRICED_ROW]).fetch }), cacheDbPath },
				"online",
			);
			expect(a.models.map(model => model.id)).toEqual([PRICED_ROW.id]);

			// Within A's TTL, B's normal startup must still fetch its own roster.
			const { fetch, calls } = listFetch([{ ...PRICED_ROW, id: "org-b-only" }]);
			const b = await resolveProviderModels(
				{ ...kimchiModelManagerOptions({ apiKey: "key-b", fetch }), cacheDbPath },
				"online-if-uncached",
			);
			expect(calls).toMatchObject([
				{ url: "https://llm.kimchi.dev/openai/v1/models", authorization: "Bearer key-b" },
			]);
			expect(b.models.map(model => model.id)).toEqual(["org-b-only"]);
		});
	});
});

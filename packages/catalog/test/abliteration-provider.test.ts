import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { abliterationModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

const seeds = seedModels<"openai-responses">("abliteration").map(spec => buildModel(spec));
const seed = (id: string) => seeds.find(model => model.id === id)!;
const RESPONSES_LADDER = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];

describe("Abliteration provider support", () => {
	test("derives the documented reasoning surface and effort aliases from the GLM lineage rules", () => {
		// No encrypted reasoning items, no keepalives on long reasoning turns.
		for (const model of seeds) {
			expect(model).toMatchObject({
				reasoning: true,
				compat: { includeEncryptedReasoning: false, streamIdleTimeoutMs: 0 },
			});
		}
		const base = seed("abliterated-model");
		expect(base.thinking?.efforts).toEqual(RESPONSES_LADDER);
		expect(base.thinking?.requiresEffort).toBeUndefined();

		// Large V2 (GLM-5.3): defaults to max, cannot disable reasoning; medium/xhigh stay
		// selectable and map to the documented native modes on the wire.
		const largeV2 = seed("abliterated-model-large-v2");
		expect(largeV2.thinking).toMatchObject({ defaultLevel: Effort.Max, requiresEffort: true });
		expect(clampThinkingLevelForModel(largeV2, Effort.Medium)).toBe(Effort.Medium);
		expect(clampThinkingLevelForModel(largeV2, Effort.XHigh)).toBe(Effort.XHigh);
		expect(clampThinkingLevelForModel(largeV2, Effort.Minimal)).toBe(Effort.Low);
		expect(largeV2.compat.reasoningEffortMap).toEqual({ medium: "high", xhigh: "max" });

		// Large (GLM-5.2): high/max, defaults to high.
		const large = seed("abliterated-model-large");
		expect(large.thinking?.defaultLevel).toBe(Effort.High);
		expect(large.thinking?.requiresEffort).toBeUndefined();
		expect(clampThinkingLevelForModel(large, Effort.XHigh)).toBe(Effort.XHigh);
		expect(clampThinkingLevelForModel(large, Effort.Medium)).toBe(Effort.High);
		expect(large.compat.reasoningEffortMap).toEqual({ xhigh: "max" });
	});

	test("discovers models with normalized base URL; unseeded ids inherit the provider quirks", async () => {
		const { fetch, calls } = listFetch([{ id: "abliterated-model" }, { id: "abliterated-model-next" }]);
		const options = abliterationModelManagerOptions({
			apiKey: "ak_test",
			baseUrl: "https://gateway.abliteration.test",
			fetch,
		});
		expect(options.dynamicModelsAuthoritative).toBe(true);
		const models = await discoverById(options);

		expect(calls).toMatchObject([
			{ url: "https://gateway.abliteration.test/v1/models", authorization: "Bearer ak_test" },
		]);
		expect([...models.keys()].sort()).toEqual(["abliterated-model", "abliterated-model-next"]);
		expect(models.get("abliterated-model")?.thinking?.efforts).toContain(Effort.XHigh);
		const next = buildModel(models.get("abliterated-model-next")!);
		expect(next).toMatchObject({
			reasoning: true,
			compat: { includeEncryptedReasoning: false, streamIdleTimeoutMs: 0 },
		});
		expect(next.thinking?.efforts).toEqual(RESPONSES_LADDER);
	});

	test("falls back to bundled seed without a key", () => {
		const options = abliterationModelManagerOptions({ fetch: async () => new Response(null, { status: 503 }) });
		expect(options.fetchDynamicModels).toBeUndefined();
		expect(options.dynamicModelsAuthoritative).toBe(true);
	});
});

import { expect, test } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { retainModelCacheConnection } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { spec } from "./helpers/ucatalog2";

test("authoritative reasoning keeps a live false over the bundled dial through a failed-refresh cache merge", async () => {
	const bundled = spec("openai-completions", "custom", "future-model", {
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.High] },
	});
	let fail = false;
	const fetchDynamicModels = async () => (fail ? null : [{ ...bundled, reasoning: false, thinking: undefined }]);
	const base = { providerId: "custom", staticModels: [bundled], fetchDynamicModels };
	// Default merge behavior stays additive for discovery that omits capabilities.
	const additive = await resolveProviderModels({ ...base, cacheDbPath: ":memory:" }, "online");
	expect(additive.models[0]?.reasoning).toBe(true);

	// The failing pass merges the cached live row back over the bundled one, so its cache stays open across passes.
	using _cache = retainModelCacheConnection(":memory:");
	const options = { ...base, cacheDbPath: ":memory:", dynamicReasoningAuthoritative: true };
	for (const failing of [false, true]) {
		fail = failing;
		const { models, stale } = await resolveProviderModels(options, "online");
		expect(stale).toBe(failing);
		expect(models[0]?.reasoning).toBe(false);
		expect(models[0]?.thinking).toBeUndefined();
	}
});

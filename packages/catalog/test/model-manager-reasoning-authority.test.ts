import { expect, test } from "bun:test";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { spec, withTempDir } from "./helpers/ucatalog2";

test("authoritative reasoning keeps a live false over the bundled dial through a failed-refresh cache merge", async () => {
	const bundled = spec("openai-completions", "custom", "future-model", {
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.High] },
	});
	let fail = false;
	const fetchDynamicModels = async () => (fail ? null : [{ ...bundled, reasoning: false, thinking: undefined }]);
	const base = { providerId: "custom", staticModels: [bundled], fetchDynamicModels };
	await withTempDir(async dir => {
		// Default merge behavior stays additive for discovery that omits capabilities.
		const additive = await resolveProviderModels({ ...base, cacheDbPath: path.join(dir, "additive.db") }, "online");
		expect(additive.models[0]?.reasoning).toBe(true);

		// The failing pass merges the cached live row back over the bundled one.
		const options = { ...base, cacheDbPath: path.join(dir, "authoritative.db"), dynamicReasoningAuthoritative: true };
		for (const failing of [false, true]) {
			fail = failing;
			const { models, stale } = await resolveProviderModels(options, "online");
			expect(stale).toBe(failing);
			expect(models[0]?.reasoning).toBe(false);
			expect(models[0]?.thinking).toBeUndefined();
		}
	});
});

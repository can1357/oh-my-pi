import { describe, expect, test } from "bun:test";
import { providerEntry, seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { getBundledModelReferenceIndex } from "@oh-my-pi/pi-catalog/identity/bundled";
import { resolveModelReference } from "@oh-my-pi/pi-catalog/identity/reference";
import { gmiCloudModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

const SEED_IDS = seedModels<"openai-completions">("gmi-cloud").map(model => model.id);

describe("GMI Cloud provider", () => {
	test("static seed covers the descriptor's default model", () => {
		// Without the seed, a regen without GMI_API_KEY bundles nothing and the default is unresolvable at boot.
		expect(providerEntry("gmi-cloud")).toMatchObject({
			defaultModel: "deepseek-ai/DeepSeek-V4-Flash",
			envVars: ["GMI_API_KEY"],
			dynamicModelsAuthoritative: true,
		});
		expect(SEED_IDS).toContain("deepseek-ai/DeepSeek-V4-Flash");
	});

	// `/v1/models` returns bare `{id}` rows: intrinsic capabilities come from the canonical index,
	// never another provider's pricing.
	test("dynamic discovery recovers canonical params without borrowing pricing", async () => {
		const index = getBundledModelReferenceIndex();
		const resold = [...index.exact.values()].find(model => {
			if (model.provider === "gmi-cloud" || !model.id.includes("/") || SEED_IDS.includes(model.id)) return false;
			const ref = resolveModelReference(model.id, index);
			return ref?.reasoning === true && ref.thinking?.mode === "effort" && (ref.contextWindow ?? 0) > 0;
		})!;
		const { fetch } = listFetch([{ id: resold.id }, { id: "gmi-only/nonexistent-model" }]);
		const models = await discoverById(gmiCloudModelManagerOptions({ apiKey: "test-key", fetch }));

		expect(models.get(resold.id)).toMatchObject({
			contextWindow: resolveModelReference(resold.id, index)?.contextWindow ?? null,
			reasoning: true,
			thinking: { mode: "effort" },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		const unknown = models.get("gmi-only/nonexistent-model");
		expect(unknown?.contextWindow).toBeNull();
		expect(unknown?.reasoning).toBeUndefined();
	});
});

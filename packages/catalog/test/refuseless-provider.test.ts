import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { carriesReasoning } from "@oh-my-pi/pi-catalog/compat/reasoning-carry";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { refuselessModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch } from "./helpers/ucatalog2";

/** Rows mirror keyed `GET https://api.refuseless.com/v1/models` (2026-11-25). */
const GLM_ROW = {
	id: "glm-5.3-abliterated",
	vision: false,
	context_length: 1048576,
	reasoning_efforts: ["low", "high", "max"],
	reasoning_default: "low",
	pricing: { currency: "USD", input_per_m: 0.9, cached_input_per_m: 0.12, output_per_m: 1.8 },
};
const DEEPSEEK_ROW = {
	id: "deepseek-v4.1-flash-abliterated",
	vision: true,
	reasoning_efforts: ["off", "low", "high", "max"],
};
const LOW_HIGH_MAX = { efforts: [Effort.Low, Effort.High, Effort.Max], requiresEffort: true };

describe("Refuseless discovery", () => {
	test("maps each row's effort ladder, vision flag, and billed rates; absent fields keep seed values", async () => {
		const { fetch, calls } = listFetch([
			GLM_ROW,
			DEEPSEEK_ROW,
			{ id: "glm-5.3-flash-abliterated" },
			{ ...DEEPSEEK_ROW, id: "refuseless-test/plain", reasoning_efforts: ["off"] },
		]);
		const specs = (await refuselessModelManagerOptions({ apiKey: "abl_test", fetch }).fetchDynamicModels?.()) ?? [];
		const models = new Map(specs.map(spec => [spec.id, buildModel(spec)]));

		expect(calls).toMatchObject([{ url: "https://api.refuseless.com/v1/models", authorization: "Bearer abl_test" }]);
		const glm = models.get(GLM_ROW.id)!;
		expect(glm).toMatchObject({
			name: "GLM 5.3 Abliterated",
			input: ["text"],
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 0.9, output: 1.8, cacheRead: 0.12, cacheWrite: 0 },
			thinking: LOW_HIGH_MAX,
		});
		// Unserved medium and xhigh step up to high and max.
		expect(
			[Effort.Minimal, Effort.Medium, Effort.XHigh].map(level => clampThinkingLevelForModel(glm, level)),
		).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(models.get(DEEPSEEK_ROW.id)).toMatchObject({
			input: ["text", "image"],
			thinking: { requiresEffort: false },
			compat: { reasoningDisableMode: "none-effort" },
		});
		expect(models.get("glm-5.3-flash-abliterated")).toMatchObject({
			name: "GLM 5.3 Flash Abliterated",
			input: ["text", "image"],
			cost: { input: 0.12, output: 0.5, cacheRead: 0.025, cacheWrite: 0 },
			thinking: LOW_HIGH_MAX,
		});
		// A row offering no effort levels does not reason.
		const plain = models.get("refuseless-test/plain");
		expect(plain?.reasoning).toBe(false);
		expect(plain?.thinking).toBeUndefined();
	});

	test("abliterated reasoning is not carried to the base model's host", () => {
		const target = { provider: "deepseek", api: "openai-completions", id: "deepseek-v4.1-flash" };
		const source = (model: string) => ({ provider: "refuseless", api: "openai-completions", model });
		expect(carriesReasoning(source("deepseek-v4.1-flash-fast"), target)).toBe(true);
		expect(carriesReasoning(source("deepseek-v4.1-flash-abliterated"), target)).toBe(false);
	});
});

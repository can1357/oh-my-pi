import { expect, it } from "bun:test";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { buildXaiOAuthStaticSeed } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

const provider = "xai-oauth";
const bundled = new Map(getBundledModels(provider).map(model => [model.id, model]));
const seed = buildXaiOAuthStaticSeed();

it("bundles the curated roster, default and Responses settings for offline boot", () => {
	expect([...bundled.keys()].sort()).toEqual(seed.map(model => model.id).sort());
	const defaultId = DEFAULT_MODEL_PER_PROVIDER[provider];
	expect([...bundled.keys()]).toContain(defaultId);
	for (const model of seed) {
		if (model.api !== "openai-responses") continue;
		const { id, input, contextWindow, reasoning, maxTokens } = model;
		expect({ id, reasoning }).toEqual({ id, reasoning: expect.any(Boolean) });
		expect({ id, maxTokens }).toEqual({ id, maxTokens: contextWindow });
		const compat = model.compat;
		expect(bundled.get(id)).toMatchObject({
			id,
			api: model.api,
			input,
			contextWindow,
			reasoning,
			maxTokens,
			...(compat &&
				"supportsReasoningEffort" in compat && {
					compat: { supportsReasoningEffort: compat.supportsReasoningEffort },
				}),
		});
	}
});

it.each([
	["grok-tts", "xai-tts", "tts"],
	["grok-imagine-image", "openai-images", "image"],
])("preserves %s as a dedicated runner outside chat compatibility", (id, api, kind) => {
	const spec = seed.find(spec => spec.id === id);
	expect(spec?.api).toBe(api);
	expect(spec?.compat).toBeUndefined();
	expect(bundled.get(id)).toMatchObject({ api, kind });
});

it("materializes the SuperGrok multi-agent alias's public tariff and doubled 200K tier in the bundle", () => {
	expect(bundled.get("grok-4.20-multi-agent-0309")?.cost).toEqual({
		input: 1.25,
		output: 2.5,
		cacheRead: 0.2,
		cacheWrite: 0,
		longContext: {
			inputThreshold: 200_000,
			inputThresholdInclusive: true,
			input: 2.5,
			output: 5,
			cacheRead: 0.4,
			cacheWrite: 0,
		},
	});
});

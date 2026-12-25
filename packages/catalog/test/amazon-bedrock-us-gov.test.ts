import { expect, test } from "bun:test";
import { MODELS_DEV_PROVIDER_DESCRIPTORS, mapModelsDevToModels } from "@oh-my-pi/pi-catalog/provider-models";

// GovCloud needs a synthesized inference-profile selector for bare Claude IDs, not Nova.
test("adds the GovCloud and EU Claude foundation profiles without synthesizing a Nova one", () => {
	const claude = "anthropic.claude-sonnet-4-5-20250929-v1:0";
	const nova = "amazon.nova-pro-v1:0";
	const source = {
		"amazon-bedrock": {
			models: {
				[claude]: { name: "Claude Sonnet 4.5", tool_call: true, reasoning: true },
				[nova]: { name: "Nova Pro", tool_call: true, reasoning: false },
			},
		},
	};
	const models = mapModelsDevToModels(source, MODELS_DEV_PROVIDER_DESCRIPTORS).filter(
		model => model.provider === "amazon-bedrock",
	);
	const ids = models.map(model => model.id);
	expect(ids).toContain(`eu.${claude}`);
	expect(ids).toContain(`us.${nova}`);
	expect(ids.filter(id => id.startsWith("us-gov."))).toEqual([`us-gov.${claude}`]);
	expect(models.find(model => model.id === `us-gov.${claude}`)).toMatchObject({
		api: "bedrock-converse-stream",
		name: expect.stringContaining("GovCloud"),
	});
});

// models.dev spells one geo several ways; every profile renders as `<model> (<GEO>)`.
test("names every geo inference profile with one suffix convention", () => {
	const source = {
		"amazon-bedrock": {
			models: {
				"au.anthropic.claude-opus-4-6-v1": { name: "AU Anthropic Claude Opus 4.6", tool_call: true },
				"ca.anthropic.claude-haiku-5-5": { name: "Claude Haiku 5.5 (CA)", tool_call: true },
				"eu.mistral.pixtral-large-2502-v1:0": { name: "Pixtral Large (25.02) (EU)", tool_call: true },
				"anthropic.claude-haiku-4-5-20251001-v1:0": { name: "Claude Haiku 4.5", tool_call: true },
			},
		},
	};
	const names = Object.fromEntries(
		mapModelsDevToModels(source, MODELS_DEV_PROVIDER_DESCRIPTORS)
			.filter(model => model.provider === "amazon-bedrock")
			.map(model => [model.id, model.name]),
	);
	expect(names).toEqual({
		"au.anthropic.claude-opus-4-6-v1": "Claude Opus 4.6 (AU)",
		"ca.anthropic.claude-haiku-5-5": "Claude Haiku 5.5 (Canada)",
		"eu.mistral.pixtral-large-2502-v1:0": "Pixtral Large (25.02) (EU)",
		// The bare id is rewritten onto its global profile, which carries the label.
		"global.anthropic.claude-haiku-4-5-20251001-v1:0": "Claude Haiku 4.5 (Global)",
		"eu.anthropic.claude-haiku-4-5-20251001-v1:0": "Claude Haiku 4.5 (EU)",
		"us-gov.anthropic.claude-haiku-4-5-20251001-v1:0": "Claude Haiku 4.5 (GovCloud)",
	});
});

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

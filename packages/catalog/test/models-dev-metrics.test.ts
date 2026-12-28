import { expect, test } from "bun:test";
import {
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	mapModelsDevToModels,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

test("models.dev metrics survive catalog mapping", () => {
	const payload = { anthropic: { models: { "claude-opus-test": { tool_call: true, int: 63.1, tps: 56.6 } } } };
	const model = mapModelsDevToModels(payload, MODELS_DEV_PROVIDER_DESCRIPTORS).find(m => m.id === "claude-opus-test");
	expect(model).toMatchObject({ provider: "anthropic", int: 63.1, tps: 56.6 });
});

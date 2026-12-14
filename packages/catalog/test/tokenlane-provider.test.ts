import { expect, test } from "bun:test";
import { tokenlaneModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch } from "./helpers/ucatalog2";

test("Tokenlane keeps workspace catalogs apart and only offers tool-capable chat models", async () => {
	const { fetch } = listFetch([
		{
			id: "org/chat",
			endpoints: ["/v1/chat/completions"],
			supported_parameters: ["tools"],
			context_length: 65536,
			reasoning: { supported_efforts: ["max", "low"], default_effort: "low", mandatory: true },
		},
		{ id: "org/plain", endpoints: ["/v1/chat/completions"], supported_parameters: [] },
		{ id: "org/other", endpoints: ["/v1/responses"], supported_parameters: ["tools"] },
	]);
	const first = tokenlaneModelManagerOptions({ apiKey: "test-one", fetch });
	expect(first.cacheProviderId).not.toBe(tokenlaneModelManagerOptions({ apiKey: "test-two", fetch }).cacheProviderId);
	const models = await first.fetchDynamicModels?.();
	expect(models?.map(model => model.id)).toEqual(["org/chat"]);
	expect(models?.[0]).toMatchObject({
		contextWindow: 65536,
		thinking: { efforts: ["low", "max"], defaultLevel: "low", requiresEffort: true },
	});
});

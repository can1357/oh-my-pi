import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { veniceModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch } from "./helpers/ucatalog2";

it("caps discovered Kimi K2.7 Code at its context-sized output budget", async () => {
	const { fetch, calls } = listFetch([
		{ id: "kimi-k2-7-code", context_length: 256_000, max_completion_tokens: 262_144 },
	]);
	const models = await veniceModelManagerOptions({ apiKey: "venice-test-key", fetch }).fetchDynamicModels?.();
	expect(calls.map(call => call.url)).toEqual(["https://api.venice.ai/api/v1/models"]);
	// The `max-tokens-ceiling` rule in providers/venice.kdl applies at build time.
	expect(buildModel(models!.find(model => model.id === "kimi-k2-7-code")!).maxTokens).toBe(32_768);
});

import { describe, expect, test } from "bun:test";
import { cerebrasModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

describe("Cerebras provider discovery", () => {
	test("discovers image capability and provider-reported limits, keeping invalid limits unknown", async () => {
		const { fetch, calls } = listFetch([
			{ id: "gemma-4-31b" },
			{ id: "llama3.1-8b" },
			{ id: "new-unbundled-model", context_length: 200_000, max_completion_tokens: 32_000 },
			{ id: "invalid-context", context_length: 0, max_completion_tokens: 32_000 },
			{ id: "invalid-output", context_length: 200_000, max_completion_tokens: 0 },
		]);
		const models = await discoverById(cerebrasModelManagerOptions({ apiKey: "cerebras-test-key", fetch }));

		expect(calls).toMatchObject([
			{ url: "https://api.cerebras.ai/v1/models", authorization: "Bearer cerebras-test-key" },
		]);
		expect(Object.fromEntries(models)).toMatchObject({
			"gemma-4-31b": { provider: "cerebras", api: "openai-completions", input: ["text", "image"] },
			"llama3.1-8b": { input: ["text"] },
			"new-unbundled-model": { contextWindow: 200_000, maxTokens: 32_000 },
			"invalid-context": { contextWindow: null, maxTokens: 32_000 },
			"invalid-output": { contextWindow: 200_000, maxTokens: null },
		});
	});
});

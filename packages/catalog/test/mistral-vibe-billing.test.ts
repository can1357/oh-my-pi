import { describe, expect, test } from "bun:test";
import { resolveModelPolicy } from "../src/compat/resolve";
import type { ModelSpec } from "../src/types";

const vibeModels = ["mistral-large-4", "devstral-medium-latest", "zai-glm-5-3"];

function spec(provider: ModelSpec["provider"], id: string): ModelSpec<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://api.mistral.ai/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
}

describe("Mistral Vibe quota attribution", () => {
	test.each(vibeModels)("%s declares the Vibe Code call source", id => {
		const { compat } = resolveModelPolicy(spec("mistral", id));
		expect(compat.extraBody).toMatchObject({ metadata: { call_source: "vibe_code" } });
	});

	test("keeps the marker off other providers", () => {
		const { compat } = resolveModelPolicy(spec("openrouter", "zai-glm-5-3"));
		expect(compat.extraBody?.metadata).toBeUndefined();
	});
});

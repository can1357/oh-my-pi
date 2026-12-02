import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolvePromptCacheLookback } from "@oh-my-pi/pi-catalog/compat/prompt-cache-lookback";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

// Claude carries its 20-position lookback on every host; other lines have no bound.
test.each<[Api, string, string, string, number | undefined]>([
	["anthropic-messages", "anthropic", "claude-sonnet-4-5", "https://api.anthropic.com", 20],
	[
		"bedrock-converse-stream",
		"amazon-bedrock",
		"anthropic.claude-sonnet-4-5-20250929-v1:0",
		"https://bedrock-runtime.us-east-1.amazonaws.com",
		20,
	],
	["openai-responses", "openai", "gpt-5", "https://api.openai.com/v1", undefined],
])("%s %s/%s lookback is %p", (api, provider, id, baseUrl, lookback) => {
	expect(resolvePromptCacheLookback(buildModel(spec(api, provider, id, { baseUrl, reasoning: true })))).toBe(lookback);
});

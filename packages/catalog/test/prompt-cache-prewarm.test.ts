import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { isPromptCachePrewarmSupported } from "@oh-my-pi/pi-catalog/compat/prompt-cache-prewarm";
import { spec } from "./helpers/ucatalog2";

test("only the first-party Anthropic endpoint accepts a max_tokens 0 pre-warm", () => {
	const anthropic = buildModel(
		spec("anthropic-messages", "anthropic", "claude-sonnet-5", {
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
		}),
	);
	const bedrock = buildModel(
		spec("bedrock-converse-stream", "amazon-bedrock", "us.anthropic.claude-opus-5-5", {
			baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
			reasoning: true,
		}),
	);
	expect(isPromptCachePrewarmSupported(anthropic)).toBe(true);
	expect(isPromptCachePrewarmSupported({ ...anthropic, baseUrl: "https://claude-proxy.example" })).toBe(false);
	expect(isPromptCachePrewarmSupported(bedrock)).toBe(false);
});

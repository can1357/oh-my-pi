import { expect, it } from "bun:test";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { spec } from "./helpers/ucatalog2";

// Google AI Studio's OpenAI-compatible endpoint rejects `store` with HTTP 400; detection is
// URL-based so arbitrary custom provider ids (models.yml `gemini`, …) match.
it.each([
	["my-custom-gemini", "https://generativelanguage.googleapis.com/v1beta/openai", false],
	["openai", "https://api.openai.com/v1", true],
])("%s at %s resolves supportsStore=%p", (provider, baseUrl, supportsStore) => {
	const model = spec("openai-completions", provider, "gemini-2.5-flash", { baseUrl, reasoning: true });
	expect(resolveModelPolicy(model).compat.supportsStore).toBe(supportsStore);
});

import { expect, test } from "bun:test";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";

test.each([
	["google-ai-ultra", "Google AI Ultra"],
	["openai-codex-device", "Codex"],
	["anthropic-long-lived", "Claude"],
])("uses the display override rather than the sign-in label for %s", (id, label) => {
	expect(providerDisplayName(id)).toBe(label);
});

test("uses the auth name when there is no display override", () => {
	expect(providerDisplayName("google")).toBe("Gemini API key");
});

test("preserves unknown provider IDs verbatim", () => {
	expect(providerDisplayName("my.Custom-provider")).toBe("my.Custom-provider");
	expect(providerDisplayName("constructor")).toBe("constructor");
});

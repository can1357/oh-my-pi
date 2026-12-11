import { expect, it } from "bun:test";
import { loginAttempt } from "./helpers/uai9";

it.each([
	["opencode-go", "OpenCode Go"],
	["opencode-zen", "OpenCode Console"],
])("prompts for the selected OpenCode provider %s at the shared console (#8738)", async (provider, name) => {
	const { login, auth, prompts } = loginAttempt(provider, "sk-test-key");
	expect(await login()).toBe("sk-test-key");
	expect(prompts[0]?.message).toBe(`Paste your ${name} API key`);
	expect(auth[0]?.url).toBe("https://opencode.ai/auth");
	expect(auth[0]?.instructions).toContain(`${name} API key`);
});

it("rejects a blank OpenCode key", async () => {
	await expect(loginAttempt("opencode-go", "   ").login()).rejects.toThrow("API key is required");
});

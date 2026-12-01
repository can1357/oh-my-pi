import { expect, it } from "bun:test";
import { loginAttempt } from "./helpers/uai9";

it("tells LiteLLM users how to override the default local proxy URL", async () => {
	const { login, auth } = loginAttempt("litellm", " sk-litellm-test ");
	expect(await login()).toBe("sk-litellm-test");
	expect(auth[0]?.instructions).toContain("http://localhost:4000/v1");
	expect(auth[0]?.instructions).toContain("LITELLM_BASE_URL");
});

it("rejects blank LiteLLM keys", async () => {
	await expect(loginAttempt("litellm", "   ").login()).rejects.toThrow("API key is required");
});

import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

it("validates NanoGPT keys through the model listing without requiring model entitlement", async () => {
	const { login, requests } = loginAttempt("nanogpt", " sk-nano-test ", () => Response.json({ data: [] }));
	expect(await login()).toBe("sk-nano-test");
	expectBearerProbe(requests, "https://nano-gpt.com/api/v1/models", "sk-nano-test");
});

it("surfaces NanoGPT's validation failure", async () => {
	const { login } = loginAttempt("nanogpt", "invalid-key", () => new Response("invalid_api_key", { status: 401 }));
	await expect(login()).rejects.toThrow("NanoGPT API key validation failed (401)");
});

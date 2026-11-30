import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

it("validates deepinfra keys through chat completions", async () => {
	const { login, requests, auth } = loginAttempt("deepinfra", " di-test-key ", () => Response.json({ choices: [] }));
	expect(await login()).toBe("di-test-key");
	expect(auth.map(info => info.url)).toEqual(["https://deepinfra.com/dash/api_keys"]);
	expectBearerProbe(requests, "https://api.deepinfra.com/v1/openai/chat/completions", "di-test-key", "POST");
	expect(requests[0]?.body).toEqual({
		model: "deepseek-ai/DeepSeek-V4-Flash-0731",
		messages: [{ role: "user", content: "ping" }],
		max_tokens: 1,
		temperature: 0,
	});
});

it("surfaces DeepInfra's inference authentication failure", async () => {
	const { login } = loginAttempt("deepinfra", "invalid-key", () => new Response("invalid key", { status: 401 }));
	await expect(login()).rejects.toThrow("DeepInfra API key validation failed (401)");
});

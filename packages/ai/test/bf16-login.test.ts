import { expect, it } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { withEnv } from "./helpers";
import { captureFetch, expectBearerProbe, withAuthStorage } from "./helpers/uai9";

it("reads BF16_API_KEY from environment", async () => {
	await withEnv({ BF16_API_KEY: "sk-bf16-v1-env-key" }, async () => {
		expect(getEnvApiKey("bf16")).toBe("sk-bf16-v1-env-key");
	});
});

it.each([200, 401])("only stores a BF16 credential after a successful /v1/me probe (HTTP %s)", async status => {
	const { fetch, requests } = captureFetch(() => Response.json({ object: "account" }, { status }));
	await withAuthStorage(async storage => {
		const attempt = storage.oauth.login("bf16", {
			onAuth() {},
			onPrompt: async () => "Bearer sk-bf16-v1-validated",
			fetch,
		});
		if (status === 200) {
			await attempt;
			expect(await storage.credentials.get("bf16")).toEqual({
				type: "api_key",
				key: "sk-bf16-v1-validated",
				source: "login",
			});
		} else {
			await expect(attempt).rejects.toThrow("BF16 API key validation failed (401)");
			expect(await storage.credentials.get("bf16")).toBeUndefined();
		}
		expectBearerProbe(requests, "https://api.bf16.ai/v1/me", "sk-bf16-v1-validated");
	});
});

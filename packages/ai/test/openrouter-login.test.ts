import { expect, it } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { withEnv } from "./helpers";
import { captureFetch, expectBearerProbe, withAuthStorage } from "./helpers/uai9";

it("resolves OPENROUTER_API_KEY for OpenRouter", async () => {
	await withEnv({ OPENROUTER_API_KEY: "or-test-key" }, () => {
		expect(getEnvApiKey("openrouter")).toBe("or-test-key");
	});
});

it.each([200, 401])("only stores a OpenRouter credential after a successful probe (HTTP %s)", async status => {
	const { fetch, requests } = captureFetch(() => Response.json({ data: { label: "test" } }, { status }));
	await withAuthStorage(async storage => {
		const attempt = storage.oauth.login("openrouter", {
			onAuth() {},
			onPrompt: async () => "sk-or-validated",
			fetch,
		});
		if (status === 200) {
			await attempt;
			expect(await storage.credentials.get("openrouter")).toEqual({
				type: "api_key",
				key: "sk-or-validated",
				source: "login",
			});
		} else {
			await expect(attempt).rejects.toThrow("OpenRouter API key validation failed (401)");
			expect(await storage.credentials.get("openrouter")).toBeUndefined();
		}
		expectBearerProbe(requests, "https://openrouter.ai/api/v1/auth/key", "sk-or-validated");
	});
});

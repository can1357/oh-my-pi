import { expect, it } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { withEnv } from "./helpers";
import { captureFetch, expectBearerProbe, withAuthStorage } from "./helpers/uai9";

it("prefers ABLITERATION_API_KEY over its ABLIT_KEY alias", async () => {
	await withEnv({ ABLITERATION_API_KEY: undefined, ABLIT_KEY: "alias-key" }, async () => {
		expect(getEnvApiKey("abliteration")).toBe("alias-key");
		Bun.env.ABLITERATION_API_KEY = "primary-key";
		expect(getEnvApiKey("abliteration")).toBe("primary-key");
	});
});

it.each([200, 401])("only stores a Abliteration credential after a successful probe (HTTP %s)", async status => {
	const { fetch, requests } = captureFetch(() => Response.json({ data: [{ id: "abliterated-model" }] }, { status }));
	await withAuthStorage(async storage => {
		const attempt = storage.oauth.login("abliteration", { onAuth() {}, onPrompt: async () => "ak_validated", fetch });
		if (status === 200) {
			await attempt;
			expect(await storage.credentials.get("abliteration")).toEqual({
				type: "api_key",
				key: "ak_validated",
				source: "login",
			});
		} else {
			await expect(attempt).rejects.toThrow("Abliteration API key validation failed (401)");
			expect(await storage.credentials.get("abliteration")).toBeUndefined();
		}
		expectBearerProbe(requests, "https://api.abliteration.ai/v1/models", "ak_validated");
	});
});

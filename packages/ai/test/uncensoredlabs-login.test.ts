import { expect, it } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { withEnv } from "./helpers";
import { captureFetch, expectBearerProbe, withAuthStorage } from "./helpers/uai9";

it("reads UNCENSOREDLABS_API_KEY from the environment", async () => {
	await withEnv({ UNCENSOREDLABS_API_KEY: "ul_env_key" }, async () => {
		expect(getEnvApiKey("uncensoredlabs")).toBe("ul_env_key");
	});
});

it.each([200, 401])("only stores an UncensoredLabs credential after a successful probe (HTTP %s)", async status => {
	const { fetch, requests } = captureFetch(() =>
		Response.json({ object: "list", data: [{ id: "deepseek-v4.1-flash-1017-abliterated" }] }, { status }),
	);
	await withAuthStorage(async storage => {
		const attempt = storage.oauth.login("uncensoredlabs", {
			onAuth() {},
			onPrompt: async () => "ul_validated",
			fetch,
		});
		if (status === 200) {
			await attempt;
			expect(await storage.credentials.get("uncensoredlabs")).toEqual({
				type: "api_key",
				key: "ul_validated",
				source: "login",
			});
		} else {
			await expect(attempt).rejects.toThrow("UncensoredLabs API key validation failed (401)");
			expect(await storage.credentials.get("uncensoredlabs")).toBeUndefined();
		}
		expectBearerProbe(requests, "https://uncensoredlabs.dev/v1/models", "ul_validated");
	});
});

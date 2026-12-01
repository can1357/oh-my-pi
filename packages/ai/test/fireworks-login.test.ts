import { expect, it } from "bun:test";
import { loginAttempt } from "./helpers/uai9";

it("uses the control-plane list to validate a key without serverless deployments (#3219)", async () => {
	const { login, requests } = loginAttempt("fireworks", "fw_TESTKEY", () => Response.json({ models: [] }));
	expect(await login()).toBe("fw_TESTKEY");
	expect(requests).toHaveLength(1);
	const url = new URL(requests[0].url);
	expect(url.origin + url.pathname).toBe("https://api.fireworks.ai/v1/accounts/fireworks/models");
	expect(url.searchParams.get("filter")).toBe("supports_serverless=true");
	expect(requests[0].headers.get("authorization")).toBe("Bearer fw_TESTKEY");
});

it("surfaces Fireworks authentication failures with status and body", async () => {
	const { login } = loginAttempt("fireworks", "fw_TESTKEY", () => new Response("invalid api key", { status: 401 }));
	await expect(login()).rejects.toThrow("Fireworks API key validation failed (401): invalid api key");
});

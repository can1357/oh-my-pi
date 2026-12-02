import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

it("validates CoralBricks keys through the model listing without requiring model entitlement", async () => {
	const { login, requests } = loginAttempt("coralbricks", " cb-test-key ", () => Response.json({ data: [] }));
	expect(await login()).toBe("cb-test-key");
	expectBearerProbe(requests, "https://inference.coralbricks.ai/v1/models", "cb-test-key");
});

it("surfaces CoralBricks's validation failure", async () => {
	const { login } = loginAttempt("coralbricks", "invalid-key", () => new Response("invalid_api_key", { status: 401 }));
	await expect(login()).rejects.toThrow("CoralBricks API key validation failed (401)");
});

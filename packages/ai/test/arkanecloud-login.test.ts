import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

it("validates ArkaneCloud keys through the model listing without requiring model entitlement", async () => {
	const { login, requests } = loginAttempt("arkanecloud", " ak_test-key ", () => Response.json({ data: [] }));
	expect(await login()).toBe("ak_test-key");
	expectBearerProbe(requests, "https://console.arkanecloud.com/api/v2/models", "ak_test-key");
});

it("surfaces ArkaneCloud's validation failure", async () => {
	const { login } = loginAttempt("arkanecloud", "invalid-key", () => new Response("invalid_api_key", { status: 401 }));
	await expect(login()).rejects.toThrow("ArkaneCloud API key validation failed (401)");
});

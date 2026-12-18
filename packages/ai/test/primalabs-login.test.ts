import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

it("validates PrimaLabs keys through the model listing", async () => {
	const { login, requests } = loginAttempt("primalabs", " pl-test-key ", () => Response.json({ data: [] }));
	expect(await login()).toBe("pl-test-key");
	expectBearerProbe(requests, "https://api.primalabs.ai/v1/models", "pl-test-key");
});

it("surfaces the PrimaLabs validation failure", async () => {
	const { login } = loginAttempt("primalabs", "invalid-key", () => new Response("unauthorized", { status: 401 }));
	await expect(login()).rejects.toThrow("PrimaLabs API key validation failed (401)");
});

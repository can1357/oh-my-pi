import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

it("validates mittwald AI Hosting keys through the model listing", async () => {
	const { login, requests } = loginAttempt("mittwald", " mw-test-key ", () => Response.json({ data: [] }));
	expect(await login()).toBe("mw-test-key");
	expectBearerProbe(requests, "https://llm.aihosting.mittwald.de/v1/models", "mw-test-key");
});

it("surfaces the mittwald AI Hosting validation failure", async () => {
	const { login } = loginAttempt("mittwald", "invalid-key", () => new Response("unauthorized", { status: 401 }));
	await expect(login()).rejects.toThrow("mittwald AI Hosting API key validation failed (401)");
});

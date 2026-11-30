import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

it("accepts a valid Novita key when the retired probe model is unavailable", async () => {
	const model = "deepseek/deepseek-v4.1-flash";
	const { login, requests, auth } = loginAttempt("novita", " novita-test-key ", ({ body }) =>
		body && typeof body === "object" && "model" in body && body.model === model
			? Response.json({ choices: [] })
			: new Response("Model not found", { status: 404 }),
	);
	expect(await login()).toBe("novita-test-key");
	expect(auth.map(info => info.url)).toEqual(["https://novita.ai/settings/key-management"]);
	expectBearerProbe(requests, "https://api.novita.ai/openai/v1/chat/completions", "novita-test-key", "POST");
	expect(requests[0]?.headers.get("content-type")).toBe("application/json");
	expect(requests[0]?.body).toEqual({
		model,
		messages: [{ role: "user", content: "ping" }],
		max_tokens: 1,
		temperature: 0,
	});
});

it("does not require billing permission to validate an inference key", async () => {
	const { login, requests } = loginAttempt("novita", "developer-role-key", ({ url }) =>
		url.includes("/openapi/v1/billing/") ? new Response(null, { status: 401 }) : Response.json({ choices: [] }),
	);
	expect(await login()).toBe("developer-role-key");
	expect(requests.map(request => request.url)).toEqual(["https://api.novita.ai/openai/v1/chat/completions"]);
});

it("surfaces Novita's inference authentication failure", async () => {
	const { login } = loginAttempt("novita", "invalid-key", () => new Response("invalid key", { status: 401 }));
	await expect(login()).rejects.toThrow("Novita API key validation failed (401)");
});

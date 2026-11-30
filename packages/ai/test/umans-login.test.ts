import { expect, it } from "bun:test";
import { loginAttempt } from "./helpers/uai9";

it("validates a trimmed Umans key through the Anthropic messages endpoint", async () => {
	const { login, auth, requests } = loginAttempt("umans", " sk-umans-valid ", () =>
		Response.json({ id: "msg_test", type: "message" }),
	);
	expect(await login()).toBe("sk-umans-valid");
	expect(auth.map(info => info.url)).toEqual(["https://app.umans.ai/billing"]);
	expect(requests).toHaveLength(1);
	const [{ url, method, headers, body }] = requests;
	expect(url).toBe("https://api.code.umans.ai/v1/messages");
	expect(method).toBe("POST");
	expect(Object.fromEntries(headers)).toEqual({
		"content-type": "application/json",
		"anthropic-version": "2023-06-01",
		"x-api-key": "sk-umans-valid",
	});
	expect(body).toMatchObject({ model: "umans-coder", max_tokens: 1 });
});

it("surfaces Umans authentication failures with status and body", async () => {
	const { login } = loginAttempt("umans", "sk-umans-bad", () => new Response("invalid key", { status: 401 }));
	await expect(login()).rejects.toThrow("Umans AI Coding Plan API key validation failed (401): invalid key");
});

import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

it.each(["  sk-valid-key  ", "Bearer sk-valid-key"])(
	"normalizes DeepSeek key %j before the models probe",
	async paste => {
		const { login, requests } = loginAttempt("deepseek", paste, () => Response.json({ data: [] }));
		expect(await login()).toBe("sk-valid-key");
		expectBearerProbe(requests, "https://api.deepseek.com/v1/models", "sk-valid-key");
	},
);

it("surfaces DeepSeek validation failures from /v1/models", async () => {
	const { login, requests } = loginAttempt(
		"deepseek",
		"sk-bad-key",
		() => new Response("invalid api key", { status: 401 }),
	);
	await expect(login()).rejects.toThrow(/deepseek.*401/i);
	expectBearerProbe(requests, "https://api.deepseek.com/v1/models", "sk-bad-key");
});

it("rejects blank DeepSeek keys before probing", async () => {
	const { login, requests } = loginAttempt("deepseek", "   ");
	await expect(login()).rejects.toThrow(/API key is required/i);
	expect(requests).toEqual([]);
});

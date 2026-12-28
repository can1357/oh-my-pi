import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt, loginWith } from "./helpers/uai9";

it("opens ZenMux key settings and authenticates the model listing", async () => {
	const { login, auth, requests } = loginAttempt("zenmux", " sk-zenmux-test ", () => Response.json({ data: [] }));
	expect(await login()).toBe("sk-zenmux-test");
	expect(auth.map(info => info.url)).toEqual(["https://zenmux.ai/settings/keys"]);
	expectBearerProbe(requests, "https://zenmux.ai/api/v1/models", "sk-zenmux-test");
});

it("rejects absent or blank ZenMux keys", async () => {
	await expect(loginAttempt("zenmux", "   ").login()).rejects.toThrow("API key is required");
	await expect(loginWith("zenmux", {})).rejects.toThrow("ZenMux login requires onPrompt callback");
});

it("surfaces ZenMux's model endpoint authentication failure", async () => {
	const { login } = loginAttempt("zenmux", "sk-zenmux-test", () => new Response("invalid key", { status: 401 }));
	await expect(login()).rejects.toThrow("ZenMux API key validation failed (401)");
});

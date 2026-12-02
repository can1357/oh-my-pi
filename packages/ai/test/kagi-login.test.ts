import { expect, it } from "bun:test";
import { loginAttempt, loginWith } from "./helpers/uai9";

it("opens Kagi API settings and trims the pasted key", async () => {
	const { login, auth } = loginAttempt("kagi", "  KG_test_key  ");
	expect(await login()).toBe("KG_test_key");
	expect(auth.map(info => info.url)).toEqual(["https://kagi.com/settings/api"]);
});

it("rejects absent or blank Kagi keys", async () => {
	await expect(loginAttempt("kagi", "   ").login()).rejects.toThrow("API key is required");
	await expect(loginWith("kagi", {})).rejects.toThrow("Kagi login requires onPrompt callback");
});

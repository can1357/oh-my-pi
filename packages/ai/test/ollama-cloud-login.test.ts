import { expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { loginAttempt, loginWith } from "./helpers/uai9";

it("opens Ollama Cloud key settings and trims the pasted key", async () => {
	const { login, auth } = loginAttempt("ollama-cloud", " ollama-cloud-key ");
	expect(await login()).toBe("ollama-cloud-key");
	expect(auth.map(info => info.url)).toEqual(["https://ollama.com/settings/keys"]);
});

it("rejects absent or blank Ollama Cloud keys", async () => {
	await expect(loginAttempt("ollama-cloud", "   ").login()).rejects.toBeInstanceOf(AIError.ApiKeyRequiredError);
	await expect(loginWith("ollama-cloud", {})).rejects.toBeInstanceOf(AIError.OnPromptRequiredError);
});

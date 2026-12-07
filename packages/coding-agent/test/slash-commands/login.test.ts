import { describe, expect, it, vi } from "bun:test";
import { OAuthManualInputManager } from "@oh-my-pi/pi-coding-agent/modes/oauth-manual-input";
import { tuiSlash } from "../helpers/codingagen-29";

const harness = (manualInput = new OAuthManualInputManager()) =>
	tuiSlash({
		oauthManualInput: manualInput,
		showOAuthSelector: vi.fn(async (_mode: string, _provider?: string) => {}),
	});

describe("/login slash command", () => {
	it("submits a manual callback URL to the pending login without opening the selector", async () => {
		const manualInput = new OAuthManualInputManager();
		const callbackUrl = "http://localhost:1455/auth/callback?code=abc&state=xyz";
		const pending = manualInput.waitForInput("openai-codex");
		const h = harness(manualInput);
		expect(await h.run(`/login ${callbackUrl}`)).toBe(true);
		expect(h.showOAuthSelector).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith("OAuth callback received; completing login…");
		expect(await pending).toBe(callbackUrl);
	});

	it("warns when no pending login exists for a manual callback", async () => {
		const h = harness();
		expect(await h.run("/login http://localhost/callback")).toBe(true);
		expect(h.showOAuthSelector).not.toHaveBeenCalled();
		expect(h.showWarning).toHaveBeenCalledWith("No OAuth login is waiting for a manual callback.");
	});

	it.each([
		["/login", undefined],
		["/login kagi", "kagi"],
	])("routes %j to the login selector for provider %p", async (input, provider) => {
		const h = harness();
		expect(await h.run(input)).toBe(true);
		expect(h.showOAuthSelector.mock.calls).toEqual([provider ? ["login", provider] : ["login"]]);
	});
});

import { describe, expect, it } from "bun:test";
import { isGitHubCopilotPolicyDenial } from "@oh-my-pi/pi-ai/error";
import { rewriteCopilotError } from "@oh-my-pi/pi-ai/utils/http-inspector";

function errorWithStatus(status: number, message = `${status} Unauthorized`, code?: string) {
	return Object.assign(new Error(message), { status, ...(code === undefined ? {} : { code }) });
}

const rewrite = (status: number, message = `${status} Forbidden`) =>
	rewriteCopilotError(message, errorWithStatus(status), "github-copilot");

describe("rewriteCopilotError", () => {
	it("keeps the message for other providers, non-auth statuses, and GitHub's 400 model rejections", () => {
		expect(rewriteCopilotError("some error", errorWithStatus(401), "openai")).toBe("some error");
		expect(rewrite(500, "server error")).toBe("server error");
		for (const [code, message] of [
			["model_not_supported", "400 The requested model is not supported."],
			[
				"model_not_available_for_integrator",
				'400 The requested model is not available for integrator "opencode". Available models: [gpt-4.1 claude-opus-4.7 gpt-5.5]',
			],
		] as const) {
			expect(rewriteCopilotError(message, errorWithStatus(400, message, code), "github-copilot")).toBe(message);
		}
	});

	it("rewrites 401 as an auth failure and 403 as access denied without the login hint", () => {
		const unauthorized = rewrite(401, "401 Unauthorized: ...");
		expect(unauthorized).toContain("GitHub Copilot authentication failed (HTTP 401)");
		expect(unauthorized).toContain("/login github-copilot");
		// 403 must not read as an auth failure, or the credential gets removed.
		const forbidden = rewrite(403);
		expect(forbidden).toContain("GitHub Copilot access denied (HTTP 403)");
		expect(forbidden).not.toContain("GitHub Copilot authentication failed");
		expect(forbidden).not.toContain("/login github-copilot");
	});
});

describe("isGitHubCopilotPolicyDenial", () => {
	it.each([
		// Copilot 403s survive plan/model denials, by status or by the rewrite text alone.
		["github-copilot", 403, "403 Forbidden", true],
		["github-copilot", undefined, rewrite(403), true],
		// Revoked credentials (401) must still be wiped.
		["github-copilot", 401, rewrite(401), false],
		["openai", 403, "403 Forbidden", false],
		["github-copilot", 500, "server error", false],
		["github-copilot", undefined, undefined, false],
	] as const)("%s status %p → %p", (provider, status, message, expected) => {
		expect(isGitHubCopilotPolicyDenial(provider, status, message)).toBe(expected);
	});
});

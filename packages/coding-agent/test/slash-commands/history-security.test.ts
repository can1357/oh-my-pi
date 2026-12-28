import { describe, expect, it } from "bun:test";
import { shouldSkipHistory } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";

describe("shouldSkipHistory — security filter for slash command history", () => {
	// Every /login with arguments is skipped: parseCallbackInput() accepts redirect URLs, query
	// strings, and raw auth codes, and `:` separates the command name like a space.
	it.each([
		"/login http://localhost:1455/auth/callback?code=abc&state=xyz",
		"/login anthropic",
		"/login raw-auth-code-xyz",
		"/login:?code=abc&state=xyz",
		"/join omp://share/abc123def456...",
		"/join omp:abc123def456...",
		"/mcp add myserver --url http://x --token sk-secret123",
	])("skips %j, which can carry a secret", input => {
		expect(shouldSkipHistory(input)).toBe(true);
	});

	it.each([
		"/login",
		"/join",
		"/mcp add myserver --url http://x",
		"/mcp list",
		"/plan do something",
		"just a prompt",
		"",
	])("keeps %j", input => {
		expect(shouldSkipHistory(input)).toBe(false);
	});
});

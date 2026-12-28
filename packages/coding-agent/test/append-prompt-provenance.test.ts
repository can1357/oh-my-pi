import { expect, it } from "bun:test";
import { composeAppendPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";

it("separates user instructions from server-controlled text without changing Markdown", () => {
	const memory = "memory guidance";
	const server = "## MCP Server Instructions\n\nKeep the hard break.  \nNext line.\n<server>";
	const user = "Keep this hard break.  \nNext line.\n\n\n| left | right |\n{{literal}} <user> & value\n";
	const composed = composeAppendPrompt([memory, server], user) ?? "";
	expect(composed.startsWith(`${memory}\n\n${server}\n\n## User Instructions\n\n`)).toBe(true);
	expect(composed.slice(-user.length)).toBe(user);
});

it("frames nothing when either side is absent", () => {
	expect(composeAppendPrompt([], "Reply in English.")).toBe("Reply in English.");
	expect(composeAppendPrompt(["memory", "MCP"], "\n  \n")).toBe("memory\n\nMCP");
	expect(composeAppendPrompt([])).toBeUndefined();
});

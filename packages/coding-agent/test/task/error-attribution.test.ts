import { describe, expect, it } from "bun:test";
import { attributeSubagentError } from "@oh-my-pi/pi-coding-agent/task/error-attribution";

describe("attributeSubagentError", () => {
	it.each([
		// Misrouted subagent failures name their transport.
		[
			"Connect error invalid_argument: Error",
			{ provider: "cursor", model: "cursor/default" },
			"[cursor/cursor/default] Connect error invalid_argument: Error",
		],
		[
			undefined,
			{ provider: "anthropic", model: "claude-sonnet-4-5" },
			"[anthropic/claude-sonnet-4-5] Subagent failed",
		],
		["   ", undefined, "Subagent failed"],
		// The provider's original text is preserved verbatim.
		["  first line\nsecond line  ", undefined, "  first line\nsecond line  "],
		["boom", undefined, "boom"],
		["boom", {}, "boom"],
		// No prefix when the message already names the provider.
		[
			"Cursor stream ended before turnEnded",
			{ provider: "cursor", model: "gpt-5" },
			"Cursor stream ended before turnEnded",
		],
		["boom", { model: "gpt-5" }, "[gpt-5] boom"],
		["boom", { provider: "openai" }, "[openai] boom"],
	])("%p with %p → %p", (message, identity, expected) => {
		expect(attributeSubagentError(message, identity)).toBe(expected);
	});
});

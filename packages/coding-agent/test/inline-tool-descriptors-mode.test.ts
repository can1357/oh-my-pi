import { expect, test } from "bun:test";
import { shouldInlineToolDescriptors } from "@oh-my-pi/pi-coding-agent/config/inline-tool-descriptors-mode";

test.each([
	["on", "claude-opus-4-8", true],
	["on", undefined, true],
	["off", "gemini-3-pro", false],
	["auto", "gemini-3-pro", true],
	["auto", "gemini-3.1-flash", true],
	// Namespaced/aggregator ids fold onto the gemini lineage too.
	["auto", "openrouter/google/gemini-3-pro", true],
	["auto", "claude-opus-4-8", false],
	["auto", "gpt-5.4", false],
	["auto", undefined, false],
	[undefined, "gemini-3-pro", true],
	[undefined, "claude-opus-4-8", false],
] as const)("shouldInlineToolDescriptors(%p, %p) is %p", (mode, model, expected) => {
	expect(shouldInlineToolDescriptors(mode, model)).toBe(expected);
});

import { describe, expect, test } from "bun:test";
import {
	getBracketStrippedModelIdCandidates,
	getLongestModelLikeIdSegment,
	getModelLikeIdSegments,
	stripBracketedModelIdAffixes,
} from "@oh-my-pi/pi-catalog/identity/id";

describe("model-like id segments", () => {
	test.each([
		["openrouter/anthropic/claude-3.5-sonnet", ["claude-3.5-sonnet"]],
		// `random-text` lacks a family prefix; `claude` (no digit) is dropped.
		["random-text claude gemini-2", ["gemini-2"]],
		// Longest first with lexicographic tie-break.
		["claude-3 claude-3-5-haiku claude-2", ["claude-3-5-haiku", "claude-2", "claude-3"]],
		// Whitespace and case normalize before matching.
		["  GLM-4.5-Air   GEMINI-2  ", ["glm-4.5-air", "gemini-2"]],
		["", []],
		["just some words", []],
	])("segments of %j", (id, expected) => {
		expect(getModelLikeIdSegments(id)).toEqual(expected);
	});

	test("the longest segment is the first segment, or undefined", () => {
		expect(getLongestModelLikeIdSegment("[Kiro] claude-3 claude-3-5-sonnet")).toBe("claude-3-5-sonnet");
		expect(getLongestModelLikeIdSegment("vendor/unknown-tag")).toBeUndefined();
	});
});

describe("bracketed affixes", () => {
	test.each([
		["claude-opus-4-8", []],
		["[Kiro] claude-opus-4-8", ["claude-opus-4-8"]],
		// Both ends first, then each side, in preference order.
		[
			"[gcli转] gemini-3.1-pro-preview [假流]",
			["gemini-3.1-pro-preview", "gemini-3.1-pro-preview [假流]", "[gcli转] gemini-3.1-pro-preview"],
		],
	])("candidates of %j", (id, expected) => {
		expect(getBracketStrippedModelIdCandidates(id)).toEqual(expected);
	});

	test("supports full-width brackets", () => {
		expect(stripBracketedModelIdAffixes("【供应商】 deepseek-v3 【限时】")).toBe("deepseek-v3");
	});
});

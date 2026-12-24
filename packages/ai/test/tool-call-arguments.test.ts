import { describe, expect, it } from "bun:test";
import type { Tool, ToolCall } from "@oh-my-pi/pi-ai/types";
import {
	copyTruncatedToolCallArguments,
	INVALID_ARGUMENTS_RAW_LIMIT,
	isTruncatedToolCallArguments,
	parseToolCallArguments,
} from "@oh-my-pi/pi-ai/utils/tool-call-arguments";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";

const TRUNCATION_HINT =
	"Hint: The JSON appears truncated (cut off mid-payload, likely by an output token limit). Retry with a smaller payload or split the operation into smaller calls.";

const tool: Tool = {
	name: "write",
	description: "Write a file",
	parameters: { type: "object" },
};

function makeCall(args: ToolCall["arguments"]): ToolCall {
	return { type: "toolCall", id: "call_1", name: "write", arguments: args };
}

function validationErrorMessage(args: ToolCall["arguments"]): string {
	try {
		validateToolArguments(tool, makeCall(args));
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	throw new Error("Expected validateToolArguments to throw");
}

describe("truncated tool-call JSON diagnostic hint", () => {
	it("adds the truncation hint for short truncated JSON", () => {
		const raw = '{"path":"a.txt","content":"cut mid-string';
		const parsed = parseToolCallArguments(raw);
		expect(parsed).toEqual({ __parseError: expect.any(String), __rawJson: raw });
		expect(Object.keys(parsed)).toEqual(["__parseError", "__rawJson"]);
		const message = validationErrorMessage(parsed);
		expect(message).toContain("Tool call arguments are not valid JSON.");
		expect(message).toContain(TRUNCATION_HINT);
	});

	it("keeps the truncation hint for long truncated JSON after bounding __rawJson", () => {
		const raw = `{"path":"long.txt","content":"${"x".repeat(2000)}`;
		const parsed = parseToolCallArguments(raw);
		expect(parsed).toEqual({
			__parseError: expect.any(String),
			__rawJson: expect.stringMatching(/^\{"path":"long\.txt","content":"x+… \[truncated \d+ chars\]$/),
		});
		expect(Object.keys(parsed)).toEqual(["__parseError", "__rawJson"]);
		expect(
			String((parsed as Record<string, unknown>).__rawJson).startsWith(raw.slice(0, INVALID_ARGUMENTS_RAW_LIMIT)),
		).toBe(true);
		expect(isTruncatedToolCallArguments(parsed)).toBe(true);
		const message = validationErrorMessage(parsed);
		expect(message).toContain("Tool call arguments are not valid JSON.");
		expect(message).toContain(TRUNCATION_HINT);
	});

	it("preserves the truncation marker when copied to a cloned arguments object", () => {
		const raw = `{"path":"long.txt","content":"${"y".repeat(1200)}`;
		const parsed = parseToolCallArguments(raw);
		const cloned = { ...parsed };
		expect(isTruncatedToolCallArguments(cloned)).toBe(false);
		copyTruncatedToolCallArguments(cloned, parsed);
		expect(isTruncatedToolCallArguments(cloned)).toBe(true);
		expect(validationErrorMessage(cloned)).toContain(TRUNCATION_HINT);
	});

	it("omits the truncation hint for long malformed JSON past the 512-char bound", () => {
		const raw = `{"content":"${"a".repeat(680)}" nope}`;
		const parsed = parseToolCallArguments(raw);
		expect(isTruncatedToolCallArguments(parsed)).toBe(false);
		const message = validationErrorMessage(parsed);
		expect(message).toContain("Tool call arguments are not valid JSON.");
		expect(message).not.toContain(TRUNCATION_HINT);
	});

	it("omits the truncation hint for short malformed JSON and empty __rawJson", () => {
		const malformed = { __parseError: "Expected ',' or '}' in object", __rawJson: '{"value":"ok" nope}' };
		expect(isTruncatedToolCallArguments(malformed)).toBe(false);
		const malformedMessage = validationErrorMessage(malformed);
		expect(malformedMessage).toContain("Tool call arguments are not valid JSON.");
		expect(malformedMessage).not.toContain(TRUNCATION_HINT);

		const empty = { __parseError: "Unexpected end of JSON input", __rawJson: "" };
		expect(isTruncatedToolCallArguments(empty)).toBe(false);
		const emptyMessage = validationErrorMessage(empty);
		expect(emptyMessage).toContain("Tool call arguments are not valid JSON.");
		expect(emptyMessage).not.toContain(TRUNCATION_HINT);
	});

	it("adds the truncation hint for hand-constructed short truncated diagnostics", () => {
		const diagnostic = {
			__parseError: "Unexpected end of JSON input",
			__rawJson: '{"path":"a.txt","content":"cut',
		};
		expect(isTruncatedToolCallArguments(diagnostic)).toBe(true);
		const message = validationErrorMessage(diagnostic);
		expect(message).toContain("Tool call arguments are not valid JSON.");
		expect(message).toContain(TRUNCATION_HINT);
	});
});

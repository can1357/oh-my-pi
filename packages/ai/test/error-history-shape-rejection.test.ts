import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";

function failure(
	errorMessage: string | undefined,
	errorStatus: number | undefined,
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		errorStatus,
		timestamp: 0,
		...overrides,
	};
}

describe("AIError.isHistoryShapeRejection", () => {
	it.each<[string, string | undefined, number | undefined]>([
		["tool pairing", "400 invalid_request_error: messages.1: tool_use ids without tool_result", 400],
		[
			"tool call follow-up",
			"400 invalid_request_error: An assistant message with 'tool_calls' must be followed by tool messages",
			400,
		],
		["unprocessable message shape", "422 Unprocessable Entity: bad message shape", 422],
		["bare 400 status", undefined, 400],
		["status-less bad-request marker", "invalid_request_error: messages.3: unexpected role", undefined],
	])("accepts %s", (_label, errorMessage, errorStatus) => {
		expect(AIError.isHistoryShapeRejection(failure(errorMessage, errorStatus))).toBe(true);
	});

	it.each<[string, string | undefined, number | undefined]>([
		["a rate limit", "429 Too Many Requests", 429],
		["a server error", "500 Internal Server Error", 500],
		["an auth failure on 400", "400 Bad Request: invalid api key", 400],
		["a context overflow", "400 invalid_request_error: context_length_exceeded", 400],
		["a reasoning effort option", "400 invalid_request_error: reasoning_effort invalid", 400],
		[
			"an output budget option",
			"400 invalid_request_error: max_tokens: 64001 > 64000, which is the maximum allowed number of output tokens",
			400,
		],
		["a tool input schema", "400 invalid_request_error: tools.0.custom.input_schema: JSON schema is invalid", 400],
		[
			"function parameters",
			"400 invalid_request_error: tools[1].function.parameters: missing required property",
			400,
		],
		["a schema property", "400 invalid_request_error: input_schema.properties.path: invalid type", 400],
		["duplicate tool names", "400 invalid_request_error: tools: Tool names must be unique", 400],
		[
			"a signed-content replay",
			"400 messages.1.content.0: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified",
			400,
		],
		["status-less text without a bad-request marker", "socket hang up", undefined],
	])("rejects %s", (_label, errorMessage, errorStatus) => {
		expect(AIError.isHistoryShapeRejection(failure(errorMessage, errorStatus))).toBe(false);
	});

	it("rejects already-classified grammar failures and turns that did not fail", () => {
		const grammar = failure("400 Bad Request: invalid grammar", 400, {
			errorId: AIError.create(AIError.Flag.Grammar),
		});
		expect(AIError.isHistoryShapeRejection(grammar)).toBe(false);

		const stopped = failure(undefined, 400, { stopReason: "stop" });
		expect(AIError.isHistoryShapeRejection(stopped)).toBe(false);
	});
});

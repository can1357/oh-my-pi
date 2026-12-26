import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Context, Model, ModelSpec, Tool, ToolCall } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	INVALID_ARGUMENTS_RAW_LIMIT,
	isTruncatedToolCallArguments,
	parseToolCallArguments,
} from "@oh-my-pi/pi-ai/utils/tool-call-arguments";
import { withDefusedToolMarkup } from "@oh-my-pi/pi-ai/utils/tool-markup-defuse";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const tool: Tool = {
	name: "write",
	description: "Write a file",
	parameters: { type: "object" },
};

const dsmlModel: Model<"openai-completions"> = buildModel({
	id: "deepseek-v4-flash",
	name: "deepseek-v4-flash",
	api: "openai-completions",
	provider: "llama.cpp",
	baseUrl: "http://127.0.0.1:8080/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8_192,
} as ModelSpec<"openai-completions">);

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

function expectRetryGuidance(message: string): void {
	expect(message).toContain("Tool call arguments are not valid JSON.");
	expect(message).toContain("ended before completion");
	expect(message).toContain("smaller payload");
}

function expectNoRetryGuidance(message: string): void {
	expect(message).toContain("Tool call arguments are not valid JSON.");
	expect(message).not.toContain("ended before completion");
}

async function throughDefusedMarkup(raw: string): Promise<ToolCall> {
	const context: Context = {
		systemPrompt: ["Call tools as documented."],
		messages: [
			{ role: "user", content: "Read and echo.", timestamp: 0 },
			{
				role: "toolResult",
				toolCallId: "call_read",
				toolName: "read",
				content: [{ type: "text", text: "<|DSML|tool_calls>" }],
				isError: false,
				timestamp: 0,
			},
		],
	};
	const reply = withDefusedToolMarkup(dsmlModel, context, wire => {
		const sent = wire.messages[1]!;
		const defusedOpen = sent.role === "toolResult" && sent.content[0]?.type === "text" ? sent.content[0].text : "";
		const call = makeCall(parseToolCallArguments(raw.replace("<|DSML|tool_calls>", defusedOpen)));
		const message: AssistantMessage = {
			role: "assistant",
			content: [call],
			api: dsmlModel.api,
			provider: dsmlModel.provider,
			model: dsmlModel.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 0,
		};
		const inner = new AssistantMessageEventStream();
		inner.push({ type: "start", partial: message });
		inner.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
		inner.push({ type: "done", reason: "toolUse", message });
		return inner;
	});
	const result = await reply.result();
	const block = result.content.find((entry): entry is ToolCall => entry.type === "toolCall");
	if (!block) throw new Error("Expected a toolCall block");
	return block;
}

describe("truncated tool-call JSON diagnostic hint", () => {
	it("adds retry guidance for short incomplete JSON", () => {
		const raw = '{"path":"a.txt","content":"cut mid-string';
		const parsed = parseToolCallArguments(raw);
		expect(parsed).toEqual({ __parseError: expect.any(String), __rawJson: raw });
		expect(Object.keys(parsed)).toEqual(["__parseError", "__rawJson"]);
		expectRetryGuidance(validationErrorMessage(parsed));
	});

	it("keeps retry guidance for long incomplete JSON after bounding __rawJson", () => {
		const raw = `{"path":"long.txt","content":"${"x".repeat(2000)}`;
		const parsed = parseToolCallArguments(raw);
		expect(parsed).toEqual({
			__parseError: expect.any(String),
			__rawJson: expect.stringMatching(/^\{"path":"long\.txt","content":"x+… \[truncated \d+ chars\]$/),
		});
		expect(Object.keys(parsed)).toEqual(["__parseError", "__rawJson"]);
		expect(String(parsed.__rawJson).startsWith(raw.slice(0, INVALID_ARGUMENTS_RAW_LIMIT))).toBe(true);
		expect(isTruncatedToolCallArguments(parsed)).toBe(true);
		expectRetryGuidance(validationErrorMessage(parsed));
	});

	it("preserves incomplete vs malformed classification across withDefusedToolMarkup rewrites", async () => {
		const incompleteRaw = `{"path":"long.txt","content":"<|DSML|tool_calls>${"x".repeat(700)}`;
		const incompleteCall = await throughDefusedMarkup(incompleteRaw);
		expect(String(incompleteCall.arguments.__rawJson)).toContain("<|DSML|tool_calls>");
		expect(isTruncatedToolCallArguments(incompleteCall.arguments)).toBe(true);
		expectRetryGuidance(validationErrorMessage(incompleteCall.arguments));

		const malformedRaw = `{"path":"long.txt","content":"<|DSML|tool_calls>${"a".repeat(700)}" nope}`;
		const malformedCall = await throughDefusedMarkup(malformedRaw);
		expect(String(malformedCall.arguments.__rawJson)).toContain("<|DSML|tool_calls>");
		expect(isTruncatedToolCallArguments(malformedCall.arguments)).toBe(false);
		expectNoRetryGuidance(validationErrorMessage(malformedCall.arguments));
	});

	it("omits retry guidance for long malformed JSON past the 512-char bound", () => {
		const raw = `{"content":"${"a".repeat(680)}" nope}`;
		const parsed = parseToolCallArguments(raw);
		expect(isTruncatedToolCallArguments(parsed)).toBe(false);
		expectNoRetryGuidance(validationErrorMessage(parsed));
	});

	it("omits retry guidance when a shifted truncated preview has no WeakMap marker", () => {
		const shifted = {
			__parseError: "Expected ',' or '}' in object",
			__rawJson: `{"content":"${"a".repeat(498)}… [truncated 100 chars]`,
		};
		expect(isTruncatedToolCallArguments(shifted)).toBe(false);
		expectNoRetryGuidance(validationErrorMessage(shifted));
	});

	it("omits retry guidance for short malformed JSON and empty __rawJson", () => {
		const malformed = { __parseError: "Expected ',' or '}' in object", __rawJson: '{"value":"ok" nope}' };
		expect(isTruncatedToolCallArguments(malformed)).toBe(false);
		expectNoRetryGuidance(validationErrorMessage(malformed));

		const empty = { __parseError: "Unexpected end of JSON input", __rawJson: "" };
		expect(isTruncatedToolCallArguments(empty)).toBe(false);
		expectNoRetryGuidance(validationErrorMessage(empty));
	});

	it("adds retry guidance for hand-constructed short incomplete diagnostics", () => {
		const diagnostic = {
			__parseError: "Unexpected end of JSON input",
			__rawJson: '{"path":"a.txt","content":"cut',
		};
		expect(isTruncatedToolCallArguments(diagnostic)).toBe(true);
		expectRetryGuidance(validationErrorMessage(diagnostic));
	});
});

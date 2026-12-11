import { describe, expect, it } from "bun:test";
import {
	adoptReplayedOpaqueReasoning,
	encodeResponse,
	encodeStream,
	parseRequest,
} from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { convertOpenAICodexResponsesTools } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage, AssistantMessageEvent, Model, ToolCall } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createCodexModel } from "./helpers";
import { testModel } from "./helpers/uai7";
import { assistant, eventsFor, rawStream, readSse, streamOf, usage } from "./helpers/tai7";

const chatAssistant = (content: AssistantMessage["content"] = [], overrides: Partial<AssistantMessage> = {}) =>
	assistant(content, { api: "openai-completions", provider: "openai", model: "gpt-test", ...overrides });

interface ChatChunk {
	id: string;
	object: string;
	model: string;
	choices: Array<{ index: number; delta: Record<string, unknown>; logprobs: unknown; finish_reason: string | null }>;
}
interface ToolDelta {
	index: number;
	id?: string;
	function?: { name?: string; arguments?: string; thought_signature?: string };
	extra_content?: unknown;
}

async function encodeChunks(events: AssistantMessageEvent[], model = "gpt-5.2") {
	const frames = await readSse(encodeStream(streamOf(events), model));
	const chunks = frames.filter(frame => frame.raw !== "[DONE]").map(frame => frame.data as unknown as ChatChunk);
	const toolDeltas = chunks.flatMap(chunk => (chunk.choices?.[0]?.delta.tool_calls as ToolDelta[] | undefined) ?? []);
	return { frames, chunks, toolDeltas };
}

/** A user→assistant(tool_call)→tool exchange whose call carries `call` fields. */
const toolTurn = (call: Record<string, unknown>, tool: Record<string, unknown> = {}) => [
	{ role: "user", content: "go" },
	{
		role: "assistant",
		content: null,
		tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" }, ...call }],
	},
	{ role: "tool", tool_call_id: "c1", content: "ok", ...tool },
];

describe("auth-gateway openai-chat: parseRequest", () => {
	it.each([false, true, undefined])("preserves strict=%p through the gateway to Codex", strict => {
		const parsed = parseRequest({
			model: "test-model",
			messages: [{ role: "user", content: "Find the config file" }],
			tools: [
				{
					type: "function",
					function: {
						name: "search_files",
						...(strict !== undefined && { strict }),
						parameters: {
							type: "object",
							properties: { query: { type: "string" }, path: { type: "string" } },
							required: ["query"],
						},
					},
				},
			],
		});
		const [wire] = convertOpenAICodexResponsesTools(parsed.context.tools ?? [], createCodexModel("gpt-5.5"));
		if (wire.type !== "function") throw new Error("Expected function tool");
		if (strict === undefined) expect(wire).not.toHaveProperty("strict");
		else expect(wire.strict).toBe(strict);
		expect(wire.parameters.required).toEqual(strict ? ["query", "path"] : ["query"]);
	});

	it("converts a full request into a Context", () => {
		const parsed = parseRequest({
			model: "gpt-5.2",
			messages: [
				{ role: "system", content: "you are X" },
				{ role: "system", content: "also Y" },
				{ role: "user", content: "hi" },
				{
					role: "assistant",
					content: "hello",
					tool_calls: [
						{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"a"}' } },
						{ id: "call_2", type: "function", function: { name: "broken", arguments: "not-json" } },
					],
				},
				{ role: "tool", tool_call_id: "call_1", content: "result-text" },
			],
			tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
			stream: true,
			max_tokens: 512,
			max_completion_tokens: 1024,
			temperature: 0.2,
			top_p: 0.9,
			stop: ["\n\n"],
			tool_choice: { type: "function", function: { name: "lookup" } },
			response_format: { type: "json_object" },
			stream_options: { include_usage: true },
		});

		expect(parsed).toMatchObject({ modelId: "gpt-5.2", stream: true });
		expect(parsed.context.systemPrompt).toEqual(["you are X\n\nalso Y"]);
		expect(parsed.context.messages).toMatchObject([
			{ role: "user" },
			{
				role: "assistant",
				api: "openai-completions",
				provider: "openai",
				model: "gpt-5.2",
				content: [
					{ type: "text", text: "hello" },
					{ type: "toolCall", id: "call_1", name: "lookup", arguments: { q: "a" } },
					// Un-parseable args fall back to __raw passthrough.
					{ type: "toolCall", arguments: { __raw: "not-json" } },
				],
			},
			// toolName is back-resolved from the prior tool_calls; Google requires it non-empty.
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "lookup",
				content: [{ type: "text", text: "result-text" }],
			},
		]);
		expect(parsed.context.tools?.map(tool => tool.name)).toEqual(["lookup"]);
		// max_completion_tokens wins over max_tokens.
		expect(parsed.options).toMatchObject({
			maxOutputTokens: 1024,
			temperature: 0.2,
			topP: 0.9,
			stopSequences: ["\n\n"],
			toolChoice: { name: "lookup" },
			responseFormat: { type: "json_object" },
			extra: { includeStreamingUsage: true },
		});
	});

	it.each([
		{
			name: "per-call extra_content",
			call: { extra_content: { google: { thought_signature: "sig-123" } } },
			native: "sig-123",
			compatible: { perCall: { google: { thought_signature: "sig-123" } } },
		},
		{
			name: "function-level",
			call: { function: { name: "lookup", arguments: "{}", thought_signature: "sig-fn" } },
			native: "sig-fn",
			compatible: { function: "sig-fn" },
		},
	])("replays a client's $name Gemini signature in the form each transport sends", ({ call, native, compatible }) => {
		const context = parseRequest({ model: "gemini", messages: toolTurn(call) }).context;
		const replayedSignature = (model: Model) => {
			const adopted = structuredClone(context);
			adoptReplayedOpaqueReasoning(adopted, model);
			const replayed = transformMessages(adopted.messages, model).find(message => message.role === "assistant");
			const toolCall =
				replayed?.role === "assistant" ? replayed.content.find(part => part.type === "toolCall") : undefined;
			return toolCall?.type === "toolCall" ? toolCall.thoughtSignature : undefined;
		};
		const nativeModel = getBundledModel("google", "gemini-2.5-pro");
		const compatibleModel = getBundledModel("kilo", "google/gemini-2.5-pro");
		if (!nativeModel || !compatibleModel) throw new Error("expected bundled Gemini models");
		expect(replayedSignature(nativeModel)).toBe(native);
		expect(JSON.parse(replayedSignature(compatibleModel) ?? "null")).toEqual(compatible);
	});

	it("sends an echoed thinking_blocks trace to the SubQ model on its reasoning field", () => {
		const trace = "rt1.0.QUJDREVGRw==";
		const subq = testModel({
			id: "subq-savant-1.4",
			api: "openai-completions",
			provider: "subq",
			baseUrl: "https://api.subq.ai/v1",
			reasoning: true,
		});
		const { context } = parseRequest({
			model: subq.id,
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "done", thinking_blocks: [{ type: "redacted_thinking", data: trace }] },
				{ role: "user", content: "again" },
			],
		});
		adoptReplayedOpaqueReasoning(context, subq);
		const wire = convertMessages(subq, context, subq.compat).find(message => message.role === "assistant");
		expect(wire).toMatchObject({ role: "assistant", content: "done", reasoning: trace });
		expect(wire).not.toHaveProperty("thinking_blocks");
	});

	it("never adopts an rt1 trace as another model's own reasoning", () => {
		const trace = "rt1.0.QUJDREVGRw==";
		const claude = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!claude) throw new Error("expected a bundled Claude model");
		const { context } = parseRequest({
			model: claude.id,
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "done", thinking_blocks: [{ type: "redacted_thinking", data: trace }] },
				{ role: "user", content: "again" },
			],
		});
		adoptReplayedOpaqueReasoning(context, claude);
		const replayed = transformMessages(context.messages, claude);
		expect(JSON.stringify(replayed)).not.toContain(trace);
	});

	it("coerces content:null to empty content, except on the legacy function role (Codex #10956)", () => {
		const parsed = parseRequest({
			model: "gpt-5.2",
			messages: [
				{ role: "user", content: null },
				{ role: "function", name: "lookup", content: null },
			],
		});
		expect(parsed.context.messages).toMatchObject([
			{ role: "user", content: [] },
			{ role: "toolResult", toolName: "lookup", content: [{ type: "text", text: "" }] },
		]);
	});

	it("forwards input_audio parts as audio content instead of dropping the recording", () => {
		const parsed = parseRequest({
			model: "gemini",
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "transcribe" },
						{ type: "input_audio", input_audio: { data: "bXAz", format: "mp3" } },
						{ type: "input_audio", input_audio: { data: "d2F2", format: "wav" } },
					],
				},
			],
		});
		expect(parsed.context.messages[0]?.content).toEqual([
			{ type: "text", text: "transcribe" },
			{ type: "audio", data: "bXAz", mimeType: "audio/mpeg" },
			{ type: "audio", data: "d2F2", mimeType: "audio/wav" },
		]);
	});

	it("rejects raw explicit prompt-cache controls instead of silently dropping them", () => {
		for (const body of [
			{ messages: [{ role: "user", content: "hi" }], prompt_cache_options: { mode: "explicit", ttl: "30m" } },
			{
				messages: [
					{ role: "user", content: [{ type: "text", text: "hi", prompt_cache_breakpoint: { mode: "explicit" } }] },
				],
			},
		]) {
			expect(() => parseRequest({ model: "gpt-5.6", ...body })).toThrow(
				"prompt_cache_options and prompt_cache_breakpoint are unsupported",
			);
		}
	});

	it("rejects missing required fields and falls back to max_tokens", () => {
		expect(() => parseRequest({ messages: [] })).toThrow(/model/);
		expect(() => parseRequest({ model: "x" })).toThrow(/messages/);
		const parsed = parseRequest({ model: "m", messages: [], max_tokens: 256 });
		expect(parsed.options.maxOutputTokens).toBe(256);
		expect(parsed.stream).toBe(false);
	});

	it("validates thinking_blocks instead of accepting any shape", () => {
		const message = (thinking_blocks: unknown) => ({
			model: "m",
			messages: [{ role: "assistant", content: "done", thinking_blocks }],
		});
		expect(() => parseRequest(message([{ type: "redacted_thinking", data: 42 }]))).toThrow();
		expect(() => parseRequest(message("redacted"))).toThrow();
		const parsed = parseRequest(message([{ type: "redacted_thinking", data: "rt1.0.QUJDREVGRw==" }]));
		expect(parsed.context.messages).toMatchObject([
			{ role: "assistant", content: [{ type: "redactedThinking", data: "rt1.0.QUJDREVGRw==" }, { type: "text" }] },
		]);
		// A non-trace redacted block has no reasoning field to replay on, so it is not stored.
		const nonTrace = parseRequest(message([{ type: "redacted_thinking", data: "QUJDREVGRw==" }]));
		expect(nonTrace.context.messages).toMatchObject([
			{ role: "assistant", content: [{ type: "text", text: "done" }] },
		]);
	});

	it("accepts assistant null content when replaying tool calls", () => {
		const parsed = parseRequest({ model: "m", messages: toolTurn({}) });
		expect(parsed.context.messages.slice(1)).toMatchObject([
			{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "lookup", arguments: {} }] },
			{ role: "toolResult", toolCallId: "c1", toolName: "lookup", content: [{ type: "text", text: "ok" }] },
		]);
	});

	it.each([
		{
			name: "honours an explicit wire `name` over back-resolution",
			tool: { name: "submit_move" },
			expected: "submit_move",
		},
		{ name: "treats an empty wire `name` as absent", tool: { name: "" }, expected: "lookup" },
		{ name: "leaves toolName empty for an orphan reply", tool: { tool_call_id: "orphan" }, expected: "" },
	])("$name", ({ tool, expected }) => {
		const result = parseRequest({ model: "m", messages: toolTurn({}, tool) }).context.messages.at(-1);
		expect(result).toMatchObject({ role: "toolResult", toolName: expected });
	});

	it("keeps persistent distinct from explicit reasoning off", () => {
		const parsed = parseRequest({
			model: "openai-codex/gpt-6.3-astra",
			messages: [{ role: "user", content: "hello" }],
			reasoning_effort: "persistent",
		});
		expect(parsed.options.reasoning).toBe(Effort.Persistent);
		expect(parsed.options.forceReasoningOff).not.toBe(true);
	});

	it('preserves reasoning_effort:"none" as an explicit reasoning-off request', () => {
		const parsed = parseRequest({
			model: "openai-codex/gpt-5.6-luna",
			messages: [{ role: "user", content: "hello" }],
			reasoning_effort: "none",
		});
		expect(parsed.options.reasoning).toBeUndefined();
		expect(parsed.options.forceReasoningOff).toBe(true);
	});
});

describe("auth-gateway openai-chat: encodeResponse", () => {
	it("serializes text + tool calls with finish_reason=tool_calls, dropping thinking", () => {
		const message = chatAssistant(
			[
				{ type: "text", text: "the answer is " },
				{ type: "thinking", thinking: "private reasoning" },
				{ type: "toolCall", id: "call_42", name: "compute", arguments: { x: 1 } },
			],
			{
				usage: usage({ input: 10, output: 20, cacheRead: 4, cacheWrite: 6, totalTokens: 40 }),
				stopReason: "toolUse",
			},
		);
		expect(encodeResponse(message, "gpt-5.2")).toMatchObject({
			id: expect.stringMatching(/^chatcmpl-/),
			object: "chat.completion",
			model: "gpt-5.2",
			choices: [
				{
					finish_reason: "tool_calls",
					message: {
						role: "assistant",
						content: "the answer is ",
						tool_calls: [
							{ id: "call_42", type: "function", function: { name: "compute", arguments: '{"x":1}' } },
						],
					},
				},
			],
			usage: {
				prompt_tokens: 20,
				prompt_tokens_details: { cached_tokens: 4 },
				completion_tokens: 20,
				total_tokens: 40,
			},
		});
	});

	it.each([
		{
			name: "a Google thought signature in tool-call metadata",
			thoughtSignature: "sig-google",
			wire: { extra_content: { google: { thought_signature: "sig-google" } } },
		},
		{
			name: "a stored function-level Gemini signature on the call's function",
			thoughtSignature: JSON.stringify({ function: "sig-fn" }),
			wire: { function: { name: "check", arguments: "{}", thought_signature: "sig-fn" } },
		},
	])("emits $name", ({ thoughtSignature, wire }) => {
		const message = chatAssistant([{ type: "toolCall", id: "c", name: "check", arguments: {}, thoughtSignature }], {
			stopReason: "toolUse",
		});
		expect(encodeResponse(message, "gemini-test")).toMatchObject({
			choices: [
				{
					message: {
						tool_calls: [{ id: "c", type: "function", function: { name: "check", arguments: "{}" }, ...wire }],
					},
				},
			],
		});
	});

	it("excludes encrypted rt1 traces from the non-streaming reasoning channel", () => {
		const message = chatAssistant([
			{ type: "redactedThinking", data: "rt1.0.QUJDREVGRw==" },
			{ type: "thinking", thinking: "plain reasoning" },
			{ type: "text", text: "done" },
		]);
		const response = encodeResponse(message, "gpt-5.2") as {
			choices: { message: Record<string, unknown> }[];
		};
		const wire = response.choices[0].message;
		expect(wire.reasoning_content).toBe("plain reasoning");
		expect(JSON.stringify(wire.reasoning_content)).not.toContain("rt1.0.");
		// Excluded from the readable channel, not dropped: serialized opaquely
		// like the streaming done-case so clients can retain and replay it.
		expect(wire.thinking_blocks).toEqual([{ type: "redacted_thinking", data: "rt1.0.QUJDREVGRw==" }]);
	});

	it("maps length stop reason and emits null content when text is empty", () => {
		expect(encodeResponse(chatAssistant([], { stopReason: "length" }), "gpt-test")).toMatchObject({
			choices: [{ finish_reason: "length", message: { content: null } }],
		});
	});
});

describe("auth-gateway openai-chat: encodeStream", () => {
	it("emits role chunk, text deltas, tool_call deltas with sequential indexes, then [DONE]", async () => {
		// toolcall_start looks up id/name in the partial by contentIndex.
		const partial = chatAssistant([
			{ type: "text", text: "" },
			{ type: "toolCall", id: "call_A", name: "tool_a", arguments: {}, thoughtSignature: "sig-stream" },
			{ type: "toolCall", id: "call_B", name: "tool_b", arguments: {} },
		]);
		const { frames, chunks, toolDeltas } = await encodeChunks([
			{ type: "text_start", contentIndex: 0, partial },
			{ type: "text_delta", contentIndex: 0, delta: "Hi ", partial },
			{ type: "text_delta", contentIndex: 0, delta: "there", partial },
			{ type: "text_end", contentIndex: 0, content: "Hi there", partial },
			{ type: "toolcall_start", contentIndex: 1, partial },
			{ type: "toolcall_delta", contentIndex: 1, delta: '{"a":', partial },
			{ type: "toolcall_delta", contentIndex: 1, delta: "1}", partial },
			{ type: "toolcall_start", contentIndex: 2, partial },
			{ type: "toolcall_delta", contentIndex: 2, delta: "{}", partial },
			{ type: "done", reason: "toolUse", message: { ...partial, stopReason: "toolUse" } },
		]);

		expect(frames.at(-1)?.raw).toBe("[DONE]");
		expect(chunks[0]).toMatchObject({
			object: "chat.completion.chunk",
			model: "gpt-5.2",
			choices: [{ delta: { role: "assistant" }, finish_reason: null }],
		});
		expect(new Set(chunks.map(chunk => chunk.id)).size).toBe(1);
		expect(
			chunks
				.map(chunk => chunk.choices[0].delta.content)
				.filter(Boolean)
				.join(""),
		).toBe("Hi there");
		// Wire indexes count tool calls (0, 1), not content indexes (1, 2).
		expect(toolDeltas.filter(delta => delta.id)).toMatchObject([
			{
				index: 0,
				id: "call_A",
				function: { name: "tool_a" },
				extra_content: { google: { thought_signature: "sig-stream" } },
			},
			{ index: 1, id: "call_B", function: { name: "tool_b" } },
		]);
		expect(toolDeltas.filter(delta => !delta.id).map(delta => [delta.index, delta.function?.arguments])).toEqual([
			[0, '{"a":'],
			[0, "1}"],
			[1, "{}"],
		]);
		expect(chunks.at(-1)?.choices[0]).toEqual({ index: 0, delta: {}, logprobs: null, finish_reason: "tool_calls" });
	});

	it("preserves encrypted traces opaquely at stream end, like encodeResponse, and not other redacted blocks", async () => {
		const trace = "rt1.0.QUJDREVGRw==";
		const message = chatAssistant([
			{ type: "redactedThinking", data: trace },
			{ type: "redactedThinking", data: "QUJDREVGRw==" },
			{ type: "text", text: "done" },
		]);
		const { chunks } = await encodeChunks([
			{ type: "text_delta", contentIndex: 1, delta: "done", partial: message },
			{ type: "done", reason: "stop", message },
		]);
		const deltas = chunks.map(chunk => chunk.choices[0].delta);
		expect(deltas).toContainEqual(
			expect.objectContaining({ thinking_blocks: [{ type: "redacted_thinking", data: trace }] }),
		);
		expect(deltas.filter(delta => "thinking_blocks" in delta)).toHaveLength(1);
		expect(
			deltas.some(delta => typeof delta.reasoning_content === "string" && delta.reasoning_content.includes("rt1")),
		).toBe(false);
		expect(chunks.at(-1)?.choices[0].finish_reason).toBe("stop");
	});

	it("emits settled tool arguments when the provider streams no argument deltas", async () => {
		const message = chatAssistant(
			[{ type: "toolCall", id: "call-weather", name: "get_weather", arguments: { city: "Paris" } }],
			{
				stopReason: "toolUse",
			},
		);
		const { toolDeltas } = await encodeChunks(eventsFor(message, { argumentDeltas: false }));
		expect(toolDeltas).toContainEqual({ index: 0, function: { arguments: '{"city":"Paris"}' } });
	});

	describe("emits a function-level Gemini signature exactly once", () => {
		const signedCall: ToolCall = {
			type: "toolCall",
			id: "call_portkey",
			name: "check",
			arguments: { value: "test" },
			thoughtSignature: JSON.stringify({ function: "sig-fn" }),
		};
		const signatureDeltas = async (startCall: ToolCall, settledCall: ToolCall = signedCall) => {
			const partial = chatAssistant([startCall]);
			const { toolDeltas } = await encodeChunks(
				[
					{ type: "toolcall_start", contentIndex: 0, partial },
					{ type: "toolcall_delta", contentIndex: 0, delta: '{"value":"test"}', partial },
					{ type: "toolcall_end", contentIndex: 0, toolCall: settledCall, partial },
					{
						type: "done",
						reason: "toolUse",
						message: { ...partial, content: [settledCall], stopReason: "toolUse" },
					},
				],
				"gemini-test",
			);
			return toolDeltas.filter(delta => delta.function?.thought_signature !== undefined || delta.extra_content);
		};

		it("on the start chunk when the call is signed from the start", async () => {
			expect(await signatureDeltas(signedCall)).toMatchObject([
				{ id: "call_portkey", function: { thought_signature: "sig-fn" } },
			]);
		});

		it("in the end correction when only the settled call carries it", async () => {
			const { thoughtSignature: _, ...unsignedCall } = signedCall;
			expect(await signatureDeltas(unsignedCall)).toEqual([{ index: 0, function: { thought_signature: "sig-fn" } }]);
		});

		it("in the end correction when the start chunk only carried extra_content", async () => {
			const perCall = { google: { thought_signature: "sig-google" } };
			const signed = await signatureDeltas(
				{ ...signedCall, thoughtSignature: JSON.stringify({ perCall }) },
				{ ...signedCall, thoughtSignature: JSON.stringify({ perCall, function: "sig-fn" }) },
			);
			expect(signed).toHaveLength(2);
			expect(signed[0]).toMatchObject({ id: "call_portkey", extra_content: perCall });
			expect(signed[0].function?.thought_signature).toBeUndefined();
			expect(signed[1]).toEqual({ index: 0, function: { thought_signature: "sig-fn" } });
		});
	});

	it("emits an error envelope when the stream errors", async () => {
		const error = chatAssistant([], { stopReason: "error", errorMessage: "upstream went away" });
		const { frames } = await encodeChunks([{ type: "error", reason: "error", error }], "gpt-test");
		// Role chunk, then the error envelope.
		expect(frames.map(frame => frame.data).slice(1)).toEqual([
			{ error: { message: "upstream went away", type: "upstream_error" } },
		]);
	});

	it("aborts the upstream gateway request when the client cancels the response body", async () => {
		const aborted: unknown[] = [];
		const never: AsyncIterable<AssistantMessageEvent> = {
			[Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
		};
		const requestController = new AbortController();
		const stream = encodeStream(rawStream(never, chatAssistant()), "gpt-test", undefined, {
			signal: requestController.signal,
			onCancel(reason) {
				aborted.push(reason);
				requestController.abort(reason);
			},
		});
		const reader = stream.getReader();
		expect((await reader.read()).done).toBe(false);
		await reader.cancel("client timeout");

		expect(aborted).toEqual(["client timeout"]);
		expect(requestController.signal.reason).toBe("client timeout");
	});
});

it("drops a trace from a turn that also carries a Gemini signature when the target is not SubQ", () => {
	const trace = "rt1.0.QUJDREVGRw==";
	const claude = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!claude) throw new Error("expected a bundled Claude model");
	const { context } = parseRequest({
		model: claude.id,
		messages: [
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				content: "done",
				tool_calls: [
					{
						id: "c1",
						type: "function",
						function: { name: "lookup", arguments: "{}" },
						extra_content: { google: { thought_signature: "sig-123" } },
					},
				],
				thinking_blocks: [{ type: "redacted_thinking", data: trace }],
			},
			{ role: "tool", tool_call_id: "c1", content: "ok" },
		],
	});
	adoptReplayedOpaqueReasoning(context, claude);
	const replayed = transformMessages(context.messages, claude);
	expect(JSON.stringify(replayed)).not.toContain(trace);
	expect(JSON.stringify(replayed)).toContain("sig-123");
});

it("accepts thinking_blocks: null", () => {
	const parsed = parseRequest({
		model: "m",
		messages: [{ role: "assistant", content: "done", thinking_blocks: null }],
	});
	expect(parsed.context.messages).toMatchObject([{ role: "assistant", content: [{ type: "text", text: "done" }] }]);
});

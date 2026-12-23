import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import {
	encodeResponse,
	encodeStream,
	type ParsedRequest,
	parseRequest,
} from "@oh-my-pi/pi-ai/providers/anthropic-messages-server";
import type { AssistantMessage, Model, ToolCall } from "@oh-my-pi/pi-ai/types";
import { type CursorExecResolvedCarrier, kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { withOfficialAnthropicEndpoint } from "./helpers";
import {
	assistant,
	eventsFor,
	readSse,
	type SseFrame,
	startGateway,
	streamOf,
	type UpstreamCall,
	usage,
} from "./helpers/tai7";

const HI = [{ role: "user", content: "hi" }];
const parse = (body: Record<string, unknown>) => parseRequest({ model: "m", max_tokens: 8, messages: HI, ...body });
const assistantOf = (parsed: ParsedRequest) => parsed.context.messages.find(message => message.role === "assistant");

function resolvedTodo(): ToolCall {
	const call: ToolCall = { type: "toolCall", id: "call_todo", name: "todo", arguments: { todos: [] } };
	(call as CursorExecResolvedCarrier)[kCursorExecResolved] = true;
	return call;
}
const HANDOFF: ToolCall = { type: "toolCall", id: "toolu_handoff", name: "get_weather", arguments: { city: "Paris" } };
const WIRE_HANDOFF = { type: "tool_use", id: "toolu_handoff", name: "get_weather", input: { city: "Paris" } };
const cursor = (content: AssistantMessage["content"]) =>
	assistant(content, { provider: "cursor", model: "cursor-grok-4.6" });
const fallback = (from: string, to: string) => ({
	type: "fallback" as const,
	from: { model: from },
	to: { model: to },
});
const thinking = (text: string, signature: string) => ({
	type: "thinking" as const,
	thinking: text,
	thinkingSignature: signature,
});

describe("anthropic-messages parseRequest", () => {
	it("parses system + user + assistant(thinking,text,tool_use) + tool_result", () => {
		const parsed = parseRequest({
			model: "claude-opus-4-7",
			max_tokens: 1024,
			temperature: 0.2,
			top_p: 0.9,
			stop_sequences: ["\n\n"],
			tool_choice: { type: "any" },
			thinking: { type: "enabled", budget_tokens: 2048 },
			output_config: { task_budget: { type: "tokens", total: 64_000, remaining: 60_000 } },
			system: [
				{ type: "text", text: "You are X" },
				{ type: "text", text: "Be brief." },
			],
			tools: [{ name: "lookup", description: "find a thing", input_schema: { type: "object", required: ["q"] } }],
			messages: [
				{ role: "user", content: "hi" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "hmm", signature: "sig-1" },
						{ type: "redacted_thinking", data: "REDACTED" },
						{ type: "text", text: "calling tool" },
						{ type: "tool_use", id: "toolu_abc", name: "lookup", input: { q: "x" } },
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_abc", content: [{ type: "text", text: "result text" }] },
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_def", content: "string body", is_error: true },
						{ type: "text", text: "and another result coming" },
					],
				},
			],
		});

		expect(parsed).toMatchObject({ modelId: "claude-opus-4-7", stream: false });
		expect(parsed.context.systemPrompt).toEqual(["You are X\n\nBe brief."]);
		expect(parsed.options).toMatchObject({
			maxOutputTokens: 1024,
			temperature: 0.2,
			topP: 0.9,
			stopSequences: ["\n\n"],
			toolChoice: "required",
			explicitThinkingBudgetTokens: 2048,
			taskBudget: { type: "tokens", total: 64_000, remaining: 60_000 },
		});
		expect(parsed.options.extra).toBeUndefined();
		expect(parsed.context.tools).toEqual([
			{ name: "lookup", description: "find a thing", parameters: { type: "object", required: ["q"] } },
		]);
		expect(parsed.context.messages).toMatchObject([
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-4-7",
				content: [
					{ type: "thinking", thinking: "hmm", thinkingSignature: "sig-1" },
					{ type: "redactedThinking", data: "REDACTED" },
					{ type: "text", text: "calling tool" },
					{ type: "toolCall", id: "toolu_abc", name: "lookup", arguments: { q: "x" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "toolu_abc",
				isError: false,
				content: [{ type: "text", text: "result text" }],
			},
			{
				role: "toolResult",
				toolCallId: "toolu_def",
				isError: true,
				content: [{ type: "text", text: "string body" }],
			},
			{ role: "user", content: "and another result coming" },
		]);
	});

	it("preserves thinking binding and mid-conversation controls", () => {
		const parsed = parseRequest({
			model: "claude-fable-5-1",
			max_tokens: 1024,
			thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
			tools: [{ name: "lookup", input_schema: { type: "object", properties: {} }, defer_loading: true }],
			messages: [
				{ role: "user", content: "hi" },
				{
					role: "system",
					clear_at: "next_user_message",
					output_config: { effort: "low" },
					content: [
						{ type: "text", text: "Use fewer tokens." },
						{ type: "tool_addition", tool: { type: "tool_reference", name: "lookup" } },
					],
				},
			],
		});

		expect(parsed.options.anthropicPrefixMismatchBehavior).toBe("drop_block");
		expect(parsed.context.tools?.[0]?.deferLoading).toBe(true);
		expect(parsed.context.messages[1]).toMatchObject({
			role: "developer",
			content: [{ type: "text", text: "Use fewer tokens." }],
			providerPayload: {
				type: "anthropicMessage",
				clearAt: "next_user_message",
				effort: "low",
				toolChanges: [{ type: "tool_addition", name: "lookup" }],
			},
		});
	});

	it("maps tool_choice variants and splits tool_result blocks out of user wrappers", () => {
		expect(parse({ tool_choice: { type: "auto" } }).options.toolChoice).toBe("auto");
		expect(parse({ tool_choice: { type: "tool", name: "lookup" } }).options.toolChoice).toEqual({ name: "lookup" });

		const result = { type: "tool_result", tool_use_id: "t1", content: "ok" };
		// A wrapper holding only a tool_result yields no user message.
		expect(parse({ messages: [{ role: "user", content: [result] }] }).context.messages).toMatchObject([
			{ role: "toolResult" },
		]);
		// Text before a tool_result flushes as its own user message first.
		const preface = parse({ messages: [{ role: "user", content: [{ type: "text", text: "preface" }, result] }] });
		expect(preface.context.messages).toMatchObject([{ role: "user", content: "preface" }, { role: "toolResult" }]);
	});

	it("maps inbound output_config.effort onto options.reasoning 1:1", () => {
		for (const effort of [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]) {
			expect(parse({ output_config: { effort } }).options.reasoning).toBe(effort);
		}
		expect(parse({}).options.reasoning).toBeUndefined();
	});

	it("rejects structured-output requests instead of serving them unconstrained (#18842)", () => {
		const format = { type: "json_schema", schema: { type: "object" } };
		expect(() => parse({ output_config: { effort: "low", format } })).toThrow(
			/output_config\.format \(structured output\) is unsupported/,
		);
		expect(() => parse({ output_format: format })).toThrow(/output_format \(structured output\)/);
		expect(parse({ output_config: { effort: "low", format: null } }).options.reasoning).toBe(Effort.Low);
	});

	it("rejects missing required fields and keeps top_k and metadata", () => {
		expect(() => parseRequest({})).toThrow(/model/);
		expect(() => parseRequest({ model: "m", messages: [] })).toThrow(/max_tokens/);
		expect(() => parseRequest({ model: "m", max_tokens: 1 })).toThrow(/messages/);
		expect(parse({ top_k: 50 }).options.topK).toBe(50);
		const withMetadata = parse({ metadata: { user_id: "u_1" } });
		expect(withMetadata.options.extra).toBeUndefined();
		expect(withMetadata.options.metadata).toEqual({ user_id: "u_1" });
	});

	it("rejects malformed known-type blocks instead of passing them through the unknown-block catch-all", () => {
		expect(() => parse({ messages: [{ role: "user", content: [{ type: "text", text: 123 }] }] })).toThrow();
		expect(() =>
			parse({ messages: [...HI, { role: "assistant", content: [{ type: "tool_use", id: "", name: "lookup" }] }] }),
		).toThrow();
		const unknown = parse({
			messages: [
				{ role: "user", content: [{ type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] }] },
			],
		});
		expect(unknown.context.messages).toHaveLength(1);
	});

	it.each([
		{
			name: "web-search",
			call: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "weather" } },
			result: {
				type: "web_search_tool_result",
				tool_use_id: "srvtoolu_1",
				content: [
					{ type: "web_search_result", url: "https://example.com/w", title: "W", encrypted_content: "enc" },
				],
			},
		},
		{
			name: "tool-search",
			call: {
				type: "server_tool_use",
				id: "srvtoolu_s",
				name: "tool_search_tool_regex",
				input: { pattern: "read" },
			},
			result: {
				type: "tool_search_tool_result",
				tool_use_id: "srvtoolu_s",
				content: {
					type: "tool_search_tool_search_result",
					tool_references: [{ type: "tool_reference", tool_name: "_read" }],
				},
			},
		},
	])("preserves inbound assistant $name call/result blocks verbatim", ({ call, result }) => {
		const parsed = parse({
			messages: [
				...HI,
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "t", signature: "sig-1" },
						call,
						result,
						{ type: "text", text: "done" },
					],
				},
			],
		});
		expect(assistantOf(parsed)?.content).toEqual([
			{ type: "thinking", thinking: "t", thinkingSignature: "sig-1" },
			{ type: "anthropicServerTool", block: call },
			{ type: "anthropicServerTool", block: result },
			{ type: "text", text: "done" },
		]);
	});

	it.each([
		{
			name: "malformed web-search history",
			blocks: [
				{ type: "server_tool_use", name: "web_search" },
				{ type: "web_search_tool_result", tool_use_id: "srvtoolu_1" },
				{ type: "web_search_tool_result", content: [] },
			],
		},
		{
			name: "a partial code-execution history",
			blocks: [
				{ type: "server_tool_use", id: "srvtoolu_c", name: "bash_code_execution", input: { command: "printf ok" } },
				{
					type: "bash_code_execution_tool_result",
					tool_use_id: "srvtoolu_c",
					content: { type: "bash_code_execution_result", stdout: "ok", stderr: "", return_code: 0, content: [] },
				},
			],
		},
	])("flattens $name to text instead of retaining replay state", ({ blocks }) => {
		const content = assistantOf(parse({ messages: [...HI, { role: "assistant", content: blocks }] }))?.content;
		expect(content).toHaveLength(blocks.length);
		expect(content?.every(block => block.type === "text")).toBe(true);
	});

	it("stamps replayed assistant turns with the dispatched model id, not the wire alias", () => {
		const messages = [...HI, { role: "assistant", content: [{ type: "text", text: "answer" }] }];
		const stamped = (model: string) => assistantOf(parse({ model, messages }))?.model;
		expect(stamped("anthropic/claude-fable-5-1")).toBe("claude-fable-5-1");
		expect(parse({ model: "anthropic/claude-fable-5-1" }).modelId).toBe("anthropic/claude-fable-5-1");
		expect(stamped("claude-fable-5-1")).toBe("claude-fable-5-1");
		// Another provider's prefix does not describe this route, so it stays put.
		expect(stamped("zenmux/claude-opus-4-8")).toBe("zenmux/claude-opus-4-8");
	});

	it("stamps a tool-calling replayed turn as toolUse so its reasoning replays signed", () => {
		const parsed = parse({
			model: "anthropic/claude-fable-5-1",
			messages: [
				{ role: "user", content: "check the shards" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "prior reasoning", signature: "sig-1" },
						{ type: "tool_use", id: "toolu_01", name: "bash", input: { cmd: "check" } },
					],
				},
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "runs=63" }] },
				{ role: "assistant", content: [{ type: "text", text: "every ticker is one run" }] },
				{ role: "user", content: "so is it sorted?" },
			],
		});
		const assistants = parsed.context.messages.filter(message => message.role === "assistant");
		expect(assistants.map(message => message.stopReason)).toEqual(["toolUse", "stop"]);

		const model: Model<"anthropic-messages"> = buildModel({
			api: "anthropic-messages",
			provider: "anthropic",
			id: "claude-fable-5-1",
			name: "Claude Fable 5.1",
			baseUrl: "https://api.anthropic.com",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			maxTokens: 8_192,
			contextWindow: 200_000,
			reasoning: true,
		});
		const replayed = convertAnthropicMessages(parsed.context.messages, model, false).find(
			m => m.role === "assistant",
		);
		expect(replayed?.content).toContainEqual({ type: "thinking", thinking: "prior reasoning", signature: "sig-1" });
		expect(JSON.stringify(replayed?.content)).not.toContain('"text":"prior reasoning"');
	});
});

describe("anthropic-messages encodeResponse", () => {
	it("encodes text + thinking + tool_use with correct ordering and stop_reason mapping", () => {
		const message = assistant(
			[
				thinking("let me think", "sig-xyz"),
				{ type: "text", text: "calling tool now" },
				{ type: "toolCall", id: "toolu_999", name: "lookup", arguments: { q: "hello" } },
			],
			{ usage: usage({ input: 12, output: 34, cacheRead: 5, cacheWrite: 7 }), stopReason: "toolUse" },
		);
		expect(encodeResponse(message, "claude-opus-4-7")).toMatchObject({
			id: expect.stringMatching(/^msg_/),
			type: "message",
			role: "assistant",
			model: "claude-opus-4-7",
			stop_reason: "tool_use",
			stop_sequence: null,
			usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 },
			content: [
				{ type: "thinking", thinking: "let me think", signature: "sig-xyz" },
				{ type: "text", text: "calling tool now" },
				{ type: "tool_use", id: "toolu_999", name: "lookup", input: { q: "hello" } },
			],
		});
	});

	it("maps stop reasons and rejects upstream terminal errors", () => {
		const stop = (stopReason: AssistantMessage["stopReason"], errorMessage?: string) =>
			encodeResponse(assistant([], { stopReason, errorMessage }), "m").stop_reason;
		expect([stop("stop"), stop("length"), stop("toolUse")]).toEqual(["end_turn", "max_tokens", "tool_use"]);
		expect(() => stop("error", "upstream failed")).toThrow(/upstream failed/);
		expect(() => stop("aborted", "request aborted")).toThrow(/request aborted/);
	});

	// Cursor's exec protocol ends a turn on `stop` even when it hands a declared
	// tool back to the caller, and stamps calls it ran itself as resolved.
	it.each([
		{
			name: "reports tool_use when a client-executed call ends the turn on `stop`",
			content: [{ type: "text" as const, text: "Checking." }, HANDOFF],
			stop: "tool_use",
			wire: [{ type: "text", text: "Checking." }, WIRE_HANDOFF],
		},
		{
			name: "keeps a Cursor-resolved native call out of the turn and off the wire",
			content: [resolvedTodo(), { type: "text" as const, text: "Plan updated." }],
			stop: "end_turn",
			wire: [{ type: "text", text: "Plan updated." }],
		},
		{
			name: "still hands back an unresolved call when a resolved one precedes it",
			content: [resolvedTodo(), HANDOFF],
			stop: "tool_use",
			wire: [WIRE_HANDOFF],
		},
	])("$name", ({ content, stop, wire }) => {
		const encoded = encodeResponse(cursor([...content]), "cursor/cursor-grok-4.6");
		expect(encoded.stop_reason).toBe(stop);
		expect(encoded.content).toEqual(wire);
	});

	it.each([
		{
			name: "drops the fallback marker and keeps only the first segment's reasoning",
			content: [
				thinking("primary", "SIG_P"),
				fallback("a", "b"),
				thinking("fallback", "SIG_F"),
				{ type: "text" as const, text: "answer" },
			],
			kept: { type: "thinking", thinking: "primary", signature: "SIG_P" },
		},
		{
			name: "keeps reasoning that only appears after the fallback boundary",
			content: [
				fallback("a", "b"),
				thinking("fallback", "SIG_F"),
				fallback("b", "c"),
				thinking("third", "SIG_T"),
				{ type: "text" as const, text: "answer" },
			],
			kept: { type: "thinking", thinking: "fallback", signature: "SIG_F" },
		},
		{
			name: "keeps a redacted first segment and drops later visible reasoning",
			content: [
				{ type: "redactedThinking" as const, data: "REDACTED" },
				fallback("a", "b"),
				thinking("fallback", "SIG_F"),
				{ type: "text" as const, text: "answer" },
			],
			kept: { type: "redacted_thinking", data: "REDACTED" },
		},
	])("$name", ({ content, kept }) => {
		expect(encodeResponse(assistant([...content]), "m").content).toEqual([kept, { type: "text", text: "answer" }]);
	});
});

describe("anthropic-messages encodeStream", () => {
	const encode = (message: AssistantMessage, model = "m") =>
		readSse(encodeStream(streamOf(eventsFor(message)), model));
	const dataOf = (frames: SseFrame[], event: string) =>
		frames.filter(frame => frame.event === event).map(frame => frame.data);
	const stopOf = (frames: SseFrame[]) => dataOf(frames, "message_delta")[0]?.delta;

	it("emits thinking, signature, text, and tool_use input deltas inside a full message envelope", async () => {
		const wireUsage = {
			input_tokens: 11,
			output_tokens: 42,
			cache_read_input_tokens: 3,
			cache_creation_input_tokens: 5,
		};
		const sse = await encode(
			assistant(
				[
					thinking("thoughts", "SIG"),
					{ type: "text", text: "hi there" },
					{ type: "toolCall", id: "toolu_1", name: "go", arguments: { x: 1 } },
				],
				{ usage: usage({ input: 11, output: 42, cacheRead: 3, cacheWrite: 5 }), stopReason: "toolUse" },
			),
			"claude-opus-4-7",
		);
		expect(sse[0]).toMatchObject({
			event: "message_start",
			data: {
				type: "message_start",
				message: {
					id: expect.stringMatching(/^msg_/),
					model: "claude-opus-4-7",
					role: "assistant",
					usage: wireUsage,
				},
			},
		});
		const start = (index: number, content_block: object) => ({ type: "content_block_start", index, content_block });
		const delta = (index: number, delta: object) => ({ type: "content_block_delta", index, delta });
		const stop = (index: number) => ({ type: "content_block_stop", index });
		expect(sse.slice(1).map(frame => frame.data)).toEqual([
			start(0, { type: "thinking", thinking: "" }),
			delta(0, { type: "thinking_delta", thinking: "thoughts" }),
			delta(0, { type: "signature_delta", signature: "SIG" }),
			stop(0),
			start(1, { type: "text", text: "" }),
			delta(1, { type: "text_delta", text: "hi there" }),
			stop(1),
			start(2, { type: "tool_use", id: "toolu_1", name: "go", input: {} }),
			delta(2, { type: "input_json_delta", partial_json: '{"x":1}' }),
			stop(2),
			{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: wireUsage },
			{ type: "message_stop" },
		]);
		expect(sse.map(frame => frame.event)).toEqual(sse.map(frame => String(frame.data.type)));
	});

	it("emits persisted server-tool blocks before the next streamed content block", async () => {
		const call = {
			type: "server_tool_use",
			id: "srvtoolu_1",
			name: "web_search",
			input: { query: "weather" },
		} as const;
		const result = { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] } as const;
		const sse = await encode(
			assistant([
				thinking("search first", "SIG"),
				{ type: "anthropicServerTool", block: call },
				{ type: "anthropicServerTool", block: result },
				{ type: "text", text: "forecast ready" },
			]),
		);
		expect(dataOf(sse, "content_block_start").map(data => data.content_block)).toEqual([
			{ type: "thinking", thinking: "" },
			call,
			result,
			{ type: "text", text: "" },
		]);
		expect(dataOf(sse, "content_block_stop").map(data => data.index)).toEqual([0, 1, 2, 3]);
	});

	it("emits an error event when the upstream stream errors", async () => {
		const sse = await encode(assistant([], { stopReason: "error", errorMessage: "boom" }));
		expect(sse.at(-1)).toMatchObject({
			event: "error",
			data: { type: "error", error: { type: "api_error", message: "boom" } },
		});
	});

	it("emits a complete envelope when the stream ends without an explicit done", async () => {
		const sse = await readSse(encodeStream(streamOf([]), "m"));
		expect(sse.map(frame => frame.event)).toEqual(["message_start", "message_delta", "message_stop"]);
		expect(stopOf(sse)).toMatchObject({ stop_reason: "end_turn" });
	});

	it.each([
		{
			name: "reports tool_use when a client-executed call ends the turn on `stop`",
			content: [HANDOFF],
			blocks: [{ type: "tool_use", id: "toolu_handoff", name: "get_weather", input: {} }],
			stop: "tool_use",
		},
		{
			// Every block after the resolved call shifts down so index-addressed
			// client snapshots stay aligned.
			name: "drops a Cursor-resolved call from the stream and renumbers the blocks after it",
			content: [resolvedTodo(), { type: "text" as const, text: "Plan updated." }, HANDOFF],
			blocks: [
				{ type: "text", text: "" },
				{ type: "tool_use", id: "toolu_handoff", name: "get_weather", input: {} },
			],
			stop: "tool_use",
		},
		{
			name: "ends the turn when every call in it was resolved by Cursor's exec channel",
			content: [resolvedTodo()],
			blocks: [],
			stop: "end_turn",
		},
	])("$name", async ({ content, blocks, stop }) => {
		const sse = await encode(cursor([...content]), "cursor/cursor-grok-4.6");
		expect(dataOf(sse, "content_block_start")).toEqual(
			blocks.map((content_block, index) => ({ type: "content_block_start", index, content_block })),
		);
		for (const data of [...dataOf(sse, "content_block_delta"), ...dataOf(sse, "content_block_stop")]) {
			expect(data.index).toBeLessThan(blocks.length);
		}
		expect(JSON.stringify(sse)).not.toContain("call_todo");
		expect(stopOf(sse)).toEqual({ stop_reason: stop, stop_sequence: null });
	});

	// Mid-turn fallback markers and redacted reasoning occupy content indices but
	// have no stream event; the wire must stay dense and keep one reasoning segment.
	it.each([
		{
			name: "collapses a mid-turn fallback to the first reasoning segment",
			content: [
				thinking("primary", "SIG_P"),
				fallback("a", "b"),
				thinking("fallback", "SIG_F"),
				{ type: "text" as const, text: "answer" },
				{ type: "toolCall" as const, id: "toolu_1", name: "go", arguments: { x: 1 } },
			],
			blocks: ["thinking", "text", "tool_use"],
			reasoning: [
				{ type: "thinking_delta", thinking: "primary" },
				{ type: "signature_delta", signature: "SIG_P" },
			],
		},
		{
			name: "keeps fallback-model reasoning when the boundary precedes all reasoning",
			content: [fallback("a", "b"), thinking("fallback", "SIG_F"), { type: "text" as const, text: "answer" }],
			blocks: ["thinking", "text"],
			reasoning: [
				{ type: "thinking_delta", thinking: "fallback" },
				{ type: "signature_delta", signature: "SIG_F" },
			],
		},
		{
			name: "renumbers around a redacted reasoning block this encoder cannot emit",
			content: [
				thinking("visible", "SIG"),
				{ type: "redactedThinking" as const, data: "REDACTED" },
				{ type: "text" as const, text: "answer" },
			],
			blocks: ["thinking", "text"],
			reasoning: [
				{ type: "thinking_delta", thinking: "visible" },
				{ type: "signature_delta", signature: "SIG" },
			],
		},
	])("$name", async ({ content, blocks, reasoning }) => {
		const sse = await encode(assistant([...content]));
		expect(JSON.stringify(sse.map(frame => frame.data))).not.toContain('"type":"fallback"');
		expect(dataOf(sse, "content_block_start")).toMatchObject(
			blocks.map((type, index) => ({ index, content_block: { type } })),
		);
		expect(dataOf(sse, "content_block_stop").map(data => data.index)).toEqual(blocks.map((_, index) => index));
		const deltas = dataOf(sse, "content_block_delta");
		expect(deltas.filter(data => data.index === 0).map(data => data.delta)).toEqual([...reasoning]);
		expect(deltas.find(data => data.index === 1)?.delta).toEqual({ type: "text_delta", text: "answer" });
	});
});

/**
 * Claude Code's auto mode asks Anthropic to review each turn's tool calls: the
 * request carries `safeguards` with an `anthropic-beta` value, and the answer
 * carries `safeguard_results` keyed by `tool_use` id. A gateway that drops
 * either half, renames a tool or an id, or hides a refusal leaves the client
 * with no verdict to act on.
 */
describe("anthropic-messages safeguards through the gateway", () => {
	withOfficialAnthropicEndpoint();

	const REVIEW_BETA = "dangerous-tool-use-2026-09-03";
	const CALLER_BETAS = `caller-only-2026-01-01, ${REVIEW_BETA},interleaved-thinking-2025-05-14`;
	// An entry and fields this gateway has never heard of must survive too.
	const SAFEGUARDS = [
		{
			type: "dangerous_tool_use",
			classifier_context: { v: 1, permission_mode: "auto", prior_turn_context: [{ tool_use_ids: ["toolu_prev1"] }] },
		},
		{ type: "check_from_the_future", anything: [null, { nested: true }] },
	];
	const VERDICTS = [
		{
			type: "dangerous_tool_use",
			status: { type: "available", tool_uses: { toolu_up1: { type: "evaluated", outcome: "not_flagged" } } },
			added_later: { n: 1 },
		},
	];
	const TURN = {
		model: "claude-opus-4-7",
		max_tokens: 64,
		tools: [{ name: "Bash", description: "Run a command", input_schema: { type: "object", properties: {} } }],
		messages: [
			{ role: "user", content: "where am I, and what is here?" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "toolu_prev1", name: "Bash", input: { command: "pwd" } }],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_prev1", content: "/work" }] },
		],
	};
	const MODEL = buildModel({
		id: "claude-opus-4-7",
		name: "claude-opus-4-7",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64,
	});

	interface UpstreamBody {
		safeguards?: unknown;
		thread?: unknown;
		tools: Array<{ name: string }>;
		messages: Array<{ content: Array<{ type: string; id?: string; name?: string }> | string }>;
	}
	const bodyOf = (call: UpstreamCall) => call.json as UpstreamBody;
	const betasOf = (call: UpstreamCall) => (call.headers.get("anthropic-beta") ?? "").split(",");
	/** Upstream calls the one declared tool under the name the request gave it, and reviews the call. */
	function reviewedToolCall(call: UpstreamCall): Response {
		const events = [
			{ type: "message_start", message: { id: "msg_up", usage: { input_tokens: 3, output_tokens: 0 } } },
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: "toolu_up1", name: bodyOf(call).tools[0].name, input: {} },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' },
			},
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "tool_use", stop_sequence: null, safeguard_results: VERDICTS },
				usage: { output_tokens: 4 },
			},
			{ type: "message_stop" },
		];
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "Content-Type": "text/event-stream" },
		});
	}
	// A subscription credential: the path that renames every tool it sends.
	const gateway = (upstream: (call: UpstreamCall) => Response) =>
		startGateway({ models: [MODEL], keys: { anthropic: "sk-ant-oat01-gateway-test" }, upstream });
	/** The answer's one `tool_use` block and its `safeguard_results`, from either encoding. */
	async function answerOf(response: Response, stream: boolean) {
		if (!stream) {
			const message = (await response.json()) as { content: unknown[]; safeguard_results?: unknown };
			return { toolUse: message.content[0], verdicts: message.safeguard_results };
		}
		const frames = await readSse(response.body!);
		const toolUse = frames.find(frame => frame.event === "content_block_start")?.data.content_block;
		const stop = frames.find(frame => frame.event === "message_delta")?.data.delta as { safeguard_results?: unknown };
		return { toolUse, verdicts: stop.safeguard_results };
	}

	it.each([{ stream: true }, { stream: false }])(
		"sends safeguards with the caller's beta for it and returns the verdicts under upstream's ids (stream: $stream)",
		async ({ stream }) => {
			await using gw = await gateway(reviewedToolCall);
			const headers = { "anthropic-beta": CALLER_BETAS };

			// A session turns the review on after its first request, then off again.
			const session = { ...TURN, stream, metadata: { user_id: JSON.stringify({ session_id: "review-session" }) } };
			const answers = [];
			for (const review of [{}, { safeguards: SAFEGUARDS }, {}]) {
				const response = await gw.post("/v1/messages", { ...session, ...review }, headers);
				expect(response.status).toBe(200);
				answers.push(await answerOf(response, stream));
			}
			// The caller reads its own tool name every time; its beta alone asks for no review.
			const toolUse = expect.objectContaining({ type: "tool_use", id: "toolu_up1", name: "Bash" });
			expect(answers).toEqual([
				{ toolUse, verdicts: undefined },
				{ toolUse, verdicts: VERDICTS },
				{ toolUse, verdicts: undefined },
			]);

			const [plainCall, reviewedCall, laterCall] = gw.calls;
			expect(bodyOf(reviewedCall).safeguards).toEqual(SAFEGUARDS);
			expect(betasOf(reviewedCall)).toContain(REVIEW_BETA);
			expect(betasOf(reviewedCall)).not.toContain("caller-only-2026-01-01");
			for (const call of [plainCall, laterCall]) {
				expect("safeguards" in bodyOf(call)).toBe(false);
				expect(betasOf(call)).not.toContain(REVIEW_BETA);
			}
			// The review judges the names and ids on the wire: the caller's, not the
			// subscription path's renamed ones. It does not run on a thread either. The
			// request after it keeps the names, or the prompt cache would miss.
			const sent = gw.calls.map(call => ({
				tool: bodyOf(call).tools[0].name,
				replayed: bodyOf(call).messages.flatMap(message =>
					typeof message.content === "string" ? [] : message.content.filter(block => block.type === "tool_use"),
				),
				toolsUsedHeader: call.headers.get("x-claude-code-sandy-plover"),
				thread: bodyOf(call).thread,
			}));
			const bare = {
				tool: "Bash",
				replayed: [{ id: "toolu_prev1", name: "Bash" }],
				toolsUsedHeader: '[{"name":"Bash"}]',
			};
			expect(sent).toMatchObject([
				{
					tool: "_Bash",
					replayed: [{ id: "toolu_prev1", name: "_Bash" }],
					toolsUsedHeader: '[{"name":"_Bash"}]',
					thread: { type: "create" },
				},
				{ ...bare, thread: undefined },
				{ ...bare, thread: { type: "create" } },
			]);
		},
	);

	it("streams a reviewed turn from the moment upstream accepts it, not once the turn is over", async () => {
		const upstreamMayFinish = Promise.withResolvers<void>();
		const encoder = new TextEncoder();
		const frame = (event: { type: string; [field: string]: unknown }) =>
			encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		await using gw = await gateway(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						async start(controller) {
							controller.enqueue(
								frame({ type: "message_start", message: { id: "msg_up", usage: { input_tokens: 3 } } }),
							);
							controller.enqueue(
								frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
							);
							controller.enqueue(
								frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "early" } }),
							);
							await upstreamMayFinish.promise;
							controller.enqueue(frame({ type: "content_block_stop", index: 0 }));
							controller.enqueue(
								frame({
									type: "message_delta",
									delta: { stop_reason: "end_turn", stop_sequence: null, safeguard_results: VERDICTS },
									usage: { output_tokens: 1 },
								}),
							);
							controller.enqueue(frame({ type: "message_stop" }));
							controller.close();
						},
					}),
					{ headers: { "Content-Type": "text/event-stream" } },
				),
		);
		// A gateway that held the answer until the turn ended would never resolve this.
		const response = await gw.post(
			"/v1/messages",
			{ ...TURN, stream: true, safeguards: SAFEGUARDS },
			{ "anthropic-beta": REVIEW_BETA },
		);
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let received = "";
		while (!received.includes('"text":"early"')) {
			const { value, done } = await reader.read();
			if (done) break;
			received += decoder.decode(value, { stream: true });
		}
		expect(received).toContain('"text":"early"');
		expect(received).not.toContain("message_delta");

		upstreamMayFinish.resolve();
		for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
			received += decoder.decode(chunk.value, { stream: true });
		}
		expect(received).toContain(`"safeguard_results":${JSON.stringify(VERDICTS)}`);
	});

	it("keeps the review from an Anthropic-compatible host that is not known to run it", async () => {
		const elsewhere = buildModel({
			id: "claude-opus-4-7",
			name: "claude-opus-4-7",
			api: "anthropic-messages",
			provider: "github-copilot",
			baseUrl: "https://api.githubcopilot.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64,
		});
		const token = JSON.stringify({ token: "ghc_test" });
		await using gw = await startGateway({
			models: [elsewhere],
			keys: { "github-copilot": token },
			upstream: reviewedToolCall,
		});
		const response = await gw.post(
			"/v1/messages",
			{ ...TURN, stream: false, safeguards: SAFEGUARDS },
			{ "anthropic-beta": REVIEW_BETA },
		);
		expect(response.status).toBe(200);
		expect(gw.calls).toHaveLength(1);
		expect("safeguards" in bodyOf(gw.calls[0])).toBe(false);
		// The gateway token's own headers pass through; the gateway adds no beta of its own for the field.
		expect(await answerOf(response, false)).toMatchObject({ toolUse: { name: "Bash" }, verdicts: undefined });
	});

	it("reports an exhausted account as 429 although upstream words it as a 400", async () => {
		await using gw = await gateway(() =>
			Response.json(
				{
					type: "error",
					error: { type: "invalid_request_error", message: "You have reached your specified API usage limits." },
				},
				{ status: 400 },
			),
		);
		for (const review of [{}, { safeguards: SAFEGUARDS }]) {
			const response = await gw.post(
				"/v1/messages",
				{ ...TURN, stream: false, ...review },
				{ "anthropic-beta": REVIEW_BETA },
			);
			expect(response.status).toBe(429);
			expect(await response.json()).toMatchObject({ error: { type: "rate_limit_error" } });
		}
	});

	it("refuses safeguards sent without the beta instead of forwarding half the pair", async () => {
		await using gw = await gateway(reviewedToolCall);
		const response = await gw.post(
			"/v1/messages",
			{ ...TURN, safeguards: SAFEGUARDS },
			{ "anthropic-beta": "caller-only-2026-01-01" },
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			type: "error",
			error: { type: "invalid_request_error", message: expect.stringContaining("safeguards") },
		});
		expect(gw.calls).toHaveLength(0);
	});

	it.each([
		{
			refused: "the beta",
			wording: `Unexpected value(s) \`${REVIEW_BETA}\` for the \`anthropic-beta\` header. Please consult our documentation at platform.claude.com/docs or try again without the header.`,
		},
		{ refused: "the field", wording: "safeguards: Extra inputs are not permitted" },
	])("answers upstream's 400 for $refused in upstream's words, never an unreviewed turn", async ({ wording }) => {
		await using gw = await gateway(
			() =>
				new Response(
					JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: wording } }),
					{
						status: 400,
						headers: { "Content-Type": "application/json" },
					},
				),
		);
		for (const stream of [true, false]) {
			const response = await gw.post(
				"/v1/messages",
				{ ...TURN, stream, safeguards: SAFEGUARDS },
				{ "anthropic-beta": REVIEW_BETA },
			);
			expect(response.status).toBe(400);
			const body = (await response.json()) as { type: string; error: { type: string; message: string } };
			expect(body).toMatchObject({ type: "error", error: { type: "invalid_request_error" } });
			expect(body.error.message).toContain(wording);
		}
		// One request per turn, each with the whole pair: no retry without the beta, and no memory of the refusal.
		expect(
			gw.calls.map(call => ({ safeguards: bodyOf(call).safeguards, beta: betasOf(call).includes(REVIEW_BETA) })),
		).toEqual([
			{ safeguards: SAFEGUARDS, beta: true },
			{ safeguards: SAFEGUARDS, beta: true },
		]);
	});
});

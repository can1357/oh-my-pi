import { assistant as replayedAssistant } from "./helpers/tai7";
import { describe, expect, it } from "bun:test";
import {
	type BlockState,
	flushOpenToolCalls,
	mergeCursorMcpToolCallArgs,
	processInteractionUpdate,
	synthesizeCursorExecToolCall,
	type ToolCallState,
	type UsageState,
} from "@oh-my-pi/pi-ai/providers/cursor";
import type { AssistantMessageEvent } from "@oh-my-pi/pi-ai/types";
import { getStreamingPartialJson, kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";

function newHarness() {
	const output = replayedAssistant([], { api: "cursor-agent", provider: "cursor", model: "cursor-composer-2.5" });
	const stream = new AssistantMessageEventStream();
	const captured: AssistantMessageEvent[] = [];
	const push = stream.push.bind(stream);
	stream.push = event => {
		captured.push(event);
		push(event);
	};
	const state: BlockState = {
		currentTextBlock: null,
		currentThinkingBlock: null,
		currentToolCall: null,
		openToolCalls: new Map(),
		resolvedMcpToolCallIds: new Set(),
		firstTokenTime: undefined,
		setTextBlock: block => {
			state.currentTextBlock = block;
		},
		setThinkingBlock: block => {
			state.currentThinkingBlock = block;
		},
		setToolCall: block => {
			state.currentToolCall = block;
		},
		setFirstTokenTime: () => {},
	};
	const usageState: UsageState = { sawTokenDelta: false };
	const send = (message: unknown) => processInteractionUpdate({ message }, output, stream, state, usageState);
	return {
		output,
		stream,
		captured,
		state,
		start(name: string, id = "call-1", args?: Record<string, Uint8Array>) {
			send({
				case: "toolCallStarted",
				value: { callId: id, toolCall: { mcpToolCall: { args: { name, toolName: name, toolCallId: id, args } } } },
			});
		},
		args(...chunks: string[]) {
			for (const argsTextDelta of chunks) send({ case: "partialToolCall", value: { argsTextDelta } });
		},
		complete(args?: Record<string, Uint8Array>) {
			send({ case: "toolCallCompleted", value: { toolCall: { mcpToolCall: { args: { args } } } } });
		},
		text(text: string) {
			send({ case: "textDelta", value: { text } });
		},
		call() {
			const block = output.content.find(block => block.type === "toolCall");
			if (!block) throw new Error("Expected tool call");
			return block;
		},
	};
}

describe("Cursor final tool-call arguments", () => {
	it("refuses truncated arguments on completion", () => {
		const h = newHarness();
		const raw = '{"path":"repaired.txt","content":"hello';
		h.start("write");
		h.args(raw);
		h.complete({ path: new TextEncoder().encode('"repaired.txt"') });
		const call = h.call();
		expect(call.arguments).toEqual({ __parseError: expect.any(String), __rawJson: raw });
		expect(() =>
			validateToolArguments({ name: "write", description: "", parameters: { type: "object" } }, call),
		).toThrow("Tool call arguments are not valid JSON");
	});

	it("uses the completion frame when a rewritten snapshot breaks the buffer without truncating it", () => {
		const h = newHarness();
		h.start("write");
		h.args('{"path":"draft.txt"}');
		h.args('{"path":"final.txt","content":"complete"}');
		h.complete({
			path: new TextEncoder().encode('"final.txt"'),
			content: new TextEncoder().encode('"complete"'),
		});
		const call = h.call();
		expect(call.arguments).toEqual({ path: "final.txt", content: "complete" });
	});
});

describe("mergeCursorMcpToolCallArgs", () => {
	it.each([
		[
			"missing completion",
			{ tasks: [{ assignment: "do" }], context: "ctx" },
			undefined,
			{ tasks: [{ assignment: "do" }], context: "ctx" },
		],
		[
			"completion scalar override and new key",
			{ context: "partial" },
			{ context: "final", model: "default" },
			{ context: "final", model: "default" },
		],
		[
			"malformed completion string in place of structured data",
			{ tasks: [{ assignment: "do" }] },
			{ tasks: "[{assignment: 'do'}]" },
			{ tasks: [{ assignment: "do" }] },
		],
		["both absent", undefined, undefined, {}],
	])("merges streamed and completed args: %s", (_label, streamed, completion, expected) => {
		expect(mergeCursorMcpToolCallArgs(streamed, completion)).toEqual(expected);
	});
});

describe("Cursor MCP exec resolution", () => {
	it("does not duplicate an MCP call synthesized from an earlier exec frame", () => {
		const h = newHarness();
		synthesizeCursorExecToolCall(h.output, h.stream, h.state, "call-resolved", "web_search", {
			query: "latest chess news",
		});
		h.state.resolvedMcpToolCallIds.add("call-resolved");

		h.start("web_search", "call-resolved");

		expect(h.output.content).toHaveLength(1);
		expect(h.output.content[0]).toMatchObject({
			type: "toolCall",
			id: "call-resolved",
			name: "web_search",
			arguments: { query: "latest chess news" },
		});
		expect((h.output.content[0] as ToolCallState)[kCursorExecResolved]).toBe(true);
		expect(h.captured.map(event => event.type)).toEqual(["toolcall_start", "toolcall_end"]);
		expect(h.state.resolvedMcpToolCallIds.size).toBe(0);
	});
});

describe("processInteractionUpdate content block ordering", () => {
	it("opens a new text block after a completed tool call", () => {
		const h = newHarness();

		h.text("before ");
		h.start("bash");
		h.complete();
		h.text("after");

		expect(h.output.content.map(block => block.type)).toEqual(["text", "toolCall", "text"]);
		expect(h.output.content[0]).toMatchObject({ type: "text", text: "before " });
		expect(h.output.content[1]).toMatchObject({ type: "toolCall", name: "bash" });
		expect(h.output.content[2]).toMatchObject({ type: "text", text: "after" });
		expect(h.captured.map(event => event.type)).toEqual([
			"text_start",
			"text_delta",
			"text_end",
			"toolcall_start",
			"toolcall_end",
			"text_start",
			"text_delta",
		]);
	});
});

describe("processInteractionUpdate args_text_delta handling", () => {
	it.each(["explicit completion", "end of stream"])("preserves announced args at %s", mode => {
		const h = newHarness();
		h.start("get_weather", "call-weather", { city: new TextEncoder().encode('"Paris"') });
		if (mode === "end of stream") flushOpenToolCalls(h.output, h.stream, h.state);
		else h.complete();
		expect(h.call()).toMatchObject({
			type: "toolCall",
			id: "call-weather",
			name: "get_weather",
			arguments: { city: "Paris" },
		});
		expect(h.state.currentToolCall).toBeNull();
		expect(h.captured.map(event => event.type)).toEqual(["toolcall_start", "toolcall_end"]);
	});

	it.each([false, true])("emits incremental arg deltas with cumulative snapshots=%s", cumulative => {
		const h = newHarness();
		h.start("task");
		const fragments = ['{"agent":"task","tas', 'ks":[{"assignme', 'nt":"do A"},{"assignment":"do B"}]}'];
		h.args(...(cumulative ? fragments.map((_, i) => fragments.slice(0, i + 1).join("")) : fragments));
		expect(getStreamingPartialJson(h.state.currentToolCall!)).toBe(fragments.join(""));
		expect(h.captured.filter(e => e.type === "toolcall_delta").map(e => e.delta)).toEqual(fragments);
		h.complete();
		expect(h.call().arguments).toEqual({ agent: "task", tasks: [{ assignment: "do A" }, { assignment: "do B" }] });
	});

	it("throttles mid-stream arg parsing to bound work at O(N) in buffer length (issue #3946)", () => {
		// Regression for the O(N²) streaming hot path: parseStreamingJson used to
		// run on every delta, re-parsing the entire accumulated buffer each time.
		// With parseStreamingJsonThrottled, mid-stream re-parses only fire once
		// the buffer has grown by at least STREAMING_JSON_PARSE_MIN_GROWTH bytes.
		const h = newHarness();
		h.start("task");

		// First snapshot: initial parse fires (lastParsedLen was 0).
		h.args(`{"agent":"task","note":"initial"`);
		const block = h.state.currentToolCall!;
		const argsAfterFirst = block.arguments;
		expect(argsAfterFirst).toEqual({ agent: "task", note: "initial" });

		// Tiny follow-up snapshots that grow the buffer by far less than the
		// throttle threshold. block.arguments must NOT be re-parsed; if it were,
		// the O(N²) regression would resurface for a long stream of small deltas.
		h.args(`{"agent":"task","note":"initial","step":1`);
		h.args(`{"agent":"task","note":"initial","step":12}`);
		expect(block.arguments).toBe(argsAfterFirst);

		// The full buffer is still accumulated for the authoritative final parse.
		expect(getStreamingPartialJson(block)).toBe(`{"agent":"task","note":"initial","step":12}`);

		// toolCallCompleted re-parses the full buffer unconditionally; the merged
		// arguments reflect every byte streamed, including the throttled tail.
		h.complete();
		expect(h.call().arguments).toEqual({ agent: "task", note: "initial", step: 12 });
	});

	it("skips empty argsTextDelta snapshots without emitting a delta event", () => {
		const h = newHarness();
		h.start("task");

		h.args(`{"agent":"task"}`);
		h.args(`{"agent":"task"}`);
		h.args("");

		expect(getStreamingPartialJson(h.state.currentToolCall!)).toBe(`{"agent":"task"}`);
		const deltas = h.captured.filter(e => e.type === "toolcall_delta");
		expect(deltas).toHaveLength(1);
	});

	it("preserves the streamed tasks array when the completion frame omits it (issue #2615)", () => {
		const h = newHarness();
		h.start("task");

		const fullArgs = `{"agent":"task","tasks":[{"assignment":"do A"},{"assignment":"do B"}],"context":"ctx"}`;
		// Multiple cumulative snapshots to ensure the delta path is exercised.
		h.args(fullArgs.slice(0, 30));
		h.args(fullArgs.slice(0, 60));
		h.args(fullArgs);

		// Completion frame's McpArgs map omits the oversized `tasks` key but
		// still carries the smaller scalars.
		h.complete({
			agent: new TextEncoder().encode(`"task"`),
			context: new TextEncoder().encode(`"ctx"`),
		});

		expect(h.state.currentToolCall).toBeNull();
		expect(h.call().arguments).toEqual({
			agent: "task",
			tasks: [{ assignment: "do A" }, { assignment: "do B" }],
			context: "ctx",
		});
	});
});

it("emits synthesized exec calls between text blocks at the right indices without undefined kwargs (#4348)", () => {
	const h = newHarness();
	h.text("planning ");
	synthesizeCursorExecToolCall(h.output, h.stream, h.state, "bash-1", "bash", {
		command: "pwd",
		cwd: undefined,
		timeout: 30,
	});
	expect(h.state.currentTextBlock).toBeNull();
	expect(h.state.currentToolCall).toBeNull();
	h.text("then ");
	synthesizeCursorExecToolCall(h.output, h.stream, h.state, "grep-1", "grep", {
		pattern: "needle",
		path: ".",
		case: undefined,
		skip: undefined,
	});
	h.text("done");

	const calls = h.output.content.filter(block => block.type === "toolCall");
	expect(h.output.content.map(block => block.type)).toEqual(["text", "toolCall", "text", "toolCall", "text"]);
	expect(h.output.content.filter(block => block.type === "text").map(block => block.text)).toEqual([
		"planning ",
		"then ",
		"done",
	]);
	expect(calls.map(({ id, name, arguments: args }) => ({ id, name, args }))).toStrictEqual([
		{ id: "bash-1", name: "bash", args: { command: "pwd", timeout: 30 } },
		{ id: "grep-1", name: "grep", args: { pattern: "needle", path: "." } },
	]);
	const execSequence = ["text_start", "text_delta", "text_end", "toolcall_start", "toolcall_end"] as const;
	expect(h.captured.map(event => event.type)).toEqual([...execSequence, ...execSequence, "text_start", "text_delta"]);
	expect(h.captured.filter(event => event.type === "toolcall_start").map(event => event.contentIndex)).toEqual([1, 3]);
	expect(
		h.captured.filter(event => event.type === "toolcall_end").map(event => [event.contentIndex, event.toolCall.id]),
	).toEqual([
		[1, "bash-1"],
		[3, "grep-1"],
	]);
});

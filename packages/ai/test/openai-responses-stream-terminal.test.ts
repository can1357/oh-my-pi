// Terminal-event contracts for `processResponsesStream`:
//
// 1. `response.incomplete` is a terminal frame (max_output_tokens / content
//    filter truncation). It must populate usage and normally map to stopReason
//    "length", while a fully streamed function call remains executable as
//    "toolUse".
// 2. `response.output_item.done` for a custom_tool_call must persist the final
//    input on the stored content block and drop the transient `partialJson`
//    accumulation buffer, mirroring the function_call branch.
import { describe, expect, test } from "bun:test";
import type { ResponseStreamEvent } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { encodeStream } from "@oh-my-pi/pi-ai/providers/openai-responses-server";
import { processResponsesStream } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, AssistantMessageEvent, Model, ToolCall } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

type Ev = Record<string, unknown>;
type Emitted = { type?: string } & Record<string, unknown>;
type Case = [string, Ev[]];

const model: Model<"openai-responses"> = buildModel({
	api: "openai-responses",
	name: "GPT Test",
	id: "gpt-test",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	contextWindow: 8192,
	maxTokens: 2048,
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

function makeOutput(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		timestamp: Date.now(),
		provider: "openai",
		model: "gpt-test",
		api: "openai-responses",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	};
}

async function* source(events: Ev[]): AsyncIterable<ResponseStreamEvent> {
	for (const e of events) yield e as unknown as ResponseStreamEvent;
}

async function run(events: Ev[], output = makeOutput()) {
	const emitted: Emitted[] = [];
	const stream = { push: (e: Emitted) => emitted.push(e), end: () => {} } as never;
	await processResponsesStream(source(events), output, stream, model);
	return { output, emitted };
}

const deltasOf = (emitted: Emitted[], type: string) =>
	emitted
		.filter(e => e.type === type)
		.map(e => e.delta)
		.filter(d => d !== "");

const ev = (type: string, fields: Ev = {}): Ev => ({ type: `response.${type}`, ...fields });
// Proxy-frame tests omit output_index; it stays undefined unless given.
const added = (item: Ev, output_index?: number) => ev("output_item.added", { output_index, item });
const itemDone = (item: Ev, output_index?: number) => ev("output_item.done", { output_index, item });
const completed = (response: Ev = {}) => ev("completed", { response: { status: "completed", ...response } });
const incomplete = (reason: string, response: Ev = {}) =>
	ev("incomplete", { response: { status: "incomplete", incomplete_details: { reason }, ...response } });

const text = (value: string): Ev => ({ type: "output_text", text: value, annotations: [] });
const message = (id: string, content?: readonly unknown[], status = "completed"): Ev => ({
	type: "message",
	id,
	role: "assistant",
	status,
	...(content ? { content } : {}),
});
const fnCall = (id: string, args = "", name = "read"): Ev => ({
	type: "function_call",
	id,
	call_id: `call_${id}`,
	name,
	arguments: args,
});
const customCall = (id: string, input: unknown): Ev => ({
	type: "custom_tool_call",
	id,
	call_id: `call_${id}`,
	name: "apply_patch",
	input,
});
const reasoning = (id?: string, summary: string[] = []): Ev => ({
	type: "reasoning",
	id,
	summary: summary.map(value => ({ type: "summary_text", text: value })),
});
const textDelta = (id: string, delta: string, index = 0) =>
	ev("output_text.delta", { output_index: index, item_id: id, delta });
const fnDelta = (id: string, delta: string, index = 0) =>
	ev("function_call_arguments.delta", { output_index: index, item_id: id, delta });
const customDelta = (id: string, delta: string, index = 0) =>
	ev("custom_tool_call_input.delta", { output_index: index, item_id: id, delta });
const customInputDone = (id: string, input: string) =>
	ev("custom_tool_call_input.done", { output_index: 0, item_id: id, input });

const readCall = (path: string) => expect.objectContaining({ type: "toolCall", arguments: { path } });
const patchCall = (input: string) =>
	expect.objectContaining({ type: "toolCall", customWireName: "apply_patch", arguments: { input } });
const textBlock = (value: string) => expect.objectContaining({ type: "text", text: value });
const thinkingBlock = (value: string) => expect.objectContaining({ type: "thinking", thinking: value });
const signedThinking = (value: string) =>
	expect.objectContaining({ type: "thinking", thinking: value, thinkingSignature: expect.any(String) });

describe("processResponsesStream: terminal events", () => {
	test.each(["arguments.done", "output_item.done", "terminal"])(
		"refuses truncated final JSON via %s",
		async finalizer => {
			const raw = '{"path":"repaired.txt","content":"hello';
			const events = [added(fnCall("fc_1", "", "write"), 0), fnDelta("fc_1", raw)];
			if (finalizer === "arguments.done") {
				events.push(ev("function_call_arguments.done", { output_index: 0, item_id: "fc_1", arguments: raw }));
			}
			if (finalizer !== "terminal") events.push(itemDone(fnCall("fc_1", raw, "write"), 0));
			const { output } = await run([...events, completed()]);

			expect(output.stopReason).toBe("toolUse");
			const call = output.content.find(block => block.type === "toolCall");
			if (!call) throw new Error("Expected tool call");
			expect(call.arguments).toEqual({ __parseError: expect.any(String), __rawJson: raw });
			expect(() =>
				validateToolArguments({ name: "write", description: "", parameters: { type: "object" } }, call),
			).toThrow("Tool call arguments are not valid JSON");
		},
	);

	test("maps response.incomplete to a length stop with usage populated", async () => {
		const { output } = await run([
			added(message("msg_1", [], "in_progress"), 0),
			ev("content_part.added", { output_index: 0, item_id: "msg_1", part: text("") }),
			textDelta("msg_1", "Hello, trunc"),
			itemDone(message("msg_1", [text("Hello, trunc")], "incomplete"), 0),
			incomplete("max_output_tokens", {
				id: "resp_incomplete",
				usage: { input_tokens: 7, output_tokens: 9, total_tokens: 16, input_tokens_details: { cached_tokens: 2 } },
			}),
		]);

		expect(output).toMatchObject({
			stopReason: "length",
			responseId: "resp_incomplete",
			usage: { input: 5, cacheRead: 2, output: 9, totalTokens: 16 },
		});
		expect(output.content).toEqual([textBlock("Hello, trunc")]);
	});

	const patch = "*** Begin Patch\n*** End Patch";
	test.each([
		{
			name: "promotes function calls with strict-complete streamed arguments",
			events: [added(fnCall("fc", ""), 0), fnDelta("fc", '{"path":"a.txt"} \n\t')],
			stopReason: "toolUse",
			content: [readCall("a.txt")],
		},
		{
			name: "keeps function calls at length when only output_item.done closes arguments",
			events: [
				added(fnCall("fc"), 0),
				fnDelta("fc", '{"path":"a.txt"}'),
				itemDone(fnCall("fc", '{"path":"a.txt"}'), 0),
			],
			stopReason: "length",
			content: [readCall("a.txt")],
		},
		{
			name: "promotes custom tool calls closed by input done",
			events: [added(customCall("ct", ""), 0), customDelta("ct", patch), customInputDone("ct", patch)],
			stopReason: "toolUse",
			content: [patchCall(patch)],
		},
		{
			name: "keeps custom tools at length when only output_item.done closes input",
			events: [added(customCall("ct", ""), 0), itemDone(customCall("ct", patch), 0)],
			stopReason: "length",
			content: [patchCall(patch)],
		},
		{
			name: "keeps the turn at length when any function call has a JSON prefix",
			events: [
				added(fnCall("fc1"), 0),
				fnDelta("fc1", '{"path":"a.txt"}'),
				added(fnCall("fc2"), 1),
				fnDelta("fc2", '{"path":"b.txt"', 1),
			],
			stopReason: "length",
			content: [
				readCall("a.txt"),
				expect.objectContaining({
					type: "toolCall",
					arguments: { __parseError: expect.any(String), __rawJson: '{"path":"b.txt"' },
				}),
			],
		},
		{
			name: "keeps unfinished custom-tool input at length",
			events: [
				added(fnCall("fc"), 0),
				fnDelta("fc", '{"path":"a.txt"}'),
				added(customCall("ct", ""), 1),
				customDelta("ct", "*** Begin Patch", 1),
			],
			stopReason: "length",
			content: [readCall("a.txt"), patchCall("*** Begin Patch")],
		},
		{
			name: "keeps a function call at length when its arguments.done carries the cut JSON prefix",
			events: [
				added(fnCall("fc"), 0),
				fnDelta("fc", '{"path":"a.tx'),
				ev("function_call_arguments.done", { output_index: 0, item_id: "fc", arguments: '{"path":"a.tx' }),
				itemDone({ ...fnCall("fc", '{"path":"a.tx'), status: "incomplete" }, 0),
			],
			stopReason: "length",
			content: [
				expect.objectContaining({
					type: "toolCall",
					arguments: { __parseError: expect.any(String), __rawJson: '{"path":"a.tx' },
				}),
			],
		},
		{
			name: "still promotes a function call whose arguments.done parses",
			events: [
				added(fnCall("fc"), 0),
				fnDelta("fc", '{"path":"a.txt"}'),
				ev("function_call_arguments.done", { output_index: 0, item_id: "fc", arguments: '{"path":"a.txt"}' }),
			],
			stopReason: "toolUse",
			content: [readCall("a.txt")],
		},
	])("max-output incomplete $name", async ({ events, stopReason, content }) => {
		const { output } = await run([...events, incomplete("max_output_tokens")]);
		expect(output.stopReason).toBe(stopReason);
		expect(output.content).toEqual([...content]);
	});

	// The auth gateway's Responses encoder sends a call's streamed text as its `arguments.done` when the call
	// ends, and closes the item `completed`; at a `length` stop that text is the cut JSON prefix. The client
	// must not read that `.done` as proof the call finished.
	test("keeps a call that the gateway encoder cut at max output at length", async () => {
		const call: ToolCall = { type: "toolCall", id: "call_1", name: "read", arguments: {} };
		const message: AssistantMessage = {
			...makeOutput(),
			api: "openai-completions",
			content: [call],
			stopReason: "length",
		};
		const providerEvents: AssistantMessageEvent[] = [
			{ type: "start", partial: message },
			{ type: "toolcall_start", contentIndex: 0, partial: message },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"a.tx', partial: message },
			{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message },
			{ type: "done", reason: "length", message },
		];
		const providerStream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			for (const event of providerEvents) providerStream.push(event);
			providerStream.end();
		});
		const sse = await new Response(encodeStream(providerStream, "gpt-test")).text();
		const events: Ev[] = sse
			.split("\n")
			.filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
			.map(line => JSON.parse(line.slice("data: ".length)) as Ev);
		expect(events.map(event => event.type)).toContain("response.function_call_arguments.done");

		const { output } = await run(events);

		expect(output.stopReason).toBe("length");
	});

	test.each([
		{ name: "absent terminal content preserves streamed text", deltas: ["Hello", " world"], expected: "Hello world" },
		{
			name: "empty terminal content preserves streamed text",
			deltas: ["Hello", " world"],
			terminal: [],
			expected: "Hello world",
		},
		{
			name: "identical terminal text is not appended to streamed text",
			deltas: ["Same text"],
			terminal: [text("Same text")],
			expected: "Same text",
		},
		{ name: "terminal text replaces streamed text", deltas: ["draft"], terminal: [text("final")], expected: "final" },
		{
			name: "explicit empty terminal text clears streamed text",
			deltas: ["draft"],
			terminal: [text("")],
			expected: "",
		},
		{
			name: "terminal refusal replaces streamed text",
			deltas: ["draft"],
			terminal: [{ type: "refusal", refusal: "I cannot help with that." }],
			expected: "I cannot help with that.",
		},
	])("finalizes message text when $name", async ({ deltas, terminal, expected }) => {
		const { output, emitted } = await run([
			added(message("msg_1", [], "in_progress"), 0),
			...deltas.map(delta => textDelta("msg_1", delta)),
			itemDone(message("msg_1", terminal), 0),
			completed(),
		]);
		expect(output.content).toEqual([textBlock(expected)]);
		expect(emitted.find(e => e.type === "text_end")?.content).toBe(expected);
	});

	test("keeps separate message output items from concatenating", async () => {
		const { output, emitted } = await run([
			...["First", "Second"].flatMap((value, i) => [
				added(message(`msg_${i}`, [], "in_progress"), i),
				textDelta(`msg_${i}`, value, i),
				itemDone(message(`msg_${i}`, []), i),
			]),
			completed(),
		]);
		expect(output.content).toEqual([textBlock("First"), textBlock("Second")]);
		expect(emitted.filter(e => e.type === "text_end").map(e => [e.contentIndex, e.content])).toEqual([
			[0, "First"],
			[1, "Second"],
		]);
	});

	test.each(["*** Begin Patch", undefined])(
		"persists completed custom tool input when terminal input is %j",
		async input => {
			const streamed = "*** Begin Patch";
			const { output, emitted } = await run([
				added(customCall("ctc_1", ""), 0),
				customDelta("ctc_1", streamed),
				customInputDone("ctc_1", streamed),
				itemDone(customCall("ctc_1", input), 0),
			]);
			expect(output.content).toEqual([patchCall(streamed)]);
			const end = emitted.find(e => e.type === "toolcall_end") as { toolCall: { arguments: unknown } } | undefined;
			expect(end?.toolCall.arguments).toEqual({ input: streamed });
		},
	);

	// Codex-lineage `end_turn: false` -> non-terminal stop the agent loop can act on;
	// platform responses carry no end_turn field -> no pause marker.
	test.each([
		{ extra: { end_turn: false }, stopDetails: { type: "pause_turn" } },
		{ extra: {}, stopDetails: undefined },
	])("maps response.completed %j to stopDetails", async ({ extra, stopDetails }) => {
		const { output } = await run([
			added(message("msg_1", [], "in_progress"), 0),
			itemDone({ ...message("msg_1", [text("Scanning the repo first.")]), phase: "commentary" }, 0),
			completed(extra),
		]);
		expect(output.stopReason).toBe("stop");
		expect(output.stopDetails).toEqual(stopDetails);
	});

	const webSearch = (fields: Ev = {}): Ev => ({
		type: "web_search_call",
		id: "ws_1",
		action: { type: "search" },
		...fields,
	});
	test.each([
		{
			name: "pauses a completed hosted web search with no visible output",
			events: [itemDone(webSearch({ status: "completed" }), 1)],
			stopDetails: { type: "pause_turn" },
		},
		{
			name: "pauses a status-less hosted web search with no visible output",
			events: [itemDone(webSearch(), 1)],
			stopDetails: { type: "pause_turn" },
		},
		{
			name: "finishes a hosted web search when the response includes visible output",
			events: [
				itemDone(webSearch({ status: "completed" }), 0),
				itemDone(message("msg_search", [text("Search complete")]), 1),
			],
			stopDetails: undefined,
		},
	])("$name", async ({ events, stopDetails }) => {
		const { output } = await run([...events, completed()]);
		expect(output.stopReason).toBe("stop");
		expect(output.stopDetails).toEqual(stopDetails);
	});
});

describe("processResponsesStream: reasoning summary recovery", () => {
	test("streams summary deltas when the provider omits summary_part.added", async () => {
		const summary = { output_index: 0, item_id: "rs_ollama", summary_index: 0 };
		const { output, emitted } = await run([
			added(reasoning("rs_ollama"), 0),
			ev("reasoning_summary_text.delta", { ...summary, delta: "Let's " }),
			ev("reasoning_summary_text.done", { ...summary, text: "Let's check" }),
			itemDone(reasoning("rs_ollama"), 0),
			completed(),
		]);
		expect(output.content).toEqual([thinkingBlock("Let's check")]);
		expect(deltasOf(emitted, "thinking_delta")).toEqual(["Let's ", "check"]);
		expect(emitted.find(e => e.type === "thinking_end")?.content).toBe("Let's check");
	});

	test.each([
		{
			name: "payloadless summary parts and omitted indices across active sections",
			frames: [
				ev("reasoning_summary_part.added"),
				ev("reasoning_summary_text.delta"),
				ev("reasoning_summary_text.done"),
				ev("reasoning_summary_text.done", { text: "First" }),
				ev("reasoning_summary_part.done"),
				ev("reasoning_summary_part.added", { part: { type: "summary_text" } }),
			],
		},
		{
			// The proxy omits both summary_part.added and summary_index for the
			// next section; the indexless delta/done must open a fresh part.
			name: "a new section after an omitted index on a closed part",
			frames: [ev("reasoning_summary_text.done", { text: "First" }), ev("reasoning_summary_part.done")],
		},
	])("recovers $name", async ({ frames }) => {
		const { output, emitted } = await run([
			added(reasoning("rs_proxy")),
			...frames,
			ev("reasoning_summary_text.delta", { delta: "Sec" }),
			ev("reasoning_summary_text.done", { text: "Second" }),
			itemDone(reasoning("rs_proxy")),
			completed(),
		]);
		expect(deltasOf(emitted, "thinking_delta")).toEqual(["First", "\n\n", "Sec", "ond"]);
		expect(output.content).toEqual([thinkingBlock("First\n\nSecond")]);
	});

	test("routes reasoning finalization by output_index when item ids are absent", async () => {
		const { output } = await run([
			added(reasoning(), 0),
			added(reasoning(), 1),
			itemDone(reasoning(undefined, ["Plan", "Planning details"]), 0),
			itemDone(reasoning(undefined, ["second"]), 1),
			completed(),
		]);
		expect(output.content).toEqual([signedThinking("Plan\n\nPlanning details"), signedThinking("second")]);
	});

	test("preserves streamed reasoning when the done item has no summary text", async () => {
		const summary = { output_index: 0, item_id: "rs_1", summary_index: 0 };
		const { output } = await run([
			added(reasoning("rs_1"), 0),
			ev("reasoning_summary_part.added", { ...summary, part: { type: "summary_text", text: "" } }),
			ev("reasoning_summary_text.delta", { ...summary, delta: "streamed thinking" }),
			itemDone(reasoning("rs_1"), 0),
			completed(),
		]);
		expect(output.content).toEqual([signedThinking("streamed thinking")]);
		expect(output.stopDetails).toBeUndefined();
	});
});

describe("processResponsesStream: lost output_item.added recovery", () => {
	test("synthesizes the tool-call block when output_item.added was lost", async () => {
		const { output, emitted } = await run([itemDone(fnCall("fc_lost", '{"path":"a.txt"}'), 0), completed()]);
		expect(output.content).toEqual([readCall("a.txt")]);
		// The toolUse override fires because the call now exists in content; the
		// agent loop executes tools from message.content.
		expect(output.stopReason).toBe("toolUse");
		expect(emitted.find(e => e.type === "toolcall_end")?.contentIndex).toBe(0);
	});

	test("synthesizes the text block when message output_item.added was lost", async () => {
		const { output, emitted } = await run([itemDone(message("msg_lost", [text("Recovered text")]), 0), completed()]);
		expect(output.content).toEqual([textBlock("Recovered text")]);
		expect(emitted.find(e => e.type === "text_end")?.content).toBe("Recovered text");
	});

	test("normalizes a completed native image generation call into visible assistant content", async () => {
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const image = { type: "image", data, mimeType: "image/png" } as const;
		const { output, emitted } = await run([
			itemDone({ type: "image_generation_call", id: "ig_1", status: "completed", result: data }, 0),
			completed(),
		]);
		expect(output.content).toEqual([image]);
		expect(emitted.find(e => e.type === "image_end")).toEqual({
			type: "image_end",
			contentIndex: 0,
			content: image,
			partial: output,
		});
	});
});

describe("processResponsesStream: terminal bookkeeping", () => {
	test.each([
		{ event: incomplete("content_filter"), message: "incomplete: content_filter" },
		{
			event: {
				type: "error",
				error: { code: "context_length_exceeded", message: "Your input exceeds the context window limit" },
			},
			message: "Error Code context_length_exceeded: Your input exceeds the context window limit",
		},
	])("throws $message", async ({ event, message }) => {
		await expect(run([event])).rejects.toThrow(message);
	});

	test("preserves premiumRequests across usage population", async () => {
		const initial = makeOutput();
		initial.usage.premiumRequests = 3;
		const { output } = await run(
			[completed({ usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } })],
			initial,
		);
		expect(output.usage).toMatchObject({ premiumRequests: 3, input: 4, output: 2 });
	});

	test("stops pulling after response.completed even when the source never ends", async () => {
		const output = makeOutput();
		let onCompletedCalled = false;
		// Misbehaving providers deliver the terminal event but never close the
		// connection. The processor must break out instead of parking on
		// `iterator.next()` until the idle watchdog errors the turn.
		async function* neverEndingStream(): AsyncIterable<ResponseStreamEvent> {
			yield completed({
				id: "resp_open",
				usage: { input_tokens: 1, output_tokens: 1 },
			}) as unknown as ResponseStreamEvent;
			await new Promise<never>(() => {}); // connection held open forever
		}

		await processResponsesStream(neverEndingStream(), output, { push: () => {}, end: () => {} } as never, model, {
			onCompleted: () => {
				onCompletedCalled = true;
			},
		});

		expect(onCompletedCalled).toBe(true);
		expect(output.responseId).toBe("resp_open");
	});
});

describe("processResponsesStream: payloadless proxy frames", () => {
	test.each([
		{ wireType: "output_text", field: "text", value: "Recovered answer" },
		{ wireType: "refusal", field: "refusal", value: "Cannot comply" },
	])("recovers $wireType done snapshots without undefined or duplicate deltas", async ({ wireType, field, value }) => {
		const msg = { type: "message", id: "msg_proxy" };
		const { output, emitted } = await run([
			added({ ...msg, content: [] }),
			ev("content_part.added"),
			ev(`${wireType}.delta`),
			ev(`${wireType}.done`),
			ev(`${wireType}.done`, { [field]: value }),
			ev(`${wireType}.done`, { [field]: value }),
			itemDone({ ...msg, content: [] }),
			completed(),
		]);
		expect(deltasOf(emitted, "text_delta")).toEqual([value]);
		expect(output.content).toEqual([textBlock(value)]);
	});

	test("keeps function and custom tool snapshots authoritative after missing delta and done payloads", async () => {
		const fn = { type: "function_call", id: "fc_proxy", call_id: "call_fn", name: "read" };
		const custom = { type: "custom_tool_call", id: "ct_proxy", call_id: "call_custom", name: "patch" };
		const { output, emitted } = await run([
			added({ ...fn, arguments: "" }, 0),
			ev("function_call_arguments.delta", { output_index: 0 }),
			ev("function_call_arguments.done", { output_index: 0 }),
			itemDone({ ...fn, arguments: '{"path":"answer.txt"}' }, 0),
			added({ ...custom, input: "" }, 1),
			ev("custom_tool_call_input.delta", { output_index: 1, delta: "partial" }),
			ev("custom_tool_call_input.delta", { output_index: 1 }),
			ev("custom_tool_call_input.done", { output_index: 1 }),
			itemDone({ ...custom, input: "complete patch" }, 1),
			completed(),
		]);
		expect(deltasOf(emitted, "toolcall_delta")).toEqual(["partial"]);
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "answer.txt" } }),
			expect.objectContaining({ type: "toolCall", name: "patch", arguments: { input: "complete patch" } }),
		]);
		expect(output.stopReason).toBe("toolUse");
	});

	const readme = '{"path": "README.md"}';
	test.each([
		{
			name: "a blank done after deltas, full item",
			deltas: ['{"path": ', '"README.md"}'],
			done: "",
			item: readme,
			expected: { path: "README.md" },
		},
		{
			name: "a blank done after deltas, empty item",
			deltas: ['{"path": ', '"README.md"}'],
			done: "",
			item: "",
			expected: { path: "README.md" },
		},
		{
			name: "a blank done without deltas, full item",
			deltas: [],
			done: "",
			item: readme,
			expected: { path: "README.md" },
		},
		{
			name: "a blank done after truncated deltas, full item",
			deltas: ['{"path": "READ'],
			done: "",
			item: readme,
			expected: { path: "README.md" },
		},
		{
			name: "a zero-argument done, conflicting item",
			deltas: ["{}"],
			done: "{}",
			item: '{"path": "other"}',
			expected: {},
		},
		{ name: "a null done, null item", deltas: ["null"], done: "null", item: "null", expected: null },
	])("finalizes function arguments from $name", async ({ deltas, done, item, expected }) => {
		const { output } = await run([
			added(fnCall("fc_done"), 0),
			...deltas.map(delta => ev("function_call_arguments.delta", { output_index: 0, delta })),
			ev("function_call_arguments.done", { output_index: 0, arguments: done }),
			itemDone(fnCall("fc_done", item), 0),
			completed(),
		]);
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "read", arguments: expected }),
		]);
	});

	test("keeps a full done payload when a late delta and an empty item follow", async () => {
		const { output } = await run([
			added(fnCall("fc_late"), 0),
			ev("function_call_arguments.delta", { item_id: "fc_late", delta: readme }),
			ev("function_call_arguments.done", { item_id: "fc_late", arguments: readme }),
			ev("function_call_arguments.delta", { item_id: "fc_late", delta: " " }),
			itemDone(fnCall("fc_late"), 0),
			completed(),
		]);
		expect(output.content).toEqual([readCall("README.md")]);
	});

	test("ignores missing raw reasoning deltas while retaining the final reasoning snapshot", async () => {
		const { output, emitted } = await run([
			added(reasoning("rs_raw")),
			ev("reasoning_text.delta"),
			ev("reasoning_text.delta", { delta: "Plan" }),
			itemDone({ ...reasoning("rs_raw"), content: [{ type: "reasoning_text", text: "Plan" }] }),
			completed(),
		]);
		expect(deltasOf(emitted, "thinking_delta")).toEqual(["Plan"]);
		expect(output.content).toEqual([thinkingBlock("Plan")]);
	});

	test("keeps completed custom input when the terminal item repeats an empty input", async () => {
		const item = { type: "custom_tool_call", id: "ct_empty", call_id: "ct", name: "patch" };
		const { output } = await run([
			added({ ...item, input: "" }),
			ev("custom_tool_call_input.delta", { delta: "partial patch" }),
			ev("custom_tool_call_input.done", { input: "complete patch" }),
			itemDone({ ...item, input: "" }),
			completed(),
		]);
		expect(output.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "patch", arguments: { input: "complete patch" } }),
		]);
	});
});

describe("processResponsesStream: malformed frames", () => {
	const REASONING = reasoning();
	const MESSAGE = { type: "message", content: [] };
	const FN = { type: "function_call", call_id: "fn", name: "read", arguments: "" };
	const CUSTOM = { type: "custom_tool_call", call_id: "ct", name: "patch", input: "" };
	const snapshots: [string, string, Ev][] = [
		["reasoning_summary_text", "text", REASONING],
		["output_text", "text", MESSAGE],
		["refusal", "refusal", MESSAGE],
		["function_call_arguments", "arguments", FN],
		["custom_tool_call_input", "input", CUSTOM],
	];
	const cases: Case[] = [
		...[null, -1, 0.5, "0"].map((index): Case => [
			`malformed summary index ${JSON.stringify(index)} instead of guessing a section`,
			[added(REASONING), ev("reasoning_summary_text.done", { summary_index: index, text: "Plan" })],
		]),
		...[null, { type: "summary_text", text: null }].map((part): Case => [
			`explicit null summary part or text ${JSON.stringify(part)}`,
			[added(REASONING), ev("reasoning_summary_part.added", { part })],
		]),
		...[...snapshots, ["reasoning_text", "text", REASONING] as const].flatMap(([event, , item]) =>
			[null, { text: "not a string" }].map((delta): Case => [
				`non-string ${event} delta ${JSON.stringify(delta)}`,
				[added(item), ev(`${event}.delta`, { delta })],
			]),
		),
		...snapshots.map(([event, field, item]): Case => [
			`explicit null ${event} done snapshot`,
			[added(item), ev(`${event}.done`, { [field]: null })],
		]),
		[
			"explicit null terminal custom input instead of falling back to streamed input",
			[
				added({ ...CUSTOM, id: "ct_null" }),
				ev("custom_tool_call_input.delta", { delta: "partial patch" }),
				ev("custom_tool_call_input.done", { input: "complete patch" }),
				itemDone({ ...CUSTOM, id: "ct_null", input: null }),
			],
		],
	];
	test.each(cases)("rejects %s with a TypeError", async (_name, events) => {
		await expect(run(structuredClone(events))).rejects.toBeInstanceOf(TypeError);
	});
});

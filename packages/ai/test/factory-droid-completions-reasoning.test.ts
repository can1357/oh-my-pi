import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { type FactoryDroidOptions, streamFactoryDroid } from "../src/providers/factory-droid";
import { encodeFactoryDroidCompletionsToolName } from "../src/providers/factory-droid/tool-names";
import type { AssistantMessage, Context, Message, Model, ToolResultMessage } from "../src/types";
import {
	assistantTurn,
	captureFetch,
	completionsChunks,
	factoryModel,
	kimiK3,
	WORKOS_TOKEN,
} from "./helpers/factory-droid";
import { eventTypes, factoryTurn, prompt, stalledFetch } from "./helpers/tai6";

type WireMessage = Record<string, unknown>;

const glm53 = (upstream = "baseten") => factoryModel("glm-5.3", [upstream]);
const mistralMedium35 = () => factoryModel("mistral-medium-3.5");
const readTool = [{ name: "Read", description: "Read file", parameters: type({ path: "string" }) }];

/** One completions turn on `model`, answered with plain text unless `chunks` says otherwise. */
async function send(
	model: Model<"factory-droid-agent">,
	options: FactoryDroidOptions = {},
	context: Context | string = "hello",
	chunks = completionsChunks("OK", model.id),
) {
	const turn = await factoryTurn(model, chunks, options, context);
	return { ...turn, messages: turn.request?.body.messages as WireMessage[] };
}

/** One chat-completion chunk carrying `delta`. */
function completion(model: string, delta: Record<string, unknown>, finish_reason?: string): string {
	return JSON.stringify({
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 1,
		model,
		choices: [{ index: 0, delta, finish_reason }],
	});
}

/** Typed completions content: thinking parts, then optional text. */
const typedThinking = (thinking: string) => ({ type: "thinking", thinking: [{ type: "text", text: thinking }] });

function toolResult(toolCallId: string, text = "body", toolName = "Read"): ToolResultMessage {
	return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, timestamp: 3 };
}

/** Assistant tool-call turn plus its tool result, as stored by a prior turn. */
function toolTurn(key: string, model: string): Message[] {
	return [
		assistantTurn([{ type: "toolCall", id: `call_${key}`, name: "Read", arguments: { path: "/tmp/x" } }], model),
		toolResult(`call_${key}`),
	];
}

const user = (content: string, timestamp = 1): Message => ({ role: "user", content, timestamp });
const assistantWith = (messages: WireMessage[], predicate: (message: WireMessage) => boolean = () => true) =>
	messages.find(message => message.role === "assistant" && predicate(message));

describe("Factory Droid completions reasoning matrix", () => {
	it("lets a caller override the pinned completions temperature", async () => {
		expect((await send(kimiK3(), { temperature: 0.2 })).request.body.temperature).toBe(0.2);
	});

	it.each(["kimi-k3", "kimi-k3.1-pro"])("names the tool on %s's tool-result message", async id => {
		const model = factoryModel(id, ["fireworks"]);
		const { messages } = await send(
			model,
			{},
			{ messages: [user("read it"), ...toolTurn("n", model.id)], tools: readTool },
		);
		expect(messages.find(message => message.role === "tool")?.name).toBe("Read");
	});

	it("releases the first-event budget and aborts a stalled completions stream via the idle watchdog", async () => {
		// One chunk, then a stall: a leaked 60s first-event budget would hang instead of the 50ms idle watchdog firing.
		const first = completion("kimi-k3", { role: "assistant", content: "hi" });
		const stream = streamFactoryDroid(kimiK3(), prompt("hi"), {
			apiKey: WORKOS_TOKEN,
			streamIdleTimeoutMs: 50,
			streamFirstEventTimeoutMs: 60_000,
			fetch: stalledFetch(`data: ${first}\n\n`),
		});
		const events = await eventTypes(stream);
		expect(events).toContain("text_delta");
		expect(events).toContain("error");
		expect(events).not.toContain("done");
	});

	it.each(["baseten", "mistral", "databricks"])(
		"emits GLM reasoning_effort verbatim without template or history fields via %s",
		async upstream => {
			const { request } = await send(glm53(upstream), { reasoning: Effort.Max });
			expect(request.headers["x-api-provider"]).toBe(upstream);
			// "max" passes verbatim on the completions route (no max -> xhigh mapping).
			expect(request.body.reasoning_effort).toBe("max");
			expect(request.body.chat_template_args).toBeUndefined();
			expect(request.body.reasoning_history).toBeUndefined();
		},
	);

	// Droid 0.250.0 gives the 1017 checkpoint Baseten's reasoning-effort mode, so thinking off is `none`;
	// the base model's Baseten route is forced-on and clamps off to its lowest rung.
	it.each([
		{ id: "deepseek-v4.1-flash-1017", effort: "none" },
		{ id: "deepseek-v4.1-flash", effort: "low" },
	])("sends thinking off on $id's Baseten route as reasoning_effort $effort", async ({ id, effort }) => {
		const { request } = await send(factoryModel(id, ["baseten"]), { disableReasoning: true });
		expect(request.headers["x-api-provider"]).toBe("baseten");
		expect(request.body.reasoning_effort).toBe(effort);
	});

	it("decodes and replays typed thinking for GLM routed through Mistral, not only Mistral model IDs", async () => {
		const content = [typedThinking("route-specific"), { type: "text", text: "answer" }];
		const chunks = [completion("glm-5.3", { content }), ...completionsChunks("", "glm-5.3").slice(1)];
		const { result: first } = await send(glm53("mistral"), { reasoning: Effort.High }, "hello", chunks);
		expect(first.content).toMatchObject([
			{ type: "thinking", thinking: "route-specific" },
			{ type: "text", text: "answer" },
		]);
		const { messages } = await send(
			glm53("mistral"),
			{ reasoning: Effort.High },
			{
				messages: [user("hello"), first, user("continue", 2)],
			},
		);
		expect(assistantWith(messages)?.content).toEqual(content);
	});

	it.each([
		{
			name: "heals text-only Mistral typed parts",
			delta: { content: [{ type: "text", text: "<think>reason</think>answer" }] },
		},
		{
			name: "retains scalar reasoning beside typed text-only content",
			delta: { reasoning_content: "reason", content: [{ type: "text", text: "answer" }] },
		},
	])("$name instead of dropping the thinking", async ({ delta }) => {
		const { result } = await send(mistralMedium35(), { reasoning: Effort.High }, "hello", [
			completion("mistral-medium-3.5", delta, "stop"),
		]);
		expect(result.content).toContainEqual(expect.objectContaining({ type: "thinking", thinking: "reason" }));
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "answer" }));
	});

	it.each(["minimax-m3", "mistral-medium-3.5", "mistral-large-4"])(
		"preserves %s reasoning over two tool turns with native implicit effort",
		async modelId => {
			const model = factoryModel(modelId);
			const tools = [{ name: "Read", description: "read", parameters: type({}) }];
			const requests: WireMessage[] = [];
			const messages: Message[] = [user("inspect twice")];
			for (let turn = 0; turn < 3; turn++) {
				const reasoning = `reason-${turn}`;
				const delta = {
					...(modelId === "minimax-m3"
						? { reasoning_content: reasoning }
						: { content: [typedThinking(reasoning)] }),
					tool_calls: [
						{ index: 0, id: `call${turn}`, type: "function", function: { name: "Read", arguments: "{}" } },
					],
				};
				const { result, request } = await send(model, {}, { messages: [...messages], tools }, [
					completion(modelId, delta, "tool_calls"),
				]);
				requests.push(request.body);
				expect(result.stopReason).toBe("toolUse");
				const [call] = result.content.filter(block => block.type === "toolCall");
				messages.push(result, toolResult(call.id, `result-${turn}`));
			}
			for (const body of requests) {
				expect(body.reasoning_effort).toBe("high");
				expect(body.reasoning_history).toBeUndefined();
			}
			const replay = (requests[2].messages as WireMessage[]).filter(message => message.role === "assistant");
			expect(replay).toHaveLength(2);
			replay.forEach((message, turn) => {
				if (modelId === "minimax-m3") expect(message.reasoning_content).toBe(`reason-${turn}`);
				else {
					expect(message.reasoning_content).toBeUndefined();
					expect(message.content).toContainEqual(typedThinking(`reason-${turn}`));
				}
			});
		},
	);

	it("decodes Mistral split thinking/text deltas and replays ordered typed reasoning with a tool call", async () => {
		const id = "mistral-medium-3.5";
		const call = {
			index: 0,
			id: "abcdefghi",
			type: "function",
			function: { name: "Read", arguments: '{"path":"x"}' },
		};
		const chunks = [
			completion(id, { content: [typedThinking("first ")] }),
			// The alias on the same chunk must not duplicate the typed thinking part.
			completion(id, {
				reasoning_content: "step",
				content: [typedThinking("step"), { type: "text", text: "Checking " }],
			}),
			completion(id, { content: "file", tool_calls: [call] }, "tool_calls"),
		];
		const base = { systemPrompt: ["Keep user policy"], tools: readTool };
		const { result: first } = await send(
			mistralMedium35(),
			{ reasoning: Effort.High },
			{ ...base, messages: [user("inspect")] },
			chunks,
		);
		expect(first.content).toMatchObject([
			{ type: "thinking", thinking: "first step", thinkingSignature: "mistral-content-parts" },
			{ type: "text", text: "Checking file" },
			{ type: "toolCall" },
		]);
		const { request, messages } = await send(
			mistralMedium35(),
			{ reasoning: Effort.High },
			{
				...base,
				messages: [user("inspect"), first, toolResult("abcdefghi"), user("summarize", 4)],
			},
		);
		expect(request.body.tools).toHaveLength(1);
		expect(JSON.stringify(messages)).toContain("Keep user policy");
		const replayed = assistantWith(messages, message => Boolean(message.tool_calls));
		expect(replayed?.content).toEqual([typedThinking("first step"), { type: "text", text: "Checking file" }]);
		expect(replayed?.reasoning_content).toBeUndefined();
		expect(messages.find(message => message.role === "tool")?.tool_call_id).toBe("abcdefghi");
	});

	it("does not suppress reasoning when a named tool is forced (kimi)", async () => {
		const { request } = await send(
			kimiK3(),
			{ reasoning: Effort.High, toolChoice: { type: "tool", name: "Read" } },
			{ messages: [user("read the file")], tools: readTool },
		);
		expect(request.body.tool_choice).toEqual({ type: "function", function: { name: "Read" } });
		expect(request.body.reasoning_effort).toBe("high");
		expect(request.body.reasoning_history).toBe("preserved");
	});

	it("ends with an error result when a provider retry wait rejects", async () => {
		// An empty completion triggers the shared empty-response retry; its rejected wait must end the stream, not hang it.
		const { result, captured } = await send(
			kimiK3(),
			{
				providerRetryWait: async () => {
					throw new Error("retry wait rejected");
				},
			},
			"hello",
			[completion("kimi-k3", { role: "assistant", content: "" }, "stop")],
		);
		expect(captured).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("retry wait rejected");
	});

	it("does not invent synthetic reasoning_content or content for kimi tool-call history", async () => {
		const { messages } = await send(
			kimiK3(),
			{},
			{
				messages: [user("read the file"), ...toolTurn("k", "kimi-k3"), user("now summarize", 4)],
			},
		);
		const toolCallTurn = assistantWith(messages, message => Boolean(message.tool_calls));
		expect(toolCallTurn).toMatchObject({ role: "assistant" });
		expect(toolCallTurn?.reasoning_content).toBeUndefined();
		// Empty assistant content is normalized to "" for the wire, never ".".
		expect(toolCallTurn?.content).not.toBe(".");
	});

	it("replays stored reasoning_content on assistant turns for glm-5.3", async () => {
		const stored: AssistantMessage = assistantTurn(
			[
				{ type: "thinking", thinking: "stored reasoning", thinkingSignature: "reasoning_content" },
				{ type: "text", text: "the answer" },
			],
			"glm-5.3",
		);
		const { messages } = await send(
			glm53(),
			{ reasoning: Effort.High },
			{
				messages: [user("think hard"), stored, user("continue", 3)],
			},
		);
		expect(assistantWith(messages)?.reasoning_content).toBe("stored reasoning");
	});

	it("forces a single-space reasoning_content only on deepseek tool-call turns", async () => {
		const id = "deepseek-v4.1-flash";
		const { messages } = await send(
			factoryModel(id, ["fireworks"]),
			{},
			{
				messages: [
					user("read the file"),
					assistantTurn([{ type: "text", text: "answer with no reasoning" }], id),
					user("now call the tool", 3),
					...toolTurn("d", id),
					user("summarize", 6),
				],
			},
		);
		const assistants = messages.filter(message => message.role === "assistant");
		expect(assistants.map(message => [Boolean(message.tool_calls), message.reasoning_content])).toEqual([
			[false, undefined],
			[true, " "],
		]);
	});
});

describe("Factory Droid completions long tool names", () => {
	const LONG = `mcp__${"long_server__".repeat(4)}${"t".repeat(16)}`;
	const LONG_WIRE = "mcp__long_server__long_server__long_server__long_server_7c6fd6f9";
	const tool = (name: string) => ({ name, description: "d", parameters: type({ path: "string" }) });
	/** Chunks returning one tool call per name, then `tool_calls`. */
	const callChunks = (...names: string[]) => [
		completion("kimi-k3", {
			role: "assistant",
			tool_calls: names.map((name, index) => ({
				index,
				id: `call_${index}`,
				type: "function",
				function: { name, arguments: '{"path":"b"}' },
			})),
		}),
		completion("kimi-k3", {}, "tool_calls"),
	];
	const wireToolNames = (body: Record<string, unknown>) =>
		(body.tools as Array<{ function: { name: string } }>).map(entry => entry.function.name);
	const toolCallNames = (message: AssistantMessage) =>
		message.content.flatMap(block => (block.type === "toolCall" ? [block.name] : []));

	it("sends a 73-character name capped to 64 and keeps its call and result in replayed history", async () => {
		expect(LONG).toHaveLength(73);
		const history = [
			user("go"),
			assistantTurn([{ type: "toolCall", id: "call_long", name: LONG, arguments: { path: "a" } }], "kimi-k3"),
			toolResult("call_long", "long result", LONG),
		];
		const { result, request, messages } = await send(
			kimiK3(),
			{},
			{ messages: history, tools: [tool(LONG)] },
			callChunks(LONG_WIRE),
		);
		expect(wireToolNames(request.body)).toEqual([LONG_WIRE]);
		const replayedCalls = assistantWith(messages)?.tool_calls as Array<{ function: { name: string } }>;
		expect(replayedCalls[0].function.name).toBe(LONG_WIRE);
		expect(messages.find(message => message.role === "tool")?.content).toContain("long result");
		expect(toolCallNames(result)).toEqual([LONG]);
	});

	it("declares names of 64 characters or fewer verbatim, dots included", async () => {
		const { request } = await send(
			kimiK3(),
			{},
			{ messages: [user("go")], tools: [tool("mcp.server.tool"), tool("mcp_server_tool")] },
		);
		expect(wireToolNames(request.body)).toEqual(["mcp.server.tool", "mcp_server_tool"]);
	});

	it.each([
		["tool", { type: "tool" as const, name: LONG }],
		["function", { type: "function" as const, function: { name: LONG } }],
	])("forces a long-named tool by its wire name (%s shape) and maps the call back", async (_shape, toolChoice) => {
		const { result, request } = await send(
			kimiK3(),
			{ toolChoice },
			{ messages: [user("go")], tools: [tool(LONG)] },
			callChunks(LONG_WIRE),
		);
		expect(request.body.tool_choice).toEqual({ type: "function", function: { name: LONG_WIRE } });
		expect(toolCallNames(result)).toEqual([LONG]);
	});

	it("maps parallel long and short calls back and names the caller's tool on every tool-call event", async () => {
		const stream = streamFactoryDroid(
			kimiK3(),
			{ messages: [user("go")], tools: [tool(LONG), tool("Read")] },
			{ apiKey: WORKOS_TOKEN, fetch: captureFetch([], callChunks(LONG_WIRE, "Read")) },
		);
		const eventNames: string[] = [];
		for await (const event of stream) {
			if (event.type === "toolcall_start") {
				const block = event.partial.content[event.contentIndex];
				if (block.type === "toolCall") eventNames.push(`start:${block.name}`);
			}
			if (event.type === "toolcall_end") eventNames.push(`end:${event.toolCall.name}`);
		}
		expect(toolCallNames(await stream.result())).toEqual([LONG, "Read"]);
		expect(eventNames).toEqual(expect.arrayContaining([`start:${LONG}`, `end:${LONG}`, "start:Read", "end:Read"]));
		expect(eventNames.some(name => name.includes(LONG_WIRE))).toBe(false);
	});

	it("refuses two long names that encode to the same wire name before sending", async () => {
		const dotted = `mcp.${"long_server.".repeat(4)}${"t".repeat(17)}`;
		const { result, captured } = await send(
			kimiK3(),
			{},
			{
				messages: [user("go")],
				tools: [tool(dotted), tool(dotted.replaceAll(".", "_"))],
			},
		);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("both encode as");
		expect(captured).toHaveLength(0);
	});

	it("caps at the limit it is given, so a catalog bound other than 64 moves the cap with it", () => {
		const wire = encodeFactoryDroidCompletionsToolName(LONG, 40);
		expect(wire).toHaveLength(40);
		expect(wire.slice(0, 31)).toBe(LONG.slice(0, 31));
		expect(encodeFactoryDroidCompletionsToolName(LONG, 73)).toBe(LONG);
	});
});

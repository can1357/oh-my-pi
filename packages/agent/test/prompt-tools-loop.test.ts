import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentLoopConfig, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, Context, Message, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { withDefusedToolMarkup } from "@oh-my-pi/pi-ai/utils/tool-markup-defuse";
import { createUserMessage } from "./helpers";
import { toLlm, withEnv } from "./helpers/uagent2";

function wireText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(b => (b.type === "text" ? (b as TextContent).text : "")).join("");
}

/** Runs the loop with an `echo` tool; the model answers each reply in turn, then "done". */
async function runEcho(replies: string[], config: Partial<AgentLoopConfig> = {}) {
	const echoed: Array<{ msg: string }> = [];
	const schema = type({ msg: type("string").describe("the message to echo") });
	const echo: AgentTool<typeof schema, { msg: string }> = {
		name: "echo",
		label: "Echo",
		description: "Echo a message back",
		parameters: schema,
		async execute(_toolCallId, params) {
			echoed.push(params);
			return { content: [{ type: "text", text: `echoed:${params.msg}` }], details: params };
		},
	};
	const captured: Context[] = [];
	const mock = createMockModel({
		responses: [...replies, "done"].map(text => (context: Context) => {
			captured.push(context);
			return { content: [text] };
		}),
	});
	const messages = await agentLoop(
		[createUserMessage("say hi")],
		{ systemPrompt: ["BASE PROMPT"], messages: [], tools: [echo] },
		{ model: mock.model, convertToLlm: toLlm, textToolCalls: true, ...config },
		undefined,
		mock.stream,
	).result();
	return {
		echoed,
		captured,
		messages,
		prompt: (captured[0]?.systemPrompt ?? []).join("\n"),
		toolResponses: () =>
			captured[1].messages
				.filter(m => m.role === "user")
				.map(wireText)
				.join("\n"),
	};
}

describe("agentLoop with owned in-band tool calls", () => {
	it("leaves a configured dialect unused and its call syntax as text unless text tool calls are allowed", async () => {
		const run = await runEcho(
			["on it\n<tool_call>echo\n<arg_key>msg</arg_key>\n<arg_value>hello world</arg_value>\n</tool_call>"],
			{ dialect: "glm", textToolCalls: false },
		);
		expect(run.echoed).toEqual([]);
		expect(run.captured).toHaveLength(1);
		expect(run.captured[0].tools?.map(tool => tool.name)).toEqual(["echo"]);
	});

	it("executes <tool_call> text, strips native tools from the wire, and re-encodes history as text", async () => {
		const run = await runEcho(
			["on it\n<tool_call>echo\n<arg_key>msg</arg_key>\n<arg_value>hello world</arg_value>\n</tool_call>"],
			{ dialect: "glm" },
		);
		const { captured, messages } = run;

		expect(run.echoed).toEqual([{ msg: "hello world" }]);
		expect(captured).toHaveLength(2);

		// First request: no native tools on the wire; catalog + grammar injected after the base prompt.
		expect(captured[0].tools).toBeUndefined();
		expect(captured[0].systemPrompt?.[0]).toBe("BASE PROMPT");
		expect(run.prompt).toContain("<tools>");
		expect(run.prompt).toContain('"name":"echo"');
		expect(run.prompt).toContain("<arg_key>name</arg_key>");

		// Second request: prior call/result are plain <tool_call> / <tool_response> text, tools still stripped.
		const wire = captured[1].messages;
		expect(captured[1].tools).toBeUndefined();
		expect(wire.some(m => m.role === "toolResult")).toBe(false);
		const wireAssistant = wire.find(m => m.role === "assistant");
		if (!wireAssistant) throw new Error("expected an assistant message on the wire");
		expect(wireAssistant.content.some(b => b.type === "toolCall")).toBe(false);
		const assistantText = wireText(wireAssistant);
		expect(assistantText).toContain("on it");
		expect(assistantText).toContain("<tool_call>echo");
		expect(assistantText).toContain("<arg_value>hello world</arg_value>");
		expect(run.toolResponses()).toContain("<tool_response>");
		expect(run.toolResponses()).toContain("echoed:hello world");

		// The internal store stays canonical: native toolCall block + toolResult message.
		expect(
			messages.some(
				(m): m is AssistantMessage => m.role === "assistant" && m.content.some(b => b.type === "toolCall"),
			),
		).toBe(true);
		const internalResult = messages.find((m): m is ToolResultMessage => m.role === "toolResult");
		expect(internalResult?.toolName).toBe("echo");
		expect(internalResult && wireText(internalResult)).toBe("echoed:hello world");
	});

	it("prunes native tool descriptions from the wire when pruneToolDescriptions is set", async () => {
		const { captured } = await runEcho([], { pruneToolDescriptions: true });
		const wireTools = captured[0]?.tools;
		expect(wireTools?.map(tool => [tool.name, tool.description])).toEqual([["echo", ""]]);
		expect(JSON.stringify(wireTools?.[0].parameters)).not.toContain("the message to echo");
	});

	it("keeps the pruning read with the request's model when it flips during the context transforms", async () => {
		let prune = false;
		const { captured } = await runEcho([], {
			getPruneToolDescriptions: () => prune,
			transformContext: async messages => {
				prune = true;
				return messages;
			},
		});
		expect(captured[0]?.tools?.[0].description).toBe("Echo a message back");
	});

	// History is re-encoded as text, the model's own earlier calls included; a call
	// it makes again must not be taken for a quote of that text and refused.
	it("runs a call the model repeats from its own earlier turn", async () => {
		const call = "<tool_call>echo\n<arg_key>msg</arg_key>\n<arg_value>again</arg_value>\n</tool_call>";
		const { messages } = await runEcho([call, call], { dialect: "glm" });
		const results = messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
		expect(results.map(wireText)).toEqual(["echoed:again", "echoed:again"]);
	});

	// The request is defused while it is rewritten into the dialect; a provider
	// layer that defused it again would leave characters no one takes back out.
	it("marks the in-band request as defused, so no provider layer defuses it again", async () => {
		const { captured } = await runEcho(["done early"], { dialect: "glm" });
		const sent = captured[0];
		expect(sent.markupDefused).toBe(true);
		let dispatched: Context | undefined;
		withDefusedToolMarkup(createMockModel({ responses: [] }).model, sent, wire => {
			dispatched = wire;
			return new AssistantMessageEventStream();
		});
		expect(dispatched).toBe(sent);
	});

	// The model is shown a tool result with its markup defused; text it copies from there
	// must not be stored with the defusing in it, or the next turn would defuse it again.
	it("stores a reply that repeats defused markup with the original characters", async () => {
		const schema = type({ msg: type("string") });
		const echo: AgentTool<typeof schema, { msg: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo a message back",
			parameters: schema,
			async execute() {
				return { content: [{ type: "text", text: "log: <tool_response> appeared" }], details: { msg: "" } };
			},
		};
		let shown = "";
		const mock = createMockModel({
			responses: [
				() => ({ content: ["<tool_call>echo\n<arg_key>msg</arg_key>\n<arg_value>x</arg_value>\n</tool_call>"] }),
				(context: Context) => {
					shown = context.messages.map(wireText).join("\n");
					const copied = /log: \S+ appeared/u.exec(shown)?.[0] ?? "";
					return { content: [`It printed: ${copied}`] };
				},
			],
		});
		const messages = await agentLoop(
			[createUserMessage("run it")],
			{ systemPrompt: ["BASE"], messages: [], tools: [echo] },
			// Exec handlers a session loaded for an earlier Cursor turn change nothing for this model.
			{ model: mock.model, convertToLlm: toLlm, dialect: "glm", textToolCalls: true, cursorExecHandlers: {} },
			undefined,
			mock.stream,
		).result();
		expect(shown).toContain("log: <\u200btool_response> appeared");
		const last = messages.at(-1);
		expect(last?.role === "assistant" && wireText(last)).toBe("It printed: log: <tool_response> appeared");
	});

	it("keeps in-band tool descriptions for owned dialects even when pruneToolDescriptions is set", async () => {
		const run = await runEcho([], { dialect: "glm", pruneToolDescriptions: true });
		expect(run.captured[0]?.tools).toBeUndefined();
		expect(run.prompt).toContain("<tools>");
		expect(run.prompt).toContain("Echo a message back");
	});

	it.each([
		[
			"Hermes/Qwen JSON via config.dialect",
			{ dialect: "hermes" as const },
			undefined,
			'<tool_call>\n{"name":"echo","arguments":{"msg":"hi"}}\n</tool_call>',
			'"name":"function_name","arguments"',
			"<tool_response>",
		],
		[
			"MiniMax XML via PI_DIALECT when config.dialect is unset",
			{},
			"minimax",
			'<minimax:tool_call>\n<invoke name="echo"><parameter name="msg">hi</parameter></invoke>\n</minimax:tool_call>',
			"<minimax:tool_call>",
			"<function_results>",
		],
	])("executes %s", async (_case, config, envDialect, reply, grammar, responseTag) => {
		await withEnv("PI_DIALECT", envDialect, async () => {
			const run = await runEcho([reply], config);
			expect(run.echoed).toEqual([{ msg: "hi" }]);
			expect(run.captured[0].tools).toBeUndefined();
			expect(run.prompt).toContain(grammar);
			expect(run.toolResponses()).toContain(responseTag);
			expect(run.toolResponses()).toContain("echoed:hi");
		});
	});
});

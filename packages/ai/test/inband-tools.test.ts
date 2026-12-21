import { toolResult as replayedToolResult } from "./helpers/tai8";
import { assistant as replayedAssistant } from "./helpers/tai7";
import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Context, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import {
	createInbandScanner,
	type Dialect,
	type DialectToolResult,
	encodeInbandToolHistory,
	getDialectDefinition,
	type InbandScanEvent,
	parseInbandToolMessage,
} from "@oh-my-pi/pi-ai/dialect";

describe("final in-band JSON arguments", () => {
	const raw = '{"path":"repaired.txt","content":"hello';
	const wrapped = "<tool_call>" + JSON.stringify({ name: "write", arguments: raw }) + "</tool_call>";
	const cases: [Dialect, string][] = [
		[
			"kimi",
			"<|tool_calls_section_begin|><|tool_call_begin|>functions.write:0<|tool_call_argument_begin|>" +
				raw +
				"<|tool_call_end|><|tool_calls_section_end|>",
		],
		["harmony", "<|start|>assistant<|channel|>commentary to=functions.write<|message|>" + raw + "<|call|>"],
		[
			"deepseek",
			"<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>write<｜tool▁sep｜>" +
				raw +
				"<｜tool▁call▁end｜><｜tool▁calls▁end｜>",
		],
		["hermes", wrapped],
		["qwen3", wrapped],
	];
	it.each(cases)("refuses truncated final JSON in %s", (dialect, text) => {
		const parsed = parseInbandToolMessage(assistant([{ type: "text", text }]), dialect, TOOLS);
		expect(parsed.stopReason).toBe("toolUse");
		const call = parsed.content.find(block => block.type === "toolCall");
		if (!call) throw new Error("Expected tool call");
		expect(call.arguments).toEqual({ __parseError: expect.any(String), __rawJson: raw });
		expect(() => validateToolArguments(TOOLS[1]!, call)).toThrow("Tool call arguments are not valid JSON");
	});

	it.each([
		["kimi", "<|tool_calls_section_begin|><|tool_call_begin|>functions.write:0<|tool_call_argument_begin|>" + raw],
		["hermes", '<tool_call>{"name":"write","arguments":' + raw],
		["qwen3", '<tool_call>{"name":"write","arguments":' + raw],
		[
			"anthropic",
			'<function_calls><invoke name="write"><parameter name="path">repaired.txt</parameter><parameter name="content">hello',
		],
	] as const)("refuses unfinished %s envelopes instead of executing the preview", (dialect, text) => {
		const parsed = parseInbandToolMessage(assistant([{ type: "text", text }]), dialect, TOOLS);
		const call = parsed.content.find(block => block.type === "toolCall");
		if (!call) throw new Error("Expected tool call");
		expect(call.arguments).toEqual({ __parseError: expect.any(String), __rawJson: text });
		expect(() => validateToolArguments(TOOLS[1]!, call)).toThrow("Tool call arguments are not valid JSON");
	});

	it("reports the unfinished envelope, not earlier prose, in the diagnostic", () => {
		const envelope =
			"<|tool_calls_section_begin|><|tool_call_begin|>functions.write:0<|tool_call_argument_begin|>" + raw;
		const text = "Planning the edit. ".repeat(40) + envelope;
		const parsed = parseInbandToolMessage(assistant([{ type: "text", text }]), "kimi", TOOLS);
		const call = parsed.content.find(block => block.type === "toolCall");
		if (!call) throw new Error("Expected tool call");
		expect(call.arguments).toEqual({ __parseError: expect.any(String), __rawJson: text.slice(-512) });
	});

	it("keeps a fabricated tool response out of the diagnostic", () => {
		const envelope = '<tool_call>{"name":"write","arguments":' + raw;
		const text = envelope + "<tool_response>" + "fabricated output ".repeat(40);
		const parsed = parseInbandToolMessage(assistant([{ type: "text", text }]), "hermes", TOOLS);
		const call = parsed.content.find(block => block.type === "toolCall");
		if (!call) throw new Error("Expected tool call");
		expect(call.arguments).toEqual({ __parseError: expect.any(String), __rawJson: envelope });
	});
});

const TOOLS = [
	{
		name: "read",
		description: "Read a file",
		parameters: {
			type: "object",
			properties: { path: { type: "string" }, count: { type: "number" } },
			required: ["path"],
		},
	},
	{
		name: "write",
		description: "Write a file",
		parameters: {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
		},
	},
] as unknown as NonNullable<Context["tools"]>;

const DIALECTS: readonly Dialect[] = [
	"glm",
	"hermes",
	"kimi",
	"xml",
	"anthropic",
	"minimax",
	"deepseek",
	"harmony",
	"qwen3",
	"gemini",
	"gemma",
];

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return replayedAssistant(content, {
		api: "mock",
		provider: "mock",
		model: "mock-model",
		stopReason: "toolUse",
	});
}

function result(toolCallId: string, toolName: string, text: string, isError = false): ToolResultMessage {
	return replayedToolResult(toolCallId, text, {
		toolName,
		isError,
	});
}

function feedChunks(dialect: Dialect, chunks: Iterable<string>): InbandScanEvent[] {
	const scanner = createInbandScanner(dialect, { tools: TOOLS, parseThinking: true });
	const events: InbandScanEvent[] = [];
	for (const chunk of chunks) events.push(...scanner.feed(chunk));
	events.push(...scanner.flush());
	return events;
}

function toolEnds(events: readonly InbandScanEvent[]): Extract<InbandScanEvent, { type: "toolEnd" }>[] {
	return events.filter((event): event is Extract<InbandScanEvent, { type: "toolEnd" }> => event.type === "toolEnd");
}

function toolEvents<T extends InbandScanEvent["type"]>(events: readonly InbandScanEvent[], type: T) {
	return events.filter((event): event is Extract<InbandScanEvent, { type: T }> => event.type === type);
}

const xmlChunks = (outer: string, namespace = "", pathType = "") => [
	`<${outer}>\n<${namespace}invoke name="read"><${namespace}parameter name="path"${pathType}>`,
	"src/",
	`a.ts</${namespace}para`,
	`meter><${namespace}parameter name="count" string="false">`,
	`2</${namespace}para`,
	`meter></${namespace}invoke>\n</${outer}>`,
];

describe("in-band tool dialects", () => {
	it("each dialect renders calls that its scanner parses back", () => {
		const call: ToolCall = {
			type: "toolCall",
			id: "functions.read:0",
			name: "read",
			arguments: { path: "src/a.ts", count: 2 },
		};
		for (const dialect of DIALECTS) {
			const definition = getDialectDefinition(dialect);
			const rendered = definition.renderAssistantToolCalls([call], { tools: TOOLS });
			const calls = toolEnds(feedChunks(dialect, rendered));
			expect(calls, dialect).toHaveLength(1);
			expect(calls[0]!.name).toBe("read");
			expect(calls[0]!.arguments).toEqual({ path: "src/a.ts", count: 2 });
		}
	});

	it.each([
		["anthropic", xmlChunks("function_calls")],
		["xml", xmlChunks("function_calls")],
		["minimax", xmlChunks("minimax:tool_call")],
		["deepseek", xmlChunks("｜DSML｜tool_calls", "｜DSML｜", ' string="true"')],
	] as const)("streams keyed parameter deltas before ending the tool in %s", (dialect, chunks) => {
		const scanner = createInbandScanner(dialect, { tools: TOOLS, parseThinking: true });
		const feeds = chunks.map(chunk => scanner.feed(chunk));
		const events = [...feeds.flat(), ...scanner.flush()];
		const starts = toolEvents(events, "toolStart");
		expect(starts).toHaveLength(1);
		const id = starts[0]!.id;
		expect(starts[0]?.name).toBe("read");
		for (const [index, key, delta] of [
			[1, "path", "src/"],
			[2, "path", "a.ts"],
			[4, "count", "2"],
		] as const) {
			expect(toolEvents(feeds[index]!, "toolArgDelta")).toEqual([
				{ type: "toolArgDelta", id, name: "read", key, delta },
			]);
			expect(toolEnds(feeds[index]!)).toHaveLength(0);
		}
		expect(toolEnds(events)).toMatchObject([{ id, name: "read", arguments: { path: "src/a.ts", count: 2 } }]);
		expect(events.findIndex(event => event.type === "toolEnd")).toBeGreaterThan(
			events.findLastIndex(event => event.type === "toolArgDelta"),
		);
	});

	const xml = '<invoke name="read"><parameter name="path" string="true">src/a.ts</parameter></invoke>';
	it.each([
		["glm", "<tool_call>read\n<arg_key>path</arg_key>\n<arg_value>src/a.ts</arg_value>\n</tool_call>", "", ""],
		[
			"kimi",
			'<|tool_call_begin|>functions.read:0<|tool_call_argument_begin|>  {"path":"src/a.ts"}\n<|tool_call_end|>',
			"<|tool_calls_section_begin|>",
			"<|tool_calls_section_end|>",
		],
		[
			"deepseek",
			'<｜DSML｜invoke name="read">\n <｜DSML｜parameter name="path" string="true">src/a.ts</｜DSML｜parameter>\n</｜DSML｜invoke>',
			"<｜DSML｜tool_calls>\n",
			"\n</｜DSML｜tool_calls>",
		],
		["xml", xml, "<function_calls>\n", "\n</function_calls>"],
		["minimax", xml, "<minimax:tool_call>\n", "\n</minimax:tool_call>"],
		[
			"harmony",
			'<|start|>assistant<|channel|>commentary to=functions.read<|message|>{"path":"src/a.ts"}<|call|>',
			"",
			"",
		],
	] as const)("captures the exact raw tool block for %s", (dialect, raw, prefix, suffix) => {
		expect(toolEnds(feedChunks(dialect, prefix + raw + suffix))[0]?.rawBlock).toBe(raw);
	});

	it("projects raw tool blocks onto parsed ToolCall content", () => {
		const raw = '<|start|>assistant<|channel|>commentary to=functions.read<|message|>{"path":"src/a.ts"}<|call|>';
		const parsed = parseInbandToolMessage(assistant([{ type: "text", text: raw }]), "harmony", TOOLS);
		const call = parsed.content.find((block): block is ToolCall => block.type === "toolCall");

		expect(call?.rawBlock).toBe(raw);
	});

	it("parses MiniMax tool-call wrapper arguments without mangling parameter names", () => {
		const raw =
			'<minimax:tool_call>\n<invoke name="read">\n<parameter name="path" string="true">src/a.ts</parameter>\n<parameter name="count" string="false">2</parameter>\n</invoke>\n</minimax:tool_call>';
		const parsed = parseInbandToolMessage(assistant([{ type: "text", text: raw }]), "minimax", TOOLS);
		const calls = parsed.content.filter((block): block is ToolCall => block.type === "toolCall");

		expect(calls).toHaveLength(1);
		expect(calls[0]?.name).toBe("read");
		expect(calls[0]?.arguments).toEqual({ path: "src/a.ts", count: 2 });
		expect(calls[0]?.arguments).not.toHaveProperty('parameter name="path"');
		expect(calls[0]?.arguments).not.toHaveProperty('parameter name="count"');
	});

	it("buffers unprefixed MiniMax wrappers across streaming tag splits", () => {
		const raw =
			'<tool_call>\n<invoke name="read">\n<parameter name="path" string="true">src/a.ts</parameter>\n<parameter name="count" string="false">2</parameter>\n</invoke>\n</tool_call>';
		const events = feedChunks("minimax", raw);
		const calls = toolEnds(events);
		const visibleText = events
			.filter((event): event is Extract<InbandScanEvent, { type: "text" }> => event.type === "text")
			.map(event => event.text)
			.join("");

		expect(calls).toHaveLength(1);
		expect(calls[0]?.name).toBe("read");
		expect(calls[0]?.arguments).toEqual({ path: "src/a.ts", count: 2 });
		expect(visibleText).toBe("");
	});

	it("stops before hallucinated Anthropic function results", () => {
		const parsed = parseInbandToolMessage(
			assistant([
				{
					type: "text",
					text: '<invoke name="read"><parameter name="path">rubygems.ts:85-93</parameter></invoke>\n<function_results>\n<result>\n<tool_name>read</tool_name>\n<stdout>[rubygems.ts#A1B2]</stdout>\n</result>\n</function_results>\n<invoke name="edit"><parameter name="input">[rubygems.ts#A1B2]\nSWAP 89..89:\n+ fake</parameter></invoke>',
				},
			]),
			"anthropic",
			TOOLS,
		);
		const calls = parsed.content.filter((block): block is ToolCall => block.type === "toolCall");

		expect(calls.map(call => call.name)).toEqual(["read"]);
		expect(calls[0]?.arguments).toEqual({ path: "rubygems.ts:85-93" });
	});

	const xmlResult =
		"<function_results>\n<result>\n<tool_name>read</tool_name>\n<stdout>FILE</stdout>\n</result>\n</function_results>";
	it.each([
		["glm", "<observation>\n<tool_response>\nFILE\n</tool_response>\n</observation>"],
		["deepseek", "<｜tool▁output▁begin｜>FILE<｜tool▁output▁end｜>"],
		["kimi", "<|im_system|>read<|im_middle|>## Return of functions.read:0\nFILE<|im_end|>"],
		["harmony", "<|start|>functions.read to=assistant<|channel|>commentary<|message|>FILE<|end|>"],
		["anthropic", xmlResult],
		["minimax", xmlResult],
		["qwen3", "<tool_response>\nFILE\n</tool_response>"],
		["gemini", "```tool_outputs\nFILE\n```"],
		["gemma", '<|tool_response>response:read{output:<|"|>FILE<|"|>}<tool_response|>'],
	] as const)("renders tool results in the %s wire format", (dialect, expected) => {
		const result: DialectToolResult = {
			id: "functions.read:0",
			name: "read",
			index: 0,
			text: "FILE",
			isError: false,
		};
		expect(getDialectDefinition(dialect).renderToolResults([result])).toBe(expected);
	});

	it("encodes assistant calls and tool results through the selected dialect", () => {
		const history: Context["messages"] = [
			{ role: "user", content: "hi", timestamp: 0 },
			assistant([
				{ type: "text", text: "let me read" },
				{ type: "toolCall", id: "functions.read:0", name: "read", arguments: { path: "a.ts" } },
			]),
			result("functions.read:0", "read", "FILE A"),
		];
		const enc = encodeInbandToolHistory(history, "kimi", TOOLS);
		expect(enc[0]).toBe(history[0]);
		expect(enc[1]!.role).toBe("assistant");
		expect(enc[2]!.role).toBe("user");
		const assistantBlock = (enc[1] as AssistantMessage).content[0]!;
		const assistantText = assistantBlock.type === "text" ? assistantBlock.text : "";
		expect(assistantText).toContain("<|tool_calls_section_begin|>");
		expect(assistantText).toContain("functions.read:0");
		const resultText =
			Array.isArray(enc[2]!.content) && enc[2]!.content[0]!.type === "text" ? enc[2]!.content[0]!.text : "";
		expect(resultText).toBe("<|im_system|>read<|im_middle|>## Return of functions.read:0\nFILE A<|im_end|>");
	});

	it("keeps assistant images between their captions when encoding a tool call", () => {
		const turn = assistant([
			{ type: "text", text: "before" },
			{ type: "image", mimeType: "image/png", data: "YQ==" },
			{ type: "text", text: "after" },
			{ type: "toolCall", id: "read:0", name: "read", arguments: { path: "a.ts" } },
		]);
		const [encoded] = encodeInbandToolHistory([turn], "gemini", TOOLS);
		expect(encoded.content).toEqual([
			...turn.content.slice(0, 3),
			{ type: "text", text: expect.stringContaining('default_api.read(path="a.ts")') },
		]);
	});

	it("preserves media from consecutive tool results in wire order", () => {
		const first = result("functions.read:0", "read", "clip");
		const second = result("functions.read:1", "read", "preview");
		first.content.push(
			{ type: "audio", mimeType: "audio/wav", data: "YQ==" },
			{ type: "video", mimeType: "video/mp4", videoId: "clip", sourcePath: "/clip.mp4" },
		);
		second.content.push({ type: "image", mimeType: "image/png", data: "Yg==" });
		const encoded = encodeInbandToolHistory([first, second], "gemini", TOOLS);
		expect(encoded.map(message => message.content)).toEqual([
			[
				expect.objectContaining({ type: "text", text: expect.stringContaining("preview") }),
				...first.content.slice(1),
				second.content[1],
			],
		]);
	});

	it("streams string arguments incrementally for GLM", () => {
		const text = getDialectDefinition("glm").renderAssistantToolCalls(
			[
				{
					type: "toolCall",
					id: "c1",
					name: "write",
					arguments: { path: "out.ts", content: "line1\nconst x = `a`;" },
				},
			],
			{ tools: TOOLS },
		);
		const deltas = feedChunks("glm", text)
			.filter(
				(event): event is Extract<InbandScanEvent, { type: "toolArgDelta" }> =>
					event.type === "toolArgDelta" && event.key === "content",
			)
			.map(event => event.delta)
			.join("");
		expect(deltas).toBe("line1\nconst x = `a`;");
	});
});

describe("GLM value-closer healing", () => {
	it.each([
		["wrong closer before the next key", "</arg_key>", "hello"],
		["wrong closer at the end", "</arg_key>", undefined],
		["stray closer", "</arg_key></arg_value>", undefined],
		["missing closer", "", "hello"],
		["literal tags in the value", "</arg_value>", "uses <arg_key> and </arg_key> tokens in prose"],
	] as const)("recovers %s", (_label, closer, content) => {
		const path = `<arg_key>path</arg_key>\n<arg_value>a.ts${closer}`;
		const next = content ? `\n<arg_key>content</arg_key>\n<arg_value>${content}</arg_value>` : "";
		const text = `<tool_call>${content ? "write" : "read"}\n${path}${next}\n</tool_call>`;
		const events = feedChunks("glm", text);
		expect(toolEnds(events)).toMatchObject([
			{ arguments: content ? { path: "a.ts", content } : { path: "a.ts" }, rawBlock: text },
		]);
		const pathDeltas = toolEvents(events, "toolArgDelta")
			.filter(event => event.key === "path")
			.map(event => event.delta);
		if (closer === "</arg_key>" && content) expect(pathDeltas.join("")).toBe("a.ts");
	});
});

describe("long in-band tool calls fed in many deltas", () => {
	const CLOSE_WAIT_DIALECTS: Dialect[] = ["deepseek", "gemini", "hermes", "kimi", "qwen3"];
	const content = "line of generated file content\n".repeat(1_000);
	const call: ToolCall = {
		type: "toolCall",
		id: "functions.write:0",
		name: "write",
		arguments: { path: "a.ts", content },
	};

	function* slices(text: string, size: number) {
		for (let offset = 0; offset < text.length; offset += size) yield text.slice(offset, offset + size);
	}

	it.each(CLOSE_WAIT_DIALECTS)(
		"parses a %s call whose close splits across deltas and keeps the trailing text",
		dialect => {
			const rendered = getDialectDefinition(dialect).renderAssistantToolCalls([call], { tools: TOOLS });
			// Odd chunk sizes split the multi-character close token at different offsets.
			for (const size of [7, 13, 64]) {
				const events = feedChunks(dialect, slices(`${rendered} Done writing.`, size));
				const ends = toolEnds(events);
				expect(ends, `${dialect}/${size}`).toHaveLength(1);
				expect(ends[0]!.arguments, `${dialect}/${size}`).toEqual({ path: "a.ts", content });
				expect(
					toolEvents(events, "text")
						.map(event => event.text)
						.join("")
						.trim(),
					`${dialect}/${size}`,
				).toBe("Done writing.");
			}
		},
	);

	it.each(CLOSE_WAIT_DIALECTS)("flush drops a %s call body that never closes", dialect => {
		const rendered = getDialectDefinition(dialect).renderAssistantToolCalls([call], { tools: TOOLS });
		const truncated = rendered.slice(0, rendered.length / 2);
		expect(toolEnds(feedChunks(dialect, slices(truncated, 7)))).toEqual([]);
	});
});

describe("complete tool name before toolStart", () => {
	const envelope = getDialectDefinition("hermes").renderAssistantToolCalls(
		[
			{
				type: "toolCall",
				id: "c1",
				name: "write_file",
				arguments: { path: "a.ts", content: "hi" },
			},
		],
		{ tools: TOOLS },
	);

	it.each([false, true])("emits a complete Hermes tool name with a split name=%s", split => {
		const cut = envelope.indexOf("write_file") + "write_".length;
		const events = feedChunks("hermes", split ? [envelope.slice(0, cut), envelope.slice(cut)] : [envelope]);
		expect(toolEvents(events, "toolStart").map(start => start.name)).toEqual(["write_file"]);
		expect(toolEnds(events)).toMatchObject([{ name: "write_file", arguments: { path: "a.ts", content: "hi" } }]);
	});

	it.each(["hermes", "qwen3"] as const)(
		"emits no tool events when the %s stream stops mid-name without a closing tag",
		dialect => {
			// Stop right after "write_" — inside the name, before the closing quote
			// and with no closing tag anywhere.
			const partial = envelope.slice(0, envelope.indexOf("write_file") + "write_".length);
			const events = feedChunks(dialect, [partial]);
			expect(toolEvents(events, "toolStart")).toEqual([]);
			expect(toolEnds(events)).toEqual([]);

			const parsed = parseInbandToolMessage(assistant([{ type: "text", text: partial }]), dialect, TOOLS);
			expect(parsed.content.filter(block => block.type === "toolCall")).toEqual([]);
		},
	);
});

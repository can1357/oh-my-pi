import { describe, expect, it } from "bun:test";
import {
	createInbandScanner,
	type Dialect,
	getDialectDefinition,
	type InbandScanEvent,
	ThinkingInbandScanner,
} from "@oh-my-pi/pi-ai/dialect";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Context, FetchImpl, Model, Tool, ToolCall } from "@oh-my-pi/pi-ai/types";
import { stripDsmlToolMarkup } from "@oh-my-pi/pi-ai/utils/dsml-leak";
import {
	getStreamMarkupHealingPattern,
	StreamMarkupHealing,
	type StreamMarkupHealingPattern,
} from "@oh-my-pi/pi-ai/utils/stream-markup-healing";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { minimaxTokenPlanOpenAIModel } from "./helpers";
import { sseResponse } from "./helpers/tai12";

interface SseChoiceDelta {
	role?: "assistant";
	content?: string;
	reasoning_content?: string;
	reasoning?: string;
	reasoning_text?: string;
	tool_calls?: { index: number; id?: string; type?: "function"; function?: { name?: string; arguments?: string } }[];
}

function model<A extends "openai-completions" | "ollama-chat">(
	api: A,
	provider: string,
	id: string,
	baseUrl: string,
): Model<A> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

const userContext = (tools?: Tool[]): Context => ({
	messages: [{ role: "user", content: "list the files", timestamp: 0 }],
	...(tools ? { tools } : {}),
});

/** Chat Completions SSE fetch: one chunk per delta, then `finish`. */
function sseFetch(deltas: SseChoiceDelta[], finish = "stop"): FetchImpl {
	const chunk = (delta: SseChoiceDelta, finish_reason: string | null = null) => ({
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 0,
		model: "test",
		choices: [{ index: 0, delta, finish_reason }],
	});
	return async () => sseResponse([...deltas.map(delta => chunk(delta)), chunk({}, finish), "[DONE]"]);
}

function complete(
	m: Model<"openai-completions">,
	deltas: SseChoiceDelta[],
	finish = "stop",
	options: OpenAICompletionsOptions & { tools?: Tool[] } = {},
): Promise<AssistantMessage> {
	const { tools, ...rest } = options;
	return streamOpenAICompletions(m, userContext(tools), {
		apiKey: "test-key",
		fetch: sseFetch(deltas, finish),
		...rest,
	}).result();
}
const contentDeltas = (...contents: string[]) => contents.map(content => ({ content }));

/** Joined visible text / thinking and the tool calls of a result. */
function summarize(result: AssistantMessage) {
	return {
		text: result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join(""),
		thinking: result.content.flatMap(block => (block.type === "thinking" ? [block.thinking] : [])).join(""),
		calls: result.content.filter((block): block is ToolCall => block.type === "toolCall"),
	};
}

/** Feed `input` in `step`-sized chunks, flush, and return the visible text plus completed calls. */
function heal(pattern: StreamMarkupHealingPattern, input: string, step = input.length) {
	const healing = new StreamMarkupHealing({ pattern });
	let visible = "";
	for (let i = 0; i < input.length; i += step) visible += healing.feed(input.slice(i, i + step));
	visible += healing.flushPending();
	return { visible, calls: healing.drainCompleted() };
}
/** `heal` both whole and char by char. */
const healBoth = (pattern: StreamMarkupHealingPattern, input: string) => [
	heal(pattern, input),
	heal(pattern, input, 1),
];
const callArgs = (calls: { name: string; arguments: string }[]) =>
	calls.map(call => [call.name, JSON.parse(call.arguments)]);

const REPORTED_DSML_LEAK =
	"<｜DSML｜tool_calls>\n" +
	' <｜DSML｜invoke name="bash">\n' +
	' <｜DSML｜parameter name="i" string="true">Check Fedora 42 available packages</｜DSML｜parameter>\n' +
	' <｜DSML｜parameter name="command" string="true">docker run --rm fedora:42 bash -c \'ls /usr/bin/python3 2>/dev/null; rpm -qa | grep -E "^python3|^git-"\'</｜DSML｜parameter>\n' +
	' <｜DSML｜parameter name="timeout" string="false">15</｜DSML｜parameter>\n' +
	" </｜DSML｜invoke>\n" +
	" </｜DSML｜tool_calls>";
const REPORTED_ARGS = { [INTENT_FIELD]: "Check Fedora 42 available packages", timeout: 15 };

const bashTool: Tool = {
	name: "bash",
	description: "Run a shell command",
	parameters: {
		type: "object",
		properties: { [INTENT_FIELD]: { type: "string" }, command: { type: "string" }, timeout: { type: "number" } },
		required: ["command"],
		additionalProperties: false,
	},
};
const readTool: Tool = {
	name: "read",
	description: "Read a file",
	parameters: {
		type: "object",
		properties: { path: { type: "string" } },
		required: ["path"],
		additionalProperties: false,
	},
};

// OpenRouter-hosted Kimi K2: the model-id gate engages without the kimi-code OAuth paths.
const kimi = model("openai-completions", "openrouter", "moonshotai/kimi-k2", "https://openrouter.ai/api/v1");
const nanoDeepseek = getBundledModel<"openai-completions">("nanogpt", "deepseek/deepseek-v4-pro");
const kimiSection = (...calls: [string, unknown][]) =>
	`<|tool_calls_section_begin|>${calls
		.map(
			([name, args], i) =>
				`<|tool_call_begin|>${name}:${i}<|tool_call_argument_begin|>${JSON.stringify(args)}<|tool_call_end|>`,
		)
		.join("")}<|tool_calls_section_end|>`;

it("preserves a parse-error sentinel through Kimi markup healing", async () => {
	const raw = '{"path":"repaired.txt","content":"hello';
	const leak = `<|tool_calls_section_begin|><|tool_call_begin|>functions.write:0<|tool_call_argument_begin|>${raw}<|tool_call_end|><|tool_calls_section_end|>`;
	const result = await complete(kimi, contentDeltas(leak));
	expect(result.stopReason).toBe("toolUse");
	const [call] = summarize(result).calls;
	expect(call?.arguments).toEqual({ __parseError: expect.any(String), __rawJson: raw });
	expect(() =>
		validateToolArguments({ name: "write", description: "", parameters: { type: "object" } }, call!),
	).toThrow("Tool call arguments are not valid JSON");
});

describe("StreamMarkupHealing pattern selection", () => {
	it("routes tool-call leaks to their grammar and everything else to thinking", () => {
		const pattern = (provider: string, id: string) =>
			getStreamMarkupHealingPattern(model("ollama-chat", provider, id, "http://localhost:11434"));
		expect(pattern("openrouter", "moonshotai/kimi-k2")).toBe("kimi");
		expect(pattern("ollama-cloud", "deepseek-v4-pro")).toBe("dsml");
		expect(pattern("nanogpt", "deepseek/deepseek-v4-pro")).toBe("dsml");
		expect(pattern("openai", "deepseek-v4-pro")).toBe("dsml");
		// The Qwen class's chat template leaks `<tool_call><function=…>` on Ollama;
		// the qwen scanner heals it. Other classes stay on thinking-only healing.
		expect(pattern("ollama", "qwen3-coder:30b")).toBe("qwen");
		expect(pattern("opencode-zen", "minimax-m3")).toBe("thinking");
		expect(pattern("openrouter", "google/gemini-3.5-flash")).toBe("thinking");
		expect(pattern("ollama-cloud", "gpt-oss:120b")).toBe("thinking");
	});
});

describe("openai-completions leaked thinking healing", () => {
	// Gemini on OpenRouter leaks its ` ```thinking ` fence into `delta.content`; the default healer lifts it.
	const gemini = model("openai-completions", "openrouter", "google/gemini-3.5-flash", "https://openrouter.ai/api/v1");

	it("lifts a leaked gemini thinking fence out of the visible reply", async () => {
		const { text, thinking } = summarize(
			await complete(gemini, contentDeltas("```thinking\nWeigh the options.\n```\nFinal answer.")),
		);
		expect(thinking).toBe("Weigh the options.\n");
		expect(text.trim()).toBe("Final answer.");
	});

	it("keeps distinct structured and inline reasoning even when they start alike", async () => {
		const result = await complete(gemini, [
			{ reasoning_content: "Check the docs." },
			{ content: "```thinking\nCheck " },
			{ content: "the code.\n```\nVisible." },
		]);
		expect(result.content).toMatchObject([
			{ type: "thinking", thinking: "Check the docs.", thinkingSignature: "reasoning_content" },
			{ type: "thinking", thinking: "Check the code.\n" },
			{ type: "text", text: "\nVisible." },
		]);
	});

	// Official OpenAI returns structured reasoning, so neither the provider healer nor the central wrapper
	// runs; routed through stream() so both gates are exercised.
	it("leaves a leaked fence intact for the official OpenAI endpoint", async () => {
		const leaked = "```thinking\nWeigh the options.\n```\nFinal answer.";
		const official = buildModel({ ...getBundledModel("openai", "gpt-5.5"), api: "openai-completions" });
		const result = await stream(official, userContext(), {
			apiKey: "test",
			fetch: sseFetch(contentDeltas(leaked)),
		}).result();
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: leaked })]);
	});
});

describe("StreamMarkupHealing DSML envelope pattern", () => {
	it.each([REPORTED_DSML_LEAK.length, 7])("parses the reporter's verbatim leak fed in %p-char chunks", step => {
		const { visible, calls } = heal("dsml", REPORTED_DSML_LEAK, step);
		expect(visible).toBe("");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.name).toBe("bash");
		expect(calls[0]?.id).toMatch(/^call_[0-9a-f]+$/);
		const args = JSON.parse(calls[0]!.arguments) as Record<string, unknown>;
		expect(args).toMatchObject(REPORTED_ARGS);
		expect(String(args.command)).toContain('2>/dev/null; rpm -qa | grep -E "^python3|^git-"');
	});

	it("preserves text/tool-call/text order for mixed chunks", () => {
		const events = new StreamMarkupHealing({ pattern: "dsml" }).feedEvents(`Before\n${REPORTED_DSML_LEAK}\nAfter`);
		expect(
			events.map(event =>
				event.type === "toolCall" ? event.call.name : event.type === "text" ? event.text : event.type,
			),
		).toEqual(["Before\n", "bash", "\nAfter"]);
	});

	// Nothing healable: visible text passes through (or is stripped of orphan closers) and leak recovery
	// (`stripDsmlToolMarkup`) decides what history keeps.
	it.each<[string, string, number, string | null, string | undefined]>([
		[
			"keeps quoted prose after an unclosed wrapper with no invoke",
			"之前这些源的完整 `<｜DSML｜tool_calls>` 信封显示为纯文本，工具从不执行。\n\n## Next section\nmore text",
			7,
			null,
			undefined,
		],
		[
			"passes an unclosed, unquoted wrapper to leak recovery without losing later prose",
			"Intro. <|DSML|tool_calls>broken call\n\nThe build passed.",
			5,
			null,
			"Intro.\n\nThe build passed.",
		],
		[
			"passes a closed wrapper without an invoke to leak recovery",
			"Intro.<|DSML|tool_calls>broken</|DSML|tool_calls>Outro.",
			6,
			null,
			"Intro.\n\nOutro.",
		],
		[
			// A bare parameter opener cannot be healed; its closers must survive as the call's end marker.
			"keeps a malformed call's closers so its removal stops before following prose",
			'Intro.\nbash\n<｜DSML｜parameter name="command" string="true">echo hi</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>\nThe build passed.',
			6,
			null,
			"Intro.\n\nThe build passed.",
		],
		[
			// Issue #10556: bare closers leaked in long sessions must never reach stored content.
			"strips leaked orphan DSML close tags with no matching open",
			"分析文本。\n\n</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>",
			1000,
			"分析文本。\n\n\n\n",
			undefined,
		],
		[
			"preserves whitespace after orphan closers split across chunks",
			"text</｜DSML｜parameter> \n  </|DSML|invoke>\n\tmore",
			5,
			"text \n  \n\tmore",
			undefined,
		],
	])("%s", (_name, input, step, expected, recovered) => {
		const { visible, calls } = heal("dsml", input, step);
		expect(visible).toBe(expected ?? input);
		expect(calls).toEqual([]);
		if (expected === null) expect(stripDsmlToolMarkup(visible)).toBe(recovered);
	});

	it("drops partial calls when the stream ends mid-envelope", () => {
		expect(heal("dsml", REPORTED_DSML_LEAK.slice(0, -30))).toEqual({ visible: "", calls: [] });
	});

	it("accepts the ASCII pipe variant", () => {
		const leak =
			'<|DSML|tool_calls><|DSML|invoke name="bash"><|DSML|parameter name="cmd" string="true">ls -la</|DSML|parameter></|DSML|invoke></|DSML|tool_calls>';
		expect(callArgs(heal("dsml", leak).calls)).toEqual([["bash", { cmd: "ls -la" }]]);
	});

	it.each<StreamMarkupHealingPattern>(["dsml", "thinking"])(
		"passes a bare '<' in idle %s prose through without holding it back",
		pattern => {
			expect(new StreamMarkupHealing({ pattern }).feed("if a < b:\n    return a")).toBe("if a < b:\n    return a");
		},
	);

	it("still holds back a tail that is a partial DSML section-open tag", () => {
		const healing = new StreamMarkupHealing({ pattern: "dsml" });
		expect(healing.feed("run ")).toBe("run ");
		expect(healing.feed("<｜DSML｜tool")).toBe("");
		expect(healing.feed("_calls>")).toBe("");
		expect(
			healing.feed(
				'<｜DSML｜invoke name="bash"><｜DSML｜parameter name="cmd">ls</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>',
			),
		).toBe("");
		expect(healing.drainCompleted()).toHaveLength(1);
	});

	it("heals a leaked thinking fence while still reconstructing the tool call", () => {
		// The DSML grammar does not parse thinking; the always-on thinking healer runs alongside it.
		const healing = new StreamMarkupHealing({ pattern: "dsml" });
		const events = [
			...healing.feedEvents("```thinking\nplan\n```before "),
			...healing.feedEvents(REPORTED_DSML_LEAK),
			...healing.feedEvents(" after"),
			...healing.flushEvents(),
		];
		expect(events.flatMap(e => (e.type === "thinking" ? [e.thinking] : [])).join("")).toBe("plan\n");
		expect(events.flatMap(e => (e.type === "text" ? [e.text] : [])).join("")).toBe("before  after");
		expect(events.filter(e => e.type === "toolCall")).toHaveLength(1);
	});

	it.each([
		[
			"U+200B before and after fullwidth pipes",
			"<\u200b｜\u200bDSML｜tool_calls>\n" +
				'<\u200b｜\u200bDSML｜invoke name="bash">\n' +
				'<\u200b｜\u200bDSML｜parameter name="command" string="true">echo hi</\u200b｜\u200bDSML｜parameter>\n' +
				"</\u200b｜\u200bDSML｜invoke>\n" +
				"</\u200b｜\u200bDSML｜tool_calls>",
		],
		[
			"outbound-neutralized U+200B after fullwidth pipe",
			"<｜\u200bDSML｜tool_calls>\n" +
				'<｜\u200bDSML｜invoke name="bash">\n' +
				'<｜\u200bDSML｜parameter name="command" string="true">echo hi</｜\u200bDSML｜parameter>\n' +
				"</｜\u200bDSML｜invoke>\n" +
				"</｜\u200bDSML｜tool_calls>",
		],
		[
			"doubled pipes with U+200B",
			"<\u200b｜｜\u200bDSML｜｜tool_calls>\n" +
				'<｜｜DSML｜｜invoke name="bash">\n' +
				'<｜｜DSML｜｜parameter name="command" string="true">echo hi</｜｜DSML｜｜parameter>\n' +
				"</｜｜DSML｜｜invoke>\n" +
				"</\u200b｜｜\u200bDSML｜｜tool_calls>",
		],
	])("heals DSML envelope with %s across chunk sizes", (_label, envelope) => {
		for (const step of [envelope.length, 7, 1]) {
			const { visible, calls } = heal("dsml", envelope, step);
			expect(visible).toBe("");
			expect(callArgs(calls)).toEqual([["bash", { command: "echo hi" }]]);
		}
	});

	it("leaves complete DSML envelopes quoted inside fenced or inline code untouched", () => {
		const fenced = `Protocol:\n\`\`\`xml\n${REPORTED_DSML_LEAK}\n\`\`\`\nDone.`;
		for (const { visible, calls } of healBoth("dsml", fenced)) {
			expect(visible).toBe(fenced);
			expect(calls).toEqual([]);
		}

		const tildeFenced = `Protocol:\n~~~xml\n${REPORTED_DSML_LEAK}\n~~~\nDone.`;
		for (const { visible, calls } of healBoth("dsml", tildeFenced)) {
			expect(visible).toBe(tildeFenced);
			expect(calls).toEqual([]);
		}

		const inline =
			'Example `<｜DSML｜tool_calls><｜DSML｜invoke name="bash"><｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>` inline.';
		for (const { visible, calls } of healBoth("dsml", inline)) {
			expect(visible).toBe(inline);
			expect(calls).toEqual([]);
		}
	});

	it("heals a DSML call after a fence closed with a longer backtick run", () => {
		const input = `Example:\n\`\`\`xml\ncode\n\`\`\`\`\n${REPORTED_DSML_LEAK}`;
		for (const { visible, calls } of healBoth("dsml", input)) {
			expect(visible).toBe("Example:\n```xml\ncode\n````\n");
			expect(calls).toHaveLength(1);
			expect(calls[0]?.name).toBe("bash");
		}
	});

	it("does not leave an inline probe armed when an earlier DSML call wins", () => {
		const callWithBacktick =
			'<｜DSML｜tool_calls><｜DSML｜invoke name="bash"><｜DSML｜parameter name="command" string="true">echo `hi <｜tool_calls_begin｜></｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>';
		const healing = new StreamMarkupHealing({ pattern: "dsml" });
		expect(healing.feed(callWithBacktick)).toBe("");
		expect(healing.feed("Done.")).toBe("Done.");
		expect(healing.flushPending()).toBe("");
		expect(healing.drainCompleted()).toHaveLength(1);
	});

	it("strips malformed U+200B-padded DSML leaks in history cleanup", () => {
		const malformed =
			'Checking.\nbash\n<\u200b｜\u200bDSML｜parameter name="command" string="true">echo hi</\u200b｜\u200bDSML｜parameter>\n</\u200b｜\u200bDSML｜invoke>\n</\u200b｜\u200bDSML｜tool_calls>\nDone.';
		expect(stripDsmlToolMarkup(malformed)).toBe("Checking.\n\nDone.");
	});
});

// A degraded DeepSeek V4.1 Flash on Fireworks writes template tokens re-spelled with `_` for `▁`, with a
// dropped bar, and closes calls with the section close.
const RESPELLED_ARGS = { command: 'grep -n "report_endpoint_changes" game.log', i: "Listing hotplug events" };
const RESPELLED_JSON = JSON.stringify(RESPELLED_ARGS);
const RESPELLED_LEAKS = {
	"underscores, section close ends the call": `\n\n<｜tool_calls_begin｜><｜tool_call_begin｜>bash<｜tool_sep｜>${RESPELLED_JSON}\n\n<｜tool_calls_end｜>`,
	"dropped bar, doubled section close": `\n\n<｜tool_calls_begin｜><tool_call_begin｜>bash<｜tool_sep｜>${RESPELLED_JSON}<｜tool_calls_end｜><｜tool_calls_end｜>`,
	"mixed ▁ and _": `\n\n<｜tool▁calls_begin｜><｜tool_call_begin｜>bash<｜tool_sep｜>${RESPELLED_JSON}<｜tool_calls_end｜><｜tool_calls_end｜>`,
};
const respelledCall = (args = RESPELLED_JSON, close = "<｜tool_calls_end｜>") =>
	`<｜tool_calls_begin｜><｜tool_call_begin｜>bash<｜tool_sep｜>${args}${close}`;

describe("StreamMarkupHealing DeepSeek template-token spellings", () => {
	it.each(Object.entries(RESPELLED_LEAKS))(
		"heals a re-spelled call (%s) fed whole and char by char",
		(_shape, leak) => {
			for (const { visible, calls } of healBoth("dsml", leak)) {
				expect(visible.trim()).toBe("");
				expect(callArgs(calls)).toEqual([["bash", RESPELLED_ARGS]]);
			}
		},
	);

	it("heals consecutive calls when the model skips each call's close", () => {
		const { visible, calls } = heal(
			"dsml",
			'<｜tool_calls_begin｜><｜tool_call_begin｜>read<｜tool_sep｜>{"path":"a"}<｜tool_call_begin｜>read<｜tool_sep｜>{"path":"b"}<｜tool_calls_end｜>Done.',
		);
		expect(visible).toBe("Done.");
		expect(callArgs(calls)).toEqual([
			["read", { path: "a" }],
			["read", { path: "b" }],
		]);
	});

	it.each([
		[
			"bash",
			{ command: 'grep -c "<｜tool▁calls▁end｜>\\|<｜tool_call_begin｜>\\|<tool_call_end｜>" omp.log' },
			"<｜tool_calls_end｜>",
		],
		["write", { content: "x <｜tool▁calls▁end｜> <｜tool▁call▁begin｜> <tool_call_end｜> y" }, "<｜tool▁call▁end｜>"],
	])("keeps inferred terminators inside a JSON string as %s argument text", (name, args, close) => {
		const leak = `<｜tool_calls_begin｜><｜tool_call_begin｜>${name}<｜tool_sep｜>${JSON.stringify(args)}${close}<｜tool_calls_end｜>`;
		for (const { visible, calls } of healBoth("dsml", leak)) {
			expect(visible).toBe("");
			expect(callArgs(calls)).toEqual([[name, args]]);
		}
	});

	it("drops template tokens after a stray section open, including one cut off by stream end, but keeps prose", () => {
		const input =
			"Hi.<｜tool▁calls▁begin｜>Hello world\nNext line.\n<｜tool▁sep｜>\n<｜end▁of▁sentence｜> Bye.<｜tool_call_begin｜";
		for (const result of healBoth("dsml", input)) {
			// Whitespace before a token is layout and goes with it; before prose it stays.
			expect(result).toEqual({ visible: "Hi.Hello world\nNext line. Bye.", calls: [] });
		}
	});

	it("keeps re-spelled tokens quoted in code as prose, and still heals a call after them", () => {
		const quoted =
			"The leak starts with `<｜tool_calls_begin｜>` and a ``<tool_call_begin｜>`` opener:\n\n```\n<｜tool_call_begin｜>bash<｜tool_sep｜>{}\n```\n\n";
		for (const { visible, calls } of healBoth("dsml", quoted + respelledCall())) {
			expect(visible).toBe(quoted);
			expect(callArgs(calls)).toEqual([["bash", RESPELLED_ARGS]]);
		}
	});

	it("retains the same text events while a long quoted token waits for its split closing run", () => {
		const scanner = createInbandScanner("deepseek");
		const token = "<｜tool_calls_begin｜>";
		expect(scanner.feed(`Example: \`\`${token}`)).toEqual([{ type: "text", text: "Example: ``" }]);
		const parts = Array.from({ length: 4096 }, (_, i) => (i % 4 === 0 ? "\n " : "word "));
		expect(parts.flatMap(part => scanner.feed(part))).toEqual([]);
		expect(scanner.feed("`")).toEqual([]);
		expect(scanner.feed("`")).toEqual([]);
		expect(scanner.feed(".")).toEqual([{ type: "text", text: `${token}${parts.join("")}\`\`.` }]);
		expect(scanner.flush()).toEqual([]);
	});

	it.each(["Run the `grep first. ", "Run the `grep first.\n", "A ``x` run. ", "Run `"])(
		"heals a re-spelled call after an unmatched backtick (%p), which Markdown renders as plain text",
		prose => {
			// The paragraph ends inside the call, so a token quoted after the call is still code.
			const after = " Then `<｜tool_calls_begin｜>` stays.";
			for (const { visible, calls } of healBoth("dsml", prose + respelledCall(`${RESPELLED_JSON}\n\n`) + after)) {
				expect(visible).toBe(prose + after);
				expect(callArgs(calls)).toEqual([["bash", RESPELLED_ARGS]]);
			}
		},
	);

	it("leaves ASCII-pipe tokens from other templates visible", () => {
		// Kimi's `<|tool_call_begin|>` lacks DeepSeek's fullwidth bar and must not open a call.
		const input = `Kimi writes ${kimiSection(["functions.read", { path: "a" }])} here.`;
		expect(heal("dsml", input)).toEqual({ visible: input, calls: [] });
	});

	it("strips an unhealed re-spelled call from history text but keeps quoted tokens and later prose", () => {
		const text = `I'll grep the log.${RESPELLED_LEAKS["underscores, section close ends the call"]}\n\nThe log is large.`;
		expect(stripDsmlToolMarkup(text)).toBe("I'll grep the log.\n\nThe log is large.");
		expect(stripDsmlToolMarkup("The template opens calls with `<｜tool▁calls▁begin｜>`.")).toBeUndefined();
	});
});

describe("StreamMarkupHealing Qwen XML pattern", () => {
	const leaked = '<tool_calls>\n<read path="/etc/hostname" />\n</tool_calls>';

	it("parses a self-closing tool element, whole or split across chunks", () => {
		for (const { visible, calls } of healBoth("qwen", leaked)) {
			expect(visible).toBe("");
			expect(callArgs(calls)).toEqual([["read", { path: "/etc/hostname" }]]);
		}
	});

	it("preserves text around a complete tool-call section and shows an unterminated one as text", () => {
		const events = new StreamMarkupHealing({ pattern: "qwen" }).feedEvents(`Before\n${leaked}\nAfter`);
		expect(events.map(event => event.type)).toEqual(["text", "toolCall", "text"]);
		const unterminated = '<tool_calls><read path="/etc/host';
		expect(heal("qwen", unterminated)).toEqual({ visible: unterminated, calls: [] });
	});
});

describe("StreamMarkupHealing Qwen-Coder function-call leak pattern", () => {
	// The exact shape reported in can1357/oh-my-pi#22285: a Qwen model leaks its
	// chat-template markup (`<tool_call><function=…><parameter=…>`) into visible
	// text; the harness must heal it back into a real tool call.
	const leaked =
		"<tool_call>\n<function=bash>\n<parameter=command>\necho PROBE-COMMENT-TRICK\n</parameter>\n<parameter=timeout>15</parameter>\n</function>\n</tool_call>";

	it("parses a function block with parameter children, whole or split across chunks", () => {
		for (const { visible, calls } of healBoth("qwen", leaked)) {
			expect(visible).toBe("");
			expect(callArgs(calls)).toEqual([["bash", { command: "echo PROBE-COMMENT-TRICK", timeout: 15 }]]);
		}
	});

	it("parses parallel calls back-to-back and tolerates doubled function close tags", () => {
		const doubled =
			"<tool_call>\n<function=bash>\n<parameter=command>\necho one\n</parameter>\n</function=bash>\n</function=bash>\n</tool_call><tool_call>\n<function=bash>\n<parameter=command>\necho two\n</parameter>\n</function>\n</tool_call>";
		for (const { visible, calls } of healBoth("qwen", doubled)) {
			expect(visible).toBe("");
			expect(callArgs(calls)).toEqual([
				["bash", { command: "echo one" }],
				["bash", { command: "echo two" }],
			]);
		}
	});

	it("keeps non-JSON string values verbatim and preserves surrounding text", () => {
		const events = new StreamMarkupHealing({ pattern: "qwen" }).feedEvents(`Before\n${leaked}\nAfter`);
		expect(events.map(event => event.type)).toEqual(["text", "toolCall", "text"]);
		expect(callArgs(events.flatMap(event => (event.type === "toolCall" ? [event.call] : [])))).toEqual([
			["bash", { command: "echo PROBE-COMMENT-TRICK", timeout: 15 }],
		]);
		const unterminated = "<tool_call>\n<function=bash>\n<parameter=command>\necho par";
		for (const { visible, calls } of healBoth("qwen", unterminated)) {
			expect(visible).toBe(unterminated);
			expect(calls).toEqual([]);
		}
	});

	it("shows a literal singular section that parses as no call as text", () => {
		const literal = "Wrap calls like <tool_call>name and args</tool_call> in replies.";
		for (const { visible, calls } of healBoth("qwen", literal)) {
			expect(visible).toBe(literal);
			expect(calls).toEqual([]);
		}
	});

	it("keeps a string-typed parameter verbatim even when it parses as JSON", () => {
		const tools = [
			{
				name: "write",
				description: "",
				parameters: {
					type: "object",
					properties: { path: { type: "string" }, content: { type: "string" }, mode: { type: "number" } },
				},
			},
		] as unknown as Tool[];
		const call =
			'<tool_call>\n<function=write>\n<parameter=path>\n123\n</parameter>\n<parameter=content>\n{"a": 1}\n</parameter>\n<parameter=mode>420</parameter>\n</function>\n</tool_call>';
		const events = new StreamMarkupHealing({ pattern: "qwen", tools }).feedEvents(call);
		expect(callArgs(events.flatMap(event => (event.type === "toolCall" ? [event.call] : [])))).toEqual([
			["write", { path: "123", content: '{"a": 1}', mode: 420 }],
		]);
	});

	// A parameter value may carry self-closing HTML. Scanning the singular
	// section for `<tag/>` elements would mint phantom calls from `<br/>`/`<img …/>`.
	it("keeps self-closing HTML inside a parameter value from becoming a phantom call", () => {
		const html =
			'<tool_call>\n<function=write>\n<parameter=content>\nline one<br/>line two<img src="x.png" />\n</parameter>\n</function>\n</tool_call>';
		for (const { visible, calls } of healBoth("qwen", html)) {
			expect(visible).toBe("");
			expect(callArgs(calls)).toEqual([["write", { content: 'line one<br/>line two<img src="x.png" />' }]]);
		}
	});

	// The `qwen` class's native tool-call shape is a hermes-JSON object inside a
	// singular `<tool_call>`; a singular section with no `<function=` block must
	// not be swallowed as empty text.
	it("parses a hermes-JSON call inside a singular section", () => {
		const json = '<tool_call>\n{"name":"bash","arguments":{"command":"echo hi"}}\n</tool_call>';
		for (const { visible, calls } of healBoth("qwen", json)) {
			expect(visible).toBe("");
			expect(callArgs(calls)).toEqual([["bash", { command: "echo hi" }]]);
		}
	});

	// An unterminated prose block the healing pattern routes here must not lose
	// the visible text around a complete hermes-JSON call.
	it("keeps prose around a hermes-JSON call and drops only the call", () => {
		const input = 'Before\n<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>\nAfter';
		const events = new StreamMarkupHealing({ pattern: "qwen" }).feedEvents(input);
		expect(events.map(event => event.type)).toEqual(["text", "toolCall", "text"]);
		expect(callArgs(events.flatMap(event => (event.type === "toolCall" ? [event.call] : [])))).toEqual([
			["read", { path: "a" }],
		]);
	});
});

describe("StreamMarkupHealing thinking pattern", () => {
	it("parses plain think tags as thinking events across chunk boundaries", () => {
		const healing = new StreamMarkupHealing({ pattern: "thinking" });
		expect(healing.feedEvents("visible <thin")).toEqual([{ type: "text", text: "visible " }]);
		expect(healing.feedEvents("king>hidden</think")).toEqual([{ type: "thinking", thinking: "hidden" }]);
		expect(healing.feedEvents("ing> answer")).toEqual([{ type: "thinkingEnd" }, { type: "text", text: " answer" }]);
	});

	/** Visible text and recovered thinking for `chunks`; spread a string to stream per char. */
	const healThinking = (...chunks: string[]) => {
		const healing = new StreamMarkupHealing({ pattern: "thinking" });
		const events = [...chunks.flatMap(chunk => healing.feedEvents(chunk)), ...healing.flushEvents()];
		return {
			text: events.flatMap(event => (event.type === "text" ? [event.text] : [])).join(""),
			thinking: events.flatMap(event => (event.type === "thinking" ? [event.thinking] : [])).join(""),
		};
	};

	// Exhaustive over the dialect union (a missing key is a compile error): every canonical form heals.
	const DIALECTS: { [K in Dialect]: K } = {
		anthropic: "anthropic",
		deepseek: "deepseek",
		gemini: "gemini",
		gemma: "gemma",
		glm: "glm",
		harmony: "harmony",
		hermes: "hermes",
		kimi: "kimi",
		minimax: "minimax",
		qwen3: "qwen3",
		xml: "xml",
	};
	it.each(Object.values(DIALECTS))("heals leaked %s reasoning back into thinking", dialect => {
		const rendered = getDialectDefinition(dialect).renderThinking("REASONING_SENTINEL");
		const { text, thinking } = healThinking(`prefix ${rendered} suffix`);
		expect(thinking).toContain("REASONING_SENTINEL");
		expect(text).toBe("prefix  suffix");
	});

	const think = (body = "") => `<${"think"}>${body}`;
	it.each([
		["a gemini ```thinking fence", "Sure.```thinking\nweigh options\n```Done.", "Sure.Done.", "weigh options\n"],
		[
			"a bare harmony analysis channel",
			"<|channel|>analysis<|message|>planning the edit<|end|>Final answer.",
			"Final answer.",
			"planning the edit",
		],
		["a <scratchpad> section", "<scratchpad>jot</scratchpad>visible", "visible", "jot"],
		[
			"a think tag outside inline code",
			`before \`code\` ${think("secret")}</think> after`,
			"before `code`  after",
			"secret",
		],
	])("heals %s, whole or char by char", (_name, input, text, thinking) => {
		expect(healThinking(input)).toEqual({ text, thinking });
		expect(healThinking(...input)).toEqual({ text, thinking });
	});

	// Issue #5665: literal reasoning tags inside Markdown code were healed as leaked boundaries. A fenced
	// block (indented up to three spaces) only closes on its own fence line, even across inner ``` literals.
	const literal = `${think("literal")}</${"think"}>`;
	it.each([
		["unrelated markup", "see <div>content</div> end"],
		["a think tag in inline code", `| [#1203 MiniMax CN leaks \`${think()}\` text](https://x) | Fixed | PR merged |`],
		["a think tag in a fenced block", `\`\`\`md\n${think()}\n\`\`\`\nafter`],
		...["", " ", "   "].map(indent => [
			`a ${indent.length}-space-indented fence across an inner triple-backtick literal`,
			`${indent}\`\`\`md\nconst fence = '\`\`\`';\n${literal}\n${indent}\`\`\`\nafter`,
		]),
	])("leaves %s as visible text", (_name, input) => {
		expect(healThinking(input)).toEqual({ text: input, thinking: "" });
		expect(healThinking(...input)).toEqual({ text: input, thinking: "" });
	});

	it("emits one balanced thinking boundary for a healed fence", () => {
		const scanner = new ThinkingInbandScanner();
		const events: InbandScanEvent[] = [...scanner.feed("a```thinking\nx\n```b"), ...scanner.flush()];
		expect(events.filter(e => e.type === "thinkingStart")).toHaveLength(1);
		expect(events.filter(e => e.type === "thinkingEnd")).toHaveLength(1);
		expect(events.map(e => (e.type === "thinkingDelta" ? e.delta : "")).join("")).toBe("x\n");
	});
});

describe("Kimi K2 leaked markup healing", () => {
	const readSection = kimiSection(["functions.read", { path: "src/index.ts" }]);
	const listSection = kimiSection(["list_files", { path: "." }]);
	const structuredRead = (id: string) => ({
		tool_calls: [
			{ index: 0, id, type: "function" as const, function: { name: "read", arguments: '{"path":"src/index.ts"}' } },
		],
	});

	it.each<[string, SseChoiceDelta[], string, [string, Record<string, unknown>][]]>([
		[
			"strips a complete single-chunk section",
			contentDeltas("I'll read it. ", readSection),
			"I'll read it. ",
			[["read", { path: "src/index.ts" }]],
		],
		[
			"reconstructs a section whose token straddles two chunks",
			contentDeltas(
				listSection.slice(0, listSection.indexOf("<|tool_ca") + 9),
				listSection.slice(listSection.indexOf("<|tool_ca") + 9),
			),
			"",
			[["list_files", { path: "." }]],
		],
		[
			"handles multiple tool calls inside a single section",
			contentDeltas(kimiSection(["functions.read", { path: "a.ts" }], ["functions.read", { path: "b.ts" }])),
			"",
			[
				["read", { path: "a.ts" }],
				["read", { path: "b.ts" }],
			],
		],
		[
			"preserves arguments split across many chunks",
			contentDeltas(
				"<|tool_calls_section_begin|><|tool_call_begin|>functions.write:0<|tool_call_argument_begin|>",
				'{"path":"',
				"out.txt",
				'","content":"',
				"hello world",
				'"}',
				"<|tool_call_end|><|tool_calls_section_end|>",
			),
			"",
			[["write", { path: "out.txt", content: "hello world" }]],
		],
	])("%s, synthesizes the calls and promotes stop to toolUse", async (_name, deltas, text, expected) => {
		const result = await complete(kimi, deltas);
		const summary = summarize(result);
		expect(summary.text).toBe(text);
		expect(summary.calls.map(call => [call.name, call.arguments])).toEqual(expected);
		const ids = summary.calls.map(call => call.id);
		for (const id of ids) expect(id).toMatch(/^call_[0-9a-f]+$/);
		expect(new Set(ids).size).toBe(ids.length);
		expect(result.stopReason).toBe("toolUse");
	});

	it.each([
		["prose with no markers", ["Hello, ", "world!"]],
		["a literal '<|' that is not a token prefix", ["before <|hello|> after"]],
		["a literal <|tool_call_end|> outside a section", ["Use <|tool_call_end|> to close a call."]],
	])("passes %s through as text", async (_name, contents) => {
		const result = await complete(kimi, contentDeltas(...contents));
		expect(summarize(result)).toEqual({ text: contents.join(""), thinking: "", calls: [] });
		expect(result.stopReason).toBe("stop");
	});

	it("does NOT promote an error finish_reason to toolUse even when healed calls exist", async () => {
		const result = await complete(kimi, contentDeltas(readSection), "content_filter");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("content_filter");
	});

	it("drops synthesized calls when the same chunk also carries structured tool_calls", async () => {
		const result = await complete(
			kimi,
			[{ content: readSection, ...structuredRead("call_structured") }],
			"tool_calls",
		);
		const { text, calls } = summarize(result);
		expect(calls.map(call => [call.id, call.name, call.arguments])).toEqual([
			["call_structured", "read", { path: "src/index.ts" }],
		]);
		expect(text).not.toContain("<|");
		expect(result.stopReason).toBe("toolUse");
	});

	it("preserves leaked Kimi thinking when structured tool calls suppress synthesized calls", async () => {
		const result = await complete(
			kimi,
			[{ content: "<think>plan</think>", ...structuredRead("call_structured") }],
			"tool_calls",
		);
		const { thinking, calls } = summarize(result);
		expect(thinking).toBe("plan");
		expect(calls.map(call => call.id)).toEqual(["call_structured"]);
	});

	it.each<[string, string[]]>([
		["explicit opener", ["<thi", "nk>Read ", "first.</think>Answer."]],
		["template-prefilled opener", ["Read first.</th", "ink>Answer."]],
	])("recovers thinking after a native dot placeholder (%s)", async (_name, chunks) => {
		const target = getBundledModel<"openai-completions">("refuseless", "kimi-k3.1-pro-abliterated");
		const events = stream(target, userContext(), {
			apiKey: "test",
			fetch: sseFetch([{ reasoning_content: "." }, ...contentDeltas(...chunks)]),
		});
		let live = "";
		for await (const event of events) {
			if (event.type === "thinking_delta") live += event.delta;
		}
		expect(live).toBe("Read first.");
		expect(summarize(await events.result())).toMatchObject({ thinking: live, text: "Answer." });
	});

	it("preserves a leading dot when the next reasoning delta completes a word", async () => {
		const result = await complete(kimi, [
			{ reasoning_content: "." },
			{ reasoning_content: "env is missing." },
			{ content: "<think>.env is missing.</think>Answer." },
		]);
		expect(summarize(result)).toMatchObject({ thinking: ".env is missing.", text: "Answer." });
	});

	it("keeps unmarked content visible after a dot-only reasoning field", async () => {
		const result = await complete(kimi, [{ reasoning_content: ".", content: "Ordinary answer." }]);
		expect(summarize(result)).toMatchObject({ thinking: "", text: "Ordinary answer." });
	});

	it.each<[string, SseChoiceDelta[]]>([
		["native first", [{ reasoning_content: "plan" }, ...contentDeltas("<think>\npl", "an\n</think>answer")]],
		[
			"inline first",
			[
				{ content: "<think>plan</think>" },
				{ reasoning_content: "pl" },
				{ reasoning_content: "an", content: "answer" },
			],
		],
		["simultaneous", [{ reasoning_content: "plan", content: "<think>plan</think>answer" }]],
	])("shows a mirrored Kimi trace once (%s)", async (_name, deltas) => {
		expect(summarize(await complete(kimi, deltas))).toMatchObject({ thinking: "plan", text: "answer" });
	});

	it("does not mistake whitespace before a mirrored tag for the start of the answer", async () => {
		const result = await complete(kimi, [
			{ reasoning_content: "Plan." },
			...contentDeltas("\n", "<think>Plan.</think>Answer."),
		]);
		expect(summarize(result)).toMatchObject({ thinking: "Plan.", text: "\nAnswer." });
	});

	it("hides placeholders without losing a sibling alias or a later inline section", async () => {
		const result = await complete(kimi, [
			{ reasoning_content: "...", reasoning: "Read.", reasoning_text: "Read." },
			{ content: "<think>…</think><think>Check.</think>Answer." },
		]);
		expect(result.content).toMatchObject([
			{ type: "thinking", thinking: "Read.", thinkingSignature: "reasoning" },
			{ type: "thinking", thinking: "Check." },
			{ type: "text", text: "Answer." },
		]);
	});

	it("does not attach a prior inline placeholder to a real section", async () => {
		const result = await complete(kimi, contentDeltas("<think>.", "..</think><think>Verify.</think>Yes."));
		expect(summarize(result)).toMatchObject({ thinking: "Verify.", text: "Yes." });
	});

	it("promotes a later healed call even if an earlier chunk had structured tool_calls", async () => {
		const result = await complete(kimi, [
			structuredRead("call_structured_first"),
			{ content: kimiSection(["functions.write", { path: "out.txt", content: "ok" }]) },
		]);
		const { calls } = summarize(result);
		expect(calls.map(call => [call.name, call.arguments])).toEqual([
			["read", { path: "src/index.ts" }],
			["write", { path: "out.txt", content: "ok" }],
		]);
		expect(calls[0]?.id).toBe("call_structured_first");
		expect(result.stopReason).toBe("toolUse");
	});
});

describe("Ollama provider DSML envelope healing", () => {
	const deepseekCloud = model("ollama-chat", "ollama-cloud", "deepseek-v4-pro", "https://ollama.com");
	/** Ollama NDJSON fetch: one message per line, then a done line. */
	const ndjsonFetch = (modelId: string, contents: (string | { thinking: string; content: string })[]): FetchImpl => {
		const lines = [
			...contents.map(content => ({
				model: modelId,
				message: { role: "assistant", ...(typeof content === "string" ? { content } : content) },
				done: false,
			})),
			{ model: modelId, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 },
		];
		return async () =>
			new Response(`${lines.map(line => JSON.stringify(line)).join("\n")}\n`, {
				headers: { "content-type": "application/x-ndjson" },
			});
	};

	it("emits a healed tool call, suppresses leaked text, and promotes stop", async () => {
		const fetch = ndjsonFetch("deepseek-v4-pro", [
			" 精神精神\n\n",
			`${REPORTED_DSML_LEAK}\nThat should give us the package list.`,
		]);
		const result = await stream(deepseekCloud, userContext(), { apiKey: "test-key", fetch }).result();

		expect(result.content.map(block => (block.type === "text" ? block.text : block.type))).toEqual([
			" 精神精神\n\n",
			"toolCall",
			"\nThat should give us the package list.",
		]);
		const [call] = summarize(result).calls;
		expect(call?.name).toBe("bash");
		expect(call?.arguments).toMatchObject(REPORTED_ARGS);
		expect(String(call?.arguments.command)).toContain("docker run");
		expect(result.stopReason).toBe("toolUse");
	});

	it("combines native and inline Ollama thinking without repeating a mirror", async () => {
		const fetch = ndjsonFetch(deepseekCloud.id, [
			{ thinking: "Plan.", content: "<think>Plan.</think>" },
			"<think>Check.</think>Done.",
		]);
		const result = await stream(deepseekCloud, userContext(), { apiKey: "test-key", fetch }).result();
		expect(result.content).toMatchObject([
			{ type: "thinking", thinking: "Plan." },
			{ type: "thinking", thinking: "Check." },
			{ type: "text", text: "Done." },
		]);
	});

	it("leaves non-DeepSeek Ollama content untouched", async () => {
		const prose = "Inline `<｜literal｜>` token in prose.";
		const result = await stream({ ...deepseekCloud, id: "gpt-oss:120b", name: "GPT OSS 120B" }, userContext(), {
			apiKey: "test-key",
			fetch: ndjsonFetch("gpt-oss:120b", [prose]),
		}).result();
		expect(summarize(result).text).toBe(prose);
		expect(result.stopReason).toBe("stop");
	});
});

describe("OpenAI completions MiniMax thinking healing", () => {
	const healedThinking = (thinking: string, thinkingSignature?: string) => ({
		type: "thinking" as const,
		thinking,
		thinkingSignature,
		summary: false,
		duration: expect.any(Number),
	});

	it.each<[string, Model<"openai-completions">, string[], AssistantMessage["content"]]>([
		[
			"OpenCode Zen MiniMax think tags",
			model("openai-completions", "opencode-zen", "minimax-m3", "https://opencode.ai/zen/v1"),
			["visible <thin", "k>hidden reasoning</think", ">", " answer"],
			[{ type: "text", text: "visible " }, healedThinking("hidden reasoning"), { type: "text", text: " answer" }],
		],
		[
			"minimax-code-cn <think> content",
			minimaxTokenPlanOpenAIModel("minimax-code-cn", "MiniMax-M2.5"),
			["<think>", "hidden reasoning", "</think>", "visible answer"],
			[healedThinking("hidden reasoning"), { type: "text", text: "visible answer" }],
		],
	])("parses %s into a thinking block", async (_name, m, contents, expected) => {
		expect((await complete(m, contentDeltas(...contents))).content).toEqual(expected);
	});

	it("dedupes MiniMax-M3 cumulative reasoning snapshots after answer text has started", async () => {
		// The host keeps echoing the cumulative snapshot after visible text began; a block-scoped dedup would
		// re-emit it as a second thinking block.
		const result = await complete(minimaxTokenPlanOpenAIModel("minimax-code-cn", "MiniMax-M3"), [
			{ role: "assistant", content: "<think>The user just", reasoning_content: "The user just" },
			{ content: " said hi.</think>Hello!", reasoning_content: "The user just said hi." },
			{ content: " How can I help?", reasoning_content: "The user just said hi." },
		]);
		expect(result.content).toEqual([
			healedThinking("The user just said hi.", "reasoning_content"),
			{ type: "text", text: "Hello! How can I help?" },
		]);
	});
});

describe("OpenAI completions provider DSML envelope healing", () => {
	it("heals the envelope into a structured tool call and suppresses leaked text", async () => {
		const deepseek = model("openai-completions", "deepseek", "deepseek-v4-pro", "https://api.deepseek.com");
		const result = await complete(
			deepseek,
			contentDeltas("I'll check.\n", `${REPORTED_DSML_LEAK}\nThat should give us the package list.`),
		);

		expect(result.content.map(block => (block.type === "text" ? block.text : block.type))).toEqual([
			"I'll check.\n",
			"toolCall",
			"\nThat should give us the package list.",
		]);
		expect(summarize(result).calls[0]).toMatchObject({ name: "bash", arguments: REPORTED_ARGS });
		expect(result.stopReason).toBe("toolUse");
	});

	it("heals NanoGPT-hosted DeepSeek V4 Pro DSML leaks (issue #1488)", async () => {
		let payload: Record<string, unknown> | undefined;
		const result = await complete(nanoDeepseek, contentDeltas("Checking.\n", REPORTED_DSML_LEAK), "stop", {
			tools: [bashTool],
			reasoning: "high",
			onPayload: value => {
				payload = value as Record<string, unknown>;
			},
		});

		// `:tools` triggers NanoGPT's server-side parser, which 502s on DeepSeek payloads: route plainly and heal.
		expect(payload).toMatchObject({
			model: "deepseek/deepseek-v4-pro",
			reasoning_effort: "high",
			tools: expect.any(Array),
		});
		const { text, calls } = summarize(result);
		expect(text).toBe("Checking.\n");
		expect(calls).toEqual([
			expect.objectContaining({ name: "bash", arguments: expect.objectContaining(REPORTED_ARGS) }),
		]);
		expect(result.stopReason).toBe("toolUse");
	});

	it("dispatches a Fireworks DeepSeek V4.1 Flash call written in re-spelled template tokens", async () => {
		const leak = RESPELLED_LEAKS["dropped bar, doubled section close"];
		const result = await complete(
			getBundledModel<"openai-completions">("fireworks", "deepseek-v4.1-flash"),
			contentDeltas(leak.slice(0, 40), leak.slice(40)),
			"stop",
			{ tools: [bashTool] },
		);
		const { text, calls } = summarize(result);
		expect(text).not.toContain("｜");
		expect(calls.map(call => [call.name, call.arguments])).toEqual([["bash", RESPELLED_ARGS]]);
		expect(result.stopReason).toBe("toolUse");
	});

	it("heals a U+200B-padded DSML envelope over openai-completions SSE into a tool call", async () => {
		const envelope =
			"<\u200b｜\u200bDSML｜tool_calls>\n" +
			'<\u200b｜\u200bDSML｜invoke name="bash">\n' +
			'<\u200b｜\u200bDSML｜parameter name="command" string="true">echo hi</\u200b｜\u200bDSML｜parameter>\n' +
			"</\u200b｜\u200bDSML｜invoke>\n" +
			"</\u200b｜\u200bDSML｜tool_calls>";
		const result = await complete(nanoDeepseek, contentDeltas(envelope), "stop", { tools: [bashTool] });
		expect(result.stopReason).toBe("toolUse");
		expect(summarize(result)).toMatchObject({
			text: "",
			calls: [expect.objectContaining({ name: "bash", arguments: { command: "echo hi" } })],
		});
	});

	const read = (index: number, id?: string, args?: string, name?: string) => ({
		index,
		...(id ? { id } : {}),
		...(name ? { type: "function" as const } : {}),
		function: { ...(name ? { name } : {}), arguments: args },
	});
	it.each<[string, SseChoiceDelta["tool_calls"][], { id?: string; arguments: unknown }[]]>([
		[
			"keeps indexed parallel deltas attached to their own calls",
			[
				[read(0, "call_a", "", "read"), read(1, "call_b", "", "read")],
				[read(0, undefined, '{"path":"a.ts"}'), read(1, undefined, '{"path":"b.ts"}')],
			],
			[
				{ id: "call_a", arguments: { path: "a.ts" } },
				{ id: "call_b", arguments: { path: "b.ts" } },
			],
		],
		[
			"keeps parallel calls isolated when chunks reuse index 0 with distinct ids",
			[
				[read(0, "call_a", '{"path":"a.ts"}', "read")],
				[read(0, "call_b", '{"path":', "read")],
				[read(0, undefined, '"b.ts"}')],
			],
			[
				{ id: "call_a", arguments: { path: "a.ts" } },
				{ id: "call_b", arguments: { path: "b.ts" } },
			],
		],
		[
			"keeps one call whole when a gateway mints a new id per argument fragment at index 0",
			[[read(0, "call_1", '{"path":', "read")], [read(0, "call_2", '"a.ts"}')]],
			[{ arguments: { path: "a.ts" } }],
		],
		[
			"routes id-less continuations at a reused index to the call that resumed by id",
			[
				[read(0, "call_a", '{"path":', "read")],
				[read(0, "call_b", '{"path":"b.ts"}', "read")],
				[read(0, "call_a", '"a')],
				[read(0, undefined, '.ts"}')],
			],
			[
				{ id: "call_a", arguments: { path: "a.ts" } },
				{ id: "call_b", arguments: { path: "b.ts" } },
			],
		],
	])("%s", async (_name, chunks, expected) => {
		const result = await complete(
			nanoDeepseek,
			chunks.map(tool_calls => ({ tool_calls })),
			"tool_calls",
			{ tools: [readTool] },
		);
		const { calls } = summarize(result);
		expect(calls).toMatchObject(expected.map(call => ({ ...call, name: "read" })));
		expect(calls).toHaveLength(expected.length);
		expect(result.stopReason).toBe("toolUse");
	});
});

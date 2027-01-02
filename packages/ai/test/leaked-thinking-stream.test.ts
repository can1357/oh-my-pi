import { describe, expect, it } from "bun:test";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type {
	AnthropicServerToolContent,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	FetchImpl,
	Model,
	TextContent,
	ThinkingContent,
	ToolCall,
} from "@oh-my-pi/pi-ai/types";
import { getStreamingPartialJson, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { wrapLeakedThinkingStream } from "@oh-my-pi/pi-ai/utils/leaked-thinking-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withOfficialAnthropicEndpoint } from "./helpers";
import { sseResponse } from "./helpers/tai12";

type Block = AssistantMessage["content"][number];

/** Minimal assistant message; `content`/`stopReason` overridden per event. */
function msg(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "mock",
		provider: "mock",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
		...overrides,
	};
}

/**
 * Scripted inner stream: tracks the source content and pushes each event with a fresh snapshot partial.
 * `emit` merges `patch` into block `index` (created empty from the event kind), appends `delta`, then pushes.
 */
class Script {
	readonly content: Block[] = [];
	readonly inner = new AssistantMessageEventStream();

	constructor() {
		this.inner.push({ type: "start", partial: msg() });
	}

	snapshot(extra: Partial<AssistantMessage> = {}): AssistantMessage {
		return msg({ content: this.content.map(block => ({ ...block })), ...extra });
	}

	emit(
		type: `${"text" | "thinking"}_${"start" | "delta" | "end"}`,
		index: number,
		delta = "",
		patch: Partial<TextContent> | Partial<ThinkingContent> = {},
	): this {
		const kind = type.startsWith("text") ? "text" : "thinking";
		const block: Record<string, unknown> = { ...(this.content[index] ?? { type: kind, [kind]: "" }), ...patch };
		block[kind] = `${block[kind]}${delta}`;
		this.content[index] = block as unknown as Block;
		const partial = this.snapshot();
		const event = type.endsWith("delta")
			? { type, contentIndex: index, delta, partial }
			: type.endsWith("end")
				? { type, contentIndex: index, content: block[kind], partial }
				: { type, contentIndex: index, partial };
		this.inner.push(event as AssistantMessageEvent);
		return this;
	}

	tool(index: number, call: ToolCall, extra: Partial<AssistantMessage> = {}): this {
		this.content[index] = call;
		const partial = this.snapshot(extra);
		this.inner.push({ type: "toolcall_start", contentIndex: index, partial });
		this.inner.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial });
		return this;
	}

	done(message = this.snapshot()): this {
		const reason = message.stopReason === "toolUse" ? "toolUse" : "stop";
		this.inner.push({ type: "done", reason, message });
		return this;
	}
}

/** Drive the wrapper over a script, then drain the healed output and its final message. */
async function run(
	script: (s: Script) => unknown,
): Promise<{ events: AssistantMessageEvent[]; result: AssistantMessage }> {
	const s = new Script();
	const out = wrapLeakedThinkingStream(s.inner);
	script(s);
	const events: AssistantMessageEvent[] = [];
	for await (const event of out) events.push(event);
	return { events, result: await out.result() };
}

/** A wrapper run over text deltas that ends with a done carrying the whole text. */
function runText(chunks: readonly string[]) {
	return run(s => {
		s.emit("text_start", 0);
		for (const chunk of chunks) s.emit("text_delta", 0, chunk);
		s.emit("text_end", 0).done();
	});
}

/** Content as `[type, text]` pairs for compact assertions. */
function blocks(message: AssistantMessage): [string, string?][] {
	return message.content.map(block =>
		block.type === "text"
			? ["text", block.text]
			: block.type === "thinking"
				? ["thinking", block.thinking]
				: [block.type],
	);
}
const thinks = (message: AssistantMessage) =>
	message.content.filter((block): block is ThinkingContent => block.type === "thinking");
/** `block` as a stream that ended it leaves it: a thinking block carries the time it took. */
const timed = (block: Block): Block => (block.type === "thinking" ? { ...block, duration: expect.any(Number) } : block);
const textSignatures = (message: AssistantMessage) =>
	message.content.map(block => (block.type === "text" ? block.textSignature : block.type));

withOfficialAnthropicEndpoint();

describe("wrapLeakedThinkingStream", () => {
	const nested = "Intro.```thinking\nPlan:\n```rs\nfn main() {}\n```\nThen decide.\n```Visible after";
	const implied = "Let me think. 2 plus 2.\n</think>\n\nThe answer is 4.";
	const unmatchedList = [
		'- **Contrastive probes** (`"The incorrect option is: `"`, `pos − neg`): crashed `74.4 → 39.5` (negation).',
		'- **Long probes** (`"After carefully checking…"`): `−12 pts` vs short probes.',
		"- **Verbose `<think>` lecture** (`INTENT_DEEP`): `−8.4 pts` vs 1-line cue.",
	].join("\n");
	const asWholeAndChars = (name: string, text: string, expected: [string, string?][]) =>
		[
			[`${name} (whole chunk)`, [text], expected],
			[`${name} (character stream)`, [...text], expected],
		] as [string, string[], [string, string?][]][];

	it.each<[string, string[], [string, string?][]]>([
		[
			"splits a leaked fence",
			["Visible before.```thinking\nplan\n```Visible after."],
			[
				["text", "Visible before."],
				["thinking", "plan\n"],
				["text", "Visible after."],
			],
		],
		...asWholeAndChars("keeps nested Markdown fences inside leaked thinking", nested, [
			["text", "Intro."],
			["thinking", "Plan:\n```rs\nfn main() {}\n```\nThen decide.\n"],
			["text", "Visible after"],
		]),
		...["Visible after", " after", "Done"].flatMap(suffix =>
			asWholeAndChars(
				`treats an inline close plus ${JSON.stringify(suffix)} as the reply`,
				`\`\`\`thinking\nplan\n\`\`\`${suffix}`,
				[
					["thinking", "plan\n"],
					["text", suffix],
				],
			),
		),
		["leaves an ordinary answer with no close tag as text", ["The answer ", "is 4."], [["text", "The answer is 4."]]],
		[
			"keeps a literal close tag inside inline code as text",
			["Qwen ends reasoning with `</think>` on its own line."],
			[["text", "Qwen ends reasoning with `</think>` on its own line."]],
		],
		// Markdown ends an inline code span with its paragraph: a backtick left unmatched in one list item
		// must not pair later runs off by one and turn a quoted think tag two items down into an opener.
		...asWholeAndChars(
			"keeps a quoted think tag visible after an unmatched backtick in an earlier list item",
			unmatchedList,
			[["text", unmatchedList]],
		),
		...["|", "2."].flatMap(prefix => {
			const quote = `Run \`a\n${prefix} <think> b\` now.`;
			return asWholeAndChars(`keeps a ${prefix} continuation inside inline code`, quote, [["text", quote]]);
		}),
		...asWholeAndChars("keeps a span continuing onto a prose line as code", "Quote `a\nb <think>` here.", [
			["text", "Quote `a\nb <think>` here."],
		]),
		...asWholeAndChars(
			"heals a leaked tag after a paragraph that left a backtick unmatched",
			"Run the `grep first.\n\n<think>plan</think>Answer.",
			[
				["text", "Run the `grep first.\n\n"],
				["thinking", "plan"],
				["text", "Answer."],
			],
		),
		...asWholeAndChars(
			"keeps table-cell code visible after a stray backtick",
			"A stray ` here.\n| Name | Example |\n| --- | --- |\n| tag | `<think>` |\nActual answer.",
			[["text", "A stray ` here.\n| Name | Example |\n| --- | --- |\n| tag | `<think>` |\nActual answer."]],
		),
		// Reasoning ends only at a close tag outside quoted code; a close tag in code that never closes
		// around it still ends the section, so an unmatched backtick cannot swallow the answer.
		...(
			[
				[
					"does not pair an escaped backtick with the answer's inline code",
					"<think>Explain the escaped backtick \\`.</think>Use `x` here.",
					"Explain the escaped backtick \\`.",
					"Use `x` here.",
				],
				[
					"treats a backslash before a closing backtick as literal inside code",
					"<think>Quote `</think>\\` here.</think>Answer.",
					"Quote `</think>\\` here.",
					"Answer.",
				],
				[
					"does not let an answer fence close an unclosed reasoning fence",
					"<think>Thinking:\n```bash\nx\n</think>\n```ts\nanswer\n```\n",
					"Thinking:\n```bash\nx\n",
					"\n```ts\nanswer\n```\n",
				],
				[
					"does not let an unlabeled answer fence close unclosed reasoning",
					"<think>```txt\nunfinished\n</think>\n```\nAnswer\n```",
					"```txt\nunfinished\n",
					"\n```\nAnswer\n```",
				],
				[
					"does not expose a quoted close followed by an info line inside a fence",
					"<think>```md\nexample </think>\n```js\nlet x;\n```\nprivate</think>Answer",
					"```md\nexample </think>\n```js\nlet x;\n```\nprivate",
					"Answer",
				],
				[
					"recognizes the answer fence immediately after the reasoning delimiter",
					"<think>Plan:\n```sh\nls\n</think>```md\nanswer\n```",
					"Plan:\n```sh\nls\n",
					"```md\nanswer\n```",
				],
				[
					"keeps a quoted close before a shorter inner fence in reasoning",
					"<think>Sample:\n````md\n</think>\n```ts\ncode\n```\n````\nDone.</think>Answer.",
					"Sample:\n````md\n</think>\n```ts\ncode\n```\n````\nDone.",
					"Answer.",
				],
				[
					"keeps a close tag quoted in inline code as reasoning",
					"<think>Qwen ends with `</think>` alone.</think>Answer.",
					"Qwen ends with `</think>` alone.",
					"Answer.",
				],
				[
					"keeps a close tag inside a fenced block as reasoning",
					"<think>Template:\n```\n<think>\nr\n</think>\n```\nDone.</think>Answer.",
					"Template:\n```\n<think>\nr\n</think>\n```\nDone.",
					"Answer.",
				],
				[
					"ends at a close tag starting a line after an unmatched backtick",
					"<think>Use the `grep tool.\n</think> Answer with `x`.",
					"Use the `grep tool.\n",
					" Answer with `x`.",
				],
				[
					"ends at a close tag whose line ends with an unmatched span open",
					"<think>Use the `grep tool.</think>\n\nAnswer with `x`.",
					"Use the `grep tool.",
					"\n\nAnswer with `x`.",
				],
				[
					"ends at a close tag inside a fence the stream never closes",
					"<think>Plan:\n```sh\nls\n</think>Answer.",
					"Plan:\n```sh\nls\n",
					"Answer.",
				],
			] as const
		).flatMap(([name, input, thinking, text]) =>
			asWholeAndChars(name, input, [
				["thinking", thinking],
				["text", text],
			]),
		),
		[
			"drops a stray close after an explicit reasoning block",
			["<think>plan</think>answer</think> more"],
			[
				["thinking", "plan"],
				["text", "answer more"],
			],
		],
		[
			"drops the close of an empty prefilled block without inventing a thinking block",
			["\n</think>\n", "The answer is 4."],
			[["text", "\n\nThe answer is 4."]],
		],
	])("%s live during streaming", async (_name, chunks, expected) => {
		const { events, result } = await runText(chunks);
		expect(blocks(result)).toEqual(expected);
		expect(events.some(event => event.type === "thinking_delta")).toBe(
			expected.some(([type]) => type === "thinking"),
		);
	});

	// DeepSeek-R1 / Qwen3-Thinking templates prefill `<think>`, so hosts that do not split reasoning stream
	// `reasoning</think>answer` with no opener.
	it.each([
		["whole chunk", [implied]],
		["character stream", [...implied]],
		["close split across deltas", ["Let me think. 2 plus 2.\n</th", "ink>\n\nThe answer is 4."]],
	])("re-projects implied-open reasoning as a closed thinking block (%s)", async (_name, chunks) => {
		const { events, result } = await runText(chunks);
		expect(blocks(result)).toEqual([
			["thinking", "Let me think. 2 plus 2.\n"],
			["text", "\n\nThe answer is 4."],
		]);

		// Wire contract for event replayers: text block 0 closes, is replaced in place by a thinking block
		// carrying the full reasoning, and the answer opens a fresh text block at index 1.
		const boundary = events.findIndex(event => event.type === "thinking_start");
		expect(boundary).toBeGreaterThan(0);
		const [textEnd, thinkingStart, thinkingDelta, thinkingEnd, answerStart] = events.slice(boundary - 1);
		expect(textEnd).toMatchObject({ type: "text_end", contentIndex: 0, content: "Let me think. 2 plus 2.\n" });
		expect(thinkingStart).toMatchObject({ type: "thinking_start", contentIndex: 0 });
		expect(thinkingStart?.type === "thinking_start" && thinkingStart.partial.content[0]?.type).toBe("thinking");
		expect(thinkingDelta).toMatchObject({
			type: "thinking_delta",
			contentIndex: 0,
			delta: "Let me think. 2 plus 2.\n",
		});
		expect(thinkingEnd).toMatchObject({ type: "thinking_end", contentIndex: 0 });
		expect(answerStart).toMatchObject({ type: "text_start", contentIndex: 1 });
	});

	it("forwards native thinking and drops a stray close in the text after it", async () => {
		const { result } = await run(s =>
			s
				.emit("thinking_start", 0)
				.emit("thinking_delta", 0, "structured reasoning", { thinkingSignature: "tk" })
				.emit("thinking_end", 0)
				.emit("text_start", 1)
				.emit("text_delta", 1, "answer</think> more")
				.done(),
		);
		expect(blocks(result)).toEqual([
			["thinking", "structured reasoning"],
			["text", "answer more"],
		]);
		expect(thinks(result)[0]?.thinkingSignature).toBe("tk");
	});

	it("preserves text and tool-call signatures across the split; healed thinking is unsigned", async () => {
		const call: ToolCall = { type: "toolCall", id: "call_1", name: "read", arguments: {}, thoughtSignature: "tsig" };
		const { result } = await run(s =>
			s
				.emit("text_start", 0, "", { textSignature: "sig" })
				.emit("text_delta", 0, "before ```thinking\nhmm\n``` after")
				.tool(1, call, { stopReason: "toolUse" })
				.done(s.snapshot({ stopReason: "toolUse" })),
		);

		expect(blocks(result)).toEqual([["text", "before "], ["thinking", "hmm\n"], ["text", " after"], ["toolCall"]]);
		expect(textSignatures(result)).toEqual(["sig", "thinking", "sig", "toolCall"]);
		expect(thinks(result)[0]?.thinkingSignature).toBeUndefined();
		expect(result.content[3]).toEqual(call);
	});

	it("captures a native thinking signature delivered at thinking_end, not on the delta", async () => {
		// Anthropic sends thinking_delta first, then signature_delta; the signature lands on thinking_end.
		const signature = `SIG_${"x".repeat(400)}`;
		const { result } = await run(s =>
			s
				.emit("thinking_delta", 0, "reason", { thinkingSignature: "" })
				.emit("thinking_end", 0, "", { thinkingSignature: signature })
				.done(),
		);
		expect(thinks(result).map(block => block.thinkingSignature)).toEqual([signature]);
	});

	it("keeps the title flag a delta sets and the narration flag the block's end sets", async () => {
		// Live status reads `titles` mid-stream; Anthropic names narration in the closing signature.
		const { result } = await run(s =>
			s
				.emit("thinking_delta", 0, "Running tests", { titles: true })
				.emit("thinking_end", 0, "", { thinkingSignature: "sig-title" })
				.emit("thinking_delta", 1, "The build is running.")
				.emit("thinking_end", 1, "", { thinkingSignature: "sig-prose", narration: true })
				.done(),
		);
		expect(thinks(result)).toMatchObject([
			{ thinking: "Running tests", titles: true },
			{ thinking: "The build is running.", narration: true },
		]);
	});

	it("emits a late native thinking signature by source index after later blocks start", async () => {
		const call: ToolCall = { type: "toolCall", id: "call_between", name: "read", arguments: {} };
		const { events, result } = await run(s =>
			s
				.emit("thinking_delta", 0, "first", { thinkingSignature: "" })
				.tool(1, call)
				.emit("thinking_delta", 2, "second", { thinkingSignature: "" })
				.emit("thinking_end", 0, "", { thinkingSignature: "sig-first" })
				.emit("thinking_end", 2, "", { thinkingSignature: "sig-second" })
				.done(),
		);

		const firstEnds = events.filter(event => event.type === "thinking_end" && event.contentIndex === 0);
		expect(firstEnds).toHaveLength(1);
		const firstEnd = firstEnds[0];
		if (firstEnd?.type !== "thinking_end") throw new Error("missing first projected thinking_end");
		expect(firstEnd.partial.content[0]).toEqual({
			type: "thinking",
			thinking: "first",
			thinkingSignature: "sig-first",
			duration: expect.any(Number),
		});
		expect(events.indexOf(firstEnd)).toBeGreaterThan(events.findIndex(event => event.type === "toolcall_start"));
		expect(thinks(result).map(block => [block.thinking, block.thinkingSignature])).toEqual([
			["first", "sig-first"],
			["second", "sig-second"],
		]);
	});

	it("keeps leaked thinking out of a reasoning block still open before a tool call", async () => {
		const call: ToolCall = { type: "toolCall", id: "call_1", name: "read", arguments: {} };
		const { result } = await run(s =>
			s
				.emit("thinking_start", 0)
				.tool(1, call)
				.emit("text_delta", 2, "<think>leaked</think>Answer.")
				.emit("thinking_end", 0, "", { thinkingSignature: "sig-0" })
				.done(),
		);

		expect(thinks(result).map(block => [block.thinking, block.thinkingSignature])).toEqual([
			["", "sig-0"],
			["leaked", undefined],
		]);
	});

	it("streams a reasoning block that ends after later blocks at its source position", async () => {
		const call: ToolCall = { type: "toolCall", id: "call_1", name: "read", arguments: {} };
		const { events, result } = await run(s =>
			s
				.emit("thinking_start", 0)
				.emit("thinking_start", 1)
				.tool(2, call)
				.emit("thinking_end", 0, "", { thinkingSignature: "sig-0" })
				.emit("thinking_end", 1, "late", { thinkingSignature: "sig-1" })
				.done(),
		);

		expect(thinks(result).map(block => [block.thinking, block.thinkingSignature])).toEqual([
			["", "sig-0"],
			["late", "sig-1"],
		]);
		expect(result.content.map(block => block.type)).toEqual(["thinking", "thinking", "toolCall"]);
		expect(events.flatMap(event => ("contentIndex" in event ? [[event.type, event.contentIndex]] : []))).toEqual([
			["thinking_start", 0],
			["thinking_start", 1],
			["toolcall_start", 2],
			["toolcall_end", 2],
			["thinking_end", 0],
			["thinking_delta", 1],
			["thinking_end", 1],
		]);
	});

	it("projects a signature-only thinking block that streamed no deltas before its tool call", async () => {
		// OpenRouter's Responses translation of Gemini thought signatures: a text-less reasoning item carries
		// only a signature, right before the function call it signs.
		const signature = JSON.stringify({
			id: "Lg2okuAw",
			type: "reasoning",
			encrypted_content: "ErgL",
			format: "google-gemini-v1",
		});
		const call: ToolCall = { type: "toolCall", id: "Lg2okuAw|fc_tmp", name: "lookup", arguments: { city: "Paris" } };
		const { events, result } = await run(s =>
			s
				.emit("thinking_end", 0, "", { thinkingSignature: signature })
				.tool(1, call)
				.done(s.snapshot({ stopReason: "toolUse" })),
		);

		expect(blocks(result)).toEqual([["thinking", ""], ["toolCall"]]);
		expect(thinks(result)[0]?.thinkingSignature).toBe(signature);
		const thinkingEnd = events.findIndex(event => event.type === "thinking_end");
		expect(thinkingEnd).toBeGreaterThanOrEqual(0);
		expect(thinkingEnd).toBeLessThan(events.findIndex(event => event.type === "toolcall_start"));
	});

	const serverPair = (
		name: string,
		input: unknown,
		resultBlock: Record<string, unknown>,
	): AnthropicServerToolContent[] =>
		[
			{ type: "anthropicServerTool", block: { type: "server_tool_use", id: "srvtoolu_search", name, input } },
			{ type: "anthropicServerTool", block: { ...resultBlock, tool_use_id: "srvtoolu_search" } },
		] as AnthropicServerToolContent[];

	it.each<[string, AnthropicServerToolContent[], boolean]>([
		[
			"web-search history at its source positions",
			serverPair(
				"web_search",
				{ query: "current UTC date", nested: { source: "authoritative" } },
				{
					type: "web_search_tool_result",
					content: [{ type: "web_search_result", url: "https://example.test", encrypted_content: "opaque" }],
				},
			),
			true,
		],
		[
			"tool-search history through the custom-endpoint projector",
			serverPair(
				"tool_search_tool_regex",
				{ pattern: "read" },
				{
					type: "tool_search_tool_result",
					content: {
						type: "tool_search_tool_search_result",
						tool_references: [{ type: "tool_reference", tool_name: "_read" }],
					},
				},
			),
			false,
		],
	])("preserves complete Anthropic %s", async (_name, serverBlocks, streamThinking) => {
		const call: ToolCall = { type: "toolCall", id: "toolu_write", name: "write", arguments: { path: "date.txt" } };
		const content: Block[] = [
			{ type: "thinking", thinking: "choose source", thinkingSignature: "sig-1" },
			...serverBlocks,
			{ type: "thinking", thinking: "use result", thinkingSignature: "sig-2" },
			call,
		];
		const { result } = await run(s => {
			if (streamThinking) {
				s.emit("thinking_delta", 0, "choose source", { thinkingSignature: "sig-1" }).emit("thinking_end", 0);
				s.content.push(...serverBlocks);
				s.emit("thinking_delta", 3, "use result", { thinkingSignature: "sig-2" }).emit("thinking_end", 3);
			}
			const terminal = msg({ content, stopReason: "toolUse" });
			s.inner.push({ type: "toolcall_start", contentIndex: 4, partial: terminal });
			s.inner.push({ type: "toolcall_end", contentIndex: 4, toolCall: call, partial: terminal });
			s.done(terminal);
		});
		expect(result.content).toEqual(content.map(timed));
	});

	const signedReasoning = JSON.stringify({ id: "rs_1", type: "reasoning", encrypted_content: "abc" });
	it.each<[string, Block[], Block[]]>([
		[
			"drops incomplete Anthropic web-search history instead of replaying orphan blocks",
			[
				{
					type: "anthropicServerTool",
					block: { type: "server_tool_use", id: "srvtoolu_call", name: "web_search", input: {} },
				},
				{
					type: "anthropicServerTool",
					block: { type: "web_search_tool_result", tool_use_id: "srvtoolu_other", content: [] },
				},
				{ type: "text", text: "safe terminal text" },
			] as Block[],
			[{ type: "text", text: "safe terminal text" }],
		],
		[
			"recovers a signature-bearing thinking block",
			[{ type: "thinking", thinking: "recovered reasoning", thinkingSignature: signedReasoning }],
			[{ type: "thinking", thinking: "recovered reasoning", thinkingSignature: signedReasoning }],
		],
		[
			"resets text signatures at source block boundaries",
			[
				{ type: "text", text: "signed text", textSignature: "sig-1" },
				{ type: "text", text: "unsigned text" },
			],
			[
				{ type: "text", text: "signed text", textSignature: "sig-1" },
				{ type: "text", text: "unsigned text" },
			],
		],
	])("terminal-only message: %s", async (_name, content, expected) => {
		const { result } = await run(s => s.done(msg({ content })));
		expect(result.content).toEqual(expected.map(timed));
	});

	it("heals a fence that only appears in the terminal message and keeps the source text signature", async () => {
		const { result } = await run(s =>
			s.done(
				msg({ content: [{ type: "text", text: "Intro.```thinking\nquiet\n```Outro.", textSignature: "sig" }] }),
			),
		);
		expect(blocks(result)).toEqual([
			["text", "Intro."],
			["thinking", "quiet\n"],
			["text", "Outro."],
		]);
		expect(textSignatures(result)).toEqual(["sig", "thinking", "sig"]);
	});

	it.each(["", "synthetic ", "synthetic reasoning"])(
		"replays finalized signed reasoning once after streaming %p",
		async streamed => {
			const text = "synthetic reasoning";
			const signature = JSON.stringify({
				type: "reasoning",
				id: "rs_repro",
				content: [{ type: "reasoning_text", text }],
			});
			const block: ThinkingContent = {
				type: "thinking",
				thinking: text,
				thinkingSignature: signature,
				summary: false,
			};
			const { events, result } = await run(s => {
				s.emit("thinking_start", 0);
				if (streamed) s.emit("thinking_delta", 0, streamed);
				const terminal = msg({ content: [block] });
				s.inner.push({ type: "thinking_end", contentIndex: 0, content: text, partial: terminal });
				s.done(terminal);
			});

			// The source stream and the wrapper each time the block, and the two clocks can round apart.
			expect(result.content).toEqual([timed(block)]);
			expect(events.flatMap(event => (event.type === "thinking_delta" ? [event.delta] : []))).toEqual(
				[streamed, text.slice(streamed.length)].filter(Boolean),
			);
			expect(events.find(event => event.type === "thinking_end")).toMatchObject({ content: text });
		},
	);

	it("keeps a thinking block's summary state on every projection path", async () => {
		const signature = JSON.stringify({ id: "rs_1", type: "reasoning", summary: [] });
		const { result } = await run(s => {
			s.emit("thinking_delta", 0, "trace", { summary: false }).emit("thinking_end", 0);
			s.emit("thinking_end", 1, "", { thinkingSignature: signature, summary: true });
			s.done(
				s.snapshot({
					content: [
						...s.content,
						{ type: "thinking", thinking: "late", thinkingSignature: signature, summary: false },
					],
				}),
			);
		});
		expect(thinks(result).map(block => [block.thinking, block.summary])).toEqual([
			["trace", false],
			["", true],
			["late", false],
		]);
	});

	it("preserves native tool-call ids and streamed partial JSON while healing", async () => {
		const inner = new AssistantMessageEventStream();
		const iterator = wrapLeakedThinkingStream(inner)[Symbol.asyncIterator]();
		const call: ToolCall = { type: "toolCall", id: "toolu_real", name: "Bash", arguments: {} };
		const partial = msg({ content: [call], stopReason: "toolUse" });
		/** Push `event` after updating the call's partial JSON, and snapshot the next projected tool event. */
		async function step(json: string, event: AssistantMessageEvent) {
			setStreamingPartialJson(call, json);
			const pending = (async () => {
				for (;;) {
					const next = await iterator.next();
					if (next.done) throw new Error("stream ended before a tool-call event");
					const projected = next.value;
					if (
						projected.type !== "toolcall_start" &&
						projected.type !== "toolcall_delta" &&
						projected.type !== "toolcall_end"
					) {
						continue;
					}
					const block = projected.partial.content[projected.contentIndex] as ToolCall;
					return {
						type: projected.type,
						id: block.id,
						name: block.name,
						arguments: structuredClone(block.arguments),
						partialJson: getStreamingPartialJson(block),
						...(projected.type === "toolcall_delta" ? { delta: projected.delta } : {}),
					};
				}
			})();
			inner.push(event);
			return pending;
		}
		inner.push({ type: "start", partial });

		const start = await step("", { type: "toolcall_start", contentIndex: 0, partial });
		const delta = await step('{"command":"echo hi', {
			type: "toolcall_delta",
			contentIndex: 0,
			delta: '{"command":"echo hi',
			partial,
		});
		call.arguments = { command: "echo hi" };
		const end = await step('{"command":"echo hi"}', {
			type: "toolcall_end",
			contentIndex: 0,
			toolCall: call,
			partial,
		});
		inner.push({ type: "done", reason: "toolUse", message: partial });

		const base = { id: "toolu_real", name: "Bash" };
		expect([start, delta, end]).toEqual([
			{ ...base, type: "toolcall_start", arguments: {}, partialJson: "" },
			{
				...base,
				type: "toolcall_delta",
				arguments: {},
				partialJson: '{"command":"echo hi',
				delta: '{"command":"echo hi',
			},
			{ ...base, type: "toolcall_end", arguments: { command: "echo hi" }, partialJson: '{"command":"echo hi"}' },
		]);
	});

	it("keeps a text signature and suffix that arrive after the block's last delta", async () => {
		// Gemini can sign a reply on text_end; Responses can finalize text not sent as deltas.
		const { events, result } = await run(s =>
			s
				.emit("text_start", 0)
				.emit("text_delta", 0, "7919 is")
				.emit("text_end", 0, " prime.", { textSignature: "reply-sig" })
				.done(),
		);
		expect(events.filter(event => event.type === "text_end")).toMatchObject([
			{ contentIndex: 0, content: "7919 is prime." },
		]);
		expect(result.content).toEqual([{ type: "text", text: "7919 is prime.", textSignature: "reply-sig" }]);
	});

	it("signs the pieces of a healed reply the same whether its signature arrives early or at text_end", async () => {
		const project = (early: boolean) =>
			run(s =>
				s
					.emit("text_delta", 0, "before ```thinking\nhmm\n``` after", early ? { textSignature: "sig" } : {})
					.emit("text_end", 0, "", { textSignature: "sig" })
					.done(),
			);
		const early = await project(true);
		const late = await project(false);
		expect(late.result.content).toEqual(early.result.content);
		expect(textSignatures(late.result)).toEqual(["sig", "thinking", "sig"]);
	});

	it("heals a terminal error message and keeps its error stop reason", async () => {
		const { result } = await run(s =>
			s.inner.push({
				type: "error",
				reason: "error",
				error: msg({
					content: [{ type: "text", text: "Partial.```thinking\noops\n```Recovered." }],
					stopReason: "error",
				}),
			}),
		);
		expect(blocks(result)).toEqual([
			["text", "Partial."],
			["thinking", "oops\n"],
			["text", "Recovered."],
		]);
		expect(result.stopReason).toBe("error");
	});

	it("honours a provider's discarded content on an error event", async () => {
		const { events, result } = await run(s => {
			s.emit("thinking_delta", 0, "looping reasoning that the provider discarded");
			s.inner.push({ type: "error", reason: "error", error: msg({ content: [], stopReason: "error" }) });
		});
		expect(events.at(-1)).toMatchObject({ type: "error", error: { content: [] } });
		expect(result.content).toEqual([]);
	});
});

describe("leaked thinking healing through stream()", () => {
	type AnthropicBlock = { start: Record<string, unknown>; deltas?: Record<string, unknown>[] };

	/** Anthropic Messages SSE body for the given content blocks. */
	function anthropicSse(blocksToSend: AnthropicBlock[], stopReason = "end_turn"): string {
		const frame = (event: string, data: Record<string, unknown>) =>
			`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
		return [
			frame("message_start", { message: { id: "msg_test", usage: { input_tokens: 5, output_tokens: 0 } } }),
			...blocksToSend.flatMap(({ start, deltas = [] }, index) => [
				frame("content_block_start", { index, content_block: start }),
				...deltas.map(delta => frame("content_block_delta", { index, delta })),
				frame("content_block_stop", { index }),
			]),
			frame("message_delta", { delta: { stop_reason: stopReason }, usage: { input_tokens: 5, output_tokens: 4 } }),
			frame("message_stop", {}),
		].join("");
	}
	const textBlock = (text: string): AnthropicBlock => ({
		start: { type: "text", text: "" },
		deltas: [{ type: "text_delta", text }],
	});
	const thinkingBlock = (thinking: string, signature: string, prefix = ""): AnthropicBlock => ({
		start: { type: "thinking", thinking: prefix },
		deltas: [
			{ type: "thinking_delta", thinking },
			{ type: "signature_delta", signature },
		],
	});
	/** Fetch answering each request with the next body (the last one repeats); records parsed request bodies. */
	function sseFetch(...bodies: string[]): { fetch: FetchImpl; requests: Record<string, unknown>[] } {
		const requests: Record<string, unknown>[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			requests.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
			return new Response(bodies[Math.min(requests.length, bodies.length) - 1], {
				headers: { "content-type": "text/event-stream", "request-id": `req_${requests.length}` },
			});
		};
		return { fetch, requests };
	}

	function anthropicModel(overrides: Partial<Model<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
		return buildModel({
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet 4.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8_192,
			...overrides,
		});
	}
	const zai = { provider: "zai", baseUrl: "https://api.z.ai/api/anthropic" };
	const leaked = "```thinking\nDeliberate.\n```\nFinal answer.";
	const context: Context = { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] };

	// Issue #10571: a local host serving a `<think>`-prefilling template streams reasoning inline.
	it("recovers template-prefilled reasoning from a local openai-completions host", async () => {
		const model = buildModel({
			id: "qwen3-thinking",
			name: "Qwen3 Thinking",
			api: "openai-completions",
			provider: "localai",
			baseUrl: "http://localhost:8080/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_000,
			maxTokens: 8_192,
		});
		const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({
			id: "chatcmpl-prefill",
			object: "chat.completion.chunk",
			created: 0,
			model: "qwen3-thinking",
			choices: [{ index: 0, delta, finish_reason }],
		});
		const deltas = ["Let me think.", " 2 plus 2.\n</th", "ink>\n\nThe answer is 4."];
		const fetch: FetchImpl = async () =>
			sseResponse([
				chunk({ role: "assistant", content: "" }),
				...deltas.map(content => chunk({ content })),
				chunk({}, "stop"),
				"[DONE]",
			]);

		const result = await stream(model, context, { apiKey: "test", fetch }).result();

		expect(blocks(result)).toEqual([
			["thinking", "Let me think. 2 plus 2.\n"],
			["text", "\n\nThe answer is 4."],
		]);
	});

	// Issue #24933: DSML hosts are healed in the Responses provider and again in stream(). Command Code
	// finishes the encrypted reasoning item only after the reply's text.
	it.each<[string, Record<string, unknown>, string]>([
		["encrypted-only", { encrypted_content: "opaque" }, ""],
		["plaintext", { content: [{ type: "reasoning_text", text: "Say it." }] }, "Say it."],
	])("keeps one reply when %s reasoning finishes after the text", async (_name, final, thinking) => {
		const model = buildModel({
			id: "deepseek/deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash",
			api: "openai-responses",
			provider: "commandcode",
			baseUrl: "https://api.commandcode.ai/provider/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 8_192,
		});
		const reasoning = { type: "reasoning", id: "rs_1", summary: [], ...final };
		const reply = { type: "message", id: "msg_1", role: "assistant", status: "completed" };
		const content = [{ type: "output_text", text: "hello world", annotations: [] }];
		const fetch: FetchImpl = async () =>
			sseResponse([
				{ type: "response.created", response: { id: "resp_1" } },
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "reasoning", id: "rs_1", summary: [] },
				},
				{ type: "response.output_item.added", output_index: 1, item: { ...reply, content: [] } },
				{ type: "response.output_text.delta", output_index: 1, item_id: "msg_1", delta: "hello world" },
				{ type: "response.output_item.done", output_index: 0, item: reasoning },
				{ type: "response.output_item.done", output_index: 1, item: { ...reply, content } },
				{ type: "response.completed", response: { id: "resp_1", status: "completed" } },
			]);

		const events = stream(model, context, { apiKey: "test", fetch });
		let shown = "";
		for await (const event of events) if (event.type === "text_delta") shown += event.delta;
		const result = await events.result();

		expect(shown).toBe("hello world");
		expect(blocks(result)).toEqual([
			["thinking", thinking],
			["text", "hello world"],
		]);
		expect(thinks(result)[0]?.thinkingSignature).toBe(JSON.stringify(reasoning));
	});

	it.each<[string, Partial<Model<"anthropic-messages">>, [string, string?][]]>([
		// Official first-party endpoints return structured thinking and are exempt from the healer.
		["leaves a leaked fence intact for the official Anthropic API", {}, [["text", leaked]]],
		// Third-party gateways reusing the wire format may leak, so they are still healed.
		[
			"splits a leaked fence for a non-official anthropic-messages endpoint",
			zai,
			[
				["thinking", "Deliberate.\n"],
				["text", "\nFinal answer."],
			],
		],
	])("%s", async (_name, overrides, expected) => {
		const { fetch } = sseFetch(anthropicSse([textBlock(leaked)]));
		const result = await stream(anthropicModel(overrides), context, { apiKey: "test", fetch }).result();
		expect(blocks(result)).toEqual(expected);
	});

	it("preserves thinking bytes from content_block_start through a non-official endpoint", async () => {
		const { fetch } = sseFetch(anthropicSse([thinkingBlock(" summary tail", "sig_thinking", "Summary prefix")]));
		const result = await stream(anthropicModel(zai), context, { apiKey: "test", fetch }).result();
		expect(thinks(result)).toEqual([
			{
				type: "thinking",
				thinking: "Summary prefix summary tail",
				thinkingSignature: "sig_thinking",
				duration: expect.any(Number),
			},
		]);
	});

	it("replays native web-search history on a custom Anthropic continuation", async () => {
		const searchResponse = anthropicSse(
			[
				thinkingBlock("Choose an authoritative source.", "sig-1"),
				{
					start: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search" },
					deltas: [{ type: "input_json_delta", partial_json: '{"query":"current UTC date"}' }],
				},
				{
					start: {
						type: "web_search_tool_result",
						tool_use_id: "srvtoolu_1",
						content: [
							{
								type: "web_search_result",
								url: "https://example.test/date",
								title: "UTC date",
								encrypted_content: "opaque",
							},
						],
					},
				},
				thinkingBlock("Use the result.", "sig-2"),
				textBlock("Writing the date."),
				{
					start: { type: "tool_use", id: "toolu_write", name: "write", input: {} },
					deltas: [{ type: "input_json_delta", partial_json: '{"path":"date.txt","content":"2026-07-26"}' }],
				},
			],
			"tool_use",
		);
		const { fetch, requests } = sseFetch(searchResponse, anthropicSse([textBlock("DONE")]));
		const customModel = anthropicModel({ baseUrl: "https://anthropic-proxy.example.test/v1" });

		const first = await stream(customModel, context, { apiKey: "test", fetch }).result();
		expect(first.content.map(block => block.type)).toEqual([
			"thinking",
			"anthropicServerTool",
			"anthropicServerTool",
			"thinking",
			"text",
			"toolCall",
		]);

		const toolResult = {
			role: "toolResult" as const,
			toolCallId: "toolu_write",
			toolName: "write",
			content: [{ type: "text" as const, text: "Wrote date.txt" }],
			isError: false,
			timestamp: 2,
		};
		await stream(
			customModel,
			{ messages: [...context.messages, first, toolResult] },
			{ apiKey: "test", fetch },
		).result();

		const continuation = requests[1]?.messages as { role: string; content: { type: string }[] }[] | undefined;
		const replayed = continuation?.find(message => message.role === "assistant");
		expect(replayed?.content.map(block => block.type)).toEqual([
			"thinking",
			"server_tool_use",
			"web_search_tool_result",
			"thinking",
			"text",
			"tool_use",
		]);
	});

	it("replays a chunked Gemini reply with its trailing signature and its own summary as a thought", async () => {
		// Gemini signs a reply with an empty part after its last text chunk; that frame is held until the
		// reply's last delta has left the wrapper, so the reply is projected before the signature exists.
		const frame = (finishReason: string | undefined, part: Record<string, unknown>) => ({
			candidates: [{ content: { role: "model", parts: [part] }, ...(finishReason && { finishReason }) }],
		});
		const frames = [
			frame(undefined, { text: "Checking divisors up to 88.", thought: true }),
			frame(undefined, { text: "7919 is" }),
			frame(undefined, { text: " prime." }),
			frame("STOP", { text: "", thoughtSignature: "cmVwbHktc2ln" }),
		];
		const signatureFrame = Promise.withResolvers<void>();
		const requests: { contents: unknown[] }[] = [];
		const geminiFetch: FetchImpl = async (_input, init) => {
			requests.push(JSON.parse(String(init?.body)));
			let next = 0;
			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					if (next === frames.length - 1) await signatureFrame.promise;
					if (next === frames.length) return controller.close();
					controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frames[next++])}\n\n`));
				},
			});
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		};
		const model = buildModel({
			id: "gemini-3-flash",
			name: "Gemini 3 Flash",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_000,
		});

		const firstStream = stream(model, context, { apiKey: "test", fetch: geminiFetch });
		for await (const event of firstStream) {
			if (event.type === "text_delta" && event.delta.endsWith("prime.")) signatureFrame.resolve();
		}
		const first = await firstStream.result();
		expect(first.content).toMatchObject([
			{ type: "thinking", thinking: "Checking divisors up to 88." },
			{ type: "text", text: "7919 is prime.", textSignature: "cmVwbHktc2ln" },
		]);

		const next: Context = {
			messages: [...context.messages, first, { role: "user", content: "And 7921?", timestamp: 2 }],
		};
		await stream(model, next, { apiKey: "test", fetch: geminiFetch }).result();
		expect(requests[1]?.contents[1]).toEqual({
			role: "model",
			parts: [
				{ thought: true, text: "Checking divisors up to 88." },
				{ text: "7919 is prime.", thoughtSignature: "cmVwbHktc2ln" },
			],
		});
	});
});

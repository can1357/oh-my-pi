import { afterEach, describe, expect, it } from "bun:test";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { isReplayableToolCall, transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	AssistantMessage,
	Context,
	CursorExecHandlers,
	Message,
	ToolCall,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { getStreamingPartialJson, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { applyGlyphCodec, decodeGlyphText, encodeGlyphText } from "@oh-my-pi/pi-ai/utils/glyph-codec";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { PiEditExecArgsSchema, PiEditReplacementSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { getBundledModels, getBundledProviders } from "@oh-my-pi/pi-catalog/models";

import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";
import { assistant } from "./helpers/uai5";

const activate = (glyph: string) => applyGlyphCodec({ messages: [{ role: "user", content: glyph, timestamp: 1 }] });
function glyphStream(glyph: string) {
	const inner = new AssistantMessageEventStream();
	return { inner, wrapped: activate(glyph).wrap(inner) };
}

afterEach(() => {
	clearCustomApis();
});

describe("glyph text codec", () => {
	it.each([0xe000, 0xf8ff, 0xf0000, 0x100000])("encodes private-use boundary %s", codepoint => {
		expect(encodeGlyphText(String.fromCodePoint(codepoint))).toBe(`⟦U${codepoint.toString(16)}⟧`);
	});

	it("roundtrips glyphs beside adversarial literal token syntax", () => {
		const glyph = "\ue0a0";
		const astral = String.fromCodePoint(0xf0000);
		const cases = [
			`plain ${glyph}`,
			"literal ⟦Ue0a0⟧",
			"literal ⟦E⟧",
			`bracket ⟦${glyph}`,
			`${glyph}⟦Ue0a0⟧⟦E⟧${astral}`,
		];

		for (const source of cases) {
			expect(decodeGlyphText(encodeGlyphText(source))).toBe(source);
		}
	});

	it("decodes every valid glyph token and preserves invalid codepoints", () => {
		expect(decodeGlyphText("known ⟦Ue0a0⟧ unknown ⟦UE0A1⟧ escape ⟦E⟧ invalid ⟦U110000⟧")).toBe(
			"known \ue0a0 unknown \ue0a1 escape ⟦ invalid ⟦U110000⟧",
		);
	});
});

describe("applyGlyphCodec", () => {
	it("injects one notice at the first changed message without mutating history", () => {
		const glyph = "\ue0a0";
		const context: Context = {
			systemPrompt: ["plain system"],
			messages: [
				{ role: "user", content: "plain first", timestamp: 1 },
				{ role: "user", content: `second ${glyph}`, timestamp: 2 },
				{ role: "user", content: `third ${glyph}`, timestamp: 3 },
			],
		};
		const snapshot = structuredClone(context);
		const first = context.messages[0];
		const second = context.messages[1];
		const codec = applyGlyphCodec(context);

		expect(context).toEqual(snapshot);
		expect(codec.context.messages[0]).toBe(first);
		expect(codec.context.messages[1]).not.toBe(second);
		expect(JSON.stringify(codec.context).match(/<glyph-tokens>/g)).toHaveLength(1);
		expect(codec.context.messages.slice(1)).toMatchObject([
			{ role: "user", content: expect.stringContaining("second ⟦Ue0a0⟧\n\n<glyph-tokens>") },
			{ role: "user", content: "third ⟦Ue0a0⟧" },
		]);
	});

	it("keeps the notice out of replayed tool-call arguments and puts it on the next encoded text", () => {
		const glyph = "\ue0a0";
		const call: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "write",
			arguments: { path: `icons/${glyph}.svg`, map: { [glyph]: "branch" } },
		};
		const codec = applyGlyphCodec({
			systemPrompt: ["plain"],
			tools: [{ name: "write", description: `shows ${glyph}`, parameters: { type: "object", properties: {} } }],
			messages: [
				{ role: "user", content: "plain first", timestamp: 1 },
				assistant([call], { stopReason: "toolUse" }),
				{ role: "user", content: `second ${glyph}`, timestamp: 3 },
				{ role: "user", content: `third ${glyph}`, timestamp: 4 },
			],
		});

		const token = encodeGlyphText(glyph);
		expect(codec.context.messages.slice(1)).toMatchObject([
			{
				role: "assistant",
				content: [{ ...call, arguments: { path: `icons/${token}.svg`, map: { [token]: "branch" } } }],
			},
			{ role: "user", content: expect.stringContaining(`second ${token}\n\n<glyph-tokens>`) },
			{ role: "user", content: `third ${token}` },
		]);
	});

	const icon = "\ue0a0";
	const iconToken = encodeGlyphText(icon);
	const iconTool = { name: "write", description: `shows ${icon}`, parameters: { type: "object", properties: {} } };
	const plainTool = { ...iconTool, description: "writes" };
	const iconCall: ToolCall = { type: "toolCall", id: "tool-1", name: "write", arguments: { path: icon } };
	it.each([
		{
			first: "reply text, with an icon tool",
			tool: iconTool,
			block: { type: "text" as const, text: `it is ${icon}` },
		},
		{ first: "reply text", tool: plainTool, block: { type: "text" as const, text: `it is ${icon}` } },
		{ first: "a tool-call argument", tool: plainTool, block: iconCall },
	])("replays the reply as written and explains it in the next message: first icon in $first", ({ tool, block }) => {
		const isCall = block.type === "toolCall";
		const answer: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "tool-1",
			toolName: "write",
			content: [{ type: "text", text: "thanks" }],
			isError: false,
			timestamp: 3,
		};
		const messages: Context["messages"] = [
			{ role: "user", content: "which icon?", timestamp: 1 },
			assistant([block], { stopReason: isCall ? "toolUse" : "stop" }),
			isCall ? answer : { role: "user", content: answer.content, timestamp: 3 },
			{ role: "user", content: `another ${icon}`, timestamp: 4 },
		];
		const encode = (count: number) =>
			applyGlyphCodec({ systemPrompt: ["plain"], tools: [tool], messages: messages.slice(0, count) }).context
				.messages;
		const full = encode(4);

		expect(full[0]).toBe(messages[0]);
		expect(full[1]?.content).toEqual([
			block.type === "toolCall"
				? { ...block, arguments: { path: iconToken } }
				: { type: "text", text: `it is ${iconToken}` },
		]);
		expect(full[2]?.content).toEqual([{ type: "text", text: expect.stringMatching(/^thanks\n\n<glyph-tokens>/) }]);
		expect(full[3]?.content).toBe(`another ${iconToken}`);
		// Placement holds as the conversation grows, so the cached prefix does too.
		for (const count of [1, 2, 3]) expect(encode(count)).toEqual(full.slice(0, count));
	});

	it.each<{ blank: string; message: Message }>([
		{ blank: "an empty user message", message: { role: "user", content: "", timestamp: 3 } },
		{ blank: "a whitespace user message", message: { role: "user", content: " \n", timestamp: 3 } },
		{ blank: "a blank developer text", message: { role: "developer", content: "  ", timestamp: 3 } },
		{
			blank: "a blank block beside an image",
			message: {
				role: "user",
				content: [
					{ type: "text", text: " " },
					{ type: "image", data: "aA==", mimeType: "image/png" },
				],
				timestamp: 3,
			},
		},
	])("sends $blank as it is and explains the icon in the next text", ({ message }) => {
		const model = testModel("anthropic-messages", "anthropic", "claude-fable-5-1", { input: ["text", "image"] });
		const reply = assistantMessage([iconCall], { model: model.id, stopReason: "toolUse", timestamp: 2 });
		const answered = [toolResultMessage("tool-1", "", { content: [] }), message];
		const history: Message[] = [
			{ role: "user", content: "go", timestamp: 1 },
			reply,
			...answered,
			{ role: "user", content: "real", timestamp: 4 },
		];
		const encoded = applyGlyphCodec({ messages: history }).context.messages;
		const wire = (messages: Message[]) => JSON.stringify(convertAnthropicMessages(messages, model, false));
		// The blank message is sent exactly as it is without an icon in the conversation.
		expect(encoded.slice(2, -1)).toEqual(answered);
		expect(wire(encoded).match(/<glyph-tokens>/g)).toHaveLength(1);
		expect(encoded.at(-1)?.content).toMatch(/^real\n\n<glyph-tokens>/);
	});

	it.each([
		{ blank: "an empty", text: "", isError: false },
		{ blank: "a blank failed", text: " ", isError: true },
	])("explains the icon in $blank tool result, which Claude answers next", ({ text, isError }) => {
		const { messages } = applyGlyphCodec({
			messages: [
				{ role: "user", content: "go", timestamp: 1 },
				assistant([iconCall], { stopReason: "toolUse" }),
				toolResultMessage("tool-1", text, { isError }),
			],
		}).context;
		expect(messages.at(-1)).toMatchObject({
			content: [{ text: expect.stringContaining("<glyph-tokens>") }],
			isError,
		});
	});

	it("only trusts tool names that every bundled Claude model replays", () => {
		const named = (length: number): ToolCall => ({ ...iconCall, name: "n".repeat(length) });
		let longest = 1;
		while (isReplayableToolCall(named(longest + 1))) longest++;
		const claude = getBundledProviders()
			.flatMap(provider => getBundledModels(provider))
			.filter(model => model.requiresGlyphTokenization);
		expect(claude.length).toBeGreaterThan(0);
		const dropping = claude.filter(model => {
			const reply = assistant([named(longest)], { stopReason: "toolUse" });
			return !transformMessages([reply, toolResultMessage("tool-1", "out")], model).some(
				message => message.role === "toolResult",
			);
		});
		expect(dropping.map(model => `${model.provider}/${model.id}`)).toEqual([]);
	});

	it("leaves glyph-free paths shared and does not wrap their stream", () => {
		const context: Context = { systemPrompt: ["plain"], messages: [{ role: "user", content: "hi", timestamp: 1 }] };
		const codec = applyGlyphCodec(context);
		const inner = new AssistantMessageEventStream();

		expect(codec.active).toBe(false);
		expect(codec.context.systemPrompt).toBe(context.systemPrompt);
		expect(codec.context.messages).toBe(context.messages);
		expect(codec.wrap(inner)).toBe(inner);
		expect(JSON.stringify(codec.context)).not.toContain("<glyph-tokens>");
	});

	it("normalizes a bare-string systemPrompt from legacy extensions instead of crashing", () => {
		const glyph = "\ue0a0";
		// legacy earendil-works extensions type Context.systemPrompt as `string`
		const context = { systemPrompt: `classify ${glyph}`, messages: [] } as unknown as Context;
		const codec = applyGlyphCodec(context);

		expect(codec.active).toBe(true);
		expect(Array.isArray(codec.context.systemPrompt)).toBe(true);
		const [encoded] = codec.context.systemPrompt ?? [];
		expect(encoded).toContain("⟦Ue0a0⟧");
		expect(decodeGlyphText(encoded ?? "")).toContain(`classify ${glyph}`);
	});

	it("makes a branded reapplication inert", () => {
		const first = applyGlyphCodec({ messages: [{ role: "user", content: "\ue0a0", timestamp: 1 }] });
		const second = applyGlyphCodec(first.context);
		const inner = new AssistantMessageEventStream();

		expect(second.context).toBe(first.context);
		expect(second.active).toBe(false);
		expect(second.wrap(inner)).toBe(inner);
	});

	it("keeps signature-bearing thinking bytes and references untouched", () => {
		const thinking = {
			type: "thinking" as const,
			thinking: "private \ue0a0 ⟦Ue0a0⟧",
			thinkingSignature: "signed-bytes",
		};
		const source = assistant([thinking, { type: "text", text: "visible \ue0a0" }]);
		const codec = applyGlyphCodec({ messages: [source] });
		const encoded = codec.context.messages[0];
		if (encoded?.role !== "assistant") throw new Error("expected assistant history");

		expect(encoded.content[0]).toBe(thinking);
		const text = encoded.content[1];
		expect(text?.type === "text" ? text.text : undefined).toContain("visible ⟦Ue0a0⟧");
	});
});

describe("glyph notice after a native Claude compaction", () => {
	const ICON = "\ue0a0";
	const HOUR = 3_600_000;
	const SAVED_AT = 10 * HOUR;
	const model = testModel("anthropic-messages", "anthropic", "claude-fable-5-1", {
		baseUrl: "https://api.anthropic.com",
		maxTokens: 128_000,
	});
	const user = (content: string, timestamp: number): Message => ({ role: "user", content, timestamp });
	const result = (id: string, text: string, timestamp: number): Message => ({
		...toolResultMessage(id, text),
		timestamp,
	});
	/** A signed tool call; `timestamp` is its start on the replying machine's clock, `completedAt` its local end. */
	const call = (id: string, timestamp: number, extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
		...assistantMessage(
			[
				{ type: "thinking", thinking: `plan ${id}`, thinkingSignature: `sig-${id}` },
				{ type: "toolCall", id, name: "read", arguments: {} },
			],
			{ model: model.id, stopReason: "toolUse", timestamp },
		),
		...extra,
	});
	const summary = (content = "summary", timestamp = SAVED_AT): Message => ({
		role: "user",
		content,
		providerPayload: {
			type: "anthropicCompaction",
			provider: "anthropic",
			content,
			signature: "sig",
			exactTail: true,
		},
		timestamp,
	});
	const context = (messages: Message[], description = "reads"): Context => ({
		systemPrompt: ["plain"],
		tools: [{ name: "read", description, parameters: { type: "object", properties: {} } }],
		messages,
	});
	/** Wire messages, one JSON string each. */
	const wire = (messages: Message[], description?: string): string[] =>
		convertAnthropicMessages(applyGlyphCodec(context(messages, description)).context.messages, model, false, {
			replayCompaction: true,
		})
			// The compaction block opens the first kept reply; leave it out so both histories compare.
			.map(message =>
				JSON.stringify(message, (_key, value) =>
					Array.isArray(value) ? value.filter(block => block?.type !== "compaction") : value,
				),
			);
	const explained = (messages: string[]): string[] => messages.filter(message => message.includes("<glyph-tokens>"));

	const summarized = [user("start", 1), call("t1", 2), result("t1", `statusline ${ICON}`, 3)];
	const kept = [call("t2", 4), result("t2", `more ${ICON}`, 5), call("t3", 6)];
	const sentKept = wire([...summarized, ...kept, result("t3", "plain", 7)]).slice(3, 6);

	it.each([
		{ where: "the summary", text: `summary ${ICON}`, description: "reads" },
		{ where: "a tool", text: "summary", description: `reads ${ICON}` },
		{ where: "the summary and a tool", text: `summary ${ICON}`, description: `reads ${ICON}` },
		{ where: "kept messages only", text: "summary", description: "reads" },
	])("sends kept messages as before and explains tokens after them: icon in $where", ({ text, description }) => {
		const tail = [result("t3", "plain", 7), call("t4", 8), result("t4", "end", 9)];
		const sent = wire([summary(text), ...kept, ...tail, call("t5", SAVED_AT + 1)], description);

		expect(sent.slice(0, 3)).toEqual(sentKept);
		expect(explained(sent)).toEqual([expect.stringContaining("end\\n\\n<glyph-tokens>")]);
	});

	it("explains an icon that only the summary has in the next message", () => {
		const sent = wire([summary(`summary ${ICON}`), user("go on", SAVED_AT + 1)]);
		expect(explained(sent)).toEqual([expect.stringContaining("go on\\n\\n<glyph-tokens>")]);
	});

	it.each([
		{
			carrier: "a kept tool result no reply has followed",
			boundary: [result("t3", "plain", 7)],
		},
		{
			carrier: "a prompt stamped before the compaction that ran ahead of it",
			boundary: [result("t3", "plain", 7), call("t4", 8), result("t4", "", 9), call("t5", 10), user("plain", 11)],
		},
	])("puts the notice on $carrier and leaves it there", ({ boundary }) => {
		const history = [
			summary(),
			...kept,
			...boundary,
			call("n1", SAVED_AT + 1),
			result("n1", `new ${ICON}`, SAVED_AT + 2),
			call("n2", SAVED_AT + 3),
			result("n2", "later", SAVED_AT + 4),
		];
		const first = wire(history.slice(0, -4));
		expect(first.at(-1)).toContain("plain\\n\\n<glyph-tokens>");
		expect(explained(first)).toHaveLength(1);
		for (const end of [history.length - 2, history.length]) {
			const next = wire(history.slice(0, end));
			expect(next.slice(0, first.length)).toEqual(first);
			expect(explained(next)).toHaveLength(1);
		}
	});

	it("keeps the notice off a reminder recreated after a restart between kept messages", () => {
		const reminder: Message = { role: "developer", content: "date changed", timestamp: SAVED_AT + HOUR };
		const history = [summary(), kept[0]!, kept[1]!, reminder, kept[2]!, result("t3", "plain", 7)];
		const sent = explained(wire(history));
		expect(sent).toEqual([expect.stringContaining("plain\\n\\n<glyph-tokens>")]);
		expect(sent[0]).not.toContain("date changed");
	});

	it.each([
		{ clock: "an hour ahead", skew: HOUR },
		{ clock: "an hour behind", skew: -HOUR },
	])("tells kept replies from new ones when a gateway's clock is $clock", ({ skew }) => {
		const reply = (id: string, at: number) => call(id, at + skew, { completedAt: at + 1 });
		const history = [
			summary(),
			reply("t2", SAVED_AT - 50),
			result("t2", `more ${ICON}`, SAVED_AT - 40),
			reply("t3", SAVED_AT - 30),
			result("t3", "plain", SAVED_AT - 20),
			reply("n1", SAVED_AT + 10),
			result("n1", "new", SAVED_AT + 20),
		];
		for (const end of [5, 7]) {
			const sent = wire(history.slice(0, end));
			expect(sent.slice(0, 3)).toEqual(sentKept);
			expect(explained(sent)).toEqual([expect.stringContaining("plain\\n\\n<glyph-tokens>")]);
		}
	});

	it.each(["aborted", "error"] as const)("counts a kept %s reply, whose signed thinking is sent again", stopReason => {
		const failed = assistantMessage(
			[
				{ type: "thinking", thinking: "plan", thinkingSignature: "sig-failed" },
				{ type: "text", text: "partial" },
			],
			{ model: model.id, stopReason, timestamp: 8 },
		);
		const sent = wire([
			summary(),
			...kept,
			result("t3", "before", 7),
			failed,
			user("after", 9),
			call("n1", SAVED_AT + 1),
		]);
		expect(sent.join()).toContain("sig-failed");
		expect(explained(sent)).toEqual([expect.stringContaining("after\\n\\n<glyph-tokens>")]);
	});

	it("sends the same messages after a second compaction that ends inside the kept part", () => {
		const tail = [kept[2]!, result("t3", `third ${ICON}`, 7), call("t4", 8), result("t4", "end", 9)];
		const first = wire([summary(), kept[0]!, kept[1]!, ...tail]);
		const second = wire([summary("second", SAVED_AT + HOUR), ...tail]);
		expect(second).toEqual(first.slice(2));
		expect(explained(second)).toEqual([second.at(-1)!]);
	});

	it("sends a second compaction that ends before a kept reply without the notice", async () => {
		const request = (retainedReplyAt: number) => {
			const { promise, resolve } = Promise.withResolvers<unknown>();
			streamSimple(model, context([summary(), kept[0]!, kept[1]!]), {
				apiKey: "test",
				signal: AbortSignal.abort(),
				anthropicCompaction: { instructions: "summarize", retainedReplyAt },
				onPayload: payload => {
					resolve(payload);
					throw new Error("stop after capturing the payload");
				},
			});
			return promise.then(payload => JSON.stringify(payload));
		};
		// The live conversation explains tokens after its last kept reply, t3.
		expect(await request(kept[2]!.timestamp)).not.toContain("<glyph-tokens>");
		expect(await request(SAVED_AT + 1)).toContain("<glyph-tokens>");
	});
});

describe("glyph stream decode", () => {
	it("decodes terminal text, nested tool arguments, keys, and partial JSON", async () => {
		const glyph = "\ue0a0";
		const call: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "write",
			arguments: {
				"⟦Ue0a0⟧": ["value ⟦Ue0a0⟧", { nested: "⟦Uefff⟧" }],
			},
		};
		setStreamingPartialJson(call, '{"content":"⟦Ue0a0⟧","bad":"⟦Uefff⟧"}');
		const thinking = { type: "thinking" as const, thinking: "thought ⟦Ue0a0⟧", thinkingSignature: "sig" };
		const message = assistant([{ type: "text", text: "answer ⟦Ue0a0⟧" }, thinking, call], { stopReason: "toolUse" });
		const { inner, wrapped } = glyphStream(glyph);
		inner.push({ type: "done", reason: "toolUse", message });
		const result = await wrapped.result();

		expect(result).toBe(message);
		const text = result.content[0];
		expect(text?.type === "text" ? text.text : undefined).toBe(`answer ${glyph}`);
		expect(result.content[1]).toBe(thinking);
		expect(thinking.thinking).toBe("thought ⟦Ue0a0⟧");
		const decodedCall = result.content[2];
		if (decodedCall?.type !== "toolCall") throw new Error("expected decoded tool call");
		expect(decodedCall.arguments).toEqual({
			[glyph]: [`value ${glyph}`, { nested: "\uefff" }],
		});
		expect(getStreamingPartialJson(decodedCall)).toBe(`{"content":"${glyph}","bad":"\uefff"}`);
	});

	it("decodes tokens split across text deltas in forwarded deltas and partials", async () => {
		const glyph = String.fromCodePoint(0xf030c);
		const token = encodeGlyphText(glyph);
		// A glyph token, an escaped literal token, and an opener the model never closed.
		const wire = `Goal: ${token} KARA ${encodeGlyphText(token)} ⟦`;
		const expected = `Goal: ${glyph} KARA ${token} ⟦`;
		// Each event carries the provider's partial as of that event.
		const partial = (text: string) => assistant([{ type: "text", text }]);
		const { inner, wrapped } = glyphStream(glyph);
		inner.push({ type: "start", partial: partial("") });
		inner.push({ type: "text_start", contentIndex: 0, partial: partial("") });
		let raw = "";
		for (let i = 0; i < wire.length; i += 3) {
			const delta = wire.slice(i, i + 3);
			raw += delta;
			inner.push({ type: "text_delta", contentIndex: 0, delta, partial: partial(raw) });
		}
		inner.push({ type: "text_end", contentIndex: 0, content: raw, partial: partial(raw) });
		inner.push({ type: "done", reason: "stop", message: partial(raw) });

		let streamed = "";
		let ended: string | undefined;
		for await (const event of wrapped) {
			if (event.type === "text_delta") {
				streamed += event.delta;
				const block = event.partial.content[0];
				expect(block?.type === "text" ? block.text : undefined).toBe(streamed);
			} else if (event.type === "text_end") {
				ended = event.content;
			}
		}
		expect(streamed).toBe(expected);
		expect(ended).toBe(expected);
		const final = (await wrapped.result()).content[0];
		expect(final?.type === "text" ? final.text : undefined).toBe(expected);
	});

	it("decodes tokens split across tool-call deltas, previews, and the completed call", async () => {
		const glyph = String.fromCodePoint(0xf030c);
		const token = encodeGlyphText(glyph);
		const wireJson = JSON.stringify({ content: `${token} key` });
		// Each event carries the provider's tool-call block as of that event.
		const call = (json: string | undefined, args: Record<string, unknown> = {}): ToolCall => {
			const block: ToolCall = { type: "toolCall", id: "tool-1", name: "write", arguments: args };
			if (json !== undefined) setStreamingPartialJson(block, json);
			return block;
		};
		const partial = (block: ToolCall) => assistant([block], { stopReason: "toolUse" });
		const { inner, wrapped } = glyphStream(glyph);
		inner.push({ type: "start", partial: partial(call("")) });
		inner.push({ type: "toolcall_start", contentIndex: 0, partial: partial(call("")) });
		let json = "";
		for (let i = 0; i < wireJson.length; i += 4) {
			const delta = wireJson.slice(i, i + 4);
			json += delta;
			inner.push({ type: "toolcall_delta", contentIndex: 0, delta, partial: partial(call(json)) });
		}
		const completedCall = call(undefined, JSON.parse(json));
		inner.push({ type: "toolcall_end", contentIndex: 0, toolCall: completedCall, partial: partial(completedCall) });
		inner.push({ type: "done", reason: "toolUse", message: partial(completedCall) });

		let streamed = "";
		let completed: ToolCall | undefined;
		for await (const event of wrapped) {
			if (event.type === "toolcall_delta") {
				streamed += event.delta;
				const preview = event.partial.content[0];
				expect(preview?.type === "toolCall" ? getStreamingPartialJson(preview) : undefined).not.toContain(token);
			} else if (event.type === "toolcall_end") {
				completed = event.toolCall;
			}
		}
		expect(streamed).toBe(JSON.stringify({ content: `${glyph} key` }));
		expect(completed?.arguments).toEqual({ content: `${glyph} key` });
	});

	it("decodes Cursor Pi args and encodes new glyphs in returned results", async () => {
		const glyph = "\ue0a0";
		const newGlyph = String.fromCodePoint(0xf0000);
		let received = "";
		let localResult: ToolResultMessage | undefined;
		const handlers: CursorExecHandlers = {
			async piEdit(call) {
				received = call.args.edits[0]?.newText ?? "";
				localResult = {
					role: "toolResult",
					toolCallId: call.toolCallId,
					toolName: "edit",
					content: [{ type: "text", text: `new ${newGlyph}` }],
					isError: false,
					timestamp: 0,
				};
				return localResult;
			},
		};
		const wrapped = activate(glyph).wrapCursorExecHandlers(handlers);
		if (wrapped.piEdit === undefined) throw new Error("expected wrapped piEdit handler");
		const result = await wrapped.piEdit({
			toolCallId: "tool-1",
			args: create(PiEditExecArgsSchema, {
				path: "file.ts",
				edits: [create(PiEditReplacementSchema, { oldText: "before", newText: "⟦Ue0a0⟧" })],
			}),
		});

		expect(received).toBe(glyph);
		expect(localResult?.content[0]).toEqual({ type: "text", text: `new ${newGlyph}` });
		if (!("role" in result) || result.role !== "toolResult") throw new Error("expected encoded tool result");
		expect(result.content[0]).toEqual({ type: "text", text: "new ⟦Uf0000⟧" });
	});
});
describe("streamSimple glyph boundary", () => {
	it("leaves mock requests and responses untouched", async () => {
		registerMockApi();
		const glyph = "\ue0a0";
		const context: Context = {
			messages: [
				{
					role: "toolResult",
					toolCallId: "read-1",
					toolName: "read",
					content: [{ type: "text", text: `icon: ${glyph}` }],
					isError: false,
					timestamp: 1,
				},
			],
		};
		const mock = createMockModel({
			handler(wireContext) {
				const message = wireContext.messages[0];
				if (message?.role !== "toolResult") throw new Error("expected provider-visible tool result");
				const block = message.content[0];
				if (block?.type !== "text") throw new Error("expected provider-visible text");
				expect(block.text).toBe(`icon: ${glyph}`);
				return {
					content: [{ type: "toolCall", name: "write", arguments: { content: "left ⟦Ue0a0⟧ right" } }],
				};
			},
		});
		const result = await streamSimple(mock.model, context).result();
		const call = result.content[0];
		if (call?.type !== "toolCall") throw new Error("expected resolved tool call");
		expect(call.arguments).toEqual({ content: "left ⟦Ue0a0⟧ right" });
		const stored = context.messages[0];
		if (stored?.role !== "toolResult" || stored.content[0]?.type !== "text") {
			throw new Error("expected stored tool result");
		}
		expect(stored.content[0].text).toBe(`icon: ${glyph}`);
	});
	it("encodes Anthropic-compatible requests", async () => {
		const glyph = "\ue0a0";
		const model = buildModel({
			id: "claude-opus-4-8",
			name: "Anthropic-compatible model",
			api: "anthropic-messages",
			provider: "custom-anthropic",
			baseUrl: "https://llm.example.com/anthropic",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 16_000,
			maxTokens: 1_000,
		});
		const payload = await new Promise<unknown>(resolve => {
			streamSimple(
				model,
				{
					messages: [{ role: "user", content: `icon: ${glyph}`, timestamp: 1 }],
				},
				{
					apiKey: "test",
					signal: AbortSignal.abort(),
					onPayload: payload => {
						resolve(payload);
						throw new Error("stop after capturing Anthropic glyph payload");
					},
				},
			);
		});
		const wire = JSON.stringify(payload);
		expect(wire).toContain("icon: ⟦Ue0a0⟧");
		expect(wire.match(/<glyph-tokens>/g)).toHaveLength(1);
	});
});

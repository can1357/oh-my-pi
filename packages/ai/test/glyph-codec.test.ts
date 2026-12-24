import { afterEach, describe, expect, it } from "bun:test";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	Context,
	CursorExecFrameContext,
	CursorExecHandlers,
	ToolCall,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { getStreamingPartialJson, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { applyGlyphCodec, decodeGlyphText, encodeGlyphText } from "@oh-my-pi/pi-ai/utils/glyph-codec";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { PiEditExecArgsSchema, PiEditReplacementSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create } from "@oh-my-pi/pi-catalog/discovery/protobuf";

import { assistant } from "./helpers/uai5";

const activate = (glyph: string) => applyGlyphCodec({ messages: [{ role: "user", content: glyph, timestamp: 1 }] });
function glyphStream(glyph: string) {
	const inner = new AssistantMessageEventStream();
	return { inner, wrapped: activate(glyph).wrap(inner) };
}

afterEach(() => {
	clearCustomApis();
	setProviderHooks("cursor", undefined);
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
	it("hands every Cursor handler of a Claude model the frame it was called with", async () => {
		const model = buildModel({
			id: "claude-4.6-opus-high",
			name: "Claude on Cursor",
			api: "cursor-agent",
			provider: "cursor",
			baseUrl: "https://cursor.example.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 16_000,
			maxTokens: 1_000,
		});
		let sent: CursorExecHandlers | undefined;
		setProviderHooks("cursor", {
			stream(_model, _context, options) {
				sent = (options as { execHandlers?: CursorExecHandlers }).execHandlers;
				const stream = new AssistantMessageEventStream();
				stream.end(assistant([]));
				return stream;
			},
		});
		const names = [
			"read",
			"ls",
			"grep",
			"write",
			"delete",
			"shell",
			"shellStream",
			"diagnostics",
			"mcp",
			"piRead",
			"piBash",
			"piEdit",
			"piWrite",
			"piGrep",
			"piFind",
			"piLs",
			"readMcpResource",
		] as const satisfies readonly (keyof CursorExecHandlers)[];
		type Handler = (...args: unknown[]) => Promise<unknown>;
		const received: Record<string, unknown> = {};
		const handlers = Object.fromEntries(
			names.map((name): [string, Handler] => [
				name,
				async (...args) => {
					received[name] = args.at(-1);
					return {};
				},
			]),
		);

		await streamSimple(
			model,
			{ messages: [{ role: "user", content: "Push it.", timestamp: 1 }] },
			{ apiKey: "test", cursorExecHandlers: handlers as CursorExecHandlers },
		).result();
		const wrapped = sent as Record<string, Handler> | undefined;
		if (!wrapped) throw new Error("expected the provider to get the handlers");
		// The codec was applied: the wrapped handlers are not the ones passed in.
		expect(wrapped.piBash).not.toBe(handlers.piBash);
		const frame: CursorExecFrameContext = {
			signal: new AbortController().signal,
			earlierSettled: () => Promise.resolve(),
		};
		for (const name of names) {
			const call = { toolCallId: "call-1", args: {} };
			await (name === "shellStream" ? wrapped[name]!(call, {}, frame) : wrapped[name]!(call, frame));
		}

		expect(names.filter(name => received[name] !== frame)).toEqual([]);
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

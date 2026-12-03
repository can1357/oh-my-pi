import { describe, expect, it } from "bun:test";
import { type AssistantMessage, type AssistantMessageEvent, type ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import {
	getStreamingPartialJson,
	isCursorExecResolved,
	kCursorExecResolved,
	setStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { deobfuscateToolArguments } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { obfuscateProviderError, obfuscateProviderStream } from "@oh-my-pi/pi-coding-agent/secrets/provider-stream";
import { CostCapError } from "@oh-my-pi/pi-coding-agent/session/cost-gate";

const LITERAL = 'synthetic-stream-"credential"';
const REGEX_VALUE = "FGHJKLMN";

function fixture(stopReason: AssistantMessage["stopReason"] = "stop") {
	const raw: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1,
	};
	const obfuscator = new SecretObfuscator(
		[
			{ type: "plain", content: LITERAL },
			{ type: "regex", content: "(?<=sealed:)FGHJKLMN(?=!)" },
		],
		"Q".repeat(43),
	);
	const inner = new AssistantMessageEventStream();
	return { raw, obfuscator, inner, stream: obfuscateProviderStream(obfuscator, inner) };
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

describe("provider secret stream", () => {
	it("holds split text and lookaround matches out of deltas and mutable partials", async () => {
		const { raw, obfuscator, inner, stream } = fixture();
		const text = `visible ${LITERAL}`;
		const thinking = `sealed:${REGEX_VALUE}!`;
		inner.push({ type: "start", partial: raw });
		raw.content.push({ type: "text", text });
		inner.push({ type: "text_start", contentIndex: 0, partial: raw });
		inner.push({ type: "text_delta", contentIndex: 0, delta: text.slice(0, -6), partial: raw });
		inner.push({ type: "text_delta", contentIndex: 0, delta: text.slice(-6), partial: raw });
		raw.content.push({ type: "thinking", thinking, thinkingSignature: "cannot-replay-changed-text" });
		inner.push({ type: "thinking_start", contentIndex: 1, partial: raw });
		inner.push({ type: "thinking_delta", contentIndex: 1, delta: thinking.slice(0, -1), partial: raw });
		inner.push({ type: "text_end", contentIndex: 0, content: text, partial: raw });
		inner.push({ type: "thinking_delta", contentIndex: 1, delta: "!", partial: raw });
		inner.push({ type: "thinking_end", contentIndex: 1, content: thinking, partial: raw });
		inner.push({ type: "done", reason: "stop", message: raw });

		const events = await collect(stream);
		const maskedText = obfuscator.obfuscate(text);
		const maskedThinking = obfuscator.obfuscate(thinking);
		expect(events).toMatchObject([
			{ type: "start", partial: { content: [] } },
			{ type: "text_start", partial: { content: [{ type: "text", text: "" }] } },
			{ type: "thinking_start", partial: { content: [{ text: "" }, { thinking: "" }] } },
			{ type: "text_delta", delta: maskedText, partial: { content: [{ text: maskedText }, { thinking: "" }] } },
			{ type: "text_end", content: maskedText },
			{ type: "thinking_delta", delta: maskedThinking },
			{ type: "thinking_end", content: maskedThinking },
			{ type: "done", message: { content: [{ text: maskedText }, { thinking: maskedThinking }] } },
		]);
		const observed = JSON.stringify(events);
		expect(observed).not.toContain(JSON.stringify(LITERAL).slice(1, -1));
		expect(observed).not.toContain(REGEX_VALUE);
		expect(observed).not.toContain("cannot-replay-changed-text");
		expect((await stream.result()).content).toMatchObject([{ text: maskedText }, { thinking: maskedThinking }]);
		expect(raw.content).toMatchObject([{ text }, { thinking, thinkingSignature: "cannot-replay-changed-text" }]);
	});

	it("rebuilds the tool JSON from sanitized arguments and drops unsafe duplicate native replay", async () => {
		const { raw, obfuscator, inner, stream } = fixture("toolUse");
		const call: ToolCall = {
			type: "toolCall",
			id: "call-1",
			name: "lookup",
			arguments: { options: [LITERAL], keep: "visible" },
			rawBlock: JSON.stringify({ options: [LITERAL] }),
		};
		Object.assign(call, { [kCursorExecResolved]: true });
		const wire = JSON.stringify(call.arguments);
		setStreamingPartialJson(call, wire);
		inner.push({ type: "start", partial: raw });
		raw.content.push(call);
		inner.push({ type: "toolcall_start", contentIndex: 0, partial: raw });
		const split = wire.indexOf("\\") + 1;
		inner.push({ type: "toolcall_delta", contentIndex: 0, delta: wire.slice(0, split), partial: raw });
		inner.push({ type: "toolcall_delta", contentIndex: 0, delta: wire.slice(split), partial: raw });
		inner.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: raw });
		raw.providerPayload = {
			type: "cursorHistory",
			wireRoute: "test-route",
			digest: "test-digest",
			records: [JSON.stringify({ role: "assistant", content: [{ type: "tool-call", args: call.arguments }] })],
		};
		inner.push({ type: "done", reason: "toolUse", message: raw });

		const events = await collect(stream);
		const masked = obfuscator.obfuscate(LITERAL);
		const args = { options: [masked], keep: "visible" };
		const deltas = events.filter(event => event.type === "toolcall_delta");
		expect(deltas.map(event => JSON.parse(event.delta))).toEqual([args]);
		expect(events).toMatchObject([
			{ type: "start" },
			{ type: "toolcall_start", partial: { content: [{ arguments: {} }] } },
			{ type: "toolcall_delta", partial: { content: [{ arguments: args }] } },
			{ type: "toolcall_end", toolCall: { arguments: args, rawBlock: undefined } },
			{ type: "done", message: { content: [{ arguments: args }] } },
		]);
		expect(getStreamingPartialJson(deltas[0].partial.content[0] as ToolCall)).toBe(JSON.stringify(args));
		const result = await stream.result();
		const resultCall = result.content[0] as ToolCall;
		expect(result.providerPayload).toBeUndefined();
		expect(getStreamingPartialJson(resultCall)).toBeUndefined();
		expect(isCursorExecResolved(resultCall)).toBe(true);
		expect(deobfuscateToolArguments(obfuscator, resultCall.arguments)).toEqual(call.arguments);
		expect(JSON.stringify(events)).not.toContain(JSON.stringify(LITERAL).slice(1, -1));
		expect(getStreamingPartialJson(call)).toBe(wire);
	});

	it("redacts error events and releases pending text from the terminal message only", async () => {
		const { raw, obfuscator, inner, stream } = fixture("error");
		raw.content.push({ type: "text", text: LITERAL });
		raw.errorMessage = `provider echoed ${LITERAL}`;
		raw.stopDetails = { type: "error", explanation: LITERAL };
		inner.push({ type: "start", partial: raw });
		inner.push({ type: "text_delta", contentIndex: 0, delta: LITERAL, partial: raw });
		inner.push({ type: "error", reason: "error", error: raw });

		const masked = obfuscator.obfuscate(LITERAL);
		const events = await collect(stream);
		expect(events).toMatchObject([
			{ type: "start", partial: { content: [] } },
			{ type: "text_delta", delta: masked },
			{ type: "error", error: { content: [{ text: masked }], errorMessage: `provider echoed ${masked}` } },
		]);
		expect((await stream.result()).stopDetails?.explanation).toBe(masked);
	});

	it("keeps receiver redaction and local work attached when outbound policy changes midstream", async () => {
		const { raw, obfuscator, inner, stream } = fixture();
		expect(obfuscateProviderStream(obfuscator, stream)).toBe(stream);
		expect(obfuscateProviderStream(undefined, inner)).toBe(inner);
		const pending = Promise.withResolvers<void>();
		const work = inner.trackLocalWork(pending.promise);
		expect(stream.hasPendingLocalWork).toBe(true);

		inner.push({ type: "start", partial: raw });
		const late = "synthetic-secret-granted-midstream";
		const placeholder = obfuscator.registerNamedSecret("late", late);
		obfuscator.setObfuscating(false);
		expect(obfuscateProviderStream(obfuscator, inner)).toBe(inner);
		const text = `${LITERAL} ${late}`;
		raw.content.push({ type: "text", text });
		inner.push({ type: "text_start", contentIndex: 0, partial: raw });
		inner.push({ type: "text_delta", contentIndex: 0, delta: text, partial: raw });
		inner.push({ type: "text_end", contentIndex: 0, content: text, partial: raw });
		pending.resolve();
		await work;
		expect(stream.hasPendingLocalWork).toBe(false);
		expect(stream.localWorkSettledAt).toBe(inner.localWorkSettledAt);
		inner.push({ type: "done", reason: "stop", message: raw });

		const events = await collect(stream);
		const expected = obfuscator.withOutputRedaction(() => `${obfuscator.obfuscate(LITERAL)} ${placeholder}`);
		expect(events.find(event => event.type === "text_delta")?.delta).toBe(expected);
		expect((await stream.result()).content).toMatchObject([{ text: expected }]);
		expect(obfuscator.obfuscates()).toBe(false);
	});

	it("delivers clean end-only text and preserves signed reasoning, opaque replay, and provider timing", async () => {
		const { raw, inner, stream } = fixture();
		const thinkingSignature = JSON.stringify({
			reasoningDetails: [{ type: "reasoning.encrypted", data: LITERAL }],
			reasoningOpaque: LITERAL,
		});
		const thinking = { type: "thinking", thinking: "clean reasoning", thinkingSignature, duration: 125 } as const;
		const encrypted = { type: "redactedThinking", data: LITERAL } as const;
		const clean = "ordinary non-secret response";
		inner.push({ type: "start", partial: raw });
		raw.content.push(thinking);
		inner.push({ type: "thinking_start", contentIndex: 0, partial: raw });
		inner.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial: raw });
		raw.content.push(encrypted, { type: "text", text: clean });
		inner.push({ type: "text_start", contentIndex: 2, partial: raw });
		inner.push({ type: "text_end", contentIndex: 2, content: clean, partial: raw });
		raw.providerPayload = {
			type: "geminiNativeContent",
			digest: "replay-digest",
			content: {
				parts: [{ text: thinking.thinking, thoughtSignature: LITERAL }, { inlineData: { data: LITERAL } }],
			},
		};
		raw.ttft = 17;
		raw.usage.output = 13;
		inner.push({ type: "done", reason: "stop", message: raw });

		const events = await collect(stream);
		expect(events.slice(-3)).toMatchObject([
			{ type: "text_delta", delta: clean },
			{ type: "text_end", content: clean },
			{ type: "done" },
		]);
		const result = await stream.result();
		expect(result.content.slice(0, 2)).toEqual([thinking, encrypted]);
		expect(result.providerPayload).toEqual(raw.providerPayload);
		expect(result).toMatchObject({ ttft: 17, usage: { output: 13 } });
	});

	it("projects result-only completion and rejected transports without leaking the failure cause", async () => {
		const completed = fixture();
		completed.raw.content.push({ type: "text", text: LITERAL });
		completed.inner.end(completed.raw);
		const masked = completed.obfuscator.obfuscate(LITERAL);
		expect((await completed.stream.result()).content).toMatchObject([{ text: masked }]);

		const refusal = new CostCapError({ cap: 1, spent: 1, message: "Budget reached" });
		expect(obfuscateProviderError(completed.obfuscator, refusal)).toBe(refusal);

		const rejected = fixture();
		rejected.inner.fail(new ProviderHttpError(LITERAL, 429, { cause: new Error(LITERAL) }));
		await expect(collect(rejected.stream)).rejects.toMatchObject({ message: masked, status: 429 });
		const error = await rejected.stream.result().catch((error: unknown) => error);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).cause).toBeUndefined();
		expect((error as Error).stack).not.toContain(LITERAL);
	});
});

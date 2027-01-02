import { setImmediate } from "node:timers/promises";
import { describe, expect, it, spyOn } from "bun:test";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type TextContent,
	type ThinkingContent,
	type ToolCall,
} from "@oh-my-pi/pi-ai";
import { parseStreamingJson } from "@oh-my-pi/pi-utils";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { wrapLeakedThinkingStream } from "@oh-my-pi/pi-ai/utils/leaked-thinking-stream";
import { isAccountPolicyError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import {
	getStreamingPartialJson,
	isCursorExecResolved,
	kCursorExecResolved,
	setStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import * as reasoningSource from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { builtinCredentialSecretEntries } from "@oh-my-pi/pi-coding-agent/secrets";
import { deobfuscateToolArguments } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import {
	maskAssistantMessage,
	obfuscateProviderError,
	obfuscateProviderStream,
} from "@oh-my-pi/pi-coding-agent/secrets/provider-stream";
import { CostCapError } from "@oh-my-pi/pi-coding-agent/session/cost-gate";

const LITERAL = 'synthetic-stream-"credential"';
const REGEX_VALUE = "FGHJKLMN";

/** Resolve the request alias `$$SEC1$$` to a keyed placeholder, as `SecretWireRequest.canonicalize` does. */
const canonicalizeAlias = (text: string) => text.replaceAll("$$SEC1$$", () => "$$APIKEY_RT0Z93TAQ025:L$$");

function fixture({
	stopReason = "stop",
	healThinking = false,
	canonicalize,
}: {
	stopReason?: AssistantMessage["stopReason"];
	healThinking?: boolean;
	canonicalize?: (text: string) => string;
} = {}) {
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
	const stream = obfuscateProviderStream(
		obfuscator,
		healThinking ? wrapLeakedThinkingStream(inner) : inner,
		canonicalize,
	);
	return { raw, obfuscator, inner, stream };
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

/** `raw` as it stands now: the projector reads a delta's partial after later deltas have arrived. */
function snapshot(raw: AssistantMessage): AssistantMessage {
	return { ...raw, content: raw.content.map(block => ({ ...block })) };
}

/** Stream `text` into a fresh block of `raw` in `size`-character deltas, growing the block as providers do. */
function pushBlockDeltas(
	inner: AssistantMessageEventStream,
	raw: AssistantMessage,
	type: "text" | "thinking",
	text: string,
	size: number,
): void {
	const block = type === "text" ? { type, text: "" } : { type, thinking: "" };
	const index = raw.content.push(block) - 1;
	inner.push({ type: `${type}_start`, contentIndex: index, partial: raw });
	for (let at = 0; at < text.length; at += size) {
		const delta = text.slice(at, at + size);
		if (block.type === "text") block.text += delta;
		else block.thinking += delta;
		inner.push({ type: `${type}_delta`, contentIndex: index, delta, partial: snapshot(raw) });
	}
	inner.push({ type: `${type}_end`, contentIndex: index, content: text, partial: raw });
}

function deltasOf(events: AssistantMessageEvent[], type: "text_delta" | "thinking_delta" | "toolcall_delta") {
	return events.filter((event): event is Extract<AssistantMessageEvent, { delta: string }> => event.type === type);
}

describe("provider secret stream", () => {
	it("settles the redacted text at the provider's text_end while the turn stays open", async () => {
		const { raw, obfuscator, inner, stream } = fixture({ healThinking: true });
		const events: AssistantMessageEvent[] = [];
		const drained = (async () => {
			for await (const event of stream) events.push(event);
		})();
		const text = `Alpha beta gamma ${LITERAL} <thi`;
		inner.push({ type: "start", partial: raw });
		pushBlockDeltas(inner, raw, "text", text, text.length);
		// Both projectors drain on microtasks; take the snapshot on the next event-loop turn.
		await setImmediate();
		const beforeDone = events.slice();
		inner.push({ type: "done", reason: "stop", message: raw });
		await drained;

		const masked = obfuscator.obfuscate(text);
		expect(beforeDone.at(-1)).toMatchObject({
			type: "text_end",
			content: masked,
			partial: { content: [{ type: "text", text: masked }] },
		});
		expect(
			deltasOf(beforeDone, "text_delta")
				.map(event => event.delta)
				.join(""),
		).toBe(masked);
		expect(events.slice(beforeDone.length)).toMatchObject([{ type: "done" }]);
	});

	// The next title can be many seconds away: holding a tail back would show a cut-off title until then.
	it("sends each thinking title whole as it arrives, marked and masked", async () => {
		const { raw, obfuscator, inner, stream } = fixture();
		const titles = ["Checking when the timer gets cleared.\n", `Testing ${LITERAL} on the key.\n`, "Wrapping up.\n"];
		const block = { type: "thinking" as const, thinking: "", titles: true };
		raw.content.push(block);
		inner.push({ type: "start", partial: raw });
		inner.push({ type: "thinking_start", contentIndex: 0, partial: raw });
		for (const delta of titles) {
			block.thinking += delta;
			inner.push({ type: "thinking_delta", contentIndex: 0, delta, partial: snapshot(raw) });
		}
		inner.push({ type: "thinking_end", contentIndex: 0, content: block.thinking, partial: raw });
		inner.push({ type: "done", reason: "stop", message: raw });

		const deltas = deltasOf(await collect(stream), "thinking_delta");
		expect(deltas.map(event => event.delta)).toEqual(titles.map(title => obfuscator.obfuscate(title)));
		expect(deltas[1]!.delta).not.toContain(LITERAL);
		expect(deltas.map(event => event.partial.content[0])).toMatchObject(titles.map(() => ({ titles: true })));
	});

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
		// The clean word streams at once; the token holding the literal waits until it is whole.
		expect(events).toMatchObject([
			{ type: "start", partial: { content: [] } },
			{ type: "text_start", partial: { content: [{ type: "text", text: "" }] } },
			{ type: "text_delta", delta: "visible ", partial: { content: [{ text: "visible " }] } },
			{ type: "thinking_start", partial: { content: [{ text: "visible " }, { thinking: "" }] } },
			{
				type: "text_delta",
				delta: maskedText.slice("visible ".length),
				partial: { content: [{ text: maskedText }, { thinking: "" }] },
			},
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
		const { raw, obfuscator, inner, stream } = fixture({ stopReason: "toolUse" });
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

	it("streams redacted text ahead of the block end without showing part of a secret", async () => {
		const { raw, obfuscator, inner, stream } = fixture();
		const text = `The quick brown fox jumps over ${LITERAL} and keeps running past the lazy dog until dusk.`;
		inner.push({ type: "start", partial: raw });
		pushBlockDeltas(inner, raw, "text", text, 3);
		inner.push({ type: "done", reason: "stop", message: raw });

		const events = await collect(stream);
		const masked = obfuscator.obfuscate(text);
		const deltas = deltasOf(events, "text_delta");
		const end = events.findIndex(event => event.type === "text_end");
		expect(deltas.map(event => event.delta).join("")).toBe(masked);
		for (const event of deltas) expect(masked.startsWith((event.partial.content[0] as TextContent).text)).toBe(true);
		// The masked literal and the words after it streamed before the block ended.
		const streamed = deltas.filter(event => events.indexOf(event) < end).map(event => event.delta);
		expect(streamed.join("").length).toBeGreaterThan(masked.indexOf(" and keeps"));
		expect(JSON.stringify(events)).not.toContain("synthetic-stream");
	});

	it("streams compact redacted tool JSON that the finished arguments extend", async () => {
		const { raw, obfuscator, inner, stream } = fixture({ stopReason: "toolUse" });
		const args = { command: `echo one two three ${LITERAL} four five six seven eight`, i: "print the words" };
		const wire = JSON.stringify(args, null, 2);
		const call: ToolCall = { type: "toolCall", id: "call-1", name: "bash", arguments: {} };
		inner.push({ type: "start", partial: raw });
		raw.content.push(call);
		inner.push({ type: "toolcall_start", contentIndex: 0, partial: raw });
		for (let at = 0; at < wire.length; at += 5) {
			const json = wire.slice(0, at + 5);
			setStreamingPartialJson(call, json);
			call.arguments = parseStreamingJson(json);
			inner.push({ type: "toolcall_delta", contentIndex: 0, delta: wire.slice(at, at + 5), partial: snapshot(raw) });
		}
		call.arguments = args;
		inner.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: raw });
		inner.push({ type: "done", reason: "toolUse", message: raw });

		const events = await collect(stream);
		const masked = { ...args, command: obfuscator.obfuscate(args.command) };
		const final = JSON.stringify(masked);
		const deltas = deltasOf(events, "toolcall_delta");
		const end = events.findIndex(event => event.type === "toolcall_end");
		expect(deltas.map(event => event.delta).join("")).toBe(final);
		expect(events.indexOf(deltas[0]!)).toBeLessThan(end);
		for (const event of deltas) {
			const json = getStreamingPartialJson(event.partial.content[0] as ToolCall)!;
			expect(final.startsWith(json)).toBe(true);
			expect((event.partial.content[0] as ToolCall).arguments).toEqual(parseStreamingJson(json));
		}
		expect(events[end]).toMatchObject({ toolCall: { arguments: masked } });
		expect(JSON.stringify(events)).not.toContain("synthetic-stream");
		// Until its end, every partial marks the call as streaming: without streamed JSON, the
		// transcript takes `{}` at `toolcall_start` for final arguments and draws a card too early.
		const streamed = events.slice(0, end).flatMap(event => ("partial" in event ? event.partial.content : []));
		expect(streamed.length).toBeGreaterThan(deltas.length);
		for (const block of streamed) expect(getStreamingPartialJson(block as ToolCall)).toBeDefined();
		const ended = events[end];
		expect(ended?.type === "toolcall_end" && getStreamingPartialJson(ended.toolCall)).toBeUndefined();
	});

	it("holds a private key block until its armor closes", async () => {
		const { raw } = fixture();
		const inner = new AssistantMessageEventStream();
		const obfuscator = new SecretObfuscator(builtinCredentialSecretEntries(), "Q".repeat(43));
		const stream = obfuscateProviderStream(obfuscator, inner);
		const armor = (edge: string) => `-----${edge} PRIVATE KEY-----`;
		const key = [armor("BEGIN"), "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "BKcwggSjAgEAAoIBAQC7", armor("END")].join("\n");
		const thinking = `I will read this key:\n${key}\nand then continue with the rest of the plan in a few more words.`;
		inner.push({ type: "start", partial: raw });
		pushBlockDeltas(inner, raw, "thinking", thinking, 4);
		inner.push({ type: "done", reason: "stop", message: raw });

		const events = await collect(stream);
		const masked = obfuscator.obfuscate(thinking);
		const deltas = deltasOf(events, "thinking_delta");
		const end = events.findIndex(event => event.type === "thinking_end");
		expect(masked).not.toContain("MIIEvQ");
		expect(deltas.map(event => event.delta).join("")).toBe(masked);
		// The text before the key streams while the key waits for its END line, then the masked key arrives whole.
		let shown = "";
		const prefixes = deltas.map(event => (shown += event.delta));
		const beforeKey = prefixes.indexOf("I will read this key:\n");
		expect(beforeKey).toBeGreaterThan(0);
		expect(prefixes[beforeKey + 1]!.startsWith(masked.slice(0, masked.indexOf("\nand then")))).toBe(true);
		const streamed = deltas.filter(event => events.indexOf(event) < end).map(event => event.delta);
		expect(streamed.join("").length).toBeGreaterThan(masked.indexOf("and then"));
		expect(JSON.stringify(events)).not.toContain("MIIEvQ");
	});

	it("redacts error events and releases pending text from the terminal message only", async () => {
		const { raw, obfuscator, inner, stream } = fixture({ stopReason: "error" });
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

	it("forwards a retried attempt's balancing end after the provider reset its message", async () => {
		const { raw, obfuscator, inner, stream } = fixture();
		const collected = collect(stream);
		inner.push({ type: "start", partial: raw });
		// Codex opens an empty reasoning block, hits a retryable error, balances the
		// open block, then resets the live message before the consumer reads either event.
		raw.content.push({ type: "thinking", thinking: "" });
		inner.push({ type: "thinking_start", contentIndex: 0, partial: raw });
		inner.push({ type: "thinking_end", contentIndex: 0, content: "", partial: raw });
		raw.content.length = 0;
		// The retry delay lets the consumer drain the queued events against the reset message.
		await setImmediate();
		pushBlockDeltas(inner, raw, "text", `retried ${LITERAL}`, 4);
		inner.push({ type: "done", reason: "stop", message: raw });

		const masked = obfuscator.obfuscate(`retried ${LITERAL}`);
		const events = await collected;
		expect(events.find(event => event.type === "thinking_end")).toMatchObject({ content: "" });
		expect(
			deltasOf(events, "text_delta")
				.map(event => event.delta)
				.join(""),
		).toBe(masked);
		expect(await stream.result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: masked }] });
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
		expect(
			deltasOf(events, "text_delta")
				.map(event => event.delta)
				.join(""),
		).toBe(expected);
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
			type: "cursorHistory",
			wireRoute: "test-route",
			digest: "replay-digest",
			records: [
				JSON.stringify({
					role: "assistant",
					content: [{ type: "reasoning", text: thinking.thinking, providerOptions: { signature: LITERAL } }],
				}),
			],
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

	it("does not reparse settled reasoning signatures for every subsequent text delta", async () => {
		const { raw, obfuscator, inner, stream } = fixture();
		const signatures = Array.from({ length: 4 }, (_, i) =>
			JSON.stringify({ type: "reasoning", id: `rs_${i}`, summary: [], encrypted_content: `cipher-${i}` }),
		);
		const readable = JSON.stringify({
			reasoningDetails: [{ type: "reasoning.text", text: LITERAL }],
			field: "reasoning",
		});
		const spy = spyOn(reasoningSource, "parseReasoningDetailsSignature");
		try {
			inner.push({ type: "start", partial: raw });
			for (const signature of [...signatures, readable]) {
				const index = raw.content.push({ type: "thinking", thinking: "", thinkingSignature: signature }) - 1;
				inner.push({ type: "thinking_start", contentIndex: index, partial: snapshot(raw) });
				inner.push({ type: "thinking_end", contentIndex: index, content: "", partial: snapshot(raw) });
			}
			const text = `${"visible output ".repeat(20)}${LITERAL}`;
			pushBlockDeltas(inner, raw, "text", text, 16);
			inner.push({ type: "done", reason: "stop", message: raw });

			const events = await collect(stream);
			const result = await stream.result();
			expect(JSON.stringify(events)).not.toContain(JSON.stringify(LITERAL).slice(1, -1));
			expect(result.content.at(-1)).toMatchObject({ type: "text", text: obfuscator.obfuscate(text) });
			expect(
				result.content.filter(block => block.type === "thinking").map(block => block.thinkingSignature),
			).toEqual([...signatures, "reasoning"]);
			// Prove the spy observes the projector even if opaque signatures need no parsing.
			expect(spy).toHaveBeenCalledWith(readable);
			// Allow a parse for each streamed block and another for its distinct final copy.
			const parses = spy.mock.calls.filter(([value]) => value !== undefined && signatures.includes(value));
			expect(parses.length).toBeLessThanOrEqual(signatures.length * 2);
		} finally {
			spy.mockRestore();
		}
	});

	it("rechecks a replaced signature and redacts its details when a secret is registered later", () => {
		const { raw, obfuscator } = fixture();
		const block: ThinkingContent = { type: "thinking", thinking: "", thinkingSignature: '{"encrypted_content":"x"}' };
		raw.content.push(block);
		maskAssistantMessage(obfuscator, raw);

		const late = "synthetic-late-credential";
		// Escape the key so a raw substring check would miss the reasoningDetails that JSON parsing reveals.
		const signature = JSON.stringify({
			reasoningDetails: [{ type: "reasoning.text", text: late }],
			field: "reasoning",
		}).replace("reasoningDetails", "reasoning\\u0044etails");
		block.thinkingSignature = signature;
		expect(maskAssistantMessage(obfuscator, raw).content[0]).toMatchObject({ thinkingSignature: signature });
		obfuscator.registerNamedSecret("late", late);
		expect(maskAssistantMessage(obfuscator, raw).content[0]).toMatchObject({ thinkingSignature: "reasoning" });
		expect(block.thinkingSignature).toBe(signature);
	});

	it.each([
		["an opaque signature", "signed-reasoning"],
		[
			"a reasoning_details envelope",
			JSON.stringify({
				reasoningDetails: [{ type: "reasoning.text", text: "Check $$SEC1$$", signature: "signed-reasoning" }],
			}),
		],
	])("keeps aliased thinking under %s and still streams its whole text", async (_kind, thinkingSignature) => {
		const { raw, inner, stream } = fixture({ canonicalize: canonicalizeAlias });
		const thinking = "Check $$SEC1$$ against the server before running the final command.";
		const block: Extract<AssistantMessage["content"][number], { type: "thinking" }> = {
			type: "thinking",
			thinking: "",
		};
		inner.push({ type: "start", partial: raw });
		raw.content.push(block);
		inner.push({ type: "thinking_start", contentIndex: 0, partial: raw });
		for (const delta of [thinking.slice(0, 40), thinking.slice(40)]) {
			block.thinking += delta;
			inner.push({ type: "thinking_delta", contentIndex: 0, delta, partial: snapshot(raw) });
		}
		block.thinkingSignature = thinkingSignature;
		inner.push({ type: "thinking_end", contentIndex: 0, content: thinking, partial: raw });
		inner.push({ type: "done", reason: "stop", message: raw });

		const deltas = deltasOf(await collect(stream), "thinking_delta");
		expect(deltas.length).toBeGreaterThan(1);
		expect(deltas.map(event => event.delta).join("")).toBe(canonicalizeAlias(thinking));
		expect((await stream.result()).content).toMatchObject([{ type: "thinking", thinking, thinkingSignature }]);
	});

	it("drops the signature when aliased thinking also holds a plaintext secret", async () => {
		const { raw, inner, stream } = fixture({ canonicalize: canonicalizeAlias });
		raw.content.push({ type: "thinking", thinking: `$$SEC1$$ is ${LITERAL}`, thinkingSignature: "signed" });
		inner.push({ type: "done", reason: "stop", message: raw });

		const [block] = (await stream.result()).content;
		expect(JSON.stringify(block)).not.toContain(JSON.stringify(LITERAL).slice(1, -1));
		expect(block).toMatchObject({ type: "thinking", thinkingSignature: undefined });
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

	it.each([
		["a coded 403", new ProviderHttpError("403 Access denied", 403, { code: "permission_error" })],
		["a status-less message", new Error("permission_error")],
	])("keeps %s from becoming an Anthropic account denial after stream redaction", async (_kind, error) => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: LITERAL }], "Q".repeat(43));
		const inner = new AssistantMessageEventStream();
		const stream = obfuscateProviderStream(obfuscator, inner, undefined, "openai");
		inner.fail(error);
		const projected = await stream.result().catch((error: unknown) => error);
		expect(projected).toBeInstanceOf(Error);
		expect(isAccountPolicyError(projected, "openai-responses", "openai")).toBe(false);
	});
});

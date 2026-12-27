import { describe, expect, it } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { assistantMessage, messageTexts, sonnet, useSessionHarness, userMessage } from "../helpers/agent-session-8";
import { emptyUsage } from "../helpers/retry-fallback-harness";

const harness = useSessionHarness();
const WINDOW = 200_000;
const model = buildModel({ ...sonnet(), contextWindow: WINDOW });
const OVERFLOW = `400 {"type":"error","error":{"message":"prompt is too long: 205000 tokens > ${WINDOW} maximum"}}`;

/** Test counts are bytes/4, so this is about `tokens` tokens. */
const filler = (tokens: number) => "word".repeat(tokens);

/** A settled reply without a usage report, so its size is counted rather than trusted. */
const reply = (text: string): AssistantMessage => ({ ...assistantMessage(text), usage: emptyUsage() });

/** What the provider reads of each message. */
const sent = (messages: readonly Message[]) => JSON.stringify(messages.map(({ role, content }) => ({ role, content })));

/**
 * Answers "ok", except requests refused as too long: the first `overflows` and any over `maxTokens`.
 * `partial` is streamed before each refusal.
 */
function provider({ overflows = 0, maxTokens = Infinity, partial = "" } = {}) {
	const contexts: Context[] = [];
	const sideStreamFn: StreamFn = (_model, context) => {
		contexts.push(context);
		const refused = contexts.length <= overflows || requestTokens(context) > maxTokens;
		const message: AssistantMessage = {
			...reply(refused ? "" : "ok"),
			...(refused ? { stopReason: "error", errorMessage: OVERFLOW } : {}),
		};
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			if (refused) {
				if (partial) stream.push({ type: "text_delta", contentIndex: 0, delta: partial, partial: message });
				stream.push({ type: "error", reason: "error", error: message });
			} else {
				stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			}
		});
		return stream;
	};
	return { contexts, sideStreamFn };
}

/** One earlier side question that read a file of about `tokens` tokens. */
function sideTurn(index: number, tokens: number): Message[] {
	const id = `side-${index}`;
	return [
		userMessage(`question ${index}`),
		{
			...reply(""),
			content: [{ type: "toolCall", id, name: "read", arguments: { path: "a" } }],
			stopReason: "toolUse",
		},
		toolResult(id, tokens),
		reply(`answer ${index}`),
	];
}

function toolResult(toolCallId: string, tokens: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text: filler(tokens) }],
		isError: false,
		timestamp: Date.now(),
	};
}

const requestTokens = (context: Context) => messageTexts(context.messages).join("").length / 4;

/** Every tool result still follows the call it answers. */
function expectPairedCalls(context: Context): void {
	const calls = new Set<string>();
	for (const message of context.messages) {
		if (message.role === "assistant")
			for (const block of message.content) if (block.type === "toolCall") calls.add(block.id);
		if (message.role === "toolResult") expect(calls.has(message.toolCallId)).toBe(true);
	}
}

describe("side request size", () => {
	it("drops old side lookups before main's history, and keeps the newest turns and the question", async () => {
		const { contexts, sideStreamFn } = provider();
		const main = [userMessage("main task"), reply(filler(20_000))];
		const { session } = harness.create({
			model,
			messages: main,
			settings: { "compaction.thresholdTokens": 80_000 },
			config: { sideStreamFn },
		});
		const history = Array.from({ length: 30 }, (_, index) => sideTurn(index, 10_000)).flat();

		await session.runEphemeralTurn({ promptText: "newest question", history, conversationKey: "topic" });

		const texts = messageTexts(contexts[0]!.messages);
		expect(requestTokens(contexts[0]!)).toBeLessThan(80_000);
		expect(texts.slice(0, 2)).toEqual(["main task", filler(20_000)]);
		expect(texts.at(-1)).toBe("newest question");
		for (const index of [26, 27, 28, 29]) {
			expect(texts).toContain(`question ${index}`);
			expect(texts).toContain(`answer ${index}`);
		}
		expectPairedCalls(contexts[0]!);
	});

	it("cuts main's own history from its oldest turns when that alone passes the window", async () => {
		const { contexts, sideStreamFn } = provider();
		const main = Array.from({ length: 30 }, (_, index) => [
			userMessage(`main ${index}`),
			reply(filler(10_000)),
		]).flat();
		const { session } = harness.create({ model, messages: main, config: { sideStreamFn } });

		await session.runEphemeralTurn({ promptText: "newest question" });

		const texts = messageTexts(contexts[0]!.messages);
		expect(requestTokens(contexts[0]!)).toBeLessThan(WINDOW);
		expect(texts).not.toContain("main 0");
		expect(texts).toContain("main 29");
		expect(texts.at(-1)).toBe("newest question");
	});

	it("drops the oldest of the newest side turns before main's history when their text alone passes the window", async () => {
		const main = [userMessage("main task"), reply(filler(10_000))];
		const small = buildModel({ ...sonnet(), contextWindow: 100_000 });
		const ask = async (turnTokens: number, maxTokens: number) => {
			const history = [0, 1, 2, 3].flatMap(index => [userMessage(`question ${index}`), reply(filler(turnTokens))]);
			const { contexts, sideStreamFn } = provider({ maxTokens });
			const { session } = harness.create({ model: small, messages: main, config: { sideStreamFn } });
			const { replyText } = await session.runEphemeralTurn({
				promptText: "newest question",
				history,
				conversationKey: "topic",
			});
			expect(replyText).toBe("ok");
			const texts = messageTexts(contexts.at(-1)!.messages);
			expect(texts.slice(0, 2)).toEqual(["main task", filler(10_000)]);
			expect(texts).not.toContain("question 0");
			expect(texts).toContain("question 3");
			expect(texts.at(-1)).toBe("newest question");
			return contexts.length;
		};

		expect(await ask(30_000, 100_000)).toBe(1);
		// A provider that counts more than the estimate: the harder cut reaches those turns too.
		expect(await ask(20_000, 60_000)).toBe(2);
	});

	it("sends a conversation that fits unchanged, side lookups included", async () => {
		const { contexts, sideStreamFn } = provider();
		const main = [userMessage("main task"), reply("done")];
		const { session } = harness.create({ model, messages: main, config: { sideStreamFn } });
		const history = [...sideTurn(0, 5_000), ...sideTurn(1, 5_000)];

		await session.runEphemeralTurn({ promptText: "newest question", history, conversationKey: "topic" });

		const { messages } = contexts[0]!;
		expect(sent(messages.slice(0, 2))).toBe(sent(main));
		// Main's history, the side-channel reminder, the side history, the question.
		expect(sent(messages.slice(3, -1))).toBe(sent(history));
	});

	it("trims harder and asks again once when the provider still refuses the size", async () => {
		const history = Array.from({ length: 12 }, (_, index) => sideTurn(index, 8_000)).flat();
		const ask = (overflows: number) => {
			const { contexts, sideStreamFn } = provider({ overflows });
			const { session } = harness.create({ model, config: { sideStreamFn } });
			const turn = session.runEphemeralTurn({ promptText: "newest question", history, conversationKey: "topic" });
			return { contexts, turn };
		};

		const recovered = ask(1);
		expect((await recovered.turn).replyText).toBe("ok");
		expect(recovered.contexts).toHaveLength(2);
		expect(requestTokens(recovered.contexts[1]!)).toBeLessThan(requestTokens(recovered.contexts[0]!) * 0.7);
		expect(messageTexts(recovered.contexts[1]!.messages).at(-1)).toBe("newest question");

		const refused = ask(2);
		const error = await refused.turn.catch((reason: Error) => reason);
		expect(refused.contexts).toHaveLength(2);
		expect(error).toBeInstanceOf(Error);
		expect(String(error)).not.toContain("400");
		expect(String(error)).toContain("/compact");
	});

	it("never joins a refused attempt's text with the retry's answer", async () => {
		const { contexts, sideStreamFn } = provider({ overflows: 1, partial: "half an ans" });
		const { session } = harness.create({ model, config: { sideStreamFn } });
		expect((await session.runEphemeralTurn({ promptText: "question" })).replyText).toBe("ok");
		expect(contexts).toHaveLength(2);

		// Text the caller already has cannot be taken back: the turn fails instead of answering twice.
		const streamed = provider({ overflows: 1, partial: "half an ans" });
		const { session: streaming } = harness.create({ model, config: { sideStreamFn: streamed.sideStreamFn } });
		const deltas: string[] = [];
		const turn = streaming.runEphemeralTurn({
			promptText: "question",
			onTextDelta: delta => {
				deltas.push(delta);
			},
		});
		await expect(turn).rejects.toThrow("/compact");
		expect(streamed.contexts).toHaveLength(1);
		expect(deltas).toEqual(["half an ans"]);
	});
});

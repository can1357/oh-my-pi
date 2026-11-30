// A declining model's output must never reach the final turn, gateway client, or replay.
import { describe, expect, it } from "bun:test";
import { type AnthropicOptions, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { encodeStream } from "@oh-my-pi/pi-ai/providers/anthropic-messages-server";
import type { MessageParam } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { AssistantMessageEvent, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { type AnthropicEvent, textBlock, thinkingBlock, toolUseBlock, wholeBlock } from "./helpers/tai10-anthropic";
import { toolResult } from "./helpers/tai8";
import { testModel, userMessage } from "./helpers/uai7";

const model = testModel({
	id: "claude-fable-5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
});
const fallbackModel = "claude-opus-4-8";
const usage = { input_tokens: 10, output_tokens: 8, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const start = (id: string, serving = model.id) => ({ type: "message_start", message: { id, model: serving, usage } });
const end = (stop_reason = "end_turn") => [
	{ type: "message_delta", delta: { stop_reason }, usage },
	{ type: "message_stop" },
];
const handoffEvents = [
	start("msg_turn"),
	...thinkingBlock(0, "primary plan", "sig-primary"),
	...wholeBlock(1, { type: "redacted_thinking", data: "opaque-primary" }),
	...textBlock(2, "Let me look."),
	...toolUseBlock(3, "toolu_declined", "read", '{"path":"a.txt"}'),
	...wholeBlock(4, {
		type: "fallback",
		from: { model: model.id },
		to: { model: fallbackModel },
		trigger: { type: "refusal", category: "cyber" },
	}),
	...thinkingBlock(5, "fallback plan", "sig-fallback"),
	...textBlock(6, "Checking the notes."),
];
const servedTurnEvents = [
	...handoffEvents,
	...toolUseBlock(7, "toolu_served", "read", '{"path":"notes.txt"}'),
	...end("tool_use"),
];
const plainTurnEvents = [start("msg_next"), ...end()];

function scriptedAnthropic(turns: AnthropicEvent[][]) {
	const requests: Array<{ messages: MessageParam[] }> = [];
	let served = 0;
	const fetch: FetchImpl = async () => {
		const events = turns[Math.min(served++, turns.length - 1)]!;
		const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream", "request-id": "req_mock" },
		});
	};
	const options: AnthropicOptions = {
		apiKey: "sk-ant-test",
		thinkingEnabled: true,
		fetch,
		onPayload: payload => {
			requests.push(structuredClone(payload) as { messages: MessageParam[] });
			return undefined;
		},
	};
	return { options, requests };
}

const user = userMessage("Read a.txt");
const fallbacks = [{ model: fallbackModel }];

async function collect(options: AnthropicOptions) {
	const stream = streamAnthropic(model, { messages: [user] }, options);
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { events, message: await stream.result() };
}

function toolCallIds(events: AssistantMessageEvent[]): string[] {
	return events.flatMap(event => {
		if (event.type !== "toolcall_start" && event.type !== "toolcall_delta" && event.type !== "toolcall_end")
			return [];
		const block = event.partial.content[event.contentIndex];
		return block?.type === "toolCall" ? [block.id] : [];
	});
}

describe("server-side fallback handoff", () => {
	it("keeps the serving model's output and only emits serving tool-call events once the turn ends", async () => {
		const { options } = scriptedAnthropic([servedTurnEvents]);
		const { message, events } = await collect({ ...options, fallbacks });
		expect(message.stopReason).toBe("toolUse");
		expect(message.content.map(block => block.type)).toEqual(["text", "fallback", "thinking", "text", "toolCall"]);
		expect(message.content[2]).toMatchObject({ thinking: "fallback plan", thinkingSignature: "sig-fallback" });
		expect(message.content[4]).toMatchObject({ id: "toolu_served", arguments: { path: "notes.txt" } });

		const ids = toolCallIds(events);
		expect(new Set(ids)).toEqual(new Set(["toolu_served"]));
		const firstToolEvent = events.findIndex(event => event.type.startsWith("toolcall_"));
		expect(events.slice(firstToolEvent).some(event => event.type.startsWith("text_"))).toBe(false);
		const end = events.find(event => event.type === "toolcall_end");
		expect(end?.type === "toolcall_end" && end.toolCall).toMatchObject({ id: "toolu_served" });
	});

	it("streams tool-call events as they arrive when the request does not opt into fallbacks", async () => {
		const { options } = scriptedAnthropic([servedTurnEvents]);
		const { events } = await collect(options);

		const declinedStart = events.findIndex(
			event => event.type === "toolcall_start" && toolCallIds([event])[0] === "toolu_declined",
		);
		const laterText = events.findIndex((event, index) => index > declinedStart && event.type === "text_start");
		expect(declinedStart).toBeGreaterThan(-1);
		expect(laterText).toBeGreaterThan(declinedStart);
	});

	it("drops the declining model's tool call when the stream breaks after the handoff", async () => {
		const { options } = scriptedAnthropic([handoffEvents]);
		const { events, message } = await collect({ ...options, fallbacks });

		expect(message.stopReason).toBe("error");
		expect(message.content.some(block => block.type === "toolCall")).toBe(false);
		expect(toolCallIds(events)).toEqual([]);
	});

	it("never forwards the declined call to a gateway client", async () => {
		const { options } = scriptedAnthropic([servedTurnEvents]);
		const sse = await new Response(
			encodeStream(streamAnthropic(model, { messages: [user] }, { ...options, fallbacks }), "claude-fable-5"),
		).text();

		expect(sse).toContain("toolu_served");
		expect(sse).not.toContain("toolu_declined");
	});

	// Fable receives no part of the fallback model's thinking, whichever model
	// the stored turn names: opted in, the turn names the served fallback model;
	// opted out, it keeps the requested Fable, though Opus wrote its thinking.
	it.each([
		{
			label: "with the boundary when the request opts in",
			withFallbacks: true,
			expected: ["text", "fallback", "text", "tool_use"],
		},
		{
			label: "without the boundary when it does not",
			withFallbacks: false,
			expected: ["text", "text", "tool_use"],
		},
	])("replays only the retained output $label", async ({ withFallbacks, expected }) => {
		const { options, requests } = scriptedAnthropic([servedTurnEvents, plainTurnEvents]);
		const requestOptions = withFallbacks ? { ...options, fallbacks } : options;
		const turn = await streamAnthropic(model, { messages: [user] }, requestOptions).result();
		const result = toolResult("toolu_served", "notes", { toolName: "read" });
		await streamAnthropic(model, { messages: [user, turn, result] }, requestOptions).result();

		const replayed = requests[1]?.messages.find(message => message.role === "assistant")?.content;
		if (!Array.isArray(replayed)) throw new Error("expected the handoff turn on the wire");
		expect(replayed.map(block => block.type)).toEqual([...expected]);
		expect(JSON.stringify(replayed)).not.toContain("sig-fallback");
		expect(JSON.stringify(replayed)).not.toContain("fallback plan");
		expect(JSON.stringify(replayed)).not.toContain("toolu_declined");
	});

	it("streams tool-call events at their own blocks on a fallback-credit continuation", async () => {
		const creditTurn = [
			start("msg_credit", fallbackModel),
			...textBlock(0, "Reading it."),
			...toolUseBlock(1, "toolu_credit", "read", '{"path":"a.txt"}'),
			...end("tool_use"),
		];
		const { options } = scriptedAnthropic([creditTurn]);
		const stream = streamAnthropic(
			model,
			{ messages: [user] },
			{
				...options,
				fallbacks,
				fallbackCreditRedemption: {
					token: "fct_credit",
					prefillClaim: true,
					params: {
						model: "claude-fable-5",
						messages: [{ role: "user", content: "Read a.txt" }],
						max_tokens: 1024,
						stream: true,
						fallbacks,
					},
					betas: ["fallback-credit-2026-06-01"],
					expiresAt: Date.now() + 60_000,
					refusedContent: [
						{ type: "thinking", thinking: "primary plan", thinkingSignature: "sig-primary" },
						{ type: "text", text: "Partial " },
					],
				},
			},
		);

		// Resolve each event's block when it is consumed, as the agent loop does.
		const ids: string[] = [];
		for await (const event of stream) ids.push(...toolCallIds([event]));
		const toolEventCount = ids.length;
		expect(toolEventCount).toBeGreaterThan(0);
		expect(ids).toEqual(Array(toolEventCount).fill("toolu_credit"));
	});
});

import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { streamGoogleVertex } from "@oh-my-pi/pi-ai/providers/google-vertex";
import type { AssistantMessageEvent, Context } from "@oh-my-pi/pi-ai/types";
import { geminiModel, userMessage } from "./helpers/uai7";

// A Gemini turn that finishes with `finishReason: STOP` but carries only an empty text part —
// the well-known "empty response" failure. Delivered as-is, the agent receives a blank message
// and silently halts, so the provider must retry instead of surfacing it.

function sse(...chunks: unknown[]): Response {
	const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function candidate(parts: unknown[], finishReason?: string) {
	return { candidates: [{ content: { parts }, finishReason }] };
}

function genaiChunk(text: string, finishReason = "STOP") {
	return {
		...candidate([{ text }], finishReason),
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: text ? 5 : 0, totalTokenCount: 15 },
	};
}

async function drain(stream: AsyncIterable<AssistantMessageEvent>) {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { events, starts: events.filter(e => e.type === "start").length };
}

function textOf(message: { content: Array<{ type: string; text?: string }> }): string {
	return message.content
		.filter(b => b.type === "text")
		.map(b => b.text ?? "")
		.join("");
}

const context: Context = { messages: [userMessage("hi", 1)] };

const genai = geminiModel("google-generative-ai", { baseUrl: "", reasoning: true });
const vertex = geminiModel("google-vertex", { provider: "google", reasoning: true });

function startGoogle(chunks: unknown[], acceptEmptyResponse = false) {
	let calls = 0;
	const stream = streamGoogle(genai, context, {
		apiKey: "k",
		acceptEmptyResponse,
		fetch: async () => sse(chunks[Math.min(calls++, chunks.length - 1)]),
	});
	return { stream, calls: () => calls };
}

function startVertex(...chunks: unknown[]) {
	return streamGoogleVertex(vertex, context, {
		project: "project",
		location: "location",
		fetch: async input => {
			const url = input instanceof Request ? input.url : input.toString();
			if (url.includes("oauth2.googleapis.com/token") || url.includes("metadata.google.internal")) {
				return Response.json({ access_token: "token", expires_in: 3600 });
			}
			return sse(...chunks);
		},
	});
}

describe("Google empty-response retry (public + Vertex path)", () => {
	it("retries a STOP-with-empty-text response and delivers the real follow-up content", async () => {
		const { stream, calls } = startGoogle([genaiChunk(""), genaiChunk("Hello!")]);
		const { starts } = await drain(stream);
		const result = await stream.result();
		expect(calls()).toBe(2);
		expect(starts).toBe(1); // exactly one start across the retry — no duplicate partials
		expect(result.stopReason).toBe("stop");
		expect(textOf(result)).toBe("Hello!");
	});

	it("surfaces an error after exhausting retries when every attempt is empty", async () => {
		const { stream, calls } = startGoogle([genaiChunk("")]);
		const result = await stream.result();
		expect(calls()).toBe(3);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("empty response");
	});

	it("ends a MALFORMED_RESPONSE finish as a transient error that keeps the turn's usage", async () => {
		const { stream } = startGoogle([genaiChunk("Partial", "MALFORMED_RESPONSE")]);
		const result = await stream.result();

		expect(result.stopReason).toBe("error");
		expect(result.usage.input).toBe(10);
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
	});

	it("accepts an empty STOP when silence is a valid caller result", async () => {
		const { stream, calls } = startGoogle([genaiChunk("")], true);
		const result = await stream.result();
		expect(calls()).toBe(1);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
	});

	it("filters out empty text parts at stream end but preserves terminal thought signatures", async () => {
		const stream = startVertex(
			candidate([{ text: "Hello" }]),
			candidate([{ text: "", thoughtSignature: "terminal-sig" }], "STOP"),
		);
		const { events } = await drain(stream);
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(result.content).toHaveLength(1);
		expect(result.content[0]).toEqual({
			type: "text",
			text: "Hello",
			textSignature: "terminal-sig",
		});

		const textStartEvents = events.filter(e => e.type === "text_start");
		expect(textStartEvents).toHaveLength(1);
		expect(textStartEvents[0].contentIndex).toBe(0);

		const textDeltaEvents = events.filter(e => e.type === "text_delta");
		expect(textDeltaEvents).toHaveLength(1);
		expect(textDeltaEvents[0].delta).toBe("Hello");

		const textEndEvents = events.filter(e => e.type === "text_end");
		expect(textEndEvents).toHaveLength(1);
		expect(textEndEvents[0].content).toBe("Hello");
	});

	it("does not coalesce function-call thought signatures into the preceding Vertex text block", async () => {
		const stream = startVertex(
			candidate([{ text: "Hello" }]),
			candidate(
				[
					{
						functionCall: { name: "lookup", args: { q: "x" }, id: "call_1" },
						thoughtSignature: "function-call-sig",
					},
				],
				"STOP",
			),
		);
		const result = await stream.result();

		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toHaveLength(2);
		expect(result.content[0]).toEqual({ type: "text", text: "Hello" });
		expect(result.content[1]).toMatchObject({
			type: "toolCall",
			id: "call_1",
			name: "lookup",
			arguments: { q: "x" },
			thoughtSignature: "function-call-sig",
		});
	});
});

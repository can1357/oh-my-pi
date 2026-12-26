import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessageEvent, Context, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";
import { isRetryableError } from "@oh-my-pi/pi-utils";
import { geminiModel, userMessage } from "./helpers/uai7";
import { completionsModel, deltaStream, userContext } from "./helpers/tai8";

const CF_524_HTML = [
	"<!DOCTYPE html>",
	"<html>",
	"<head>",
	"<title>api.example.com | 524: A timeout occurred</title>",
	"<style>body{font-family:sans-serif;background:#fff;margin:0}</style>",
	"</head>",
	"<body>",
	"<script>window.__cf_beacon = { token: 'abc' };</script>",
	"<h1>A timeout occurred</h1>",
	"</body>",
	"</html>",
].join("\n");

function googleSse(...chunks: unknown[]): Response {
	const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function googleChunk(text: string, finishReason = "STOP") {
	return {
		candidates: [{ content: { parts: [{ text }] }, finishReason }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: text ? 5 : 0, totalTokenCount: 15 },
	};
}

function makeFetch(handler: (callIndex: number) => Promise<Response> | Response): FetchImpl & { calls: () => number } {
	let count = 0;
	const fn = async () => handler(count++);
	return Object.assign(fn, {
		preconnect: globalThis.fetch.preconnect,
		calls: () => count,
	});
}

async function drain(stream: AsyncIterable<AssistantMessageEvent>) {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { events, starts: events.filter(event => event.type === "start").length };
}

function textOf(message: { content: Array<{ type: string; text?: string }> }): string {
	return message.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("");
}

const googleModel = geminiModel("google-generative-ai", { baseUrl: "", reasoning: true });
const googleContext: Context = { messages: [userMessage("hi", 1)] };
const openaiModel = completionsModel({
	id: "gpt-test",
	provider: "openai",
	baseUrl: "https://api.openai.test/v1",
});
const noWait = async () => {};

describe("HTTP 524, HTML error stripping, MALFORMED_RESPONSE, and ECONNRESET handling", () => {
	it("retries Cloudflare 524 HTML pages in streamGoogle and recovers on attempt 2", async () => {
		const fetch = makeFetch(index => {
			if (index === 0) {
				return new Response(CF_524_HTML, { status: 524, headers: { "content-type": "text/html; charset=utf-8" } });
			}
			return googleSse(googleChunk("Recovered after 524"));
		});

		const stream = streamGoogle(googleModel, googleContext, {
			apiKey: "k",
			fetch,
			providerRetryWait: noWait,
		});
		const { starts } = await drain(stream);
		const result = await stream.result();

		expect(fetch.calls()).toBe(2);
		expect(starts).toBe(1);
		expect(result.stopReason).toBe("stop");
		expect(textOf(result)).toBe("Recovered after 524");
	});

	it("strips HTML boilerplate and surfaces Flag.Transient when 524 HTML retries exhaust", async () => {
		const fetch = makeFetch(
			() => new Response(CF_524_HTML, { status: 524, headers: { "content-type": "text/html; charset=utf-8" } }),
		);

		const result = await streamGoogle(googleModel, googleContext, {
			apiKey: "k",
			fetch,
			providerRetryWait: noWait,
		}).result();

		expect(fetch.calls()).toBe(2);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(524);
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
		expect(result.errorMessage).toContain("api.example.com | 524: A timeout occurred");
		expect(result.errorMessage).not.toContain("<!DOCTYPE html>");
		expect(result.errorMessage).not.toContain("<style>");
		expect(result.errorMessage).not.toContain("<script>");
	});

	it("does not replay Google 524 with x-should-retry: false or 429 rate-limit responses", async () => {
		const fetch = makeFetch(
			() =>
				new Response(CF_524_HTML, {
					status: 524,
					headers: { "content-type": "text/html", "x-should-retry": "false" },
				}),
		);

		const result = await streamGoogle(googleModel, googleContext, {
			apiKey: "k",
			fetch,
			providerRetryWait: noWait,
		}).result();

		expect(fetch.calls()).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(524);

		const fetch429 = makeFetch(() => new Response("rate limited", { status: 429 }));
		const result429 = await streamGoogle(googleModel, googleContext, {
			apiKey: "k",
			fetch: fetch429,
			providerRetryWait: noWait,
		}).result();
		expect(fetch429.calls()).toBe(1);
		expect(result429.errorStatus).toBe(429);
	});

	it("replays a Google 503 once, then leaves backoff to the agent retry loop", async () => {
		const fetch = makeFetch(() => new Response("overloaded", { status: 503 }));
		const result = await streamGoogle(googleModel, googleContext, {
			apiKey: "k",
			fetch,
			providerRetryWait: noWait,
		}).result();

		expect(fetch.calls()).toBe(2);
		expect(result.errorStatus).toBe(503);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
	});

	it("strips mismatched closing tags inside script/style blocks and honors RetriesExhausted veto", () => {
		const trickyHtml =
			"<!DOCTYPE html><body><script>const x = '</style>'; leak();</script><p>Gateway timeout</p></body>";
		expect(AIError.summarizeHtmlErrorBody(trickyHtml, 524, "text/html")).toBe("Gateway timeout");
		// A capture cap can cut the body inside a script block: the tail stays noise, not summary text.
		const truncatedHtml = "<!DOCTYPE html><body><p>Gateway timeout</p><script>window.__cf_beacon = { token";
		expect(AIError.summarizeHtmlErrorBody(truncatedHtml, 524, "text/html")).toBe("Gateway timeout");

		const exhaustedErr = Object.assign(new Error("socket dropped"), {
			code: "ECONNRESET",
			errorId: AIError.create(AIError.Flag.Transient, AIError.Flag.RetriesExhausted),
		});
		expect(AIError.isProviderRetryableError(exhaustedErr)).toBe(false);
	});

	it("strips HTML boilerplate in OpenAI and Anthropic HTTP error capture while preserving JSON errors", async () => {
		const openaiHtml = await captureOpenAIHttpError(
			new Response(CF_524_HTML, { status: 524, headers: { "content-type": "text/html" } }),
		);
		expect(openaiHtml.message).toContain("524 api.example.com | 524: A timeout occurred");
		expect(openaiHtml.message).not.toContain("<!DOCTYPE html>");
		expect(openaiHtml.message).not.toContain("<style>");

		const anthropicHtml = await AIError.AnthropicApiError.fromResponse(
			new Response(CF_524_HTML, { status: 502, headers: { "content-type": "text/html" } }),
		);
		expect(anthropicHtml.message).toBe("502 api.example.com | 524: A timeout occurred");

		const anthropicJson = await AIError.AnthropicApiError.fromResponse(
			Response.json({ error: { type: "overloaded_error", message: "Overloaded" } }, { status: 529 }),
		);
		expect(anthropicJson.code).toBe("overloaded_error");
		expect(anthropicJson.message).toContain("Overloaded");
	});

	it("classifies Google API error (524) text as status 524 and Flag.Transient", () => {
		const id = AIError.classify(new Error("Google API error (524): A timeout occurred"), "google-generative-ai");
		expect(AIError.status({ message: "Google API error (524): A timeout occurred" })).toBe(524);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
	});

	it("retries pre-output Gemini MALFORMED_RESPONSE and recovers on attempt 2", async () => {
		const fetch = makeFetch(index =>
			index === 0 ? googleSse(googleChunk("", "MALFORMED_RESPONSE")) : googleSse(googleChunk("Clean reply")),
		);

		const stream = streamGoogle(googleModel, googleContext, {
			apiKey: "k",
			fetch,
			providerRetryWait: noWait,
		});
		const { starts } = await drain(stream);
		const result = await stream.result();

		expect(fetch.calls()).toBe(2);
		expect(starts).toBe(1);
		expect(result.stopReason).toBe("stop");
		expect(textOf(result)).toBe("Clean reply");
	});

	it("exhausts retries on repeated pre-output MALFORMED_RESPONSE and treats it as provider-retryable", async () => {
		expect(
			AIError.isProviderRetryableError(new Error("Generation failed with finish reason: MALFORMED_RESPONSE")),
		).toBe(true);

		const fetch = makeFetch(() => googleSse(googleChunk("", "MALFORMED_RESPONSE")));
		const result = await streamGoogle(googleModel, googleContext, {
			apiKey: "k",
			fetch,
			providerRetryWait: noWait,
		}).result();

		expect(fetch.calls()).toBe(2);
		expect(result.stopReason).toBe("error");
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
	});

	it("retries code-only ECONNRESET fetch failures in streamGoogle and surfaces Flag.Transient on exhaustion", async () => {
		const resetError = () => Object.assign(new Error("socket dropped"), { code: "ECONNRESET" });
		const recoveringFetch = makeFetch(index => {
			if (index === 0) throw resetError();
			return googleSse(googleChunk("After reset"));
		});

		const recovered = await streamGoogle(googleModel, googleContext, {
			apiKey: "k",
			fetch: recoveringFetch,
			providerRetryWait: noWait,
		}).result();
		expect(recoveringFetch.calls()).toBe(2);
		expect(recovered.stopReason).toBe("stop");
		expect(textOf(recovered)).toBe("After reset");

		const failingFetch = makeFetch(() => {
			throw resetError();
		});
		const exhausted = await streamGoogle(googleModel, googleContext, {
			apiKey: "k",
			fetch: failingFetch,
			providerRetryWait: noWait,
		}).result();
		expect(failingFetch.calls()).toBe(2);
		expect(exhausted.stopReason).toBe("error");
		expect(AIError.is(exhausted.errorId, AIError.Flag.Transient)).toBe(true);
	});

	it("retries mid-stream pre-output ECONNRESET in streamGoogle and streamOpenAICompletions", async () => {
		const errorStreamResponse = () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.error(Object.assign(new Error("Connection reset by peer"), { code: "ECONNRESET" }));
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);

		const googleFetch = makeFetch(index =>
			index === 0 ? errorStreamResponse() : googleSse(googleChunk("Recovered stream")),
		);
		const googleResult = await streamGoogle(googleModel, googleContext, {
			apiKey: "k",
			fetch: googleFetch,
			providerRetryWait: noWait,
		}).result();
		expect(googleFetch.calls()).toBe(2);
		expect(googleResult.stopReason).toBe("stop");
		expect(textOf(googleResult)).toBe("Recovered stream");

		const openaiFetch = makeFetch(index =>
			index === 0 ? errorStreamResponse() : deltaStream([{ content: "Recovered OpenAI" }]),
		);
		const openaiResult = await streamOpenAICompletions(openaiModel, userContext(), {
			apiKey: "k",
			fetch: openaiFetch,
			providerRetryWait: noWait,
		}).result();
		expect(openaiFetch.calls()).toBe(2);
		expect(openaiResult.stopReason).toBe("stop");
		expect(textOf(openaiResult)).toBe("Recovered OpenAI");
	});

	it("treats code-only ECONNRESET and Connection reset by peer as retryable in fetch-retry unless status is 4xx", () => {
		expect(isRetryableError(Object.assign(new Error("socket dropped"), { code: "ECONNRESET" }))).toBe(true);
		expect(isRetryableError(new Error("Connection reset by peer"))).toBe(true);
		expect(isRetryableError(Object.assign(new Error("Connection reset by peer"), { status: 400 }))).toBe(false);
		expect(isRetryableError(Object.assign(new Error("tls record failure"), { code: "EPROTO" }))).toBe(true);
	});
});

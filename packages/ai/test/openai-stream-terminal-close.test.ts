import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { mockFetch } from "./helpers/fetch-mock";
import { userContext, gpt4oMini, chunk, deltaChunk } from "./helpers/tai8";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const responsesModel = getBundledModel<"openai-responses">("openai", "gpt-5-mini");
const context = userContext("Say hello");
const update = deltaChunk({ role: "assistant", content: "Hello" });
const stop = deltaChunk({}, "stop");
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const trailingUsage = chunk({ choices: [], usage });

function runCompletions(fetch: FetchImpl) {
	return streamOpenAICompletions(gpt4oMini, context, { apiKey: "test-key", fetch }).result();
}

/** SSE response that delivers `events` and then holds the connection open forever. */
function createNeverClosingSseResponse(events: unknown[]): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const event of events) {
				const data = typeof event === "string" ? event : JSON.stringify(event);
				controller.enqueue(encoder.encode(`data: ${data}\n\n`));
			}
			// Intentionally never controller.close(): the server keeps the
			// socket open after the terminal frame.
		},
	});
	return new Response(stream, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

const neverClosingFetch = (events: unknown[]) => mockFetch(() => createNeverClosingSseResponse(events));

describe("terminal frame without connection close", () => {
	it("openai-completions: resolves before a late [DONE] without cancelling the response", async () => {
		// Gateways record a request as client-cancelled when the body is torn
		// down before they relay `[DONE]`, even though the turn completed.
		const encoder = new TextEncoder();
		const frames = [update, stop, trailingUsage].map(event => encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
		const releaseDone = Promise.withResolvers<void>();
		const outcome = Promise.withResolvers<"done" | "cancelled">();
		let cancelled = false;
		// highWaterMark 0: `pull` runs only on client read demand, so `[DONE]` is
		// relayed only if the client keeps reading after the usage chunk.
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					const frame = frames.shift();
					if (frame) {
						controller.enqueue(frame);
						return;
					}
					await releaseDone.promise;
					if (cancelled) return;
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
					controller.close();
					outcome.resolve("done");
				},
				cancel() {
					cancelled = true;
					outcome.resolve("cancelled");
				},
			},
			{ highWaterMark: 0 },
		);
		const startedAt = Date.now();
		const result = await runCompletions(
			mockFetch(() => new Response(body, { headers: { "content-type": "text/event-stream" } })),
		);
		// Resolves before the 2.5s grace window, while [DONE] is still withheld.
		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
		expect(result.usage).toMatchObject({ input: 10, output: 5 });

		releaseDone.resolve();
		expect(await outcome.promise).toBe("done");
	}, 10_000);

	it("openai-completions: keeps reading a tail that outlasts the grace window instead of cancelling it", async () => {
		// A loaded server can send its usage chunk and `[DONE]` seconds after
		// `finish_reason`. The turn still resolves at the grace deadline, but the
		// response must stay open and be read through `[DONE]`: cancelling it
		// makes the server record a client disconnect without the turn's usage.
		const encoder = new TextEncoder();
		const frames = [update, stop].map(event => encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
		const releaseTail = Promise.withResolvers<void>();
		const outcome = Promise.withResolvers<"done" | "cancelled">();
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					const frame = frames.shift();
					if (frame) {
						controller.enqueue(frame);
						return;
					}
					await releaseTail.promise;
					if (cancelled) return;
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(trailingUsage)}\n\ndata: [DONE]\n\n`));
					controller.close();
					outcome.resolve("done");
				},
				cancel() {
					cancelled = true;
					outcome.resolve("cancelled");
				},
			},
			{ highWaterMark: 0 },
		);
		const result = await runCompletions(
			mockFetch(() => new Response(body, { headers: { "content-type": "text/event-stream" } })),
		);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);

		releaseTail.resolve();
		expect(await outcome.promise).toBe("done");
	}, 10_000);

	it.each([false, true])(
		"finishes completions with a late positive cache chunk=%s",
		async positiveCache => {
			const events = positiveCache
				? [
						{
							...deltaChunk({ role: "assistant", content: "Hello" }, "stop"),
							usage: { ...usage, prompt_tokens_details: { cached_tokens: 0 } },
						},
						chunk({ choices: [], usage: { ...usage, prompt_tokens_details: { cached_tokens: 4 } } }),
					]
				: [update, stop];
			const startedAt = Date.now();
			const result = await runCompletions(neverClosingFetch(events));
			expect(result.stopReason).toBe("stop");
			expect(result.errorMessage).toBeUndefined();
			expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
			if (positiveCache) {
				expect(result.usage).toMatchObject({ input: 6, cacheRead: 4, output: 5 });
				expect(Date.now() - startedAt).toBeLessThan(2_000);
			}
		},
		10_000,
	);

	it("openai-responses: breaks immediately on response.completed", async () => {
		const fetchMock = neverClosingFetch([
			{ type: "response.created", response: { id: "resp_terminal" } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			},
			{
				type: "response.content_part.added",
				output_index: 0,
				item_id: "msg_1",
				part: { type: "output_text", text: "", annotations: [] },
			},
			{ type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta: "Hello" },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello", annotations: [] }],
				},
			},
			{
				type: "response.completed",
				response: {
					id: "resp_terminal",
					status: "completed",
					usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
				},
			},
		]);

		const startedAt = Date.now();
		const result = await streamOpenAIResponses(responsesModel, context, {
			apiKey: "test-key",
			fetch: fetchMock,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toMatchObject([{ type: "text", text: "Hello" }]);
		expect(result.usage.input).toBe(10);
		expect(result.usage.output).toBe(5);
		expect(Date.now() - startedAt).toBeLessThan(2_000);
	}, 10_000);
});

import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, AssistantMessageEvent, StreamOptions } from "@oh-my-pi/pi-ai/types";
import { chunk, completionsModel, deltaChunk, recordingFetch, sseResponse, userContext } from "./helpers/tai8";

const model = completionsModel({
	id: "tensorfold-lru",
	provider: "tensorfold",
	baseUrl: "https://tensorfold.invalid/v1",
});

async function consume(
	frames: unknown[],
	onCacheHandle?: (handle: string, request: StreamOptions) => void,
	onSseEvent?: StreamOptions["onSseEvent"],
) {
	const stream = streamOpenAICompletions(model, userContext(), {
		apiKey: "tf-key",
		maxHttpAttempts: 1,
		onCacheHandle,
		onSseEvent,
		fetch: recordingFetch(() => sseResponse(frames)),
	});
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	const result: AssistantMessage = await stream.result();
	return { events, result };
}

describe("OpenAI-compatible metadata cache handle", () => {
	it("delivers an SSE cache_handle privately and leaves it out of events and raw SSE diagnostics", async () => {
		const handles: string[] = [];
		const rawEvents: Array<{ data: string; raw: string[] }> = [];
		let issuing: StreamOptions | undefined;
		const { events, result } = await consume(
			[
				chunk({
					cache_handle: "opaque-handle-secret",
					choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }],
				}),
				deltaChunk({}, "stop"),
			],
			(handle, request) => {
				handles.push(handle);
				issuing = request;
			},
			event => rawEvents.push({ data: event.data, raw: event.raw }),
		);
		expect(handles).toEqual(["opaque-handle-secret"]);
		expect(issuing).toMatchObject({ apiKey: "tf-key" });
		expect(JSON.stringify(events)).not.toContain("opaque-handle-secret");
		expect(JSON.stringify(result)).not.toContain("opaque-handle-secret");
		expect(JSON.stringify(rawEvents)).not.toContain("opaque-handle-secret");
		expect(result.stopReason).toBe("stop");
	});

	it("captures cache_handle from a non-streaming JSON Chat Completion reply", async () => {
		const handles: string[] = [];
		const stream = streamOpenAICompletions(model, userContext(), {
			apiKey: "tf-key",
			maxHttpAttempts: 1,
			onCacheHandle: handle => handles.push(handle),
			fetch: recordingFetch(
				() =>
					new Response(
						JSON.stringify({
							id: "completion-json",
							object: "chat.completion",
							choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
							cache_handle: "json-handle",
						}),
						{ headers: { "content-type": "application/json" } },
					),
			),
		});
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		const result = await stream.result();
		expect(handles).toEqual(["json-handle"]);
		expect(JSON.stringify(events)).not.toContain("json-handle");
		expect(JSON.stringify(result)).not.toContain("json-handle");
		expect(result.stopReason).toBe("stop");
	});

	it("forwards onCacheHandle through streamSimple option mapping", async () => {
		const handles: string[] = [];
		const stream = streamSimple(model, userContext(), {
			apiKey: "tf-key",
			maxHttpAttempts: 1,
			fetch: recordingFetch(() =>
				sseResponse([
					chunk({
						cache_handle: "mapped-handle",
						choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }],
					}),
					deltaChunk({}, "stop"),
				]),
			),
			onCacheHandle: handle => handles.push(handle),
		});
		for await (const _event of stream) {
			// consume
		}
		expect(handles).toEqual(["mapped-handle"]);
	});
	it("does not invoke the callback when the reply carries no handle", async () => {
		let calls = 0;
		await consume([deltaChunk({ role: "assistant", content: "hi" }), deltaChunk({}, "stop")], () => calls++);
		expect(calls).toBe(0);
	});

	it("redacts cache_handle from multiline SSE frames in raw diagnostics", async () => {
		const handles: string[] = [];
		const payload = JSON.stringify(
			{
				id: "chatcmpl-multiline",
				object: "chat.completion.chunk",
				created: 0,
				model: "test",
				cache_handle: "multiline-secret",
				choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }],
			},
			null,
			2,
		);
		const frames = `${payload
			.split("\n")
			.map(line => `data: ${line}`)
			.join("\n")}\n\ndata: ${JSON.stringify(deltaChunk({}, "stop"))}\n\ndata: [DONE]\n\n`;
		const rawEvents: Array<{ data: string; raw: string[] }> = [];
		const stream = streamOpenAICompletions(model, userContext(), {
			apiKey: "tf-key",
			maxHttpAttempts: 1,
			onCacheHandle: handle => handles.push(handle),
			onSseEvent: event => rawEvents.push({ data: event.data, raw: event.raw }),
			fetch: recordingFetch(() => new Response(frames, { headers: { "content-type": "text/event-stream" } })),
		});
		const result = await stream.result();
		expect(handles).toEqual(["multiline-secret"]);
		expect(JSON.stringify(rawEvents)).not.toContain("multiline-secret");
		expect(result.stopReason).toBe("stop");
	});

	it("bounds a stalled non-streaming JSON body with the first-event timeout", async () => {
		const stream = streamOpenAICompletions(model, userContext(), {
			apiKey: "tf-key",
			maxHttpAttempts: 1,
			streamFirstEventTimeoutMs: 25,
			fetch: async (_input, init) => {
				const body = new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"id":"partial"'));
					},
				});
				init?.signal?.addEventListener(
					"abort",
					() => {
						void body.cancel().catch(() => {});
					},
					{ once: true },
				);
				return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
			},
		});
		const result = await stream.result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("timed out while waiting for the first event");
	});
});

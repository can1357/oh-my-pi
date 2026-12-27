import { mock } from "bun:test";

/** One captured request: URL, lowercased headers, and the parsed JSON body. */
export interface CapturedRequest {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

/**
 * Mock fetch that records every request into `captured` (normalizing headers
 * to lowercase and decoding string/Uint8Array bodies) and replies with the
 * given SSE chunks. Chunks carrying a `type` ride named `event:` frames, as the
 * anthropic wire streams them; the rest use bare `data:` framing ended by
 * `[DONE]`.
 */
export function captureFetch(captured: CapturedRequest[], chunks: string[], responseHeaders?: Record<string, string>) {
	const frames = chunks.map(chunk => {
		const { type } = JSON.parse(chunk) as { type?: unknown };
		return typeof type === "string" ? `event: ${type}\ndata: ${chunk}` : `data: ${chunk}`;
	});
	if (!frames.some(frame => frame.startsWith("event:"))) frames.push("data: [DONE]");
	const body = `${frames.join("\n\n")}\n\n`;
	return mock(async (url: string | URL | Request, init?: RequestInit) => {
		const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
		const headers: Record<string, string> = {};
		for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = value;
		const rawBody = init?.body;
		const bodyText =
			typeof rawBody === "string"
				? rawBody
				: rawBody instanceof Uint8Array
					? new TextDecoder().decode(rawBody)
					: "{}";
		captured.push({
			url: typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url,
			headers,
			body: JSON.parse(bodyText || "{}") as Record<string, unknown>,
		});
		return new Response(body, {
			status: 200,
			headers: { "Content-Type": "text/event-stream", ...responseHeaders },
		});
	});
}

/** Chat-completions SSE chunks: a content delta plus a terminal usage chunk. */
export function completionsChunks(text: string, model: string): string[] {
	return [
		JSON.stringify({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 1,
			model,
			choices: [{ index: 0, delta: { role: "assistant", content: text } }],
		}),
		JSON.stringify({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 1,
			model,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
		}),
	];
}

/** Responses-wire SSE chunks: a text delta plus a completed response. */
export function responsesChunks(text: string): string[] {
	return [
		JSON.stringify({ type: "response.output_text.delta", delta: text }),
		JSON.stringify({
			type: "response.completed",
			response: { status: "completed", usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } },
		}),
	];
}

/** Anthropic messages SSE chunks for a single text turn. */
export function anthropicChunks(text: string): string[] {
	return [
		JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_t",
				type: "message",
				role: "assistant",
				model: "claude-sonnet-5",
				content: [],
				stop_reason: null,
				usage: { input_tokens: 7 },
			},
		}),
		JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
		JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
		JSON.stringify({ type: "content_block_stop", index: 0 }),
		JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }),
		JSON.stringify({ type: "message_stop" }),
	];
}

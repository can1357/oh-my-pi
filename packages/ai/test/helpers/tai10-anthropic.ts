import type { AnthropicMessagesClientLike, AnthropicRequestOptions } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { waitForDelayOrAbort } from "./index";

/** One Anthropic SSE event as the SDK yields it. */
export type AnthropicEvent = Record<string, unknown>;

export const anthropicSonnet: Model<"anthropic-messages"> = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

export const sayHiContext: Context = {
	messages: [{ role: "user", content: "Say hi", timestamp: Date.now() }],
};

export function messageStart(id = "msg_text_success"): AnthropicEvent {
	return { type: "message_start", message: { id, usage: { input_tokens: 12, output_tokens: 0 } } };
}

/** Terminal `message_delta` + `message_stop`. */
export function messageEnd(stopReason = "end_turn", delta: Record<string, unknown> = {}): AnthropicEvent[] {
	return [
		{
			type: "message_delta",
			delta: { stop_reason: stopReason, ...delta },
			usage: { input_tokens: 12, output_tokens: 4 },
		},
		{ type: "message_stop" },
	];
}

export function textBlock(index: number, text: string): AnthropicEvent[] {
	return [
		{ type: "content_block_start", index, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index },
	];
}

export function thinkingBlock(index: number, thinking: string, signature?: string): AnthropicEvent[] {
	return [
		{ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } },
		{ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } },
		...(signature ? [{ type: "content_block_delta", index, delta: { type: "signature_delta", signature } }] : []),
		{ type: "content_block_stop", index },
	];
}

/** A `tool_use` (or `server_tool_use`) block streaming `json`; `close: false` leaves it unterminated. */
export function toolUseBlock(
	index: number,
	id: string,
	name: string,
	json: string,
	{ type = "tool_use", close = true }: { type?: string; close?: boolean } = {},
): AnthropicEvent[] {
	return [
		{ type: "content_block_start", index, content_block: { type, id, name, input: {} } },
		{ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json } },
		...(close ? [{ type: "content_block_stop", index }] : []),
	];
}

/** A block delivered whole in `content_block_start`. */
export function wholeBlock(index: number, block: unknown): AnthropicEvent[] {
	return [
		{ type: "content_block_start", index, content_block: block },
		{ type: "content_block_stop", index },
	];
}

/** A complete single-text-block response. */
export function textEvents(text: string, stopReason = "end_turn", id = "msg_text_success"): AnthropicEvent[] {
	return [messageStart(id), ...textBlock(0, text), ...messageEnd(stopReason)];
}

export interface MockRequest {
	withResponse(): Promise<{ data: AsyncIterable<AnthropicEvent>; response: Response; request_id: string | null }>;
}

async function hangUntilAbort(signal: AbortSignal | undefined): Promise<never> {
	const { promise, reject } = Promise.withResolvers<never>();
	if (signal?.aborted) reject(new Error("Request was aborted."));
	signal?.addEventListener("abort", () => reject(new Error("Request was aborted.")), { once: true });
	return promise;
}

/**
 * SDK-shaped request yielding `events`. With `hang`, the iterator then blocks
 * until `signal` aborts; `events: undefined` hangs before the first event.
 */
export function mockRequest(
	events: AnthropicEvent[] | undefined,
	{
		signal,
		connectDelayMs = 0,
		hang = false,
		onStart,
	}: { signal?: AbortSignal; connectDelayMs?: number; hang?: boolean; onStart?: () => void } = {},
): MockRequest {
	const response = new Response(null, { status: 200, headers: { "request-id": "req_mock" } });
	const data: AsyncIterable<AnthropicEvent> = {
		async *[Symbol.asyncIterator]() {
			onStart?.();
			if (events) yield* events;
			if (hang || !events) await hangUntilAbort(signal);
		},
	};
	return {
		async withResponse() {
			if (connectDelayMs > 0) await waitForDelayOrAbort(connectDelayMs, signal);
			return { data, response, request_id: "req_mock" };
		},
	};
}

export function rejectedRequest(error: Error): MockRequest {
	return {
		async withResponse() {
			throw error;
		},
	};
}

export function httpError(status: number, message: string): Error {
	return Object.assign(new Error(message), { status });
}

/** What a mock `create` returns: events (stream), an Error (rejection), or a ready request object. */
export type MockReply = AnthropicEvent[] | Error | object;

export function toRequest(reply: MockReply): unknown {
	if (Array.isArray(reply)) return mockRequest(reply);
	if (reply instanceof Error) return rejectedRequest(reply);
	return reply;
}

export interface CreateCall {
	params: Record<string, unknown>;
	options: AnthropicRequestOptions | undefined;
}

/** Injected client whose `create` answers via `reply(attempt, call)`, recording every call. */
export function fakeClient(reply: (attempt: number, call: CreateCall) => MockReply): {
	client: AnthropicMessagesClientLike;
	calls: CreateCall[];
} {
	const calls: CreateCall[] = [];
	const client: AnthropicMessagesClientLike = {
		messages: {
			create(params, options) {
				const call = { params: params as unknown as Record<string, unknown>, options };
				calls.push(call);
				return toRequest(reply(calls.length, call));
			},
		},
	};
	return { client, calls };
}

/** Result content as plain JSON (drops undefined fields). */
export function contentOf(result: AssistantMessage): unknown {
	return JSON.parse(JSON.stringify(result.content));
}

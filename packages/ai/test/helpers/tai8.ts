import { expect } from "bun:test";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type {
	AssistantMessage,
	Context,
	FetchImpl,
	Message,
	Model,
	ModelSpec,
	ToolResultMessage,
	Usage,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

/** Bundled `openai/gpt-4o-mini` forced onto the Chat Completions API. */
export const gpt4oMini = {
	...(getBundledModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
	api: "openai-completions",
} satisfies Model<"openai-completions">;

/** Spec form of {@link gpt4oMini} (unresolved compat), for rebuilding variants. */
export const gpt4oMiniSpec: ModelSpec<"openai-completions"> = (() => {
	const { compat: _resolved, compatConfig, ...rest } = gpt4oMini;
	return { ...rest, compat: compatConfig };
})();

/** {@link gpt4oMini} rebuilt with `spec` overrides; compat re-resolves for the new identity. */
export function fromGpt4oMini(spec: Partial<ModelSpec<"openai-completions">>): Model<"openai-completions"> {
	return buildModel({ ...gpt4oMiniSpec, ...spec });
}

/** Chat Completions model with zero cost, text input, and small limits unless overridden. */
export function completionsModel(
	spec: Partial<ModelSpec<"openai-completions">> &
		Pick<ModelSpec<"openai-completions">, "id" | "provider" | "baseUrl">,
): Model<"openai-completions"> {
	return buildModel({
		name: spec.id,
		api: "openai-completions",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
		...spec,
	});
}

/** Resolved compat of a generic custom OpenAI-compatible host (no vendor quirks). */
export const genericCompat = completionsModel({
	id: "generic",
	provider: "custom",
	baseUrl: "https://example.com/v1",
}).compat;

export const emptyUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function userContext(text = "hello", extra?: Partial<Context>): Context {
	return { messages: [{ role: "user", content: text, timestamp: 0 }], ...extra };
}

/** Assistant turn; stopReason defaults to `toolUse` when the content holds a tool call. */
export function assistantMessage(
	content: AssistantMessage["content"],
	extra?: Partial<AssistantMessage>,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: emptyUsage,
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 0,
		...extra,
	};
}

export function toolResult(toolCallId: string, text: string, extra?: Partial<ToolResultMessage>): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "tool",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
		...extra,
	};
}

/** Wraps fields into a `chat.completion.chunk` envelope. */
export function chunk(fields: Record<string, unknown>): Record<string, unknown> {
	return { id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: "test", ...fields };
}

/** Single-choice chunk carrying `delta` and an optional finish reason. */
export function deltaChunk(delta: Record<string, unknown>, finishReason?: string | null): Record<string, unknown> {
	return chunk({ choices: [{ index: 0, delta, finish_reason: finishReason }] });
}

/** SSE response; string events are sent verbatim, objects as JSON. Appends `[DONE]` unless `done` is false. */
export function sseResponse(events: unknown[], done = true): Response {
	const frames = events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`);
	if (done) frames.push("data: [DONE]\n\n");
	return new Response(frames.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Streams `deltas` followed by a finish chunk. */
export function deltaStream(deltas: Record<string, unknown>[], finishReason = "stop", extra?: unknown[]): Response {
	return sseResponse([...deltas.map(delta => deltaChunk(delta)), deltaChunk({}, finishReason), ...(extra ?? [])]);
}

export type WireToolCall = {
	id?: string;
	type?: string;
	function: { name: string; arguments: string; [key: string]: unknown };
	[key: string]: unknown;
};
export type WireMessage = {
	role: string;
	content?: unknown;
	tool_calls?: WireToolCall[];
	tool_call_id?: string;
	[key: string]: unknown;
};
export type WirePayload = {
	messages: WireMessage[];
	tools?: Array<{ type: string; function: { name: string; parameters?: Record<string, unknown>; strict?: boolean } }>;
	[key: string]: unknown;
};

type ResponseSource = Response | unknown[] | (() => Response);

/**
 * Fetch that answers request N with `responses[N]` (the last one repeats) and records
 * every request's parsed JSON body, headers, and URL. Arrays become SSE streams.
 */
export type RecordingFetch = FetchImpl & { bodies: WirePayload[]; headers: Headers[]; urls: string[] };

export function recordingFetch(...responses: ResponseSource[]): RecordingFetch {
	const bodies: WirePayload[] = [];
	const headers: Headers[] = [];
	const urls: string[] = [];
	const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const request =
			input instanceof Request
				? new Request(input, init)
				: new Request(input instanceof URL ? input.href : input, init);
		headers.push(request.headers);
		urls.push(request.url);
		if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as WirePayload);
		const source = responses[Math.min(urls.length - 1, responses.length - 1)] ?? [];
		if (source instanceof Response) return source.clone() as Response;
		return typeof source === "function" ? source() : sseResponse(source);
	};
	return Object.assign(fetchImpl, { bodies, headers, urls, preconnect: fetch.preconnect });
}

/** Builds the request body without sending it (aborted signal + `onPayload`). */
export function capturePayload(
	model: Model<"openai-completions">,
	context: Context = userContext(),
	options?: OpenAICompletionsOptions,
): Promise<WirePayload> {
	const { promise, resolve } = Promise.withResolvers<WirePayload>();
	const controller = new AbortController();
	controller.abort();
	void streamOpenAICompletions(model, context, {
		apiKey: "test-key",
		fetch: recordingFetch([]),
		signal: controller.signal,
		onPayload: payload => resolve(payload as WirePayload),
		...options,
	});
	return promise;
}

/** Runs one streamed request against `responses` and returns the result plus the recorded fetch. */
export async function runStream(
	model: Model<"openai-completions">,
	context: Context,
	responses: ResponseSource[],
	options?: OpenAICompletionsOptions,
): Promise<{ result: AssistantMessage; fetch: RecordingFetch }> {
	const fetchImpl = recordingFetch(...responses);
	const result = await streamOpenAICompletions(model, context, {
		apiKey: "test-key",
		fetch: fetchImpl,
		...options,
	}).result();
	return { result, fetch: fetchImpl };
}

/**
 * Streams `firstTurn` (which must end in tool calls), answers every call, sends the
 * continuation to `replayModel`, and returns the assistant message as replayed on the wire.
 * `restore` round-trips history through JSON as session persistence does; `beforeReplay`
 * post-processes the committed turn first.
 */
export async function replayToolTurn(
	model: Model<"openai-completions">,
	firstTurn: ResponseSource,
	options: {
		replayModel?: Model<"openai-completions">;
		restore?: boolean;
		beforeReplay?: (assistant: AssistantMessage) => void;
	} = {},
): Promise<{ assistant: AssistantMessage; replayed: WireMessage; thinkingDeltas: string[] }> {
	const prompt: Message = { role: "user", content: "run it", timestamp: 1 };
	const fetchImpl = recordingFetch(firstTurn, deltaStream([{ role: "assistant", content: "done" }]));
	const stream = streamOpenAICompletions(model, { messages: [prompt] }, { apiKey: "test-key", fetch: fetchImpl });
	const thinkingDeltas: string[] = [];
	for await (const event of stream) {
		if (event.type === "thinking_delta") thinkingDeltas.push(event.delta);
	}
	const assistant = await stream.result();
	options.beforeReplay?.(assistant);
	const calls = assistant.content.filter(block => block.type === "toolCall");
	if (calls.length === 0) throw new Error("streamed tool call missing");
	let messages: Message[] = [
		prompt,
		assistant,
		...calls.map(call => toolResult(call.id, "ok", { toolName: call.name })),
	];
	if (options.restore) messages = JSON.parse(JSON.stringify(messages));
	await streamOpenAICompletions(
		options.replayModel ?? model,
		{ messages },
		{ apiKey: "test-key", fetch: fetchImpl },
	).result();
	const replayed = fetchImpl.bodies[1]?.messages.find(message => message.role === "assistant");
	if (!replayed) throw new Error("replayed assistant message missing");
	return { assistant, replayed, thinkingDeltas };
}

/** Asserts exactly the listed payload fields; `undefined` means absent. */
export function expectFields(payload: Record<string, unknown>, expected: Record<string, unknown>): void {
	expect(Object.fromEntries(Object.keys(expected).map(key => [key, payload[key]]))).toEqual(expected);
}

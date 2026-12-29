import { streamCursor } from "@oh-my-pi/pi-ai/providers/cursor";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Api, Context, FetchImpl, Model, ModelSpec, UserMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	AgentServerMessageSchema,
	BidiAppendRequestSchema,
	BidiRequestIdSchema,
	type BidiAppendRequest,
	type InteractionUpdate,
	InteractionUpdateSchema,
	TextDeltaUpdateSchema,
	TurnEndedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

export function testModel<TApi extends Api>(
	spec: Pick<ModelSpec<TApi>, "id" | "api" | "provider"> & Partial<ModelSpec<TApi>>,
): Model<TApi> {
	return buildModel({
		name: spec.id,
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
		...spec,
	});
}

export function geminiModel<TApi extends "google-generative-ai" | "google-vertex">(
	api: TApi,
	overrides: Partial<ModelSpec<TApi>> = {},
): Model<TApi> {
	const vertex = api === "google-vertex";
	return testModel({
		id: "gemini-3-flash",
		name: vertex ? "Gemini 3 Flash (Vertex)" : "Gemini 3 Flash",
		api,
		provider: vertex ? "google-vertex" : "google",
		baseUrl: vertex ? "" : "https://generativelanguage.googleapis.com/v1beta",
		maxTokens: 32_000,
		...overrides,
	});
}

export function userMessage(content: UserMessage["content"], timestamp = 0): UserMessage {
	return { role: "user", content, timestamp };
}

/** One request recorded by {@link captureRequests}. */
export interface CapturedRequest {
	url: string;
	method: string;
	headers: Headers;
	body?: RequestInit["body"];
}

export function captureRequests(reply: (request: CapturedRequest) => Response) {
	const requests: CapturedRequest[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const request: CapturedRequest = {
			url: input instanceof Request ? input.url : String(input),
			method: init?.method ?? (input instanceof Request ? input.method : "GET"),
			headers: new Headers(input instanceof Request ? input.headers : init?.headers),
			body: init?.body,
		};
		requests.push(request);
		return reply(request);
	};
	return { fetch, requests };
}

export async function scriptedChat(
	model: Model<"openai-completions">,
	{
		context = { messages: [userMessage("What is 2+2? Answer with just the number.")] },
		...options
	}: OpenAICompletionsOptions & { context?: Context } = {},
	deltas: Record<string, unknown>[] = [{ content: "4" }],
	usage?: Record<string, unknown>,
) {
	let request: { url: string; headers: Headers; payload: Record<string, unknown> } | undefined;
	const result = await streamOpenAICompletions(model, context, {
		apiKey: "test-key",
		...options,
		fetch: async (input, init) => {
			request = {
				url: String(input),
				headers: new Headers(init?.headers),
				payload: JSON.parse(String(init?.body)),
			};
			const common = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: model.id };
			const events = [
				...deltas.map(delta => ({ ...common, choices: [{ index: 0, delta }] })),
				{ ...common, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
			];
			return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		},
	}).result();
	if (!request) throw new Error("Expected a serialized Completions request");
	return { ...request, result };
}

export function cursorConnectFrame(data: Uint8Array, flags = 0): Buffer {
	const frame = Buffer.alloc(5 + data.length);
	frame[0] = flags;
	frame.writeUInt32BE(data.length, 1);
	frame.set(data, 5);
	return frame;
}

function cursorUpdateFrame(message: InteractionUpdate["message"]): Buffer {
	return cursorConnectFrame(
		toBinary(
			AgentServerMessageSchema,
			create(AgentServerMessageSchema, {
				message: { case: "interactionUpdate", value: create(InteractionUpdateSchema, { message }) },
			}),
		),
	);
}

export function cursorTextFrame(text: string): Buffer {
	return cursorUpdateFrame({ case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) });
}

export function cursorTurnEndedFrame(): Buffer {
	return cursorUpdateFrame({ case: "turnEnded", value: create(TurnEndedUpdateSchema) });
}

interface CursorRunSseOptions {
	runSseStatus?: number;
	onRun?: (controller: ReadableStreamDefaultController<Uint8Array>) => void;
	onOpen?: (request: Request, requestId: string) => void;
	onAppend?: (request: Request, append: BidiAppendRequest) => void;
}

export function startCursorRunSse({ runSseStatus, onRun, onOpen, onAppend }: CursorRunSseOptions = {}) {
	const streams = new Map<string, PromiseWithResolvers<ReadableStreamDefaultController<Uint8Array>>>();
	const streamFor = (id: string) => {
		let entry = streams.get(id);
		if (!entry) {
			entry = Promise.withResolvers();
			streams.set(id, entry);
		}
		return entry;
	};
	const answered = new Set<string>();
	let runSseOpens = 0;
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const body = new Uint8Array(await request.arrayBuffer());
			switch (new URL(request.url).pathname) {
				case "/agent.v1.AgentService/RunSSE": {
					runSseOpens++;
					if (runSseStatus !== undefined) return new Response(null, { status: runSseStatus });
					if (body.length < 5 || new DataView(body.buffer).getUint32(1) + 5 !== body.length) {
						return new Response(null, { status: 400 });
					}
					const { requestId } = fromBinary(BidiRequestIdSchema, body.subarray(5));
					onOpen?.(request, requestId);
					const stream = streamFor(requestId);
					return new Response(
						new ReadableStream<Uint8Array>({
							start: controller => stream.resolve(controller),
						}),
						{ headers: { "content-type": "application/connect+proto" } },
					);
				}
				case "/aiserver.v1.BidiService/BidiAppend": {
					// BidiAppend is unary, even though RunSSE uses streaming Connect frames.
					if (request.headers.get("content-type") !== "application/proto") {
						return new Response(null, { status: 415 });
					}
					const append = fromBinary(BidiAppendRequestSchema, body);
					onAppend?.(request, append);
					const requestId = append.requestId?.requestId ?? "";
					if (!answered.has(requestId)) {
						answered.add(requestId);
						const controller = await streamFor(requestId).promise;
						if (onRun) onRun(controller);
						else {
							controller.enqueue(cursorTextFrame("http1 ok"));
							controller.enqueue(cursorTurnEndedFrame());
							controller.close();
						}
					}
					return new Response(null, { headers: { "content-type": "application/proto" } });
				}
				default:
					return new Response(null, { status: 404 });
			}
		},
	});
	const model = testModel({
		id: "cursor-transport-fixture",
		api: "cursor-agent",
		provider: "cursor",
		baseUrl: server.url.toString(),
		contextWindow: 1,
		maxTokens: 1,
	});
	return {
		model,
		get runSseOpens() {
			return runSseOpens;
		},
		stop: () => server.stop(true),
		turn: (options: Parameters<typeof streamCursor>[2] = {}) =>
			streamCursor(
				model,
				{
					messages: [userMessage("transport", 1)],
				},
				{ apiKey: "test-token", providerRetryWait: async () => {}, ...options },
			),
	};
}

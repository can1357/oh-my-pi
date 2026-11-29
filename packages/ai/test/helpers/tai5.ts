/** Shared fixtures for the openai-codex streaming and Responses Lite tests. */
import { afterEach, beforeEach, vi } from "bun:test";
import {
	type OpenAICodexResponsesOptions,
	streamOpenAICodexResponses,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type {
	AssistantMessage,
	Context,
	FetchImpl,
	Model,
	ModelSpec,
	ProviderSessionState,
} from "@oh-my-pi/pi-ai/types";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as piUtils from "@oh-my-pi/pi-utils";

export const TEST_INSTALLATION_ID = "00000000-0000-4000-8000-000000000001";
export const CHATGPT_BACKEND = "https://chatgpt.com/backend-api";

const PROXY_ENV_KEYS = [
	"PI_PROXY",
	"PI_PROXY_CODEX_PROXY_TEST",
	"HTTPS_PROXY",
	"https_proxy",
	"ALL_PROXY",
	"all_proxy",
	"NO_PROXY",
	"no_proxy",
];

/**
 * Pins the install id, isolates the agent dir in a temp dir, clears proxy env,
 * and restores `WebSocket`, timers, env, and spies after each test.
 */
export function installCodexTestHooks(): void {
	const originalAgentDir = piUtils.getAgentDir();
	const originalWebSocket = globalThis.WebSocket;
	const originalEnv = Object.fromEntries(PROXY_ENV_KEYS.map(key => [key, Bun.env[key]]));
	let tempDir: piUtils.TempDir | undefined;
	beforeEach(() => {
		for (const key of PROXY_ENV_KEYS) delete Bun.env[key];
		__resetProxyCache();
		tempDir = piUtils.TempDir.createSync("@pi-codex-stream-");
		piUtils.setAgentDir(tempDir.path());
		vi.spyOn(piUtils, "getInstallId").mockReturnValue(TEST_INSTALLATION_ID);
	});
	afterEach(() => {
		globalThis.WebSocket = originalWebSocket;
		piUtils.setAgentDir(originalAgentDir);
		tempDir?.removeSync();
		vi.useRealTimers();
		for (const key of PROXY_ENV_KEYS) {
			const value = originalEnv[key];
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		__resetProxyCache();
		vi.restoreAllMocks();
	});
}

/** Unsigned ChatGPT access token carrying the account id (and an optional residency claim). */
export function createCodexTestToken(accountId = "acc_test", residency?: string): string {
	const auth = residency
		? { chatgpt_account_id: accountId, chatgpt_data_residency: residency }
		: { chatgpt_account_id: accountId };
	const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": auth }), "utf8").toBase64();
	return `aaa.${payload}.bbb`;
}

/** WebSocket-preferring Codex Spark model; `baseUrl` defaults to the ChatGPT backend. */
export function createCodexTestModel(
	baseUrl?: string,
	spec?: Partial<ModelSpec<"openai-codex-responses">>,
): Model<"openai-codex-responses"> {
	return buildModel({
		id: "gpt-5.3-codex-spark",
		name: "GPT-5.3 Codex Spark",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: baseUrl ?? "",
		reasoning: true,
		preferWebsockets: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 128000,
		...spec,
	});
}

/** SSE-only variant of {@link createCodexTestModel}. */
export function createSseTestModel(baseUrl = CHATGPT_BACKEND): Model<"openai-codex-responses"> {
	return { ...createCodexTestModel(baseUrl), preferWebsockets: false };
}

export function createCodexTestContext(text = "Say hello"): Context {
	return {
		systemPrompt: ["You are a helpful assistant."],
		messages: [{ role: "user", content: text, timestamp: Date.now() }],
	};
}

/** Appends the assistant reply and the next user message to `context`. */
export function nextTurn(context: Context, reply: AssistantMessage, text: string): Context {
	return {
		...context,
		messages: [...context.messages, reply, { role: "user", content: text, timestamp: Date.now() }],
	};
}

export function requireRecord(value: unknown, label: string): Record<string, unknown> {
	if (!piUtils.isRecord(value)) throw new Error(`expected ${label} to be an object`);
	return value;
}

/**
 * Decode a captured Codex SSE request body. The provider zstd-compresses the
 * body by default, so a binary payload is decompressed before JSON parsing.
 */
function decodeCodexRequestBody(body: RequestInit["body"]): string {
	if (typeof body === "string") return body;
	if (body instanceof Uint8Array) return new TextDecoder().decode(Bun.zstdDecompressSync(body));
	throw new Error("expected a string or binary Codex request body");
}

export function parseTurnMetadata(clientMetadata: Record<string, unknown>): Record<string, unknown> {
	const encoded = clientMetadata["x-codex-turn-metadata"];
	if (typeof encoded !== "string") throw new Error("expected x-codex-turn-metadata");
	return requireRecord(JSON.parse(encoded), "x-codex-turn-metadata");
}

type CodexTestUsage = {
	input_tokens: number;
	output_tokens: number;
	total_tokens: number;
	input_tokens_details: { cached_tokens: number };
};

export const DEFAULT_USAGE: CodexTestUsage = {
	input_tokens: 5,
	output_tokens: 3,
	total_tokens: 8,
	input_tokens_details: { cached_tokens: 0 },
};

interface CodexResponseOptions {
	text: string;
	messageId?: string;
	/** Adds `response.created` and ids the terminal response. */
	responseId?: string;
	terminalType?: "response.done" | "response.completed";
	usage?: CodexTestUsage;
	/** Extra fields merged into the terminal `response` object. */
	response?: Record<string, unknown>;
}

/** Event sequence of one completed assistant text message. */
export function codexResponseEvents(opts: CodexResponseOptions): Array<Record<string, unknown>> {
	const { text, responseId, terminalType = "response.completed", usage = DEFAULT_USAGE } = opts;
	const messageId = opts.messageId ?? (responseId ? `msg_${responseId}` : "msg_1");
	const message = { type: "message", id: messageId, role: "assistant" };
	return [
		...(responseId ? [{ type: "response.created", response: { id: responseId } }] : []),
		{ type: "response.output_item.added", item: { ...message, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: text },
		{
			type: "response.output_item.done",
			item: { ...message, status: "completed", content: [{ type: "output_text", text }] },
		},
		{
			type: terminalType,
			response: { ...(responseId ? { id: responseId } : {}), status: "completed", usage, ...opts.response },
		},
	];
}

export function toSse(events: readonly unknown[]): string {
	return `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
}

export function createCompletedCodexSse(text: string): string {
	return toSse(codexResponseEvents({ text }));
}

export function createStatefulCodexSse(text: string, responseId: string): string {
	return toSse(codexResponseEvents({ text, responseId }));
}

export function sseResponse(
	body: string | ReadableStream<Uint8Array>,
	headers?: Record<string, string>,
	status = 200,
): Response {
	return new Response(body, { status, headers: { "content-type": "text/event-stream", ...headers } });
}

export interface CapturedRequest {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
	signal: AbortSignal | undefined;
}

export type CapturingFetch = FetchImpl & { requests: CapturedRequest[] };

/**
 * Fetch mock that records each request (decoded body) and answers with
 * `respond`, defaulting to a completed "Hello" SSE stream.
 */
export function captureFetch(
	respond: (request: CapturedRequest, index: number) => Response | Promise<Response> = () =>
		sseResponse(createCompletedCodexSse("Hello")),
): CapturingFetch {
	const requests: CapturedRequest[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const request: CapturedRequest = {
			url: input instanceof Request ? input.url : input.toString(),
			headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
			body: init?.body ? requireRecord(JSON.parse(decodeCodexRequestBody(init.body)), "request body") : {},
			signal: init?.signal ?? (input instanceof Request ? input.signal : undefined),
		};
		requests.push(request);
		return respond(request, requests.length - 1);
	}) as CapturingFetch;
	fetchImpl.requests = requests;
	return fetchImpl;
}

/** Fetch that fails the test if a WebSocket turn falls back to SSE. */
const noSseFallback: FetchImpl = async () => {
	throw new Error("SSE fallback should not be called");
};

/** Response whose body stream errors when `signal` aborts (an open socket that never finishes). */
function abortableResponse(
	signal: AbortSignal | undefined,
	init: ResponseInit,
	start: (controller: ReadableStreamDefaultController<Uint8Array>) => (() => void) | void,
): Response {
	let stop: (() => void) | undefined;
	let onAbort: (() => void) | undefined;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			stop = start(controller) ?? undefined;
			onAbort = () => {
				stop?.();
				const reason = signal?.reason;
				controller.error(reason instanceof Error ? reason : new Error("request aborted"));
			};
			if (signal?.aborted) queueMicrotask(onAbort);
			else signal?.addEventListener("abort", onAbort, { once: true });
		},
		cancel() {
			stop?.();
			if (onAbort) signal?.removeEventListener("abort", onAbort);
		},
	});
	return new Response(stream, init);
}

/** SSE stream that opens a tool call and then only emits `response.in_progress` until aborted. */
export function createNoProgressCodexSse(signal: AbortSignal | undefined): Response {
	const encode = (event: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
	return abortableResponse(signal, { status: 200, headers: { "content-type": "text/event-stream" } }, controller => {
		controller.enqueue(
			encode({
				type: "response.output_item.added",
				item: { type: "function_call", id: "fc_stalled", call_id: "call_stalled", name: "todo", arguments: "" },
			}),
		);
		const interval = setInterval(
			() =>
				controller.enqueue(
					encode({ type: "response.in_progress", response: { id: "resp_stalled", status: "in_progress" } }),
				),
			2,
		);
		return () => clearInterval(interval);
	});
}

/**
 * Non-2xx response whose error body is delivered partially and then stalls
 * until the request signal aborts (issue #12664).
 */
export function createStalledErrorResponse(status: number, signal: AbortSignal | undefined): Response {
	return abortableResponse(signal, { status, headers: { "content-type": "application/json" } }, controller => {
		controller.enqueue(new TextEncoder().encode('{"error":{"message":"synthetic incomplete'));
	});
}

type WsHeaders = Record<string, string>;
export type WsOptions = { headers?: WsHeaders; proxy?: string };
type WsEventType = "open" | "message" | "error" | "close";

/**
 * Drop-in mock for the global `WebSocket` used by the codex websocket transport.
 * Tests drive the connection with `emit()`, `scheduleOpen()`, `sendJson()`, or `emitCodexResponse()`.
 */
export class MockWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	readyState: number = MockWebSocket.CONNECTING;
	binaryType: "blob" | "arraybuffer" | "nodebuffer" = "blob";

	onopen: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onclose: ((event: Event) => void) | null = null;
	/** Upgrade response headers the transport reads after `open`. */
	handshakeHeaders?: WsHeaders;

	constructor(
		public readonly url: string,
		public readonly options?: WsOptions,
	) {}

	send(_data: string): void {}

	close(): void {
		this.readyState = MockWebSocket.CLOSED;
	}

	/** Dispatch an event to the matching `on{type}` handler. */
	emit(type: WsEventType, event: Event): void {
		const handler = (this as unknown as Record<string, unknown>)[`on${type}`];
		if (typeof handler === "function") (handler as (e: Event) => void).call(this, event);
	}

	/** Asynchronously transition to OPEN and emit `open`. */
	scheduleOpen(): void {
		setTimeout(() => {
			this.readyState = MockWebSocket.OPEN;
			this.emit("open", new Event("open"));
		}, 0);
	}

	/** Emit a message frame with arbitrary data. */
	sendMessage(data: unknown): void {
		this.emit("message", { data } as unknown as MessageEvent);
	}

	/** Emit a message frame with stringified-JSON data. */
	sendJson(payload: Record<string, unknown>): void {
		this.sendMessage(JSON.stringify(payload));
	}

	/** Emit the standard Codex completed-response sequence (`response.done` terminal by default). */
	emitCodexResponse(opts: CodexResponseOptions & { includeCreated?: boolean }): void {
		const events = codexResponseEvents({ terminalType: "response.done", ...opts });
		const created = events[0]?.type === "response.created";
		for (const event of created && !opts.includeCreated ? events.slice(1) : events) this.sendJson(event);
	}
}

export function installWebSocket(ctor: typeof MockWebSocket): void {
	globalThis.WebSocket = ctor as unknown as typeof WebSocket;
}

interface ScriptedWebSocketOptions {
	/** Called on construction; return `false` to leave the socket CONNECTING. */
	onConnect?: (socket: MockWebSocket, index: number) => boolean | undefined;
}

/**
 * Installs a global `WebSocket` that opens automatically, records every socket
 * and parsed `send()` payload, and answers each payload with `onSend` (default:
 * a completed "Answer N" response with id `resp_N`).
 */
export function installScriptedWebSocket(
	onSend: (socket: MockWebSocket, request: Record<string, unknown>, index: number) => void = replyWithAnswer,
	opts: ScriptedWebSocketOptions = {},
) {
	const sockets: MockWebSocket[] = [];
	const requests: Array<Record<string, unknown>> = [];
	class ScriptedWebSocket extends MockWebSocket {
		constructor(url: string, options?: WsOptions) {
			super(url, options);
			sockets.push(this);
			if (opts.onConnect?.(this, sockets.length - 1) !== false) this.scheduleOpen();
		}
		override send(data: string): void {
			const request = requireRecord(JSON.parse(data), "websocket request");
			requests.push(request);
			onSend(this, request, requests.length - 1);
		}
	}
	installWebSocket(ScriptedWebSocket);
	return {
		sockets,
		requests,
		headers: (index = 0): WsHeaders | undefined => sockets[index]?.options?.headers,
	};
}

/** Default scripted reply: `msg_N` / `resp_N` / "Answer N" with `response.created`. */
export function replyWithAnswer(socket: MockWebSocket, _request: Record<string, unknown>, index: number): void {
	const n = index + 1;
	socket.emitCodexResponse({
		messageId: `msg_${n}`,
		responseId: `resp_${n}`,
		text: `Answer ${n}`,
		terminalType: "response.completed",
		includeCreated: true,
	});
}

/** Options for a WebSocket session; `[Symbol.dispose]` closes the session's sockets. */
export function wsSession(sessionId: string, extra: Partial<OpenAICodexResponsesOptions> = {}) {
	const providerSessionState = new Map<string, ProviderSessionState>();
	return {
		apiKey: createCodexTestToken(),
		sessionId,
		providerSessionState,
		fetch: noSseFallback,
		...extra,
		[Symbol.dispose]() {
			for (const state of providerSessionState.values()) state.close();
		},
	};
}

/** Streams one Codex turn with a default test token and resolves its final message. */
export function runCodex(
	model: Model<"openai-codex-responses">,
	context: Context,
	options: OpenAICodexResponsesOptions = {},
): Promise<AssistantMessage> {
	return streamOpenAICodexResponses(model, context, { apiKey: createCodexTestToken(), ...options }).result();
}

export function encodeWebSocketMessage(value: Record<string, unknown>): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(value));
}

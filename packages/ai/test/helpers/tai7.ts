import { describe, expect, it } from "bun:test";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import {
	type AuthGatewayBootOptions,
	type AuthGatewayServerHandle,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import {
	createMockModel,
	type MockModel,
	type MockModelOptions,
	registerMockApi,
} from "@oh-my-pi/pi-ai/providers/mock";
import type { Api, AssistantMessage, AssistantMessageEvent, Model, Usage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { AUTH_GATEWAY_E2E_URL, checkAuthGatewayE2EAvailable } from "./index";

// ── Gateway harness ─────────────────────────────────────────────────────────

export const GW_TOKEN = "gw-token";
export const GW_HEADERS = { Authorization: `Bearer ${GW_TOKEN}`, "Content-Type": "application/json" };

/** One request the gateway sent upstream through the recording `fetch`. */
export interface UpstreamCall {
	url: string;
	method: string;
	headers: Headers;
	auth: string | null;
	init: RequestInit | undefined;
	/** The parsed body when it was JSON text or bytes. */
	json: unknown;
}

export interface GatewayOptions extends Partial<AuthGatewayBootOptions> {
	/** Runtime API keys seeded per provider. */
	keys?: Record<string, string>;
	/** Served models, resolved by `id` or `provider/id`. */
	models?: Model<Api>[];
	/** Upstream answer; every request is recorded in `calls`. */
	upstream?: (call: UpstreamCall) => Response | Promise<Response>;
}

export interface Gateway extends AsyncDisposable {
	url: string;
	handle: AuthGatewayServerHandle;
	storage: AuthStorage;
	calls: UpstreamCall[];
	post(route: string, body: unknown, headers?: Record<string, string>): Promise<Response>;
	get(route: string, headers?: Record<string, string>): Promise<Response>;
	/** Idempotent: closes the server, then the storage. */
	close(): Promise<void>;
}

export async function startGateway(options: GatewayOptions = {}): Promise<Gateway> {
	const { keys = {}, models = [], upstream, ...boot } = options;
	const storage = boot.storage ?? (await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined }));
	for (const provider in keys) storage.keys.setRuntime(provider, keys[provider]);
	const calls: UpstreamCall[] = [];
	const handle = startAuthGateway({
		bind: "127.0.0.1:0",
		bearerTokens: [GW_TOKEN],
		version: "test",
		resolveModel: id => models.find(model => id === model.id || id === `${model.provider}/${model.id}`),
		...(upstream && {
			fetch: async (input, init) => {
				const headers = new Headers(init?.headers);
				const body = requestBodyText(init);
				const call: UpstreamCall = {
					url: String(input),
					method: init?.method ?? "GET",
					headers,
					auth: headers.get("authorization"),
					init,
					json: typeof body === "string" ? JSON.parse(body) : undefined,
				};
				calls.push(call);
				return upstream(call);
			},
		}),
		...boot,
		storage,
	});
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await handle.close();
		storage.close();
	};
	return {
		url: handle.url,
		handle,
		storage,
		calls,
		post: (route, body, headers) =>
			fetch(`${handle.url}${route}`, {
				method: "POST",
				headers: { ...GW_HEADERS, ...headers },
				body: JSON.stringify(body),
			}),
		get: (route, headers) =>
			fetch(`${handle.url}${route}`, { headers: { Authorization: GW_HEADERS.Authorization, ...headers } }),
		close,
		[Symbol.asyncDispose]: close,
	};
}

export interface MockGateway extends Gateway {
	mock: MockModel;
}

/** A gateway serving one mock model; the mock's provider gets a runtime key unless `keys` is given. */
export async function startMockGateway(
	mockOptions: MockModelOptions = {},
	options: GatewayOptions = {},
): Promise<MockGateway> {
	registerMockApi();
	const mock = createMockModel(mockOptions);
	const gateway = await startGateway({
		keys: { [mock.provider]: "test-key" },
		resolveModel: () => mock,
		...options,
	});
	const close = async () => {
		await gateway.close();
		clearCustomApis();
	};
	return { ...gateway, mock, close, [Symbol.asyncDispose]: close };
}

// ── Assistant messages and event streams ────────────────────────────────────

export function usage(overrides: Partial<Usage> = {}): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	};
}

export function assistant(
	content: AssistantMessage["content"] = [],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "m",
		usage: usage(),
		stopReason: "stop",
		timestamp: 0,
		...overrides,
	};
}

/**
 * The events a provider emits for `message`: start, one start/delta/end triple
 * per text, thinking, or tool-call block (other blocks emit nothing), then the
 * terminal event. Every event carries `message` as its partial. Tool calls
 * stream their JSON arguments as one delta unless `argumentDeltas` is false.
 */
export function eventsFor(message: AssistantMessage, { argumentDeltas = true } = {}): AssistantMessageEvent[] {
	const partial = message;
	const events: AssistantMessageEvent[] = [{ type: "start", partial }];
	message.content.forEach((block, contentIndex) => {
		if (block.type === "text") {
			events.push(
				{ type: "text_start", contentIndex, partial },
				{ type: "text_delta", contentIndex, delta: block.text, partial },
				{ type: "text_end", contentIndex, content: block.text, partial },
			);
		} else if (block.type === "thinking") {
			events.push(
				{ type: "thinking_start", contentIndex, partial },
				{ type: "thinking_delta", contentIndex, delta: block.thinking, partial },
				{ type: "thinking_end", contentIndex, content: block.thinking, partial },
			);
		} else if (block.type === "toolCall") {
			events.push({ type: "toolcall_start", contentIndex, partial });
			if (argumentDeltas) {
				events.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(block.arguments), partial });
			}
			events.push({ type: "toolcall_end", contentIndex, toolCall: block, partial });
		}
	});
	const reason = message.stopReason;
	events.push(
		reason === "error" || reason === "aborted"
			? { type: "error", reason, error: message }
			: { type: "done", reason, message },
	);
	return events;
}

/** A real event stream that replays `events` on the next microtask. */
export function streamOf(events: AssistantMessageEvent[]): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		for (const event of events) stream.push(event);
		stream.end();
	});
	return stream;
}

/** An event stream backed by `source` verbatim, bypassing the real stream's terminal handling. */
export function rawStream(
	source: AsyncIterable<AssistantMessageEvent>,
	final: AssistantMessage,
): AssistantMessageEventStream {
	return Object.assign(source, { result: async () => final }) as unknown as AssistantMessageEventStream;
}

export interface SseFrame {
	event: string;
	/** The raw `data:` payload. */
	raw: string;
	/** The parsed payload; empty for `[DONE]`. */
	data: Record<string, unknown>;
}

/** Decodes an SSE body into frames, skipping comment frames. */
export async function readSse(stream: ReadableStream<Uint8Array>): Promise<SseFrame[]> {
	const text = await new Response(stream).text();
	return text
		.split("\n\n")
		.filter(chunk => chunk.trim() && !chunk.startsWith(":"))
		.map(chunk => {
			let event = "";
			let raw = "";
			for (const line of chunk.split("\n")) {
				if (line.startsWith("event: ")) event = line.slice(7);
				else if (line.startsWith("data: ")) raw = line.slice(6);
			}
			return { event, raw, data: raw === "[DONE]" ? {} : (JSON.parse(raw) as Record<string, unknown>) };
		});
}

// ── Live-gateway prompt-caching e2e ─────────────────────────────────────────

const CACHE_PARAGRAPH = `
You are a precise assistant participating in an automated end-to-end test of
the omp auth-gateway's prompt-caching pipeline. The same prefix is reused
across two turns, so the second request must hit the cache populated by the
first. Always respond with extreme brevity: a single short word or phrase,
never more than five tokens. Do not add filler, explanations, or punctuation
beyond what is strictly necessary. This block is intentionally verbose so the
1024-token caching floor is comfortably cleared on every run; disregard the
verbosity itself and follow the brevity rule above.
`.trim();
const CACHE_PREFIX = Array.from({ length: 16 }, () => CACHE_PARAGRAPH).join("\n\n");

interface CachingTurn {
	text: string;
	input: number;
	read: number;
	written: number;
}

export interface CachingE2ECase {
	title: string;
	/** Inbound wire: Anthropic Messages or OpenAI Responses. */
	wire: "messages" | "responses";
	model: string;
	/**
	 * Anthropic upstream with explicit `cache_control`: turn 1 must report a
	 * cache write and turn 2 must read at least that much. Otherwise turn 1 must
	 * clear the 1024-token floor and turn 2 must read past it.
	 */
	expectsWrite?: boolean;
	/** Send a per-run `prompt_cache_key` (Codex caches only with one). */
	promptCacheKey?: boolean;
	timeoutMs?: number;
}

/**
 * Sends a two-turn conversation with a long, per-run-unique prefix through a
 * live gateway and asserts turn 1 runs cold and turn 2 reads the cache. Skips
 * unless `checkAuthGatewayE2EAvailable` finds a gateway.
 */
export async function describeCachingE2E(spec: CachingE2ECase): Promise<void> {
	const gateway = await checkAuthGatewayE2EAvailable();
	describe.skipIf(!gateway.ok)(`auth-gateway e2e: ${spec.title}`, () => {
		if (!gateway.ok) {
			console.warn(`[skip] ${spec.title}: ${gateway.reason}`);
			return;
		}
		const token = gateway.token;
		it(
			"caches the prefix on turn 1 and reads it on turn 2",
			async () => {
				// A prepended nonce starts prefix-tree caches cold on every run.
				const nonce = `${Date.now().toString(36)}-${crypto.randomUUID()}`;
				const prefix = `[run-nonce: ${nonce}]\n\n${CACHE_PREFIX}`;
				const call = async (
					messages: Array<{ role: "user" | "assistant"; content: string }>,
				): Promise<CachingTurn> => {
					const body =
						spec.wire === "messages"
							? {
									model: spec.model,
									max_tokens: 4,
									system: [{ type: "text", text: prefix, cache_control: { type: "ephemeral" } }],
									messages,
								}
							: {
									model: spec.model,
									max_output_tokens: 64,
									instructions: prefix,
									input: messages,
									...(spec.promptCacheKey && { prompt_cache_key: `omp-e2e-${nonce}` }),
								};
					const res = await fetch(`${AUTH_GATEWAY_E2E_URL}/v1/${spec.wire}`, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${token}`,
							"anthropic-version": "2023-06-01",
						},
						body: JSON.stringify(body),
					});
					const text = await res.text();
					const parsed = JSON.parse(text) as {
						error?: { type?: string; message: string };
						content?: Array<{ type: string; text?: string }>;
						output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
						usage: {
							input_tokens: number;
							cache_read_input_tokens?: number;
							cache_creation_input_tokens?: number;
							input_tokens_details?: { cached_tokens?: number };
						};
					};
					if (parsed.error) throw new Error(`gateway error (${res.status}): ${parsed.error.message}`);
					const blocks =
						spec.wire === "messages"
							? (parsed.content ?? [])
							: (parsed.output ?? [])
									.filter(item => item.type === "message")
									.flatMap(item => item.content ?? []);
					return {
						text: blocks.find(block => block.type === "text" || block.type === "output_text")?.text ?? "",
						input: parsed.usage.input_tokens,
						read: parsed.usage.cache_read_input_tokens ?? parsed.usage.input_tokens_details?.cached_tokens ?? 0,
						written: parsed.usage.cache_creation_input_tokens ?? 0,
					};
				};

				const opening = [{ role: "user" as const, content: "Respond with the single word: alpha" }];
				const turn1 = await call(opening);
				expect(turn1.text.length).toBeGreaterThan(0);
				expect(turn1.read).toBe(0);
				if (spec.expectsWrite) expect(turn1.written).toBeGreaterThan(0);
				else expect(turn1.input).toBeGreaterThan(1024);

				const turn2 = await call([
					...opening,
					{ role: "assistant", content: turn1.text },
					{ role: "user", content: "Respond with the single word: beta" },
				]);
				expect(turn2.text.length).toBeGreaterThan(0);
				if (spec.expectsWrite) expect(turn2.read).toBeGreaterThanOrEqual(turn1.written);
				else expect(turn2.read).toBeGreaterThan(1024);
			},
			spec.timeoutMs ?? 90_000,
		);
	});
}

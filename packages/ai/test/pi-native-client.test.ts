import { afterEach, describe, expect, it, mock } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { BodyInit } from "bun";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamPiNative } from "@oh-my-pi/pi-ai/providers/pi-native-client";
import { encodeStream } from "@oh-my-pi/pi-ai/providers/pi-native-server";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	FetchImpl,
	Model,
	ModelSpec,
	OptionsForApi,
	ProviderResponseMetadata,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { streamOf } from "./helpers/tai7";
import { sseResponse } from "./helpers/tai12";

function sseEventBytes(event: AssistantMessageEvent): Uint8Array {
	return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
}

function sse(body: BodyInit, headers?: Record<string, string>) {
	return new Response(body, { headers: { "content-type": "text/event-stream", ...headers } });
}

function stalledBody(bytes: Uint8Array[] = []): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of bytes) controller.enqueue(chunk);
		},
	});
}

function delayedBody(chunks: Array<{ atMs: number; bytes: Uint8Array }>): ReadableStream<Uint8Array> {
	let closed = false;
	const timers: Timer[] = [];
	const clearTimers = () => {
		closed = true;
		for (const timer of timers) clearTimeout(timer);
		timers.length = 0;
	};
	return new ReadableStream<Uint8Array>({
		start(controller) {
			const enqueue = (bytes: Uint8Array) => {
				if (!closed) controller.enqueue(bytes);
			};
			for (const chunk of chunks) {
				if (chunk.atMs <= 0) {
					enqueue(chunk.bytes);
				} else {
					timers.push(setTimeout(() => enqueue(chunk.bytes), chunk.atMs));
				}
			}
			timers.push(
				setTimeout(
					() => {
						if (!closed) {
							clearTimers();
							controller.close();
						}
					},
					Math.max(...chunks.map(chunk => chunk.atMs)) + 1,
				),
			);
		},
		cancel() {
			clearTimers();
		},
	});
}

function fakeResponse(events: AssistantMessageEvent[], headers?: Record<string, string>): Response {
	return sse(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, headers);
}

function baseAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
		...overrides,
	};
}

function fakeModel(overrides: Partial<Model<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
	return buildModel({
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "http://llm-gateway.internal:4000",
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 64000,
		transport: "pi-native",
		...overrides,
	} as ModelSpec<"anthropic-messages">);
}
function fakeBedrockModel(overrides: Partial<Model<"bedrock-converse-stream">> = {}): Model<"bedrock-converse-stream"> {
	return buildModel({
		id: "amazon.nova-lite-v1:0",
		name: "Amazon Nova Lite",
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: "http://llm-gateway.internal:4000",
		reasoning: false,
		input: ["text"],
		cost: { input: 0.8, output: 2.4, cacheRead: 0.08, cacheWrite: 0.1 },
		contextWindow: 300_000,
		maxTokens: 5_000,
		transport: "pi-native",
		...overrides,
	} as ModelSpec<"bedrock-converse-stream">);
}

const baseContext: Context = {
	systemPrompt: ["you are helpful"],
	messages: [{ role: "user", content: "hi", timestamp: 0 }],
};

async function collectEvents(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const out: AssistantMessageEvent[] = [];
	for await (const event of stream) out.push(event);
	return out;
}

afterEach(() => {
	mock.restore();
});

const key = { apiKey: "gw-bearer" };
const endpoint = "http://llm-gateway.internal:4000/v1/pi/stream";
const watchdog = { streamFirstEventTimeoutMs: 20, streamIdleTimeoutMs: 20 };

function native(fetch: FetchImpl, options?: OptionsForApi<"anthropic-messages">) {
	return streamPiNative(fakeModel(), baseContext, { ...key, fetch, ...options });
}

function capture(headers?: Record<string, string>) {
	const requests: Array<{ url: string; init?: RequestInit }> = [];
	const fetch: FetchImpl = async (input, init) => {
		requests.push({ url: String(input), init });
		return fakeResponse([{ type: "done", reason: "stop", message: baseAssistant() }], headers);
	};
	return { fetch, requests, body: () => JSON.parse(String(requests[0].init?.body)) };
}

const silent: FetchImpl = async () => sse(stalledBody());

describe("streamPiNative request shape", () => {
	it.each([
		[{ authorization: "Bearer from-headers" }, "Bearer from-headers"],
		[{ authorization: "" }, "Bearer gw-bearer"],
		[{ Authorization: "Bearer model-wins", "x-omp-slot": "robomp-1" }, "Bearer model-wins"],
	] as const)("sends exactly one credential for model headers %j", async (headers, expected) => {
		const { fetch, requests } = capture();
		await streamPiNative(fakeModel({ headers }), baseContext, { ...key, fetch }).result();
		const sent = new Headers(requests[0].init?.headers);
		expect(sent.get("authorization")).toBe(expected);
		if ("x-omp-slot" in headers) expect(sent.get("x-omp-slot")).toBe(headers["x-omp-slot"]);
	});

	it.each(["", "///"])("POSTs the gateway envelope without duplicate slashes (%j)", async suffix => {
		const { fetch, requests, body } = capture();
		const model = fakeModel();
		await streamPiNative(fakeModel({ baseUrl: model.baseUrl + suffix }), baseContext, {
			...key,
			fetch,
			temperature: 0.7,
		}).result();
		expect(requests[0].url).toBe(endpoint);
		// Disable Bun's earlier timeout while the configurable first-event watchdog governs (#17363).
		expect(requests[0].init).toMatchObject({ method: "POST", timeout: false });
		const headers = new Headers(requests[0].init?.headers);
		expect(headers.get("content-type")).toBe("application/json");
		expect(headers.get("accept")).toBe("text/event-stream");
		expect(headers.get("authorization")).toBe("Bearer gw-bearer");
		expect(body()).toMatchObject({
			modelId: "anthropic/claude-sonnet-4-5",
			context: baseContext,
			stream: true,
			options: { temperature: 0.7 },
		});
		expect(body()).not.toHaveProperty("compactTextDeltas");
		expect(body()).not.toHaveProperty("compactDeltas");
	});

	it("sends compactTextDeltas only when explicitly requested", async () => {
		const { fetch, body } = capture();
		await streamPiNative(fakeModel(), baseContext, {
			...key,
			fetch,
			compactTextDeltas: true,
		}).result();
		expect(body()).toMatchObject({
			modelId: "anthropic/claude-sonnet-4-5",
			stream: true,
			compactTextDeltas: true,
		});
	});

	it("omits unsupported OpenAI sampling overrides from the gateway envelope", async () => {
		const { fetch, body } = capture();
		const model = getBundledModel("openai", "gpt-4o-mini");
		await streamSimple({ ...model, transport: "pi-native" }, baseContext, {
			...key,
			fetch,
			temperature: 0.6,
			topP: 0.9,
			topK: 40,
		}).result();
		expect(body().options).toMatchObject({ temperature: 0.6, topP: 0.9 });
		expect(body().options).not.toHaveProperty("topK");
	});

	it.each([undefined, "from-caller"])("merges Bedrock options and honors caller User-Agent %j", async agent => {
		const { fetch, body } = capture();
		const guardrail = {
			guardrailIdentifier: "arn:aws:bedrock:eu-west-1:123456789012:guardrail/example",
			guardrailVersion: "7",
			guardrailTrace: "enabled_full",
		} as const;
		const model = fakeBedrockModel({
			...guardrail,
			requestMetadata: { team: "growth", environment: "prod" },
			headers: { "User-Agent": "from-model" },
		});
		await streamSimple(model, baseContext, {
			...key,
			fetch,
			requestMetadata: { environment: "staging", run: "42" },
			headers: agent ? { "user-agent": agent } : undefined,
		}).result();
		const options = body().options;
		expect(options).toMatchObject({
			...guardrail,
			requestMetadata: { team: "growth", environment: "staging", run: "42" },
		});
		expect(options.headers).toEqual(agent ? { "user-agent": agent } : { "User-Agent": "from-model" });
	});

	it("excludes secrets and runtime options from the body, and reports response metadata", async () => {
		const headers = { "x-request-id": "gateway-request-id", "cf-aig-cache-status": "HIT" };
		const { fetch, body } = capture(headers);
		let metadata: ProviderResponseMetadata | undefined;
		const excluded = {
			...key,
			fetch,
			signal: new AbortController().signal,
			onPayload: () => {
				throw new Error("the gateway payload is unavailable to the client");
			},
			onResponse: (response: ProviderResponseMetadata) => {
				metadata = response;
			},
			onSseEvent: () => undefined,
			providerSessionState: new Map(),
			providerOptions: { region: "eu" },
			cwd: "/repo",
		};
		await native(fetch, { ...excluded, maxTokens: 1024 }).result();
		const options = body().options;
		for (const field of Object.keys(excluded)) expect(options).not.toHaveProperty(field);
		expect(options.maxTokens).toBe(1024);
		expect(metadata).toMatchObject({ status: 200, requestId: "gateway-request-id", headers });
	});

	it("keeps maxTokens off the wire for a model that cannot take an output cap", async () => {
		const { fetch, body } = capture();
		const model = fakeModel({ omitMaxOutputTokens: true });
		await streamPiNative(model, baseContext, { ...key, fetch, maxTokens: 1024, temperature: 0 }).result();
		expect(body().options).toMatchObject({ temperature: 0 });
		expect(body().options).not.toHaveProperty("maxTokens");
	});

	it("rejects a missing gateway base URL", async () => {
		await expect(streamPiNative(fakeModel({ baseUrl: "" }), baseContext, key).result()).rejects.toThrow(/baseUrl/);
	});
});

describe("streamPiNative event flow", () => {
	it("pushes parsed events verbatim and resolves `.result()` on terminal `done`", async () => {
		const final = baseAssistant({
			content: [{ type: "text", text: "hi" }],
			usage: {
				input: 4,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 6,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		const partial = baseAssistant({ content: [{ type: "text", text: "hi" }] });
		const events: AssistantMessageEvent[] = [
			{ type: "start", partial: baseAssistant() },
			{ type: "text_delta", contentIndex: 0, delta: "hi", partial },
			{ type: "done", reason: "stop", message: final },
		];
		const stream = native(async () => fakeResponse(events));
		const seen = await collectEvents(stream);
		const result = await stream.result();

		expect(seen).toEqual(events);
		expect(result).toEqual(final);
	});

	it.each([
		[401, '{"error":{"type":"authentication_error","message":"no credential"}}', /no credential/],
		[502, "bad gateway", /502/],
	] as const)("maps HTTP %i gateway errors", async (status, body, message) => {
		await expect(native(async () => new Response(body, { status })).result()).rejects.toThrow(message);
	});

	it("rejects when SSE headers arrive without a first event", async () => {
		await expect(native(silent, watchdog).result()).rejects.toThrow(/first event/);
	});

	it("uses PI_STREAM_FIRST_EVENT_TIMEOUT_MS for silent pi-native streams", async () => {
		const previous = Bun.env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS;
		Bun.env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS = "20";
		try {
			await expect(native(silent).result()).rejects.toThrow(/first event/);
		} finally {
			if (previous === undefined) {
				delete Bun.env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS;
			} else {
				Bun.env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS = previous;
			}
		}
	});

	it("rejects when a pi-native stream stalls after semantic progress", async () => {
		const partial = baseAssistant({ content: [{ type: "text", text: "hi" }] });
		const chunks = [
			sseEventBytes({ type: "start", partial: baseAssistant() }),
			sseEventBytes({ type: "text_delta", contentIndex: 0, delta: "hi", partial }),
		];
		const stream = native(async () => sse(stalledBody(chunks)), {
			streamFirstEventTimeoutMs: 1_000,
			streamIdleTimeoutMs: 20,
		});
		await expect(stream.result()).rejects.toThrow(/next event/);
	});

	it("does not time out a healthy pi-native stream that keeps making semantic progress", async () => {
		const final = baseAssistant({ content: [{ type: "text", text: "hello world" }] });
		const chunks = [
			{ atMs: 0, bytes: sseEventBytes({ type: "start", partial: baseAssistant() }) },
			{ atMs: 15, bytes: sseEventBytes({ type: "text_delta", contentIndex: 0, delta: "hello", partial: final }) },
			{ atMs: 35, bytes: sseEventBytes({ type: "text_delta", contentIndex: 0, delta: " world", partial: final }) },
			{ atMs: 55, bytes: sseEventBytes({ type: "done", reason: "stop", message: final }) },
		];
		const stream = native(async () => sse(delayedBody(chunks)), {
			streamFirstEventTimeoutMs: 1_000,
			streamIdleTimeoutMs: 1_000,
		});

		const result = await stream.result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "hello world" }]);
	});

	it("rejects when the SSE stream closes before a terminal event", async () => {
		const stream = native(async () => sse(sseEventBytes({ type: "start", partial: baseAssistant() })));
		const error = await stream.result().then(
			() => null,
			(error: unknown) => error,
		);
		expect(error).toBeInstanceOf(AIError.ProviderResponseError);
		expect(error).toMatchObject({
			message: "pi-native stream read error: stream closed before a terminal response event",
			provider: "anthropic",
			kind: "incomplete-stream",
		});
		const errorId = AIError.classify(error);
		expect(AIError.is(errorId, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(errorId)).toBe(true);
	});

	it("bounds a gateway that never sends response headers by the first-event timeout", async () => {
		const stream = native((_input, init) => {
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
			return promise;
		}, watchdog);
		await expect(stream.result()).rejects.toThrow(/timed out/);
	});

	it("resolves the gateway's payload-less failure frame as an error result", async () => {
		// `encodeStream` emits `{type:"error",errorMessage}` without the
		// `AssistantMessage` when the upstream iterator throws mid-turn.
		const broken = (async function* () {
			yield { type: "start", partial: baseAssistant() } satisfies AssistantMessageEvent;
			throw new Error("upstream connection reset");
		})() as unknown as AssistantMessageEventStream;
		const result = await native(async () => sse(encodeStream(broken))).result();

		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "upstream connection reset",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
		});
	});

	it("fails fast when the caller's signal is already aborted before fetch fires", async () => {
		const fetch = mock(silent);
		const stream = native(fetch, { signal: AbortSignal.abort(new Error("pre-aborted")) });
		await expect(stream.result()).rejects.toThrow(/pre-aborted/);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("forwards caller aborts to the underlying fetch signal", async () => {
		const started = Promise.withResolvers<AbortSignal | undefined>();
		const controller = new AbortController();
		const stream = native(
			async (_input, init) => {
				started.resolve(init?.signal ?? undefined);
				return sse(stalledBody());
			},
			{ signal: controller.signal },
		);
		const signal = await started.promise;
		expect(signal?.aborted).toBe(false);
		controller.abort(new Error("caller aborted"));

		const result = await stream.result();
		expect(signal?.aborted).toBe(true);
		expect(result.stopReason).toBe("aborted");
	});
});

describe("pi-native delta round trips", () => {
	async function queuedBlocks(source: AssistantMessageEventStream, compactTextDeltas: boolean) {
		const body = encodeStream(source, undefined, undefined, undefined, { compactTextDeltas });
		const stream = native(async () => sse(body));
		await stream.result();
		const blocks = [];
		for await (const event of stream) {
			if ("delta" in event) blocks.push(event.partial.content[event.contentIndex]);
		}
		return blocks;
	}

	for (const compact of [false, true]) {
		it.each(["same step", "one microtask", "three microtasks", "macrotask"])(
			`does not duplicate live text or thinking after %s (compact: ${compact})`,
			async gap => {
				const source = new AssistantMessageEventStream();
				const result = queuedBlocks(source, compact);
				const text = { type: "text" as const, text: "" };
				const thought = { type: "thinking" as const, thinking: "" };
				const partial = baseAssistant({ content: [text, thought] });
				source.push({ type: "start", partial });
				source.push({ type: "text_start", contentIndex: 0, partial });
				if (gap === "one microtask") await Promise.resolve();
				if (gap === "three microtasks") {
					await Promise.resolve();
					await Promise.resolve();
					await Promise.resolve();
				}
				if (gap === "macrotask") await setImmediate();
				text.text += "hello";
				source.push({ type: "text_delta", contentIndex: 0, delta: "hello", partial });
				source.push({ type: "thinking_start", contentIndex: 1, partial });
				thought.thinking += "plan";
				source.push({ type: "thinking_delta", contentIndex: 1, delta: "plan", partial });
				source.push({ type: "done", reason: "stop", message: partial });
				expect(await result).toEqual([text, thought]);
			},
		);

		it(`preserves interleaved arguments and raw custom input (compact: ${compact})`, async () => {
			const call = (path: string) => ({ type: "toolCall" as const, id: "a", name: "read", arguments: { path } });
			const patch = "*** Begin Patch\n*** Delete File: old.ts\n*** End Patch";
			const custom = { type: "toolCall" as const, id: "b", name: "apply_patch", arguments: { input: patch } };
			const first = call("src/");
			const last = call("src/a.ts");
			const empty = { ...custom, arguments: {} };
			const message = baseAssistant({ content: [last, custom] });
			const source = streamOf([
				{
					type: "toolcall_start",
					contentIndex: 0,
					partial: baseAssistant({ content: [{ ...first, arguments: {} }] }),
				},
				{
					type: "toolcall_delta",
					contentIndex: 0,
					delta: '{"path":"src/',
					partial: baseAssistant({ content: [first] }),
				},
				{ type: "toolcall_start", contentIndex: 1, partial: baseAssistant({ content: [first, empty] }) },
				{
					type: "toolcall_delta",
					contentIndex: 0,
					delta: 'a.ts"}',
					partial: baseAssistant({ content: [last, empty] }),
				},
				{ type: "toolcall_delta", contentIndex: 1, delta: patch, partial: message },
				{ type: "done", reason: "toolUse", message },
			]);
			expect(await queuedBlocks(source, compact)).toEqual([first, last, custom]);
		});
	}

	it("rejects an unsolicited legacy tool delta instead of emitting an event with no partial", async () => {
		const frame = { type: "toolcall_delta", contentIndex: 0, delta: "raw patch" };
		const stream = native(async () => sse(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`));
		await expect(collectEvents(stream)).rejects.toMatchObject({ kind: "envelope" });
	});

	it("preserves seeded text (including matching-prefix seeds) and mid-block rewrites", async () => {
		const text = (value: string) => baseAssistant({ content: [{ type: "text", text: value }] });
		const thought = (value: string) => baseAssistant({ content: [{ type: "thinking", thinking: value }] });
		const source = streamOf([
			{ type: "text_start", contentIndex: 0, partial: text("PRE:") },
			{ type: "text_delta", contentIndex: 0, delta: "abc", partial: text("PRE:abc") },
			{ type: "text_end", contentIndex: 0, content: "PRE:abc", partial: text("PRE:abc") },
			{ type: "text_start", contentIndex: 0, partial: text("ha") },
			{ type: "text_delta", contentIndex: 0, delta: "ha", partial: text("haha") },
			{ type: "text_delta", contentIndex: 0, delta: "ha", partial: text("hahaha") },
			{ type: "text_end", contentIndex: 0, content: "hahaha", partial: text("hahaha") },
			{ type: "thinking_start", contentIndex: 0, partial: thought("ha") },
			{ type: "thinking_delta", contentIndex: 0, delta: "ha", partial: thought("haha") },
			{ type: "thinking_end", contentIndex: 0, content: "haha", partial: thought("haha") },
			{ type: "thinking_start", contentIndex: 0, partial: thought("") },
			{ type: "thinking_delta", contentIndex: 0, delta: "old", partial: thought("old") },
			{ type: "thinking_delta", contentIndex: 0, delta: "!", partial: thought("new!") },
			{ type: "thinking_delta", contentIndex: 0, delta: "?", partial: thought("new!?") },
			{ type: "done", reason: "stop", message: thought("new!?") },
		]);
		expect(await queuedBlocks(source, true)).toEqual([
			{ type: "text", text: "PRE:abc" },
			{ type: "text", text: "haha" },
			{ type: "text", text: "hahaha" },
			{ type: "thinking", thinking: "haha" },
			{ type: "thinking", thinking: "old" },
			{ type: "thinking", thinking: "new!" },
			{ type: "thinking", thinking: "new!?" },
		]);
	});

	it("preserves provider signature and message metadata updates on later deltas and resumes compacting", async () => {
		const signedText = (value: string, textSignature?: string) =>
			baseAssistant({
				content: [{ type: "text", text: value, ...(textSignature ? { textSignature } : {}) }],
			});
		const signedThought = (value: string, thinkingSignature?: string, outputTokens = 0) =>
			baseAssistant({
				content: [{ type: "thinking", thinking: value, thinkingSignature, summary: true }],
				usage: {
					input: 0,
					output: outputTokens,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: outputTokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
		const source = streamOf([
			{ type: "text_start", contentIndex: 0, partial: signedText("") },
			{ type: "text_delta", contentIndex: 0, delta: "he", partial: signedText("he") },
			{ type: "text_delta", contentIndex: 0, delta: "llo", partial: signedText("hello", "sig-1") },
			{ type: "text_delta", contentIndex: 0, delta: "!", partial: signedText("hello!", "sig-1") },
			{ type: "text_delta", contentIndex: 0, delta: "?", partial: signedText("hello!?", "sig-2") },
			{ type: "text_end", contentIndex: 0, content: "hello!?", partial: signedText("hello!?", "sig-2") },
			{ type: "thinking_start", contentIndex: 0, partial: signedThought("") },
			{ type: "thinking_delta", contentIndex: 0, delta: "pl", partial: signedThought("pl") },
			{ type: "thinking_delta", contentIndex: 0, delta: "an", partial: signedThought("plan", "tsig-1", 4) },
			{ type: "thinking_delta", contentIndex: 0, delta: "!", partial: signedThought("plan!", "tsig-1", 4) },
			{ type: "done", reason: "stop", message: signedThought("plan!", "tsig-1", 4) },
		]);
		expect(await queuedBlocks(source, true)).toEqual([
			{ type: "text", text: "he" },
			{ type: "text", text: "hello", textSignature: "sig-1" },
			{ type: "text", text: "hello!", textSignature: "sig-1" },
			{ type: "text", text: "hello!?", textSignature: "sig-2" },
			{ type: "thinking", thinking: "pl", thinkingSignature: undefined, summary: true },
			{ type: "thinking", thinking: "plan", thinkingSignature: "tsig-1", summary: true },
			{ type: "thinking", thinking: "plan!", thinkingSignature: "tsig-1", summary: true },
		]);
	});

	it("starts fresh when the provider reuses a content index", async () => {
		const first = baseAssistant({ content: [{ type: "text", text: "first" }] });
		const second = baseAssistant({ content: [{ type: "text", text: "second" }] });
		const source = streamOf([
			{ type: "text_start", contentIndex: 0, partial: first },
			{ type: "text_delta", contentIndex: 0, delta: "first", partial: first },
			{ type: "text_end", contentIndex: 0, content: "first", partial: first },
			{ type: "text_start", contentIndex: 0, partial: second },
			{ type: "text_delta", contentIndex: 0, delta: "second", partial: second },
			{ type: "done", reason: "stop", message: second },
		]);
		expect(await queuedBlocks(source, true)).toEqual([first.content[0], second.content[0]]);
	});

	it("keeps queued deltas distinct and compacted across interleaved blocks on a live stream", async () => {
		const thought = { type: "thinking" as const, thinking: "", thinkingSignature: "sig" };
		const text = { type: "text" as const, text: "" };
		const partial = baseAssistant({ content: [thought, text] });
		const source = new AssistantMessageEventStream();
		const result = queuedBlocks(source, true);
		source.push({ type: "thinking_start", contentIndex: 0, partial });
		thought.thinking += "pl";
		source.push({ type: "thinking_delta", contentIndex: 0, delta: "pl", partial });
		source.push({ type: "text_start", contentIndex: 1, partial });
		text.text += "ha";
		source.push({ type: "text_delta", contentIndex: 1, delta: "ha", partial });
		thought.thinking += "an";
		source.push({ type: "thinking_delta", contentIndex: 0, delta: "an", partial });
		text.text += "ha";
		source.push({ type: "text_delta", contentIndex: 1, delta: "ha", partial });
		source.push({ type: "done", reason: "stop", message: partial });
		expect(await result).toEqual([
			{ type: "thinking", thinking: "pl", thinkingSignature: "sig" },
			{ type: "text", text: "ha" },
			{ type: "thinking", thinking: "plan", thinkingSignature: "sig" },
			{ type: "text", text: "haha" },
		]);
	});

	it("preserves a Responses correction when another part appends to the same text block", async () => {
		const model = { ...getBundledModel("openai", "gpt-4o-mini"), api: "openai-responses" as const };
		const item = { type: "message", id: "msg", role: "assistant" };
		const part = { output_index: 0, item_id: item.id, content_index: 0 };
		const source = streamSimple(model, baseContext, {
			...key,
			fetch: async () =>
				sseResponse([
					{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
					{ type: "response.output_text.delta", ...part, delta: "old" },
					{ type: "response.output_text.done", ...part, text: "new" },
					{
						type: "response.content_part.added",
						...part,
						content_index: 1,
						part: { type: "output_text", text: "" },
					},
					{ type: "response.output_text.delta", ...part, content_index: 1, delta: "!" },
					{
						type: "response.output_item.done",
						output_index: 0,
						item: { ...item, content: [{ type: "output_text", text: "new!" }] },
					},
					{ type: "response.completed", response: { id: "resp", status: "completed" } },
				]),
		});
		const blocks = await queuedBlocks(source, true);
		expect(blocks.at(-1)).toMatchObject({ type: "text", text: "new!" });
	});
});

import { describe, expect, it, vi } from "bun:test";
import { streamAzureOpenAIResponses } from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, FetchImpl, Model, OptionsForApi, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { waitForDelayOrAbort } from "./helpers";

const openAIResponsesModel = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
const openAICompletionsModel = {
	...(getBundledModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
	api: "openai-completions",
} satisfies Model<"openai-completions">;
const azureOpenAIResponsesModel: Model<"azure-openai-responses"> = buildModel({
	id: "gpt-5-mini",
	name: "GPT-5 Mini",
	api: "azure-openai-responses",
	provider: "azure",
	baseUrl: "https://example.openai.azure.com/openai/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
});
const ollamaChatModel: Model<"ollama-chat"> = buildModel({
	id: "llama-local",
	name: "llama-local",
	api: "ollama-chat",
	provider: "ollama",
	baseUrl: "http://127.0.0.1:11434",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
});

function baseContext(): Context {
	return {
		messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
	};
}

function getRequestSignal(input: string | URL | Request, init?: RequestInit) {
	return init?.signal ?? (input instanceof Request ? input.signal : undefined);
}

function getRequestHeader(input: string | URL | Request, init: RequestInit | undefined, name: string) {
	const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
	return new Headers(headers).get(name);
}

const sseHeaders = { "content-type": "text/event-stream" };
const frame = (event: unknown) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`;
const createSseResponse = (events: unknown[]) => new Response(events.map(frame).join(""), { headers: sseHeaders });

function openSse(
	signal?: AbortSignal,
	options: { initial?: unknown[]; heartbeat?: unknown; onCancel?: () => void } = {},
) {
	let interval: Timer | undefined;
	let onAbort: (() => void) | undefined;
	function cleanup() {
		if (interval) clearInterval(interval);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
		onAbort = undefined;
	}
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const encoder = new TextEncoder();
			for (const event of options.initial ?? []) controller.enqueue(encoder.encode(frame(event)));
			if (options.heartbeat) {
				const heartbeat = encoder.encode(frame(options.heartbeat));
				interval = setInterval(() => controller.enqueue(heartbeat), 2);
			}
			onAbort = () => {
				cleanup();
				controller.error(signal?.reason ?? new Error("request aborted"));
			};
			if (signal?.aborted) queueMicrotask(() => onAbort?.());
			else signal?.addEventListener("abort", onAbort, { once: true });
		},
		cancel() {
			cleanup();
			options.onCancel?.();
		},
	});
	return new Response(stream, { headers: sseHeaders });
}

const hanging: FetchImpl = async (input, init) => openSse(getRequestSignal(input, init));
const noProgress: FetchImpl = async (input, init) =>
	openSse(getRequestSignal(input, init), {
		initial: [
			{ type: "response.created", response: { id: "resp_stalled" } },
			{
				type: "response.output_item.added",
				item: {
					type: "function_call",
					id: "fc_stalled",
					call_id: "call_stalled",
					name: "todo",
					arguments: "",
					status: "in_progress",
				},
			},
		],
		heartbeat: { type: "response.in_progress", response: { id: "resp_stalled", status: "in_progress" } },
	});

function createDelayedFetch(
	delayMs: number,
	responseFactory: () => Response,
	onRequest?: (input: string | URL | Request, init: RequestInit | undefined) => void,
): FetchImpl {
	async function mockFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		onRequest?.(input, init);
		await waitForDelayOrAbort(delayMs, getRequestSignal(input, init));
		return responseFactory();
	}

	return mockFetch as typeof fetch;
}

function responsesSse(terminal: "completed" | "done" | "incomplete" | "eof" = "completed"): Response {
	const id = "msg_delayed";
	const text = "Hello delayed";
	const status = terminal === "incomplete" ? "incomplete" : "completed";
	const events: unknown[] = [
		{ type: "response.created", response: { id: "resp_delayed" } },
		{
			type: "response.output_item.added",
			item: { type: "message", id, role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: text },
		{
			type: "response.output_item.done",
			item: { type: "message", id, role: "assistant", status, content: [{ type: "output_text", text }] },
		},
	];
	if (terminal !== "eof") {
		events.push({
			type: `response.${terminal}`,
			response: { id: "resp_delayed", status, incomplete_details: { reason: "max_output_tokens" } },
		});
	}
	return createSseResponse(events);
}

function createOpenAICompletionsSuccessResponse(modelId: string): Response {
	return createSseResponse([
		{
			id: "chatcmpl-delayed",
			object: "chat.completion.chunk",
			created: 0,
			model: modelId,
			choices: [{ index: 0, delta: { content: "Hello delayed" } }],
		},
		{
			id: "chatcmpl-delayed",
			object: "chat.completion.chunk",
			created: 0,
			model: modelId,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: {
				prompt_tokens: 5,
				completion_tokens: 2,
				total_tokens: 7,
				prompt_tokens_details: { cached_tokens: 0 },
			},
		},
		"[DONE]",
	]);
}

function createOllamaChatSuccessResponse(): Response {
	return new Response(
		`${JSON.stringify({ message: { content: "Hello delayed" }, done: false })}\n${JSON.stringify({
			done: true,
			done_reason: "stop",
			prompt_eval_count: 5,
			eval_count: 2,
		})}\n`,
		{ status: 200 },
	);
}

const key = { apiKey: "test-key" };
const responses = (options: OptionsForApi<"openai-responses">) =>
	streamOpenAIResponses(openAIResponsesModel, baseContext(), { ...key, ...options }).result();
const completions = (options: OptionsForApi<"openai-completions">) =>
	streamOpenAICompletions(openAICompletionsModel, baseContext(), { ...key, ...options }).result();
const azure = (options: OptionsForApi<"azure-openai-responses">) =>
	streamAzureOpenAIResponses(azureOpenAIResponsesModel, baseContext(), {
		...key,
		azureBaseUrl: azureOpenAIResponsesModel.baseUrl,
		azureApiVersion: "v1",
		...options,
	}).result();
const ollama = (options: SimpleStreamOptions) =>
	streamSimple(ollamaChatModel, baseContext(), { ...key, ...options }).result();
const completionsSse = () => createOpenAICompletionsSuccessResponse(openAICompletionsModel.id);
const firstTimeout = (name: string) => `${name} stream timed out while waiting for the first event`;
const idleTimeout = (name: string) => `${name} stream stalled while waiting for the next event`;
const openAI = "OpenAI responses";
const azureAI = "Azure OpenAI responses";
const providers = [
	[openAI, responses, responsesSse],
	["OpenAI completions", completions, completionsSse],
	[azureAI, azure, responsesSse],
] as const;

function expectDelayedText(result: { stopReason: string; content: unknown[] }) {
	expect(result.stopReason).toBe("stop");
	expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "Hello delayed" }));
}

async function withTimeoutEnvironment(name: string, run: () => Promise<void>) {
	const previous = Bun.env[name];
	const generic = "PI_STREAM_FIRST_EVENT_TIMEOUT_MS";
	const previousGeneric = Bun.env[generic];
	Bun.env[name] = "1500";
	Bun.env[generic] = "20";
	try {
		await run();
	} finally {
		if (previous === undefined) delete Bun.env[name];
		else Bun.env[name] = previous;
		if (previousGeneric === undefined) delete Bun.env[generic];
		else Bun.env[generic] = previousGeneric;
	}
}

describe("OpenAI-family first-event timeouts", () => {
	for (const [name, run, response] of providers) {
		it(`${name} reports a timeout after silent SSE headers`, async () => {
			const result = await run({ fetch: hanging, streamFirstEventTimeoutMs: 20 });
			expect(result).toMatchObject({ stopReason: "error", errorMessage: firstTimeout(name) });
		});

		it(`${name} bounds request setup and forwards the budget to the SDK`, async () => {
			const headers: Array<string | null> = [];
			const fetch = createDelayedFetch(30, response, (input, init) => {
				headers.push(getRequestHeader(input, init, "X-Stainless-Timeout"));
			});
			const result = await run({ fetch, streamFirstEventTimeoutMs: 20 });
			expect(result).toMatchObject({ stopReason: "error", errorMessage: firstTimeout(name) });
			expect(headers).toContain("0");
		});

		it(`${name} keeps caller cancellation distinct from the timeout`, async () => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 5);
			const result = await run({
				fetch: hanging,
				streamFirstEventTimeoutMs: 50,
				signal: controller.signal,
			});
			expect(result).toMatchObject({ stopReason: "aborted", errorMessage: expect.stringMatching(/abort/i) });
		});

		it(`${name} accepts delayed setup within the request budget`, async () => {
			const fetch = createDelayedFetch(30, response);
			expectDelayedText(await run({ fetch, streamFirstEventTimeoutMs: 5_000 }));
		});
	}

	it.each([
		["PI_OPENAI_STREAM_IDLE_TIMEOUT_MS", undefined],
		["PI_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS", 5_000],
	] as const)("allows %s to override the generic request setup timeout", async (name, streamIdleTimeoutMs) => {
		await withTimeoutEnvironment(name, async () => {
			const headers: Array<string | null> = [];
			const fetch = createDelayedFetch(30, responsesSse, (input, init) => {
				headers.push(getRequestHeader(input, init, "X-Stainless-Timeout"));
			});
			expectDelayedText(await responses({ fetch, streamIdleTimeoutMs }));
			expect(headers).toContain("1");
		});
	});

	it("lets PI_OPENAI_STREAM_IDLE_TIMEOUT_MS widen native Ollama request setup", async () => {
		await withTimeoutEnvironment("PI_OPENAI_STREAM_IDLE_TIMEOUT_MS", async () => {
			expectDelayedText(await ollama({ fetch: createDelayedFetch(30, createOllamaChatSuccessResponse) }));
		});
	});

	it.each([
		[openAI, responses],
		[azureAI, azure],
	] as const)("ignores no-progress events on %s", async (name, run) => {
		const result = await run({
			streamFirstEventTimeoutMs: 1_000,
			streamIdleTimeoutMs: 20,
			fetch: noProgress,
			providerRetryWait: async () => {},
		});
		expect(result).toMatchObject({ stopReason: "error", errorMessage: idleTimeout(name) });
		if (name === openAI) {
			expect(JSON.parse(JSON.stringify(result.content))).toEqual([
				{ type: "toolCall", id: "call_stalled|fc_stalled", name: "todo", arguments: {} },
			]);
		}
	});

	it("forwards the per-call first-event timeout through streamSimple", async () => {
		const result = await streamSimple(openAIResponsesModel, baseContext(), {
			...key,
			streamFirstEventTimeoutMs: 20,
			fetch: hanging,
		}).result();
		expect(result).toMatchObject({ stopReason: "error", errorMessage: firstTimeout(openAI) });
	});

	it("cancels the completions body when its first-event watchdog fires", async () => {
		let cancelled = false;
		const fetch: FetchImpl = async () =>
			openSse(undefined, {
				onCancel: () => {
					cancelled = true;
				},
			});
		const result = await completions({ fetch, streamFirstEventTimeoutMs: 20 });
		expect(result).toMatchObject({ stopReason: "error", errorMessage: firstTimeout("OpenAI completions") });
		expect(cancelled).toBe(true);
	});

	it("disarms the completions first-event watchdog before onResponse runs", async () => {
		let releaseHook: (() => void) | undefined;
		vi.useFakeTimers();
		try {
			const hookEntered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			releaseHook = gate.resolve;
			const fetchMock: FetchImpl = () =>
				Promise.resolve(createOpenAICompletionsSuccessResponse(openAICompletionsModel.id));
			const resultPromise = streamOpenAICompletions(openAICompletionsModel, baseContext(), {
				apiKey: "test-key",
				streamFirstEventTimeoutMs: 20,
				fetch: fetchMock,
				onResponse: async () => {
					hookEntered.resolve();
					await gate.promise;
				},
			}).result();

			await hookEntered.promise;
			for (let i = 0; i < 10; i++) await Promise.resolve();
			// A still-armed timer would abort the connected body while the hook
			// below is parked; nothing else in this path arms a timer, so zero
			// here proves the headers-arrival disarm ran before the hook.
			expect(vi.getTimerCount()).toBe(0);
			releaseHook();
			const result = await resultPromise;
			expectDelayedText(result);
		} finally {
			releaseHook?.();
			vi.useRealTimers();
		}
	});

	it.each([
		[openAI, responses],
		[azureAI, azure],
	] as const)("rejects premature SSE closure on %s", async (name, run) => {
		const result = await run({ fetch: async () => responsesSse("eof") });
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: `${name} stream closed before a terminal response event was received`,
			content: [{ type: "text", text: "Hello delayed", textSignature: '{"v":1,"id":"msg_delayed"}' }],
		});
	});

	it.each([
		["done", "stop"],
		["incomplete", "length"],
	] as const)("accepts response.%s as terminal", async (event, stopReason) => {
		const result = await responses({ fetch: async () => responsesSse(event) });
		expect(result).toMatchObject({
			stopReason,
			content: [{ type: "text", text: "Hello delayed", textSignature: '{"v":1,"id":"msg_delayed"}' }],
		});
		expect(result.errorMessage).toBeUndefined();
	});

	it.each([
		[{ streamIdleTimeoutMs: 20 }, noProgress, idleTimeout(openAI)],
		[
			{ streamFirstEventTimeoutMs: 20, streamIdleTimeoutMs: 5 },
			createDelayedFetch(30, responsesSse),
			firstTimeout(openAI),
		],
	] as const)("honors model compatibility budgets %j", async (compat, fetch, errorMessage) => {
		const model = buildModel({
			...openAIResponsesModel,
			provider: "custom",
			baseUrl: "https://example.com/v1",
			compat,
		});
		const result = await streamOpenAIResponses(model, baseContext(), { ...key, fetch }).result();
		expect(result).toMatchObject({ stopReason: "error", errorMessage });
	});

	it("keeps a local first-event disable after SSE headers arrive", async () => {
		vi.useFakeTimers();
		const localResponsesModel: Model<"openai-responses"> = buildModel({
			id: "slow-local-prefill",
			name: "Slow Local Prefill",
			api: "openai-responses",
			provider: "llama.cpp",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200000,
			maxTokens: 16384,
			compat: { streamFirstEventTimeoutMs: 0, streamIdleTimeoutMs: 20 },
		});
		const responseBody = new Uint8Array(await responsesSse().arrayBuffer());
		const bodyRead = Promise.withResolvers<void>();
		const releaseBody = Promise.withResolvers<void>();
		const fetchMock: FetchImpl = () => {
			const body = new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						bodyRead.resolve();
						await releaseBody.promise;
						controller.enqueue(responseBody);
						controller.close();
					},
				},
				{ highWaterMark: 0 },
			);
			return Promise.resolve(
				new Response(body, {
					status: 200,
					headers: sseHeaders,
				}),
			);
		};

		try {
			const resultPromise = streamOpenAIResponses(localResponsesModel, baseContext(), {
				apiKey: "test-key",
				fetch: fetchMock,
			}).result();
			await bodyRead.promise;
			for (let i = 0; i < 10; i++) await Promise.resolve();

			expect(vi.getTimerCount()).toBe(0);
			releaseBody.resolve();
			const result = await resultPromise;
			expectDelayedText(result);
		} finally {
			releaseBody.resolve();
			vi.useRealTimers();
		}
	});
});

describe("generic Responses localhost heartbeat smoke", () => {
	it.each([
		{
			name: "healthy long reasoning",
			created: true,
			frame: 'data: {"type":"codex.keepalive"}\n\n',
			error: undefined,
		},
		{
			name: "keepalives before first progress",
			created: false,
			frame: 'data: {"type":"codex.keepalive"}\n\n',
			error: "OpenAI responses stream timed out while waiting for the first event",
		},
		{
			name: "silence after created",
			created: true,
			frame: "",
			error: "OpenAI responses stream stalled while waiting for the next event",
		},
		{
			name: "unknown keepalive",
			created: true,
			frame: 'data: {"type":"keepalive"}\n\n',
			error: "OpenAI responses stream stalled while waiting for the next event",
		},
		{
			name: "SSE comment",
			created: true,
			frame: ": keepalive\n\n",
			error: "OpenAI responses stream stalled while waiting for the next event",
		},
		{
			name: "in-progress metadata",
			created: true,
			frame: 'data: {"type":"response.in_progress"}\n\n',
			error: "OpenAI responses stream stalled while waiting for the next event",
		},
	])(
		"uses the actual HTTP SSE consumer: $name",
		async ({ created, frame, error }) => {
			// 1:100 wall-clock scale: idle 60 s -> 600 ms; cadence 10 s -> 100 ms;
			// first progress 90 s -> 900 ms; healthy silence 180 s -> 1800 ms.
			// Real timers deliberately exercise the platform HTTP socket/SSE arrival race;
			// fake time cannot drive network I/O. Exact unscaled budgets are tested above
			// the transport boundary in stream-timeout-defaults.test.ts.
			const successPayload = await createOpenAIResponsesSuccessResponse().text();
			const encoder = new TextEncoder();
			const timers = new Set<NodeJS.Timeout>();
			let requests = 0;
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					expect(new URL(request.url).pathname).toBe("/v1/responses");
					requests++;
					let timer: NodeJS.Timeout;
					const body = new ReadableStream<Uint8Array>({
						start(controller) {
							if (created)
								controller.enqueue(
									encoder.encode('data: {"type":"response.created","response":{"id":"resp_heartbeat"}}\n\n'),
								);
							let ticks = 0;
							timer = setInterval(() => {
								ticks++;
								if (ticks === 18) {
									clearInterval(timer);
									timers.delete(timer);
									controller.enqueue(encoder.encode(successPayload));
									controller.close();
								} else if (frame) controller.enqueue(encoder.encode(frame));
							}, 100);
							timers.add(timer);
						},
						cancel() {
							clearInterval(timer);
							timers.delete(timer);
						},
					});
					return new Response(body, { headers: { "content-type": "text/event-stream" } });
				},
			});
			try {
				const result = await streamOpenAIResponses(
					{ ...openAIResponsesModel, baseUrl: `http://127.0.0.1:${server.port}/v1` },
					baseContext(),
					{ apiKey: "local-test-key", streamFirstEventTimeoutMs: 900, streamIdleTimeoutMs: 600 },
				).result();
				expect(requests).toBeGreaterThan(0);
				if (error) {
					expect(result.stopReason).toBe("error");
					expect(result.errorMessage).toBe(error);
				} else {
					expect(result.stopReason).toBe("stop");
					expect(getFirstTextContent(result)).toMatchObject({ text: "Hello delayed" });
				}
			} finally {
				for (const timer of timers) clearInterval(timer);
				server.stop(true);
			}
		},
		10_000,
	);
});

describe("generic Responses bounded heartbeat smoke", () => {
	it("caps a beating but hung producer at 300 semantic seconds", async () => {
		// Real HTTP I/O with a 100x Date.now scale drives the consumer's clock on
		// arriving heartbeat frames. Production budgets stay 60000/90000/300000 ms.
		// This deliberately exercises the platform socket, not a mocked forwarding path.
		const realNow = Date.now.bind(Date);
		const startedAt = realNow();
		vi.spyOn(Date, "now").mockImplementation(() => startedAt + (realNow() - startedAt) * 100);
		const timers = new Set<NodeJS.Timeout>();
		const encoder = new TextEncoder();
		let responseStartedAt = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				let timer: NodeJS.Timeout;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							responseStartedAt = Date.now();
							controller.enqueue(
								encoder.encode('data: {"type":"response.created","response":{"id":"resp_hung"}}\n\n'),
							);
							timer = setInterval(() => {
								controller.enqueue(encoder.encode('data: {"type":"codex.keepalive"}\n\n'));
							}, 100);
							timers.add(timer);
						},
						cancel() {
							clearInterval(timer);
							timers.delete(timer);
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		try {
			const result = await streamOpenAIResponses(
				{ ...openAIResponsesModel, baseUrl: `http://127.0.0.1:${server.port}/v1` },
				baseContext(),
				{ apiKey: "local-test-key", streamFirstEventTimeoutMs: 90_000, streamIdleTimeoutMs: 60_000 },
			).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toBe("OpenAI responses stream stalled while waiting for the next event");
			expect(Date.now() - responseStartedAt).toBeGreaterThanOrEqual(300_000);
			expect(Date.now() - responseStartedAt).toBeLessThan(330_000);
		} finally {
			for (const timer of timers) clearInterval(timer);
			server.stop(true);
			vi.restoreAllMocks();
		}
	}, 10_000);
});

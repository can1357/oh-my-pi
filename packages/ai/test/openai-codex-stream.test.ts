import { describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { completeSimple, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as codexAttestation from "@oh-my-pi/pi-ai/providers/openai-codex-attestation";
import {
	buildTransformedCodexRequestBody,
	createOpenAICodexCompatibilityMetadata,
	openCodexCompactionEventStream,
	type OpenAICodexCompactionStreamOptions,
	type OpenAICodexResponsesOptions,
	prewarmOpenAICodexResponses,
	streamOpenAICodexResponses,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import {
	getCodexProviderSessionState,
	getOpenAICodexTransportDetails,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexHistoryAfterCompaction,
} from "@oh-my-pi/pi-ai/providers/openai-codex-state";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	CodexCompactionRequestContext,
	Context,
	Model,
	Tool,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { isRecord } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";
import {
	CHATGPT_BACKEND,
	type CapturingFetch,
	captureFetch,
	codexResponseEvents,
	createCodexTestContext,
	createCodexTestModel,
	createCodexTestToken,
	createCompletedCodexSse,
	createNoProgressCodexSse,
	createSseTestModel,
	createStalledErrorResponse,
	createStatefulCodexSse,
	DEFAULT_USAGE,
	encodeWebSocketMessage,
	installCodexTestHooks,
	installScriptedWebSocket,
	installWebSocket,
	MockWebSocket,
	nextTurn,
	parseTurnMetadata,
	replyWithAnswer,
	requireRecord,
	runCodex,
	sseResponse,
	TEST_INSTALLATION_ID,
	toSse,
	type WsOptions,
	wsSession,
} from "./helpers/tai5";

installCodexTestHooks();

type Json = Record<string, unknown>;

const itemAdded = (item: Json, output_index?: number): Json => ({
	type: "response.output_item.added",
	output_index,
	item,
});
const itemDone = (item: Json, output_index?: number): Json => ({
	type: "response.output_item.done",
	output_index,
	item,
});
const completed = (response: Json = {}): Json => ({
	type: "response.completed",
	response: { id: "resp_1", status: "completed", usage: DEFAULT_USAGE, ...response },
});
const message = (id: string, status: "in_progress" | "completed", content: unknown[] = []): Json => ({
	type: "message",
	id,
	role: "assistant",
	status,
	content,
});
const functionCall = (fields: Json): Json => ({ type: "function_call", arguments: "", ...fields });
const argsDelta = (item_id: string | undefined, delta: string, output_index?: number): Json => ({
	type: "response.function_call_arguments.delta",
	item_id,
	output_index,
	delta,
});

/** Streams `events` as one SSE response per request and collects the emitted stream events. */
async function runCodexSseEvents(events: unknown[], context = createCodexTestContext()) {
	const fetchImpl = captureFetch(() => sseResponse(toSse(events)));
	const stream = streamOpenAICodexResponses(createSseTestModel(), context, {
		apiKey: createCodexTestToken(),
		fetch: fetchImpl,
	});
	const emitted: AssistantMessageEvent[] = [];
	for await (const event of stream) emitted.push(event);
	return { result: await stream.result(), emitted, requests: fetchImpl.requests };
}

/** Streams one Codex request over a websocket that answers it with `event`. */
async function runCodexWebSocketEvent(event: Json) {
	installScriptedWebSocket(socket => socket.sendJson(event));
	using options = wsSession("websocket-event");
	return runCodex(createCodexTestModel(), createCodexTestContext(), options);
}

/** `onConnect` hook: the handshake errors and closes before opening. */
function failOnConnect(socket: MockWebSocket): false {
	setTimeout(() => {
		socket.emit("error", new Event("error"));
		socket.emit("close", new Event("close"));
		socket.readyState = MockWebSocket.CLOSED;
	}, 0);
	return false;
}

const COMPACTION_TURN = {
	operationId: "fallback-compaction",
	trigger: "auto",
	reason: "context_limit",
	implementation: "responses",
	phase: "pre_turn",
	strategy: "memento",
} as const;

function toolResult(toolCallId: string, toolName: string, text = "ok"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	};
}

/** Context continuing `reply` within the same turn: the reply gains a tool call that a tool result answers. */
function withToolContinuation(context: Context, reply: AssistantMessage, callId = "call_meta|fc_meta"): Context {
	const call = { type: "toolCall" as const, id: callId, name: "todo", arguments: {} };
	return {
		...context,
		messages: [
			...context.messages,
			{ ...reply, stopReason: "toolUse", content: [...reply.content, call] },
			toolResult(callId, "todo"),
		],
	};
}

/** Runs consecutive user turns on one session; each turn replays the prior transcript plus the next prompt. */
async function runTurns(
	model: Model<"openai-codex-responses">,
	options: OpenAICodexResponsesOptions,
	prompts: Array<string | Context>,
	perTurn: (turn: number) => OpenAICodexResponsesOptions = () => ({}),
) {
	const replies: AssistantMessage[] = [];
	let context = createCodexTestContext();
	for (const [turn, prompt] of prompts.entries()) {
		if (typeof prompt !== "string") context = prompt;
		else context = turn === 0 ? createCodexTestContext(prompt) : nextTurn(context, replies[turn - 1]!, prompt);
		replies.push(await runCodex(model, context, { ...options, ...perTurn(turn) }));
	}
	return { replies, context };
}

const READ_FILE_CALL = functionCall({
	id: "fc_1",
	call_id: "call_1",
	name: "read_file",
	arguments: '{"path":"README.md"}',
});

/** Emits a completed response whose only output is the tool call `item`. */
function emitToolCallResponse(socket: MockWebSocket, responseId: string, item: Json = READ_FILE_CALL): void {
	socket.sendJson({ type: "response.created", response: { id: responseId } });
	socket.sendJson(itemAdded({ ...item, ...("input" in item ? { input: "" } : { arguments: "" }) }, 0));
	socket.sendJson(itemDone(item, 0));
	socket.sendJson(completed({ id: responseId }));
}

/** Appends `reply` and a tool result answering its first tool call. */
function answerToolCall(context: Context, reply: AssistantMessage, text = "file contents"): Context {
	const call = reply.content.find(block => block.type === "toolCall");
	if (!call) throw new Error("expected a tool call");
	return { ...context, messages: [...context.messages, reply, toolResult(call.id, call.name, text)] };
}
describe("openai-codex streaming", () => {
	it("notifies response observers of SSE metadata before reading the body", async () => {
		const model = createSseTestModel();
		const order: string[] = [];
		const onResponse = vi.fn(async () => {
			await Promise.resolve();
			order.push("observer");
		});
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					order.push("body");
					controller.enqueue(new TextEncoder().encode(createCompletedCodexSse("Hello")));
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		);
		const headers = {
			"content-type": "text/event-stream",
			"x-request-id": "req_sse",
			"x-codex-primary-used-percent": "42",
		};
		const result = await runCodex(model, createCodexTestContext(), {
			fetch: async () => new Response(body, { headers }),
			onResponse,
		});

		expect(result.stopReason).toBe("stop");
		expect(onResponse).toHaveBeenCalledTimes(1);
		expect(onResponse).toHaveBeenCalledWith({ status: 200, headers, requestId: "req_sse" }, model);
		expect(order).toEqual(["observer", "body"]);
	});

	it.each(["new", "prewarmed"])("notifies response observers once on a reused %s WebSocket", async opening => {
		const order: string[] = [];
		let upgrades = 0;
		let requests = 0;
		const upgradeHeaders = { "x-request-id": "req_upgrade", "x-codex-primary-used-percent": "43" };
		await using server = Bun.serve<undefined>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, server) {
				if (server.upgrade(request, { data: undefined, headers: upgradeHeaders })) {
					upgrades += 1;
					return;
				}
				return new Response("Expected a WebSocket upgrade", { status: 400 });
			},
			websocket: {
				message(socket) {
					order.push("request");
					for (const event of codexResponseEvents({ text: "Hello", responseId: `resp_${++requests}` })) {
						socket.send(JSON.stringify(event));
					}
				},
			},
		});
		const model = createCodexTestModel(server.url.href);
		const onResponse = vi.fn(async () => {
			await Promise.resolve();
			order.push("observer");
		});
		using options = wsSession("ws-response-observer", { onResponse, fetch: undefined });
		if (opening === "prewarmed")
			await prewarmOpenAICodexResponses(model, { ...options, captureResponseHeaders: true });
		const context = createCodexTestContext();
		const first = await runCodex(model, context, options);
		const second = await runCodex(model, nextTurn(context, first, "Next"), options);

		expect([first.stopReason, second.stopReason]).toEqual(["stop", "stop"]);
		expect(onResponse).toHaveBeenCalledTimes(1);
		expect(onResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				status: 101,
				headers: expect.objectContaining(upgradeHeaders),
				requestId: "req_upgrade",
				metadata: { transport: "websocket", phase: "handshake" },
			}),
			model,
		);
		expect(upgrades).toBe(1);
		expect(order).toEqual(["observer", "request", "request"]);
	});

	it("falls back to SSE after one rejected upgrade while a response observer inspects it", async () => {
		let upgrades = 0;
		await using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
					upgrades += 1;
					return new Response("Forbidden", { status: 403 });
				}
				return sseResponse(createCompletedCodexSse("Hello"), { "x-request-id": "req_sse" });
			},
		});
		const onResponse = vi.fn(async () => {});
		const model = createCodexTestModel(server.url.href);
		using options = wsSession("ws-rejected-observer", { onResponse, fetch: undefined });
		const result = await runCodex(model, createCodexTestContext(), options);

		expect(result.stopReason).toBe("stop");
		expect(upgrades).toBe(1);
		expect(onResponse).toHaveBeenCalledTimes(1);
		expect(onResponse).toHaveBeenCalledWith(expect.objectContaining({ status: 200, requestId: "req_sse" }), model);
	});

	it.each(["arguments.done", "output_item.done", "terminal"])(
		"refuses truncated final JSON via %s",
		async finalizer => {
			const raw = '{"path":"repaired.txt","content":"hello';
			const item = functionCall({ id: "fc_1", call_id: "call_1", name: "write" });
			const events: unknown[] = [itemAdded(item, 0), argsDelta("fc_1", raw, 0)];
			if (finalizer === "arguments.done") {
				events.push({
					type: "response.function_call_arguments.done",
					output_index: 0,
					item_id: "fc_1",
					arguments: raw,
				});
			}
			if (finalizer !== "terminal") events.push(itemDone({ ...item, arguments: raw }, 0));
			events.push(completed());
			const { result } = await runCodexSseEvents(events);

			expect(result.stopReason).toBe("toolUse");
			const call = result.content.find(block => block.type === "toolCall");
			if (!call) throw new Error("Expected tool call");
			expect(call.arguments).toEqual({ __parseError: expect.any(String), __rawJson: raw });
			expect(() =>
				validateToolArguments({ name: "write", description: "", parameters: { type: "object" } }, call),
			).toThrow("Tool call arguments are not valid JSON");
		},
	);

	it("normalizes Codex response endpoint base URLs", async () => {
		const fetchMock = captureFetch();
		for (const baseUrl of [
			undefined,
			CHATGPT_BACKEND,
			`${CHATGPT_BACKEND}/codex`,
			`${CHATGPT_BACKEND}/codex/responses`,
		]) {
			const model = { ...createCodexTestModel(baseUrl), preferWebsockets: false };
			await runCodex(model, createCodexTestContext(), { fetch: fetchMock });
		}
		expect(fetchMock.requests.map(request => request.url)).toEqual(
			Array(4).fill(`${CHATGPT_BACKEND}/codex/responses`),
		);
	});

	const proxyModelSpec = {
		id: "gpt-5.4-mini",
		provider: "codex-proxy",
		baseUrl: "http://127.0.0.1:2455/backend-api/codex",
	} as const;

	it("omits chatgpt account headers for opaque custom provider API keys", async () => {
		const fetchMock = captureFetch();
		const model = createCodexTestModel(undefined, { ...proxyModelSpec, preferWebsockets: false });
		await runCodex(model, createCodexTestContext(), { apiKey: "opaque-proxy-key", fetch: fetchMock });

		expect(fetchMock.requests).toHaveLength(1);
		const [{ url, headers }] = fetchMock.requests;
		expect(url).toBe("http://127.0.0.1:2455/backend-api/codex/responses");
		expect(headers.get("Authorization")).toBe("Bearer opaque-proxy-key");
		expect(headers.has("chatgpt-account-id")).toBe(false);
		expect(headers.get("originator")).toBe("omp");
		expect(headers.has("x-openai-internal-codex-residency")).toBe(false);
	});

	// A region-pinned enterprise workspace answers 401 when the client does not
	// declare the residency its token carries; a caller header still wins (proxies).
	it.each([
		["the token claim", "us", undefined, "us"],
		["no claim", undefined, undefined, null],
		["a caller-supplied header over the claim", "us", { "x-openai-internal-codex-residency": "eu" }, "eu"],
	] as const)("declares the workspace data residency from %s", async (_name, residency, headers, expected) => {
		const fetchMock = captureFetch();
		await runCodex(createSseTestModel(""), createCodexTestContext(), {
			apiKey: createCodexTestToken("acc_test", residency),
			headers,
			fetch: fetchMock,
		});
		expect(fetchMock.requests[0]?.headers.get("x-openai-internal-codex-residency")).toBe(expected);
	});

	it("sends websocket handshake auth and residency headers for opaque and ChatGPT keys", async () => {
		const ws = installScriptedWebSocket();
		using proxy = wsSession("opaque-ws-session", { apiKey: "opaque-proxy-key" });
		const opaque = await runCodex(createCodexTestModel(undefined, proxyModelSpec), createCodexTestContext(), proxy);
		using pinned = wsSession("residency-ws-session", { apiKey: createCodexTestToken("acc_test", "us") });
		await runCodex(createCodexTestModel(), createCodexTestContext(), pinned);

		expect(opaque.stopReason).toBe("stop");
		expect(ws.sockets[0]?.url).toBe("ws://127.0.0.1:2455/backend-api/codex/responses");
		expect(ws.headers(0)).toMatchObject({
			authorization: "Bearer opaque-proxy-key",
			"openai-beta": "responses_websockets=2026-02-06",
			originator: "omp",
		});
		expect(ws.headers(0)?.["chatgpt-account-id"]).toBeUndefined();
		expect(ws.headers(0)?.["x-openai-internal-codex-residency"]).toBeUndefined();
		expect(ws.headers(1)?.["x-openai-internal-codex-residency"]).toBe("us");
	});

	it("sends an async onPayload replacement body", async () => {
		const fetchMock = captureFetch();
		const input = [{ role: "user", content: [{ type: "input_text", text: "replacement" }] }];
		await runCodex(createSseTestModel(), createCodexTestContext(), {
			fetch: fetchMock,
			onPayload: async payload => ({
				...requireRecord(payload, "payload"),
				input,
				prompt_cache_key: "replacement-cache-key",
			}),
		});
		expect(fetchMock.requests[0]?.body).toMatchObject({ input, prompt_cache_key: "replacement-cache-key" });
	});

	it.each([
		["forwards textVerbosity", undefined, { textVerbosity: "low" }, { verbosity: "low" }, undefined],
		["omits optional controls by default", undefined, { reasoning: Effort.Medium }, undefined, { effort: "medium" }],
		[
			"honors disableReasoning on a lowest-effort model",
			"lowest-effort",
			{ reasoning: Effort.High, disableReasoning: true },
			undefined,
			{ effort: "low" },
		],
		[
			"honors disableReasoning on a none-effort model",
			"none-effort",
			{ reasoning: Effort.High, disableReasoning: true },
			undefined,
			{ effort: "none" },
		],
	] as const)("streamSimple %s", async (_name, disableMode, options, text, reasoning) => {
		const base = createSseTestModel();
		const model = disableMode ? { ...base, compat: { ...base.compat, reasoningDisableMode: disableMode } } : base;
		const fetchMock = captureFetch();
		const result = await streamSimple(model, createCodexTestContext(), {
			apiKey: createCodexTestToken(),
			fetch: fetchMock,
			...options,
		}).result();

		expect(result.stopReason).toBe("stop");
		const { body } = fetchMock.requests[0]!;
		expect(body.text).toEqual(text);
		if (reasoning) expect(body.reasoning).toEqual(reasoning);
	});

	it.each([
		[false, "disabled"],
		[true, "low"],
	] as const)("streamSimple distinguishes persistent from disableReasoning=%s", async (disableReasoning, expected) => {
		const model = createCodexTestModel(undefined, {
			id: "gpt-6.3-astra",
			preferWebsockets: false,
			compat: { reasoningDisableMode: "lowest-effort" },
			thinking: {
				mode: "effort",
				efforts: [Effort.Persistent, Effort.Low, Effort.High],
				effortMap: { persistent: "disabled" },
			},
		});
		const fetch = captureFetch();
		const result = await streamSimple(model, createCodexTestContext(), {
			apiKey: createCodexTestToken(),
			fetch,
			reasoning: Effort.Persistent,
			disableReasoning,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(fetch.requests[0]!.body.reasoning).toMatchObject({ effort: expected });
	});

	describe.each(["websocket", "sse"] as const)("%s streamed retry advice", transport => {
		it.each([
			["top-level headers", "top", { "Retry-After": "425" }, 425_000, undefined],
			["nested error headers", "error", { "retry-after": "436" }, 436_000, undefined],
			["response.failed headers", "response", { "retry-after-ms": "1500" }, 1500, undefined],
			["no headers", "top", {}, undefined, undefined],
			[
				"outer headers when nested advice is malformed",
				"response",
				{ "retry-after-ms": "later" },
				30_000,
				{ "Retry-After": "30" },
			],
			["nested headers over outer ones", "error", { "retry-after-ms": "1500" }, 1500, { "Retry-After": "30" }],
		] as const)("keeps the retry hint from %s", async (_name, placement, headers, expectedDelay, outerHeaders) => {
			const error = { code: "turn_rate_limit_exceeded", message: "Codex is at capacity, please try again later" };
			const failure: Json =
				placement === "response"
					? { type: "response.failed", response: { status: "failed", error: { ...error, headers } } }
					: {
							type: "error",
							status: 429,
							error: placement === "error" ? { ...error, headers } : error,
							...(placement === "top" ? { headers } : {}),
						};
			if (outerHeaders) failure.headers = outerHeaders;
			const result =
				transport === "sse" ? (await runCodexSseEvents([failure])).result : await runCodexWebSocketEvent(failure);
			expect(result.stopReason).toBe("error");
			expect(extractProviderRetryHint("openai-codex", result.errorMessage)).toBe(expectedDelay);
		});

		it.each([
			{ header: 30, expected: 3600 },
			{ header: 7200, expected: 7200 },
		])("honors the later quota deadline with Retry-After: $header", async ({ header, expected }) => {
			const now = Math.floor(Date.now() / 1000);
			vi.spyOn(Date, "now").mockReturnValue(now * 1000);
			const failure = {
				type: "response.failed",
				response: {
					status: "failed",
					error: {
						code: "usage_limit_reached",
						message: `Your limit will reset at ${new Date((now + 120) * 1000).toISOString()}`,
						resets_at: now + 3600,
					},
				},
				headers: { "Retry-After": String(header) },
			};
			const result =
				transport === "sse" ? (await runCodexSseEvents([failure])).result : await runCodexWebSocketEvent(failure);
			expect(result.stopReason).toBe("error");
			expect(extractProviderRetryHint("openai-codex", result.errorMessage)).toBe(expected * 1000);
		});

		it("does not turn a capacity error into an account quota wait", async () => {
			const failure = {
				type: "error",
				error: {
					code: "turn_rate_limit_exceeded",
					message: "Codex is at capacity, please try again later",
					resets_at: Math.floor(Date.now() / 1000) + 3600,
				},
				headers: { "Retry-After": "30" },
			};
			const result =
				transport === "sse" ? (await runCodexSseEvents([failure])).result : await runCodexWebSocketEvent(failure);
			expect(result.stopReason).toBe("error");
			expect(AIError.is(result.errorId, AIError.Flag.UsageLimit)).toBe(false);
			expect(extractProviderRetryHint("openai-codex", result.errorMessage)).toBe(30_000);
		});
	});

	it("surfaces result-bearing native images with stale generating status", async () => {
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const image = { type: "image_generation_call", id: "ig_1", status: "generating" };
		const { result, emitted } = await runCodexSseEvents([
			itemAdded({ ...image, result: null }, 0),
			itemDone({ ...image, result: data }, 0),
			completed(),
		]);
		expect(result.content).toEqual([{ type: "image", data, mimeType: "image/png" }]);
		expect(emitted.map(event => event.type)).toContain("image_end");
	});

	it.each([
		["absent terminal content preserves streamed text", ["Hello", " world"], undefined, "Hello world"],
		["empty terminal content preserves streamed text", ["Hello", " world"], [], "Hello world"],
		[
			"identical terminal text is not appended to streamed text",
			["Same text"],
			[{ type: "output_text", text: "Same text", annotations: [] }],
			"Same text",
		],
		[
			"terminal text replaces streamed text",
			["draft"],
			[{ type: "output_text", text: "final", annotations: [] }],
			"final",
		],
		[
			"explicit empty terminal text clears streamed text",
			["draft"],
			[{ type: "output_text", text: "", annotations: [] }],
			"",
		],
		[
			"terminal refusal replaces streamed text",
			["draft"],
			[{ type: "refusal", refusal: "I cannot help with that." }],
			"I cannot help with that.",
		],
	] as const)("finalizes message text when %s", async (_name, deltas, terminalContent, expectedText) => {
		const { content: _content, ...bareDone } = message("msg_1", "completed");
		const { result, emitted } = await runCodexSseEvents([
			itemAdded(message("msg_1", "in_progress"), 0),
			...deltas.map(delta => ({ type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta })),
			itemDone(terminalContent ? message("msg_1", "completed", [...terminalContent]) : bareDone, 0),
			completed(),
		]);
		expect(result.content.find(block => block.type === "text")?.text).toBe(expectedText);
		expect(emitted.flatMap(event => (event.type === "text_end" ? [event.content] : []))).toEqual([expectedText]);
	});

	it("keeps separate message output items from concatenating", async () => {
		const { result, emitted } = await runCodexSseEvents([
			itemAdded(message("msg_1", "in_progress"), 0),
			{ type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta: "First" },
			itemDone(message("msg_1", "completed"), 0),
			itemAdded(message("msg_2", "in_progress"), 1),
			{ type: "response.output_text.delta", output_index: 1, item_id: "msg_2", delta: "Second" },
			itemDone(message("msg_2", "completed"), 1),
			completed(),
		]);
		expect(result.content.flatMap(block => (block.type === "text" ? [block.text] : []))).toEqual(["First", "Second"]);
		expect(emitted.flatMap(event => (event.type === "text_end" ? [event.content] : []))).toEqual(["First", "Second"]);
	});

	it("routes interleaved reasoning, text, and computer items by stable keys", async () => {
		const computerItem = {
			type: "computer_call",
			id: "item_computer",
			call_id: "call_computer",
			actions: [{ type: "screenshot" }],
			pending_safety_checks: [{ id: "safe_interleaved" }],
			status: "completed",
		};
		const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
		const { result } = await runCodexSseEvents([
			itemAdded(reasoning, 0),
			{
				type: "response.reasoning_summary_part.added",
				output_index: 0,
				item_id: "rs_1",
				summary_index: 0,
				part: { type: "summary_text", text: "" },
			},
			itemAdded(message("msg_1", "in_progress"), 1),
			{
				type: "response.content_part.added",
				output_index: 1,
				item_id: "msg_1",
				part: { type: "output_text", text: "" },
			},
			itemAdded(computerItem, 2),
			{
				type: "response.reasoning_summary_text.delta",
				output_index: 0,
				item_id: "rs_1",
				summary_index: 0,
				delta: "think",
			},
			{ type: "response.output_text.delta", output_index: 1, item_id: "msg_1", delta: "answer" },
			itemDone(computerItem, 2),
			itemDone(reasoning, 0),
			itemDone(message("msg_1", "completed"), 1),
			completed(),
		]);
		expect(result.content.find(block => block.type === "thinking")?.thinking).toBe("think");
		expect(result.content.find(block => block.type === "text")?.text).toBe("answer");
		expect(result.content.find(block => block.type === "toolCall")?.providerMetadata).toEqual({
			type: "computer",
			providerItemId: "item_computer",
			actions: [{ type: "screenshot" }],
			pendingSafetyChecks: [{ id: "safe_interleaved" }],
		});
	});

	it("promotes a completed computer call on max-output truncation to tool use", async () => {
		const computerItem = {
			type: "computer_call",
			id: "item_computer",
			call_id: "call_computer",
			actions: [{ type: "screenshot" }],
			pending_safety_checks: [],
			status: "completed",
		};
		const { result } = await runCodexSseEvents([
			itemAdded(computerItem, 0),
			itemDone(computerItem, 0),
			{
				type: "response.incomplete",
				response: {
					id: "resp_1",
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
					usage: DEFAULT_USAGE,
				},
			},
		]);
		expect(result.stopReason).toBe("toolUse");
	});

	it.each([
		[
			"summary deltas when the done item has no summary text",
			{
				type: "response.reasoning_summary_text.delta",
				output_index: 0,
				item_id: "rs_1",
				summary_index: 0,
				delta: "streamed",
			},
		],
		[
			"raw reasoning text deltas",
			{ type: "response.reasoning_text.delta", output_index: 0, item_id: "rs_1", delta: "streamed" },
		],
	])("preserves streamed reasoning from %s", async (_name, delta) => {
		const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
		const { result } = await runCodexSseEvents([itemAdded(reasoning, 0), delta, itemDone(reasoning, 0), completed()]);
		expect(result.content.find(block => block.type === "thinking")?.thinking).toBe("streamed");
	});

	it("maps end_turn=false on the terminal event to a pause_turn stop", async () => {
		const commentary = {
			...message("msg_1", "completed", [{ type: "output_text", text: "Scanning first." }]),
			phase: "commentary",
		};
		const toolCall = functionCall({
			id: "fc_1",
			call_id: "call_1",
			name: "read_file",
			arguments: '{"path":"README.md"}',
		});
		const run = async (item: Json, endTurn: boolean) =>
			(
				await runCodexSseEvents([
					itemAdded({
						...item,
						status: "in_progress",
						...(item.type === "message" ? { content: [] } : { arguments: "" }),
					}),
					itemDone(item),
					completed({ end_turn: endTurn }),
				])
			).result;

		const paused = await run(commentary, false);
		expect(paused.stopReason).toBe("stop");
		expect(paused.stopDetails).toEqual({ type: "pause_turn" });
		const finished = await run(commentary, true);
		expect(finished.stopReason).toBe("stop");
		expect(finished.stopDetails).toBeUndefined();
		// Tool calls already continue the loop; the pause marker must not double-trigger it.
		const toolUse = await run(toolCall, false);
		expect(toolUse.stopReason).toBe("toolUse");
		expect(toolUse.stopDetails).toBeUndefined();
	});

	it("persists final tool-call args when SSE finalizes via output_item.done without an args.done event", async () => {
		// The second small delta stays under the throttled parser's growth
		// threshold, so only output_item.done can persist the full arguments.
		const item = functionCall({ id: "fc_1", call_id: "call_1", name: "read_file" });
		const { result } = await runCodexSseEvents([
			itemAdded(item),
			argsDelta("fc_1", '{"path":"'),
			argsDelta("fc_1", 'README.md"}'),
			itemDone({ ...item, arguments: '{"path":"README.md"}' }),
			completed(),
		]);
		const toolCall = result.content.find(c => c.type === "toolCall");
		if (toolCall?.type !== "toolCall") throw new Error("expected a finalized toolCall block");
		expect(toolCall.arguments).toEqual({ path: "README.md" });
		expect(toolCall).not.toHaveProperty("partialJson");
		expect(toolCall).not.toHaveProperty("lastParseLen");
	});

	it("keeps namespaced function and custom tool calls from output_item.done", async () => {
		const fnItem = functionCall({ id: "fc_ns", call_id: "call_ns", name: "wait", namespace: "functions" });
		const customItem = {
			type: "custom_tool_call",
			id: "ctc_ns",
			call_id: "call_exec",
			name: "exec",
			namespace: "functions",
		};
		const { result, emitted } = await runCodexSseEvents([
			itemAdded(fnItem),
			itemDone({ ...fnItem, arguments: '{"cell_id":"cell_1"}' }),
			itemAdded({ ...customItem, input: "" }),
			itemDone({ ...customItem, input: "ok" }),
			completed(),
		]);
		const expected = [
			expect.objectContaining({ name: "wait", namespace: "functions" }),
			expect.objectContaining({ name: "exec", namespace: "functions" }),
		];
		expect(emitted.flatMap(event => (event.type === "toolcall_end" ? [event.toolCall] : []))).toEqual(expected);
		expect(result.content.filter(part => part.type === "toolCall")).toEqual(expected);
	});

	it.each([
		{
			name: "streamed deltas and an empty arguments done",
			deltas: ['{"path": ', '"README.md"}'],
			done: "",
			late: [],
		},
		{
			name: "streamed deltas and no arguments done",
			deltas: ['{"path": ', '"README.md"}'],
			done: undefined,
			late: [],
		},
		{ name: "only a full arguments done", deltas: [], done: '{"path": "README.md"}', late: [] },
		{
			name: "a full arguments done and a late delta",
			deltas: ['{"path": "README.md"}'],
			done: '{"path": "README.md"}',
			late: [" "],
		},
	])(
		"keeps tool-call args from $name when output_item.done carries empty arguments",
		async ({ deltas, done, late }) => {
			const item = functionCall({ id: "fc_1", call_id: "call_1", name: "read_file" });
			const events: unknown[] = [itemAdded(item), ...deltas.map(text => argsDelta("fc_1", text))];
			if (done !== undefined)
				events.push({ type: "response.function_call_arguments.done", item_id: "fc_1", arguments: done });
			events.push(...late.map(text => argsDelta("fc_1", text)), itemDone(item), completed());
			const { result } = await runCodexSseEvents(events);
			const toolCall = result.content.find(block => block.type === "toolCall");
			if (toolCall?.type !== "toolCall") throw new Error("expected a finalized toolCall block");
			expect(toolCall.arguments).toEqual({ path: "README.md" });
		},
	);

	it("persists lenient-repaired tool-call args on the native history item (#14155)", async () => {
		const item = functionCall({ id: "fc_1", call_id: "call_1", name: "bash" });
		const { result } = await runCodexSseEvents([
			itemAdded(item),
			itemDone({ ...item, arguments: '{"command": "pwd", "name": , "ready": null}' }),
			completed(),
		]);
		const toolCall = result.content.find(c => c.type === "toolCall");
		if (toolCall?.type !== "toolCall") throw new Error("expected a finalized toolCall block");
		const payload = result.providerPayload;
		if (payload?.type !== "openaiResponsesHistory") throw new Error("expected native Responses history");
		const nativeCall = payload.items.find(entry => entry.type === "function_call");
		expect(JSON.parse(String(nativeCall?.arguments))).toEqual(toolCall.arguments);
	});

	function toolCallsByName(content: AssistantMessage["content"]) {
		return new Map(content.flatMap(block => (block.type === "toolCall" ? [[block.name, block] as const] : [])));
	}

	function toolcallEndIndexes(emitted: AssistantMessageEvent[]) {
		return Object.fromEntries(
			emitted.flatMap(event => (event.type === "toolcall_end" ? [[event.toolCall.name, event.contentIndex]] : [])),
		);
	}

	it("routes interleaved function-call argument deltas to the matching open item (#2619)", async () => {
		// Each concurrently open call keeps its own arguments and content index;
		// a stale delta after its item closed is dropped.
		const taskArgs = '{"ops":[{"op":"start","task":"X"}]}';
		const otherArgs = '{"input":"hello"}';
		const task = functionCall({ id: "fc_task", call_id: "call_task", name: "task" });
		const other = functionCall({ id: "fc_other", call_id: "call_other", name: "other" });
		const { result, emitted } = await runCodexSseEvents([
			itemAdded(task, 0),
			itemAdded(other, 1),
			argsDelta("fc_task", taskArgs.slice(0, 12), 0),
			argsDelta("fc_other", otherArgs.slice(0, 10), 1),
			argsDelta("fc_task", taskArgs.slice(12), 0),
			argsDelta("fc_other", otherArgs.slice(10), 1),
			itemDone({ ...other, arguments: otherArgs }, 1),
			argsDelta("fc_other", "STALE", 1),
			itemDone({ ...task, arguments: taskArgs }, 0),
			completed(),
		]);
		const calls = toolCallsByName(result.content);
		expect(calls.size).toBe(2);
		expect(calls.get("task")?.arguments).toEqual({ ops: [{ op: "start", task: "X" }] });
		expect(calls.get("other")?.arguments).toEqual({ input: "hello" });
		expect(JSON.stringify(result.content)).not.toContain("STALE");
		expect(toolcallEndIndexes(emitted)).toEqual({ task: 0, other: 1 });
	});

	it("uses output_index to finalize idless function and custom tool calls", async () => {
		const taskArgs = '{"tasks":[{"assignment":"fix it"}]}';
		const patchInput = "*** Begin Patch\n*** End Patch";
		const task = functionCall({ call_id: "call_task", name: "task" });
		const patch = { type: "custom_tool_call", call_id: "call_patch", name: "apply_patch", input: "" };
		const { result, emitted } = await runCodexSseEvents([
			itemAdded(task, 0),
			itemAdded(patch, 1),
			itemDone({ ...patch, input: patchInput }, 1),
			itemDone({ ...task, arguments: taskArgs }, 0),
			completed(),
		]);
		const calls = toolCallsByName(result.content);
		expect(calls.get("task")?.arguments).toEqual({ tasks: [{ assignment: "fix it" }] });
		expect(calls.get("apply_patch")?.arguments).toEqual({ input: patchInput });
		expect(toolcallEndIndexes(emitted)).toEqual({ task: 0, apply_patch: 1 });
	});

	it("reads custom calls through their format: drops an admitted closer, keeps an owned one", async () => {
		const parameters = type({ input: "string" });
		const tools: Tool[] = [
			{ name: "edit", description: "", parameters, customFormat: { syntax: "lark", definition: "start: /.+/s" } },
			{
				name: "apply_patch",
				description: "",
				parameters,
				customFormat: { syntax: "lark", definition: 'start: "*** Begin Patch\\n*** End Patch"' },
			},
		];
		const patchInput = "*** Begin Patch\n*** End Patch";
		const edit = { type: "custom_tool_call", call_id: "call_edit", name: "edit", input: "" };
		const patch = { type: "custom_tool_call", call_id: "call_patch", name: "apply_patch", input: "" };
		const { result } = await runCodexSseEvents(
			[
				itemAdded(edit, 0),
				itemAdded(patch, 1),
				itemDone({ ...edit, input: "@@:open a.ts\n*** End Patch\n" }, 0),
				itemDone({ ...patch, input: patchInput }, 1),
				completed(),
			],
			{ ...createCodexTestContext(), tools },
		);
		const calls = toolCallsByName(result.content);
		expect(calls.get("edit")?.arguments).toEqual({ input: "@@:open a.ts\n" });
		expect(calls.get("apply_patch")?.arguments).toEqual({ input: patchInput });
	});

	it("keeps an interior closer but drops a split trailing closer from streamed custom input", async () => {
		const edit = { type: "custom_tool_call", id: "ctc_edit", call_id: "call_edit", name: "edit", input: "" };
		const tool: Tool = {
			name: edit.name,
			description: "",
			parameters: type({ input: "string" }),
			customFormat: { syntax: "lark", definition: "start: /.+/s // End Patch is optional on the wire" },
		};
		const deltas = ["@@:open a.ts\n*** End Patch", "\nmore\n*** End", " Patch\n"];
		const { result } = await runCodexSseEvents(
			[
				itemAdded(edit),
				...deltas.map(delta => ({ type: "response.custom_tool_call_input.delta", item_id: edit.id, delta })),
				itemDone(edit),
				completed(),
			],
			{ ...createCodexTestContext(), tools: [tool] },
		);
		expect(toolCallsByName(result.content).get(edit.name)?.arguments).toEqual({
			input: "@@:open a.ts\n*** End Patch\nmore\n",
		});
	});

	it("routes fully keyless deltas/done to the latest open item via currentEntry", async () => {
		// Legacy/proxy stream: no item id and no output_index anywhere.
		const taskArgs = '{"tasks":[{"assignment":"keyless"}]}';
		const task = functionCall({ call_id: "call_keyless", name: "task" });
		const { result } = await runCodexSseEvents([
			itemAdded(task),
			argsDelta(undefined, taskArgs.slice(0, 12)),
			argsDelta(undefined, taskArgs.slice(12)),
			itemDone({ ...task, arguments: taskArgs }),
			completed(),
		]);
		const call = result.content.find(c => c.type === "toolCall");
		expect(call?.name).toBe("task");
		expect(call?.arguments).toEqual({ tasks: [{ assignment: "keyless" }] });
	});

	it("prefers a later id-only current item over an older output_index entry on unkeyed events", async () => {
		const idOnlyArgs = '{"input":"id-only-current"}';
		const older = functionCall({ call_id: "call_old", name: "older" });
		const newer = functionCall({ id: "fc_id_only", call_id: "call_new", name: "newer" });
		const { result } = await runCodexSseEvents([
			itemAdded(older, 0),
			itemAdded(newer),
			argsDelta(undefined, idOnlyArgs),
			itemDone({ ...newer, arguments: idOnlyArgs }),
			itemDone({ ...older, arguments: "{}" }, 0),
			completed(),
		]);
		const calls = toolCallsByName(result.content);
		expect(calls.get("newer")?.arguments).toEqual({ input: "id-only-current" });
		expect(calls.get("older")?.arguments).toEqual({});
	});

	it("waits for caller abort when SSE streams only no-progress status events", async () => {
		const controller = new AbortController();
		const stream = streamOpenAICodexResponses(createSseTestModel(), createCodexTestContext(), {
			apiKey: createCodexTestToken(),
			fetch: captureFetch(request => createNoProgressCodexSse(request.signal)),
			signal: controller.signal,
		});
		for await (const event of stream) {
			if (event.type === "toolcall_start") controller.abort();
		}
		const result = await stream.result();

		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).not.toBe("OpenAI Codex SSE stream stalled while waiting for the next event");
		expect(JSON.parse(JSON.stringify(result.content))).toEqual([
			{ type: "toolCall", id: "call_stalled|fc_stalled", name: "todo", arguments: {} },
		]);
	});

	it.each(["sse", "websocket"] as const)(
		"reports the caller's abort reason on an aborted %s request",
		async transport => {
			const controller = new AbortController();
			const abort = () => controller.abort("Interrupted by user");
			installScriptedWebSocket(abort);
			using options = wsSession("interrupted-websocket", {
				signal: controller.signal,
				fetch: captureFetch(request => {
					queueMicrotask(abort);
					return createNoProgressCodexSse(request.signal);
				}),
			});
			const model = transport === "sse" ? createSseTestModel() : createCodexTestModel();
			const result = await runCodex(model, createCodexTestContext(), options);

			expect(result.stopReason).toBe("aborted");
			expect(result.errorMessage).toBe("Interrupted by user");
		},
	);

	it("parses websocket JSON from non-string payloads", async () => {
		installScriptedWebSocket(socket => {
			const frames = codexResponseEvents({ text: "Hello binary", terminalType: "response.done" }).map(
				encodeWebSocketMessage,
			);
			const asArrayBuffer = (bytes: Uint8Array) =>
				bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
			// Exercise every payload shape the production decoder must accept.
			socket.sendMessage(asArrayBuffer(frames[0]!));
			socket.sendMessage(frames[1]);
			socket.sendMessage(Buffer.from(frames[2]!));
			socket.sendMessage(Buffer.from(frames[3]!));
			socket.sendMessage(asArrayBuffer(frames[4]!));
		});
		using options = wsSession("ws-binary-payload-session");
		const result = await runCodex(createCodexTestModel(), createCodexTestContext(), options);
		expect(result.content.find(block => block.type === "text")?.text).toBe("Hello binary");
		expect(result.stopReason).toBe("stop");
	});

	it("forwards websocket frames through onSseEvent for the raw-SSE debug viewer", async () => {
		installScriptedWebSocket(socket => socket.emitCodexResponse({ text: "Observed", responseId: "resp_obs" }));
		const observed: Array<{ event: string | null; data: string; raw: string[] }> = [];
		using options = wsSession("ws-observer-session", {
			onSseEvent: event => observed.push({ event: event.event, data: event.data, raw: [...event.raw] }),
		});
		const result = await runCodex(createCodexTestModel(), createCodexTestContext(), options);

		expect(result.stopReason).toBe("stop");
		const [outbound, ...inbound] = observed;
		expect(outbound?.raw[0]).toMatch(/^: ws → /);
		expect(inbound.map(e => e.event)).toEqual([
			"response.output_item.added",
			"response.content_part.added",
			"response.output_text.delta",
			"response.output_item.done",
			"response.done",
		]);
		for (const event of inbound) {
			expect(event.raw).toEqual([`: ws ← ${event.event}`, `event: ${event.event}`, `data: ${event.data}`]);
			expect(JSON.parse(event.data)).toMatchObject({ type: event.event });
		}
	});

	it("distinguishes an omitted Codex cache counter from an explicit miss without changing input accounting", async () => {
		const usage = { input_tokens: 1200, output_tokens: 1, total_tokens: 1201 };
		const omitted = await runCodexSseEvents([completed({ usage })]);
		const miss = await runCodexSseEvents([
			completed({ usage: { ...usage, input_tokens_details: { cached_tokens: 0 } } }),
		]);
		expect(omitted.result.usage).toMatchObject({ input: 1200, cacheRead: 0, cacheReadMissing: true });
		expect(miss.result.usage).toMatchObject({ input: 1200, cacheRead: 0 });
		expect(miss.result.usage.cacheReadMissing).toBeUndefined();
	});

	it("separates websocket terminal orchestration usage from prompt cache buckets", async () => {
		installScriptedWebSocket(socket =>
			socket.sendJson({
				type: "response.done",
				response: {
					id: "resp_usage",
					status: "completed",
					usage: {
						input_tokens: 185_853,
						output_tokens: 29,
						total_tokens: 185_882,
						input_tokens_details: {
							cached_tokens: 180_224,
							orchestration_input_tokens: 5_629,
							orchestration_input_cached_tokens: 0,
						},
					},
				},
			}),
		);
		const model = createCodexTestModel(undefined, {
			cost: { input: 1000, output: 2000, cacheRead: 500, cacheWrite: 0 },
		});
		using options = wsSession("ws-orchestration-usage-session");
		const { usage } = await runCodex(model, createCodexTestContext(), options);

		expect(usage).toMatchObject({ input: 0, cacheRead: 180_224, output: 29, totalTokens: 185_882 });
		expect(usage.orchestration).toEqual({ input: 5_629 });
		expect(usage.cost.input).toBeCloseTo(5.629, 8);
		expect(usage.cost.cacheRead).toBeCloseTo(90.112, 8);
	});

	it("omits request-body headers and replaces stale beta headers for websocket handshakes", async () => {
		const ws = installScriptedWebSocket(socket =>
			socket.sendJson({
				type: "response.done",
				response: { id: "resp_ws", status: "completed", usage: DEFAULT_USAGE },
			}),
		);
		using options = wsSession("ws-header-session", {
			headers: {
				accept: "application/json",
				"content-type": "application/json",
				"OpenAI-Beta": "responses=experimental",
				"openai-beta": "responses=stale",
			},
		});
		await runCodex(createCodexTestModel(), createCodexTestContext(), options);

		const headers = ws.headers() ?? {};
		expect(headers.accept).toBeUndefined();
		expect(headers["content-type"]).toBeUndefined();
		expect(headers["openai-beta"]).toBe("responses_websockets=2026-02-06");
		expect(Object.keys(headers).filter(key => key.toLowerCase() === "openai-beta")).toHaveLength(1);
	});

	it.each([
		["the provider proxy", { PI_PROXY_CODEX_PROXY_TEST: "socks5://127.0.0.1:7890" }, "socks5://127.0.0.1:7890"],
		["HTTPS_PROXY", { HTTPS_PROXY: "http://127.0.0.1:7890" }, "http://127.0.0.1:7890"],
		["ALL_PROXY", { ALL_PROXY: "socks5://127.0.0.1:7891" }, "socks5://127.0.0.1:7891"],
		[
			"NO_PROXY bypass",
			{ PI_PROXY_CODEX_PROXY_TEST: "http://127.0.0.1:7890", NO_PROXY: "chatgpt.com:443" },
			undefined,
		],
	] as const)("passes %s to websocket handshakes", async (_name, env, expected) => {
		Object.assign(Bun.env, env);
		const ws = installScriptedWebSocket();
		using options = wsSession("ws-proxy-session");
		await prewarmOpenAICodexResponses(
			createCodexTestModel(CHATGPT_BACKEND, { provider: "codex-proxy-test" }),
			options,
		);
		expect(ws.sockets[0]?.options?.proxy).toBe(expected);
	});

	it("sends the Responses Lite marker on the upgrade and in response.create client_metadata", async () => {
		const ws = installScriptedWebSocket(socket => socket.emitCodexResponse({ text: "Hi", responseId: "resp_lite" }));
		using options = wsSession("ws-lite-session", {
			responsesLite: true,
			clientMetadata: {
				workspace_kind: "repo",
				parent_turn_id: "forged-parent-turn",
				"x-codex-turn-metadata": '{"thread_id":"caller"}',
			},
			parentTurnId: "turn_parent-1",
		});
		const result = await runCodex(createCodexTestModel(), createCodexTestContext(), options);

		expect(result.stopReason).toBe("stop");
		const headers = ws.headers() ?? {};
		expect(headers["x-openai-internal-codex-responses-lite"]).toBe("true");
		expect(ws.requests).toHaveLength(1);
		expect(ws.requests[0]?.type).toBe("response.create");
		const metadata = requireRecord(ws.requests[0]?.client_metadata, "client_metadata");
		const turnMetadata = parseTurnMetadata(metadata);
		expect(metadata).toMatchObject({
			session_id: "ws-lite-session",
			ws_request_header_x_openai_internal_codex_responses_lite: "true",
			"x-codex-installation-id": TEST_INSTALLATION_ID,
		});
		expect(metadata.workspace_kind).toBeUndefined();
		expect(turnMetadata).toMatchObject({
			installation_id: TEST_INSTALLATION_ID,
			session_id: "ws-lite-session",
			thread_id: metadata.thread_id,
			turn_id: metadata.turn_id,
			window_id: metadata["x-codex-window-id"],
			request_kind: "turn",
			workspace_kind: "repo",
		});
		// `parent_turn_id` is reserved: only the first-class option feeds it, in both projections.
		expect(metadata.parent_turn_id).toBe("turn_parent-1");
		expect(turnMetadata.parent_turn_id).toBe("turn_parent-1");
		expect(headers["x-codex-installation-id"]).toBeUndefined();
		expect(metadata.session_id).toBe(headers["session-id"]);
		expect(metadata.thread_id).toBe(headers["thread-id"]);
		expect(metadata["x-codex-window-id"]).toBe(headers["x-codex-window-id"]);
		expect(metadata["x-codex-turn-metadata"]).toBe(headers["x-codex-turn-metadata"]);
	});

	it("streams SSE responses into AssistantMessageEventStream", async () => {
		const token = createCodexTestToken();
		const textSignature = JSON.stringify({ v: 1, id: "msg_1", phase: "commentary" });
		const events = codexResponseEvents({ text: "Hello" }).map(event =>
			isRecord(event.item) ? { ...event, item: { ...event.item, phase: "commentary" } } : event,
		);
		const fetchMock = captureFetch(() => sseResponse(toSse(events)));
		const model = createCodexTestModel(CHATGPT_BACKEND, { id: "gpt-5.1-codex", preferWebsockets: false });
		const stream = streamOpenAICodexResponses(model, createCodexTestContext(), { apiKey: token, fetch: fetchMock });
		const seen = new Set<string>();
		for await (const event of stream) {
			seen.add(event.type);
			if (event.type === "text_start") {
				const block = event.partial.content[event.contentIndex];
				expect(block?.type === "text" && block.textSignature).toBe(textSignature);
			}
			if (event.type === "done") {
				expect(event.message.content.find(c => c.type === "text")).toMatchObject({ text: "Hello", textSignature });
			}
		}

		expect([...seen]).toEqual(expect.arrayContaining(["text_start", "text_delta", "done"]));
		const [{ url, headers }] = fetchMock.requests;
		expect(url).toBe(`${CHATGPT_BACKEND}/codex/responses`);
		expect(headers.get("Authorization")).toBe(`Bearer ${token}`);
		expect(headers.get("chatgpt-account-id")).toBe("acc_test");
		expect(headers.get("originator")).toBe("omp");
		expect(headers.get("accept")).toBe("text/event-stream");
		expect(headers.has("x-api-key")).toBe(false);
	});

	it("sends the default service_tier and routing hint over SSE when requested", async () => {
		const fetchMock = captureFetch(() => sseResponse(createCompletedCodexSse("Hello")));
		const model = createCodexTestModel(CHATGPT_BACKEND, { id: "gpt-5.1-codex", preferWebsockets: false });
		const result = await runCodex(model, createCodexTestContext(), { fetch: fetchMock, serviceTier: "default" });

		expect(result.stopReason).toBe("stop");
		expect(fetchMock.requests[0]?.body.service_tier).toBe("default");
		// codex-rs `x-codex-routing-hint`: model plus the explicit tier.
		expect(fetchMock.requests[0]?.headers.get("x-codex-routing-hint")).toBe("model=gpt-5.1-codex;tier=default");
	});

	it.each([
		{
			name: "nested input_tokens_details.cache_write_tokens_details",
			usage: {
				input_tokens: 200,
				output_tokens: 50,
				total_tokens: 300,
				input_tokens_details: {
					cached_tokens: 100,
					cache_write_tokens_details: { ttl_30m_tokens: 60, ttl_12h_tokens: 40 },
				},
			},
		},
		{
			name: "top-level cache_write_tokens_details when the scalar is absent",
			usage: {
				input_tokens: 200,
				output_tokens: 50,
				total_tokens: 300,
				input_tokens_details: { cached_tokens: 100 },
				cache_write_tokens_details: { ttl_30m_tokens: 60, ttl_12h_tokens: 40 },
			},
		},
	])(
		"attributes Codex cache-write TTL buckets from a terminal response.completed event ($name)",
		async ({ usage }) => {
			const { result } = await runCodexSseEvents([
				{
					type: "response.output_item.added",
					item: {
						type: "message",
						id: "msg_1",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "Hello" }],
					},
				},
				{ type: "response.completed", response: { status: "completed", usage } },
			]);
			expect(result.stopReason).toBe("stop");
			expect(result.usage).toMatchObject({ cacheWrite: 100, cacheRead: 100, input: 0, output: 50 });
		},
	);

	// 5 input tokens at $1/MTok and 3 output at $2/MTok, times the tier multiplier.
	it.each([
		[
			"priority at the provider's baked 2.5x",
			"gpt-5.1-codex",
			"priority",
			"priority",
			"priority",
			[0.0000125, 0.000015],
			1,
		],
		["a served scale tier without pricing it", "gpt-5.5", "scale", "scale", "scale", [0.000005, 0.000006], undefined],
		[
			"ultrafast at Astra's baked 8x over its $10/$50 card",
			"gpt-6-astra",
			"ultrafast",
			"ultrafast",
			"ultrafast",
			[0.0004, 0.0012],
			undefined,
		],
		// The backend echoes `default` on turns it serves Fast; neither that nor `auto` overrides the sent tier.
		[
			"requested priority when the response echoes default",
			"gpt-5.5",
			"priority",
			"default",
			"priority",
			[0.0000125, 0.000015],
			1,
		],
		[
			"requested priority when the response echoes auto",
			"gpt-5.5",
			"priority",
			"auto",
			"priority",
			[0.0000125, 0.000015],
			1,
		],
		[
			"an unrequested turn echoing default at standard rates",
			"gpt-5.5",
			undefined,
			"default",
			"default",
			[0.000005, 0.000006],
			0,
		],
	] as const)("bills %s", async (_name, id, requested, echoed, recorded, [input, output], premiumRequests) => {
		const model = createCodexTestModel(CHATGPT_BACKEND, {
			id,
			preferWebsockets: false,
			cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
		});
		const events = [
			itemAdded(message("msg_1", "completed", [{ type: "output_text", text: "Hello" }])),
			completed({ service_tier: echoed }),
		];
		const result = await runCodex(model, createCodexTestContext(), {
			fetch: async () => sseResponse(toSse(events)),
			serviceTier: requested,
		});

		expect(result.serviceTier).toBe(recorded);
		expect(result.usage.cost.input).toBeCloseTo(input, 12);
		expect(result.usage.cost.output).toBeCloseTo(output, 12);
		if (premiumRequests !== undefined) expect(result.usage.premiumRequests).toBe(premiumRequests);
	});

	it("fails truncated SSE streams that never emit a terminal response event", async () => {
		const { result, requests } = await runCodexSseEvents(codexResponseEvents({ text: "Hello" }).slice(0, -1));
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("terminal completion event");
		expect(AIError.retriable(result.errorId)).toBe(true);
		expect(requests).toHaveLength(1);
	});

	it("retries a replay-safe SSE stream that ends before its terminal event", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const fetchMock = captureFetch((_request, index) =>
			sseResponse(
				index === 0
					? toSse([{ type: "response.created", response: { id: "resp_truncated", status: "in_progress" } }])
					: createCompletedCodexSse("Hello after retry"),
			),
		);
		const result = await runCodex(createSseTestModel(), createCodexTestContext(), { fetch: fetchMock });

		expect(fetchMock.requests).toHaveLength(2);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("Hello after retry");
	});

	it("stops reading SSE responses after a terminal response event", async () => {
		const { result } = await runCodexSseEvents([
			...codexResponseEvents({ text: "Hello", terminalType: "response.done" }),
			{ type: "response.failed", code: "server_error", message: "late failure after terminal event" },
		]);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("Hello");
	});

	it("surfaces 429 errors after retry budget checks without body reuse failures", async () => {
		const fetchMock = captureFetch(
			() =>
				new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "too many requests" } }), {
					status: 429,
					headers: { "content-type": "application/json", "retry-after": "600" },
				}),
		);
		const result = await runCodex(createSseTestModel(), createCodexTestContext(), { fetch: fetchMock });

		expect(fetchMock.requests).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage?.toLowerCase()).toContain("rate limit");
		expect(result.errorMessage).not.toContain("Body already used");
	});

	const INCOMPLETE_CHUNKED_READ =
		"peer closed connection without sending complete message body (incomplete chunked read)";
	const UPSTREAM_STREAM_BREAK = {
		type: "response.failed",
		response: {
			status: "failed",
			error: {
				code: "upstream_stream_break",
				message: "Upstream stream ended prematurely; safe to retry",
			},
		},
	};

	it.each([
		[
			"model_error",
			{
				type: "error",
				code: "model_error",
				message: "An error occurred while processing your request. You can retry your request.",
			},
		],
		[
			"proxied Python HTTP/2 reset",
			{
				type: "error",
				error: { type: "api_error", message: "<StreamReset stream_id:1283, error_code:2, remote_reset:True>" },
			},
		],
		[
			"proxied Python HTTP/1.1 interruption",
			{ type: "response.failed", response: { error: { type: "api_error", message: INCOMPLETE_CHUNKED_READ } } },
		],
		[
			"gateway upstream truncation",
			{
				type: "error",
				code: "upstream_stream_truncated",
				message: "upstream stream ended before a completion event; this turn may be incomplete",
			},
		],
		["gateway upstream stream break", UPSTREAM_STREAM_BREAK],
	])("completeSimple retries transient %s SSE events before surfacing an error", async (_label, errorEvent) => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const fetchMock = captureFetch((_request, index) =>
			sseResponse(index === 0 ? toSse([errorEvent]) : createCompletedCodexSse("Hello after retry")),
		);
		const model = createCodexTestModel(CHATGPT_BACKEND, { id: "gpt-5.1-codex", preferWebsockets: false });
		const result = await completeSimple(model, createCodexTestContext(), {
			apiKey: createCodexTestToken(),
			fetch: fetchMock,
		});

		expect(fetchMock.requests).toHaveLength(2);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("Hello after retry");
	});

	it.each([
		["whitespace text", "text_delta", codexResponseEvents({ text: " " }).slice(0, 3)],
		[
			"thinking",
			"thinking_delta",
			[
				itemAdded({ type: "reasoning", id: "rs_partial", summary: [] }),
				{
					type: "response.reasoning_summary_part.added",
					item_id: "rs_partial",
					summary_index: 0,
					part: { type: "summary_text", text: "" },
				},
				{ type: "response.reasoning_summary_text.delta", item_id: "rs_partial", summary_index: 0, delta: "think" },
			],
		],
		[
			"a tool call",
			"toolcall_end",
			[
				itemAdded(functionCall({ id: "fc_partial", call_id: "call_partial", name: "test" })),
				itemDone(functionCall({ id: "fc_partial", call_id: "call_partial", name: "test", arguments: "{}" })),
			],
		],
	] as const)(
		"preserves delivered %s when a proxied chunked response is interrupted",
		async (_label, deliveredType, events) => {
			vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			const { result, emitted, requests } = await runCodexSseEvents([
				...events,
				{ type: "error", error: { type: "api_error", message: INCOMPLETE_CHUNKED_READ } },
			]);
			const eventTypes = emitted.map(event => event.type);
			expect(requests).toHaveLength(1);
			expect(result.stopReason).toBe("error");
			expect(eventTypes).toContain(deliveredType);
			expect(eventTypes.at(-1)).toBe("error");
			expect(result.errorMessage).toContain("incomplete chunked read");
		},
	);

	it.each([
		["text", "text_delta", codexResponseEvents({ text: "Partial answer" }).slice(0, 3)],
		[
			"a tool call",
			"toolcall_start",
			[itemAdded(functionCall({ id: "fc_partial", call_id: "call_partial", name: "test" }))],
		],
	] as const)("does not replay delivered %s after upstream_stream_break", async (_label, deliveredType, events) => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { result, emitted, requests } = await runCodexSseEvents([...events, UPSTREAM_STREAM_BREAK]);

		expect(requests).toHaveLength(1);
		expect(emitted.filter(event => event.type === deliveredType)).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("upstream_stream_break");
	});

	it.each([
		["whitespace text", "text_delta", codexResponseEvents({ text: " " }).slice(0, 3)],
		[
			"thinking",
			"thinking_delta",
			[
				itemAdded({ type: "reasoning", id: "rs_partial", summary: [] }),
				{ type: "response.reasoning_summary_text.delta", item_id: "rs_partial", summary_index: 0, delta: "think" },
			],
		],
	] as const)(
		"hands a gateway truncation after delivered %s to the session retry without replaying it",
		async (_label, deliveredType, events) => {
			const { result, emitted, requests } = await runCodexSseEvents([
				...events,
				{
					type: "error",
					code: "upstream_stream_truncated",
					message: "upstream stream ended before a completion event",
				},
			]);
			expect(requests).toHaveLength(1);
			expect(emitted.filter(event => event.type === deliveredType)).toHaveLength(1);
			expect(result.stopReason).toBe("error");
			expect(AIError.retriable(result.errorId)).toBe(true);
		},
	);

	/** Fetch result that never resolves and rejects with the request signal's abort reason. */
	function pendingUntilAbort(signal: AbortSignal | undefined): Promise<Response> {
		if (!signal) throw new Error("expected Codex request signal");
		const { promise, reject } = Promise.withResolvers<Response>();
		if (signal.aborted) reject(signal.reason);
		else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		return promise;
	}

	it("retries a pre-response watchdog timeout with a fresh attempt signal", async () => {
		vi.useFakeTimers();
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const firstAttempt = Promise.withResolvers<void>();
		const fetchMock = captureFetch((request, index) => {
			if (index > 0) return sseResponse(createStatefulCodexSse("Recovered", "resp_watchdog_retry"));
			const pending = pendingUntilAbort(request.signal);
			firstAttempt.resolve();
			return pending;
		});
		const resultPromise = runCodex(createSseTestModel(), createCodexTestContext(), {
			fetch: fetchMock,
			streamFirstEventTimeoutMs: 10,
		});
		await firstAttempt.promise;
		vi.advanceTimersByTime(10);
		const result = await resultPromise;

		const [first, second] = fetchMock.requests.map(request => request.signal);
		expect(fetchMock.requests).toHaveLength(2);
		expect(first).not.toBe(second);
		expect(first?.aborted).toBe(true);
		expect(first?.reason).toBeInstanceOf(DOMException);
		expect(first?.reason).toHaveProperty("name", "TimeoutError");
		expect(second?.aborted).toBe(false);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("Recovered");
	});

	/** Fetch whose first `stalls` responses are empty 200 SSE bodies that never send an event. */
	function stallingFetch(stalls: number) {
		return captureFetch((request, index) => {
			if (index >= stalls)
				return sseResponse(createStatefulCodexSse("Recovered after empty SSE stall", "resp_retry"));
			if (!request.signal) throw new Error("expected Codex request signal");
			const signal = request.signal;
			return new Response(
				new ReadableStream<Uint8Array>(
					{
						start(controller) {
							signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
						},
						pull() {
							// Let the pending read return to the iterator so it can arm the
							// SSE first-event watchdog before advancing the clock.
							queueMicrotask(() => vi.advanceTimersByTime(10));
						},
					},
					{ highWaterMark: 0 },
				),
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
	}

	it("recovers an empty SSE watchdog timeout without inheriting the aborted transport", async () => {
		vi.useFakeTimers();
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const fetchMock = stallingFetch(1);
		const result = await runCodex(createSseTestModel(), createCodexTestContext(), {
			fetch: fetchMock,
			streamFirstEventTimeoutMs: 10,
		});

		expect(fetchMock.requests).toHaveLength(2);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("Recovered after empty SSE stall");
	});

	it("exhausts the provider retry budget on repeated empty SSE stalls", async () => {
		vi.useFakeTimers();
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const fetchMock = stallingFetch(Number.POSITIVE_INFINITY);
		const result = await runCodex(createSseTestModel(), createCodexTestContext(), {
			fetch: fetchMock,
			streamFirstEventTimeoutMs: 10,
		});

		expect(fetchMock.requests).toHaveLength(6);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("timed out while waiting for the first event");
		expect(AIError.is(result.errorId, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
	});

	it("honors caller cancellation during backoff after an empty SSE stall", async () => {
		vi.useFakeTimers();
		const callerAbort = new AbortController();
		const wait = scheduler.wait.bind(scheduler);
		vi.spyOn(scheduler, "wait").mockImplementation((delay, options) => {
			queueMicrotask(() => callerAbort.abort());
			return wait(delay, options);
		});
		const fetchMock = stallingFetch(Number.POSITIVE_INFINITY);
		const result = await runCodex(createSseTestModel(), createCodexTestContext(), {
			fetch: fetchMock,
			signal: callerAbort.signal,
			streamFirstEventTimeoutMs: 10,
		});

		expect(fetchMock.requests).toHaveLength(1);
		expect(result.stopReason).toBe("aborted");
	});

	it.each([
		["non-retryable 403 parsed by CodexApiError.fromResponse", 403],
		["retryable 503 inspected by fetchWithRetry", 503],
	] as const)("bounds a stalled error body with the pre-response deadline (%s, #12664)", async (_label, status) => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const callerAbort = new AbortController();
		const fetchMock = captureFetch(request => createStalledErrorResponse(status, request.signal));
		const resultPromise = runCodex(createSseTestModel(), createCodexTestContext(), {
			fetch: fetchMock,
			signal: callerAbort.signal,
			streamFirstEventTimeoutMs: 10,
		});
		const backstop = Promise.withResolvers<never>();
		// Platform-clock backstop: fails the test (instead of hanging) if the body stays stuck.
		const backstopTimer = setTimeout(() => {
			callerAbort.abort();
			backstop.reject(new Error("stalled error body exceeded the test backstop"));
		}, 1_000);
		try {
			const result = await Promise.race([resultPromise, backstop.promise]);
			expect(fetchMock.requests).toHaveLength(1);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("timed out");
		} finally {
			clearTimeout(backstopTimer);
		}
	});

	it.each([
		[undefined, 6],
		[2, 2],
		[2.9, 2],
		[0, 1],
		[0.5, 1],
		[Number.NaN, 1],
		[Number.POSITIVE_INFINITY, 1],
	])("bounds Codex SSE socket-close attempts for codexSseMaxAttempts=%p", async (codexSseMaxAttempts, expected) => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const fetchMock = captureFetch(() => {
			throw new TypeError(
				"The socket connection was closed unexpectedly. For more information, pass `verbose: true`",
			);
		});
		const result = await runCodex(createSseTestModel(), createCodexTestContext(), {
			fetch: fetchMock,
			codexSseMaxAttempts,
		});

		expect(fetchMock.requests).toHaveLength(expected);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("socket connection was closed unexpectedly");
	});

	it("names the host and cause when the Codex SSE transport rejects", async () => {
		const result = await runCodex(createSseTestModel(), createCodexTestContext(), {
			fetch: async () => {
				throw Object.assign(new TypeError("getaddrinfo ETIMEOUT chatgpt.com"), { code: "ETIMEOUT" });
			},
			codexSseMaxAttempts: 1,
		});
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("No internet connection: couldn't reach chatgpt.com");
	});

	it("does not retry a caller abort before response headers", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const fetchMock = captureFetch(request => {
			const pending = pendingUntilAbort(request.signal);
			started.resolve();
			return pending;
		});
		const resultPromise = runCodex(createSseTestModel(), createCodexTestContext(), {
			fetch: fetchMock,
			signal: controller.signal,
			streamFirstEventTimeoutMs: 60_000,
		});
		await started.promise;
		controller.abort();
		const result = await resultPromise;

		expect(fetchMock.requests).toHaveLength(1);
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Request was aborted");
	});

	it("sets the session-id header and prompt_cache_key when sessionId is provided", async () => {
		const fetchMock = captureFetch();
		const model = createCodexTestModel(CHATGPT_BACKEND, { id: "gpt-5.1-codex", preferWebsockets: false });
		await runCodex(model, createCodexTestContext(), { sessionId: "test-session-123", fetch: fetchMock });

		const [{ headers, body }] = fetchMock.requests;
		expect(body.prompt_cache_key).toBe("test-session-123");
		expect(headers.get("session-id")).toBe("test-session-123");
		expect(headers.get("x-client-request-id")).toBe("test-session-123");
		// Proxies reject underscore header names; only codex-rs's hyphenated ones go out.
		expect([...headers.keys()].filter(name => name.includes("_"))).toEqual([]);
	});

	it("omits the client-request-id header when sessionId is not provided", async () => {
		const fetchMock = captureFetch();
		await runCodex(createSseTestModel(), createCodexTestContext(), { fetch: fetchMock });
		expect(fetchMock.requests[0]?.headers.has("x-client-request-id")).toBe(false);
	});

	it("keeps prompt_cache_key separate from Codex conversation headers", async () => {
		const fetchMock = captureFetch();
		const model = createCodexTestModel(CHATGPT_BACKEND);
		const options = { fetch: fetchMock, sessionId: "side-channel-session", promptCacheKey: "main-session-cache" };
		await runCodex(model, createCodexTestContext(), options);
		await runCodex(model, createCodexTestContext(), { ...options, cacheRetention: "none" });

		for (const { headers } of fetchMock.requests) {
			expect(headers.get("session-id")).toBe("side-channel-session");
			expect(headers.get("x-client-request-id")).toBe("side-channel-session");
		}
		expect(fetchMock.requests.map(request => request.body.prompt_cache_key)).toEqual([
			"main-session-cache",
			undefined,
		]);
	});

	it("routes a side request with its parent's cache affinity while keeping its own identity", async () => {
		// The backend derives prompt-cache affinity from the session headers.
		const fetchMock = captureFetch();
		const side = {
			fetch: fetchMock,
			sessionId: "main-session:side:1",
			parentSessionId: "main-session",
			preferWebsockets: false,
		};
		await runCodex(createCodexTestModel(CHATGPT_BACKEND), createCodexTestContext(), side);
		// Caching off: nothing to reuse, so the side request keeps its own route.
		await runCodex(createCodexTestModel(CHATGPT_BACKEND), createCodexTestContext(), {
			...side,
			cacheRetention: "none",
		});
		const [{ headers, body }, uncached] = fetchMock.requests;
		expect(headers.get("session-id")).toBe("main-session");
		expect(headers.get("x-client-request-id")).toBe("main-session:side:1");
		expect(requireRecord(body.client_metadata, "client_metadata").session_id).toBe("main-session:side:1");
		expect(uncached?.headers.get("session-id")).toBe("main-session:side:1");
	});

	it("applies cache retention resolution to direct Codex request body construction", async () => {
		const model = createCodexTestModel();
		const context = createCodexTestContext();
		const cacheKey = async (options: OpenAICodexResponsesOptions) =>
			(await buildTransformedCodexRequestBody(model, context, options)).prompt_cache_key;

		expect(await cacheKey({ promptCacheKey: "disabled-cache", cacheRetention: "none" })).toBeUndefined();
		expect(await cacheKey({ sessionId: "disabled-session", cacheRetention: "none" })).toBeUndefined();
		await withEnv({ PI_CACHE_RETENTION: "none" }, async () => {
			expect(await cacheKey({ sessionId: "environment-session" })).toBeUndefined();
			expect(await cacheKey({ promptCacheKey: "explicit-cache", cacheRetention: "short" })).toBe("explicit-cache");
		});
	});

	it("omits unsupported sampling keys from the Codex Responses body (#3117)", async () => {
		// The Codex backend answers 400 `Unsupported parameter` for any of these keys.
		const fetchMock = captureFetch();
		await runCodex(createSseTestModel(), createCodexTestContext(), {
			fetch: fetchMock,
			temperature: 0.2,
			topP: 0.9,
			topK: 40,
			minP: 0.05,
			presencePenalty: 0.1,
			frequencyPenalty: 0.1,
			repetitionPenalty: 1.1,
			stopSequences: ["STOP"],
		});
		const { body } = fetchMock.requests[0]!;
		for (const key of [
			"temperature",
			"top_p",
			"top_k",
			"min_p",
			"presence_penalty",
			"frequency_penalty",
			"repetition_penalty",
			"stop",
			"stop_sequences",
		]) {
			expect(body).not.toHaveProperty(key);
		}
	});

	it("rejects gpt-5.3-codex minimal reasoning effort instead of clamping", async () => {
		const model = createCodexTestModel(CHATGPT_BACKEND, { id: "gpt-5.3-codex", preferWebsockets: false });
		const response = await runCodex(model, createCodexTestContext(), { fetch: captureFetch(), reasoning: "minimal" });
		expect(response.stopReason).toBe("error");
		expect(response.errorMessage).toContain("Supported efforts: low, medium, high, xhigh");
	});

	it("falls back to SSE when websocket connect fails", async () => {
		const ws = installScriptedWebSocket(undefined, { onConnect: failOnConnect });
		const fetchMock = captureFetch();
		using options = wsSession("ws-session", { fetch: fetchMock });
		const model = createCodexTestModel(CHATGPT_BACKEND);
		const result = await runCodex(model, createCodexTestContext(), options);

		expect(result.stopReason).toBe("stop");
		expect(ws.headers()?.["openai-beta"]).toStartWith("responses_websockets=");
		expect(fetchMock.requests).toHaveLength(1);
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			lastTransport: "sse",
			websocketDisabled: true,
			fallbackCount: 1,
		});
	});

	it("recovers from SSE with one full websocket request, then resumes image-free deltas", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const ws = installScriptedWebSocket(undefined, {
			onConnect: (socket, index) => (index === 0 ? failOnConnect(socket) : undefined),
		});
		const fetch = captureFetch();
		using options = wsSession("ws-recover", { fetch });
		const model = createCodexTestModel(CHATGPT_BACKEND, { input: ["text", "image"] });
		const context = createCodexTestContext();
		context.messages.push({
			role: "user",
			content: [{ type: "image", data: "AQIDBA==", mimeType: "image/png" }],
			timestamp: start,
		});
		const { replies } = await runTurns(model, options, [context, "wait", "SSE only", "recover", "delta"], turn => {
			clock.mockReturnValue(start + [0, 59_999, 60_000, 60_001, 60_002][turn]);
			return turn === 2 ? { preferWebsockets: false } : {};
		});
		expect(replies.map(reply => reply.stopReason)).toEqual(["stop", "stop", "stop", "stop", "stop"]);
		expect(fetch.requests).toHaveLength(3);
		expect(ws.sockets).toHaveLength(2);
		expect(ws.requests.map(request => request.previous_response_id)).toEqual([undefined, "resp_1"]);
		expect(JSON.stringify(ws.requests[0]?.input)).toContain("AQIDBA==");
		expect(JSON.stringify(ws.requests[1]?.input)).not.toContain("AQIDBA==");
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			websocketDisabled: false,
			fallbackCount: 1,
			canAppend: true,
		});
	});

	function dropSocket(socket: MockWebSocket): void {
		socket.readyState = MockWebSocket.CLOSED;
		socket.emit("close", new CloseEvent("close", { code: 1006 }));
	}

	function recoverySession(onSend: Parameters<typeof installScriptedWebSocket>[0]) {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const ws = installScriptedWebSocket(onSend, {
			onConnect: (socket, index) => (index === 0 ? failOnConnect(socket) : undefined),
		});
		const fetch = captureFetch();
		const model = createCodexTestModel(CHATGPT_BACKEND, { input: ["text", "image"] });
		const context = createCodexTestContext();
		context.messages.push({
			role: "user",
			content: [{ type: "image", data: "AQIDBA==", mimeType: "image/png" }],
			timestamp: start,
		});
		return { ws, fetch, model, context, at: (ms: number) => clock.mockReturnValue(start + ms) };
	}

	it("reserves the only recovery upload before awaiting attestation", async () => {
		const { ws, fetch, model, context, at } = recoverySession(dropSocket);
		using options = wsSession("ws-probe-overlap", { fetch });
		await runCodex(model, context, options);
		at(60_000);
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<undefined>();
		vi.spyOn(codexAttestation, "getCodexAttestationHeader").mockImplementationOnce(() => {
			started.resolve();
			return resume.promise;
		});
		const probe = runCodex(model, context, options);
		await started.promise;
		try {
			expect((await runCodex(model, context, options)).stopReason).toBe("stop");
			expect(ws.sockets).toHaveLength(1);
			expect(fetch.requests).toHaveLength(2);
		} finally {
			resume.resolve(undefined);
		}
		expect((await probe).stopReason).toBe("stop");
		expect(ws.requests).toHaveLength(1);
		expect(JSON.stringify(ws.requests[0]?.input)).toContain("AQIDBA==");
		expect(fetch.requests).toHaveLength(3);
		expect(getOpenAICodexTransportDetails(model, options).fallbackCount).toBe(2);
	});

	it("replays a retryable provider error on a recovery probe only over SSE", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { ws, fetch, model, context, at } = recoverySession(socket => {
			socket.sendJson({
				type: "error",
				code: "server_error",
				message: "An error occurred while processing your request.",
			});
		});
		using options = wsSession("ws-probe-provider-error", { fetch });
		await runCodex(model, context, options);
		at(60_000);
		expect((await runCodex(model, context, options)).stopReason).toBe("stop");
		expect(ws.requests).toHaveLength(1);
		expect(JSON.stringify(ws.requests[0]?.input)).toContain("AQIDBA==");
		expect(fetch.requests).toHaveLength(2);
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			fallbackCount: 2,
			websocketDisabled: true,
		});
	});

	it("does not replay a probe provider error after streaming text", async () => {
		const { ws, fetch, model, context, at } = recoverySession(socket => {
			for (const event of codexResponseEvents({ text: "Partial" }).slice(0, 3)) socket.sendJson(event);
			socket.sendJson({
				type: "error",
				code: "server_error",
				message: "An error occurred while processing your request.",
			});
		});
		using options = wsSession("ws-probe-committed", { fetch });
		await runCodex(model, context, options);
		at(60_000);
		const result = await runCodex(model, context, options);
		expect(result.stopReason).toBe("error");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "Partial" }));
		expect(ws.requests).toHaveLength(1);
		expect(fetch.requests).toHaveLength(1);
	});

	it("restarts cooldown after a shared compaction probe drops even when binary input forbids replay", async () => {
		const { ws, fetch, model, context, at } = recoverySession(dropSocket);
		using options = wsSession("ws-probe-compaction", { fetch });
		await runCodex(model, context, options);
		at(60_000);
		const compact = async () => {
			const events = await openCodexCompactionEventStream(
				model,
				{
					model: model.id,
					input: [
						{
							type: "message",
							role: "user",
							content: [{ type: "input_image", image_url: "data:image/png;base64,AQIDBA==" }],
						},
						{ type: "compaction_trigger" },
					],
				},
				{ ...options, isolateCompactionTransport: false, responsesLite: false, allowPostSendSseReplay: false },
			);
			for await (const _event of events) {
				/* drain the stream */
			}
		};
		await expect(compact()).rejects.toThrow(/websocket closed/i);
		expect(fetch.requests).toHaveLength(1);
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			fallbackCount: 2,
			websocketDisabled: true,
		});
		await compact();
		expect(ws.requests).toHaveLength(1);
		expect(fetch.requests).toHaveLength(2);
	});

	it("releases the recovery claim on cancellation without extending cooldown", async () => {
		const controller = new AbortController();
		const { ws, fetch, model, context, at } = recoverySession((socket, request, index) => {
			if (index === 0) controller.abort();
			else replyWithAnswer(socket, request, index);
		});
		using options = wsSession("ws-probe-cancel", { fetch });
		await runCodex(model, context, options);
		at(60_000);
		expect((await runCodex(model, context, { ...options, signal: controller.signal })).stopReason).toBe("aborted");
		expect((await runCodex(model, context, options)).stopReason).toBe("stop");
		expect(ws.requests).toHaveLength(2);
		expect(fetch.requests).toHaveLength(1);
		expect(getOpenAICodexTransportDetails(model, options).fallbackCount).toBe(1);
	});

	it.each([
		["15000", 15_000, 30_000],
		["300000", 300_000, 300_000],
		["bad", 60_000, 120_000],
		["0", 60_000, 120_000],
		["600000", 300_000, 300_000],
	] as const)("applies the initial websocket cooldown override %s", async (value, initial, next) => {
		await withEnv({ PI_CODEX_WEBSOCKET_FALLBACK_COOLDOWN_MS: value }, async () => {
			const { ws, fetch, model, context, at } = recoverySession(dropSocket);
			using options = wsSession("ws-probe-config", { fetch });
			for (const ms of [0, initial - 1, initial, initial + next - 1, initial + next]) {
				at(ms);
				expect((await runCodex(model, context, options)).stopReason).toBe("stop");
				expect(ws.requests).toHaveLength(ms < initial ? 0 : ms < initial + next ? 1 : 2);
			}
		});
	});

	it("limits repeated failures to one websocket probe per window and caps the wait at five minutes", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const ws = installScriptedWebSocket(undefined, { onConnect: failOnConnect });
		const fetch = captureFetch();
		using options = wsSession("ws-persistent-failure", { fetch });
		const model = createCodexTestModel(CHATGPT_BACKEND);
		for (const [attempt, seconds] of [0, 60, 180, 420, 720, 1020].entries()) {
			const boundary = start + seconds * 1000;
			if (attempt > 0) {
				clock.mockReturnValue(boundary - 1);
				expect((await runCodex(model, createCodexTestContext(), options)).stopReason).toBe("stop");
				expect(ws.sockets).toHaveLength(attempt);
			}
			clock.mockReturnValue(boundary);
			expect((await runCodex(model, createCodexTestContext(), options)).stopReason).toBe("stop");
			expect(ws.sockets).toHaveLength(attempt + 1);
		}
		expect(fetch.requests).toHaveLength(11);
	});

	it("backs off failed websocket probes and resets the delay after a successful turn", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const ws = installScriptedWebSocket(undefined, {
			onConnect: (socket, index) => (index === 2 || index === 4 ? undefined : failOnConnect(socket)),
		});
		const fetch = captureFetch();
		using options = wsSession("ws-backoff", { fetch });
		const model = createCodexTestModel(CHATGPT_BACKEND);
		const turns = [0, 60_000, 120_000, 180_000, 240_000, 300_000];
		for (const elapsed of turns) {
			clock.mockReturnValue(start + elapsed);
			expect((await runCodex(model, createCodexTestContext(), options)).stopReason).toBe("stop");
		}
		expect(ws.sockets).toHaveLength(5);
		expect(fetch.requests).toHaveLength(4);
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			websocketDisabled: false,
			fallbackCount: 3,
			lastTransport: "websocket",
		});
	});

	/** Opens a websocket compaction stream and resolves the error its first read rejects with. */
	async function compactionError(
		model: Model<"openai-codex-responses">,
		options: Omit<OpenAICodexCompactionStreamOptions, "isolateCompactionTransport" | "responsesLite"> &
			Partial<Pick<OpenAICodexCompactionStreamOptions, "isolateCompactionTransport" | "responsesLite">>,
		beforeRead?: () => void,
	): Promise<unknown> {
		try {
			const events = await openCodexCompactionEventStream(
				model,
				{ model: model.id, input: [{ type: "compaction_trigger" }] },
				{
					...options,
					isolateCompactionTransport: options.isolateCompactionTransport ?? false,
					responsesLite: options.responsesLite ?? false,
				},
			);
			beforeRead?.();
			await events.next();
		} catch (error) {
			return error;
		}
		throw new Error("Compaction must reject");
	}

	it.each(["during handshake", "before request", "during request"] as const)(
		"preserves timeout classification when compaction is aborted %s",
		async phase => {
			const controller = new AbortController();
			const timeout = new DOMException("The operation timed out.", "TimeoutError");
			class TimeoutWebSocket extends MockWebSocket {
				constructor(url: string, options?: WsOptions) {
					super(url, options);
					if (phase === "during handshake") queueMicrotask(() => controller.abort(timeout));
					else this.scheduleOpen();
				}
				override send(): void {
					controller.abort(timeout);
				}
				override close(): void {
					super.close();
					this.emit("close", { code: 1000 } as CloseEvent);
				}
			}
			installWebSocket(TimeoutWebSocket);
			const fetchMock = captureFetch();
			using options = wsSession(`compaction-timeout-${phase}`, { signal: controller.signal, fetch: fetchMock });
			const error = await compactionError(createCodexTestModel(), options, () => {
				if (phase === "before request") controller.abort(timeout);
			});
			expect(AIError.is(AIError.classify(error), AIError.Flag.Timeout)).toBe(true);
			expect(fetchMock.requests).toHaveLength(0);
		},
	);

	it("keeps caller cancellation distinct from a compaction timeout", async () => {
		const controller = new AbortController();
		installScriptedWebSocket(() => controller.abort());
		const fetchMock = captureFetch();
		using options = wsSession("compaction-caller-cancel", { signal: controller.signal, fetch: fetchMock });
		const error = await compactionError(createCodexTestModel(), options);
		expect(error).toBeInstanceOf(Error);
		expect(AIError.is(AIError.classify(error), AIError.Flag.Timeout)).toBe(false);
		expect(fetchMock.requests).toHaveLength(0);
	});

	it("carries fatal websocket fallback into isolated compaction transport", async () => {
		const ws = installScriptedWebSocket(undefined, { onConnect: failOnConnect });
		const fetchMock = captureFetch();
		using options = wsSession("ws-fatal-fallback-session", { fetch: fetchMock });
		const model = createCodexTestModel(CHATGPT_BACKEND);
		await runCodex(model, createCodexTestContext(), options);
		const compacted = await runCodex(model, createCodexTestContext(), {
			...options,
			codexCompaction: COMPACTION_TURN,
		});

		expect(compacted.stopReason).toBe("stop");
		expect(ws.sockets).toHaveLength(1);
		expect(fetchMock.requests).toHaveLength(2);
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			lastTransport: "sse",
			websocketDisabled: true,
			fallbackCount: 1,
		});
	});

	const midTurnCompaction = (operationId: string): CodexCompactionRequestContext => ({
		...COMPACTION_TURN,
		operationId,
		phase: "mid_turn",
	});

	it("isolates compaction transport and preserves main mid-turn state", async () => {
		const ws = installScriptedWebSocket(
			(socket, _request, index) => {
				if (index === 2) {
					socket.sendJson({
						type: "response.failed",
						response: { error: { code: "invalid_request_error", message: "isolated compaction failed" } },
					});
					return;
				}
				socket.emitCodexResponse({ text: "Hello WS", responseId: `resp_ws_${index + 1}` });
			},
			{
				onConnect: socket => {
					socket.handshakeHeaders = {
						"x-codex-turn-state": "ws-turn-state-1",
						"x-models-etag": "models-etag-1",
						"x-reasoning-included": "true",
					};
					return undefined;
				},
			},
		);
		const fetchMock = captureFetch();
		using options = wsSession("ws-handshake-session", { fetch: fetchMock });
		const model = createCodexTestModel(CHATGPT_BACKEND);
		const context = createCodexTestContext();
		const first = await runCodex(model, context, options);
		expect(ws.sockets[0]?.readyState).toBe(MockWebSocket.OPEN);

		const success = midTurnCompaction("isolated-success");
		const isolatedSuccess = await runCodex(model, createCodexTestContext(), { ...options, codexCompaction: success });
		expect(isolatedSuccess.stopReason).toBe("stop");
		expect(ws.sockets.map(socket => socket.readyState)).toEqual([MockWebSocket.OPEN, MockWebSocket.CLOSED]);
		expect(ws.headers(1)).toMatchObject({
			"x-codex-turn-state": "ws-turn-state-1",
			"x-models-etag": "models-etag-1",
		});
		resetOpenAICodexHistoryAfterCompaction({ ...options, compaction: success });

		const isolatedFailure = await runCodex(model, createCodexTestContext(), {
			...options,
			codexCompaction: midTurnCompaction("isolated-failure"),
		});
		expect(isolatedFailure.stopReason).toBe("error");
		expect(ws.sockets.map(socket => socket.readyState)).toEqual([
			MockWebSocket.OPEN,
			MockWebSocket.CLOSED,
			MockWebSocket.CLOSED,
		]);
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			websocketConnected: true,
			hasTurnState: true,
		});

		// Turn-state is scoped to the current turn, so only a within-turn SSE replay carries it.
		await runCodex(createSseTestModel(), withToolContinuation(context, first), options);
		expect(fetchMock.requests).toHaveLength(1);
		const [{ headers, body }] = fetchMock.requests;
		expect(headers.get("x-codex-turn-state")).toBe("ws-turn-state-1");
		expect(headers.get("x-models-etag")).toBe("models-etag-1");
		const firstMetadata = requireRecord(ws.requests[0]?.client_metadata, "first client_metadata");
		const continuationMetadata = requireRecord(body.client_metadata, "continuation client_metadata");
		const firstTurnMetadata = parseTurnMetadata(firstMetadata);
		expect(continuationMetadata).toMatchObject({
			"x-codex-installation-id": TEST_INSTALLATION_ID,
			session_id: firstMetadata.session_id,
			thread_id: firstMetadata.thread_id,
			turn_id: firstMetadata.turn_id,
		});
		expect(parseTurnMetadata(continuationMetadata)).toMatchObject({
			installation_id: TEST_INSTALLATION_ID,
			session_id: firstTurnMetadata.session_id,
			thread_id: firstTurnMetadata.thread_id,
			turn_id: firstTurnMetadata.turn_id,
			window_id: continuationMetadata["x-codex-window-id"],
			request_kind: "turn",
			turn_started_at_unix_ms: context.messages[0]?.timestamp,
		});
		expect(typeof continuationMetadata["x-codex-window-id"]).toBe("string");
		expect(continuationMetadata["x-codex-window-id"]).not.toBe(firstMetadata["x-codex-window-id"]);
		expect(firstMetadata.session_id).toBe(headers.get("session-id"));
		expect(firstMetadata.thread_id).toBe(headers.get("thread-id"));
		expect(continuationMetadata["x-codex-window-id"]).toBe(headers.get("x-codex-window-id"));
		expect(continuationMetadata["x-codex-turn-metadata"]).toBe(headers.get("x-codex-turn-metadata"));
	});

	it("seeds the first sample from pre-turn compaction turn-state", async () => {
		const ws = installScriptedWebSocket(
			(socket, _request, index) =>
				socket.emitCodexResponse({ text: "Hello WS", responseId: `resp_pre_turn_${index + 1}` }),
			{
				onConnect: (socket, index) => {
					socket.handshakeHeaders = {
						"x-codex-turn-state": index === 0 ? "stale-main-turn-state" : "compaction-turn-state",
						"x-models-etag": "models-etag-1",
					};
					return undefined;
				},
			},
		);
		const fetchMock = captureFetch();
		using options = wsSession("pre-turn-reset-session", { fetch: fetchMock });
		const model = createCodexTestModel(CHATGPT_BACKEND);
		const compaction = { ...COMPACTION_TURN, operationId: "pre-turn-reset-operation" };
		await runCodex(model, createCodexTestContext(), options);
		await runCodex(model, createCodexTestContext(), { ...options, codexCompaction: compaction });

		expect(fetchMock.requests).toHaveLength(0);
		expect(ws.sockets.map(socket => socket.readyState)).toEqual([MockWebSocket.OPEN, MockWebSocket.CLOSED]);
		expect(ws.headers(1)?.["x-codex-turn-state"]).toBeUndefined();
		expect(ws.headers(1)?.["x-models-etag"]).toBe("models-etag-1");
		resetOpenAICodexHistoryAfterCompaction({ ...options, compaction });
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			websocketConnected: true,
			hasTurnState: true,
		});

		await runCodex(createSseTestModel(), createCodexTestContext("Continue after compaction"), options);
		expect(fetchMock.requests).toHaveLength(1);
		expect(fetchMock.requests[0]?.headers.get("x-codex-turn-state")).toBe("compaction-turn-state");
	});

	it("includes service_tier in websocket payloads and records the served tier as premium", async () => {
		const ws = installScriptedWebSocket();
		using options = wsSession("ws-service-tier-session", { serviceTier: "priority" });
		const result = await runCodex(createCodexTestModel(CHATGPT_BACKEND), createCodexTestContext(), options);

		expect(result.stopReason).toBe("stop");
		expect(ws.requests[0]).toMatchObject({ type: "response.create", service_tier: "priority" });
		expect(result.serviceTier).toBe("priority");
		expect(result.usage.premiumRequests).toBe(1);
	});

	it("records the websocket tier onPayload sent when the response echoes default", async () => {
		const ws = installScriptedWebSocket(socket =>
			socket.emitCodexResponse({ text: "Hello WS", responseId: "resp_ws", response: { service_tier: "default" } }),
		);
		const model = createCodexTestModel(CHATGPT_BACKEND, {
			id: "gpt-5.5",
			cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
		});
		using options = wsSession("ws-payload-tier-session", {
			serviceTier: "priority",
			onPayload: async payload => ({ ...requireRecord(payload, "payload"), service_tier: "flex" }),
		});
		const result = await runCodex(model, createCodexTestContext(), options);

		expect(ws.requests[0]?.service_tier).toBe("flex");
		// The `default` echo resolves to the flex tier the hook sent: standard rates times 0.5.
		expect(result.serviceTier).toBe("flex");
		expect(result.usage.cost.input).toBeCloseTo(0.0000025, 12);
		expect(result.usage.cost.output).toBeCloseTo(0.000003, 12);
		expect(result.usage.premiumRequests).toBe(0);
	});

	it("continues websocket chains across Standard → Fast → Standard service tiers", async () => {
		const ws = installScriptedWebSocket();
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-cross-tier-session");
		await runTurns(model, options, ["First question", "Second question", "Third question"], turn =>
			turn === 1 ? { serviceTier: "priority" } : {},
		);

		expect(ws.requests.map(request => [request.service_tier, request.previous_response_id])).toEqual([
			[undefined, undefined],
			["priority", "resp_1"],
			[undefined, "resp_2"],
		]);
		const inputs = ws.requests.map(request => JSON.stringify(request.input));
		expect(inputs[0]).toContain("First question");
		expect(inputs[1]).toContain("Second question");
		expect(inputs[1]).not.toContain("First question");
		expect(inputs[2]).toContain("Third question");
		expect(inputs[2]).not.toContain("Second question");
		expect(getOpenAICodexWebSocketDebugStats(model, options)).toMatchObject({
			fullContextRequests: 1,
			deltaRequests: 2,
			lastInputItems: 1,
			lastDeltaInputItems: 1,
			lastPreviousResponseId: "resp_2",
		});
	});

	it("sends a full websocket create when entering or leaving the advertised Ultrafast tier", async () => {
		const ws = installScriptedWebSocket();
		const spec = { id: "gpt-6.1-sol", contextWindow: 272000 } as const;
		const model = createCodexTestModel(CHATGPT_BACKEND, { ...spec, serviceTiers: ["priority", "ultrafast"] });
		using options = wsSession("ws-ultrafast-session");
		const tiers = [undefined, "ultrafast", "ultrafast", undefined] as const;
		const { context, replies } = await runTurns(
			model,
			options,
			tiers.map((_tier, turn) => `Question ${turn + 1}`),
			turn => ({ serviceTier: tiers[turn] }),
		);

		expect(ws.requests.map(request => [request.service_tier, request.previous_response_id])).toEqual([
			[undefined, undefined],
			// Standard → Ultrafast: full create, the whole transcript replayed.
			["ultrafast", undefined],
			// Ultrafast → Ultrafast: chained delta.
			["ultrafast", "resp_2"],
			// Ultrafast → Standard: full create again.
			[undefined, undefined],
		]);
		// Each switch opens a socket routed to the new tier; Ultrafast → Ultrafast chains on the same socket.
		const routedModel = model.requestModelId ?? model.id;
		expect(ws.sockets.map(socket => socket.options?.headers?.["x-codex-routing-hint"])).toEqual([
			`model=${routedModel}`,
			`model=${routedModel};tier=ultrafast`,
			`model=${routedModel}`,
		]);
		expect(JSON.stringify(ws.requests[1]?.input)).toContain("Question 1");
		expect(JSON.stringify(ws.requests[2]?.input)).not.toContain("Question 2");
		expect(JSON.stringify(ws.requests[3]?.input)).toContain("Question 1");

		// A Codex model that does not advertise the tier never receives it.
		await runCodex(
			createCodexTestModel(CHATGPT_BACKEND, { ...spec, serviceTiers: ["priority"] }),
			nextTurn(context, replies[3]!, "Q5"),
			{
				...options,
				sessionId: "ws-ultrafast-unadvertised",
				serviceTier: "ultrafast",
			},
		);
		expect(ws.requests).toHaveLength(5);
		expect(ws.requests[4]?.service_tier).toBeUndefined();
	});

	it("records websocket delta request and usage diagnostics", async () => {
		const secondTurnUsage = {
			input_tokens: 132278,
			input_tokens_details: { cached_tokens: 124416 },
			output_tokens: 29,
			total_tokens: 132307,
		};
		const ws = installScriptedWebSocket((socket, _request, index) =>
			socket.emitCodexResponse({
				text: index === 0 ? "First answer" : "Second answer",
				responseId: `resp_${index + 1}`,
				includeCreated: true,
				terminalType: "response.completed",
				usage: index === 1 ? secondTurnUsage : DEFAULT_USAGE,
			}),
		);
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-delta-session");
		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant.", "Use concise answers."],
			messages: [{ role: "user", content: "First question", timestamp: Date.now() }],
		};
		const { context: secondContext } = await runTurns(model, options, [firstContext, "Second question"]);

		const [first, second] = ws.requests;
		expect(first?.previous_response_id).toBeUndefined();
		expect(first?.prompt_cache_key).toBe("ws-delta-session");
		expect(first?.instructions).toBeUndefined();
		const initialItems = first?.input as Array<{ id?: string; role?: string; content?: unknown }>;
		expect(initialItems.map(item => item.role)).toEqual(["developer", "developer", "user"]);
		expect(initialItems[0]?.id).toMatch(/^msg_[0-9a-f-]{36}$/);
		expect(JSON.stringify(initialItems[0]?.content)).toContain("You are a helpful assistant.");
		expect(JSON.stringify(initialItems[1]?.content)).toContain("Use concise answers.");
		expect(second).toMatchObject({
			type: "response.create",
			previous_response_id: "resp_1",
			prompt_cache_key: "ws-delta-session",
		});
		expect(second?.instructions).toBeUndefined();
		expect(Object.keys(second ?? {}).slice(0, 5)).toEqual([
			"type",
			"model",
			"stream",
			"previous_response_id",
			"input",
		]);
		const deltaItems = second?.input as Array<{ role?: string }>;
		expect(deltaItems.map(item => item.role)).toEqual(["user"]);
		expect(JSON.stringify(deltaItems)).toContain("Second question");
		expect(JSON.stringify(deltaItems)).not.toContain("First answer");
		const firstMetadata = requireRecord(first?.client_metadata, "first client_metadata");
		const secondMetadata = requireRecord(second?.client_metadata, "second client_metadata");
		expect(secondMetadata).toMatchObject({
			"x-codex-installation-id": firstMetadata["x-codex-installation-id"],
			session_id: firstMetadata.session_id,
			thread_id: firstMetadata.thread_id,
			"x-codex-window-id": firstMetadata["x-codex-window-id"],
		});
		expect(secondMetadata.turn_id).not.toBe(firstMetadata.turn_id);
		expect(parseTurnMetadata(firstMetadata).turn_started_at_unix_ms).toBe(firstContext.messages[0]?.timestamp);
		expect(parseTurnMetadata(secondMetadata).turn_started_at_unix_ms).toBe(secondContext.messages.at(-1)?.timestamp);

		const stats = getOpenAICodexWebSocketDebugStats(model, options);
		expect(stats).toMatchObject({
			fullContextRequests: 1,
			deltaRequests: 1,
			lastInputItems: 1,
			lastDeltaInputItems: 1,
			lastPreviousResponseId: "resp_1",
		});
		expect(stats?.lastTurn?.request).toMatchObject({
			transport: "websocket",
			previousResponseIdPresent: true,
			inputItemCount: 1,
			inputItemTypes: ["user"],
			firstInputItemType: "user",
			canAppendBeforeRequest: true,
			promptCacheKey: "ws-delta-session",
		});
		expect(stats?.lastTurn?.request.inputJsonBytes).toBeGreaterThan(0);
		expect(stats?.lastTurn?.request.inputJsonBytes).toBeLessThan(1000);
		expect(stats?.lastTurn?.usage).toEqual({
			rawInputTokens: 132278,
			rawCachedTokens: 124416,
			rawUncachedTokens: 7862,
			rawOutputTokens: 29,
			rawTotalTokens: 132307,
			displayedInputTokens: 7862,
			displayedOutputTokens: 29,
			displayedCacheReadTokens: 124416,
			displayedCacheWriteTokens: 0,
			displayedTotalTokens: 132307,
			displayedOrchestrationInputTokens: 0,
			displayedOrchestrationCacheReadTokens: 0,
			displayedOrchestrationOutputTokens: 0,
		});
	});

	it("breaks websocket chaining when replay sanitization removes an output item", async () => {
		const commentaryText = "Waiting for the background job.";
		const commentary = { ...message("msg_commentary", "in_progress"), phase: "commentary" };
		const emptyFinal = { ...message("msg_empty_final", "in_progress"), phase: "final_answer" };
		const reasoning = { type: "reasoning", id: "rs_commentary", summary: [] };
		const ws = installScriptedWebSocket((socket, request, index) => {
			if (index > 0) return replyWithAnswer(socket, request, index);
			for (const event of [
				{ type: "response.created", response: { id: "resp_1" } },
				itemAdded(reasoning, 0),
				itemAdded(commentary, 1),
				{ type: "response.output_text.delta", output_index: 1, item_id: "msg_commentary", delta: commentaryText },
				itemDone(
					{ ...commentary, status: "completed", content: [{ type: "output_text", text: commentaryText }] },
					1,
				),
				itemDone({ ...reasoning, encrypted_content: "enc_commentary" }, 0),
				itemAdded(emptyFinal, 2),
				itemDone({ ...emptyFinal, status: "completed", content: [{ type: "output_text", text: "" }] }, 2),
				completed(),
			]) {
				socket.sendJson(event);
			}
		});
		const model = createCodexTestModel();
		using options = wsSession("ws-sanitized-replay");
		await runTurns(model, options, ["First question", "Second question"]);

		expect(ws.requests).toHaveLength(2);
		expect(ws.requests[1]?.previous_response_id).toBeUndefined();
		const replay = ws.requests[1]?.input as Array<Record<string, unknown>>;
		const reasoningIndex = replay.findIndex(item => item.type === "reasoning");
		expect(reasoningIndex).toBeGreaterThanOrEqual(0);
		expect(replay.findIndex(item => item.type === "message" && item.phase === "commentary")).toBe(reasoningIndex + 1);
		expect(replay).toContainEqual(
			expect.objectContaining({
				role: "assistant",
				phase: "commentary",
				content: [{ type: "output_text", text: commentaryText }],
			}),
		);
		expect(replay).not.toContainEqual(expect.objectContaining({ role: "assistant", phase: "final_answer" }));
		expect(getOpenAICodexWebSocketDebugStats(model, options)).toMatchObject({
			fullContextRequests: 2,
			deltaRequests: 0,
		});
	});

	it("replays full context rather than chaining when an oversized call id requires wire rewriting", async () => {
		const longCallId = `call_${"x".repeat(80)}`;
		const ws = installScriptedWebSocket((socket, request, index) =>
			index === 0
				? emitToolCallResponse(socket, "resp_tool", { ...READ_FILE_CALL, id: "fc_oversized", call_id: longCallId })
				: replyWithAnswer(socket, request, index),
		);
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-normalized-call-id");
		const context = createCodexTestContext("Read the file");
		const first = await runCodex(model, context, options);
		await runCodex(model, answerToolCall(context, first), options);

		// The client sanitizes the oversized call_id on the wire; chaining against the
		// server anchor (raw id) would fail correlation, so it replays full context.
		expect(ws.requests).toHaveLength(2);
		expect(ws.requests[1]?.previous_response_id).toBeUndefined();
		const input = ws.requests[1]?.input as Array<Record<string, unknown>>;
		const callItem = input.find(item => item.type === "function_call");
		const outputItem = input.find(item => item.type === "function_call_output");
		expect(callItem?.name).toBe("read_file");
		expect(outputItem?.output).toBe("file contents");
		expect(callItem?.call_id).toBe(outputItem?.call_id);
		expect(String(callItem?.call_id).length).toBeLessThanOrEqual(64);
	});

	it("chains websocket custom-tool output when live replay retains the provider item id", async () => {
		const customCall = {
			type: "custom_tool_call",
			id: "ctc_eval_1",
			call_id: "call_eval_1",
			name: "eval",
			input: "print('ok')",
			status: "completed",
		};
		const ws = installScriptedWebSocket((socket, request, index) =>
			index === 0
				? emitToolCallResponse(socket, "resp_custom", customCall)
				: replyWithAnswer(socket, request, index),
		);
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-custom-tool-append");
		const context = createCodexTestContext("Run the code");
		const first = await runCodex(model, context, options);
		expect(first.content.find(block => block.type === "toolCall")?.customWireName).toBe("eval");
		await runCodex(model, answerToolCall(context, first, "ok"), options);

		expect(ws.requests).toHaveLength(2);
		expect(ws.requests[1]?.previous_response_id).toBe("resp_custom");
		expect(ws.requests[1]?.input).toEqual([
			expect.objectContaining({ type: "custom_tool_call_output", call_id: "call_eval_1", output: "ok" }),
		]);
	});

	it("does not enable websocket append state for a non-replayable response", async () => {
		installScriptedWebSocket(socket =>
			socket.sendJson(
				completed({ id: "resp_empty", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }),
			),
		);
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-non-replayable-response");
		const result = await runCodex(model, createCodexTestContext(), options);

		expect(result.stopReason).toBe("length");
		expect(getOpenAICodexTransportDetails(model, options).canAppend).toBe(false);
	});

	it("drops a stale terminal frame from the prior response leaking onto a reused websocket", async () => {
		// A duplicate `response.completed` for resp_1 arrives before request 2's own
		// frames; consuming it would end turn 2 with turn 1's (or empty) output.
		installScriptedWebSocket((socket, request, index) => {
			if (index === 1) socket.sendJson(completed({ id: "resp_1" }));
			replyWithAnswer(socket, request, index);
		});
		using options = wsSession("ws-stale-frame-session");
		const { replies } = await runTurns(createCodexTestModel(CHATGPT_BACKEND), options, [
			"First question",
			"Second question",
		]);
		expect(replies[1]?.content).toEqual([expect.objectContaining({ type: "text", text: "Answer 2" })]);
	});

	it("applies onPayload to the final chained websocket frame", async () => {
		const ws = installScriptedWebSocket();
		const replaced = [{ role: "user", content: [{ type: "input_text", text: "replaced by hook" }] }];
		const observed: Array<Record<string, unknown>> = [];
		const onPayload = async (payload: unknown) => {
			const request = requireRecord(payload, "payload");
			observed.push(request);
			return { ...request, input: replaced };
		};
		using options = wsSession("ws-hook-session");
		await runTurns(
			createCodexTestModel(CHATGPT_BACKEND),
			options,
			["First question", "Second question", "Third question"],
			turn => (turn === 1 ? { onPayload } : {}),
		);

		// The hook sees the chained delta frame and its replacement is what goes out.
		expect(observed).toHaveLength(1);
		expect(observed[0]).toMatchObject({ type: "response.create", previous_response_id: "resp_1" });
		expect(observed[0]?.input).toHaveLength(1);
		expect(ws.requests.map(request => request.previous_response_id)).toEqual([undefined, "resp_1", "resp_2"]);
		expect(ws.requests[1]?.input).toEqual(replaced);
		const thirdInput = JSON.stringify(ws.requests[2]?.input);
		expect(ws.requests[2]?.input).toHaveLength(1);
		expect(thirdInput).toContain("Third question");
		expect(thirdInput).not.toContain("First question");
	});

	it("preserves turn-state when append matching falls back to full context", async () => {
		const ws = installScriptedWebSocket((socket, request, index) => {
			if (index > 0) return replyWithAnswer(socket, request, index);
			socket.sendJson({ type: "response.metadata", headers: { "x-codex-turn-state": "sticky-turn-state" } });
			emitToolCallResponse(socket, "resp_1");
		});
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-append-mismatch-session");
		const context: Context = { ...createCodexTestContext("Read the file"), systemPrompt: ["Initial instructions"] };
		const first = await runCodex(model, context, options);
		await runCodex(
			model,
			{ ...answerToolCall(context, first), systemPrompt: ["Changed instructions force a full-context replay"] },
			options,
		);

		expect(ws.requests).toHaveLength(2);
		expect(ws.requests[1]?.previous_response_id).toBeUndefined();
		expect(JSON.stringify(ws.requests[1]?.input)).toContain("Read the file");
		expect(requireRecord(ws.requests[1]?.client_metadata, "client_metadata")["x-codex-turn-state"]).toBe(
			"sticky-turn-state",
		);
	});

	it("captures turn-state from codex.response.metadata for websocket append continuations", async () => {
		const ws = installScriptedWebSocket((socket, request, index) => {
			if (index > 0) return replyWithAnswer(socket, request, index);
			// Live server shape: sticky headers ride on `codex.response.metadata`;
			// `response.metadata` carries only moderation metadata.
			socket.sendJson({
				type: "codex.response.metadata",
				headers: { "x-codex-turn-state": "codex-event-turn-state", "x-models-etag": "models-etag-1" },
			});
			socket.sendJson({ type: "response.metadata", response_id: "resp_1", metadata: {} });
			emitToolCallResponse(socket, "resp_1");
		});
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-codex-metadata-session");
		const context = createCodexTestContext("Read the file");
		const first = await runCodex(model, context, options);
		await runCodex(model, answerToolCall(context, first), options);

		expect(ws.requests).toHaveLength(2);
		expect(ws.requests[1]?.previous_response_id).toBe("resp_1");
		expect(requireRecord(ws.requests[1]?.client_metadata, "client_metadata")["x-codex-turn-state"]).toBe(
			"codex-event-turn-state",
		);
	});

	it.each([
		[
			"previous_response_id expires",
			"previous_response_not_found",
			"Previous response with id 'resp_1' not found.",
			"retry-turn-state",
			"retry-turn-state",
		],
		[
			"a proxy reports a stale previous response anchor",
			"codex_previous_response_stale",
			"Upstream previous response anchor expired; retry without previous_response_id.",
			undefined,
			undefined,
		],
		// A rejected native-turn lane must not carry the busy lane's turn-state into the independent turn.
		[
			"the native turn lane rejects a chained request",
			"unsupported_native_inflight_message",
			"The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running.",
			"busy-lane-turn-state",
			undefined,
		],
	] as const)(
		"retries a websocket continuation with full context when %s",
		async (_name, code, errorMessage, turnState, retryTurnState) => {
			const ws = installScriptedWebSocket((socket, request, index) => {
				if (index !== 1) return replyWithAnswer(socket, request, index);
				if (turnState) socket.sendJson({ type: "response.metadata", headers: { "x-codex-turn-state": turnState } });
				socket.sendJson({ type: "error", code, message: errorMessage });
			});
			const model = createCodexTestModel(CHATGPT_BACKEND);
			using options = wsSession(`ws-${code}-session`);
			const { replies } = await runTurns(model, options, ["First question", "Second question"]);

			expect(replies[1]?.stopReason).toBe("stop");
			expect(JSON.stringify(replies[1]?.content)).toContain("Answer 3");
			expect(ws.requests.map(request => request.previous_response_id)).toEqual([undefined, "resp_1", undefined]);
			const retry = ws.requests[2]!;
			expect(retry.prompt_cache_key).toBe(options.sessionId);
			expect(requireRecord(retry.client_metadata, "client_metadata")["x-codex-turn-state"]).toBe(retryTurnState);
			const retryInput = JSON.stringify(retry.input);
			expect(retryInput).toContain("First question");
			expect(retryInput).toContain("Second question");
			expect(getOpenAICodexWebSocketDebugStats(model, options)).toMatchObject({
				fullContextRequests: 2,
				deltaRequests: 1,
				lastInputItems: (retry.input as unknown[]).length,
				lastDeltaInputItems: undefined,
				lastPreviousResponseId: undefined,
			});
		},
	);

	it.each([
		["a pre-response rate_limit_exceeded rejection", "rate_limit_exceeded", false],
		["slow_down interrupts response progress", "slow_down", true],
	] as const)("preserves websocket continuation when %s", async (_case, code, emitPartialResponse) => {
		const ws = installScriptedWebSocket((socket, request, index) => {
			if (index !== 1) return replyWithAnswer(socket, request, index);
			if (emitPartialResponse) {
				for (const event of codexResponseEvents({ text: "Partial answer", responseId: "resp_rejected" }).slice(
					0,
					4,
				)) {
					socket.sendJson(event);
				}
			}
			socket.sendJson({ type: "error", code, message: "Your request rate increased too quickly." });
		});
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession(`ws-${code}-continuation-session`);
		const { replies, context } = await runTurns(model, options, ["First question", "Second question"]);
		const rejected = replies[1]!;
		expect(rejected.stopReason).toBe("error");
		expect(rejected.errorMessage).toContain(code);
		if (emitPartialResponse) expect(JSON.stringify(rejected.content)).toContain("Partial answer");
		else expect(rejected.content).toHaveLength(0);

		const retried = await runCodex(model, context, options);
		expect(retried.stopReason).toBe("stop");
		expect(ws.requests.map(request => request.previous_response_id)).toEqual([undefined, "resp_1", "resp_1"]);
		const retryInput = JSON.stringify(ws.requests[2]?.input);
		expect(ws.requests[2]?.input).toHaveLength(1);
		expect(retryInput).toContain("Second question");
		expect(retryInput).not.toContain("Answer 1");
		expect(retryInput).not.toContain("Partial answer");
	});

	it("waits for caller abort when a prewarmed websocket is silent before its first event", async () => {
		const controller = new AbortController();
		// Abort once the request is out and the client is waiting for its first event.
		const ws = installScriptedWebSocket(() => {
			setImmediate(() => controller.abort());
		});
		const fetchMock = captureFetch();
		using options = wsSession("ws-idle-timeout-session", { fetch: fetchMock });
		const model = createCodexTestModel(CHATGPT_BACKEND);
		await prewarmOpenAICodexResponses(model, options);
		expect(ws.requests).toHaveLength(0);
		const result = await runCodex(model, createCodexTestContext(), { ...options, signal: controller.signal });

		expect(ws.requests).toHaveLength(1);
		expect(result.stopReason).toBe("aborted");
		expect(fetchMock.requests).toHaveLength(0);
	});

	const stalledCall = (id: string, args = "") =>
		functionCall({ id: `fc_${id}`, call_id: `call_${id}`, name: "todo", arguments: args });

	it("surfaces a websocket idle-timeout error when status events never make semantic progress", async () => {
		let interval: NodeJS.Timeout | undefined;
		const ws = installScriptedWebSocket(socket => {
			socket.sendJson(itemAdded(stalledCall("ws_stalled")));
			socket.sendJson(itemDone(stalledCall("ws_stalled", "{}")));
			interval = setInterval(
				() =>
					socket.sendJson({
						type: "response.in_progress",
						response: { id: "resp_ws_stalled", status: "in_progress" },
					}),
				2,
			);
		});
		using options = wsSession("ws-no-progress-session", { streamIdleTimeoutMs: 5 });
		try {
			const result = await runCodex(createCodexTestModel(CHATGPT_BACKEND), createCodexTestContext(), options);
			expect(ws.requests).toHaveLength(1);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("idle timeout waiting for websocket");
			expect(result.content).toEqual([
				expect.objectContaining({
					type: "toolCall",
					id: "call_ws_stalled|fc_ws_stalled",
					name: "todo",
					arguments: {},
				}),
			]);
		} finally {
			clearInterval(interval);
		}
	});

	/** Sends 300 whitespace-only argument/input deltas for `itemId`. */
	function sendWhitespaceFlood(
		socket: MockWebSocket,
		itemId: string,
		type = "response.function_call_arguments.delta",
	) {
		for (let sequence = 1; sequence <= 300; sequence += 1) {
			socket.sendJson({
				type,
				delta: sequence % 2 === 0 ? " ".repeat(64) : "\t",
				item_id: itemId,
				output_index: 0,
				sequence_number: sequence,
			});
		}
	}

	it.each([
		[
			"tool-call argument",
			stalledCall("ws_whitespace"),
			"fc_ws_whitespace",
			"response.function_call_arguments.delta",
		],
		[
			"custom tool input",
			{ type: "custom_tool_call", id: "ctc_ws", call_id: "call_ctc_ws", name: "apply_patch", input: "" },
			"ctc_ws",
			"response.custom_tool_call_input.delta",
		],
	])(
		"retries, then surfaces an error, when whitespace-only %s deltas never recover",
		async (_name, item, itemId, deltaType) => {
			const ws = installScriptedWebSocket(socket => {
				socket.sendJson(itemAdded(item));
				sendWhitespaceFlood(socket, itemId, deltaType);
			});
			using options = wsSession(`ws-whitespace-${itemId}`);
			const result = await runCodex(createCodexTestModel(CHATGPT_BACKEND), createCodexTestContext(), options);

			// One initial attempt + CODEX_DEGENERATE_TOOL_CALL_RETRY_LIMIT (2) bounded retries.
			expect(ws.requests).toHaveLength(3);
			expect(ws.sockets.some(socket => socket.readyState === MockWebSocket.CLOSED)).toBe(true);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("whitespace-only tool-call argument delta");
			expect(result.errorMessage).toContain(itemId);
		},
	);

	it("aborts, retries, then surfaces an error, when a custom tool input cycles through the same rows", async () => {
		// The observed grammar trap: an edit call stuck in a find body, token by token.
		const cycle = ["***", " End", " Patch", "\n", "@@", ":", "end", " \n", " .\n"];
		const ws = installScriptedWebSocket(socket => {
			socket.sendJson(
				itemAdded({ type: "custom_tool_call", id: "ctc_rows", call_id: "call_ctc_rows", name: "edit", input: "" }),
			);
			let sequence = 0;
			const send = (delta: string) =>
				socket.sendJson({
					type: "response.custom_tool_call_input.delta",
					delta,
					item_id: "ctc_rows",
					output_index: 0,
					sequence_number: (sequence += 1),
				});
			send("@@:open a.rs\n@@:find\nfn main() {\n");
			for (let round = 0; round < 400; round += 1) for (const delta of cycle) send(delta);
		});
		using options = wsSession("ws-row-loop");
		const result = await runCodex(createCodexTestModel(CHATGPT_BACKEND), createCodexTestContext(), options);

		expect(ws.requests).toHaveLength(3);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("repeated a 3-line block");
		expect(result.errorMessage).toContain("ctc_rows");
		expect(result.content.some(block => block.type === "toolCall")).toBe(false);
	});

	it("drops the degenerate tool call and recovers when a retried websocket stream completes", async () => {
		const args = '{"ops":[{"op":"start","task":"x"}]}';
		const ws = installScriptedWebSocket((socket, _request, index) => {
			if (index === 0) {
				// A completed reasoning item lands before the degenerate call; it must not survive the retry.
				socket.sendJson(itemAdded({ type: "reasoning", id: "rs_stale", summary: [] }));
				socket.sendJson(
					itemDone({ type: "reasoning", id: "rs_stale", summary: [{ type: "summary_text", text: "stale" }] }),
				);
				socket.sendJson(itemAdded(stalledCall("ws")));
				sendWhitespaceFlood(socket, "fc_ws");
				return;
			}
			socket.sendJson(itemAdded(stalledCall("ws")));
			socket.sendJson(argsDelta("fc_ws", args, 0));
			socket.sendJson(itemDone(stalledCall("ws", args)));
			socket.sendJson(completed({ id: "resp_ws" }));
		});
		using options = wsSession("ws-whitespace-recovery-session");
		const stream = streamOpenAICodexResponses(
			createCodexTestModel(CHATGPT_BACKEND),
			createCodexTestContext(),
			options,
		);
		const observed: string[] = [];
		for await (const event of stream) if (!event.type.endsWith("_delta")) observed.push(event.type);
		const result = await stream.result();

		expect(observed).toEqual([
			"start",
			"thinking_start",
			"thinking_end",
			"toolcall_start",
			"start",
			"toolcall_start",
			"toolcall_end",
			"done",
		]);
		expect(ws.sockets).toHaveLength(2);
		expect(ws.sockets[0]?.readyState).toBe(MockWebSocket.CLOSED);
		expect(result.stopReason).toBe("toolUse");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toEqual([
			expect.objectContaining({
				type: "toolCall",
				name: "todo",
				id: "call_ws|fc_ws",
				arguments: { ops: [{ op: "start", task: "x" }] },
			}),
		]);
		// Native items from the abandoned attempt must not leak into the replayed history payload.
		const payload = result.providerPayload;
		if (payload?.type !== "openaiResponsesHistory") throw new Error("expected native Responses history");
		const payloadIds = payload.items.map(item => item.id);
		expect(payloadIds).toContain("fc_ws");
		expect(payloadIds).not.toContain("rs_stale");
	});

	it("delivers a queued terminal event when the server closes immediately after it", async () => {
		// All frames queue synchronously before the consumer drains them; the close
		// event used to wipe the queued terminal event.
		const ws = installScriptedWebSocket(socket => {
			socket.emitCodexResponse({ text: "Hello eager", responseId: "resp_eager" });
			socket.readyState = MockWebSocket.CLOSED;
			socket.emit("close", { code: 1000 } as unknown as Event);
		});
		using options = wsSession("ws-eager-close-session");
		const result = await runCodex(createCodexTestModel(CHATGPT_BACKEND), createCodexTestContext(), options);

		expect(ws.sockets).toHaveLength(1);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "Hello eager" })]);
	});

	it.each([
		[
			"a connection-limit error",
			{ type: "error", code: "websocket_connection_limit_reached", message: "connection limit reached" },
			"connection limit reached",
		],
		// Post-done whitespace frames count as progress, so only the breaker stops the turn.
		["a whitespace flood", undefined, "whitespace-only tool-call argument delta"],
	] as const)(
		"surfaces %s after a delivered tool call instead of replaying",
		async (_name, errorEvent, expectedError) => {
			const ws = installScriptedWebSocket(socket => {
				socket.sendJson(itemAdded(stalledCall("limit")));
				socket.sendJson(itemDone(stalledCall("limit", "{}")));
				if (errorEvent) socket.sendJson(errorEvent);
				else sendWhitespaceFlood(socket, "fc_limit");
			});
			using options = wsSession("ws-delivered-toolcall-session");
			const result = await runCodex(createCodexTestModel(CHATGPT_BACKEND), createCodexTestContext(), options);

			expect(ws.requests).toHaveLength(1);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain(expectedError);
			expect(result.content).toEqual([expect.objectContaining({ type: "toolCall", name: "todo" })]);
		},
	);

	it("joins an in-flight websocket handshake instead of tearing it down", async () => {
		vi.spyOn(codexAttestation, "getCodexAttestationHeader").mockResolvedValue(undefined);
		const handshakeStarted = Promise.withResolvers<void>();
		const handshakeJoined = Promise.withResolvers<void>();
		class DeferredOpenWebSocket extends MockWebSocket {
			constructor(url: string, options?: WsOptions) {
				super(url, options);
				sockets.push(this);
				handshakeStarted.resolve();
			}
			override close(): void {
				const wasPending = this.readyState === MockWebSocket.CONNECTING;
				super.close();
				if (wasPending) this.emit("close", { code: 1000 } as unknown as Event);
			}
			override send(): void {
				this.emitCodexResponse({ text: "Joined", responseId: "resp_join" });
			}
		}
		const sockets: DeferredOpenWebSocket[] = [];
		installWebSocket(DeferredOpenWebSocket);
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-join-session");
		// Tearing down the CONNECTING prewarm socket would reject the prewarm and disable websockets.
		const prewarmPromise = prewarmOpenAICodexResponses(model, options);
		await Promise.race([handshakeStarted.promise, prewarmPromise]);
		const connection = getCodexProviderSessionState(options.providerSessionState)?.webSocketSessions.values().next()
			.value?.connection;
		if (!connection) throw new Error("Prewarm did not create a websocket connection");
		const connect = connection.connect.bind(connection);
		vi.spyOn(connection, "connect").mockImplementation(signal => {
			const joined = connect(signal);
			handshakeJoined.resolve();
			return joined;
		});
		const resultPromise = runCodex(model, createCodexTestContext(), options);
		// Open only after the second caller has joined the pending handshake.
		await Promise.race([handshakeJoined.promise, prewarmPromise]);
		for (const socket of sockets) {
			socket.readyState = MockWebSocket.OPEN;
			socket.emit("open", new Event("open"));
		}
		await prewarmPromise;
		const result = await resultPromise;

		expect(sockets).toHaveLength(1);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "Joined" })]);
		expect(getOpenAICodexTransportDetails(model, options).websocketDisabled).toBe(false);
	});

	it("resets websocket append state after an aborted request closes the connection", async () => {
		const abort = new AbortController();
		const ws = installScriptedWebSocket((socket, request, index) => {
			if (index !== 1) return replyWithAnswer(socket, request, index);
			for (const event of codexResponseEvents({ text: "Still streaming" }).slice(0, 3)) socket.sendJson(event);
			setTimeout(() => abort.abort(), 0);
		});
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-abort-reset-session");
		const context = createCodexTestContext();
		await runCodex(model, context, options);
		const keepGoing: Context = {
			...context,
			messages: [...context.messages, { role: "user", content: "Keep going", timestamp: Date.now() }],
		};
		const aborted = await runCodex(model, keepGoing, { ...options, signal: abort.signal });
		expect(aborted.stopReason).toBe("aborted");
		await runCodex(
			model,
			{
				...keepGoing,
				messages: [...keepGoing.messages, { role: "user", content: "Finish", timestamp: Date.now() }],
			},
			options,
		);

		expect(ws.sockets).toHaveLength(2);
		expect(ws.requests.map(request => request.type)).toEqual([
			"response.create",
			"response.create",
			"response.create",
		]);
		// The aborted request closed socket 0; the third turn opened a fresh socket.
		expect(ws.sockets[0]?.readyState).toBe(MockWebSocket.CLOSED);
		expect(ws.requests[2]?.previous_response_id).toBeUndefined();
	});

	it("replays over SSE when websocket closes after buffered output without a terminal event", async () => {
		installScriptedWebSocket(socket => {
			for (const event of codexResponseEvents({ text: "Partial output" }).slice(0, 3)) socket.sendJson(event);
			socket.readyState = MockWebSocket.CLOSED;
			socket.emit("close", { code: 1006 } as unknown as Event);
		});
		const fetchMock = captureFetch(() => sseResponse(createCompletedCodexSse("Replay succeeded")));
		using options = wsSession("ws-buffered-close-session", { fetch: fetchMock });
		const result = await runCodex(createCodexTestModel(CHATGPT_BACKEND), createCodexTestContext(), options);

		expect(result.stopReason).toBe("stop");
		expect(result.content.find(c => c.type === "text")?.text).toBe("Replay succeeded");
		expect(fetchMock.requests).toHaveLength(1);
	});

	it("resets append state and stale turn headers when websocket requests diverge", async () => {
		const ws = installScriptedWebSocket(replyWithAnswer, {
			onConnect: socket => {
				socket.handshakeHeaders = { "x-codex-turn-state": "ws-turn-state-1", "x-models-etag": "ws-models-etag-1" };
				return undefined;
			},
		});
		const fetchMock = captureFetch();
		using options = wsSession("ws-diverged-session", { fetch: fetchMock });
		const prompt = (systemPrompt: string): Context => ({ ...createCodexTestContext(), systemPrompt: [systemPrompt] });
		await runCodex(createCodexTestModel(CHATGPT_BACKEND), prompt("Prompt A"), options);
		await runCodex(createCodexTestModel(CHATGPT_BACKEND), prompt("Prompt B"), options);
		await runCodex(createSseTestModel(), prompt("Prompt B"), options);

		expect(ws.requests.map(request => request.type)).toEqual(["response.create", "response.create"]);
		expect(fetchMock.requests).toHaveLength(1);
		expect(fetchMock.requests[0]?.headers.get("x-codex-turn-state")).toBeNull();
		expect(fetchMock.requests[0]?.headers.get("x-models-etag")).toBeNull();
	});

	it("reuses a prewarmed websocket connection across turns", async () => {
		const ws = installScriptedWebSocket();
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-reuse-session");
		await prewarmOpenAICodexResponses(model, options);
		const prewarmHeaders = ws.headers() ?? {};
		expect(prewarmHeaders["session-id"]).toBe("ws-reuse-session");
		expect(prewarmHeaders["thread-id"]).toBeDefined();
		expect(prewarmHeaders["x-codex-window-id"]).toBeDefined();
		expect(prewarmHeaders["x-codex-turn-metadata"]).toBeUndefined();
		expect(prewarmHeaders["x-codex-installation-id"]).toBeUndefined();
		const first = createCodexTestContext("First");
		await runCodex(model, first, options);
		await runCodex(
			model,
			{ ...first, messages: [...first.messages, { role: "user", content: "Second", timestamp: Date.now() }] },
			options,
		);

		expect(ws.sockets).toHaveLength(1);
		expect(ws.requests).toHaveLength(2);
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			lastTransport: "websocket",
			websocketConnected: true,
			prewarmed: true,
			canAppend: true,
		});
		resetOpenAICodexHistoryAfterCompaction({
			...options,
			compaction: {
				operationId: "history-rewrite",
				trigger: "auto",
				reason: "context_limit",
				phase: "pre_turn",
				strategy: "memento",
			},
		});
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			websocketConnected: true,
			canAppend: false,
		});
	});

	it.each(["while the first streams", "in the same tick"])(
		"sends a same-session request started %s over SSE without closing the active websocket",
		async start => {
			const firstSent = Promise.withResolvers<void>();
			let closeCount = 0;
			const firstEvents = codexResponseEvents({
				text: "First over websocket",
				responseId: "resp_first",
				terminalType: "response.done",
			}).slice(1);
			class HoldingWebSocket extends MockWebSocket {
				constructor(url: string, options?: WsOptions) {
					super(url, options);
					sockets.push(this);
					this.scheduleOpen();
				}
				override send(): void {
					if (this !== sockets[0]) return this.emitCodexResponse({ text: "Second over websocket" });
					// Hold the terminal event so the first request keeps streaming while the second arrives.
					for (const event of firstEvents.slice(0, 3)) this.sendJson(event);
					firstSent.resolve();
				}
				override close(): void {
					const wasOpen = this.readyState === MockWebSocket.OPEN;
					closeCount += 1;
					super.close();
					if (wasOpen) setTimeout(() => this.emit("close", { code: 1000 } as unknown as Event), 0);
				}
			}
			const sockets: HoldingWebSocket[] = [];
			installWebSocket(HoldingWebSocket);
			const fetchMock = captureFetch(() => sseResponse(createStatefulCodexSse("Second over SSE", "resp_second")));
			const model = createCodexTestModel(CHATGPT_BACKEND);
			using options = wsSession("ws-overlap-session", { fetch: fetchMock });

			const firstResult = runCodex(model, createCodexTestContext(), options);
			if (start === "while the first streams") await firstSent.promise;
			const secondResult = runCodex(model, createCodexTestContext(), options);
			await firstSent.promise;
			// Let the request that lost the socket finish and any close it triggered land first.
			await Promise.race([firstResult, secondResult]);
			await Bun.sleep(5);
			for (const event of firstEvents.slice(3)) sockets[0]?.sendJson(event);
			const results = await Promise.all([firstResult, secondResult]);

			// The owner finished on its socket, which nobody closed; the other request went over SSE.
			expect(closeCount).toBe(0);
			for (const result of results) {
				expect(result.stopReason).toBe("stop");
				expect(result.errorMessage).toBeUndefined();
			}
			expect(results.map(result => result.content.find(block => block.type === "text")?.text).sort()).toEqual([
				"First over websocket",
				"Second over SSE",
			]);
			expect(sockets).toHaveLength(1);
			expect(fetchMock.requests).toHaveLength(1);
			expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
				websocketDisabled: false,
				websocketConnected: true,
			});
		},
	);

	it("does not throw when closing a stale socket", async () => {
		let closeCalls = 0;
		class StaleOpenWebSocket extends MockWebSocket {
			constructor(url: string, options?: WsOptions) {
				super(url, options);
				this.scheduleOpen();
			}
			override send(): void {
				this.emitCodexResponse({ text: "Done", responseId: "resp_stale_open" });
			}
			override close(): void {
				closeCalls += 1;
				throw Object.assign(new Error("Socket is closed"), { code: "ERR_SOCKET_CLOSED" });
			}
		}
		installWebSocket(StaleOpenWebSocket);
		const model = createCodexTestModel(CHATGPT_BACKEND);
		const options = wsSession("ws-close-error-session");
		const result = await runCodex(model, createCodexTestContext(), options);

		expect(result.stopReason).toBe("stop");
		options[Symbol.dispose]();
		expect(closeCalls).toBe(1);
		expect(getOpenAICodexTransportDetails(model, options).websocketConnected).toBe(false);
	});

	/**
	 * SSE fetch whose first `toolTurns` responses are read_file tool calls and the
	 * rest "Done"; `turnState(index)` sets each response's x-codex-turn-state header.
	 */
	function turnStateFetch(toolTurns: number, turnState: (index: number) => string | undefined = () => undefined) {
		return captureFetch((_request, index) => {
			const call = { ...READ_FILE_CALL, id: `fc_${index + 1}`, call_id: `call_${index + 1}` };
			const sse =
				index < toolTurns
					? toSse([itemAdded(functionCall({ ...call, arguments: "" })), itemDone(call), completed()])
					: createCompletedCodexSse("Done");
			const state = turnState(index);
			return sseResponse(sse, state ? { "x-codex-turn-state": state } : undefined);
		});
	}
	const sentTurnStates = (fetchMock: CapturingFetch) =>
		fetchMock.requests.map(request => request.headers.get("x-codex-turn-state"));

	it("scopes x-codex-turn-state to the current turn on SSE requests", async () => {
		// Later responses return other values, but the first stays sticky for the logical turn.
		const fetchMock = turnStateFetch(2, index => `turn-state-${index + 1}`);
		const model = createCodexTestModel(CHATGPT_BACKEND, { id: "gpt-5.1-codex", preferWebsockets: false });
		using options = wsSession("turn-state-session", { fetch: fetchMock });
		const context = createCodexTestContext("Read the file");
		const first = await runCodex(model, context, options);
		const afterFirst = answerToolCall(context, first);
		const second = await runCodex(model, afterFirst, options);
		const afterSecond = answerToolCall(afterFirst, second, "more file contents");
		const third = await runCodex(model, afterSecond, options);
		await runCodex(model, nextTurn(afterSecond, third, "Next task"), options);

		expect(sentTurnStates(fetchMock)).toEqual([null, "turn-state-1", "turn-state-1", null]);
	});

	it.each([
		["credential", createSseTestModel(), createCodexTestToken("account-b"), false],
		["backend", createSseTestModel("https://codex.example/backend-api"), createCodexTestToken("account-a"), false],
		[
			"model",
			{ ...createSseTestModel(), id: "gpt-5.4-codex", name: "GPT-5.4 Codex" },
			createCodexTestToken("account-a"),
			false,
		],
		["Responses Lite mode", createSseTestModel(), createCodexTestToken("account-a"), true],
	] as const)("isolates turn-state by %s", async (name, model, apiKey, responsesLite) => {
		const fetchMock = turnStateFetch(1, index => (index === 0 ? "account-a-turn-state" : undefined));
		using options = wsSession(`turn-state-identity-${name}`, {
			fetch: fetchMock,
			apiKey: createCodexTestToken("account-a"),
		});
		const context = createCodexTestContext("Read the file");
		const first = await runCodex(createSseTestModel(), context, { ...options, responsesLite: false });
		await runCodex(model, answerToolCall(context, first), { ...options, apiKey, responsesLite });
		expect(sentTurnStates(fetchMock)).toEqual([null, null]);
	});

	it("isolates standalone compaction from a live turn-state", async () => {
		const fetchMock = turnStateFetch(
			1,
			index => ["live-turn-state", "standalone-turn-state", "continuation-turn-state"][index],
		);
		using options = wsSession("standalone-isolation-session", { fetch: fetchMock });
		const context = createCodexTestContext("Read the file");
		const first = await runCodex(createSseTestModel(), context, options);
		const standalone: CodexCompactionRequestContext = {
			...COMPACTION_TURN,
			operationId: "standalone-isolation-operation",
			trigger: "manual",
			reason: "user_requested",
			phase: "standalone_turn",
		};
		await runCodex(createSseTestModel(), createCodexTestContext(), { ...options, codexCompaction: standalone });
		resetOpenAICodexHistoryAfterCompaction({ ...options, compaction: standalone });
		await runCodex(createSseTestModel(), answerToolCall(context, first), options);

		expect(sentTurnStates(fetchMock)).toEqual([null, null, "live-turn-state"]);
	});

	it("drops stale turn-state when direct pre-turn compaction opens the next turn", async () => {
		const fetchMock = turnStateFetch(1, index => (index === 0 ? "stale-turn-state" : undefined));
		using options = wsSession("direct-pre-turn-compaction-session", { fetch: fetchMock });
		const context = createCodexTestContext("Read the file");
		const first = await runCodex(createSseTestModel(), context, options);
		// Direct `/responses/compact` compaction goes through the compatibility helper.
		const compaction: CodexCompactionRequestContext = {
			...COMPACTION_TURN,
			operationId: "direct-pre-turn-operation",
			implementation: "responses_compact",
		};
		createOpenAICodexCompatibilityMetadata({ ...options, requestKind: "compaction", compaction });
		resetOpenAICodexHistoryAfterCompaction({ ...options, compaction });
		await runCodex(createSseTestModel(), answerToolCall(context, first), options);

		expect(sentTurnStates(fetchMock)).toEqual([null, null]);
	});

	it("captures x-codex-turn-state from response.metadata event headers", async () => {
		// No HTTP response header: turn state arrives only via the mirrored event headers.
		const fetchMock = captureFetch((_request, index) =>
			sseResponse(
				index === 0
					? toSse([
							{ type: "response.metadata", headers: { "x-codex-turn-state": "meta-turn-state-1" } },
							itemAdded(functionCall({ ...READ_FILE_CALL, arguments: "" })),
							itemDone(READ_FILE_CALL),
							completed(),
						])
					: createCompletedCodexSse("Done"),
			),
		);
		using options = wsSession("metadata-turn-state-session", { fetch: fetchMock });
		const context = createCodexTestContext("Read the file");
		const first = await runCodex(createSseTestModel(), context, options);
		await runCodex(createSseTestModel(), answerToolCall(context, first), options);

		expect(sentTurnStates(fetchMock)).toEqual([null, "meta-turn-state-1"]);
	});

	it("drops stale frames from a prior response before sending the next websocket request", async () => {
		const ws = installScriptedWebSocket((socket, request, index) => {
			replyWithAnswer(socket, request, index);
			// A stale terminal frame landing after the consumer finished turn 1 must
			// be drained, not resolve turn 2 with empty content.
			if (index === 0) socket.sendJson(completed({ id: "resp_stale" }));
		});
		using options = wsSession("ws-stale-frame-session");
		const { replies } = await runTurns(createCodexTestModel(CHATGPT_BACKEND), options, ["First", "Second"]);

		expect(ws.sockets).toHaveLength(1);
		expect(ws.requests).toHaveLength(2);
		expect(replies[1]?.stopReason).toBe("stop");
		expect(replies[1]?.responseId).toBe("resp_2");
		expect(replies[1]?.content).toEqual([expect.objectContaining({ type: "text", text: "Answer 2" })]);
	});

	it("passes explicit service tier routing through websocket prewarm", async () => {
		const ws = installScriptedWebSocket();
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-prewarm-tier-session", { serviceTier: "priority" });
		await prewarmOpenAICodexResponses(model, options);
		expect(ws.sockets.map(socket => socket.options?.headers?.["x-codex-routing-hint"])).toEqual([
			`model=${model.requestModelId ?? model.id};tier=priority`,
		]);
	});

	it.each(["closed", "idle", "token-refresh"] as const)(
		"replays the full transcript instead of a delta when the websocket reconnects (%s)",
		async mode => {
			const ws = installScriptedWebSocket();
			const model = createCodexTestModel(CHATGPT_BACKEND);
			using options = wsSession(`ws-reconnect-${mode}`);
			const context = createCodexTestContext("Remember the original question");
			const first = await runCodex(model, context, options);
			if (mode === "closed") ws.sockets[0]!.close();
			else if (mode === "idle") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
			else options.apiKey = options.apiKey.replace("aaa.", "refreshed.");
			const observedPayloads: Array<Record<string, unknown>> = [];
			const secondContext = nextTurn(context, first, "Continue");
			const second = await runCodex(model, secondContext, {
				...options,
				onPayload: payload => {
					observedPayloads.push(structuredClone(requireRecord(payload, "payload")));
					return undefined;
				},
			});

			expect(second.stopReason).toBe("stop");
			expect(ws.sockets).toHaveLength(2);
			expect(observedPayloads[0]?.previous_response_id).toBeUndefined();
			expect(ws.requests[1]?.previous_response_id).toBeUndefined();
			const replayedInput = JSON.stringify(ws.requests[1]?.input);
			expect(replayedInput).toContain("Remember the original question");
			expect(replayedInput).toContain("Continue");
			const stats = getOpenAICodexWebSocketDebugStats(model, options);
			expect(stats).toMatchObject({ fullContextRequests: 2, deltaRequests: 0 });
			expect(stats?.lastTurn?.request.canAppendBeforeRequest).toBe(false);

			// The reconnected socket chains again on the next turn.
			await runCodex(model, nextTurn(secondContext, second, "Follow up"), options);
			expect(ws.sockets).toHaveLength(2);
			expect(ws.requests[2]?.previous_response_id).toBe("resp_2");
			const deltaInput = JSON.stringify(ws.requests[2]?.input);
			expect(deltaInput).toContain("Follow up");
			expect(deltaInput).not.toContain("Remember the original question");
		},
	);

	it.each(["unchanged", "rewritten"] as const)(
		"replays full input when onPayload deletes previous_response_id on a chained websocket turn (%s delta)",
		async deltaMode => {
			const ws = installScriptedWebSocket();
			using options = wsSession("ws-hook-delete-continuation");
			const onPayload = (payload: unknown) => {
				const { previous_response_id: _dropped, ...next } = requireRecord(payload, "payload");
				if (deltaMode === "rewritten") {
					next.input = [
						...(next.input as unknown[]),
						{ role: "user", content: [{ type: "input_text", text: "Hook appended note" }] },
					];
				}
				return next;
			};
			await runTurns(
				createCodexTestModel(CHATGPT_BACKEND),
				options,
				["Turn one question", "Turn two question"],
				turn => (turn === 1 ? { onPayload } : {}),
			);

			expect(ws.requests[1]?.previous_response_id).toBeUndefined();
			const secondInput = JSON.stringify(ws.requests[1]?.input);
			for (const text of ["Turn one question", "Answer 1", "Turn two question"]) expect(secondInput).toContain(text);
			if (deltaMode === "rewritten") expect(secondInput).toContain("Hook appended note");
		},
	);

	/** Scripted socket class recording close reasons; the turn's reply waits for `release()` when `holdReply` is set. */
	function installClosingWebSocket(opts: { holdReply?: boolean; deferOpen?: boolean }) {
		const closeReasons: string[] = [];
		const firstSend = Promise.withResolvers<void>();
		const constructed = Promise.withResolvers<void>();
		let release = () => {};
		class ClosingWebSocket extends MockWebSocket {
			constructor(url: string, options?: WsOptions) {
				super(url, options);
				sockets.push(this);
				constructed.resolve();
				if (!opts.deferOpen) this.scheduleOpen();
			}
			override close(_code = 1000, reason = ""): void {
				closeReasons.push(reason);
				super.close();
			}
			override send(data: string): void {
				const reply = () => replyWithAnswer(this, requireRecord(JSON.parse(data), "request"), 0);
				if (!opts.holdReply) return reply();
				release = reply;
				firstSend.resolve();
			}
		}
		const sockets: MockWebSocket[] = [];
		installWebSocket(ClosingWebSocket);
		return {
			sockets,
			closeReasons,
			firstSend: firstSend.promise,
			constructed: constructed.promise,
			release: () => release(),
		};
	}

	it("replaces a prewarmed child route when the request needs the parent's cache, keeping the child's identity", async () => {
		const ws = installScriptedWebSocket();
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("child", { promptCacheKey: "shared-prefix" });
		await prewarmOpenAICodexResponses(model, options);
		const context = createCodexTestContext();
		const first = await runCodex(model, context, { ...options, parentSessionId: "parent" });
		expect(first.stopReason).toBe("stop");
		expect(ws.headers(0)?.["session-id"]).toBe("child");
		expect(ws.headers(1)).toMatchObject({ "session-id": "parent", "x-client-request-id": "child" });
		expect(ws.requests[0]).toMatchObject({
			prompt_cache_key: "shared-prefix",
			client_metadata: { session_id: "child" },
		});

		// Dropping affinity must also replace an appendable connection; its response belongs to the old route.
		await runCodex(model, nextTurn(context, first, "Next"), {
			...options,
			parentSessionId: "parent",
			cacheRetention: "none",
		});
		expect(ws.headers(2)?.["session-id"]).toBe("child");
		expect(ws.requests[1]?.previous_response_id).toBeUndefined();
		expect(JSON.stringify(ws.requests[1]?.input)).toContain("Answer 1");
	});

	it("sends a competing turn over SSE when the reserved socket belongs to another cache route", async () => {
		const ws = installScriptedWebSocket();
		const fetch = captureFetch(() => sseResponse(createStatefulCodexSse("Independent", "resp_independent")));
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("child", { fetch, cacheAffinitySessionId: "parent" });
		const first = await runCodex(model, createCodexTestContext("First"), {
			...options,
			onPayload: async () => {
				await runCodex(model, createCodexTestContext("Independent"), { ...options, cacheRetention: "none" });
				return undefined;
			},
		});
		expect(first.stopReason).toBe("stop");
		expect(fetch.requests[0]?.headers.get("session-id")).toBe("child");
		expect(ws.headers(0)?.["session-id"]).toBe("parent");
		expect(ws.requests).toHaveLength(1);
		expect(JSON.stringify(ws.requests[0]?.input)).toContain("First");
	});

	it("replaces a prewarmed websocket when the first turn changes routing hint and skips late prewarm on a busy socket", async () => {
		const ws = installClosingWebSocket({ holdReply: true });
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-prewarm-routing-change");
		const prewarmPriority = () => prewarmOpenAICodexResponses(model, { ...options, serviceTier: "priority" });
		const routed = model.requestModelId ?? model.id;
		const hints = () => ws.sockets.map(socket => socket.options?.headers?.["x-codex-routing-hint"]);
		await prewarmPriority();
		expect(hints()).toEqual([`model=${routed};tier=priority`]);

		let prewarmedDuringOnPayload = false;
		const turnPromise = runCodex(model, createCodexTestContext("Hello"), {
			...options,
			// A late prewarm while async onPayload holds the turn must not replace the selected socket.
			onPayload: async () => {
				await prewarmPriority();
				prewarmedDuringOnPayload = true;
				return undefined;
			},
		});
		await ws.firstSend;
		expect(prewarmedDuringOnPayload).toBe(true);
		expect(ws.closeReasons).toEqual(["routing-change"]);
		expect(hints()).toEqual([`model=${routed};tier=priority`, `model=${routed}`]);
		// Nor may a late prewarm while the turn streams.
		await prewarmPriority();
		expect(ws.sockets).toHaveLength(2);
		ws.release();
		expect((await turnPromise).stopReason).toBe("stop");
	});

	it("joins a turn's in-flight handshake on late prewarm without replacing the socket", async () => {
		const ws = installClosingWebSocket({ deferOpen: true });
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("ws-prewarm-join");
		const turnPromise = runCodex(model, createCodexTestContext("Hello"), options);
		await ws.constructed;
		// The prewarm's tier differs from the turn's handshake; once open it must not be closed as a routing change.
		const prewarmPromise = prewarmOpenAICodexResponses(model, { ...options, serviceTier: "priority" });
		ws.sockets[0]!.scheduleOpen();
		await prewarmPromise;

		expect((await turnPromise).stopReason).toBe("stop");
		expect(ws.sockets).toHaveLength(1);
		expect(ws.closeReasons).toEqual([]);
		expect(getOpenAICodexTransportDetails(model, options).prewarmed).toBe(true);
	});

	it("never sends previous_response_id over SSE; every turn replays the full transcript", async () => {
		// The HTTP schema has no `previous_response_id` (websocket-only in codex-rs);
		// strict gateways answer 400 `Unsupported parameter`.
		const fetchMock = captureFetch((_request, index) =>
			sseResponse(createStatefulCodexSse(`Answer ${index + 1}`, `resp_${index + 1}`)),
		);
		const model = createCodexTestModel(CHATGPT_BACKEND);
		using options = wsSession("sse-stateless-session", { fetch: fetchMock, preferWebsockets: false });
		const { replies } = await runTurns(model, options, ["First question", "Second question"]);

		expect(replies.map(reply => reply.stopReason)).toEqual(["stop", "stop"]);
		expect(fetchMock.requests.map(request => request.body.previous_response_id)).toEqual([undefined, undefined]);
		const secondInput = JSON.stringify(fetchMock.requests[1]?.body.input);
		expect(secondInput).toContain("First question");
		expect(secondInput).toContain("Second question");
		expect(getOpenAICodexWebSocketDebugStats(model, options)).toMatchObject({
			fullContextRequests: 2,
			deltaRequests: 0,
		});
	});
});

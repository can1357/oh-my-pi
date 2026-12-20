import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { type as schemaType } from "@oh-my-pi/omptype";
import { streamOpenAIResponses, type OpenAIResponsesOptions } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { StandardResponsesWebSocketSession } from "@oh-my-pi/pi-ai/providers/openai-responses-session";
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	ProviderResponseMetadata,
	ProviderSessionState,
	SimpleStreamOptions,
	Tool,
} from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	endpoint as createEndpoint,
	type EndpointBehavior,
	type EndpointSetup,
	type ResponsesSocket,
	type ResponsesWireEvent,
	send,
	sse,
	textEvents,
} from "./fixtures/openai-responses-server";

const EventedWebSocket = require("ws") as { prototype: WebSocket };

const resources: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of resources.splice(0)) await dispose();
});

type Answer = string | ResponsesWireEvent[] | ((socket: ResponsesSocket) => void);

/** Answers WS request N with the Nth answer (the last repeats): text reply `resp_N`, raw frames, or a socket action. */
function script(...answers: Answer[]): EndpointBehavior {
	return (socket, _body, index) => {
		const answer = answers[Math.min(index, answers.length) - 1];
		if (typeof answer === "string") send(socket, textEvents(answer, `resp_${index}`));
		else if (Array.isArray(answer)) send(socket, answer);
		else answer?.(socket);
	};
}

/** Loopback endpoint plus a provider session and WS-preferring call helpers. */
function endpoint(behavior?: EndpointBehavior, setup?: EndpointSetup) {
	const wire = createEndpoint(behavior, setup);
	const providerSessionState = new Map<string, ProviderSessionState>();
	const model: Model<"openai-responses"> = {
		...getBundledModel("openai", "gpt-5-mini"),
		baseUrl: `http://127.0.0.1:${wire.server.port}/v1`,
	};
	const context: Context = { messages: [{ role: "user", content: "Hello", timestamp: 1 }] };
	const options = {
		apiKey: "test-key",
		sessionId: "main",
		providerSessionState,
		streamFirstEventTimeoutMs: 1000,
		streamIdleTimeoutMs: 1000,
	};
	const ws = { ...options, preferWebsockets: true };
	const closeAll = () => {
		for (const state of providerSessionState.values()) state.close();
	};
	resources.push(async () => {
		closeAll();
		await wire.server.stop(true);
	});
	const simple = (extra: SimpleStreamOptions = {}, ctx = context, mdl: Model = model) =>
		streamSimple(mdl, ctx, { ...ws, ...extra }).result();
	return {
		...wire,
		model,
		context,
		options,
		ws,
		providerSessionState,
		closeAll,
		simple,
		run: (extra: OpenAIResponsesOptions = {}, ctx = context, mdl = model) =>
			streamOpenAIResponses(mdl, ctx, { ...ws, ...extra }).result(),
		release: (sessionId: string) => {
			for (const state of providerSessionState.values()) state.releaseSession?.(sessionId);
		},
		/** Context continuing `base` after `prev` with a new user turn. */
		next: (prev: AssistantMessage, text = "Next", base = context): Context => ({
			messages: [...base.messages, prev, { role: "user", content: text, timestamp: 2 }],
		}),
		counts: () => ({ ws: wire.requests.length, upgrades: wire.upgrades.length, http: wire.httpRequests.length }),
		/** `<previous_response_id or "full">:<input length>` for each WS request. */
		chain: () =>
			wire.requests.map(({ body }) => `${body.previous_response_id ?? "full"}:${(body.input as unknown[]).length}`),
		/** Runs `turns` SDK turns ("Hello", "Next 2", …), each expected to stop, on one growing context. */
		async converse(turns: number, perTurn?: (turn: number, ctx: Context) => SimpleStreamOptions, mdl: Model = model) {
			const ctx: Context = { messages: [...context.messages] };
			const results: AssistantMessage[] = [];
			for (let turn = 1; turn <= turns; turn++) {
				if (turn > 1) ctx.messages.push({ role: "user", content: `Next ${turn}`, timestamp: turn });
				const result = await simple(perTurn?.(turn, ctx), ctx, mdl);
				expect(result.stopReason).toBe("stop");
				ctx.messages.push(result);
				results.push(result);
			}
			return results;
		},
	};
}

const errorFrame = (code: string | undefined, message: string, extra = {}, status?: number) => ({
	type: "error",
	...(status === undefined ? {} : { status }),
	error: { ...extra, code, message },
});
const STALE = errorFrame("previous_response_not_found", "previous_response_id not found");
const INVALID = { type: "invalid_request_error" };
const STRICT_SCHEMA = "Invalid schema for function: strict tool parameters schema";

const failedFrame = (error: Record<string, unknown>, outputTokens = 0, output: unknown[] = []) => ({
	type: "response.failed",
	response: {
		id: "resp_failed",
		status: "failed",
		error,
		usage: { input_tokens: 0, output_tokens: outputTokens },
		output,
	},
});

const emptyCompleted = (id: string) => ({
	type: "response.completed",
	response: { id, status: "completed", output: [], usage: { input_tokens: 0, output_tokens: 0 } },
});

const textResult = (text: string) => ({ stopReason: "stop", content: [{ type: "text", text }] });

function expectText(result: AssistantMessage | undefined, text: string): void {
	expect(result).toMatchObject(textResult(text));
}

function withLookup(context: Context, extra: Partial<Tool> = {}): Context {
	const tool = { name: "lookup", description: "Look up", parameters: schemaType({ query: "string" }), ...extra };
	return { ...context, messages: [...context.messages], tools: [tool] };
}

async function collect(stream: AssistantMessageEventStream) {
	let deltas = "";
	for await (const event of stream) if (event.type === "text_delta") deltas += event.delta;
	return { deltas, result: await stream.result() };
}

/** Real time plus an adjustable offset, restored after the test. */
function shiftClock() {
	const real = Date.now.bind(Date);
	const state = { offset: 0 };
	const clock = spyOn(Date, "now").mockImplementation(() => real() + state.offset);
	resources.push(async () => {
		clock.mockRestore();
	});
	return state;
}

const PATCH = "*** Begin Patch\n*** End Patch\n";
const toolKinds = {
	function: { name: "lookup", value: '{"query":"hello"}', args: { query: "hello" }, callType: "function_call" },
	custom: { name: "apply_patch", value: PATCH, args: { input: PATCH }, callType: "custom_tool_call" },
} as const;

/** A streamed function or custom tool call `call_<n>` completing response `resp_tool_<n>`. */
function callEvents(kind: keyof typeof toolKinds, value: string, n: number): ResponsesWireEvent[] {
	const { name, callType } = toolKinds[kind];
	const id = `resp_tool_${n}`;
	const field = kind === "function" ? "arguments" : "input";
	const deltaType =
		kind === "function" ? "response.function_call_arguments.delta" : "response.custom_tool_call_input.delta";
	const item = { type: callType, id: `item_${n}`, call_id: `call_${n}`, name, [field]: value, status: "completed" };
	return [
		{ type: "response.created", response: { id } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, [field]: "", status: "in_progress" } },
		{ type: deltaType, output_index: 0, item_id: item.id, delta: value },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id, status: "completed", output: [item] } },
	];
}

/** Answers each tool call with `result <turn>`; the last of `turns` must stop, earlier ones use tools. */
async function toolTurns(call: (context: Context) => Promise<AssistantMessage>, context: Context, turns = 3) {
	const results: AssistantMessage[] = [];
	for (let turn = 1; turn <= turns; turn++) {
		const result = await call(context);
		expect(result.stopReason).toBe(turn === turns ? "stop" : "toolUse");
		context.messages.push(result);
		results.push(result);
		const toolCall = result.content.find(block => block.type === "toolCall");
		if (toolCall?.type !== "toolCall") continue;
		context.messages.push({
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: [{ type: "text", text: `result ${turn}` }],
			isError: false,
			timestamp: turn + 1,
		});
	}
	return results;
}

const denyPayload = () => {
	throw new Error("payload denied by caller");
};
const injectAnchor = (payload: unknown) => ({ ...(payload as object), previous_response_id: "resp_foreign" });
/** [name, options, stop reason, error message, upgrades]; the payload hook still runs exactly once. */
const localRejections: Array<[string, OpenAIResponsesOptions, string, string, number]> = [
	["an already-aborted signal", { signal: AbortSignal.abort() }, "aborted", "aborted", 0],
	["a throwing payload hook", { onPayload: denyPayload }, "error", "payload denied by caller", 0],
	["a hook-injected previous_response_id", { onPayload: injectAnchor }, "error", "previous_response_id", 1],
	["background mode", { extraBody: { background: true } }, "error", "background: true", 1],
];

const close: Answer = socket => socket.close(1011, "dropped");
const closeAfterOutput: Answer = socket => {
	send(socket, textEvents("PARTIAL", "resp_partial").slice(0, 4));
	close(socket);
};
const noCache = { cacheRetention: "none" } as const;
/** [name, first answer, visible deltas, next reply text, first-call options, next-call options] */
const wireFailures: Array<[string, Answer, string, string, OpenAIResponsesOptions, OpenAIResponsesOptions]> = [
	["an error frame", [errorFrame("rate_limit_exceeded", "Deliberate rejection")], "", "AFTER", {}, {}],
	["a malformed frame", socket => socket.send("not JSON"), "", "AFTER", {}, {}],
	["a close", close, "", "HTTP", {}, {}],
	["a close without a logical sessionId", close, "", "AFTER", { sessionId: undefined }, { sessionId: undefined }],
	["a close, cache off, before an auth change", close, "", "HTTP", noCache, { ...noCache, apiKey: "new-key" }],
	["a close after visible output", closeAfterOutput, "PARTIAL", "HTTP", {}, {}],
];

const REASONING_ITEM = { type: "reasoning", id: "item", summary: [] };
const STALE_ERROR = { code: "previous_response_not_found", type: "invalid_request_error", message: "not found" };
/** [name, frames answering the anchored turn, visible deltas, generated output tokens] */
const anchorFailures: Array<[string, ResponsesWireEvent[], string, number]> = [
	["an unknown error", [errorFrame("invalid_request_error", "Unknown request failure")], "", 0],
	["a generation failure", [failedFrame({ code: "server_error", message: "Generation failed" })], "", 0],
	["a stale error after response.created", [{ type: "response.created", response: { id: "started" } }, STALE], "", 0],
	["a stale error after output", [...textEvents("PARTIAL", "resp_partial").slice(0, 4), STALE], "PARTIAL", 0],
	["a stale failure with generated usage", [failedFrame(STALE_ERROR, 3)], "", 3],
	["a stale failure with generated output", [failedFrame(STALE_ERROR, 0, [REASONING_ITEM])], "", 0],
];

/** An upgrade response that stays pending until test cleanup. */
function stalledUpgrade() {
	const upgrade = Promise.withResolvers<Response>();
	resources.unshift(async () => {
		upgrade.resolve(new Response("Late upgrade rejection", { status: 426 }));
	});
	return upgrade.promise;
}

const marked = (text: string) => [{ type: "input_text", text, prompt_cache_breakpoint: { mode: "explicit" } }];

// These tests exercise the public provider stream against real Bun HTTP/WS endpoints.
describe("standard OpenAI Responses WebSocket opt-in", () => {
	it.each(localRejections)("settles %s locally", async (_name, extra, stopReason, message, upgrades) => {
		const f = endpoint();
		let payloadCalls = 0;
		const onPayload: OpenAIResponsesOptions["onPayload"] = (payload, model) => {
			payloadCalls++;
			return extra.onPayload?.(payload, model);
		};
		const result = await f.run({ ...extra, onPayload });
		expect(result).toMatchObject({ stopReason, errorMessage: expect.stringContaining(message) });
		expect(payloadCalls).toBe(1);
		expect(f.counts()).toEqual({ ws: 0, upgrades, http: 0 });
	});

	it("rebuilds HTTP storage controls and reapplies payload replacement after a rejected upgrade", async () => {
		const f = endpoint(undefined, { rejectUpgrade: () => new Response("SSE only", { status: 404 }) });
		const stores: unknown[] = [];
		const result = await f.run({
			statefulResponses: true,
			onPayload: payload => {
				const body = payload as Record<string, unknown>;
				stores.push(body.store);
				return { ...body, metadata: { candidate: body.store ? "http" : "ws" } };
			},
		});
		expectText(result, "HTTP");
		expect(stores).toEqual([false, true]);
		expect(f.httpRequests[0]).toMatchObject({ store: true, metadata: { candidate: "http" } });
		expect(f.httpRequests[0]).not.toHaveProperty("previous_response_id");
		expect(f.requests).toHaveLength(0);
	});

	it("does not retry a forbidden upgrade or fall back to HTTP", async () => {
		const f = endpoint(undefined, { rejectUpgrade: () => new Response("WebSocket unavailable", { status: 403 }) });
		expect((await f.run()).stopReason).toBe("error");
		expect(f.counts()).toEqual({ ws: 0, upgrades: 1, http: 0 });
	});

	// Failure mode: a payload whose admission was withdrawn after provider entry still leaves on the socket, or the
	// refused WebSocket send falls back to HTTP and leaves there.
	it("admits each WebSocket send once, at the send, and neither retries nor reroutes a refusal", async () => {
		const f = endpoint();
		let withdrawn = false;
		const refusal = new RangeError("publication withdrawn");
		const beforeDispatch = mock(() => {
			if (withdrawn) throw refusal;
		});
		// The admission is withdrawn after the provider entered, while it builds the payload.
		const onPayload = () => {
			withdrawn = true;
			return undefined;
		};
		const outcome = await f.simple({ beforeDispatch, onPayload }).catch(error => error);
		expect(f.counts()).toMatchObject({ ws: 0, http: 0 });
		expect(outcome).toBe(refusal);
		expect(beforeDispatch).toHaveBeenCalledTimes(1);
		withdrawn = false;
		expectText(await f.simple({ beforeDispatch }), "WS");
		expect(f.counts()).toMatchObject({ ws: 1, http: 0 });
		expect(beforeDispatch).toHaveBeenCalledTimes(2);
	});

	// Failure mode: a frame its send admission refused is recorded as sent, so the request reads a later validation
	// error against input that never left.
	it("records a frame's input as sent only once its admission accepted it", async () => {
		const f = endpoint();
		const session = new StandardResponsesWebSocketSession(
			f.model.baseUrl,
			{ authorization: "Bearer test-key" },
			undefined,
			1000,
		);
		resources.push(async () => session.connection.close("test done"));
		await session.connection.connect();
		const sent: unknown[] = [];
		const refusal = new RangeError("publication withdrawn");
		const body = { model: "gpt-5-mini", input: [{ role: "user" as const, content: "Hello" }] };
		const refused = (async () => {
			for await (const _ of session.events(body, {
				signal: new AbortController().signal,
				chain: false,
				beforeSend: () => {
					throw refusal;
				},
				onSend: input => sent.push(input),
			})) {
				// Nothing streams for a refused frame.
			}
		})();

		expect(await refused.catch(error => error)).toBe(refusal);
		expect(sent).toEqual([]);
		expect(f.counts()).toMatchObject({ ws: 0 });
	});

	it("finishes response.done even when local handling crosses the first-event deadline", async () => {
		const clock = shiftClock();
		const f = endpoint(script([{ ...textEvents("WS", "resp_done").at(-1), type: "response.done" }]));
		const result = await f.run({
			streamIdleTimeoutMs: 5000,
			onSseEvent: event => {
				if (event.event === "response.done") clock.offset += 2000;
			},
		});
		expect(result).toMatchObject({ stopReason: "stop", responseId: "resp_done", usage: { input: 5 } });
		expect(f.requests).toHaveLength(1);
	});

	it("sends response.create with unchanged headers on one socket, reporting one handshake despite a throwing observer", async () => {
		const f = endpoint(script("TURN 1", "TURN 2"));
		const responses: ProviderResponseMetadata[] = [];
		const observed: string[] = [];
		const options: OpenAIResponsesOptions = {
			headers: { "X-Test-Header": "preserved", "OpenAI-Organization": "test-org" },
			onResponse: response => {
				responses.push(response);
			},
			onSseEvent: event => {
				if (event.event) observed.push(event.event);
				if (event.event === "response.output_text.delta") throw new Error("Diagnostic observer failed");
			},
		};
		for (const turn of [1, 2])
			expect(await f.run(options)).toMatchObject({ ...textResult(`TURN ${turn}`), usage: { input: 5, output: 3 } });
		expect(observed.filter(event => event === "response.output_text.delta")).toHaveLength(2);
		expect(responses.map(response => response.metadata)).toEqual([{ transport: "websocket", phase: "handshake" }]);
		expect(responses[0]?.requestId).toBeUndefined();
		const upgrade = f.upgrades[0];
		expect(upgrade?.path).toBe("/v1/responses");
		expect(upgrade?.headers.get("authorization")).toBe("Bearer test-key");
		expect(upgrade?.headers.get("x-test-header")).toBe("preserved");
		expect(upgrade?.headers.get("openai-organization")).toBe("test-org");
		expect(upgrade?.headers.get("openai-beta")).toBeNull();
		expect(f.requests[0]?.body).toMatchObject({ type: "response.create", model: f.model.id });
		expect(f.requests[0]?.body).not.toHaveProperty("stream");
		expect(f.requests[0]?.body).not.toHaveProperty("background");
		expect(f.counts()).toEqual({ ws: 2, upgrades: 1, http: 0 });
	});

	it("routes a side request to the parent cache without taking over its WebSocket continuation", async () => {
		const f = endpoint(script("FIRST", "SIDE", "NEXT"));
		const main = { promptCacheKey: "shared-prefix" };
		const first = await f.run(main);
		const side = { ...main, sessionId: "main:side:1", parentSessionId: "main" };
		expectText(await f.run(side, f.next(first, "Predict")), "SIDE");
		expectText(await f.run(main, f.next(first)), "NEXT");

		expect(f.counts()).toEqual({ ws: 3, upgrades: 2, http: 0 });
		const headers = f.upgrades[1]!.headers;
		expect(headers.get("session-id")).toBe("main");
		expect(headers.get("thread-id")).toBe(side.sessionId);
		expect(headers.get("x-client-request-id")).toBe(side.sessionId);
		expect(f.requests[1]!.body.prompt_cache_key).toBe(main.promptCacheKey);
		expect(f.requests[1]!.body).not.toHaveProperty("previous_response_id");
		expect(f.requests[2]!.body.previous_response_id).toBe("resp_1");
	});

	it("stays on HTTP/SSE without opt-in and honors explicit transport preferences over an injected fetch", async () => {
		const f = endpoint();
		const fetchMock = mock((input: string | URL | Request, init?: RequestInit) => fetch(input, init));
		const options = { ...f.options, fetch: Object.assign(fetchMock, { preconnect: fetch.preconnect }) };
		const call = (preferWebsockets?: boolean, extra: OpenAIResponsesOptions = {}) =>
			streamOpenAIResponses({ ...f.model, preferWebsockets }, f.context, { ...options, ...extra }).result();
		expectText(await call(undefined), "HTTP");
		expectText(await call(true), "WS");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expectText(await call(true, { preferWebsockets: false }), "HTTP");
		expectText(await call(false, { preferWebsockets: true }), "HTTP");
		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(f.counts()).toEqual({ ws: 1, upgrades: 1, http: 3 });
	});

	it("omits SSE-only WS options while preserving HTTP and payload hooks", async () => {
		const f = endpoint();
		const model = { ...f.model, compat: { ...f.model.compat, supportsObfuscationOptOut: true } };
		const hooks: OpenAIResponsesOptions = {
			extraBody: { custom_gateway_field: "same" },
			onPayload: payload => ({ ...(payload as object), metadata: { source: "hook" } }),
		};
		expectText(await f.run({ ...hooks, preferWebsockets: false }, f.context, model), "HTTP");
		expectText(await f.run(hooks, f.context, model), "WS");
		const shared = { custom_gateway_field: "same", metadata: { source: "hook" } };
		expect(f.httpRequests[0]).toMatchObject({ ...shared, stream: true });
		expect(f.httpRequests[0]?.stream_options).toMatchObject({ include_obfuscation: false });
		expect(f.requests[0]?.body).toMatchObject(shared);
		expect(f.requests[0]?.body).not.toHaveProperty("stream");
		expect(f.requests[0]?.body).not.toHaveProperty("stream_options");
		expect(f.counts()).toEqual({ ws: 1, upgrades: 1, http: 1 });
	});

	it("continues three SDK turns from the complete local transcript with store:false on one socket", async () => {
		const f = endpoint();
		await f.converse(3, () => ({ storeResponses: false }));
		expect(f.requests.map(request => request.body.store)).toEqual([false, false, false]);
		expect(f.requests.map(request => request.connection)).toEqual([1, 1, 1]);
		expect(f.chain()).toEqual(["full:1", "resp_1:1", "resp_2:1"]);
		expect(f.requests.map(request => request.body.input)).toMatchObject(
			["Hello", "Next 2", "Next 3"].map(text => [{ role: "user", content: [{ text }] }]),
		);
		expect(f.counts()).toEqual({ ws: 3, upgrades: 1, http: 0 });
	});

	it.each([
		["function", false],
		["custom", false],
		["function", true],
	] as const)("continues %s tool calls with only each new result (explicit cache: %s)", async (kind, explicit) => {
		const { name, value, args, callType } = toolKinds[kind];
		const f = endpoint(script(callEvents(kind, value, 1), callEvents(kind, value, 2), "Done"));
		const base = explicit ? getBundledModel("openai", "gpt-5.6") : f.model;
		const freeform = kind === "custom" ? { applyPatchToolType: "freeform" as const } : {};
		const model = { ...base, baseUrl: f.model.baseUrl, ...freeform };
		const context = withLookup(f.context, { name });
		const options: SimpleStreamOptions = explicit ? { promptCache: { mode: "explicit" } } : {};
		const results = await toolTurns(ctx => f.simple(options, ctx, model), context);
		expectText(results[2], "Done");
		for (const result of results.slice(0, 2))
			expect(result.content).toContainEqual(expect.objectContaining({ type: "toolCall", arguments: args }));
		expect(f.chain()).toEqual(["full:1", "resp_tool_1:1", "resp_tool_2:1"]);
		expect(f.requests[0]?.body.input).toMatchObject([{ role: "user" }]);
		expect(JSON.stringify(f.requests[0]?.body.input).includes("prompt_cache_breakpoint")).toBe(explicit);
		const output = (n: number) => (explicit ? marked(`result ${n}`) : `result ${n}`);
		expect(f.requests.slice(1).map(request => request.body.input)).toEqual(
			[1, 2].map(n => [
				expect.objectContaining({ type: `${callType}_output`, call_id: `call_${n}`, output: output(n) }),
			]),
		);
		expect(f.requests.map(request => request.connection)).toEqual([1, 1, 1]);
		expect(f.counts()).toEqual({ ws: 3, upgrades: 1, http: 0 });
	});

	it("replays complete history after history, tool, option, or post-hook payload changes", async () => {
		const f = endpoint();
		let revision = "0";
		const onPayload = (payload: unknown) => ({ ...(payload as object), metadata: { revision } });
		await f.converse(5, (turn, context) => {
			if (turn === 2) context.messages[0] = { role: "user", content: "Edited Hello", timestamp: 1 };
			if (turn === 3) context.tools = [{ name: "lookup", description: "Search", parameters: schemaType({}) }];
			if (turn === 5) revision = "1";
			// GPT-5 Mini drops sampling options in streamSimple; maxTokens survives SDK policy and reaches response.create.
			return { onPayload, ...(turn >= 4 ? { maxTokens: 1024 } : {}) };
		});
		expect(f.chain()).toEqual(["full:1", "full:3", "full:5", "full:7", "full:9"]);
		expect(JSON.stringify(f.requests[1]?.body.input)).toContain("Edited Hello");
		expect(f.requests[2]?.body.tools).toHaveLength(1);
		expect(f.requests[3]?.body.max_output_tokens).toBe(1024);
		expect(f.requests[4]?.body.metadata).toEqual({ revision: "1" });
		expect(f.upgrades).toHaveLength(1);
	});

	it("lets statefulResponses:false opt out per request without forcing response storage", async () => {
		const f = endpoint();
		await f.converse(3, turn => ({ storeResponses: false, ...(turn === 2 ? { statefulResponses: false } : {}) }));
		expect(f.chain()).toEqual(["full:1", "full:3", "resp_2:1"]);
		expect(f.requests.map(request => request.body.store)).toEqual([false, false, false]);
		expect(f.upgrades).toHaveLength(1);
	});

	it("honors a compat statefulResponses:false opt-out for socket-local continuation", async () => {
		const f = endpoint();
		await f.converse(2, undefined, { ...f.model, compat: { ...f.model.compat, statefulResponses: false } });
		expect(f.chain()).toEqual(["full:1", "full:3"]);
		expect(f.upgrades).toHaveLength(1);
	});

	it("clears the old anchor when a successful terminal response has no id", async () => {
		const f = endpoint((socket, _body, index) => {
			const events = textEvents(`TURN ${index}`, `resp_${index}`);
			// The locally constructed response keeps its created id, but not its terminal id.
			if (index === 2) delete (events.at(-1)!.response as Record<string, unknown>).id;
			send(socket, events);
		});
		expect(await f.converse(4)).toMatchObject([1, 2, 3, 4].map(turn => textResult(`TURN ${turn}`)));
		expect(f.chain()).toEqual(["full:1", "resp_1:1", "full:5", "resp_3:1"]);
		expect(f.counts()).toEqual({ ws: 4, upgrades: 1, http: 0 });
	});

	it.each([
		["previous_response_not_found", "Response expired", true],
		["invalid_request_error", "Invalid previous_response_id", true],
		["invalid_request_error", "previous_response_id unsupported", false],
	] as const)("retries a first-frame %s (%s) once on the same socket", async (code, message, recover) => {
		const rejection = [errorFrame(code, message)];
		const f = endpoint(script("FIRST", rejection, recover ? "RECOVERED" : rejection, "CONTINUED"));
		const context = f.next(await f.simple());
		const second = await f.simple({}, context);
		expect(second.stopReason).toBe(recover ? "stop" : "error");
		expect(f.requests.map(request => request.connection)).toEqual([1, 1, 1]);
		expect(f.chain()).toEqual(["full:1", "resp_1:1", "full:3"]);
		expect(f.requests[2]?.body.input).toMatchObject([
			{ content: [{ text: "Hello" }] },
			{ role: "assistant", content: [{ text: "FIRST" }] },
			{ content: [{ text: "Next" }] },
		]);
		if (recover) {
			expectText(second, "RECOVERED");
			expectText(await f.simple({}, f.next(second, "Again", context)), "CONTINUED");
			expect(f.chain()[3]).toBe("resp_3:1");
		} else {
			await f.waitForClosed(1);
		}
		expect(f.counts()).toEqual({ ws: recover ? 4 : 3, upgrades: 1, http: 0 });
	});

	it.each(anchorFailures)("never replays %s and retires its connection", async (_name, frames, visible, generated) => {
		const f = endpoint(script("FIRST", frames, "NEW CONNECTION"));
		const context = f.next(await f.simple());
		const { deltas, result } = await collect(streamSimple(f.model, context, f.ws));
		expect(result.stopReason).toBe("error");
		expect(deltas).toBe(visible);
		expect(result.usage.output).toBe(generated);
		await f.waitForClosed(1);
		expect((await f.simple({}, context)).stopReason).toBe("stop");
		expect(f.chain()).toEqual(["full:1", "resp_1:1", "full:3"]);
		expect(f.requests[2]?.connection).not.toBe(f.requests[0]?.connection);
		expect(f.counts()).toEqual({ ws: 3, upgrades: 2, http: 0 });
	});

	it("stops sending continuation anchors after three consecutive stale rejections", async () => {
		const f = endpoint((socket, body, index) =>
			send(socket, body.previous_response_id === undefined ? textEvents("FULL", `resp_${index}`) : [STALE]),
		);
		await f.converse(5);
		// Each anchored turn costs exactly one rejected frame; turn 5 goes straight to full history.
		expect(f.chain()).toEqual(["full:1", "resp_1:1", "full:3", "resp_3:1", "full:5", "resp_5:1", "full:7", "full:9"]);
		expect(f.upgrades).toHaveLength(1);
	});

	it.each([
		["an expired inbound reuse window", 30_001, { streamFirstEventTimeoutMs: 250 }, "test-key"],
		["a credential change", 0, { apiKey: "replacement-key" }, "replacement-key"],
	] as const)("replaces an idle OPEN socket after %s without anchoring", async (_name, elapsed, extra, key) => {
		const clock = shiftClock();
		const f = endpoint();
		const first = await f.simple();
		clock.offset += elapsed;
		expect(f.sockets.size).toBe(1);
		expectText(await f.simple(extra, f.next(first)), "WS");
		expect(f.upgrades[1]?.headers.get("authorization")).toBe(`Bearer ${key}`);
		expect(f.chain()).toEqual(["full:1", "full:3"]);
		expect(f.counts()).toEqual({ ws: 2, upgrades: 2, http: 0 });
	});

	it("reconnects after server close without sending a cross-connection response anchor", async () => {
		const f = endpoint((socket, _body, index) => {
			send(socket, textEvents("WS", `resp_${index}`));
			if (index === 1) socket.close(1000, "retire");
		});
		const clientClosed = Promise.withResolvers<void>();
		const descriptor = Object.getOwnPropertyDescriptor(EventedWebSocket.prototype, "onclose")!;
		resources.push(async () => {
			Object.defineProperty(EventedWebSocket.prototype, "onclose", descriptor);
		});
		Object.defineProperty(EventedWebSocket.prototype, "onclose", {
			...descriptor,
			set(this: WebSocket, handler: WebSocket["onclose"]) {
				const wrapped = (event: CloseEvent) => {
					handler?.call(this, event);
					clientClosed.resolve();
				};
				descriptor.set?.call(this, handler ? wrapped : handler);
			},
		});
		const options = { statefulResponses: true };
		const first = await f.run(options);
		expect(first.stopReason).toBe("stop");
		await f.waitForClosed(1);
		// Bun's server close callback can run before the client even receives completed.
		// Wait for the peer close to be observable rather than racing a still-OPEN client.
		await clientClosed.promise;
		expect((await f.run(options, f.next(first))).stopReason).toBe("stop");
		expect(f.upgrades).toHaveLength(2);
		expect(f.chain()).toEqual(["full:1", "full:3"]);
	});

	it("isolates a concurrent temporary socket from the busy session's continuation anchor", async () => {
		const held = Promise.withResolvers<ResponsesSocket>();
		const f = endpoint(script("SEED", held.resolve, "SECOND", "AFTER"));
		const context = f.next(await f.simple(), "Primary");
		const first = f.simple({}, context);
		const firstSocket = await held.promise;
		expectText(await f.simple({}, context), "SECOND");
		send(firstSocket, textEvents("FIRST", "resp_first"));
		const primary = await first;
		expectText(primary, "FIRST");
		expectText(await f.simple({}, f.next(primary, "After", context)), "AFTER");
		expect(f.chain()).toEqual(["full:1", "resp_1:1", "full:3", "resp_first:1"]);
		expect(f.requests.map(request => request.connection)).toEqual([1, 1, 2, 1]);
		expect(f.counts()).toEqual({ ws: 4, upgrades: 2, http: 0 });
	});

	it("cancels only its own concurrent request and retires the cancelled socket", async () => {
		const firstSeen = Promise.withResolvers<ResponsesSocket>();
		const secondSeen = Promise.withResolvers<ResponsesSocket>();
		const f = endpoint(script(firstSeen.resolve, secondSeen.resolve));
		const controller = new AbortController();
		const first = f.run({ signal: controller.signal });
		await firstSeen.promise;
		const second = f.run();
		const secondSocket = await secondSeen.promise;
		controller.abort();
		expect((await first).stopReason).toBe("aborted");
		await f.waitForClosed(1);
		send(secondSocket, textEvents("SURVIVED", "resp_survived"));
		expectText(await second, "SURVIVED");
		expect(f.requests).toHaveLength(2);
	});

	it.each(wireFailures)("surfaces %s, then replies %s", async (_, answer, visible, reply, first, next) => {
		const f = endpoint(script(answer, "AFTER"));
		const { deltas, result } = await collect(streamOpenAIResponses(f.model, f.context, { ...f.ws, ...first }));
		expect(result.stopReason).toBe("error");
		expect(deltas).toBe(visible);
		expect(f.counts()).toEqual({ ws: 1, upgrades: 1, http: 0 });
		await f.waitForClosed(1);
		expectText(await f.run(next), reply);
		expect(f.counts()).toEqual(reply === "HTTP" ? { ws: 1, upgrades: 1, http: 1 } : { ws: 2, upgrades: 2, http: 0 });
	});

	it("times out a stalled response without replay and closes its socket", async () => {
		const f = endpoint(() => {});
		// The fixture's 1 s first-event deadline: a shorter one can expire during the
		// WebSocket handshake on a loaded machine, which falls back to HTTP instead.
		const result = await f.run();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("timed out");
		expect(f.counts()).toEqual({ ws: 1, upgrades: 1, http: 0 });
		await f.waitForClosed(1);
	});

	it("releaseSession closes only that conversation, close cleans the remainder, and stateless calls keep no socket", async () => {
		const f = endpoint();
		await f.run();
		await f.run({ sessionId: "other" });
		f.release("main");
		await f.waitForClosed(1);
		expect(f.sockets.size).toBe(1);
		await f.run({ sessionId: "other" });
		expect(f.upgrades).toHaveLength(2);
		f.closeAll();
		await f.waitForClosed(2);
		expect(f.sockets.size).toBe(0);
		expect((await f.run({ providerSessionState: undefined })).stopReason).toBe("stop");
		await f.waitForClosed(3);
		expect(f.sockets.size).toBe(0);
	});

	it.each(["close", "releaseSession"] as const)("retires the active request on %s only", async action => {
		const arrived = Promise.withResolvers<ResponsesSocket>();
		const f = endpoint(script(arrived.resolve, "REPLACEMENT"));
		const old = f.run();
		await arrived.promise;
		if (action === "close") f.closeAll();
		else f.release("main");
		const replacement = f.run();
		expect((await old).stopReason).toBe("error");
		expectText(await replacement, "REPLACEMENT");
		expect((await f.run()).stopReason).toBe("stop");
		expect(f.requests[1]?.body.previous_response_id).toBeUndefined();
		expect(f.requests[2]?.connection).toBe(f.requests[1]?.connection);
		expect(f.counts()).toEqual({ ws: 3, upgrades: 2, http: 0 });
	});

	it("does not create a second WS generation for a successful empty completion", async () => {
		const f = endpoint(script([emptyCompleted("empty")]));
		expect(await f.run()).toMatchObject({ stopReason: "stop", content: [] });
		expect(f.counts()).toEqual({ ws: 1, upgrades: 1, http: 0 });
	});

	it("keeps a no-state handshake fallback on SSE across the original empty-completion retry", async () => {
		const f = endpoint(undefined, {
			rejectUpgrade: () => new Response(null, { status: 426 }),
			httpResponse: (_body, index) =>
				sse(index === 1 ? [emptyCompleted("empty_http")] : textEvents("HTTP RETRIED", "retried")),
		});
		expectText(await f.run({ providerSessionState: undefined, providerRetryWait: async () => {} }), "HTTP RETRIED");
		expect(f.counts()).toEqual({ ws: 0, upgrades: 1, http: 2 });
	});

	it("does not recreate a provider session the host retired while retrying an empty completion", async () => {
		const f = endpoint(undefined, {
			httpResponse: (_body, index) => {
				if (index > 1) return sse(textEvents("HTTP RETRIED", "retried"));
				// The host retires the session mid-request (a model switch); the retry must not re-create it.
				f.providerSessionState.clear();
				return sse([emptyCompleted("empty_http")]);
			},
		});
		expectText(await f.run({ preferWebsockets: false, providerRetryWait: async () => {} }), "HTTP RETRIED");
		expect(f.httpRequests).toHaveLength(2);
		expect(f.providerSessionState.size).toBe(0);
	});

	it("retries a strict-tools validation rejection without strict on the same healthy leased connection", async () => {
		const rejection = errorFrame("invalid_function_parameters", STRICT_SCHEMA, { param: "tools", ...INVALID }, 400);
		const f = endpoint(script([rejection], "STRICT RECOVERED"));
		expectText(await f.run({}, withLookup(f.context, { strict: true })), "STRICT RECOVERED");
		const strict = f.requests.map(request => (request.body.tools as Array<{ strict?: boolean }>)[0]?.strict);
		expect(strict).toEqual([true, undefined]);
		expect(f.counts()).toEqual({ ws: 2, upgrades: 1, http: 0 });
	});

	it("negotiates a statusless explicit effort rejection before publishing the stream", async () => {
		const message = "reasoning.effort high is not supported. Supported values are: low, medium";
		const rejection = errorFrame("unsupported_value", message, { ...INVALID, param: "reasoning.effort" });
		const f = endpoint(script([rejection], "EFFORT RECOVERED"));
		expectText(await f.run({ reasoning: "high" }), "EFFORT RECOVERED");
		expect((await f.run({ reasoning: "high" })).stopReason).toBe("stop");
		const efforts = f.requests.map(request => (request.body.reasoning as { effort?: string }).effort);
		expect(efforts).toEqual(["high", "medium", "medium"]);
		expect(f.counts()).toEqual({ ws: 3, upgrades: 1, http: 0 });
	});

	it("does not re-handshake after parameter rejection loses its connection; the next call uses SSE", async () => {
		const f = endpoint(
			script(socket => {
				send(socket, [errorFrame(undefined, STRICT_SCHEMA, INVALID, 400)]);
				socket.close(1011, "cannot retry this connection");
			}),
		);
		const context = withLookup(f.context);
		expect((await f.run({}, context)).stopReason).toBe("error");
		expect(f.counts()).toEqual({ ws: 1, upgrades: 1, http: 0 });
		expectText(await f.run({}, context), "HTTP");
		expect(f.httpRequests).toHaveLength(1);
	});

	it("does not mistake an in-band rate limit for strict validation or WS incompatibility", async () => {
		const message = "strict tools temporarily unavailable: rate limit";
		const rateLimit = errorFrame("rate_limit_exceeded", message, INVALID, 429);
		const f = endpoint(script([rateLimit], "RATE RECOVERED"));
		const context = withLookup(f.context);
		expect(await f.run({}, context)).toMatchObject({ stopReason: "error", errorStatus: 429 });
		expect(f.counts()).toEqual({ ws: 1, upgrades: 1, http: 0 });
		expect((await f.run({}, context)).stopReason).toBe("stop");
		expect(f.counts()).toEqual({ ws: 2, upgrades: 2, http: 0 });
	});

	it("bounds a pending handshake by the shorter first-event timeout and sticks to SSE after a repeat", async () => {
		// Real Bun socket setup exercises the platform deadline; fake timers cannot drive the handshake.
		const stalled = stalledUpgrade();
		const f = endpoint(undefined, { rejectUpgrade: () => stalled });
		for (let call = 0; call < 3; call++)
			expect((await f.run({ streamFirstEventTimeoutMs: 100 })).stopReason).toBe("stop");
		// One timeout falls back for its own request only; the second consecutive one sticks.
		expect(f.counts()).toEqual({ ws: 0, upgrades: 2, http: 3 });
	}, 2_000);

	it("keeps WS after a single handshake timeout once a later exchange completes", async () => {
		const f = endpoint(undefined, {
			rejectUpgrade: () => (f.upgrades.length % 2 === 1 ? stalledUpgrade() : undefined),
		});
		const results: AssistantMessage[] = [];
		for (let call = 0; call < 4; call++)
			results.push(await f.run({ streamFirstEventTimeoutMs: 100, cacheRetention: "none" }));
		// Timeout, WS success (resets the count), timeout, WS again: no sticky downgrade.
		expect(results).toMatchObject(["HTTP", "WS", "HTTP", "WS"].map(textResult));
		expect(f.counts()).toEqual({ ws: 2, upgrades: 4, http: 2 });
	}, 3_000);

	it("does not turn pre-exchange queue overflow into session-wide SSE downgrade", async () => {
		const f = endpoint();
		const failed = await f.run({
			onResponse: async () => {
				const socket = f.sockets.get(1)!;
				const frame = JSON.stringify({ type: "response.created", response: { id: "overflow" } });
				// Fill the actual 4096-frame channel before a reader owns the exchange. Cork the burst so the
				// 4097 frames go out in a few large writes: under gVisor, 4097 separate small writes on loopback
				// TCP arrive too slowly for the queue to overflow before the test times out.
				socket.cork(() => {
					for (let index = 0; index <= 4096; index++) socket.send(frame);
				});
				await f.waitForClosed(1);
			},
		});
		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toContain("queue");
		expectText(await f.run(), "WS");
		expect(f.counts()).toEqual({ ws: 1, upgrades: 2, http: 0 });
	});

	it("keeps a concurrent lease's network downgrade after its temporary sibling completes", async () => {
		const firstSocket = Promise.withResolvers<ResponsesSocket>();
		const secondSocket = Promise.withResolvers<ResponsesSocket>();
		const f = endpoint(script(firstSocket.resolve, secondSocket.resolve, "UNEXPECTED_WS"));
		const options: OpenAIResponsesOptions = { cacheRetention: "none" };
		const first = f.run(options);
		const firstPeer = await firstSocket.promise;
		const second = f.run(options);
		const secondPeer = await secondSocket.promise;
		send(firstPeer, textEvents("COMPLETED_SIBLING", "completed_sibling"));
		expect((await first).stopReason).toBe("stop");
		await f.waitForClosed(1);
		secondPeer.terminate();
		expect((await second).stopReason).toBe("error");
		expectText(await f.run(options), "HTTP");
		expect(f.counts()).toEqual({ ws: 2, upgrades: 2, http: 1 });
	});

	it("marks a full replay when explicit caching starts mid-session, then appends marked user turns", async () => {
		const f = endpoint();
		const model = { ...getBundledModel("openai", "gpt-5.6"), baseUrl: f.model.baseUrl };
		await f.converse(4, turn => (turn > 1 ? { promptCache: { mode: "explicit" } } : {}), model);
		expect(f.chain()).toEqual(["full:1", "full:3", "resp_2:1", "resp_3:1"]);
		expect(JSON.stringify(f.requests[1]?.body.input)).toContain("prompt_cache_breakpoint");
		expect(f.requests.slice(2).map(request => request.body.input)).toEqual(
			[3, 4].map(turn => [{ role: "user", content: marked(`Next ${turn}`) }]),
		);
		expect(f.counts()).toEqual({ ws: 4, upgrades: 1, http: 0 });
	});
});

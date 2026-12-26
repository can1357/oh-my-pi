import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamAzureOpenAIResponses } from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import {
	buildParams,
	type OpenAIResponsesOptions,
	streamOpenAIResponses,
} from "@oh-my-pi/pi-ai/providers/openai-responses";
import { stream as streamModel, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	AssistantMessage,
	Context,
	FetchImpl,
	Model,
	ProviderSessionState,
	SimpleStreamOptions,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withEnv } from "./helpers";

type Body = Record<string, unknown>;
type Options = OpenAIResponsesOptions & SimpleStreamOptions;

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const UNSUPPORTED = "OpenAI explicit prompt caching is unsupported";
const model = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;

function variant<TApi extends "openai-responses" | "azure-openai-responses" = "openai-responses">(
	provider: string,
	id: string,
	baseUrl = "https://api.openai.com/v1",
	api = "openai-responses" as TApi,
): Model<TApi> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});
}

const openRouterModel = variant("openrouter", "openai/gpt-5.5", "https://openrouter.ai/api/v1");
const openRouterAnthropicModel = variant("openrouter", "anthropic/claude-sonnet-4.5", "https://openrouter.ai/api/v1");
const gpt56Model = variant("openai", "gpt-5.6");
// gpt-5.5 lacks explicit prompt-cache support.
const gpt55Model = variant("openai", "gpt-5.5");
const azureModel = variant("azure", "gpt-5.6", "https://example.openai.azure.com/openai/v1", "azure-openai-responses");

function sse(responseId: string, messageId = "msg_1"): Response {
	const item = { type: "message", id: messageId, role: "assistant" };
	const events = [
		{ type: "response.created", response: { id: responseId, status: "in_progress" } },
		{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: "Hello" },
		{
			type: "response.output_item.done",
			item: { ...item, status: "completed", content: [{ type: "output_text", text: "Hello" }] },
		},
		{
			type: "response.completed",
			response: {
				id: responseId,
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/** Sends one request through `via` and returns the headers and JSON body that reached fetch. */
async function capture(
	options: Options,
	{
		model: requestModel = model,
		via = "provider",
		context = { systemPrompt: ["stable system"], messages: [{ role: "user", content: "hi", timestamp: 0 }] },
	}: { model?: Model<"openai-responses">; via?: "provider" | "dispatch" | "simple"; context?: Context } = {},
): Promise<{ headers: Headers; body: Body }> {
	let init: RequestInit | undefined;
	const fetch: FetchImpl = vi.fn(async (_input: string | URL | Request, requestInit?: RequestInit) => {
		init = requestInit;
		return sse("resp_1");
	});
	const fullOptions = { apiKey: "test-key", ...options, fetch };
	const events =
		via === "simple"
			? streamSimple(requestModel, context, fullOptions)
			: via === "dispatch"
				? streamModel(requestModel, context, fullOptions)
				: streamOpenAIResponses(requestModel, context, fullOptions);
	await events.result();
	return { headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Body };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OpenAI Responses explicit prompt cache policy", () => {
	const historicalContext: Context = {
		messages: [
			{ role: "user", content: [{ type: "text", text: "stable history" }], timestamp: 0 },
			{ role: "user", content: [{ type: "text", text: "current prompt" }], timestamp: 1 },
		],
	};
	const explicit = { promptCache: { mode: "explicit" as const } };
	const promptOnly: Context = { messages: [{ role: "user", content: "prompt", timestamp: 0 }] };

	it.each([
		["unset policy keeps the legacy shape", {}, undefined, false],
		["implicit mode leaves boundaries automatic", { promptCache: { mode: "implicit" } }, "30m", false],
		["long retention leaves the request lifetime alone", { cacheRetention: "long" }, undefined, false],
		[
			"an explicit policy sets the request lifetime under long retention",
			{ cacheRetention: "long", promptCache: { mode: "explicit", ttl: "30m" } },
			"30m",
			true,
		],
		["breakpoint none places no markers", { promptCache: { mode: "explicit", breakpoint: "none" } }, "30m", false],
	] as const)("%s", (_name, options: OpenAIResponsesOptions, ttl, marked) => {
		const params = buildParams(
			gpt56Model,
			historicalContext,
			{ sessionId: "cache-key", ...options },
			undefined,
		).params;

		expect(params.prompt_cache_key).toBeUndefined();
		const mode = options.promptCache?.mode ?? "implicit";
		expect(params.prompt_cache_options).toEqual(ttl && { mode, ttl });
		expect(params.prompt_cache_retention).toBeUndefined();
		expect(JSON.stringify(params.input).includes("prompt_cache_breakpoint")).toBe(marked);
	});

	describe("explicit boundaries in a tool loop", () => {
		const toolResult = (round: number, side: string): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: `call_${round}${side}`,
			toolName: "read",
			content: [{ type: "text", text: `round ${round} ${side}` }],
			isError: false,
			timestamp: round,
		});
		const toolRound = (round: number): [AssistantMessage, ToolResultMessage, ToolResultMessage] => [
			{
				role: "assistant",
				content: ["a", "b"].map(side => ({
					type: "toolCall" as const,
					id: `call_${round}${side}`,
					name: "read",
					arguments: { path: side },
				})),
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.6",
				usage,
				stopReason: "toolUse",
				timestamp: round,
			},
			toolResult(round, "a"),
			toolResult(round, "b"),
		];
		const loop = (rounds: number): Context => ({
			systemPrompt: ["stable developer instruction"],
			messages: [
				{ role: "user", content: "read both files", timestamp: 0 },
				...Array.from({ length: rounds }, (_, index) => toolRound(index + 1)).flat(),
			],
		});
		const inputOf = (context: Context) => buildParams(gpt56Model, context, explicit, undefined).params.input ?? [];
		const markedTexts = (input: unknown) =>
			[...JSON.stringify(input).matchAll(/"text":"([^"]*)","prompt_cache_breakpoint"/g)].map(match => match[1]);

		it("marks the instructions, each user message and the end of each tool-output run", () => {
			const context = loop(2);
			context.messages.push({ role: "user", content: "summarize", timestamp: 9 });

			expect(markedTexts(inputOf(context))).toEqual([
				"stable developer instruction",
				"read both files",
				"round 1 b",
				"round 2 b",
				"summarize",
			]);
			expect(context.messages[2]).toMatchObject({ content: [{ type: "text", text: "round 1 a" }] });
		});

		it("marks only the final custom-tool output in a mixed output run", () => {
			const [calls, read, edit] = toolRound(1);
			calls.content[1] = {
				type: "toolCall",
				id: edit.toolCallId,
				name: "edit",
				customWireName: "apply_patch",
				arguments: { input: "*** Begin Patch\n*** End Patch" },
			};
			edit.toolName = "edit";
			const input = inputOf({ messages: [...historicalContext.messages, calls, read, edit] });

			expect(input.slice(-2)).toMatchObject([
				{ type: "function_call_output", output: "round 1 a" },
				{
					type: "custom_tool_call_output",
					output: [{ type: "input_text", text: "round 1 b", prompt_cache_breakpoint: { mode: "explicit" } }],
				},
			]);
		});

		// Explicit mode only reads at markers the request carries: request N+1 must
		// still mark every boundary request N wrote, or nothing is ever read back.
		it("keeps every earlier marker byte-identical as the loop grows", () => {
			const first = inputOf(loop(1));
			const next = inputOf(loop(2));

			expect(next.slice(0, first.length)).toEqual(first);
			expect(markedTexts(next)).toEqual([...markedTexts(first), "round 2 b"]);
		});
	});

	it("routes explicit policy through streamSimple", async () => {
		const { body } = await capture(
			{ sessionId: "cache-key", ...explicit },
			{ model: gpt56Model, via: "simple", context: historicalContext },
		);

		expect(body).not.toHaveProperty("prompt_cache_key");
		expect(body.prompt_cache_options).toEqual({ mode: "explicit", ttl: "30m" });
		expect((body.input as unknown[])[0]).toMatchObject({
			content: [{ type: "input_text", text: "stable history", prompt_cache_breakpoint: { mode: "explicit" } }],
		});
	});

	it("rejects explicit policy on unsupported models before any request is sent", () => {
		const fetch: FetchImpl = vi.fn(async () => {
			throw new Error("Unsupported Responses requests must not reach fetch");
		});
		const options = { apiKey: "test-key", ...explicit, fetch };

		expect(() => streamSimple(gpt55Model, promptOnly, options)).toThrow(UNSUPPORTED);
		expect(() => streamSimple(azureModel, promptOnly, options)).toThrow(UNSUPPORTED);
		expect(() => streamModel(azureModel, promptOnly, options)).toThrow(UNSUPPORTED);
		expect(() => streamAzureOpenAIResponses(azureModel, promptOnly, options)).toThrow(UNSUPPORTED);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("defers explicit policy validation to the gateway-resolved model for pi-native transport", async () => {
		const sidecarModel: Model<"openai-responses"> = {
			...gpt55Model,
			id: "gateway-model",
			baseUrl: "http://gateway.internal",
			transport: "pi-native",
		};
		const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { options?: SimpleStreamOptions };
			expect(body.options?.promptCache).toEqual({ mode: "explicit" });
			const message = {
				role: "assistant",
				content: [],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.6",
				usage,
				stopReason: "stop",
				timestamp: 0,
			};
			return new Response(`data: ${JSON.stringify({ type: "done", reason: "stop", message })}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		}) as FetchImpl;
		const options = { apiKey: "gateway-token", ...explicit, fetch };
		const result = await streamSimple(sidecarModel, promptOnly, options).result();

		expect(result.stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each([
		["the cacheRetention option", { cacheRetention: "none" as const }, {}],
		["PI_CACHE_RETENTION", {}, { PI_CACHE_RETENTION: "none" }],
	])("treats retention none from %s as a disabled no-op before explicit validation", async (_name, options, env) => {
		await withEnv(env, async () => {
			const { body } = await capture({ ...options, ...explicit }, { model: gpt55Model, via: "simple" });

			expect(body).not.toHaveProperty("prompt_cache_options");
			expect(JSON.stringify(body.input)).toContain("input_text");
			expect(JSON.stringify(body.input)).not.toContain("prompt_cache_breakpoint");
		});
	});

	it.each(["short", "long"])("still rejects explicit policy when PI_CACHE_RETENTION=%s", async retention => {
		await withEnv({ PI_CACHE_RETENTION: retention }, () => {
			expect(() => streamSimple(gpt55Model, promptOnly, { apiKey: "test-key", ...explicit })).toThrow(UNSUPPORTED);
		});
	});
});

describe("GPT-5.6+ prompt cache head", () => {
	const spawnContext: Context = {
		systemPrompt: ["static prompt", "<project-context>\nrepo</project-context>", "per-spawn assignment"],
		messages: [{ role: "user", content: "go", timestamp: 0 }],
	};
	/** Each marked text with its breakpoint, in request order. */
	const breakpoints = (input: unknown) =>
		[...JSON.stringify(input).matchAll(/"text":"([^"]*)","prompt_cache_breakpoint":(\{[^}]*\})/g)].map(match => [
			match[1],
			JSON.parse(match[2]!),
		]);

	it("closes the head on the last static segment, before per-directory and per-spawn text", () => {
		const { params } = buildParams(gpt56Model, spawnContext, { sessionId: "session-1" }, undefined);

		expect(breakpoints(params.input)).toEqual([["static prompt", { mode: "explicit" }]]);
		expect(params).not.toHaveProperty("prompt_cache_options");
	});

	it("gives only the head a 12h lifetime under long retention", () => {
		const { params } = buildParams(gpt56Model, spawnContext, { cacheRetention: "long" }, undefined);

		expect(breakpoints(params.input)).toEqual([["static prompt", { mode: "explicit", ttl: "12h" }]]);
		expect(params.prompt_cache_options).toBeUndefined();
	});

	it("keeps the head's lifetime where an explicit boundary closes on the same item", () => {
		const { params } = buildParams(
			gpt56Model,
			{ systemPrompt: ["static prompt"], messages: [{ role: "user", content: "go", timestamp: 0 }] },
			{ cacheRetention: "long", promptCache: { mode: "explicit" } },
			undefined,
		);

		expect(breakpoints(params.input)).toEqual([
			["static prompt", { mode: "explicit", ttl: "12h" }],
			["go", { mode: "explicit" }],
		]);
		expect(params.prompt_cache_options).toEqual({ mode: "explicit", ttl: "30m" });
	});

	it("marks nothing without caching or on models without breakpoints", () => {
		expect(
			breakpoints(buildParams(gpt56Model, spawnContext, { cacheRetention: "none" }, undefined).params.input),
		).toEqual([]);
		expect(breakpoints(buildParams(gpt55Model, spawnContext, {}, undefined).params.input)).toEqual([]);
	});

	it("sends a session or explicit key only to models that route by it", () => {
		const options = { sessionId: "session-1", promptCacheKey: "parent-key" };

		expect(buildParams(gpt56Model, spawnContext, options, undefined).params.prompt_cache_key).toBeUndefined();
		expect(buildParams(gpt55Model, spawnContext, options, undefined).params.prompt_cache_key).toBe("parent-key");
	});

	it("shares the head between Stencil sessions where the system prompt can carry a breakpoint", () => {
		const request = (id: string) =>
			buildParams(
				variant("stencil", id, "https://cloud.stencil.so/v1"),
				spawnContext,
				{ sessionId: "session-1", cacheRetention: "short" },
				undefined,
			).params;

		const shared = request("openai/gpt-6.2-sol");
		expect(breakpoints(shared.input)).toEqual([["static prompt", { mode: "explicit" }]]);
		expect(shared.prompt_cache_key).toBeUndefined();

		// 6.1 sends the system prompt as `instructions`, so its session key stays.
		const keyed = request("openai/gpt-6.1-terra");
		expect(breakpoints(keyed.input)).toEqual([]);
		expect(keyed.prompt_cache_key).toBe("session-1");
	});
});

describe("openai-responses cache affinity", () => {
	it.each([
		["sets routing headers and cache key from sessionId", { sessionId: "session-123" }, "session-123", "session-123"],
		[
			"keeps an explicit prompt cache key separate from routing headers",
			{ sessionId: "side-channel-456", promptCacheKey: "session-123" },
			"side-channel-456",
			"session-123",
		],
	])("official OpenAI %s", async (_name, options, routingId, cacheKey) => {
		const { headers, body } = await capture(options);

		expect(headers.get("session-id")).toBe(routingId);
		expect(headers.get("x-client-request-id")).toBe(routingId);
		expect(body.prompt_cache_key).toBe(cacheKey);
	});

	it("routes a fork with a long parent id under the main request's session header and cache key", async () => {
		const parentSessionId = "a".repeat(80);
		const main = await capture({ sessionId: parentSessionId });
		const side = await capture({ sessionId: "side", parentSessionId, promptCacheKey: parentSessionId });
		expect(side.body.prompt_cache_key).toBe(main.body.prompt_cache_key);
		expect(side.headers.get("session-id")).toBe(main.headers.get("session-id"));
		expect(side.headers.get("thread-id")).toBe("side");
	});

	it("routes a fork by its parent even when both requests use an explicit cache key", async () => {
		const promptCacheKey = "shared-prefix";
		const main = await capture({ sessionId: "main", promptCacheKey });
		const side = await capture({ sessionId: "side", parentSessionId: "main", promptCacheKey }, { via: "simple" });
		expect(side.body.prompt_cache_key).toBe(promptCacheKey);
		expect(side.headers.get("session-id")).toBe(main.headers.get("session-id"));
		expect(side.headers.get("thread-id")).toBe("side");
		expect(side.headers.get("x-client-request-id")).toBe("side");
	});

	it("keeps a fork on its own route when caching is disabled", async () => {
		const { headers, body } = await capture({
			sessionId: "side",
			parentSessionId: "main",
			promptCacheKey: "main",
			cacheRetention: "none",
		});
		expect(headers.get("session-id")).toBe("side");
		expect(body).not.toHaveProperty("prompt_cache_key");
	});

	it("forwards textVerbosity through streamSimple to the text config", async () => {
		const { body } = await capture({ textVerbosity: "low" }, { via: "simple" });

		expect(body.text).toEqual({ verbosity: "low" });
	});

	it.each([
		["xAI OAuth", variant("xai-oauth", "grok-build", "https://api.x.ai/v1")],
		["paid xAI", variant("xai", "grok-code-fast-1", "https://api.x.ai/v1")],
	])("%s sets x-grok-conv-id affinity without mutating reused options", async (_name, xaiModel) => {
		const options: Options = {
			sessionId: "session-123",
			headers: { existing: "header" },
			extraBody: { existing: true },
		};
		const snapshot = structuredClone(options);

		for (let attempt = 0; attempt < 2; attempt++) {
			const { headers, body } = await capture(options, { model: xaiModel, via: "dispatch" });
			expect(headers.get("x-grok-conv-id")).toBe("session-123");
			expect(body.prompt_cache_key).toBe("session-123");
			expect(body.existing).toBe(true);
			expect(body.reasoning).toBeUndefined();
		}
		expect(options).toEqual(snapshot);
	});

	it("routes OpenRouter side requests by the parent session_id", async () => {
		const { body } = await capture({ sessionId: "main:side:1", parentSessionId: "main" }, { model: openRouterModel });

		expect(body.session_id).toBe("main");
	});

	it("sets OpenRouter Responses session_id in the body instead of routing headers", async () => {
		const { headers, body } = await capture(
			{ sessionId: "workflow-123", promptCacheKey: "cache-key-123" },
			{ model: openRouterModel },
		);

		expect(headers.get("session-id")).toBeNull();
		expect(headers.get("x-client-request-id")).toBeNull();
		expect(body.session_id).toBe("workflow-123");
		expect(body.prompt_cache_key).toBe("cache-key-123");
	});

	it.each([
		[undefined, { type: "ephemeral" }],
		["long" as const, { type: "ephemeral", ttl: "1h" }],
	])("sets OpenRouter Anthropic cache_control for retention %s", async (cacheRetention, cacheControl) => {
		const { body } = await capture(
			{ sessionId: "workflow-123", cacheRetention },
			{ model: openRouterAnthropicModel },
		);

		expect(body.cache_control).toEqual(cacheControl);
	});

	it("keeps OpenRouter session_id past the prompt-cache-key limit and hashes it only past 256 chars", async () => {
		const longId = "s".repeat(100);
		const long = await capture({ sessionId: longId }, { model: openRouterModel });
		expect(long.body.session_id).toBe(longId);
		expect(long.body.prompt_cache_key).not.toBe(longId);

		const tooLongId = "s".repeat(300);
		const { session_id } = (await capture({ sessionId: tooLongId }, { model: openRouterModel })).body;
		expect(typeof session_id).toBe("string");
		expect((session_id as string).length).toBeLessThanOrEqual(256);
		expect(session_id).not.toBe(tooLongId);
	});

	it("lets explicit extraBody override OpenRouter session_id and official prompt_cache_key", async () => {
		const openRouter = await capture(
			{ sessionId: "workflow-123", extraBody: { session_id: "body-wins" } },
			{ model: openRouterModel },
		);
		expect(openRouter.body.session_id).toBe("body-wins");

		const { body } = await capture({
			sessionId: "session-123",
			extraBody: { prompt_cache_key: "adapter-cache-key", x_provider_hint: "xai" },
		});
		expect(body.prompt_cache_key).toBe("adapter-cache-key");
		expect(body.x_provider_hint).toBe("xai");
	});

	it("sends an async onPayload replacement body", async () => {
		const input = [{ role: "user", content: [{ type: "input_text", text: "replacement" }] }];
		const { body } = await capture({
			onPayload: async payload => ({ ...(payload as Body), input, prompt_cache_key: "replacement-cache-key" }),
		});

		expect(body.input).toEqual(input);
		expect(body.prompt_cache_key).toBe("replacement-cache-key");
	});

	it("reapplies onPayload replacements on stateful stale-chain retry", async () => {
		const requestBodies: Body[] = [];
		let payloadCall = 0;
		const fetch: FetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			requestBodies.push(JSON.parse(String(init?.body)) as Body);
			const n = requestBodies.length;
			if (n === 2) {
				const error = { message: "previous_response_id not found", code: "previous_response_not_found" };
				return Response.json({ error: { ...error, type: "invalid_request_error" } }, { status: 400 });
			}
			return sse(n === 1 ? "resp_first" : "resp_retry", `msg_${n}`);
		});
		const options: OpenAIResponsesOptions = {
			apiKey: "test-key",
			fetch,
			onPayload: async payload => ({ ...(payload as Body), input: replacement(++payloadCall) }),
			providerSessionState: new Map<string, ProviderSessionState>(),
			sessionId: "stateful-retry-session",
			statefulResponses: true,
		};
		const firstUser = { role: "user" as const, content: "first", timestamp: Date.now() };
		const systemPrompt = ["stable system"];
		const firstResponse = await streamOpenAIResponses(
			model,
			{ systemPrompt, messages: [firstUser] },
			options,
		).result();
		const secondUser = { role: "user" as const, content: "second", timestamp: Date.now() };
		await streamOpenAIResponses(
			model,
			{ systemPrompt, messages: [firstUser, firstResponse, secondUser] },
			options,
		).result();

		expect(requestBodies).toHaveLength(3);
		expect(requestBodies[1]).toMatchObject({ previous_response_id: "resp_first", input: replacement(2) });
		expect(requestBodies[2]?.previous_response_id).toBeUndefined();
		expect(requestBodies[2]?.input).toEqual(replacement(3));
	});

	it("omits OpenRouter session_id and cache hints when cache retention is disabled", async () => {
		const { body } = await capture(
			{ cacheRetention: "none", sessionId: "workflow-123" },
			{ model: openRouterAnthropicModel },
		);

		expect(body.session_id).toBeUndefined();
		expect(body.prompt_cache_key).toBeUndefined();
		expect(body.cache_control).toBeUndefined();
	});
});

function replacement(n: number) {
	return [{ role: "user", content: [{ type: "input_text", text: `replacement-${n}` }] }];
}

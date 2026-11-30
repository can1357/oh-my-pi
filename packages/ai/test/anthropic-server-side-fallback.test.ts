/**
 * Regression coverage for the Anthropic server-side-fallback beta chain
 * (`server-side-fallback-2026-06-01`). `options.fallbacks` is the opt-in: without it
 * the request never sends the beta, `usage.iterations` are ignored, and a persisted
 * `fallback` block replays only when the request opts in AND targets official Anthropic.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type AnthropicOptions, convertAnthropicMessages, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type { MessageParam } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	ModelSpec,
	ProviderSessionState,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const baseSpec: ModelSpec<"anthropic-messages"> = {
	id: "claude-fable-5",
	name: "Claude Fable 5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
};
const fableModel = buildModel(baseSpec);
const umansModel = buildModel({
	...baseSpec,
	id: "umans-kimi-k2.7",
	provider: "umans",
	baseUrl: "https://api.code.umans.ai",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const context: Context = { messages: [{ role: "user", content: "Say hi", timestamp: 0 }] };
const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });

type MockEvent = Record<string, unknown>;
interface WireRequest {
	messages: MessageParam[];
	fallbacks?: unknown;
}

function mockRequest(events: MockEvent[]) {
	const response = new Response(null, { status: 200, headers: { "request-id": "req_mock" } });
	const data = {
		async *[Symbol.asyncIterator]() {
			yield* events;
		},
	};
	return { withResponse: async () => ({ data, response, request_id: "req_mock" }) };
}

/** Stubs the SDK `create`; `respond` sees the params and 1-based call number. */
function mockCreate(respond: (params: WireRequest, call: number) => unknown): WireRequest[] {
	const requests: WireRequest[] = [];
	vi.spyOn(AnthropicMessages.prototype, "create").mockImplementation((params: unknown) => {
		requests.push(params as WireRequest);
		return respond(params as WireRequest, requests.length) as never;
	});
	return requests;
}

const fallback = (from: string, to: string) => ({
	type: "fallback" as const,
	from: { model: from },
	to: { model: to },
});
const FABLE_TO_OPUS = fallback("claude-fable-5", "claude-opus-4-8");
const tokens = (input: number, output: number) => ({
	input_tokens: input,
	output_tokens: output,
	cache_read_input_tokens: 0,
	cache_creation_input_tokens: 0,
});

function fallbackServedEvents(servedModel: string): MockEvent[] {
	return [
		{ type: "message_start", message: { id: "msg_fb", model: servedModel, usage: tokens(12, 0) } },
		{ type: "content_block_start", index: 0, content_block: fallback("claude-fable-5", servedModel) },
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "continued" } },
		{ type: "content_block_stop", index: 1 },
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: {
				...tokens(12, 4),
				iterations: [
					{ type: "message", model: "claude-fable-5", ...tokens(12, 0) },
					{ type: "fallback_message", model: servedModel, ...tokens(12, 4) },
				],
			},
		},
		{ type: "message_stop" },
	];
}

function textEvents(text: string, usage = tokens(10, 4)): MockEvent[] {
	return [
		{ type: "message_start", message: { id: "msg_text", usage } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
		{ type: "message_stop" },
	];
}

function assistant(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-fable-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 0,
		...extra,
	};
}

const toolResult = (id: string, name: string, text = "ok"): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: name,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 0,
});
const call = (id: string, name: string, args: Record<string, unknown> = {}) =>
	({ type: "toolCall", id, name, arguments: args }) as const;
const toolUse = (id: string, name: string) => ({ type: "tool_use" as const, id, name, input: {} });
const thinking = (text: string, sig: string) => ({ type: "thinking" as const, thinking: text, thinkingSignature: sig });
const wireThinking = (text: string, signature: string) => ({ type: "thinking" as const, thinking: text, signature });
const text = (value: string) => ({ type: "text" as const, text: value });

afterEach(() => {
	vi.restoreAllMocks();
});

describe("anthropic server-side fallback opt-in", () => {
	const optIn: AnthropicOptions = { apiKey: "sk-ant-test", fallbacks: [{ model: "claude-opus-4-8" }] };

	it("forwards fallbacks, promotes the served model, persists the fallback block, and prices per iteration", async () => {
		const requests = mockCreate(() => mockRequest(fallbackServedEvents("claude-opus-4-8")));
		const result = await streamAnthropic(fableModel, context, optIn).result();
		expect(requests[0]?.fallbacks).toEqual([{ model: "claude-opus-4-8" }]);
		expect(result.model).toBe("claude-opus-4-8");
		expect(JSON.parse(JSON.stringify(result.content))).toEqual([FABLE_TO_OPUS, text("continued")]);
		// Opus 4.8 rates: 4 output tokens × $25/M; fallback input (12 tokens) rebilled as cache-read at $0.5/M.
		expect(result.usage.cost.output).toBeCloseTo(0.0001, 10);
		expect(result.usage.cost.cacheRead).toBeCloseTo(0.000006, 10);
		expect(result.usage.cost.input).toBe(0);
	});

	it("prices a dated Opus snapshot missing from the catalog at the request model's rates", async () => {
		mockCreate(() => mockRequest(fallbackServedEvents("claude-opus-4-8-20260615")));
		const result = await streamAnthropic(fableModel, context, optIn).result();
		expect(result.model).toBe("claude-opus-4-8-20260615");
		// Fable rates: output $50/M × 4, cacheRead $1/M × 12.
		expect(result.usage.cost.output).toBeCloseTo(0.0002, 10);
		expect(result.usage.cost.cacheRead).toBeCloseTo(0.000012, 10);
	});

	it("opted out: sends no fallbacks, persists the boundary, keeps the requested model and ignores iterations", async () => {
		const requests = mockCreate(() => mockRequest(fallbackServedEvents("claude-opus-4-8")));
		const result = await streamAnthropic(fableModel, context, { apiKey: "sk-ant-test" }).result();
		expect(requests[0]?.fallbacks).toBeUndefined();
		expect(result.model).toBe(fableModel.id);
		expect(JSON.parse(JSON.stringify(result.content))).toEqual([FABLE_TO_OPUS, text("continued")]);
		// Top-level input_tokens bill at Fable's $10/M input, not the fallback cache-read rebilling.
		expect(result.usage.cost.input).toBeCloseTo(0.00012, 10);
		expect(result.usage.cost.output).toBeCloseTo(0.0002, 10);
	});
});

describe("anthropic fallback content-block replay policy", () => {
	const prior = (
		content: AssistantMessage["content"] = [FABLE_TO_OPUS, text("continued")],
		model = "claude-opus-4-8",
	) => [assistant(content, { model }), user("next")];

	it.each([
		[
			"keeps the block for official Anthropic with fallbacks opted in",
			fableModel,
			true,
			[FABLE_TO_OPUS, text("continued")],
		],
		["drops the block when the request does not opt in", fableModel, false, [text("continued")]],
		["drops the block on non-official targets even when opted in", umansModel, true, [text("continued")]],
	] as const)("%s", (_label, model: Model<"anthropic-messages">, serverSideFallbackEnabled, expected) => {
		expect(convertAnthropicMessages(prior(), model, false, { serverSideFallbackEnabled })[0]?.content).toEqual([
			...expected,
		]);
	});

	// A response names one model for the whole turn: the served fallback model
	// when the request opts in, the requested model when it does not (a gateway
	// can opt in for it). Fable declined and Opus 4.8 wrote the rest of this
	// turn, so each segment's reasoning belongs to the model that wrote it, and
	// Claude receives no other model's reasoning.
	const opusModel = buildModel({ ...baseSpec, id: "claude-opus-4-8", name: "Claude Opus 4.8" });
	const fallbackTurn = (named: string) =>
		prior(
			[
				thinking("primary plan", "sig-primary"),
				FABLE_TO_OPUS,
				thinking("fallback plan", "sig-fallback"),
				text("continued"),
			],
			named,
		);
	const fableReasoning = wireThinking("primary plan", "sig-primary");
	const opusReasoning = wireThinking("fallback plan", "sig-fallback");

	it.each(["claude-opus-4-8", "claude-fable-5"])(
		"sends the fallback model only its own reasoning from a turn named %s",
		named => {
			const history = fallbackTurn(named);
			expect(
				convertAnthropicMessages(history, opusModel, false, { serverSideFallbackEnabled: true })[0]?.content,
			).toEqual([FABLE_TO_OPUS, opusReasoning, text("continued")]);
			expect(convertAnthropicMessages(history, opusModel, false)[0]?.content).toEqual([
				opusReasoning,
				text("continued"),
			]);
		},
	);

	it.each(["claude-opus-4-8", "claude-fable-5"])(
		"sends the declining model only its own reasoning from a turn named %s",
		named => {
			const history = fallbackTurn(named);
			expect(
				convertAnthropicMessages(history, fableModel, false, { serverSideFallbackEnabled: true })[0]?.content,
			).toEqual([fableReasoning, FABLE_TO_OPUS, text("continued")]);
			expect(convertAnthropicMessages(history, fableModel, false)[0]?.content).toEqual([
				fableReasoning,
				text("continued"),
			]);
		},
	);
});

describe("anthropic assistant replay block ordering (tool_use partition)", () => {
	// Anthropic rejects an assistant turn with a non-tool_use block after a tool_use
	// ("tool_use ids were found without tool_result blocks immediately after"). A mid-turn
	// fallback after a tool_use produces that shape, as does the cross-provider
	// [text, tool_use, text] (#544). Assistant wire messages are stable-partitioned:
	// non-tool_use blocks first, then tool_use blocks, signed thinking staying beside its calls.
	const midTurn = [
		thinking("plan", "sig-1"),
		text("before"),
		call("call_a", "read"),
		FABLE_TO_OPUS,
		text("after"),
		call("call_b", "grep"),
		call("call_c", "glob"),
	];
	const midTurnTail = [toolUse("call_a", "read"), toolUse("call_b", "grep"), toolUse("call_c", "glob")];

	it.each([
		[
			"mid-turn fallback: defers trailing tool_use, keeps the marker in place",
			midTurn,
			true,
			[wireThinking("plan", "sig-1"), text("before"), FABLE_TO_OPUS, text("after"), ...midTurnTail],
		],
		[
			"opt-out drops the marker but still defers tool_use to the tail",
			midTurn,
			false,
			[wireThinking("plan", "sig-1"), text("before"), text("after"), ...midTurnTail],
		],
		[
			"issue-544: text after a tool_use is reordered before it",
			[text("before"), call("call_a", "read"), text("after")],
			true,
			[text("before"), text("after"), toolUse("call_a", "read")],
		],
		[
			"already-valid thinking→text→tool_use keeps its order",
			[thinking("plan", "sig-1"), text("before"), call("call_a", "read")],
			true,
			[wireThinking("plan", "sig-1"), text("before"), toolUse("call_a", "read")],
		],
		[
			"interleaved signed thinking stays beside the tool calls that produced it",
			[thinking("first", "sig-1"), call("call_a", "read"), thinking("second", "sig-2"), call("call_b", "grep")],
			true,
			[
				wireThinking("first", "sig-1"),
				toolUse("call_a", "read"),
				wireThinking("second", "sig-2"),
				toolUse("call_b", "grep"),
			],
		],
	] as const)("%s", (_label, content, serverSideFallbackEnabled, expected) => {
		const calls = content.filter(block => block.type === "toolCall");
		const params = convertAnthropicMessages(
			[assistant([...content]), ...calls.map(c => toolResult(c.id, c.name)), user("next")],
			fableModel,
			false,
			{ serverSideFallbackEnabled },
		);
		const assistants = params.filter(p => p.role === "assistant");
		expect(assistants).toHaveLength(1);
		expect(assistants[0]?.content).toEqual([...expected]);
	});

	it("partition is localized: all other wire messages serialize byte-identically", () => {
		// Prompt-cache contract: reordering a poisoned turn must not change any other wire
		// message, and must converge with the fast path for the already-ordered equivalent.
		const history = (poisoned: AssistantMessage["content"]) => [
			user("start"),
			assistant([thinking("plan", "sig-1"), text("before"), call("call_v", "list")]),
			toolResult("call_v", "list"),
			assistant(poisoned),
			toolResult("call_a", "read"),
			toolResult("call_b", "grep"),
			user("next"),
		];
		const convert = (poisoned: AssistantMessage["content"]) =>
			convertAnthropicMessages(history(poisoned), fableModel, false, { serverSideFallbackEnabled: true }).map(p =>
				JSON.stringify(p),
			);
		const partitioned = convert([
			text("poison-a"),
			call("call_a", "read"),
			FABLE_TO_OPUS,
			text("poison-b"),
			call("call_b", "grep"),
		]);
		const preOrdered = convert([
			text("poison-a"),
			FABLE_TO_OPUS,
			text("poison-b"),
			call("call_a", "read"),
			call("call_b", "grep"),
		]);
		expect(partitioned).toEqual(preOrdered);
	});
});

describe("mid-turn fallback a gateway opted into", () => {
	// A gateway can opt into the beta chain for the client, so a request without
	// `fallbacks` still streams a boundary between two models' signed reasoning;
	// replaying both without the marker fails every later request.
	const gatewayModel = buildModel({
		...baseSpec,
		id: "claude-opus-5-5",
		name: "Claude Opus 5.5 (gateway)",
		provider: "gateway",
		baseUrl: "https://llm-gateway.example.com/v1",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const usage = tokens(10, 8);
	const thinkingBlock = (index: number, value: string, signature: string): MockEvent[] => [
		{ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } },
		{ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: value } },
		{ type: "content_block_delta", index, delta: { type: "signature_delta", signature } },
		{ type: "content_block_stop", index },
	];
	const fallbackTurnEvents: MockEvent[] = [
		{ type: "message_start", message: { id: "msg_turn", model: "claude-opus-5-5", usage } },
		...thinkingBlock(0, "primary plan", "sig-primary"),
		{
			type: "content_block_start",
			index: 1,
			content_block: {
				...fallback("claude-opus-5-5", "claude-opus-4-8"),
				trigger: { type: "refusal", category: "cyber" },
			},
		},
		{ type: "content_block_stop", index: 1 },
		...thinkingBlock(2, "fallback plan", "sig-fallback"),
		{ type: "content_block_start", index: 3, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "Reading it." } },
		{ type: "content_block_stop", index: 3 },
		{
			type: "content_block_start",
			index: 4,
			content_block: { type: "tool_use", id: "toolu_read", name: "read", input: {} },
		},
		{ type: "content_block_delta", index: 4, delta: { type: "input_json_delta", partial_json: '{"path":"a.txt"}' } },
		{ type: "content_block_stop", index: 4 },
		{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage },
		{ type: "message_stop" },
	];
	const nextTurnEvents: MockEvent[] = [
		{ type: "message_start", message: { id: "msg_next", usage } },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
		{ type: "message_stop" },
	];
	const options = { apiKey: "sk-gateway", thinkingEnabled: true };
	const readResult = toolResult("toolu_read", "read", "contents");
	const assistantTypes = (request: WireRequest | undefined) =>
		(request?.messages ?? [])
			.filter(message => message.role === "assistant")
			.map(message => (Array.isArray(message.content) ? message.content : []));

	it("replays none of the fallback model's reasoning to the model that declined", async () => {
		const requests = mockCreate((_params, n) => mockRequest(n === 1 ? fallbackTurnEvents : nextTurnEvents));
		const turn = await streamAnthropic(gatewayModel, { messages: [user("Read a.txt")] }, options).result();
		await streamAnthropic(gatewayModel, { messages: [user("Read a.txt"), turn, readResult] }, options).result();
		const [replayed] = assistantTypes(requests[1]);
		// The stored turn names the requested Opus 5.5, but Opus 4.8 wrote its reasoning.
		expect(replayed?.map(block => block.type)).toEqual(["text", "tool_use"]);
		expect(JSON.stringify(replayed)).not.toContain("sig-fallback");
	});

	// A turn recorded before boundaries were kept: both models' reasoning and no
	// marker. Sessions that already hold one must recover rather than 400 forever.
	const gatewayTurn = (content: AssistantMessage["content"]) =>
		assistant(content, { provider: "gateway", model: "claude-opus-5-5" });
	const markerlessHistory: Message[] = [
		user("Summarize the README"),
		gatewayTurn([thinking("earlier plan", "sig-earlier"), text("It covers the CLI.")]),
		user("Read a.txt"),
		gatewayTurn([
			thinking("primary plan", "sig-primary"),
			thinking("fallback plan", "sig-fallback"),
			text("Reading it."),
			call("toolu_read", "read", { path: "a.txt" }),
		]),
		readResult,
	];

	/** Answers like the gateway: any request whose latest turn replays thinking is refused. */
	function refuseLatestTurnThinking(): WireRequest[] {
		const message =
			"messages.3.content.1: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified. These blocks must remain as they were in the original response.";
		return mockCreate(request => {
			const latest = request.messages.findLast(m => m.role === "assistant")?.content;
			if (!Array.isArray(latest) || !latest.some(block => block.type === "thinking"))
				return mockRequest(nextTurnEvents);
			const body = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } });
			const rejection = Object.assign(new Error(`400 ${body}`), { status: 400 });
			return {
				async withResponse() {
					throw rejection;
				},
			};
		});
	}

	it.each([
		["drops a refused latest turn's reasoning once and keeps it dropped for the session", markerlessHistory],
		// A steer or next prompt after the tool result leaves that turn the latest assistant message.
		["recovers when user messages follow the refused turn", [...markerlessHistory, user("Also check b.txt")]],
	])("%s", async (_label, messages) => {
		const requests = refuseLatestTurnThinking();
		const sessionOptions = { ...options, providerSessionState: new Map<string, ProviderSessionState>() };
		const recovered = await streamAnthropic(gatewayModel, { messages }, sessionOptions).result();
		expect(recovered.stopReason).toBe("stop");
		expect(requests).toHaveLength(2);
		const [earlier, latest] = assistantTypes(requests[1]);
		expect(latest?.map(block => block.type)).toEqual(["text", "tool_use"]);
		// Only the refused turn loses its reasoning.
		expect(earlier).toContainEqual(expect.objectContaining({ type: "thinking", signature: "sig-earlier" }));
		// The session's next request replays the same prefix on its first attempt.
		await streamAnthropic(gatewayModel, { messages }, sessionOptions).result();
		expect(requests).toHaveLength(3);
	});

	it("recovers without session state by dropping every replayed thinking block", async () => {
		const requests = refuseLatestTurnThinking();
		const recovered = await streamAnthropic(gatewayModel, { messages: markerlessHistory }, options).result();
		expect(recovered.stopReason).toBe("stop");
		expect(requests).toHaveLength(2);
		expect(JSON.stringify(requests[1]?.messages)).not.toContain('"type":"thinking"');
	});
});

describe("fallback-credit continuation after a mid-turn fallback", () => {
	// The continuation echoes the refused content. A `fallback` boundary validates the
	// thinking around it by position, so it stays in place even though redemption
	// deletes `fallbacks` from the frozen body.
	it("echoes the boundary in place and persists the same prefix", async () => {
		const requests = mockCreate(() => mockRequest(textEvents("done")));
		const opusToOpus = fallback("claude-opus-5-5", "claude-opus-4-8");
		const redeemed = await streamAnthropic({ ...fableModel, id: "claude-opus-4-8" }, context, {
			apiKey: "sk-ant-test",
			fallbackCreditRedemption: {
				token: "fct_mid_turn_fallback",
				prefillClaim: true,
				params: {
					model: "claude-fable-5",
					messages: [{ role: "user", content: "Say hi" }],
					max_tokens: 1024,
					stream: true,
					fallbacks: [{ model: "claude-opus-4-8" }],
				},
				betas: ["fallback-credit-2026-06-01"],
				expiresAt: Date.now() + 60_000,
				refusedContent: [
					thinking("primary plan", "sig-primary"),
					opusToOpus,
					thinking("fallback plan", "sig-fallback"),
					text("Partial "),
				],
			},
		}).result();
		expect(requests[0]?.fallbacks).toBeUndefined();
		expect(requests[0]?.messages[1]).toEqual({
			role: "assistant",
			content: [
				wireThinking("primary plan", "sig-primary"),
				opusToOpus,
				wireThinking("fallback plan", "sig-fallback"),
				text("Partial"),
			],
		});
		// The persisted turn keeps the boundary, so a replay that cannot carry it collapses to one chain.
		expect(redeemed.content.map(block => block.type)).toEqual(["thinking", "fallback", "thinking", "text", "text"]);
	});
});

describe("thinking-led classification with a fallback boundary", () => {
	// A gateway falling back before the primary reasons persists `[fallback, thinking, …]`.
	// The marker is bookkeeping: a `compat.stripThinkingHistory` route (budget thinking only)
	// must not read it as a thinkingless turn and drop the one reasoning segment replay keeps.
	const built = buildModel({ ...baseSpec, id: "claude-opus-4-8", name: "Claude Opus 4.8" });
	const strippingModel: Model<"anthropic-messages"> = {
		...built,
		compat: { ...built.compat, stripThinkingHistory: true, disableAdaptiveThinking: true },
	};

	interface Payload {
		thinking?: { type: string };
		messages: Array<{ role: string; content: string | Array<{ type: string }> }>;
	}

	it.each([
		[
			"keeps budget thinking and the replayed reasoning when the marker leads the turn",
			thinking("fallback plan", "sig-fallback"),
			"enabled",
			["thinking", "tool_use"],
		],
		[
			"still strips a turn that leads with output after the marker",
			text("Reading it."),
			undefined,
			["text", "tool_use"],
		],
	] as const)("%s", async (_label, afterMarker, thinkingType, expected) => {
		let payload: Payload | undefined;
		const messages = [
			user("Read a.txt"),
			assistant(
				[
					fallback("claude-opus-5-5", "claude-opus-4-8"),
					afterMarker,
					call("toolu_read", "read", { path: "a.txt" }),
				],
				{
					model: "claude-opus-4-8",
				},
			),
			toolResult("toolu_read", "read", "contents"),
		];
		await streamAnthropic(
			strippingModel,
			{ messages },
			{
				apiKey: "sk-ant-test",
				thinkingEnabled: true,
				signal: AbortSignal.abort(),
				onPayload: value => {
					payload = value as Payload;
				},
			},
		).result();
		expect(payload?.thinking?.type).toBe(thinkingType);
		const types = payload?.messages
			.filter(message => message.role === "assistant")
			.flatMap(message => (Array.isArray(message.content) ? message.content.map(block => block.type) : []));
		expect(types).toEqual([...expected]);
	});
});

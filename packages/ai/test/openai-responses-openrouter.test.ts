import { describe, expect, it } from "bun:test";

import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildParams, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	FetchImpl,
	Model,
	ModelSpec,
	OpenAICompat,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

type Body = Record<string, unknown>;
type Routing = NonNullable<OpenAICompat["openRouterRouting"]>;
type ToolTurn = Pick<AssistantMessage, "api" | "provider" | "model" | "content">;
type Options = Omit<SimpleStreamOptions, "apiKey">;

const context: Context = {
	systemPrompt: ["Stay concise."],
	messages: [{ role: "user", content: "ping", timestamp: 0 }],
};
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const ZERO_USAGE = { ...ZERO_COST, totalTokens: 0, cost: { ...ZERO_COST, total: 0 } };
const baseSpec = {
	id: "anthropic/claude-haiku-latest",
	name: "Claude Haiku via OpenRouter",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: false,
	input: ["text"],
	cost: ZERO_COST,
	contextWindow: 200_000,
	maxTokens: 131_072,
};

/** OpenRouter's pseudo `openrouter` API, servable over chat completions or Responses. */
function pseudoModel(overrides: Partial<ModelSpec<"openrouter">> = {}, compat?: OpenAICompat): Model<"openrouter"> {
	return buildModel({ ...baseSpec, api: "openrouter", compat, ...overrides } as ModelSpec<"openrouter">);
}

function responsesModel(overrides: Partial<ModelSpec<"openai-responses">> = {}): Model<"openai-responses"> {
	return buildModel({ ...baseSpec, api: "openai-responses", ...overrides } as ModelSpec<"openai-responses">);
}

function sse(events: readonly unknown[], tail = ""): Response {
	const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + tail;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const USAGE = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } };
const completed = (usage = {}) => ({
	type: "response.completed",
	response: { status: "completed", usage: { ...USAGE, ...usage } },
});

const outputItem = (phase: "added" | "done", output_index: number, item: object) => ({
	type: `response.output_item.${phase}`,
	output_index,
	item,
});

/** A Responses SSE stream of one assistant text message streamed as `deltas`. */
function textResponse(deltas: readonly string[] = ["ok"], usage?: Record<string, unknown>): Response {
	const message = { type: "message", id: "msg_1", role: "assistant" };
	return sse([
		outputItem("added", 0, { ...message, content: [] }),
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		...deltas.map(delta => ({ type: "response.output_text.delta", delta })),
		outputItem("done", 0, { ...message, content: [{ type: "output_text", text: deltas.join("") }] }),
		completed(usage),
	]);
}

async function finish(stream: AsyncIterable<AssistantMessageEvent>) {
	const events: string[] = [];
	for await (const event of stream) {
		events.push(event.type);
		if (event.type === "done") return { message: event.message, events };
		if (event.type === "error") throw new Error(event.error.errorMessage);
	}
	throw new Error("Stream ended without done");
}

const chatChunk = (delta: object, finish_reason: string | null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const surfaces = { chat: streamOpenAICompletions, responses: streamOpenAIResponses, simple: streamSimple };

/** Streams once through a provider (`chat`/`responses`) or `streamSimple` and returns the single request sent. */
async function capture(
	surface: "chat" | "responses" | "simple",
	model: Model<"openrouter"> | Model<"openai-responses">,
	options: Options = {},
	requestContext: Context = context,
): Promise<{ body: Body; headers: Headers }> {
	const requests: Array<{ body: Body; headers: Headers }> = [];
	const fetch: FetchImpl = async (_input, init) => {
		requests.push({ body: JSON.parse(String(init?.body)) as Body, headers: new Headers(init?.headers) });
		if (surface !== "chat") return textResponse();
		return sse([chatChunk({ content: "ok" }, null), chatChunk({}, "stop")], "data: [DONE]\n\n");
	};
	const stream = surfaces[surface] as typeof streamSimple;
	await finish(stream(model, requestContext, { apiKey: "test-key", textToolCalls: true, ...options, fetch }));
	expect(requests).toHaveLength(1);
	return requests[0]!;
}

/** user → `turn` (ending in a tool call) → its tool result → user "continue". */
function toolLoopHistory(turn: ToolTurn): Context {
	const toolCall = turn.content.find(block => block.type === "toolCall");
	if (toolCall?.type !== "toolCall") throw new Error("turn needs a tool call");
	return {
		messages: [
			{ role: "user", content: "start", timestamp: 0 },
			{ role: "assistant", ...turn, usage: ZERO_USAGE, stopReason: "toolUse", timestamp: 1 },
			{
				role: "toolResult",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				content: [{ type: "text", text: "1\n" }],
				isError: false,
				timestamp: 2,
			},
			{ role: "user", content: "continue", timestamp: 3 },
		],
	};
}

describe("OpenRouter pseudo API dual-surface request parity", () => {
	it("preserves V4.1 Flash images and max reasoning on both APIs without changing the older V4 Flash chat image guard", async () => {
		const image = { type: "image" as const, mimeType: "image/png", data: "ZmFrZQ==" };
		const imageContext: Context = { messages: [{ role: "user", content: [image], timestamp: 1 }] };
		const flash = (id: string) => pseudoModel({ id, reasoning: true, input: ["text", "image"] });
		const model = flash("deepseek/deepseek-v4.1-flash");
		const chat = (await capture("chat", model, { reasoning: Effort.Max }, imageContext)).body;
		const responses = (await capture("responses", model, { reasoning: Effort.Max }, imageContext)).body;
		expect(chat).toMatchObject({ model: "deepseek/deepseek-v4.1-flash", reasoning: { effort: "max" } });
		expect(responses).toMatchObject({ model: "deepseek/deepseek-v4.1-flash", reasoning: { effort: "max" } });
		expect(chat.messages).toContainEqual({
			role: "user",
			content: [{ type: "image_url", image_url: { url: "data:image/png;base64,ZmFrZQ==" } }],
		});
		expect(JSON.stringify(responses.input)).toContain('"image_url":"data:image/png;base64,ZmFrZQ=="');

		const oldChat = (await capture("chat", flash("deepseek/deepseek-v4-flash"), {}, imageContext)).body;
		expect(JSON.stringify(oldChat.messages)).not.toContain("image_url");
	});

	// Only Anthropic upstreams get prompt-cache markers.
	it.each([
		{ id: "anthropic/claude-fable-5", routing: { only: ["anthropic"], order: ["anthropic", "openai"] } as Routing },
		{ id: "deepseek/deepseek-r1", routing: { order: ["deepseek", "openai"] } as Routing },
	])("builds equivalent $id reasoning payloads on both surfaces", async ({ id, routing }) => {
		const cache = id.startsWith("anthropic/") ? { cache_control: { type: "ephemeral" } } : undefined;
		const chatUser = cache ? [{ type: "text", text: "ping", ...cache }] : "ping";
		const model = pseudoModel({ id, reasoning: true }, { openRouterRouting: routing });
		const options = { openrouterVariant: "nitro", reasoning: Effort.High, sessionId: "workflow-123" };

		expect((await capture("chat", model, options)).body).toEqual({
			model: `${id}:nitro`,
			messages: [
				{ role: "system", content: "Stay concise." },
				{ role: "user", content: chatUser },
			],
			stream: true,
			stream_options: { include_usage: true },
			store: false,
			reasoning: { effort: "high" },
			provider: routing,
		});
		expect((await capture("responses", model, options)).body).toEqual({
			model: `${id}:nitro`,
			instructions: "Stay concise.",
			stream: true,
			input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }],
			store: false,
			reasoning: { effort: "high", summary: "auto" },
			prompt_cache_key: "workflow-123",
			session_id: "workflow-123",
			provider: routing,
			include: ["reasoning.encrypted_content"],
			...cache,
		});
	});

	it("keeps stop and frequency penalty on Chat Completions but drops them for Responses", async () => {
		const options = { stopSequences: ["</stop>"], frequencyPenalty: 0.75 };
		const chat = (await capture("chat", pseudoModel(), options)).body;
		const responses = (await capture("responses", pseudoModel(), options)).body;
		expect(chat).toMatchObject({ stop: "</stop>", frequency_penalty: 0.75 });
		expect(responses).not.toHaveProperty("stop");
		expect(responses).not.toHaveProperty("frequency_penalty");
	});
});

describe("OpenRouter Responses request shape", () => {
	it("uses OpenRouter's reported account charge instead of the catalog estimate", async () => {
		const usage = { input_tokens: 1_000_000, output_tokens: 100_000, total_tokens: 1_100_000, cost: 0.73 };
		const model = responsesModel({ cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 } });
		const fetch: FetchImpl = async () => textResponse(["ok"], usage);
		const { message } = await finish(streamOpenAIResponses(model, context, { apiKey: "test-key", fetch }));

		const { input, output, cacheRead, cacheWrite, total } = message.usage.cost;
		expect(total).toBe(0.73);
		expect(input + output + cacheRead + cacheWrite).toBeCloseTo(0.73);
	});

	// Direct `streamOpenAIResponses` callers bypass `streamSimple`'s `maxTokens` pre-fill; the provider
	// itself supplies the `alwaysSendMaxTokens` default, so Kimi-style models get the field either way.
	const KIMI = "moonshotai/kimi-k2.6";
	const ROUTING = { only: ["anthropic"], order: ["anthropic", "openai"] };
	it.each([
		{ field: "model", options: { openrouterVariant: "nitro" }, expected: "anthropic/claude-haiku-latest:nitro" },
		{
			field: "model",
			spec: { id: "anthropic/claude-haiku-latest:online" },
			options: { openrouterVariant: "nitro" },
			expected: "anthropic/claude-haiku-latest:online",
		},
		{ field: "provider", spec: { compat: { openRouterRouting: ROUTING } }, expected: ROUTING },
		{
			field: "reasoning",
			spec: { reasoning: true },
			options: { disableReasoning: true },
			expected: { enabled: false },
		},
		{ field: "max_output_tokens", expected: undefined },
		{ field: "max_output_tokens", options: { maxTokens: 2048 }, expected: 2048 },
		{ field: "max_output_tokens", spec: { id: KIMI }, expected: 64_000 },
		{ field: "max_output_tokens", surface: "responses", spec: { id: KIMI }, expected: 64_000 },
		{ field: "max_output_tokens", surface: "responses", expected: undefined },
	] as const)("$field for $surface $spec $options", async ({ field, expected, ...row }) => {
		const {
			surface = "simple",
			spec = {},
			options = {},
		} = row as {
			surface?: "responses";
			spec?: Partial<ModelSpec<"openai-responses">>;
			options?: Options;
		};
		const { body } = await capture(surface, responsesModel(spec), options);
		if (expected === undefined) expect(body).not.toHaveProperty(field);
		else expect(body[field]).toEqual(expected);
	});

	it("lets caller headers override OpenRouter attribution and cache defaults", async () => {
		const callerHeaders = {
			"HTTP-Referer": "https://caller.example/",
			"X-OpenRouter-Title": "Caller App",
			"X-OpenRouter-Cache": "false",
			"X-OpenRouter-Cache-TTL": "7",
		};
		const { headers } = await capture("simple", responsesModel(), { headers: callerHeaders });
		for (const name in callerHeaders)
			expect(headers.get(name)).toBe(callerHeaders[name as keyof typeof callerHeaders]);
	});

	// OpenRouter hands a model its earlier reasoning back only from the replayed
	// item's `id`, `format` and `signature`. Stripped of them, OpenRouter drops the
	// reasoning unseen: Gemini stops thinking a few steps into a tool loop and
	// Claude stops thinking between tool calls.
	it.each([
		{
			upstream: "Gemini",
			modelId: "google/gemini-4-neon",
			// A Gemini thought signature, keyed by its function call's `call_id`.
			reasoning: {
				type: "reasoning",
				id: "call_1",
				summary: [],
				encrypted_content: "gemini-thought-signature",
				format: "google-gemini-v1",
			},
		},
		{
			upstream: "Claude",
			modelId: "anthropic/claude-sonnet-4.6",
			reasoning: {
				type: "reasoning",
				id: "rs_tmp_1",
				summary: [],
				content: [{ type: "reasoning_text", text: "Read the file first." }],
				format: "anthropic-claude-v1",
				signature: "claude-thinking-signature",
			},
		},
	])("replays $upstream reasoning with the fields OpenRouter restores it from", async ({ modelId, reasoning }) => {
		const callItem = { type: "function_call", id: "fc_tmp_1", call_id: "call_1", name: "read" };
		const responses = [
			sse([
				outputItem("added", 0, { type: "reasoning", id: reasoning.id, summary: [] }),
				outputItem("done", 0, { ...reasoning, status: "completed" }),
				outputItem("added", 1, { ...callItem, arguments: "" }),
				outputItem("done", 1, { ...callItem, arguments: '{"path":"a.ts"}', status: "completed" }),
				completed(),
			]),
			textResponse(),
		];
		const bodies: Body[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body)) as Body);
			return responses[bodies.length - 1]!;
		};
		const model = pseudoModel({ id: modelId, reasoning: true }) as unknown as Model<"openai-responses">;
		const options = { apiKey: "test-key", fetch };

		const { message } = await finish(streamOpenAIResponses(model, context, options));
		await finish(streamOpenAIResponses(model, toolLoopHistory(message), options));

		const input = bodies[1]!.input as Body[];
		expect(input.filter(item => item.type === "reasoning")).toEqual([reasoning]);
		expect(input.findIndex(item => item.type === "reasoning")).toBeLessThan(
			input.findIndex(item => item.type === "function_call"),
		);
	});
});

describe("OpenRouter Responses leaked tool-call healing", () => {
	// OpenRouter has native tool calls, so no rule heals there: each model opts in through `compat`,
	// as a custom provider on a server without a tool parser does.
	// Each grammar's call arrives split mid-token, as streamed deltas do.
	it.each([
		{
			grammar: "DeepSeek DSML",
			model: () => pseudoModel({ id: "deepseek/deepseek-v4.1-flash" }, { streamMarkupHealingPattern: "dsml" }),
			deltas: [
				"Checking the build.\n<｜DSML｜tool_",
				'calls>\n<｜DSML｜invoke name="bash">\n<｜DSML｜parameter name="command" string="true">ls -la</｜DSML｜par',
				"ameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>",
			],
			text: "Checking the build.\n",
			call: { name: "bash", arguments: { command: "ls -la" } },
		},
		{
			grammar: "Kimi section tokens",
			model: () => pseudoModel({ id: "moonshotai/kimi-k2" }, { streamMarkupHealingPattern: "kimi" }),
			deltas: [
				"I'll read it. <|tool_calls_section_begin|><|tool_call_be",
				'gin|>functions.read:0<|tool_call_argument_begin|>{"path":"src/in',
				'dex.ts"}<|tool_call_end|><|tool_calls_section_end|>',
			],
			text: "I'll read it. ",
			call: { name: "read", arguments: { path: "src/index.ts" } },
		},
		{
			grammar: "Qwen XML",
			model: () => pseudoModel({ id: "qwen/qwen3-coder" }, { streamMarkupHealingPattern: "qwen" }),
			deltas: ["Reading.\n<tool_ca", 'lls>\n<read path="/etc/host', 'name" />\n</tool_calls>'],
			text: "Reading.\n",
			call: { name: "read", arguments: { path: "/etc/hostname" } },
		},
	])("turns a leaked $grammar tool call into a live structured call", async ({ model, deltas, text, call }) => {
		const fetch: FetchImpl = async () => textResponse(deltas);
		const { message, events } = await finish(
			streamSimple(model(), context, { apiKey: "test-key", fetch, textToolCalls: true }),
		);

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toEqual([
			expect.objectContaining({ type: "text", text }),
			expect.objectContaining({ type: "toolCall", ...call }),
		]);
		// Streamed live, ahead of the turn's end, so the call can dispatch like a native one.
		expect(events).toContain("toolcall_end");
	});
});

describe("OpenRouter Responses reasoning replay after a tool-call turn", () => {
	// Meta (via OpenRouter Responses) validates reasoning ids against its own store and rejects a minted `rs_…`
	// ("Referenced reasoning item … was not found or has expired"), so Muse's compat forbids synthetic reasoning;
	// targets that still require one get it id-less. Claude doesn't require synthetic items: unsigned own-turn
	// thinking and foreign Bedrock thinking must not be reconstructed as reasoning. Compaction drops thinking.
	const MUSE = "meta/muse-spark-1.3";
	const FOREIGN_CALL = "tooluse_1PyTNHRXRnPxuFbunJ5ham";
	const DEEPSEEK = "deepseek/deepseek-v4-pro";
	const PLACEHOLDER = expect.stringMatching(/\S/);
	const foreignTurn = {
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		model: "global.anthropic.claude-fable-5-1",
		content: [
			{ type: "text", text: "<thinking>\nCheck the build.\n</thinking>\nRunning cargo check." },
			{ type: "toolCall", id: FOREIGN_CALL, name: "bash", arguments: { command: "cargo check" } },
		],
	} satisfies ToolTurn;

	it.each([
		{ id: MUSE, turn: "need to run echo 1", replayed: [] },
		{ id: MUSE, turn: "compacted", replayed: [] },
		{ id: MUSE, turn: "foreign", replayed: [] },
		{ id: "moonshotai/kimi-k2.5", turn: "foreign", replayed: [PLACEHOLDER] },
		{ id: "anthropic/claude-sonnet-4", turn: "running command", replayed: [] },
		{ id: "anthropic/claude-sonnet-4", turn: "foreign", replayed: [] },
		{ id: DEEPSEEK, turn: "deepseek thinking trace", replayed: ["deepseek thinking trace"] },
		{ id: DEEPSEEK, turn: "compacted", replayed: [PLACEHOLDER] },
	])("$id after a $turn turn", ({ id, turn, replayed }) => {
		const toolCall = { type: "toolCall" as const, id: "call_echo", name: "bash", arguments: { command: "echo 1" } };
		const ownTurn = {
			api: "openrouter" as const,
			provider: "openrouter",
			model: id,
			content: turn === "compacted" ? [toolCall] : [{ type: "thinking" as const, thinking: turn }, toolCall],
		};
		const history = toolLoopHistory(turn === "foreign" ? foreignTurn : ownTurn);
		const model = pseudoModel({ id, reasoning: true }) as unknown as Model<"openai-responses">;
		const items = buildParams(model, history, { reasoning: "high" }, undefined).params.input as unknown as Body[];

		const reasoning = items.filter(item => item.type === "reasoning");
		const item = (text: unknown) => ({ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text }] });
		expect(reasoning).toEqual(replayed.map(item));
		const callId = turn === "foreign" ? FOREIGN_CALL : "call_echo";
		const callIndex = items.findIndex(item => item.type === "function_call");
		expect(items[callIndex]).toMatchObject({ call_id: callId });
		expect(items.find(item => item.type === "function_call_output")).toMatchObject({
			call_id: callId,
			output: "1\n",
		});
		if (reasoning.length > 0) expect(items.indexOf(reasoning[0]!)).toBeLessThan(callIndex);
	});
});

describe("OpenRouter low-credit 402 recovery (#9569)", () => {
	const transports = ["chat", "responses"] as const;

	async function run(
		transport: "chat" | "responses",
		{
			affordable = 30_104,
			alwaysRefuse = false,
			maxTokens,
		}: { affordable?: number; alwaysRefuse?: boolean; maxTokens?: number } = {},
	) {
		const creditMessage = `This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford ${affordable}. To increase, visit https://openrouter.ai/settings/credits and upgrade to a paid account`;
		const caps: unknown[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			const body = JSON.parse(String(init?.body)) as Body;
			const cap = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens;
			caps.push(cap);
			if (alwaysRefuse || cap === undefined || Number(cap) > affordable) {
				return Response.json({ error: { message: creditMessage, code: 402 } }, { status: 402 });
			}
			if (transport === "responses") return textResponse();
			return sse([chatChunk({ content: "ok" }, null), chatChunk({}, "stop")], "data: [DONE]\n\n");
		};
		const model = transport === "chat" ? pseudoModel() : responsesModel();
		const stream = (surfaces[transport] as typeof streamSimple)(model, context, {
			apiKey: "test-key",
			fetch,
			maxTokens,
		});
		let last: AssistantMessage | undefined;
		for await (const event of stream) {
			if (event.type === "done") last = event.message;
			if (event.type === "error") last = event.error;
		}
		return { caps, last };
	}

	for (const transport of transports) {
		it(`retries an uncapped ${transport} request once with the affordable cap`, async () => {
			const { caps, last } = await run(transport);
			expect(caps).toEqual([undefined, 30_104]);
			expect(last?.stopReason).toBe("stop");
		});

		it(`surfaces the ${transport} 402 when the capped retry is refused too`, async () => {
			const { caps, last } = await run(transport, { alwaysRefuse: true });
			expect(caps).toEqual([undefined, 30_104]);
			expect(last?.stopReason).toBe("error");
			expect(last?.errorMessage).toContain("can only afford");
		});

		it(`surfaces the ${transport} 402 when the affordable cap is too small to answer`, async () => {
			const { caps, last } = await run(transport, { affordable: 40 });
			expect(caps).toEqual([undefined]);
			expect(last?.errorMessage).toContain("can only afford 40");
		});

		it(`keeps an explicit ${transport} maxTokens instead of lowering it`, async () => {
			const { caps, last } = await run(transport, { maxTokens: 65_536 });
			expect(caps).toHaveLength(1);
			expect(last?.errorMessage).toContain("can only afford");
		});
	}
});

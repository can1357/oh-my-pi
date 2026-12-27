import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { ServerWebSocket } from "bun";
import { ThinkingLevel, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	compact,
	createCustomMessage,
	DEFAULT_COMPACTION_SETTINGS,
	defaultConvertToLlm,
	NativeCompactionError,
	prepareCompaction,
	type SessionEntry,
	type SummaryOptions,
} from "@oh-my-pi/pi-agent-core/compaction";
import * as snapcompact from "@oh-my-pi/snapcompact";
import {
	buildCompactionV2Request,
	buildOpenAiNativeHistory,
	CONTEXT_WINDOW_TRUNCATED_OUTPUT_MESSAGE,
	countResponsesHistoryTokens,
	getCompactionV2PreserveData,
	requestCompactionV2Streaming,
	requestOpenAiRemoteCompaction,
	requestRemoteCompaction,
	shouldUseCompactionV2Streaming,
	shouldUseOpenAiRemoteCompaction,
	trimRemoteCompactionInputToContextWindow,
} from "@oh-my-pi/pi-agent-core/compaction/openai";
import * as ai from "@oh-my-pi/pi-ai";
import { NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai/auth-retry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { clearAwsCredentialCache } from "@oh-my-pi/pi-ai/providers/aws-credentials";
import {
	buildTransformedCodexRequestBody,
	type OpenAICodexCompactionBody,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams, getOpenAIResponsesProviderSessionState } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { extractOpenAIWireCacheRoot, freezeOpenAIWirePrefix } from "@oh-my-pi/pi-ai/providers/openai-wire-prefix";
import { getOpenAIPromptCacheKey } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getOpenAICodexTransportDetails } from "@oh-my-pi/pi-ai/providers/openai-codex-state";
import type {
	AssistantMessage,
	CodexCompactionContext,
	FetchImpl,
	Model,
	ProviderSessionState,
	SimpleStreamOptions,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import * as piUtils from "@oh-my-pi/pi-utils";

const { isRecord } = piUtils;
const TEST_INSTALLATION_ID = "00000000-0000-4000-8000-000000000001";
const TEST_CODEX_COMPACTION: CodexCompactionContext = {
	operationId: "compaction-operation-1",
	trigger: "auto",
	reason: "context_limit",
	phase: "pre_turn",
	strategy: "memento",
};
const CODEX_RESIDENCY_TOKEN = `header.${Buffer.from(
	JSON.stringify({
		"https://api.openai.com/auth": { chatgpt_account_id: "acct-test", chatgpt_data_residency: "us" },
	}),
).toString("base64url")}.signature`;
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const V2_ON = { enabled: true, v2StreamingEnabled: true };
const GO = { provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" };

beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue(TEST_INSTALLATION_ID);
});

afterEach(() => {
	vi.restoreAllMocks();
});

function makeModel<TApi extends Api>(api: TApi, overrides: Partial<ModelSpec<TApi>> = {}): Model<TApi> {
	return buildModel<TApi>({
		id: "gpt-5",
		name: "GPT-5",
		api,
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		...overrides,
	});
}

function makeOpenAiModel(overrides: Partial<ModelSpec<"openai-responses">> = {}): Model<"openai-responses"> {
	return makeModel("openai-responses", overrides);
}

function v2Model(overrides: Partial<ModelSpec<"openai-responses">> = {}): Model<"openai-responses"> {
	return makeOpenAiModel({ remoteCompaction: V2_ON, ...overrides });
}

/** The same model re-routed through the ChatGPT Codex backend. */
function asCodexModel(base: Model<"openai-responses">): Model {
	return {
		...base,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.example/backend-api",
		preferWebsockets: false,
		remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
	};
}

function userInput(text = "real user"): Record<string, unknown> {
	return { type: "message", role: "user", content: [{ type: "input_text", text }] };
}

const INPUT = [userInput("hi")];

/** A normal-turn body with top-level instructions, as the Responses serializer emits for proxies. */
function turnBody(
	model: Model,
	input: unknown[],
	instructions: string,
	context?: { sessionId?: string; promptCacheKey?: string },
): OpenAICodexCompactionBody {
	const promptCacheKey = getOpenAIPromptCacheKey(context);
	return {
		model: model.id,
		input,
		instructions,
		stream: true,
		store: false,
		...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
	};
}

function v2Request(model: Model, context?: { sessionId?: string; promptCacheKey?: string }) {
	return buildCompactionV2Request(model, turnBody(model, [userInput()], "instructions", context), context);
}

function sseResponse(events: Array<Record<string, unknown>>): Response {
	const body = events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function compactionEvents(
	item: Record<string, unknown> | string = "enc",
	usage: Record<string, unknown> = { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
	doneType = "response.completed",
): Array<Record<string, unknown>> {
	const compactionItem = typeof item === "string" ? { type: "compaction", encrypted_content: item } : item;
	return [
		{ type: "response.output_item.done", output_index: 0, item: compactionItem },
		{ type: doneType, response: { id: `response-${String(compactionItem.encrypted_content)}`, usage } },
	];
}

function compactionSse(item?: Record<string, unknown> | string, usage?: Record<string, unknown>): Response {
	return sseResponse(compactionEvents(item, usage));
}

function v1Response(encryptedContent = "enc"): Response {
	return Response.json({ output: [{ type: "compaction", encrypted_content: encryptedContent }] });
}

/** A streamed assistant text turn, terminated the way the Codex backend ends a response. */
function assistantTextEvents(text: string, id: string): Array<Record<string, unknown>> {
	const item = { type: "message", id: `message-${id}`, role: "assistant" };
	return [
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{
			type: "response.content_part.added",
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "" },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, status: "completed", content: [{ type: "output_text", text }] },
		},
		{
			type: "response.done",
			response: {
				id: `response-${id}`,
				status: "completed",
				usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
}

interface WireBody {
	[key: string]: unknown;
	model?: unknown;
	input?: Array<Record<string, unknown>>;
	instructions?: unknown;
	reasoning?: Record<string, unknown>;
	include?: unknown;
	client_metadata?: Record<string, unknown>;
	prompt_cache_key?: unknown;
	messages?: Array<{ role: string; content: string }>;
}

interface WireRequest {
	url: string;
	headers: Headers;
	body: WireBody;
	proxy?: unknown;
}

type Responder = (url: string, attempt: number) => Response | Promise<Response>;

/** Answers V1 (`/responses/compact`) with JSON and everything else with a V2 compaction stream. */
const nativeResponder: Responder = url => (url.endsWith("/responses/compact") ? v1Response() : compactionSse());

/** V2 fails with `status`; V1 answers with `v1`. */
function v2Fails(status: number, v1: () => Response = () => v1Response("enc-v1")): Responder {
	return url => (url.endsWith("/responses/compact") ? v1() : new Response("V2 unavailable", { status }));
}

function recordFetch(respond: Responder = nativeResponder): { fetch: FetchImpl; requests: WireRequest[] } {
	const requests: WireRequest[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = String(input);
		requests.push({
			url,
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? (JSON.parse(init.body) as WireBody) : {},
			proxy: (init as { proxy?: unknown } | undefined)?.proxy,
		});
		return respond(url, requests.length);
	};
	return { fetch, requests };
}

/** Never answers; rejects with the signal's reason once aborted. */
const hangingFetch: FetchImpl = (_input, init) => {
	const signal = init?.signal as AbortSignal | undefined;
	const { promise, reject } = Promise.withResolvers<Response>();
	if (signal?.aborted) reject(signal.reason);
	else signal?.addEventListener("abort", () => reject(signal.reason));
	return promise;
};

function pathnames(requests: WireRequest[]): string[] {
	return requests.map(request => new URL(request.url).pathname);
}

/** Runs one V1 and one V2 compaction request for `model`. */
async function compactBothProtocols(model: Model, apiKey: string, fetch: FetchImpl): Promise<void> {
	await requestOpenAiRemoteCompaction(model, apiKey, INPUT, "instructions", undefined, { fetch });
	await requestCompactionV2Streaming(
		model,
		apiKey,
		buildCompactionV2Request(model, turnBody(model, INPUT, "instructions")),
		undefined,
		{ fetch },
	);
}

async function withEnv<T>(
	env: Record<string, string | undefined>,
	run: () => Promise<T>,
	reset: () => void = () => {},
): Promise<T> {
	const previous = Object.keys(env).map(key => [key, Bun.env[key]] as const);
	const apply = (entries: Iterable<readonly [string, string | undefined]>) => {
		for (const [key, value] of entries) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		reset();
	};
	apply(Object.entries(env));
	try {
		return await run();
	} finally {
		apply(previous);
	}
}

function assistantMsg(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		timestamp: Date.now(),
		provider: "openai",
		model: "gpt-5",
		api: "openai-responses",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		...extra,
	};
}

function toolResultMsg(
	toolCallId: string,
	content: ToolResultMessage["content"],
	extra: Partial<ToolResultMessage> = {},
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content,
		isError: false,
		timestamp: Date.now(),
		...extra,
	};
}

/** A `read` tool call and its text result. */
function readExchange(callId: string, output: string, timestamp: number): [AssistantMessage, ToolResultMessage] {
	const id = `${callId}|fc_${callId}`;
	return [
		assistantMsg([{ type: "toolCall", id, name: "read", arguments: { path: "/tmp/x" } }], { timestamp }),
		toolResultMsg(id, [{ type: "text", text: output }], { timestamp: timestamp + 1 }),
	];
}

function makePreparation(
	overrides: Partial<CompactionPreparation> = {},
	settings: Partial<CompactionPreparation["settings"]> = {},
): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [{ role: "user", content: "long history", timestamp: 1 }],
		turnPrefixMessages: [],
		recentMessages: [{ role: "user", content: "recent", timestamp: 2 }],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		...overrides,
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled: false, ...settings },
	};
}

/** `compact()` with the test key, no custom instructions and no abort signal. */
function runCompact(preparation: CompactionPreparation, model: Model, options?: SummaryOptions) {
	return compact(preparation, model, "test-key", undefined, undefined, options);
}

function headerValues(headers: Headers, ...names: string[]): Record<string, string | null> {
	return Object.fromEntries(names.map(name => [name, headers.get(name)]));
}

/** A compaction setup for one native protocol: V1, V2 streaming, or V2 over the Codex backend. */
function protocolCase(
	protocol: string,
	overrides: Partial<CompactionPreparation> = {},
	spec: Partial<ModelSpec<"openai-responses">> = {},
) {
	const streaming = protocol !== "v1";
	const base = makeOpenAiModel({ remoteCompaction: { enabled: true, v2StreamingEnabled: streaming }, ...spec });
	return {
		streaming,
		model: protocol === "codex-v2" ? asCodexModel(base) : base,
		preparation: makePreparation(overrides, { remoteStreamingV2Enabled: streaming }),
	};
}

function v2Preparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
	return makePreparation(overrides, { remoteStreamingV2Enabled: true });
}

function mockLocalSummary(text = "local summary") {
	return vi
		.spyOn(ai, "completeSimple")
		.mockResolvedValue(assistantMsg([{ type: "text", text }], { stopReason: "stop" }));
}

function textsOf(input: Array<Record<string, unknown>>): string[] {
	return input.flatMap(item =>
		Array.isArray(item.content)
			? item.content.filter(isRecord).map(part => (typeof part.text === "string" ? part.text : ""))
			: [],
	);
}

function closeSessions(state: Map<string, ProviderSessionState>): void {
	for (const session of state.values()) session.close();
	state.clear();
}

function trim(input: Array<Record<string, unknown>>, contextWindow: number, tokenizer = new Tokenizer()) {
	return trimRemoteCompactionInputToContextWindow(input, tokenizer, contextWindow, "compact");
}

interface CodexSocketServer {
	/** Model `baseUrl` that routes the Codex transport to this server. */
	baseUrl: string;
	/** Requests received per connection, in connection order. */
	connections: Array<Array<Record<string, unknown>>>;
	/** Per connection, resolved once the server sees it close. */
	closes: Array<PromiseWithResolvers<void>>;
	closedIndexes: Set<number>;
}

type CodexSocketResponder = (
	emit: (event: Record<string, unknown>) => void,
	request: Record<string, unknown>,
	socket: ServerWebSocket<{ index: number }>,
) => void;

/** A local Codex WebSocket backend; each upgrade's handshake carries `x-codex-turn-state: compaction-state-<index>`. */
async function withCodexSocketServer(
	respond: CodexSocketResponder,
	run: (server: CodexSocketServer, providerSessionState: Map<string, ProviderSessionState>) => Promise<void>,
): Promise<void> {
	const connections: Array<Array<Record<string, unknown>>> = [];
	const closes: Array<PromiseWithResolvers<void>> = [];
	const closedIndexes = new Set<number>();
	const server = Bun.serve<{ index: number }>({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			const index = connections.length;
			const headers = { "x-codex-turn-state": `compaction-state-${index}` };
			if (!server.upgrade(request, { data: { index }, headers })) return new Response("no upgrade", { status: 400 });
			connections.push([]);
			closes.push(Promise.withResolvers<void>());
			return undefined;
		},
		websocket: {
			message(socket, message) {
				const request: unknown = JSON.parse(String(message));
				if (!isRecord(request)) throw new Error("Expected Codex WebSocket request object");
				connections[socket.data.index]!.push(request);
				respond(event => socket.send(JSON.stringify(event)), request, socket);
			},
			close(socket) {
				closedIndexes.add(socket.data.index);
				closes[socket.data.index]?.resolve();
			},
		},
	});
	const providerSessionState = new Map<string, ProviderSessionState>();
	try {
		await run(
			{ baseUrl: `${server.url.origin}/backend-api`, connections, closes, closedIndexes },
			providerSessionState,
		);
	} finally {
		closeSessions(providerSessionState);
		await server.stop(true);
	}
}

// Codex carries native responses-API items on `providerPayload`. The history
// builder reads call ids from there (not the message content blocks), so each
// turn pairs a content `toolCall` (kept by `transformMessages` so the matching
// result survives) with a `providerPayload` function/custom call of the same id.
// `dt: true` appends to the running history; `dt: false` is a full snapshot that
// replaces it.
const CODEX_MODEL = makeOpenAiModel({ provider: "openai-codex" });
const CODEX_IMAGE_MODEL = makeOpenAiModel({ provider: "openai-codex", input: ["text", "image"] });
const BLOB_REF = `blob:sha256:${"a".repeat(64)}`;

function codexAssistant(calls: Array<{ callId: string; custom?: boolean }>, dt: boolean): AssistantMessage {
	const content = calls.map(c => ({
		type: "toolCall" as const,
		id: `${c.callId}|${c.custom ? "ctc" : "fc"}_${c.callId}`,
		name: c.custom ? "edit" : "read",
		arguments: c.custom ? { input: "p" } : {},
		...(c.custom ? { customWireName: "apply_patch" } : {}),
	}));
	const items = calls.map(c =>
		c.custom
			? {
					type: "custom_tool_call",
					id: `ctc_${c.callId}`,
					call_id: c.callId,
					name: "apply_patch",
					input: "p",
					status: "completed",
				}
			: {
					type: "function_call",
					id: `fc_${c.callId}`,
					call_id: c.callId,
					name: "read",
					arguments: "{}",
					status: "completed",
				},
	);
	return assistantMsg(content, {
		provider: "openai-codex",
		providerPayload: { type: "openaiResponsesHistory", provider: "openai-codex", ...(dt ? { dt: true } : {}), items },
	} as Partial<AssistantMessage>);
}

function toolResultFor(callId: string, custom = false): ToolResultMessage {
	return toolResultMsg(`${callId}|${custom ? "ctc" : "fc"}_${callId}`, [{ type: "text", text: "result" }], {
		toolName: custom ? "edit" : "read",
	});
}

/** A replayed user turn whose provider payload holds raw native items. */
function nativeHistoryMessage(items: Array<Record<string, unknown>>, dt = false): UserMessage {
	return {
		role: "user",
		content: "",
		timestamp: Date.now(),
		providerPayload: { type: "openaiResponsesHistory", provider: "openai-codex", ...(dt ? { dt: true } : {}), items },
	} as unknown as UserMessage;
}

function callIdPairs(items: Array<Record<string, unknown>>): unknown[][] {
	return items.flatMap(item => (typeof item.call_id === "string" ? [[item.type, item.call_id]] : []));
}

describe("buildOpenAiNativeHistory", () => {
	test("serializes customWireName tool calls as custom_tool_call + custom_tool_call_output", () => {
		const patch = "*** Begin Patch\n*** End Patch\n";
		const id = "call_apply_1|ctc_apply_1";
		const items = buildOpenAiNativeHistory(
			[
				assistantMsg([
					{ type: "toolCall", id, name: "edit", arguments: { input: patch }, customWireName: "apply_patch" },
				]),
				toolResultMsg(id, [{ type: "text", text: "patch applied" }], { toolName: "edit" }),
			],
			makeOpenAiModel(),
		);

		expect(callIdPairs(items)).toEqual([
			["custom_tool_call", "call_apply_1"],
			["custom_tool_call_output", "call_apply_1"],
		]);
		expect(items[0]).toMatchObject({ name: "apply_patch", input: patch });
		expect(items[1]?.output).toBe("patch applied");
	});

	test("preserves bigint tool arguments as exact decimal strings", () => {
		const items = buildOpenAiNativeHistory(
			[
				assistantMsg([
					{
						type: "toolCall",
						id: "call_lookup_1|fc_lookup_1",
						name: "lookup",
						arguments: { rowId: 9_007_199_254_740_993n },
					},
				]),
			],
			makeOpenAiModel(),
		);

		expect(items.find(item => item.type === "function_call")?.arguments).toBe('{"rowId":"9007199254740993"}');
	});

	test("encodes ReadTool images inside the native function output", () => {
		const imageData = Buffer.from("read image").toString("base64");
		const result = toolResultMsg("call_image|fc_call_image", [
			{ type: "text", text: "Read image file [image/png]" },
			{ type: "image", data: imageData, mimeType: "image/png", detail: "original" },
		]);

		const items = buildOpenAiNativeHistory(
			[codexAssistant([{ callId: "call_image" }], true), result],
			CODEX_IMAGE_MODEL,
			undefined,
			true,
		);

		expect(items.find(item => item.type === "function_call_output")?.output).toEqual([
			{ type: "input_text", text: "Read image file [image/png]" },
			{ type: "input_image", detail: "original", image_url: `data:image/png;base64,${imageData}` },
		]);
		expect(items.some(item => item.type === "message" && item.role === "user")).toBe(false);
	});

	// Unresolved blob references must never reach the wire, from any history source.
	const blobImage = { type: "input_image", detail: "auto", image_url: BLOB_REF };
	test.each<[string, UserMessage[], Array<Record<string, unknown>> | undefined, unknown]>([
		[
			"degrades a bare blob:sha256 image_url in replayed raw history",
			[nativeHistoryMessage([{ type: "message", role: "user", content: [blobImage] }], true)],
			undefined,
			[{ type: "input_text", text: "[image omitted: unresolved blob reference]" }],
		],
		[
			"uses a content-block url instead of wrapping unresolved blob data as a data URL",
			[
				{
					role: "user",
					content: [{ type: "image", data: BLOB_REF, mimeType: "image/png", url: "https://cdn.example/shot.png" }],
					timestamp: 0,
				},
			],
			undefined,
			[expect.objectContaining({ type: "input_image", image_url: "https://cdn.example/shot.png" })],
		],
		[
			"degrades a bare blob:sha256 image_url in the previous replacement history",
			[],
			[{ type: "message", role: "user", content: [blobImage] }],
			[{ type: "input_text", text: "[image omitted: unresolved blob reference]" }],
		],
	])("%s", (_name, messages, previous, content) => {
		const original = structuredClone(previous);

		const items = buildOpenAiNativeHistory(messages, CODEX_IMAGE_MODEL, previous);

		expect(items[0]?.content).toEqual(content);
		expect(JSON.stringify(items)).not.toContain(BLOB_REF);
		expect(previous).toEqual(original);
	});

	test("hoists a trailing text block before its tool-call batch (#8789)", () => {
		// deepseek-v4-flash on opencode-go streamed [thinking, 2 tool calls,
		// trailing "</thinking" text]; the compaction history builder must not
		// wedge the demoted text between the calls and their outputs.
		const model = makeOpenAiModel({ ...GO, id: "deepseek-v4-flash" });
		const assistant = assistantMsg(
			[
				{ type: "thinking", thinking: "planning" },
				{ type: "toolCall", id: "call_a|fc_call_a", name: "read", arguments: { path: "a" } },
				{ type: "toolCall", id: "call_b|fc_call_b", name: "read", arguments: { path: "b" } },
				{ type: "text", text: "<think>\n</thinking\n</think>" },
			],
			{ provider: "opencode-go", model: "deepseek-v4-flash" },
		);

		const items = buildOpenAiNativeHistory([assistant, toolResultFor("call_a"), toolResultFor("call_b")], model);

		expect(items.map(item => item.type)).toEqual([
			"message",
			"function_call",
			"function_call",
			"function_call_output",
			"function_call_output",
		]);
		expect(JSON.stringify(items[0]?.content)).toContain("</thinking");
	});

	test("skips Chat Completions opaque reasoning envelopes when building Responses compaction history", () => {
		const copilotModel: Model = {
			...makeOpenAiModel({
				id: "gemini-4-neon",
				provider: "github-copilot",
				baseUrl: "https://api.githubcopilot.com",
				remoteCompaction: { enabled: true, api: "openai-responses" },
			}),
			api: "openai-completions",
		};
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "thinking",
					thinking: "Check the file.",
					thinkingSignature: JSON.stringify({ field: "reasoning_text", reasoningOpaque: "opaque-state" }),
				},
				{ type: "text", text: "Done." },
			],
			timestamp: Date.now(),
			provider: copilotModel.provider,
			model: copilotModel.id,
			api: copilotModel.api,
			usage: ZERO_USAGE,
			stopReason: "stop",
		};

		const items = buildOpenAiNativeHistory([assistant], copilotModel);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ type: "message", role: "assistant" });
		expect(items.every(item => typeof item.type === "string")).toBe(true);
	});
});

describe("buildOpenAiNativeHistory call-id tracking", () => {
	test.each([
		["function_call", false],
		["custom_tool_call", true],
	])("registers %s ids carried in providerPayload so outputs use the matching wire shape", (type, custom) => {
		const items = buildOpenAiNativeHistory(
			[codexAssistant([{ callId: "call_1", custom }], true), toolResultFor("call_1", custom)],
			CODEX_MODEL,
		);
		expect(callIdPairs(items)).toEqual([
			[type, "call_1"],
			[`${type}_output`, "call_1"],
		]);
		expect(items[0]).not.toHaveProperty("status");
	});

	test("a full-snapshot providerPayload resets known call ids so stale outputs are dropped", () => {
		const items = buildOpenAiNativeHistory(
			[
				codexAssistant([{ callId: "call_old" }], true),
				// dt: false → splices the running history; call_old's function_call is gone.
				codexAssistant([{ callId: "call_new" }], false),
				toolResultFor("call_old"),
				toolResultFor("call_new"),
			],
			CODEX_MODEL,
		);
		const outputs = items.filter(item => item.type === "function_call_output").map(item => item.call_id);
		expect(outputs).toEqual(["call_new"]);
	});

	test("drops stored native calls with malformed names and the outputs that answer them", () => {
		const invocationName = 'bash\0arg_key="command"\0arg_value="ls"';
		const assistant = codexAssistant([{ callId: "call_bad" }, { callId: "call_ok" }], true);
		const badBlock = assistant.content[0];
		if (badBlock?.type !== "toolCall") throw new Error("expected tool call");
		badBlock.name = invocationName;
		const payload = assistant.providerPayload;
		if (payload?.type !== "openaiResponsesHistory") throw new Error("expected native history");
		payload.items[0]!.name = invocationName;
		const replacementHistory = nativeHistoryMessage([
			{ type: "function_call", call_id: "call_prev", name: "t".repeat(129), arguments: "{}" },
			{ type: "function_call", call_id: "call_prev_ok", name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: "call_prev", output: "prev result" },
			{ type: "function_call_output", call_id: "call_prev_ok", output: "prev ok result" },
		]);

		const items = buildOpenAiNativeHistory(
			[replacementHistory, assistant, toolResultFor("call_bad"), toolResultFor("call_ok")],
			CODEX_MODEL,
		);

		expect(callIdPairs(items)).toEqual([
			["function_call", "call_prev_ok"],
			["function_call_output", "call_prev_ok"],
			["function_call", "call_ok"],
			["function_call_output", "call_ok"],
		]);
	});

	test("drops backend-only passthrough metadata from stored native items", () => {
		// Codex 400s `Unknown parameter: 'input[N].internal_chat_message_metadata_passthrough.content_token_count'`.
		const metadata = { content_token_count: 74, turn_id: "turn_1" };
		const assistant = codexAssistant([{ callId: "call_a" }, { callId: "call_b" }], true);
		const payload = assistant.providerPayload;
		if (payload?.type !== "openaiResponsesHistory") throw new Error("expected native history");
		payload.items[1]!.internal_chat_message_metadata_passthrough = metadata;
		const previousReplacementHistory = [
			{ ...userInput("retained"), internal_chat_message_metadata_passthrough: { turn_id: "turn_0" } },
		];

		const items = buildOpenAiNativeHistory(
			[assistant, toolResultFor("call_a"), toolResultFor("call_b")],
			CODEX_MODEL,
			previousReplacementHistory,
		);

		expect(items.some(item => Object.hasOwn(item, "internal_chat_message_metadata_passthrough"))).toBe(false);
		expect(callIdPairs(items)).toEqual([
			["function_call", "call_a"],
			["function_call", "call_b"],
			["function_call_output", "call_a"],
			["function_call_output", "call_b"],
		]);
		// Stored session history is left unchanged.
		expect(payload.items[1]!.internal_chat_message_metadata_passthrough).toBe(metadata);
	});

	test("pairs a reused call id positionally and keeps a different-kind output", () => {
		const shared = "call_reused";
		const history = nativeHistoryMessage([
			{ type: "function_call", call_id: shared, name: "bad invocation", arguments: "{}" },
			{ type: "custom_tool_call_output", call_id: shared, output: "unrelated custom orphan" },
			{ type: "function_call_output", call_id: shared, output: "Tool not found" },
			{ type: "function_call", call_id: shared, name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: shared, output: "file contents" },
		]);

		const items = buildOpenAiNativeHistory([history], CODEX_MODEL);

		expect(items.map(item => [item.type, item.call_id, item.output ?? item.name])).toEqual([
			["custom_tool_call_output", shared, "unrelated custom orphan"],
			["function_call", shared, "read"],
			["function_call_output", shared, "file contents"],
		]);
	});

	test("does not let a malformed call without an output consume a reused id after a client message", () => {
		const shared = "call_reused";
		const history = nativeHistoryMessage([
			{ type: "function_call", call_id: shared, name: "bad invocation", arguments: "{}" },
			{ type: "message", role: "developer", content: [{ type: "input_text", text: "boundary" }] },
			{ type: "function_call", call_id: shared, name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: shared, output: "file contents" },
		]);

		const items = buildOpenAiNativeHistory([history], CODEX_MODEL);

		expect(items.map(item => [item.type, item.role, item.call_id, item.name ?? item.output])).toEqual([
			["message", "developer", undefined, undefined],
			["function_call", undefined, shared, "read"],
			["function_call_output", undefined, shared, "file contents"],
		]);
	});
});

describe("buildOpenAiNativeHistory computer calls", () => {
	const computerModel = makeOpenAiModel({ supportsComputerUse: true });
	const safetyChecks = [{ id: "safe_1", code: "confirm", message: "Confirm click" }];
	const click = { type: "click", button: "left", x: 12, y: 34 } as const;

	function computerAssistant(): AssistantMessage {
		return assistantMsg([
			{
				type: "toolCall",
				id: "call_computer_1|item_computer_1",
				name: "computer",
				arguments: { actions: [click] },
				providerMetadata: {
					type: "computer",
					providerItemId: "item_computer_1",
					actions: [click],
					pendingSafetyChecks: safetyChecks,
				},
			},
		]);
	}

	function computerResult(
		screenshot: Record<string, unknown>,
		acknowledgedSafetyChecks: unknown[],
	): ToolResultMessage {
		return toolResultMsg("call_computer_1|item_computer_1", [], {
			toolName: "computer",
			providerMetadata: { type: "computer", screenshot, acknowledgedSafetyChecks },
		} as Partial<ToolResultMessage>);
	}

	function expectAssistantNote(note: Record<string, unknown> | undefined): void {
		expect(note).toMatchObject({ type: "message", role: "assistant" });
		expect(note).not.toHaveProperty("status");
		expect(String(note?.id)).toMatch(/^msg_[a-z0-9-]+$/);
		expect(note?.content).toEqual([expect.objectContaining({ type: "output_text", annotations: [] })]);
	}

	test("preserves provider item id, actions, safety checks, screenshot file_id, and acknowledgements", () => {
		const screenshot = { type: "computer_screenshot", file_id: "file_screen_电脑/%2F" };
		const items = buildOpenAiNativeHistory(
			[computerAssistant(), computerResult(screenshot, safetyChecks)],
			computerModel,
		);
		expect(items).toEqual([
			{
				type: "computer_call",
				id: "item_computer_1",
				call_id: "call_computer_1",
				actions: [click],
				pending_safety_checks: safetyChecks,
				status: "completed",
			},
			{
				type: "computer_call_output",
				call_id: "call_computer_1",
				output: screenshot,
				acknowledged_safety_checks: safetyChecks,
			},
		]);
	});

	test("registers native provider-payload computer calls for exact output pairing", () => {
		const assistant = computerAssistant();
		assistant.providerPayload = {
			type: "openaiResponsesHistory",
			provider: "openai",
			dt: true,
			items: [
				{
					type: "computer_call",
					id: "item_raw_stable",
					call_id: "call_computer_1",
					actions: [{ type: "screenshot" }],
					pending_safety_checks: [],
					status: "completed",
				},
			],
		};
		const screenshot = { type: "computer_screenshot", image_url: "data:image/png;base64,AAEC" };

		const items = buildOpenAiNativeHistory([assistant, computerResult(screenshot, [])], computerModel);

		expect(items[0]?.id).toBe("item_raw_stable");
		expect(items[1]).toEqual({
			type: "computer_call_output",
			call_id: "call_computer_1",
			output: screenshot,
			acknowledged_safety_checks: [],
		});
	});

	test("replaces a failed call without a screenshot with valid recovery history", () => {
		const failed = toolResultMsg("call_computer_1|item_computer_1", [{ type: "text", text: "capture failed" }], {
			toolName: "computer",
			isError: true,
		});

		const items = buildOpenAiNativeHistory([computerAssistant(), failed], computerModel);

		expect(items).toHaveLength(1);
		expectAssistantNote(items[0]);
		expect(JSON.stringify(items)).toContain("failed before a screenshot was recorded");
		expect(JSON.stringify(items)).toContain("capture failed");
	});

	test("downgrades unsupported native computer history to stable valid assistant message items", () => {
		const unsupportedModel = makeOpenAiModel({ supportsComputerUse: false });
		const result = computerResult({ type: "computer_screenshot", file_id: "file_downgraded_screen" }, [
			{ id: "safe_downgraded" },
		]);

		const first = buildOpenAiNativeHistory([computerAssistant(), result], unsupportedModel);
		const second = buildOpenAiNativeHistory([computerAssistant(), result], unsupportedModel);

		expect(first).toHaveLength(2);
		for (const note of first) expectAssistantNote(note);
		expect(first.map(item => item.id)).toEqual(second.map(item => item.id));
		expect(first.every(item => String(item.id).length <= 64)).toBe(true);
		expect(JSON.stringify(first)).toContain("file_downgraded_screen");
		expect(JSON.stringify(first)).toContain("safe_downgraded");
	});
});

describe("remote compaction input forwarding", () => {
	const imageMessage = (detail: string) => ({
		type: "message",
		role: "user",
		content: [{ type: "input_image", detail, image_url: `data:image/png;base64,${"a".repeat(80_000)}` }],
	});

	test("V1 compaction rewrites an oversized trailing tool output without dropping native history", async () => {
		const nativeInput = [
			{ type: "custom_tool_call", call_id: "call_apply_1", name: "apply_patch", input: "{}" },
			{ type: "custom_tool_call_output", call_id: "call_apply_1", output: "patch applied".repeat(1_000) },
		];
		const { fetch, requests } = recordFetch();

		await requestOpenAiRemoteCompaction(
			makeOpenAiModel({ contextWindow: 1_000 }),
			"test-key",
			nativeInput,
			"compact",
			undefined,
			{ fetch },
		);

		expect(requests[0]?.body.input).toEqual([
			nativeInput[0],
			{ ...nativeInput[1], output: CONTEXT_WINDOW_TRUNCATED_OUTPUT_MESSAGE },
		]);
		expect(trim(nativeInput, 1_000).estimatedTokensAfter).toBeLessThanOrEqual(1_000);
	});

	const call = (callId: string) => ({ type: "function_call", call_id: callId, name: "read", arguments: "{}" });
	const output = (callId: string, value: unknown) => ({
		type: "function_call_output",
		call_id: callId,
		output: value,
	});
	const smallImage = { type: "input_image", detail: "auto", image_url: "data:image/png;base64,AAAA" };

	// Base64 ciphertext tokenizes far above what the provider bills for it;
	// counting it refused Codex histories that the server accepts.
	const encrypted = Buffer.from(Array.from({ length: 3_000 }, (_, index) => (index * 131 + 7) % 256)).toString(
		"base64",
	);
	const encryptedHistory = [
		{ type: "compaction", encrypted_content: encrypted },
		...Array.from({ length: 20 }, (_, turn) => [
			{
				type: "reasoning",
				id: `rs_${turn}`,
				summary: [{ type: "summary_text", text: "Inspecting the module." }],
				encrypted_content: encrypted,
			},
			call(`call_${turn}`),
			output(`call_${turn}`, `result ${turn}`),
		]).flat(),
	];

	test.each<[string, Array<Record<string, unknown>>, number, number[], number?]>([
		[
			"rewrites contiguous trailing outputs until the request fits",
			[call("call_1"), call("call_2"), output("call_1", "a".repeat(8_000)), output("call_2", "b".repeat(8_000))],
			1_000,
			[2, 3],
		],
		[
			"uses conservative token accounting for token-dense trailing output",
			[output("call_1", Array.from({ length: 1_000 }, (_, i) => i.toString(16).padStart(8, "0")).join(""))],
			3_000,
			[0],
		],
		[
			"keeps tool and effort updates while fitting the tool output immediately before them",
			[
				output("call_1", "large tool output".repeat(1_000)),
				{ type: "additional_tools", role: "developer", tools: [{ type: "function", name: "read" }] },
				{ type: "configuration_update", reasoning: { effort: "low" } },
			],
			1_000,
			[0],
		],
		[
			"scans past a synthetic tool-image attachment to rewrite its output",
			[
				output("call_1", "large tool output".repeat(1_000)),
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Attached image(s) from tool result:" }, smallImage],
				},
			],
			15_000,
			[0],
		],
		[
			"rewrites a native multimodal tool output atomically",
			[output("call_1", [{ type: "input_text", text: "large tool output".repeat(1_000) }, smallImage])],
			15_000,
			[0],
		],
		[
			"reserves the maximum patch budget for original-detail images",
			[imageMessage("original"), output("call_1", "useful result".repeat(2_000))],
			15_000,
			[1],
		],
		// The flat vision estimate exceeds 12K yet stays under the serialized base64 size.
		[
			"charges inline images by the maximum vision budget instead of serialized base64 size",
			[imageMessage("auto"), output("call_1", "useful result")],
			15_000,
			[],
			12_000,
		],
		[
			"excludes opaque encrypted reasoning and compaction state from the fit estimate (#13611)",
			encryptedHistory,
			5_000,
			[],
		],
	])("%s", (_name, input, contextWindow, rewritten, minTokensAfter = 0) => {
		const original = structuredClone(input);

		const result = trim([...input], contextWindow);

		expect(result.fits).toBe(true);
		expect(result.rewrittenOutputs).toBe(rewritten.length);
		expect(result.input).toEqual(
			input.map((item, index) =>
				rewritten.some(position => position === index)
					? { ...item, output: CONTEXT_WINDOW_TRUNCATED_OUTPUT_MESSAGE }
					: item,
			),
		);
		expect(result.estimatedTokensAfter).toBeLessThanOrEqual(contextWindow);
		expect(result.estimatedTokensAfter).toBeGreaterThan(minTokensAfter);
		if (rewritten.length > 0) expect(result.estimatedTokensBefore).toBeGreaterThan(contextWindow);
		expect(input).toEqual(original);
	});

	test("does not trim an earlier tool result across a user message and a tool update", () => {
		const input = [
			output("call_1", "large tool output".repeat(1_000)),
			{ type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
			{ type: "additional_tools", role: "developer", tools: [{ type: "function", name: "read" }] },
		];
		const result = trim(input, 1_000);
		expect(result.fits).toBe(false);
		expect(result.rewrittenOutputs).toBe(0);
		expect(result.input).toEqual(input);
	});

	test("keeps the original input when trailing rewrites cannot make the request fit", () => {
		const input = [
			{ type: "function_call", call_id: "call_1", name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: "call_1", output: "a".repeat(20_000) },
			{ type: "function_call", call_id: "call_2", name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: "call_2", output: "useful latest result" },
		];

		const result = trim(input, 1_000);

		expect(result.rewrittenOutputs).toBe(0);
		expect(result.input).toEqual(input);
		expect(result.estimatedTokensAfter).toBe(result.estimatedTokensBefore);
		expect(result.fits).toBe(false);
	});

	test("counts retained replacement-history images by estimate instead of base64 size", () => {
		const image = { type: "input_image", detail: "auto", image_url: `data:image/png;base64,${"a".repeat(320_000)}` };
		const text = { type: "input_text", text: "see screenshot" };
		const tokenizer = new Tokenizer();

		const imageTokens =
			countResponsesHistoryTokens([{ role: "user", content: [text, image] }], tokenizer) -
			countResponsesHistoryTokens([{ role: "user", content: [text] }], tokenizer);

		// The serialized base64 alone tokenizes to ~80K; the flat estimate stays within one vision budget.
		expect(imageTokens).toBeGreaterThan(0);
		expect(imageTokens).toBeLessThan(20_000);
	});

	test("counts tool output as the model reads it, not as escaped JSON", () => {
		// Disassembly-style output: quotes, backslashes, tabs and newlines each
		// grow on JSON serialization, which used to refuse requests that fit.
		const output = '\tmov\trax, qword ptr [rip+0x1f]\t; "C:\\\\Windows\\\\System32"\n'.repeat(2_000);
		const input = [{ type: "function_call_output", call_id: "call_1", output }];
		const tokenizer = new Tokenizer();
		const contextWindow = tokenizer.countTokens(output, "strict") + 1_000;
		expect(tokenizer.countTokens(JSON.stringify({ instructions: "compact", input }), "strict")).toBeGreaterThan(
			contextWindow,
		);

		const result = trim(input, contextWindow, tokenizer);

		expect(result.fits).toBe(true);
		expect(result.rewrittenOutputs).toBe(0);
		expect(result.input[0].output).toBe(output);
	});
});

describe("requestCompactionV2Streaming", () => {
	test.each([
		{ id: "gpt-6.2-sol", baseUrl: "https://responses.example/v1", inline: true, sharedHead: false },
		{ id: "gpt-6-luna", baseUrl: "https://responses.example/v1", inline: false, sharedHead: false },
		// OpenAI's own endpoint takes explicit breakpoints: the static system prompt closes the shared cache head.
		{ id: "gpt-6-luna", baseUrl: "https://api.openai.com/v1", inline: true, sharedHead: true },
	])("preserves the instruction cache prefix for $id at $baseUrl", async ({ id, baseUrl, inline, sharedHead }) => {
		const model = v2Model({ id, baseUrl, preferWebsockets: false });
		const systemPrompt = ["base instructions", " ", "workspace instructions"];
		const messages: UserMessage[] = [{ role: "user", content: "Start the turn", timestamp: 1 }];
		const { fetch, requests } = recordFetch((_url, attempt) =>
			attempt === 1 ? sseResponse(assistantTextEvents("ack", "main")) : compactionSse(),
		);

		const sessionId = `prefix-${id}-${inline}`;
		const response = await ai
			.streamSimple(
				model,
				{ systemPrompt, messages },
				{ apiKey: "test-key", fetch, sessionId, reasoning: ai.Effort.Medium },
			)
			.result();
		expect(response.stopReason).toBe("stop");
		await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
			fetch,
			sessionId,
			thinkingLevel: ThinkingLevel.Medium,
			remoteSystemPrompt: systemPrompt,
		});

		expect(requests).toHaveLength(2);
		const [{ body: main }, { body: v2 }] = requests;
		expect(v2.input?.at(-1)).toEqual({ type: "compaction_trigger" });
		if (inline) {
			expect(v2.instructions).toBeUndefined();
			expect(main.instructions).toBeUndefined();
			expect(main.input?.slice(0, 2)).toEqual([
				{ role: "developer", content: systemPrompt[0] },
				{
					role: "developer",
					content: sharedHead
						? [{ type: "input_text", text: systemPrompt[2], prompt_cache_breakpoint: { mode: "explicit" } }]
						: systemPrompt[2],
				},
			]);
			expect(JSON.stringify(v2.input?.slice(0, 2))).toBe(JSON.stringify(main.input?.slice(0, 2)));
		} else {
			expect(main.instructions).toBe("base instructions\n\nworkspace instructions");
			expect(v2.instructions).toBe(main.instructions);
			expect(v2.input?.[0]).toMatchObject({ role: "user" });
		}
		const mainPrefix = freezeOpenAIWirePrefix(main);
		const v2Prefix = freezeOpenAIWirePrefix(v2);
		expect(extractOpenAIWireCacheRoot(v2Prefix.root)).toEqual(extractOpenAIWireCacheRoot(mainPrefix.root));
		expect(v2Prefix.input.slice(0, mainPrefix.input.length)).toEqual([...mainPrefix.input]);
	});

	test("V2 compaction inherits the live turn's frozen wire root directly from providerSessionState", async () => {
		const model = makeModel("openai-responses", {
			id: "gpt-6-luna",
			baseUrl: "https://responses.example/v1",
			remoteCompaction: V2_ON,
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "live-root-inheritance";
		const { fetch, requests } = recordFetch();
		const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];

		const liveReply = await ai
			.streamSimple(
				model,
				{ systemPrompt: ["live system prompt"], messages },
				{
					apiKey: "test-key",
					fetch,
					sessionId,
					providerSessionState,
					cursorRole: "main",
					reasoning: ai.Effort.High,
					textVerbosity: "low",
				},
			)
			.result();
		expect(liveReply.stopReason).toBe("stop");

		// A local summarizer / non-main request on the same session without `cursorRole: "main"`
		// must NOT overwrite the frozen live root.
		const localSummaryReply = await ai
			.streamSimple(
				model,
				{ systemPrompt: ["SUMMARIZATION_SYSTEM_PROMPT"], messages },
				{ apiKey: "test-key", fetch, sessionId, providerSessionState },
			)
			.result();
		expect(localSummaryReply.stopReason).toBe("stop");

		// Even when compaction caller passes mismatched thinkingLevel/textVerbosity/systemPrompt,
		// inheriting the live turn's frozen root guarantees the exact cached root is sent.
		await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
			fetch,
			sessionId,
			providerSessionState,
			thinkingLevel: ThinkingLevel.Off,
			textVerbosity: "high",
			remoteSystemPrompt: ["mismatched prompt"],
		});

		const main = requests[0]!.body;
		const v2 = requests[2]!.body;
		const mainPrefix = freezeOpenAIWirePrefix(main);
		const v2Prefix = freezeOpenAIWirePrefix(v2);
		expect(extractOpenAIWireCacheRoot(v2Prefix.root)).toEqual(extractOpenAIWireCacheRoot(mainPrefix.root));
		expect(v2Prefix.input.slice(0, mainPrefix.input.length)).toEqual([...mainPrefix.input]);
		expect(v2.instructions).toBe("live system prompt");
		expect(v2.reasoning).toEqual(main.reasoning);
		expect(v2.text).toEqual(main.text);
		expect(v2.stream_options).toEqual(main.stream_options);
	});

	test("Codex V2 compaction inherits live turn's frozen root and responsesLite via ai.streamSimple", async () => {
		const previous = Bun.env.PI_CODEX_RESPONSES_LITE;
		Bun.env.PI_CODEX_RESPONSES_LITE = "1";
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "codex-live-root-stream-simple";
		const { fetch, requests } = recordFetch();
		const messages = [{ role: "user" as const, content: "hello codex", timestamp: 1 }];
		try {
			const model = makeModel("openai-codex-responses", {
				id: "gpt-5.6-terra",
				provider: "openai-codex",
				baseUrl: "https://codex.example/backend-api",
				preferWebsockets: false,
				remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
			});
			const liveReply = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live codex prompt"], messages },
					{
						apiKey: "test-key",
						fetch,
						sessionId,
						providerSessionState,
						preferWebsockets: false,
						cursorRole: "main",
						textVerbosity: "low",
					},
				)
				.result();
			expect(liveReply.stopReason).toBe("stop");

			// Toggle env after the live turn and pass mismatched options to compact():
			// compaction must inherit the live turn's frozen root AND responsesLite=true.
			Bun.env.PI_CODEX_RESPONSES_LITE = "0";
			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				fetch,
				sessionId,
				providerSessionState,
				preferWebsockets: false,
				textVerbosity: "high",
				remoteSystemPrompt: ["mismatched codex prompt"],
			});

			const main = requests[0]!.body;
			const v2 = requests[1]!.body;
			expect(main.prompt_cache_key).toBe(sessionId);
			expect(v2.prompt_cache_key).toBe(sessionId);
			expect(v2.instructions).toBe(main.instructions);
			expect(v2.text).toEqual(main.text);
			expect(requests[1]?.headers.get("x-openai-internal-codex-responses-lite")).toBe("true");

			// Failed Codex main turn (HTTP 400) must not overwrite Turn 1's accepted livePrefix or responsesLite.
			const failedCodexTurn = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["rejected codex prompt"], messages },
					{
						apiKey: "test-key",
						fetch: async () => new Response('{"error":{"message":"bad request"}}', { status: 400 }),
						sessionId,
						providerSessionState,
						preferWebsockets: false,
						cursorRole: "main",
						textVerbosity: "high",
					},
				)
				.result();
			expect(failedCodexTurn.stopReason).toBe("error");

			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				fetch,
				sessionId,
				providerSessionState,
				preferWebsockets: false,
				textVerbosity: "high",
				remoteSystemPrompt: ["mismatched codex prompt"],
			});
			const v2AfterFailure = requests.at(-1)!;
			expect(v2AfterFailure.body.instructions).toBe(main.instructions);
			expect(v2AfterFailure.body.text).toEqual(main.text);
			expect(v2AfterFailure.headers.get("x-openai-internal-codex-responses-lite")).toBe("true");
		} finally {
			if (previous === undefined) delete Bun.env.PI_CODEX_RESPONSES_LITE;
			else Bun.env.PI_CODEX_RESPONSES_LITE = previous;
			for (const state of providerSessionState.values()) state.close?.();
		}
	});

	test("V2 compaction inheriting live root preserves sessionId prompt_cache_key on proxies and Codex while gating family keys", async () => {
		const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
		const proxyModel = makeModel("openai-responses", {
			id: "gpt-6-luna",
			provider: "custom-proxy",
			baseUrl: "https://proxy.example/v1",
			preferWebsockets: false,
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
		});
		const codexModel = makeModel("openai-codex-responses", {
			id: "gpt-6-luna",
			provider: "openai-codex",
			baseUrl: "https://codex.example/backend-api",
			preferWebsockets: false,
			remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
		});

		for (const model of [proxyModel, codexModel]) {
			const providerSessionState = new Map<string, ProviderSessionState>();
			const { fetch, requests } = recordFetch();
			try {
				// 1. Normal session: session-maintenance passes explicit undefined for both keys.
				// Live turn falls back to sessionId; V2 compaction inheriting live root must keep it.
				const normalSession = `normal-${model.api}`;
				await ai
					.streamSimple(
						model,
						{ systemPrompt: ["live prompt"], messages },
						{
							apiKey: "test-key",
							fetch,
							sessionId: normalSession,
							providerSessionState,
							preferWebsockets: false,
							cursorRole: "main",
						},
					)
					.result();
				await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
					fetch,
					sessionId: normalSession,
					promptCacheKey: undefined,
					remotePromptCacheKey: undefined,
					providerSessionState,
					preferWebsockets: false,
					remoteSystemPrompt: ["mismatched prompt"],
				});
				const normalMain = requests.at(-2)!.body;
				const normalV2 = requests.at(-1)!.body;
				expect(normalMain.prompt_cache_key).toBe(normalSession);
				expect(normalV2.prompt_cache_key).toBe(normalSession);
				expect(extractOpenAIWireCacheRoot(freezeOpenAIWirePrefix(normalV2).root)).toEqual(
					extractOpenAIWireCacheRoot(freezeOpenAIWirePrefix(normalMain).root),
				);

				// 2. Policy gate (#16988): live turn carries shared family key, remote target opts out
				// (remotePromptCacheKey: undefined). Compaction must not leak "parent:task"; it falls back
				// to the child's own sessionId. Explicit empty string omits prompt_cache_key altogether.
				const childSession = `child-${model.api}`;
				await ai
					.streamSimple(
						model,
						{ systemPrompt: ["child live prompt"], messages },
						{
							apiKey: "test-key",
							fetch,
							sessionId: childSession,
							promptCacheKey: "parent:task",
							providerSessionState,
							preferWebsockets: false,
							cursorRole: "main",
						},
					)
					.result();
				await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
					fetch,
					sessionId: childSession,
					promptCacheKey: "parent:task",
					remotePromptCacheKey: undefined,
					providerSessionState,
					preferWebsockets: false,
					remoteSystemPrompt: ["mismatched prompt"],
				});
				expect(requests.at(-2)!.body.prompt_cache_key).toBe("parent:task");
				expect(requests.at(-1)!.body.prompt_cache_key).toBe(childSession);

				await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
					fetch,
					sessionId: childSession,
					promptCacheKey: "parent:task",
					remotePromptCacheKey: "",
					providerSessionState,
					preferWebsockets: false,
					remoteSystemPrompt: ["mismatched prompt"],
				});
				expect(requests.at(-1)!.body.prompt_cache_key).toBeUndefined();
			} finally {
				for (const state of providerSessionState.values()) state.close?.();
			}
		}

		// 3. Official GPT-6 Responses (supportsPromptCacheBreakpoints) omits prompt_cache_key on live turns
		// and must keep omitting it on V2 compaction even when an explicit remotePromptCacheKey is supplied.
		const officialModel = makeModel("openai-responses", {
			id: "gpt-6-luna",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			preferWebsockets: false,
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
		});
		const officialState = new Map<string, ProviderSessionState>();
		const officialFetch = recordFetch();
		try {
			const officialSession = "official-gpt6-breakpoints";
			await ai
				.streamSimple(
					officialModel,
					{ systemPrompt: ["official live prompt"], messages },
					{
						apiKey: "test-key",
						fetch: officialFetch.fetch,
						sessionId: officialSession,
						providerSessionState: officialState,
						preferWebsockets: false,
						cursorRole: "main",
					},
				)
				.result();
			await compact(
				v2Preparation({ messagesToSummarize: messages }),
				officialModel,
				"test-key",
				undefined,
				undefined,
				{
					fetch: officialFetch.fetch,
					sessionId: officialSession,
					promptCacheKey: "parent:task",
					remotePromptCacheKey: "parent:task",
					providerSessionState: officialState,
					preferWebsockets: false,
					remoteSystemPrompt: ["mismatched prompt"],
				},
			);
			expect(officialFetch.requests.at(-2)!.body.prompt_cache_key).toBeUndefined();
			expect(officialFetch.requests.at(-1)!.body.prompt_cache_key).toBeUndefined();
		} finally {
			for (const state of officialState.values()) state.close?.();
		}
	});

	test("openai-responses liveRoot inherits the accepted effort after an effort-fallback retry", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "responses-effort-fallback-liveroot";
		const requests: Array<{ body: Record<string, unknown> }> = [];
		let attempt = 0;
		const fetch: FetchImpl = async (_url, init) => {
			attempt++;
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			requests.push({ body });
			if (attempt === 1) {
				return new Response(
					JSON.stringify({
						error: {
							type: "invalid_request_error",
							code: "unsupported_value",
							param: "reasoning.effort",
							message:
								"Unsupported value: 'high' is not supported with this model. Supported values are: 'low', 'medium'.",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			}
			if (attempt === 2) {
				return sseResponse(assistantTextEvents("accepted at high", "resp_effort_high"));
			}
			return compactionSse("enc-effort-high");
		};
		const model = makeModel("openai-responses", {
			id: "gpt-6-luna",
			baseUrl: "https://responses.example/v1",
			preferWebsockets: false,
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
		});
		const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
		try {
			const reply = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live effort prompt"], messages },
					{
						apiKey: "test-key",
						fetch,
						sessionId,
						providerSessionState,
						preferWebsockets: false,
						cursorRole: "main",
						reasoning: ai.Effort.High,
					},
				)
				.result();
			expect(reply.stopReason).toBe("stop");
			expect(attempt).toBe(2);
			expect(requests[0]!.body.reasoning).toMatchObject({ effort: "high" });
			expect(requests[1]!.body.reasoning).toMatchObject({ effort: "medium" });

			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				fetch,
				sessionId,
				providerSessionState,
				preferWebsockets: false,
				thinkingLevel: ThinkingLevel.High,
				remoteSystemPrompt: ["mismatched prompt"],
			});
			const v2 = requests.at(-1)!.body;
			expect(Array.isArray(v2.input) ? v2.input.at(-1) : undefined).toEqual({ type: "compaction_trigger" });
			expect(v2.instructions).toBe("live effort prompt");
			expect(v2.reasoning).toMatchObject({ effort: "medium" });
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
		}
	});

	test("openai-responses liveRoot drops reasoning when effort-fallback removes it completely", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "responses-effort-omit-liveroot";
		const requests: Array<{ body: Record<string, unknown> }> = [];
		let attempt = 0;
		const fetch: FetchImpl = async (_url, init) => {
			attempt++;
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			requests.push({ body });
			if (attempt === 1) {
				return new Response(
					JSON.stringify({
						error: {
							type: "invalid_request_error",
							code: "unsupported_parameter",
							param: "reasoning.effort",
							message: "Unsupported parameter: 'reasoning.effort' is not supported with this model.",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			}
			if (attempt === 2) {
				return sseResponse(assistantTextEvents("accepted without reasoning", "resp_effort_omit"));
			}
			return compactionSse("enc-effort-omit");
		};
		const model = makeModel("openai-responses", {
			id: "gpt-6-luna",
			baseUrl: "https://responses.example/v1",
			preferWebsockets: false,
			compat: { supportsReasoningSummary: false },
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
		});
		const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
		try {
			const reply = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live omit prompt"], messages },
					{
						apiKey: "test-key",
						fetch,
						sessionId,
						providerSessionState,
						preferWebsockets: false,
						cursorRole: "main",
						reasoning: ai.Effort.High,
					},
				)
				.result();
			expect(reply.stopReason).toBe("stop");
			expect(attempt).toBe(2);
			expect(requests[0]!.body.reasoning).toBeDefined();
			expect(requests[1]!.body.reasoning).toBeUndefined();

			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				fetch,
				sessionId,
				providerSessionState,
				preferWebsockets: false,
				thinkingLevel: ThinkingLevel.High,
				remoteSystemPrompt: ["mismatched prompt"],
			});
			const v2 = requests.at(-1)!.body;
			expect(Array.isArray(v2.input) ? v2.input.at(-1) : undefined).toEqual({ type: "compaction_trigger" });
			expect(v2.instructions).toBe("live omit prompt");
			expect(v2.reasoning).toBeUndefined();
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
		}
	});

	test("failed SSE main turn does not flip activeTransport from websocket, and same-session WS fork stays isolated", async () => {
		const wsFrames: Array<{ socketIndex: number; body: Record<string, unknown> }> = [];
		let socketCount = 0;
		const server = Bun.serve<{ index: number }>({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request, srv) {
				if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
					const index = socketCount++;
					return srv.upgrade(request, { data: { index } }) ? undefined : new Response("no", { status: 400 });
				}
				return new Response('{"error":{"message":"rejected sse"}}', { status: 400 });
			},
			websocket: {
				message(socket, message) {
					const body = JSON.parse(String(message)) as Record<string, unknown>;
					wsFrames.push({ socketIndex: socket.data.index, body });
					const isCompaction =
						Array.isArray(body.input) &&
						body.input.some(item => isRecord(item) && item.type === "compaction_trigger");
					if (isCompaction) {
						socket.send(
							JSON.stringify({
								type: "response.output_item.done",
								output_index: 0,
								item: { type: "compaction", encrypted_content: "enc-still-ws" },
							}),
						);
						socket.send(
							JSON.stringify({
								type: "response.completed",
								response: {
									id: "resp_comp",
									status: "completed",
									output: [{ type: "compaction", encrypted_content: "enc-still-ws" }],
								},
							}),
						);
						return;
					}
					socket.send(
						JSON.stringify({
							type: "response.output_item.done",
							output_index: 0,
							item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
						}),
					);
					socket.send(
						JSON.stringify({
							type: "response.completed",
							response: {
								id: `resp_${wsFrames.length}`,
								status: "completed",
								output: [
									{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
								],
							},
						}),
					);
				},
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "failed-sse-and-ws-fork";
		const model = makeModel("openai-responses", {
			id: "gpt-6-luna",
			baseUrl: `${server.url.origin}/v1`,
			preferWebsockets: true,
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
		});
		const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
		try {
			// Turn 1: accepted main WS turn opens & pools socket 0.
			const turn1 = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live ws prompt"], messages },
					{ apiKey: "test-key", sessionId, providerSessionState, preferWebsockets: true, cursorRole: "main" },
				)
				.result();
			expect(turn1.stopReason).toBe("stop");

			// Same-session WS fork (e.g. cache warming / local summary) must open an isolated socket 1
			// without hijacking or evicting main socket 0.
			const forkTurn = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["fork ws prompt"], messages },
					{
						apiKey: "test-key",
						sessionId,
						providerSessionState,
						preferWebsockets: true,
						cursorRole: "fork",
						headers: { "x-fork-only": "1" },
					},
				)
				.result();
			expect(forkTurn.stopReason).toBe("stop");

			// Turn 2: main turn still reuses pooled socket 0.
			const turn2 = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live ws prompt"], messages },
					{ apiKey: "test-key", sessionId, providerSessionState, preferWebsockets: true, cursorRole: "main" },
				)
				.result();
			expect(turn2.stopReason).toBe("stop");

			// Failed SSE main turn (HTTP 400) must NOT flip activeTransport from "websocket" to "sse".
			const failedSse = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["failed sse prompt"], messages },
					{ apiKey: "test-key", sessionId, providerSessionState, preferWebsockets: false, cursorRole: "main" },
				)
				.result();
			expect(failedSse.stopReason).toBe("error");

			// Subsequent V2 compaction must still run over WebSocket (socket 2) with the accepted live root.
			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				sessionId,
				providerSessionState,
				preferWebsockets: true,
				remoteSystemPrompt: ["mismatched prompt"],
			});

			expect(wsFrames.map(frame => frame.socketIndex)).toEqual([0, 1, 0, 2]);
			expect(wsFrames[3]?.body.instructions).toBe("live ws prompt");
			expect(wsFrames[3]?.body.prompt_cache_key).toBe(sessionId);
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
			await server.stop(true);
		}
	});

	test("Codex same-session cursorRole=fork stays isolated from the main pooled WebSocket", async () => {
		const wsFrames: Array<{ socketIndex: number; body: Record<string, unknown> }> = [];
		let socketCount = 0;
		const server = Bun.serve<{ index: number }>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, srv) {
				if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
					const index = socketCount++;
					return srv.upgrade(request, { data: { index } }) ? undefined : new Response("no", { status: 400 });
				}
				return new Response("expected websocket", { status: 400 });
			},
			websocket: {
				message(socket, message) {
					const body = JSON.parse(String(message)) as Record<string, unknown>;
					wsFrames.push({ socketIndex: socket.data.index, body });
					socket.send(
						JSON.stringify({
							type: "response.output_item.done",
							output_index: 0,
							item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
						}),
					);
					socket.send(
						JSON.stringify({
							type: "response.done",
							response: {
								id: `codex_resp_${wsFrames.length}`,
								status: "completed",
								output: [
									{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
								],
							},
						}),
					);
				},
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "codex-same-session-fork";
		const model = makeModel("openai-codex-responses", {
			id: "gpt-6-luna",
			provider: "openai-codex",
			baseUrl: `${server.url.origin}/backend-api`,
			preferWebsockets: true,
		});
		const messages = [{ role: "user" as const, content: "hello codex", timestamp: 1 }];
		try {
			const turn1 = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live codex prompt"], messages },
					{ apiKey: "test-key", sessionId, providerSessionState, preferWebsockets: true, cursorRole: "main" },
				)
				.result();
			expect(turn1.stopReason).toBe("stop");

			// Same-session fork without codexCompaction (e.g. cache warming) must open an isolated socket 1.
			const warmTurn = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["warm prompt"], messages },
					{ apiKey: "test-key", sessionId, providerSessionState, preferWebsockets: true, cursorRole: "fork" },
				)
				.result();
			expect(warmTurn.stopReason).toBe("stop");

			// Subsequent main turn still reuses pooled socket 0 without being disturbed by the fork.
			const turn2 = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live codex prompt"], messages },
					{ apiKey: "test-key", sessionId, providerSessionState, preferWebsockets: true, cursorRole: "main" },
				)
				.result();
			expect(turn2.stopReason).toBe("stop");

			expect(wsFrames.map(frame => frame.socketIndex)).toEqual([0, 1, 0]);
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
			await server.stop(true);
		}
	});

	test("Codex forced-tool onPayload does not clobber full-roster livePrefixes", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "codex-forced-tool-onpayload";
		const { fetch, requests } = recordFetch();
		const messages = [{ role: "user" as const, content: "hello codex", timestamp: 1 }];
		const fullTools = [
			{ name: "read", description: "read", parameters: { type: "object", properties: {} } as never },
			{ name: "bash", description: "bash", parameters: { type: "object", properties: {} } as never },
		];
		const model = makeModel("openai-codex-responses", {
			id: "gpt-6-luna",
			provider: "openai-codex",
			baseUrl: "https://codex.example/backend-api",
			preferWebsockets: false,
			remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
		});
		try {
			await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live codex prompt"], messages, tools: fullTools },
					{
						apiKey: "test-key",
						fetch,
						sessionId,
						providerSessionState,
						preferWebsockets: false,
						cursorRole: "main",
					},
				)
				.result();

			// Turn 2: onPayload forces a narrowed tool_choice — must not clobber Turn 1's full tool roster.
			await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live codex prompt"], messages, tools: [fullTools[1]!] },
					{
						apiKey: "test-key",
						fetch,
						sessionId,
						providerSessionState,
						preferWebsockets: false,
						cursorRole: "main",
						onPayload: payload => ({
							...(payload as Record<string, unknown>),
							tool_choice: { type: "function", name: "bash" },
						}),
					},
				)
				.result();

			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				fetch,
				sessionId,
				providerSessionState,
				preferWebsockets: false,
				remoteSystemPrompt: ["mismatched prompt"],
			});

			const v2 = requests.at(-1)!.body;
			expect((v2.tools as Array<{ name: string }>).map(t => t.name)).toEqual(["read", "bash"]);
			expect(v2.prompt_cache_key).toBe(sessionId);
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
		}
	});

	test("non-/v1 custom baseUrl hits <baseUrl>/responses on V2 compaction and inherits liveRoot", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "non-v1-proxy-baseurl";
		const { fetch, requests } = recordFetch((_url, attempt) =>
			attempt === 1 ? sseResponse(assistantTextEvents("ok", "live_non_v1")) : compactionSse(),
		);
		const messages = [{ role: "user" as const, content: "hello non-v1", timestamp: 1 }];
		const model = makeModel("openai-responses", {
			id: "gpt-6-luna",
			provider: "custom-proxy",
			baseUrl: "https://proxy.example/openai",
			preferWebsockets: false,
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
		});
		try {
			const reply = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live non-v1 prompt"], messages },
					{
						apiKey: "test-key",
						fetch,
						sessionId,
						providerSessionState,
						preferWebsockets: false,
						cursorRole: "main",
					},
				)
				.result();
			expect(reply.stopReason).toBe("stop");

			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				fetch,
				sessionId,
				providerSessionState,
				preferWebsockets: false,
				remoteSystemPrompt: ["mismatched prompt"],
			});

			expect(requests).toHaveLength(2);
			expect(requests[0]!.url).toBe("https://proxy.example/openai/responses");
			expect(requests[1]!.url).toBe("https://proxy.example/openai/responses");
			expect(requests[1]!.body.instructions).toBe("live non-v1 prompt");
			expect(requests[1]!.body.prompt_cache_key).toBe(sessionId);
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
		}
	});

	test("Codex V2 compaction refuses SSE replay on post-send WS drop when images are present, but replays text-only", async () => {
		let wsMessages = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, srv) {
				if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
					return srv.upgrade(request) ? undefined : new Response("no upgrade", { status: 400 });
				}
				return compactionSse("enc-codex-sse-replayed");
			},
			websocket: {
				message(socket) {
					wsMessages++;
					socket.close(1006, "mid-stream drop");
				},
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		try {
			const model = makeModel("openai-codex-responses", {
				id: "gpt-6-luna",
				provider: "openai-codex",
				baseUrl: `${server.url.origin}/backend-api`,
				preferWebsockets: true,
				remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
			});

			// 1. With an image in history: post-send WS drop must reject without SSE replay.
			const imageFetch = recordFetch(() => compactionSse("should-not-replay"));
			const imageReq = buildCompactionV2Request(
				model,
				{
					model: model.id,
					instructions: "sys",
					input: [
						{
							type: "function_call_output",
							call_id: "c1",
							output: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }],
						},
					],
				},
				{ sessionId: "codex-ws-postsend-images" },
			);
			await expect(
				requestCompactionV2Streaming(model, "test-key", imageReq, undefined, {
					fetch: imageFetch.fetch,
					preferWebsockets: true,
					providerSessionState,
					isolateCompactionTransport: true,
					codexCompaction: TEST_CODEX_COMPACTION,
				}),
			).rejects.toThrow();
			expect(wsMessages).toBe(1);
			expect(imageFetch.requests).toHaveLength(0);

			// 2. Text-only history: post-send WS drop replays cleanly over SSE.
			const textFetch = recordFetch(() => compactionSse("enc-codex-text-replayed"));
			const textReq = buildCompactionV2Request(
				model,
				{ model: model.id, instructions: "sys", input: [{ role: "user", content: "hi" }] },
				{ sessionId: "codex-ws-postsend-text" },
			);
			const replayed = await requestCompactionV2Streaming(model, "test-key", textReq, undefined, {
				fetch: textFetch.fetch,
				preferWebsockets: true,
				providerSessionState,
				isolateCompactionTransport: true,
				codexCompaction: TEST_CODEX_COMPACTION,
			});
			expect(wsMessages).toBe(2);
			expect(textFetch.requests).toHaveLength(1);
			expect(replayed.compactionItem).toEqual({ type: "compaction", encrypted_content: "enc-codex-text-replayed" });
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
			await server.stop(true);
		}
	});

	test("local summarization fallback under isolateCompactionTransport passes cursorRole=fork and preferWebsockets=false", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "local-fallback-isolated";
		const observedOptions: Array<{ cursorRole?: string; preferWebsockets?: boolean }> = [];
		const model = makeModel("openai-responses", {
			id: "gpt-6-luna",
			baseUrl: "https://responses.example/v1",
			preferWebsockets: true,
			remoteCompaction: { enabled: false },
		});
		const messages = [{ role: "user" as const, content: "summarize me", timestamp: 1 }];
		try {
			await compact(
				v2Preparation({
					messagesToSummarize: messages,
					settings: { enabled: true, keepRecentTokens: 20000, remoteEnabled: false },
				}),
				model,
				"test-key",
				undefined,
				undefined,
				{
					sessionId,
					providerSessionState,
					preferWebsockets: true,
					isolateCompactionTransport: true,
					completeImpl: async (_m, _ctx, opts) => {
						observedOptions.push({ cursorRole: opts?.cursorRole, preferWebsockets: opts?.preferWebsockets });
						return {
							role: "assistant",
							content: [{ type: "text", text: "## Goal\nDone" }],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: {
								input: 10,
								output: 5,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 15,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: Date.now(),
						};
					},
				},
			);
			expect(observedOptions.length).toBeGreaterThanOrEqual(1);
			for (const call of observedOptions) {
				expect(call.cursorRole).toBe("fork");
				expect(call.preferWebsockets).toBe(false);
			}
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
		}
	});

	test("forced-tool main turn does not clobber full-roster liveRoot and uppercase baseUrl still matches", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "forced-tool-and-url-norm";
		const { fetch, requests } = recordFetch();
		const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
		const model = makeModel("openai-responses", {
			id: "gpt-6-luna",
			baseUrl: "https://RESPONSES.EXAMPLE/v1",
			preferWebsockets: false,
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
		});
		const fullTools = [
			{ name: "read", description: "read", parameters: { type: "object", properties: {} } as never },
			{ name: "bash", description: "bash", parameters: { type: "object", properties: {} } as never },
		];
		try {
			// Turn 1: full tool roster commits liveRoot.
			await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live prompt"], messages, tools: fullTools },
					{
						apiKey: "test-key",
						fetch,
						sessionId,
						providerSessionState,
						preferWebsockets: false,
						cursorRole: "main",
					},
				)
				.result();

			// Turn 2: forced-tool main turn narrows tools via tool_choice — must not overwrite liveRoot.
			await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live prompt"], messages, tools: [fullTools[1]!] },
					{
						apiKey: "test-key",
						fetch,
						sessionId,
						providerSessionState,
						preferWebsockets: false,
						cursorRole: "main",
						onPayload: payload => ({
							...(payload as Record<string, unknown>),
							tool_choice: { type: "function", name: "bash" },
						}),
					},
				)
				.result();

			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				fetch,
				sessionId,
				providerSessionState,
				preferWebsockets: false,
				remoteSystemPrompt: ["mismatched prompt"],
			});

			const v2 = requests.at(-1)!.body;
			expect((v2.input as Array<{ type?: string }>).at(-1)?.type).toBe("compaction_trigger");
			expect(v2.instructions).toBe("live prompt");
			expect((v2.tools as Array<{ name: string }>).map(t => t.name)).toEqual(["read", "bash"]);

			// Policy gate (#16988): explicit remotePromptCacheKey: undefined must not substitute promptCacheKey;
			// it stays session-scoped via sessionId instead.
			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				fetch,
				sessionId,
				promptCacheKey: "parent:task",
				remotePromptCacheKey: undefined,
				providerSessionState,
				preferWebsockets: false,
				remoteSystemPrompt: ["mismatched prompt"],
			});
			const v2SessionScoped = requests.at(-1)!.body;
			expect((v2SessionScoped.input as Array<{ type?: string }>).at(-1)?.type).toBe("compaction_trigger");
			expect(v2SessionScoped.instructions).toBe("live prompt");
			expect(v2SessionScoped.prompt_cache_key).toBe(sessionId);

			// Failed turn (HTTP 400) must not overwrite the previously accepted liveRoot.
			const failedTurn = await ai
				.streamSimple(
					model,
					{ systemPrompt: ["rejected prompt"], messages, tools: fullTools },
					{
						apiKey: "test-key",
						fetch: async () => new Response('{"error":{"message":"bad request"}}', { status: 400 }),
						sessionId,
						providerSessionState,
						preferWebsockets: false,
						cursorRole: "main",
					},
				)
				.result();
			expect(failedTurn.stopReason).toBe("error");

			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				fetch,
				sessionId,
				providerSessionState,
				preferWebsockets: false,
				remoteSystemPrompt: ["mismatched prompt"],
			});
			const v2AfterFailure = requests.at(-1)!.body;
			expect((v2AfterFailure.input as Array<{ type?: string }>).at(-1)?.type).toBe("compaction_trigger");
			expect(v2AfterFailure.instructions).toBe("live prompt");
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
		}
	});

	test("fork cursor on shared sessionId with preferWebsockets=false does not clobber live websocket transport", async () => {
		const wsFrames: Array<{ socketIndex: number; body: Record<string, unknown> }> = [];
		const httpRequests: Array<{ body: Record<string, unknown> }> = [];
		let socketCount = 0;
		const server = Bun.serve<{ index: number }>({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request, srv) {
				if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
					const index = socketCount++;
					return srv.upgrade(request, { data: { index } }) ? undefined : new Response("no", { status: 400 });
				}
				const body = (await request.json()) as Record<string, unknown>;
				httpRequests.push({ body });
				const forkItem = {
					type: "message",
					id: "msg_fork",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "fork ok" }],
				};
				return new Response(
					`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: forkItem })}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "http_fork", status: "completed", output: [forkItem] } })}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
			websocket: {
				message(socket, message) {
					const body = JSON.parse(String(message)) as Record<string, unknown>;
					const { index } = socket.data;
					wsFrames.push({ socketIndex: index, body });
					const isCompaction =
						Array.isArray(body.input) &&
						body.input.some(item => isRecord(item) && item.type === "compaction_trigger");
					if (isCompaction) {
						socket.send(
							JSON.stringify({
								type: "response.output_item.done",
								output_index: 0,
								item: { type: "compaction", encrypted_content: "enc-fork-safe" },
							}),
						);
						socket.send(
							JSON.stringify({
								type: "response.completed",
								response: {
									id: "resp_comp",
									status: "completed",
									output: [{ type: "compaction", encrypted_content: "enc-fork-safe" }],
								},
							}),
						);
						return;
					}
					socket.send(
						JSON.stringify({
							type: "response.output_item.done",
							output_index: 0,
							item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "live ok" }] },
						}),
					);
					socket.send(
						JSON.stringify({
							type: "response.completed",
							response: {
								id: `resp_live_${wsFrames.length}`,
								status: "completed",
								output: [
									{ type: "message", role: "assistant", content: [{ type: "output_text", text: "live ok" }] },
								],
							},
						}),
					);
				},
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "fork-sse-does-not-clobber-ws";
		const model = makeModel("openai-responses", {
			id: "gpt-6-luna",
			baseUrl: `${server.url.origin}/v1`,
			preferWebsockets: true,
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
		});
		const messages = [{ role: "user" as const, content: "hello ws", timestamp: 1 }];
		try {
			// Turn 1: main turn over WS retains socket 0 and records activeTransport="websocket".
			await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live ws prompt"], messages },
					{ apiKey: "test-key", sessionId, providerSessionState, preferWebsockets: true, cursorRole: "main" },
				)
				.result();

			// Fork turn sharing the same sessionId over HTTP/SSE must NOT flip activeTransport to "sse".
			await ai
				.streamSimple(
					model,
					{ systemPrompt: ["fork prompt"], messages },
					{ apiKey: "test-key", sessionId, providerSessionState, preferWebsockets: false, cursorRole: "fork" },
				)
				.result();
			expect(httpRequests).toHaveLength(1);

			// Subsequent V2 compaction must still use WebSocket (isolated socket 1) and inherit "live ws prompt".
			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				sessionId,
				providerSessionState,
				preferWebsockets: true,
				remoteSystemPrompt: ["mismatched prompt"],
			});

			expect(httpRequests).toHaveLength(1);
			expect(wsFrames).toHaveLength(2);
			expect(wsFrames[0]?.body.prompt_cache_key).toBe(sessionId);
			expect(wsFrames[1]?.socketIndex).toBe(1);
			expect(wsFrames[1]?.body.instructions).toBe("live ws prompt");
			expect(wsFrames[1]?.body.prompt_cache_key).toBe(sessionId);

			// A multi-turn side session (cursorRole: "fork" on its OWN sideSessionId) still pools & reuses its own WS.
			const sideSessionId = `${sessionId}:side:conversation:topic-1`;
			await ai
				.streamSimple(
					model,
					{ systemPrompt: ["side prompt"], messages },
					{
						apiKey: "test-key",
						sessionId: sideSessionId,
						parentSessionId: sessionId,
						providerSessionState,
						preferWebsockets: true,
						cursorRole: "fork",
					},
				)
				.result();
			await ai
				.streamSimple(
					model,
					{ systemPrompt: ["side prompt"], messages },
					{
						apiKey: "test-key",
						sessionId: sideSessionId,
						parentSessionId: sessionId,
						providerSessionState,
						preferWebsockets: true,
						cursorRole: "fork",
					},
				)
				.result();
			expect(wsFrames).toHaveLength(4);
			expect(wsFrames[2]?.socketIndex).toBe(2);
			expect(wsFrames[3]?.socketIndex).toBe(2);
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
			await server.stop(true);
		}
	});

	test("live openai-responses WS 426 fallback makes subsequent V2 compaction inherit SSE and live root", async () => {
		let wsUpgrades = 0;
		const httpRequests: Array<Record<string, unknown>> = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
					wsUpgrades++;
					return new Response("Upgrade Required", { status: 426 });
				}
				const body = (await request.json()) as Record<string, unknown>;
				httpRequests.push(body);
				const isCompaction =
					Array.isArray(body.input) &&
					body.input.some(item => isRecord(item) && item.type === "compaction_trigger");
				if (isCompaction) {
					return new Response(
						`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "compaction", encrypted_content: "enc-after-426" } })}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "c1", status: "completed", output: [{ type: "compaction", encrypted_content: "enc-after-426" }] } })}\n\n`,
						{ headers: { "content-type": "text/event-stream" } },
					);
				}
				const liveItem = {
					type: "message",
					id: "msg_live",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "ok" }],
				};
				return new Response(
					`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: liveItem })}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "l1", status: "completed", output: [liveItem] } })}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "live-426-then-compact";
		const model = makeModel("openai-responses", {
			id: "gpt-6-luna",
			baseUrl: `${server.url.origin}/v1`,
			preferWebsockets: true,
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
		});
		const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
		try {
			await ai
				.streamSimple(
					model,
					{ systemPrompt: ["live fallback prompt"], messages },
					{ apiKey: "test-key", sessionId, providerSessionState, preferWebsockets: true, cursorRole: "main" },
				)
				.result();
			expect(wsUpgrades).toBe(1);
			expect(httpRequests).toHaveLength(1);

			await compact(v2Preparation({ messagesToSummarize: messages }), model, "test-key", undefined, undefined, {
				sessionId,
				providerSessionState,
				preferWebsockets: true,
				remoteSystemPrompt: ["mismatched prompt"],
			});
			// Compaction inherited sticky SSE (no second WS upgrade attempt) AND live root.
			expect(wsUpgrades).toBe(1);
			expect(httpRequests).toHaveLength(2);
			expect(httpRequests[1]?.instructions).toBe("live fallback prompt");
		} finally {
			for (const state of providerSessionState.values()) state.close?.();
			await server.stop(true);
		}
	});

	test("sends the Azure normal-turn prefix in V2 compaction", async () => {
		const model = makeModel("azure-openai-responses", {
			provider: "azure-openai",
			baseUrl: "https://example-resource.openai.azure.com/openai/v1",
			remoteCompaction: V2_ON,
		});
		const systemPrompt = ["base instructions", "workspace instructions"];
		const callId = "call_read_1|fc_read_1";
		const messages = [
			{ role: "user" as const, content: "Start the turn", timestamp: 1 },
			assistantMsg(
				[
					{ type: "text", text: "Reading it." },
					{ type: "toolCall", id: callId, name: "read", arguments: { path: "/tmp/x" } },
				],
				{ api: model.api, provider: model.provider, model: model.id, timestamp: 2 },
			),
			toolResultMsg(callId, [{ type: "text", text: "file body" }], { timestamp: 3 }),
			{ role: "user" as const, content: "Continue", timestamp: 4 },
		];
		const { fetch, requests } = recordFetch((_url, attempt) =>
			attempt === 1 ? sseResponse(assistantTextEvents("ack", "main")) : compactionSse(),
		);

		const response = await ai
			.streamSimple(model, { systemPrompt, messages }, { apiKey: "azure-key", fetch })
			.result();
		expect(response.stopReason).toBe("stop");
		await compact(v2Preparation({ messagesToSummarize: messages }), model, "azure-key", undefined, undefined, {
			fetch,
			remoteSystemPrompt: systemPrompt,
		});

		expect(requests).toHaveLength(2);
		const [{ body: main }, { body: v2 }] = requests;
		expect(main.input).toContainEqual(expect.objectContaining({ role: "assistant", status: "completed" }));
		expect(v2.input?.at(-1)).toEqual({ type: "compaction_trigger" });
		expect(JSON.stringify(v2.input?.slice(0, main.input?.length))).toBe(JSON.stringify(main.input));
	});

	test("omits reasoning from Responses V2 compaction when thinking is Off", async () => {
		const { fetch, requests } = recordFetch();

		await runCompact(v2Preparation(), v2Model(), { fetch, thinkingLevel: ThinkingLevel.Off });

		expect(requests).toHaveLength(1);
		expect(requests[0]!.body.reasoning).toBeUndefined();
		expect(requests[0]!.body.include).toBeUndefined();
	});

	test("posts a compaction_trigger Responses stream and installs Codex-style replacement history", async () => {
		const userItem = userInput();
		const compactionItem = { type: "compaction", encrypted_content: "enc_123" };
		const assistantItem = { type: "message", role: "assistant", content: [{ type: "output_text", text: "ignored" }] };
		const model = v2Model({
			remoteCompaction: { ...V2_ON, v2Endpoint: "https://compact.example/v1/responses", model: "gpt-5-compact" },
		});
		const cache = { sessionId: "session-1", promptCacheKey: "cache-1" };
		const request = buildCompactionV2Request(
			model,
			turnBody(
				model,
				[
					{ type: "message", role: "developer", content: [{ type: "input_text", text: "dev" }] },
					userInput("<environment_context>\nrepo"),
					userItem,
					assistantItem,
				],
				"instructions",
				cache,
			),
			cache,
		);
		const usage = {
			input_tokens: 123,
			output_tokens: 4,
			total_tokens: 127,
			input_tokens_details: { cached_tokens: 7 },
			output_tokens_details: { reasoning_tokens: 1 },
		};
		const { fetch, requests } = recordFetch(() =>
			sseResponse([
				{ type: "response.output_item.done", output_index: 0, item: assistantItem },
				...compactionEvents(compactionItem, usage),
			]),
		);

		expect(shouldUseCompactionV2Streaming(model)).toBe(true);
		const result = await requestCompactionV2Streaming(model, "test-key", request, undefined, { fetch });

		const [{ url, headers, body }] = requests;
		expect(url).toBe("https://compact.example/v1/responses");
		expect(headerValues(headers, "session-id", "x-client-request-id", "session_id", "x-codex-beta-features")).toEqual(
			{
				"session-id": "session-1",
				"x-client-request-id": "session-1",
				session_id: null,
				"x-codex-beta-features": null,
			},
		);
		expect(body).toMatchObject({ model: "gpt-5-compact", prompt_cache_key: "cache-1" });
		expect(body.input?.at(-1)).toEqual({ type: "compaction_trigger" });
		expect(result).toMatchObject({
			replacementHistory: [userItem, compactionItem],
			usedTokens: 123,
			usage: { cachedInputTokens: 7, reasoningOutputTokens: 1 },
		});
	});

	// The affinity decision resolves against the id actually sent (the override
	// beats both the active id and a stale requestModelId) on the lane it is sent to.
	test.each<[string, Partial<ModelSpec<Api>>, string | undefined, string]>([
		["shares the Go sibling cache-affinity key", { id: "muse-spark-1.2-contributor" }, "parent:task", "parent:task"],
		["keeps the child id without an explicit cache key", { id: "muse-spark-1.2-contributor" }, undefined, "child-1"],
		// deepseek-v4-pro is opted for shared caching only on its NATIVE openai-completions lane.
		[
			"keeps the child id when a native Completions model compacts on an overridden Responses endpoint",
			{ id: "deepseek-v4-pro", api: "openai-completions", remoteCompaction: { api: "openai-responses" } },
			"parent:task",
			"child-1",
		],
		[
			"keeps the child id when the remote compaction model override is unverified",
			{
				id: "muse-spark-1.3-contributor",
				requestModelId: "muse-spark-1.2-contributor",
				remoteCompaction: { model: "muse-spark-1.3" },
			},
			"parent:task",
			"child-1",
		],
		[
			"shares the family key when the remote compaction model override is opted in",
			{
				id: "muse-spark-1.3",
				requestModelId: "muse-spark-1.2",
				remoteCompaction: { model: "muse-spark-1.3-contributor" },
			},
			"parent:task",
			"parent:task",
		],
		// A custom provider declaring `providerType: "opencode-go"` resolves catalog rules through the backend type.
		[
			"resolves the family key for a custom Go backend through its override",
			{
				provider: "team-go",
				providerType: "opencode-go",
				id: "muse-spark-1.3",
				baseUrl: "https://team-go.example/v1",
				remoteCompaction: { model: "muse-spark-1.3-contributor" },
			},
			"parent:task",
			"parent:task",
		],
		// The alias's own policy resolves through its verified requestModelId;
		// compaction sends the unverified alias itself and drops requestModelId.
		[
			"keeps the child id when a Go alias compacts under its own unverified id",
			{
				id: "review-memo-compact-alias",
				requestModelId: "gpt-6-luna",
				remoteCompaction: { model: "review-memo-compact-alias" },
			},
			"parent:task",
			"child-1",
		],
	])("%s", async (_name, spec, key, header) => {
		const model = makeModel<Api>(spec.api ?? "openai-responses", {
			...GO,
			...spec,
			remoteCompaction: { ...V2_ON, ...spec.remoteCompaction },
		});
		// The primary session's policy lookup primes the catalog memo before compaction runs.
		resolveCatalogPolicy(model);
		const { fetch, requests } = recordFetch();

		await requestCompactionV2Streaming(
			model,
			"test-key",
			v2Request(model, { sessionId: "child-1", promptCacheKey: key }),
			undefined,
			{ fetch },
		);

		expect(requests.map(request => request.headers.get("x-opencode-session"))).toEqual([header]);
		expect(requests[0]?.url.endsWith("/responses")).toBe(true);
		expect(requests[0]?.body.model).toBe(spec.remoteCompaction?.model ?? spec.id);
	});

	test.each<[string, () => Response | Promise<Response>]>([
		...["The socket connection was closed unexpectedly", "socket connection closed unexpectedly"].map(
			message => [message, () => Promise.reject(new Error(message))] as [string, () => Promise<Response>],
		),
		["HTTP 500", () => new Response("try again", { status: 500, statusText: "Internal Server Error" })],
	])("retries a transient V2 failure with a fresh attempt: %s", async (_name, fail) => {
		const model = v2Model();
		const { fetch, requests } = recordFetch((_url, attempt) => (attempt === 1 ? fail() : compactionSse("enc_123")));

		const result = await requestCompactionV2Streaming(model, "test-key", v2Request(model), undefined, {
			fetch,
			retryWait: async () => {},
		});

		expect(requests).toHaveLength(2);
		expect(result.compactionItem).toEqual({ type: "compaction", encrypted_content: "enc_123" });
	});

	test("does not select Codex's unsupported V1 compact endpoint by default or without explicit opt-in", () => {
		expect(shouldUseOpenAiRemoteCompaction(v2Model({ provider: "openai-codex" }))).toBe(false);
		const customCodex = makeModel("openai-codex-responses", {
			provider: "custom-provider",
			baseUrl: "https://compact.example/v1",
			remoteCompaction: {
				api: "openai-codex-responses",
				endpoint: "https://compact.example/v1/responses/compact",
			},
		});
		expect(shouldUseOpenAiRemoteCompaction(customCodex)).toBe(false);
	});

	test("negotiates Codex V2 compaction for an explicit Responses endpoint", async () => {
		const model = makeModel<Api>("openai-responses", {
			id: "gpt-6.2-sol",
			baseUrl: "https://responses.example/v1",
			remoteCompaction: {
				...V2_ON,
				api: "openai-codex-responses",
				v2Endpoint: "https://compact.example/v1/responses",
			},
		});
		const { fetch, requests } = recordFetch();

		const promptCacheKey = "codex-override-thread";
		const request = v2Request(model, { promptCacheKey });
		await requestCompactionV2Streaming(model, CODEX_RESIDENCY_TOKEN, request, undefined, { fetch });

		const [{ headers, body }] = requests;
		expect(headers.get("x-codex-beta-features")).toBe("remote_compaction_v2");
		expect(headers.get("x-openai-internal-codex-residency")).toBe("us");
		expect(body.client_metadata?.["x-codex-installation-id"]).toBe(TEST_INSTALLATION_ID);
		expect(body.input?.[0]).toEqual({
			id: `msg_${Bun.randomUUIDv5("instructions", Bun.randomUUIDv5(promptCacheKey, "oid"))}`,
			type: "message",
			role: "developer",
			content: [{ type: "input_text", text: "instructions" }],
			internal_chat_message_metadata_passthrough: { content_item_kinds: ["model.base_instructions"] },
		});
	});

	test.each([
		[
			"preserves auth_unavailable from a V2 HTTP failure",
			() =>
				Response.json(
					{ error: { type: "auth_unavailable", message: "no auth available for codex" } },
					{ status: 503, statusText: "Service Unavailable" },
				),
			503,
			"V2 remote compaction failed",
			AIError.Flag.AuthFailed,
		],
		[
			"surfaces a standalone error event as a terminal failure",
			() =>
				sseResponse([
					{
						type: "error",
						status: 400,
						error: {
							message: "Your input exceeds the context window of this model.",
							type: "invalid_request_error",
							code: "context_too_large",
						},
					},
				]),
			400,
			"context_too_large",
			AIError.Flag.ContextOverflow,
		],
	] as const)("%s without retrying", async (_name, respond, status, messagePart, flag) => {
		const model = v2Model();
		const { fetch, requests } = recordFetch(respond);

		const error = await requestCompactionV2Streaming(model, "test-key", v2Request(model), undefined, {
			fetch,
			retryWait: async () => {},
		}).catch(cause => cause);

		expect(requests).toHaveLength(1);
		expect(error).toBeInstanceOf(AIError.ProviderHttpError);
		expect(error).toMatchObject({ status });
		expect(error.message).toContain(messagePart);
		expect(AIError.is(AIError.classify(error), flag)).toBe(true);
	});
});

describe("Responses Lite remote compaction", () => {
	const MID_TURN = { ...TEST_CODEX_COMPACTION, phase: "mid_turn" as const };
	const LOCAL_ONLY = { remoteEnabled: false, remoteStreamingV2Enabled: false };
	// Lite is a session transport choice: normal turns and compaction both read it here.
	let previousLite: string | undefined;
	beforeEach(() => {
		previousLite = Bun.env.PI_CODEX_RESPONSES_LITE;
		Bun.env.PI_CODEX_RESPONSES_LITE = "1";
	});
	afterEach(() => {
		if (previousLite === undefined) delete Bun.env.PI_CODEX_RESPONSES_LITE;
		else Bun.env.PI_CODEX_RESPONSES_LITE = previousLite;
	});

	function makeCodexLiteModel(
		overrides: Partial<ModelSpec<"openai-codex-responses">> = {},
	): Model<"openai-codex-responses"> {
		return makeModel("openai-codex-responses", {
			id: "gpt-5.6-terra",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.example/backend-api",
			preferWebsockets: false,
			input: ["text", "image"],
			contextWindow: 372000,
			useResponsesLite: true,
			remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
			...overrides,
		});
	}

	function liteRequest(model: Model, sessionId?: string) {
		return buildCompactionV2Request(model, turnBody(model, INPUT, "compact instructions", { sessionId }), {
			sessionId,
		});
	}

	function expectCompactionTurn(value: unknown, implementation: string): Record<string, unknown> {
		const metadata: unknown = JSON.parse(String(value));
		if (!isRecord(metadata)) throw new Error("expected Codex turn metadata object");
		expect(metadata).toMatchObject({
			request_kind: "compaction",
			compaction: {
				trigger: "auto",
				reason: "context_limit",
				implementation,
				phase: "pre_turn",
				strategy: "memento",
			},
		});
		return metadata;
	}

	/** Runs a primary streamed turn, as the session does before compacting. */
	function startTurn(model: Model, options: SimpleStreamOptions) {
		const messages: UserMessage[] = [{ role: "user", content: "Start the turn", timestamp: Date.now() }];
		return ai.streamSimple(model, { systemPrompt: ["You are a helpful assistant."], messages }, options).result();
	}

	test("V1 and V2 compaction send the lite header, input-item instructions, and classified turn metadata", async () => {
		const model = makeCodexLiteModel();
		const sessionId = "codex-compaction-session";
		const { fetch, requests } = recordFetch();
		const options = { fetch, providerSessionState: new Map(), codexCompaction: TEST_CODEX_COMPACTION };

		await requestOpenAiRemoteCompaction(model, CODEX_RESIDENCY_TOKEN, INPUT, "compact instructions", undefined, {
			...options,
			sessionId,
		});
		expect(shouldUseCompactionV2Streaming(model)).toBe(true);
		await requestCompactionV2Streaming(
			model,
			CODEX_RESIDENCY_TOKEN,
			liteRequest(model, sessionId),
			undefined,
			options,
		);

		expect(requests).toHaveLength(2);
		for (const { headers, body } of requests) {
			expect(
				headerValues(headers, "x-openai-internal-codex-responses-lite", "x-openai-internal-codex-residency"),
			).toEqual({
				"x-openai-internal-codex-responses-lite": "true",
				"x-openai-internal-codex-residency": "us",
			});
			expect(body).toMatchObject({ reasoning: { context: "all_turns" }, include: ["reasoning.encrypted_content"] });
			expect(body.instructions).toBeUndefined();
			expect(body.input?.slice(0, 2)).toMatchObject([
				{ type: "additional_tools", role: "developer", tools: [] },
				{
					type: "message",
					role: "developer",
					content: [{ type: "input_text", text: "compact instructions" }],
					internal_chat_message_metadata_passthrough: { content_item_kinds: ["model.base_instructions"] },
				},
			]);
		}
		const [v1, v2] = requests;
		expect(v1.body.client_metadata).toBeUndefined();
		expect(headerValues(v1.headers, "x-codex-installation-id", "session-id")).toEqual({
			"x-codex-installation-id": TEST_INSTALLATION_ID,
			"session-id": sessionId,
		});
		expectCompactionTurn(v1.headers.get("x-codex-turn-metadata"), "responses_compact");

		expect(v2.headers.get("x-codex-installation-id")).toBeNull();
		expect(v2.body.client_metadata).toMatchObject({
			"x-codex-installation-id": TEST_INSTALLATION_ID,
			session_id: v2.headers.get("session-id"),
			thread_id: v2.headers.get("thread-id"),
		});
		expectCompactionTurn(v2.body.client_metadata?.["x-codex-turn-metadata"], "responses_compaction_v2");
		expect(v2.body.input?.at(-1)).toEqual({ type: "compaction_trigger" });
	});

	test("V1 and V2 compaction of a fork route to the inherited cache session but keep the fork's identity", async () => {
		const model = makeCodexLiteModel();
		const sessionId = "fork-session";
		const cacheAffinitySessionId = "parent-session";
		const { fetch, requests } = recordFetch();
		const options = { fetch, providerSessionState: new Map(), codexCompaction: TEST_CODEX_COMPACTION };

		await requestOpenAiRemoteCompaction(model, CODEX_RESIDENCY_TOKEN, INPUT, "compact instructions", undefined, {
			...options,
			sessionId,
			cacheAffinitySessionId,
		});
		const request = { ...liteRequest(model, sessionId), cacheAffinitySessionId };
		await requestCompactionV2Streaming(model, CODEX_RESIDENCY_TOKEN, request, undefined, options);

		expect(requests.map(({ headers }) => headers.get("session-id"))).toEqual(["parent-session", "parent-session"]);
		expect(requests[1].body.client_metadata).toMatchObject({ session_id: sessionId });
	});

	test.each([false, true])(
		"V2 compaction matches the normal turn's shape on a Lite-flagged model (Lite session: %s)",
		async responsesLite => {
			Bun.env.PI_CODEX_RESPONSES_LITE = responsesLite ? "1" : "0";
			const model = makeCodexLiteModel();
			const systemPrompt = ["base instructions", "workspace instructions"];
			const sessionId = "codex-cache-session";
			const messages: UserMessage[] = [
				{ role: "user", content: "first user request", timestamp: 1 },
				{ role: "user", content: "second user request", timestamp: 2 },
			];
			const normalBody = await buildTransformedCodexRequestBody(
				model,
				{ systemPrompt, messages },
				{ sessionId, forceReasoningOff: true },
			);
			const { fetch, requests } = recordFetch();

			await compact(
				v2Preparation({ messagesToSummarize: [messages[0]], recentMessages: [messages[1]] }),
				model,
				CODEX_RESIDENCY_TOKEN,
				undefined,
				undefined,
				{ fetch, remoteSystemPrompt: systemPrompt, sessionId, thinkingLevel: ThinkingLevel.Off },
			);

			const { body, headers } = requests[0]!;
			expect(headers.get("x-openai-internal-codex-responses-lite")).toBe(responsesLite ? "true" : null);
			expect(JSON.stringify(body.input?.slice(0, -1))).toBe(JSON.stringify(normalBody.input));
			expect(body.tools).toEqual(normalBody.tools);
			expect(body.instructions).toEqual(normalBody.instructions);
			expect(body.reasoning).toEqual(normalBody.reasoning);
			expect(body.reasoning?.effort).toBe("none");
		},
	);

	test("V2 compaction replays native Codex calls with a normal turn's statuses", async () => {
		Bun.env.PI_CODEX_RESPONSES_LITE = "0";
		const model = makeCodexLiteModel();
		const systemPrompt = ["base instructions"];
		const sessionId = "codex-status-session";
		const callId = "call_status|fc_status";
		const items = [
			{ type: "reasoning", id: "rs_status", summary: [], encrypted_content: "enc_status" },
			{
				type: "function_call",
				id: "fc_status",
				call_id: "call_status",
				name: "read",
				arguments: "{}",
				status: "completed",
			},
		];
		const turn = assistantMsg([{ type: "toolCall", id: callId, name: "read", arguments: {} }], {
			api: model.api,
			provider: model.provider,
			model: model.id,
			providerPayload: { type: "openaiResponsesHistory", provider: model.provider, dt: true, items },
		});
		const messages: Array<UserMessage | AssistantMessage | ToolResultMessage> = [
			{ role: "user", content: "first user request", timestamp: 1 },
			turn,
			toolResultMsg(callId, [{ type: "text", text: "result" }]),
			{ role: "user", content: "second user request", timestamp: 2 },
		];
		const normalBody = await buildTransformedCodexRequestBody(
			model,
			{ systemPrompt, messages },
			{ sessionId, forceReasoningOff: true },
		);
		const { fetch, requests } = recordFetch();

		await compact(
			v2Preparation({ messagesToSummarize: messages.slice(0, 3), recentMessages: messages.slice(3) }),
			model,
			CODEX_RESIDENCY_TOKEN,
			undefined,
			undefined,
			{ fetch, remoteSystemPrompt: systemPrompt, sessionId, thinkingLevel: ThinkingLevel.Off },
		);

		const { body } = requests[0]!;
		expect(body.input).toContainEqual(expect.objectContaining({ type: "function_call", status: "completed" }));
		expect(JSON.stringify(body.input?.slice(0, -1))).toBe(JSON.stringify(normalBody.input));
	});

	test("V2 compaction sends the normal turn's text verbosity so the cached prefix matches", async () => {
		Bun.env.PI_CODEX_RESPONSES_LITE = "0";
		const model = makeCodexLiteModel();
		const systemPrompt = ["base instructions"];
		const sessionId = "codex-verbosity-session";
		const messages: UserMessage[] = [{ role: "user", content: "first user request", timestamp: 1 }];
		const normalBody = await buildTransformedCodexRequestBody(
			model,
			{ systemPrompt, messages },
			{ sessionId, forceReasoningOff: true, textVerbosity: "low" },
		);
		const { fetch, requests } = recordFetch();

		await compact(
			v2Preparation({ messagesToSummarize: messages }),
			model,
			CODEX_RESIDENCY_TOKEN,
			undefined,
			undefined,
			{
				fetch,
				remoteSystemPrompt: systemPrompt,
				sessionId,
				thinkingLevel: ThinkingLevel.Off,
				textVerbosity: "low",
			},
		);

		expect(normalBody.text).toMatchObject({ verbosity: "low" });
		expect(requests[0]!.body.text).toEqual(normalBody.text);
	});

	test("V2 compaction replays a mid-session effort change and leaves the session's controls alone", async () => {
		Bun.env.PI_CODEX_RESPONSES_LITE = "0";
		const model = makeCodexLiteModel({ id: "gpt-6-astra" });
		const systemPrompt = ["base instructions"];
		const live = { sessionId: "codex-effort-session", providerSessionState: new Map<string, ProviderSessionState>() };
		const turn = (messages: UserMessage[], reasoning: "low" | "high") =>
			buildTransformedCodexRequestBody(model, { systemPrompt, messages }, { ...live, reasoning });
		const users = ["one", "two", "three"].map((content, i): UserMessage => ({
			role: "user",
			content,
			timestamp: i + 1,
		}));
		const effortItems = (input: unknown[] | undefined) =>
			(input ?? []).filter(item => isRecord(item) && item.type === "configuration_update");

		await turn(users.slice(0, 1), "low");
		const switched = await turn(users.slice(0, 2), "high");
		const { fetch, requests } = recordFetch();
		await compact(
			v2Preparation({ messagesToSummarize: users.slice(0, 2) }),
			model,
			CODEX_RESIDENCY_TOKEN,
			undefined,
			undefined,
			{
				fetch,
				remoteSystemPrompt: systemPrompt,
				...live,
				codexCompaction: TEST_CODEX_COMPACTION,
				// Compaction's own effort differs from the session's: it must not become a recorded change.
				thinkingLevel: ThinkingLevel.Medium,
			},
		);
		const next = await turn(users, "high");

		const { body } = requests[0]!;
		expect(effortItems(switched.input)).toEqual([{ type: "configuration_update", reasoning: { effort: "high" } }]);
		expect(body.reasoning?.effort).toBe(switched.reasoning?.effort);
		expect(JSON.stringify(body.input?.slice(0, switched.input?.length))).toBe(JSON.stringify(switched.input));
		expect(effortItems(next.input)).toEqual(effortItems(switched.input));
	});

	test("Responses V2 compaction replays a mid-session effort change", async () => {
		const model = v2Model({ id: "gpt-6-astra" });
		const systemPrompt = ["base instructions"];
		const providerSessionState = new Map<string, ProviderSessionState>();
		const options = { sessionId: "responses-effort-session", promptCacheKey: "responses-effort-session" };
		const state = getOpenAIResponsesProviderSessionState(model, providerSessionState);
		const users = ["one", "two"].map((content, i): UserMessage => ({ role: "user", content, timestamp: i + 1 }));
		buildParams(model, { systemPrompt, messages: users.slice(0, 1) }, { ...options, reasoning: "low" }, state);
		const { params: switched } = buildParams(
			model,
			{ systemPrompt, messages: users },
			{ ...options, reasoning: "high" },
			state,
		);
		const { fetch, requests } = recordFetch();

		await runCompact(v2Preparation({ messagesToSummarize: users }), model, {
			fetch,
			remoteSystemPrompt: systemPrompt,
			sessionId: options.sessionId,
			promptCacheKey: options.promptCacheKey,
			providerSessionState,
			thinkingLevel: ThinkingLevel.High,
		});

		const { body } = requests[0]!;
		expect(switched.input).toContainEqual({ type: "configuration_update", reasoning: { effort: "high" } });
		expect(body.reasoning?.effort).toBe(switched.reasoning?.effort);
		expect(body.input).toContainEqual({ type: "configuration_update", reasoning: { effort: "high" } });
	});

	test("V2 compaction rides the live Lite WebSocket in the turn's shape and resets its append baseline", async () => {
		const respond: CodexSocketResponder = (emit, request) => {
			const events = JSON.stringify(request.input).includes('"compaction_trigger"')
				? compactionEvents("enc-websocket", undefined, "response.done")
				: assistantTextEvents("live response", "live-turn");
			for (const event of events) emit(event);
		};
		await withCodexSocketServer(respond, async ({ baseUrl, connections }, providerSessionState) => {
			const model = makeCodexLiteModel({ preferWebsockets: true, baseUrl });
			const sessionId = "codex-websocket-compaction";
			const { fetch, requests } = recordFetch();
			const transport = { fetch, sessionId, preferWebsockets: true, providerSessionState };
			expect((await startTurn(model, { ...transport, apiKey: "test-key" })).stopReason).toBe("stop");

			const result = await requestCompactionV2Streaming(
				model,
				"test-key",
				liteRequest(model, sessionId),
				undefined,
				{
					...transport,
					codexCompaction: TEST_CODEX_COMPACTION,
				},
			);

			expect(requests).toHaveLength(0);
			expect(connections.map(sent => sent.length)).toEqual([2]);
			const [live, compaction] = connections[0]!;
			for (const sent of [live!, compaction!]) {
				expect(sent).toMatchObject({
					type: "response.create",
					parallel_tool_calls: false,
					reasoning: { context: "all_turns" },
				});
				expect(sent.instructions).toBeUndefined();
				expect(Array.isArray(sent.input) ? sent.input[0] : sent.input).toEqual({
					type: "additional_tools",
					role: "developer",
					tools: [],
				});
			}
			expect(JSON.stringify(compaction.input)).toEndWith('{"type":"compaction_trigger"}]');
			expect(result.compactionItem).toEqual({ type: "compaction", encrypted_content: "enc-websocket" });
			expect(getOpenAICodexTransportDetails(model, { sessionId, providerSessionState })).toMatchObject({
				lastTransport: "websocket",
				websocketConnected: true,
				canAppend: false,
			});
		});
	});

	test("isolated background Codex V2 compaction uses a dedicated WebSocket, does not block live turns or clobber turn metadata, and closes its socket", async () => {
		const holdCompaction = Promise.withResolvers<void>();
		const compactionStarted = Promise.withResolvers<void>();
		let liveCount = 0;
		const respond: CodexSocketResponder = (emit, request) => {
			if (
				Array.isArray(request.input) &&
				request.input.some(item => isRecord(item) && item.type === "compaction_trigger")
			) {
				compactionStarted.resolve();
				void holdCompaction.promise.then(() => {
					for (const event of compactionEvents("enc-bg-ws", undefined, "response.done")) emit(event);
				});
				return;
			}
			for (const event of assistantTextEvents("live", `resp_live_${++liveCount}`)) emit(event);
		};
		await withCodexSocketServer(
			respond,
			async ({ baseUrl, connections, closes, closedIndexes }, providerSessionState) => {
				const model = makeCodexLiteModel({ preferWebsockets: true, baseUrl });
				const sessionId = "codex-bg-isolated-ws";
				const { fetch, requests } = recordFetch();
				const transport = { fetch, sessionId, preferWebsockets: true, providerSessionState };

				await ai
					.streamSimple(
						model,
						{ messages: [{ role: "user", content: "turn 1", timestamp: 1 }] },
						{ apiKey: "test-key", ...transport },
					)
					.result();

				const bgPromise = compact(
					v2Preparation({ messagesToSummarize: [{ role: "user", content: "turn 1", timestamp: 1 }] }),
					model,
					"test-key",
					undefined,
					undefined,
					{
						sessionId,
						remotePromptCacheKey: sessionId,
						providerSessionState,
						preferWebsockets: true,
						isolateCompactionTransport: true,
						remoteSystemPrompt: ["compact instructions"],
						codexCompaction: {
							operationId: "bg-op-1",
							trigger: "auto",
							reason: "context_limit",
							phase: "standalone_turn",
							strategy: "memento",
						},
					},
				);
				await Promise.race([
					compactionStarted.promise,
					bgPromise.then(() => {
						throw new Error("compaction finished without hitting WebSocket compactionStarted");
					}),
				]);

				// While background compaction streams on socket 1, a live turn still rides socket 0 over WS (no HTTP fallback).
				const liveTurn2 = await ai
					.streamSimple(
						model,
						{
							messages: [
								{ role: "user", content: "turn 1", timestamp: 1 },
								{
									role: "assistant",
									content: [{ type: "text", text: "live" }],
									api: model.api,
									provider: model.provider,
									model: model.id,
									usage: {
										input: 0,
										output: 0,
										cacheRead: 0,
										cacheWrite: 0,
										totalTokens: 0,
										cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
									},
									stopReason: "stop",
									timestamp: 2,
								},
								{ role: "user", content: "turn 2", timestamp: 3 },
							],
						},
						{ apiKey: "test-key", ...transport },
					)
					.result();
				expect(liveTurn2.stopReason).toBe("stop");
				expect(requests).toHaveLength(0);

				holdCompaction.resolve();
				const result = await bgPromise;
				expect(result.preserveData?.openaiRemoteCompaction).toBeDefined();

				await closes[1]!.promise;
				expect(closedIndexes.has(1)).toBe(true);
				expect(closedIndexes.has(0)).toBe(false);
				expect(connections.map(sent => sent.length)).toEqual([2, 1]);

				const liveMeta1 = connections[0]![0]?.client_metadata as Record<string, string> | undefined;
				const bgMeta = connections[1]![0]?.client_metadata as Record<string, string> | undefined;
				expect(bgMeta?.thread_id).toBe(liveMeta1?.thread_id);
				expect(bgMeta?.window_id).toBe(liveMeta1?.window_id);
				expect(bgMeta?.turn_id).not.toBe(liveMeta1?.turn_id);
				expect(getOpenAICodexTransportDetails(model, { sessionId, providerSessionState })).toMatchObject({
					websocketConnected: true,
					canAppend: true,
				});
			},
		);
	});

	test("isolated background Codex V2 compaction cleans up on open failure without disturbing the live main WebSocket", async () => {
		let upgradeCount = 0;
		const connections: Array<Array<Record<string, unknown>>> = [];
		const closedIndexes = new Set<number>();
		let liveCount = 0;
		const server = Bun.serve<{ index: number }>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, srv) {
				if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
					if (upgradeCount === 0) {
						upgradeCount++;
						if (!srv.upgrade(request, { data: { index: 0 }, headers: { "x-codex-turn-state": "live-0" } })) {
							return new Response("no upgrade", { status: 400 });
						}
						connections.push([]);
						return undefined;
					}
					upgradeCount++;
					return new Response("ws unavailable", { status: 503 });
				}
				return new Response('{"error":{"message":"sse rejected"}}', { status: 400 });
			},
			websocket: {
				message(socket, message) {
					const payload = JSON.parse(String(message)) as Record<string, unknown>;
					connections[socket.data.index]?.push(payload);
					for (const event of assistantTextEvents("live", `resp_live_failopen_${++liveCount}`)) {
						socket.send(JSON.stringify(event));
					}
				},
				close(socket) {
					closedIndexes.add(socket.data.index);
				},
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		try {
			const sessionId = "codex-bg-open-failure";
			const model = makeCodexLiteModel({ preferWebsockets: true, baseUrl: `${server.url.origin}/backend-api` });
			const transport = { sessionId, preferWebsockets: true, providerSessionState };

			const turn1 = await ai
				.streamSimple(
					model,
					{ messages: [{ role: "user", content: "turn 1", timestamp: 1 }] },
					{ apiKey: "test-key", ...transport, cursorRole: "main" },
				)
				.result();
			expect(turn1.stopReason).toBe("stop");

			const bgReq = buildCompactionV2Request(
				model,
				{ model: model.id, instructions: "sys", input: [{ role: "user", content: "turn 1" }] },
				{ sessionId },
			);
			await expect(
				requestCompactionV2Streaming(model, "test-key", bgReq, undefined, {
					...transport,
					isolateCompactionTransport: true,
					codexCompaction: TEST_CODEX_COMPACTION,
				}),
			).rejects.toThrow();

			expect(upgradeCount).toBeGreaterThanOrEqual(2);
			expect(closedIndexes.has(0)).toBe(false);
			expect(getOpenAICodexTransportDetails(model, { sessionId, providerSessionState })).toMatchObject({
				websocketConnected: true,
				canAppend: true,
			});

			// Live socket 0 continues serving main turns over WebSocket with zero disruption.
			const turn2 = await ai
				.streamSimple(
					model,
					{
						messages: [
							{ role: "user", content: "turn 1", timestamp: 1 },
							turn1,
							{ role: "user", content: "turn 2", timestamp: 2 },
						],
					},
					{ apiKey: "test-key", ...transport, cursorRole: "main" },
				)
				.result();
			expect(turn2.stopReason).toBe("stop");
			expect(connections[0]).toHaveLength(2);
		} finally {
			closeSessions(providerSessionState);
			await server.stop(true);
		}
	});

	test("Codex transport stamps do not mutate request.prefix.root and honor construction-time responsesLite even if env toggles before send", async () => {
		const previous = Bun.env.PI_CODEX_RESPONSES_LITE;
		Bun.env.PI_CODEX_RESPONSES_LITE = "1";
		const upgradeHeaders: Record<string, string>[] = [];
		const sentPayloads: Record<string, unknown>[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, srv) {
				upgradeHeaders.push(Object.fromEntries(request.headers.entries()));
				return srv.upgrade(request, { headers: { "x-codex-turn-state": "lite-state" } })
					? undefined
					: new Response("no upgrade", { status: 400 });
			},
			websocket: {
				message(socket, message) {
					const payload = JSON.parse(String(message)) as Record<string, unknown>;
					sentPayloads.push(payload);
					for (const event of compactionEvents("enc-lite-locked", undefined, "response.done")) {
						socket.send(JSON.stringify(event));
					}
				},
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		try {
			const model = makeCodexLiteModel({ preferWebsockets: true, baseUrl: `${server.url.origin}/backend-api` });
			const req = liteRequest(model, "codex-lite-lock");
			expect(req.responsesLite).toBe(true);
			const rootBefore = structuredClone(req.prefix.root);

			// Toggle env AFTER construction, BEFORE dispatch: both WS and HTTP transport must honor `req.responsesLite`.
			Bun.env.PI_CODEX_RESPONSES_LITE = "0";
			const result = await requestCompactionV2Streaming(model, "test-key", req, undefined, {
				preferWebsockets: true,
				providerSessionState,
				isolateCompactionTransport: true,
				codexCompaction: TEST_CODEX_COMPACTION,
			});
			expect(result.compactionItem).toEqual({ type: "compaction", encrypted_content: "enc-lite-locked" });
			expect(upgradeHeaders[0]?.["x-openai-internal-codex-responses-lite"]).toBe("true");
			expect(
				(sentPayloads[0]?.client_metadata as Record<string, string> | undefined)
					?.ws_request_header_x_openai_internal_codex_responses_lite,
			).toBe("true");

			// HTTP SSE fallback path also honors `req.responsesLite` rather than re-reading env.
			const { fetch, requests } = recordFetch();
			await requestCompactionV2Streaming({ ...model, preferWebsockets: false }, "test-key", req, undefined, {
				fetch,
				preferWebsockets: false,
				providerSessionState,
				isolateCompactionTransport: true,
				codexCompaction: TEST_CODEX_COMPACTION,
			});
			expect(requests[0]?.headers.get("x-openai-internal-codex-responses-lite")).toBe("true");

			// Construction-time prefix root must remain completely unmutated by transport stamps.
			expect(req.prefix.root).toEqual(rootBefore);
			expect("client_metadata" in req.prefix.root).toBe(false);
		} finally {
			if (previous === undefined) delete Bun.env.PI_CODEX_RESPONSES_LITE;
			else Bun.env.PI_CODEX_RESPONSES_LITE = previous;
			for (const state of providerSessionState.values()) state.close?.();
			await server.stop(true);
		}
	});

	test("openai-responses V2 compaction uses an isolated WebSocket without evicting the live idle socket", async () => {
		const connections: Array<Array<Record<string, unknown>>> = [];
		const closes: Array<PromiseWithResolvers<void>> = [];
		const closedIndexes = new Set<number>();
		const server = Bun.serve<{ index: number }>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, srv) {
				const index = connections.length;
				if (!srv.upgrade(request, { data: { index } })) return new Response("no upgrade", { status: 400 });
				connections.push([]);
				closes.push(Promise.withResolvers<void>());
				return undefined;
			},
			websocket: {
				message(socket, message) {
					const payload = JSON.parse(String(message)) as Record<string, unknown>;
					connections[socket.data.index]!.push(payload);
					const isCompaction =
						Array.isArray(payload.input) &&
						payload.input.some(item => isRecord(item) && item.type === "compaction_trigger");
					const events = isCompaction
						? compactionEvents("enc-responses-ws")
						: assistantTextEvents("ok", `resp_${socket.data.index}_${connections[socket.data.index]!.length}`);
					for (const event of events) socket.send(JSON.stringify(event));
				},
				close(socket) {
					closedIndexes.add(socket.data.index);
					closes[socket.data.index]?.resolve();
				},
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		try {
			const model = v2Model({
				id: "gpt-6-luna",
				baseUrl: `${server.url.origin}/v1`,
				preferWebsockets: true,
			});
			const sessionId = "responses-ws-v2-session";
			const { fetch, requests } = recordFetch();

			// Live turn 1 opens and retains socket 0.
			const turn1 = await ai
				.streamSimple(
					model,
					{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
					{ apiKey: "test-key", fetch, sessionId, preferWebsockets: true, providerSessionState },
				)
				.result();
			expect(turn1.stopReason).toBe("stop");
			expect(connections).toHaveLength(1);
			expect(closedIndexes.has(0)).toBe(false);

			// V2 compaction opens isolated socket 1, completes, and closes socket 1 while leaving socket 0 open.
			const req = buildCompactionV2Request(
				model,
				{ model: model.id, instructions: "sys", input: [{ role: "user", content: "hi" }] },
				{ sessionId },
			);
			const compacted = await requestCompactionV2Streaming(model, "test-key", req, undefined, {
				fetch,
				preferWebsockets: true,
				providerSessionState,
			});
			expect(compacted.compactionItem).toEqual({ type: "compaction", encrypted_content: "enc-responses-ws" });
			expect(requests).toHaveLength(0);
			await closes[1]!.promise;
			expect(closedIndexes.has(1)).toBe(true);
			expect(closedIndexes.has(0)).toBe(false);

			// Live turn 2 still reuses retained socket 0 (no reconnect).
			const turn2 = await ai
				.streamSimple(
					model,
					{ messages: [{ role: "user", content: "next", timestamp: 2 }] },
					{ apiKey: "test-key", fetch, sessionId, preferWebsockets: true, providerSessionState },
				)
				.result();
			expect(turn2.stopReason).toBe("stop");
			expect(connections.map(sent => sent.length)).toEqual([2, 1]);
		} finally {
			closeSessions(providerSessionState);
			await server.stop(true);
		}
	});

	test("openai-responses V2 compaction falls back to HTTP on pre-send WS upgrade rejection and sticks to SSE", async () => {
		let upgradeAttempts = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				upgradeAttempts++;
				return new Response("Upgrade not supported", { status: 426 });
			},
			websocket: {
				message() {},
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		try {
			const model = v2Model({
				id: "gpt-6-luna",
				baseUrl: `${server.url.origin}/v1`,
				preferWebsockets: true,
			});
			const sessionId = "responses-ws-presend-fallback";
			const { fetch, requests } = recordFetch(() => compactionSse("enc-http-fallback"));
			const req = buildCompactionV2Request(
				model,
				{ model: model.id, instructions: "sys", input: [{ role: "user", content: "hi" }] },
				{ sessionId },
			);

			const first = await requestCompactionV2Streaming(model, "test-key", req, undefined, {
				fetch,
				preferWebsockets: true,
				providerSessionState,
			});
			expect(first.compactionItem).toEqual({ type: "compaction", encrypted_content: "enc-http-fallback" });
			expect(upgradeAttempts).toBe(1);
			expect(requests).toHaveLength(1);

			// Second compaction skips WS upgrade because 426 marked the scope SSE-only.
			await requestCompactionV2Streaming(model, "test-key", req, undefined, {
				fetch,
				preferWebsockets: true,
				providerSessionState,
			});
			expect(upgradeAttempts).toBe(1);
			expect(requests).toHaveLength(2);
		} finally {
			closeSessions(providerSessionState);
			await server.stop(true);
		}
	});

	test("openai-responses V2 compaction replays over HTTP on post-send WS drop when text-only, but refuses HTTP replay when images are present", async () => {
		let received = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, srv) {
				if (!srv.upgrade(request)) return new Response("no upgrade", { status: 400 });
				return undefined;
			},
			websocket: {
				message(socket) {
					received++;
					socket.close(1011, "boom");
				},
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		try {
			const model = v2Model({
				id: "gpt-6-luna",
				baseUrl: `${server.url.origin}/v1`,
				preferWebsockets: true,
			});

			// 1. With images in history: post-send WS drop must fail rather than replay over HTTP and bust image cache.
			const imageFetch = recordFetch(() => compactionSse("should-not-replay"));
			const imageReq = buildCompactionV2Request(
				model,
				{
					model: model.id,
					instructions: "sys",
					input: [
						{
							type: "function_call_output",
							call_id: "c1",
							output: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }],
						},
					],
				},
				{ sessionId: "responses-ws-postsend-images" },
			);
			await expect(
				requestCompactionV2Streaming(model, "test-key", imageReq, undefined, {
					fetch: imageFetch.fetch,
					preferWebsockets: true,
					providerSessionState,
				}),
			).rejects.toThrow(/websocket closed/i);
			expect(received).toBe(1);
			expect(imageFetch.requests).toHaveLength(0);

			// 1b. With input_file in message content: post-send WS drop must also refuse HTTP replay.
			const fileFetch = recordFetch(() => compactionSse("should-not-replay-file"));
			const fileReq = buildCompactionV2Request(
				model,
				{
					model: model.id,
					instructions: "sys",
					input: [
						{
							type: "message",
							role: "user",
							content: [
								{ type: "input_file", filename: "doc.pdf", file_data: "data:application/pdf;base64,AA==" },
							],
						},
					],
				},
				{ sessionId: "responses-ws-postsend-file" },
			);
			await expect(
				requestCompactionV2Streaming(model, "test-key", fileReq, undefined, {
					fetch: fileFetch.fetch,
					preferWebsockets: true,
					providerSessionState,
				}),
			).rejects.toThrow(/websocket closed/i);
			expect(received).toBe(2);
			expect(fileFetch.requests).toHaveLength(0);

			// 2. Text-only history (no images/files): post-send WS drop replays cleanly over HTTP for UX.
			const textFetch = recordFetch(() => compactionSse("enc-http-replayed"));
			const textReq = buildCompactionV2Request(
				model,
				{ model: model.id, instructions: "sys", input: [{ role: "user", content: "hi" }] },
				{ sessionId: "responses-ws-postsend-text" },
			);
			const replayed = await requestCompactionV2Streaming(model, "test-key", textReq, undefined, {
				fetch: textFetch.fetch,
				preferWebsockets: true,
				providerSessionState,
			});
			expect(received).toBe(3);
			expect(textFetch.requests).toHaveLength(1);
			expect(replayed.compactionItem).toEqual({ type: "compaction", encrypted_content: "enc-http-replayed" });
		} finally {
			closeSessions(providerSessionState);
			await server.stop(true);
		}
	});

	test("openai-responses V2 compaction inherits SSE encoding from a live SSE lineage even if preferWebsockets is true", async () => {
		let wsUpgrades = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, srv) {
				if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
					wsUpgrades++;
					if (!srv.upgrade(request)) return new Response("no upgrade", { status: 400 });
					return undefined;
				}
				return sseResponse(assistantTextEvents("live-sse", "resp_sse_1"));
			},
			websocket: {
				message() {},
			},
		});
		const providerSessionState = new Map<string, ProviderSessionState>();
		try {
			const sessionId = "responses-inherit-sse-lineage";
			const liveModel = v2Model({
				id: "gpt-6-luna",
				baseUrl: `${server.url.origin}/v1`,
				preferWebsockets: false,
			});
			const live = await ai
				.streamSimple(
					liveModel,
					{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
					{ apiKey: "test-key", sessionId, preferWebsockets: false, providerSessionState, cursorRole: "main" },
				)
				.result();
			expect(live.stopReason).toBe("stop");

			const { fetch, requests } = recordFetch(() => compactionSse("enc-inherited-sse"));
			const compactionModel = v2Model({
				id: "gpt-6-luna",
				baseUrl: `${server.url.origin}/v1`,
				preferWebsockets: true,
			});
			const req = buildCompactionV2Request(
				compactionModel,
				{ model: compactionModel.id, instructions: "sys", input: [{ role: "user", content: "hi" }] },
				{ sessionId },
			);
			const compacted = await requestCompactionV2Streaming(compactionModel, "test-key", req, undefined, {
				fetch,
				preferWebsockets: true,
				providerSessionState,
			});
			expect(compacted.compactionItem).toEqual({ type: "compaction", encrypted_content: "enc-inherited-sse" });
			expect(wsUpgrades).toBe(0);
			expect(requests).toHaveLength(1);
		} finally {
			closeSessions(providerSessionState);
			await server.stop(true);
		}
	});

	test("V2 compaction discards partial WebSocket output before SSE replay", async () => {
		const respond: CodexSocketResponder = (emit, _request, socket) => {
			emit(compactionEvents("enc-partial-websocket")[0]!);
			socket.terminate();
		};
		await withCodexSocketServer(respond, async ({ baseUrl, connections }, providerSessionState) => {
			const model = makeCodexLiteModel({ preferWebsockets: true, baseUrl });
			const sessionId = "codex-websocket-fallback";
			const { fetch, requests } = recordFetch(() => compactionSse("enc-sse"));

			const result = await requestCompactionV2Streaming(
				model,
				"test-key",
				liteRequest(model, sessionId),
				undefined,
				{
					fetch,
					preferWebsockets: true,
					providerSessionState,
					codexCompaction: TEST_CODEX_COMPACTION,
				},
			);

			expect([connections.length, requests.length]).toEqual([1, 1]);
			expect(result.compactionItem).toEqual({ type: "compaction", encrypted_content: "enc-sse" });
			expect(getOpenAICodexTransportDetails(model, { sessionId, providerSessionState })).toMatchObject({
				lastTransport: "sse",
				websocketDisabled: true,
			});
		});
	});

	test("V2 compaction over WebSocket keeps the first mid-turn x-codex-turn-state", async () => {
		let responseCount = 0;
		// A later turn-state value must not replace the turn's first sticky token.
		const respond: CodexSocketResponder = emit => {
			responseCount++;
			for (const state of [`turn-state-${responseCount}`, "later-turn-state"]) {
				emit({ type: "response.metadata", headers: { "x-codex-turn-state": state } });
			}
			for (const event of compactionEvents(`enc-${responseCount}`, undefined, "response.done")) emit(event);
		};
		await withCodexSocketServer(respond, async ({ baseUrl, connections }, providerSessionState) => {
			const model = makeCodexLiteModel({ preferWebsockets: true, baseUrl });
			const sessionId = "codex-websocket-turn-state";
			const options = { preferWebsockets: true, providerSessionState, codexCompaction: MID_TURN };
			await requestCompactionV2Streaming(model, "test-key", liteRequest(model, sessionId), undefined, options);
			await requestCompactionV2Streaming(model, "test-key", liteRequest(model, sessionId), undefined, options);

			expect(connections.map(sent => sent.length)).toEqual([2]);
			expect(connections[0]![1]).toMatchObject({ client_metadata: { "x-codex-turn-state": "turn-state-1" } });
			expect(getOpenAICodexTransportDetails(model, { sessionId, providerSessionState })).toMatchObject({
				hasTurnState: true,
			});
		});
	});

	test("V2 compaction rolls back SSE metadata when the attempt fails", async () => {
		const model = makeCodexLiteModel();
		const providerSessionState = new Map<string, ProviderSessionState>();
		const request = liteRequest(model, "codex-sse-failed-turn-state");
		const { fetch, requests } = recordFetch((_url, attempt) =>
			attempt === 1
				? sseResponse([
						{ type: "response.metadata", headers: { "x-codex-turn-state": "discarded-turn-state" } },
						{
							type: "response.failed",
							response: { error: { code: "data_residency_mismatch", message: "wrong route" } },
						},
					])
				: compactionSse("enc-replay"),
		);
		const options = { fetch, preferWebsockets: false, providerSessionState, codexCompaction: MID_TURN };
		try {
			await expect(requestCompactionV2Streaming(model, "test-key", request, undefined, options)).rejects.toThrow(
				"data_residency_mismatch",
			);
			await requestCompactionV2Streaming(model, "test-key", request, undefined, options);

			expect(requests).toHaveLength(2);
			expect(requests[1]?.body.client_metadata?.["x-codex-turn-state"]).toBeUndefined();
		} finally {
			closeSessions(providerSessionState);
		}
	});

	test("compact fan-out keeps local Codex summaries on one classified turn", async () => {
		const { fetch, requests } = recordFetch(() => sseResponse(assistantTextEvents("local summary", "summary")));

		const result = await runCompact(makePreparation({}, LOCAL_ONLY), makeCodexLiteModel(), {
			fetch,
			sessionId: "codex-compaction-session",
			providerSessionState: new Map(),
			codexCompaction: TEST_CODEX_COMPACTION,
		});

		expect(result.summary).toContain("local summary");
		expect(requests).toHaveLength(2);
		const turnIds = requests.map(({ headers, body }) => {
			expect(headers.get("x-codex-installation-id")).toBeNull();
			expect(body.client_metadata?.["x-codex-installation-id"]).toBe(TEST_INSTALLATION_ID);
			return expectCompactionTurn(body.client_metadata?.["x-codex-turn-metadata"], "responses").turn_id;
		});
		expect(typeof turnIds[0]).toBe("string");
		expect(new Set(turnIds).size).toBe(1);
	});

	test("local Codex compaction isolates and closes transient websocket sessions", async () => {
		let responseCount = 0;
		const respond: CodexSocketResponder = emit => {
			const text = ++responseCount === 1 ? "main response" : "local summary";
			for (const event of assistantTextEvents(text, String(responseCount))) emit(event);
		};
		await withCodexSocketServer(respond, async ({ baseUrl, closes, closedIndexes }, providerSessionState) => {
			const model = makeCodexLiteModel({ preferWebsockets: true, baseUrl });
			const sessionId = "agent-compaction-isolation";
			const { fetch, requests } = recordFetch();
			const transport = { fetch, sessionId, providerSessionState };
			// A response observer, like the session's telemetry, makes the transport read the upgrade headers.
			const main = await startTurn(model, { ...transport, apiKey: "test-key", onResponse: async () => {} });
			expect(main.stopReason).toBe("stop");
			expect(closes).toHaveLength(1);

			const result = await runCompact(makePreparation({}, LOCAL_ONLY), model, {
				...transport,
				codexCompaction: TEST_CODEX_COMPACTION,
			});

			expect(result.summary).toContain("local summary");
			expect(requests).toHaveLength(0);
			expect(closes).toHaveLength(3);
			// Server-side close events: a transient socket left open hangs here until the test times out.
			await Promise.all([closes[1]!.promise, closes[2]!.promise]);
			expect(closedIndexes.has(0)).toBe(false);
			expect(getOpenAICodexTransportDetails(model, { sessionId, providerSessionState })).toMatchObject({
				websocketConnected: true,
				hasTurnState: true,
			});
		});
	});
});

describe("requestOpenAiRemoteCompaction", () => {
	test("uses configured OpenAI-compatible compaction for custom providers", async () => {
		const model = makeOpenAiModel({
			provider: "cliproxy-codex",
			baseUrl: "http://127.0.0.1:8317/v1",
			remoteCompaction: {
				enabled: true,
				api: "openai-responses",
				endpoint: "http://127.0.0.1:8317/v1/responses/compact",
				model: "gpt-5.5",
			},
		});
		const { fetch, requests } = recordFetch();

		expect(shouldUseOpenAiRemoteCompaction(model)).toBe(true);
		await requestOpenAiRemoteCompaction(model, "test-key", INPUT, "instructions", undefined, { fetch });

		expect(requests.map(request => [request.url, request.body.model])).toEqual([
			["http://127.0.0.1:8317/v1/responses/compact", "gpt-5.5"],
		]);
	});

	test("keeps the LiteLLM conversation session header on V1 and V2 compaction unless configured", async () => {
		const { fetch, requests } = recordFetch();
		const litellm = (headers?: Record<string, string>) =>
			v2Model({ provider: "litellm", baseUrl: "https://litellm.example/v1", headers });

		for (const headers of [undefined, { "X-LiteLLM-Session-Id": "run-42" }]) {
			await requestOpenAiRemoteCompaction(litellm(headers), "test-key", INPUT, "instructions", undefined, {
				fetch,
				sessionId: "session-1",
			});
		}
		const model = litellm();
		await requestCompactionV2Streaming(model, "test-key", v2Request(model, { sessionId: "session-1" }), undefined, {
			fetch,
		});

		expect(requests.map(request => request.headers.get("x-litellm-session-id"))).toEqual([
			"session-1",
			"run-42",
			"session-1",
		]);
	});

	test("sends a registered model's resolved headers on V1 and V2 compaction", async () => {
		// models.yml and extension providers keep their headers in `resolveHeaders` only.
		const model = {
			...v2Model({ provider: "gateway", baseUrl: "https://gateway.example/openai" }),
			headers: undefined,
			resolveHeaders: async () => ({ "cf-access-token": "minted" }),
		};
		const { fetch, requests } = recordFetch();

		await compactBothProtocols(model, "test-key", fetch);

		expect(requests.map(request => request.headers.get("cf-access-token"))).toEqual(["minted", "minted"]);
	});

	test("uses Azure request shape for Azure Responses remote compaction", async () => {
		const model = makeModel("azure-openai-responses", {
			provider: "azure-openai",
			baseUrl: "https://example-resource.openai.azure.com/openai/v1",
			headers: { "x-custom-header": "custom" },
			remoteCompaction: { enabled: true, api: "azure-openai-responses", model: "gpt-5-compact" },
		});
		const { fetch, requests } = recordFetch(() => v1Response());

		expect(shouldUseOpenAiRemoteCompaction(model)).toBe(true);
		await withEnv({ AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "gpt-5-compact=azure-gpt-5-compact" }, () =>
			requestOpenAiRemoteCompaction(model, "azure-key", INPUT, "instructions", undefined, { fetch }),
		);

		const [{ url, headers, body }] = requests;
		expect(url).toBe("https://example-resource.openai.azure.com/openai/v1/responses/compact?api-version=v1");
		expect(headerValues(headers, "api-key", "authorization", "content-type", "x-custom-header")).toEqual({
			"api-key": "azure-key",
			authorization: null,
			"content-type": "application/json",
			"x-custom-header": "custom",
		});
		expect(body.model).toBe("azure-gpt-5-compact");
	});

	test("sends no credential header for the keyless sentinel", async () => {
		const azure = makeModel("azure-openai-responses", {
			provider: "azure-openai",
			baseUrl: "https://example-resource.openai.azure.com/openai/v1",
			remoteCompaction: { enabled: true, api: "azure-openai-responses", model: "gpt-5-compact" },
		});
		const { fetch, requests } = recordFetch(() => v1Response());
		await requestOpenAiRemoteCompaction(azure, NO_AUTH_SENTINEL, INPUT, "instructions", undefined, { fetch });
		await requestOpenAiRemoteCompaction(makeOpenAiModel(), NO_AUTH_SENTINEL, INPUT, "instructions", undefined, {
			fetch,
		});
		expect(requests.map(request => headerValues(request.headers, "api-key", "authorization"))).toEqual([
			{ "api-key": null, authorization: null },
			{ "api-key": null, authorization: null },
		]);
	});

	test("sends no credential header on V2 Azure compaction for the keyless sentinel", async () => {
		// V2 streaming runs before the V1 `/responses/compact` fallback on Azure;
		// its plain `api-key` header must honor the sentinel too.
		const model = makeModel("azure-openai-responses", {
			provider: "azure-openai",
			baseUrl: "https://example-resource.openai.azure.com/openai/v1",
			remoteCompaction: {
				enabled: true,
				api: "azure-openai-responses",
				model: "gpt-5-compact",
				v2StreamingEnabled: true,
			},
		});
		const { fetch, requests } = recordFetch(() => compactionSse());
		const result = await requestCompactionV2Streaming(
			model,
			NO_AUTH_SENTINEL,
			buildCompactionV2Request(model, turnBody(model, INPUT, "instructions")),
			undefined,
			{ fetch },
		);

		expect(result.compactionItem.encrypted_content).toBe("enc");
		const [{ url, headers }] = requests;
		expect(url).toBe("https://example-resource.openai.azure.com/openai/v1/responses?api-version=v1");
		expect(headerValues(headers, "api-key", "authorization")).toEqual({ "api-key": null, authorization: null });
	});

	test("a never-responding endpoint rejects with TimeoutError instead of hanging", async () => {
		// The compact endpoint is a raw fetch outside the pi-ai stream watchdogs:
		// a silently dropped connection must not hang compaction forever.
		await expect(
			requestOpenAiRemoteCompaction(makeOpenAiModel(), "test-key", INPUT, "compact", undefined, {
				fetch: hangingFetch,
				timeoutMs: 20,
			}),
		).rejects.toMatchObject({ name: "TimeoutError" });
	});
});

describe("requestRemoteCompaction wire formats", () => {
	const request = { systemPrompt: "summarize", prompt: "<conversation>hello</conversation>", maxTokens: 16_384 };

	test("uses OpenAI chat completions format for /chat/completions endpoints", async () => {
		const model = makeModel("openai-completions", {
			id: "catalog-selection-id",
			requestModelId: "provider-wire-id",
			remoteCompaction: { model: "provider-compact-wire-id" },
			provider: "local-llama",
			baseUrl: "http://127.0.0.1:8001/v1",
			headers: { "x-local-llama": "1" },
		});
		const { fetch, requests } = recordFetch(() =>
			Response.json({ choices: [{ message: { content: "remote summary" } }] }),
		);

		const result = await requestRemoteCompaction("http://127.0.0.1:8001/v1/chat/completions", request, undefined, {
			fetch,
			model,
			apiKey: "local-key",
		});

		expect(result).toEqual({ summary: "remote summary" });
		const [{ headers, body }] = requests;
		expect(headerValues(headers, "authorization", "x-local-llama")).toEqual({
			authorization: "Bearer local-key",
			"x-local-llama": "1",
		});
		expect(body).toEqual({
			model: "provider-compact-wire-id",
			messages: [
				{ role: "system", content: "summarize" },
				{ role: "user", content: "<conversation>hello</conversation>" },
			],
			stream: false,
			max_tokens: 16_384,
		});
	});

	test("sends no bearer for the keyless sentinel on chat completions", async () => {
		const model = makeModel("openai-completions", { provider: "local-llama", baseUrl: "http://127.0.0.1:8001/v1" });
		const { fetch, requests } = recordFetch(() =>
			Response.json({ choices: [{ message: { content: "remote summary" } }] }),
		);
		await requestRemoteCompaction("http://127.0.0.1:8001/v1/chat/completions", request, undefined, {
			fetch,
			model,
			apiKey: NO_AUTH_SENTINEL,
		});
		expect(requests[0]?.headers.get("authorization")).toBeNull();
	});

	test("keeps the generic omp summarizer format for other endpoints", async () => {
		const { fetch, requests } = recordFetch(() =>
			Response.json({ summary: "generic summary", shortSummary: "generic" }),
		);

		const result = await requestRemoteCompaction("https://compaction.example.test/summarize", request, undefined, {
			fetch,
			apiKey: "unused-for-generic",
		});

		expect(result).toEqual({ summary: "generic summary", shortSummary: "generic" });
		expect(requests[0]?.headers.get("authorization")).toBeNull();
		expect(requests[0]?.body).toEqual(request);
	});
});

/** A session branch where a compaction entry sits between the original turn and two newer ones. */
function compactedBranch(summary: string, preserveData: CompactionPreparation["previousPreserveData"]): SessionEntry[] {
	const iso = (n: number) => new Date(n).toISOString();
	const message = (id: string, parentId: string | null, content: string, n: number): SessionEntry => ({
		type: "message",
		id,
		parentId,
		timestamp: iso(n),
		message: { role: "user", content, timestamp: n },
	});
	return [
		message("m1", null, "ORIGINAL ALPHA port 4242", 1),
		{
			type: "compaction",
			id: "c1",
			parentId: "m1",
			timestamp: iso(2),
			summary,
			firstKeptEntryId: "m1",
			tokensBefore: 100_000,
			preserveData,
		},
		message("m2", "c1", "second turn", 3),
		message("m3", "m2", "third turn", 4),
	];
}

describe("compact() remote compaction", () => {
	test("V1 compact drops mixed-provider Anthropic state and keeps unrelated preserve data", async () => {
		const compactionItem = { type: "compaction", encrypted_content: "enc-current-v1" };
		const preparation = makePreparation({
			previousPreserveData: {
				anthropicCompaction: { provider: "anthropic", content: "prior anthropic summary" },
				openaiRemoteCompaction: {
					provider: "openai",
					replacementHistory: [{ type: "compaction", encrypted_content: "stale-enc" }],
					compactionItem: { type: "compaction", encrypted_content: "stale-enc" },
				},
				sessionHint: "keep-me",
			},
		});
		const { fetch, requests } = recordFetch(() => v1Response("enc-current-v1"));

		const model = makeOpenAiModel({ remoteCompaction: { enabled: true, v2StreamingEnabled: false } });

		const result = await runCompact(preparation, model, { fetch });

		expect(pathnames(requests)).toEqual(["/v1/responses/compact"]);
		expect(result.preserveData).toEqual({
			sessionHint: "keep-me",
			openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
		});
	});

	test.each(["v1", "v2"])("reports the billed usage of each remote compaction request (%s)", async protocol => {
		const { streaming, model, preparation } = protocolCase(
			protocol,
			{},
			{
				cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
			},
		);
		const usage = {
			input_tokens: 1_000,
			input_tokens_details: { cached_tokens: 800, cache_write_tokens: 150 },
			output_tokens: 40,
			output_tokens_details: { reasoning_tokens: 30 },
			total_tokens: 1_040,
		};
		const item = { type: "compaction", encrypted_content: "history" };
		const { fetch } = recordFetch(() =>
			streaming ? compactionSse(item, usage) : Response.json({ output: [item], usage }),
		);
		const reported: AssistantMessage[] = [];

		await runCompact(preparation, model, { fetch, onRemoteUsage: message => reported.push(message) });

		expect(reported).toMatchObject([{ api: "openai-responses", provider: "openai", model: "gpt-5" }]);
		const { cost, ...tokens } = reported[0]!.usage;
		// Cached and cache-written input is billed apart from fresh input.
		expect(tokens).toEqual({
			input: 50,
			output: 40,
			cacheRead: 800,
			cacheWrite: 150,
			totalTokens: 1_040,
			reasoningTokens: 30,
		});
		expect(cost.total).toBeCloseTo((50 * 2 + 800 * 0.2 + 150 * 2.5 + 40 * 10) / 1_000_000, 12);
	});

	test.each(["v1", "v2", "codex-v2"])(
		"preserves local summary history when entering native replay (%s)",
		async protocol => {
			const { streaming, model, preparation } = protocolCase(protocol, {
				previousSummary: "Archived decision: use port 4242.",
			});
			const { fetch, requests } = recordFetch((_url, attempt) => {
				const item = `history-${attempt}`;
				return streaming ? compactionSse(item) : v1Response(item);
			});

			const first = await runCompact(preparation, model, { fetch });
			const firstInput = JSON.stringify(requests[0]?.body.input);
			expect(firstInput.match(/Archived decision: use port 4242\./g)).toHaveLength(1);
			expect(firstInput).toContain("long history");
			expect(firstInput).toContain("recent");

			await runCompact(
				{ ...preparation, previousSummary: first.summary, previousPreserveData: first.preserveData },
				model,
				{ fetch },
			);
			const secondInput = JSON.stringify(requests[1]?.body.input);
			expect(secondInput.match(/history-1/g)).toHaveLength(1);
			expect(secondInput).not.toContain(first.summary);
			expect(secondInput).not.toContain(preparation.previousSummary);
		},
	);

	test.each(["v1", "v2", "codex-v2"])(
		"sends the live turn's transformed history and system prompt (%s)",
		async protocol => {
			const { streaming, model, preparation } = protocolCase(protocol);
			const { fetch, requests } = recordFetch((_url, attempt) => {
				const item = `history-${attempt}`;
				return streaming ? compactionSse(item) : v1Response(item);
			});
			const reminder = "Today: 2026-12-06; current working directory: '/repo'.";
			// Mirrors the host: request-time transforms add a reminder to the first plain user turn.
			const buildProviderContext: SummaryOptions["buildProviderContext"] = async (summarized, retained) => {
				const messages = defaultConvertToLlm(summarized);
				const first = messages.findIndex(message => message.role === "user" && !message.providerPayload);
				const target = messages[first] as UserMessage;
				messages[first] = { ...target, content: `${reminder}\n${String(target.content)}` };
				expect(retained).toHaveLength(0);
				return { systemPrompt: ["LIVE SYSTEM"], messages, tools: [] };
			};

			const first = await runCompact(preparation, model, { fetch, buildProviderContext });
			await runCompact(
				{ ...preparation, previousSummary: first.summary, previousPreserveData: first.preserveData },
				model,
				{ fetch, buildProviderContext },
			);

			for (const request of requests) {
				// V2 carries the instructions in `input`; V1 in `instructions`.
				const body = JSON.stringify(request.body);
				expect(body).toContain("LIVE SYSTEM");
				expect(body.match(/current working directory/g)).toHaveLength(1);
			}
			// The replacement history rides in the live summary, never twice.
			expect(JSON.stringify(requests[1]?.body.input).match(/history-1/g)).toHaveLength(1);
		},
	);

	test("sends V2 tools without forcing a tool choice an ordinary turn leaves unset", async () => {
		const { model, preparation } = protocolCase("v2");
		const { fetch, requests } = recordFetch();
		const tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }];

		await runCompact(preparation, model, { fetch, tools } as SummaryOptions);

		expect(requests[0]?.body.tools).toHaveLength(1);
		expect(requests[0]?.body).not.toHaveProperty("tool_choice");
	});

	test("replays saved V2 history without the compaction item's output id", async () => {
		const { model, preparation } = protocolCase("v2");
		const { fetch, requests } = recordFetch((_url, attempt) =>
			compactionSse({ type: "compaction", id: `cmp_${attempt}`, encrypted_content: `enc-${attempt}` }),
		);

		const first = await runCompact(preparation, model, { fetch });
		await runCompact(
			{ ...preparation, previousSummary: first.summary, previousPreserveData: first.preserveData },
			model,
			{ fetch },
		);

		const replayed = requests[1]?.body.input?.find(item => item.encrypted_content === "enc-1");
		expect(replayed).toMatchObject({ type: "compaction", encrypted_content: "enc-1" });
		expect(replayed).not.toHaveProperty("id");
	});

	test.each(["v1", "v2"])("sends history markup defused as a normal turn sends it (%s)", async protocol => {
		// A gateway: reasoning delimiters in replayed text are defused on its normal turns.
		const { model, preparation } = protocolCase(protocol, {}, { baseUrl: "https://gateway.example/v1" });
		const raw = "file says <think>not a thought</think>";
		const context: ai.Context = {
			systemPrompt: ["LIVE SYSTEM"],
			messages: [{ role: "user", content: [{ type: "text", text: raw }], timestamp: 1 }],
			tools: [],
		};
		const turn = recordFetch(() => new Response("unavailable", { status: 400 }));
		await ai.completeSimple(model, context, { apiKey: "test-key", fetch: turn.fetch }).catch(() => undefined);
		const turnText = textsOf(turn.requests[0]?.body.input ?? []).find(text => text.includes("not a thought"));
		expect(turnText).toBeDefined();
		expect(turnText).not.toBe(raw);

		const { fetch, requests } = recordFetch();
		await runCompact(preparation, model, { fetch, buildProviderContext: async () => context });

		const sent = textsOf(requests[0]?.body.input ?? []).filter(text => text.includes("not a thought"));
		expect(sent).toEqual([turnText!]);
	});

	test("falls back from V2 to V1 when the host cannot build the live context", async () => {
		const { model, preparation } = protocolCase("v2");
		const { fetch, requests } = recordFetch();
		let calls = 0;
		const buildProviderContext: SummaryOptions["buildProviderContext"] = async summarized => {
			if (++calls === 1) throw new Error("live context unavailable");
			return { systemPrompt: ["LIVE SYSTEM"], messages: defaultConvertToLlm(summarized), tools: [] };
		};

		await runCompact(preparation, model, { fetch, buildProviderContext });

		expect(pathnames(requests)).toEqual(["/v1/responses/compact"]);
	});

	test("reports a live context failure as a native compaction failure", async () => {
		const { model, preparation } = protocolCase("v1");
		const { fetch, requests } = recordFetch();

		const result = runCompact(preparation, model, {
			fetch,
			buildProviderContext: async () => {
				throw new Error("live context unavailable");
			},
		});

		await expect(result).rejects.toBeInstanceOf(NativeCompactionError);
		expect(requests).toHaveLength(0);
	});

	test.each(["v1", "v2"])("does not dispatch a native request that cannot fit the window (%s)", async protocol => {
		const { model, preparation } = protocolCase(
			protocol,
			{ messagesToSummarize: [{ role: "user", content: "re-expanded history ".repeat(4_000), timestamp: 1 }] },
			{ contextWindow: 2_000 },
		);
		const { fetch, requests } = recordFetch();

		const error = await runCompact(preparation, model, { fetch }).catch(cause => cause);

		expect(requests).toHaveLength(0);
		expect(error).toBeInstanceOf(NativeCompactionError);
		// Overflow is deterministic: callers must advance to the next method, not retry.
		const id = AIError.classify(error.cause);
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.retriable(id)).toBe(false);
	});

	test.each([
		["v2", true],
		["codex-v2", false],
	] as const)("claims a V1 fallback only when V1 runs (%s)", async (protocol, fallsBackToV1) => {
		const warn = vi.spyOn(piUtils.logger, "warn");
		const { model, preparation } = protocolCase(protocol);
		const { fetch, requests } = recordFetch(v2Fails(400));

		await runCompact(preparation, model, { fetch }).catch(() => undefined);

		const ranV1 = requests.some(request => request.url.endsWith("/responses/compact"));
		const claimedV1 = warn.mock.calls.some(([message]) => message.includes("falling back to V1"));
		expect(ranV1).toBe(fallsBackToV1);
		expect(claimedV1).toBe(ranV1);
	});

	test("streams V2 compaction before V1 when both settings and model opt in", async () => {
		const completeSpy = mockLocalSummary();
		const compactionItem = { type: "compaction", encrypted_content: "enc_v2" };
		const [readCall, readResult] = readExchange("call_read_1", "file body", 2);
		readCall.content.unshift(
			{
				type: "thinking",
				thinking: "hidden reasoning",
				thinkingSignature: JSON.stringify({
					type: "reasoning",
					id: "rs_test",
					encrypted_content: "encrypted reasoning",
					summary: [],
				}),
			},
			{ type: "text", text: "assistant visible answer" },
		);
		const preparation = v2Preparation({
			messagesToSummarize: [{ role: "user", content: "first user request", timestamp: 1 }, readCall, readResult],
			recentMessages: [{ role: "user", content: "second user request", timestamp: 4 }],
		});
		const { fetch, requests } = recordFetch(() =>
			compactionSse(compactionItem, { input_tokens: 55, output_tokens: 3, total_tokens: 58 }),
		);
		const loadExtraContext = vi.fn(async () => ["fresh pre-compaction memory"]);

		const result = await runCompact(preparation, v2Model(), { fetch, loadExtraContext });

		expect(requests).toHaveLength(1);
		const { body } = requests[0]!;
		const input = body.input ?? [];
		// Codex V2 shape: every conversation turn survives translation and the trigger is the final item.
		expect(input.at(-1)).toEqual({ type: "compaction_trigger" });
		expect(textsOf(input)).toEqual(
			expect.arrayContaining(["first user request", "assistant visible answer", "second user request"]),
		);
		expect(input.map(item => item.type)).toEqual(
			expect.arrayContaining(["reasoning", "function_call", "function_call_output"]),
		);
		const statusItems = new Set(["message", "function_call", "custom_tool_call"]);
		expect(input.filter(item => statusItems.has(String(item.type)) && Object.hasOwn(item, "status"))).toEqual([]);
		// Reasoning effort is sent like a normal turn (gpt-5 is a reasoning model).
		expect(body.reasoning).toMatchObject({ effort: "high", summary: "auto" });
		const remote = getCompactionV2PreserveData(result.preserveData);
		expect(remote).toMatchObject({ usedTokens: 55 });
		expect(remote?.replacementHistory.at(-1)).toEqual(compactionItem);
		expect(loadExtraContext).not.toHaveBeenCalled();
		expect(result.summary).toBe(
			"Remote compaction preserved provider-native history for this session. Compaction processed 55 input tokens.",
		);
		expect(completeSpy).not.toHaveBeenCalled();
	});

	test.each(["v2", "codex-v2"])(
		"retains only user-written turns, as serialized, in V2 replacement history (%s)",
		async protocol => {
			const compactionItem = { type: "compaction", encrypted_content: "enc_v2" };
			const quotedLeadIn = "Previous snapcompact archive source text:\n\nPlease rename this heading in our UI.";
			const imageData = Buffer.from("screenshot").toString("base64");
			const { model, preparation } = protocolCase(
				protocol,
				{
					previousSummary: "Archived decision: use port 4242.",
					messagesToSummarize: [
						{ role: "user", content: "first user request", timestamp: 1 },
						{ role: "developer", content: "harness developer note", timestamp: 2 },
						createCustomMessage("hook", "extension hook note", false, undefined, new Date(3).toISOString()),
						{
							role: "user",
							content: [
								{ type: "text", text: quotedLeadIn },
								{ type: "image", data: imageData, mimeType: "image/png" },
							],
							timestamp: 4,
						},
					],
				},
				{ input: ["text", "image"] },
			);
			const { fetch, requests } = recordFetch(() => compactionSse(compactionItem));

			const result = await runCompact(preparation, model, { fetch });

			const wireUsers = (requests[0]?.body.input ?? []).filter(item => item.role === "user");
			// The serializer sends user turns without `type`; the summary is a user-role turn on
			// both transports, and OpenAI also sends developer and hook messages as user-role turns.
			expect(wireUsers.every(item => item.type === undefined)).toBe(true);
			expect(JSON.stringify(wireUsers)).toContain("Archived decision: use port 4242.");
			if (protocol === "v2") expect(JSON.stringify(wireUsers)).toContain("extension hook note");

			const remote = getCompactionV2PreserveData(result.preserveData);
			const retained = remote?.replacementHistory.slice(0, -1) ?? [];
			expect(remote?.replacementHistory.at(-1)).toEqual(compactionItem);
			expect(retained.map(item => textsOf([item])[0])).toEqual(["first user request", quotedLeadIn, "recent"]);
			for (const item of retained) expect(wireUsers).toContainEqual(item);
			expect(result.preserveData?.openaiRemoteCompaction).toMatchObject({ retainedImageCount: 1 });
		},
	);

	test("retains custom turns the host marks as user-written in V2 replacement history", async () => {
		const iso = (n: number) => new Date(n).toISOString();
		const preparation = v2Preparation({
			messagesToSummarize: [
				{ role: "user", content: "older plain request", timestamp: 1 },
				createCustomMessage("skill-prompt", "run the release skill", true, undefined, iso(2), "user"),
				createCustomMessage("notice", "attached file note", false, undefined, iso(3), "user"),
			],
		});
		const { fetch } = recordFetch();

		const result = await runCompact(preparation, v2Model(), {
			fetch,
			isUserAuthored: message =>
				message.role === "user" || (message.role === "custom" && message.customType === "skill-prompt"),
		});

		const retained = JSON.stringify(
			getCompactionV2PreserveData(result.preserveData)?.replacementHistory.slice(0, -1),
		);
		expect(retained).toContain("older plain request");
		expect(retained).toContain("run the release skill");
		expect(retained).not.toContain("attached file note");
	});

	test("ignores whitespace-only prompt blocks when sizing inline V2 compaction instructions", async () => {
		const preparation = v2Preparation({ recentMessages: [] });
		const model = v2Model({ id: "gpt-6.2-sol", baseUrl: "https://responses.example/v1", contextWindow: 1_024 });
		const { fetch, requests } = recordFetch();

		await runCompact(preparation, model, {
			fetch,
			remoteSystemPrompt: ["base instructions", "\t \n".repeat(2_048), "workspace instructions"],
		});

		expect(requests).toHaveLength(1);
		expect(requests[0]?.body.input?.slice(0, 2)).toEqual([
			{ role: "developer", content: "base instructions" },
			{ role: "developer", content: "workspace instructions" },
		]);
		expect(requests[0]?.body.input?.at(-1)).toEqual({ type: "compaction_trigger" });
	});

	test("rewrites an oversized trailing tool output before V2 streaming compaction", async () => {
		const preparation = v2Preparation({
			messagesToSummarize: [
				{ role: "user", content: "inspect the large file", timestamp: 1 },
				...readExchange("call_read_large", "large output".repeat(10_000), 2),
			],
			recentMessages: [],
		});
		const { fetch, requests } = recordFetch();

		await runCompact(preparation, v2Model({ contextWindow: 20_000 }), { fetch });

		const input = requests[0]?.body.input ?? [];
		expect(input.some(item => item.type === "function_call" && item.call_id === "call_read_large")).toBe(true);
		expect(input.find(item => item.type === "function_call_output")?.output).toBe(
			CONTEXT_WINDOW_TRUNCATED_OUTPUT_MESSAGE,
		);
		expect(input.at(-1)).toEqual({ type: "compaction_trigger" });
	});

	test.each([
		[
			"compacts the history before the kept tail when a final response pushes it over the window",
			[
				{ role: "user", content: "recent", timestamp: 2 },
				assistantMsg([{ type: "text", text: "final answer paragraph ".repeat(8_000) }], {
					stopReason: "stop",
					timestamp: 3,
				}),
			],
			["final answer paragraph", '"recent"'],
		],
		[
			"replays an oversized kept tool result instead of rewriting it when the prefix fits",
			[
				{ role: "user", content: "read the large file", timestamp: 2 },
				...readExchange("call_kept", "kept tool output ".repeat(8_000), 3),
			],
			["call_kept", CONTEXT_WINDOW_TRUNCATED_OUTPUT_MESSAGE],
		],
	] as const)("%s", async (_name, recentMessages, absent) => {
		const preparation = v2Preparation({
			lastSummarizedEntryId: "summarized-last",
			recentMessages: [...recentMessages],
		});
		const { fetch, requests } = recordFetch();

		const result = await runCompact(preparation, v2Model({ contextWindow: 20_000 }), {
			fetch,
		});

		expect(requests).toHaveLength(1);
		const input = JSON.stringify(requests[0]?.body.input);
		expect(input).toContain("long history");
		for (const text of absent) expect(input).not.toContain(text);
		expect(result.providerReplayThroughEntryId).toBe("summarized-last");
		expect(result.preserveData?.openaiRemoteCompaction).toBeDefined();
	});

	test("re-expands native history for local preparation when new native compaction is disabled", async () => {
		const localComplete = mockLocalSummary("re-expanded local summary");
		const model = v2Model();
		// Produce a real V2 preserve payload (opaque placeholder summary, provider "openai").
		const v2Result = await compact(
			v2Preparation({
				messagesToSummarize: [{ role: "user", content: "ORIGINAL ALPHA port 4242", timestamp: 1 }],
				recentMessages: [{ role: "user", content: "turn after", timestamp: 2 }],
			}),
			model,
			"k",
			undefined,
			undefined,
			{ fetch: recordFetch().fetch },
		);
		const entries = compactedBranch(v2Result.summary, v2Result.preserveData);
		const baseSettings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 };

		// Normal replay still works, but local preparation must re-expand the
		// originals rather than send an opaque placeholder to its summarizer.
		for (const [localModel, settings] of [
			[model, { ...baseSettings, remoteEnabled: false }],
			[{ ...model, remoteCompaction: { ...model.remoteCompaction, enabled: false } }, baseSettings],
		] as const) {
			const reexpanded = prepareCompaction(entries, settings, localModel);
			if (!reexpanded) throw new Error("Expected local compaction preparation");
			localComplete.mockClear();
			await compact(reexpanded, localModel, "k");
			expect(JSON.stringify(localComplete.mock.calls.map(([, context]) => context.messages))).toContain(
				"ORIGINAL ALPHA port 4242",
			);
		}

		// Remote + V2 still enabled, same provider → reuse the replay, don't re-summarize originals.
		const reused = prepareCompaction(entries, { ...baseSettings, remoteStreamingV2Enabled: true }, model);
		expect(reused).toBeDefined();
		expect(JSON.stringify(reused?.messagesToSummarize ?? [])).not.toContain("ORIGINAL ALPHA port 4242");
	});

	test("re-expands a stranded remote compaction when the active model cannot replay it (#6343)", () => {
		const anthropicActive = makeModel("anthropic-messages", {
			id: "claude-sonnet-4-5",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
		});
		// Prior OpenAI remote compaction: opaque placeholder summary, provider-native
		// replay stored under preserveData tagged "openai".
		const entries = compactedBranch("Remote compaction preserved provider-native history for this session.", {
			openaiRemoteCompaction: {
				provider: "openai",
				replacementHistory: [{ type: "message", role: "user", content: "opaque native replay" }],
				compactionItem: { type: "compaction", encrypted_content: "enc_v1" },
			},
		});
		const settings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 };
		const summarized = (model: Model) =>
			JSON.stringify(prepareCompaction(entries, settings, model)?.messagesToSummarize ?? []);

		// Reuse is judged by the ACTIVE model, not the candidate set: the anthropic
		// encoder drops the OpenAI replay payload, so the stranded originals are
		// re-expanded even though an OpenAI smol role could still replay the blob.
		expect(summarized(anthropicActive)).toContain("ORIGINAL ALPHA port 4242");
		expect(summarized(makeOpenAiModel({ id: "gpt-5-mini" }))).not.toContain("ORIGINAL ALPHA port 4242");
	});

	test.each([
		// `transportRetried` follows the reported failure: the retrying V2 stream, or the single-shot V1 fetch.
		{ v2Status: 400, causeStatus: 400, authFailed: false, transportRetried: true },
		{ v2Status: 401, causeStatus: 401, authFailed: true, transportRetried: false },
	])(
		"reports the V2 failure ($v2Status) when the V1 fallback fails authentication",
		async ({ v2Status, causeStatus, authFailed, transportRetried }) => {
			const { fetch, requests } = recordFetch(
				v2Fails(v2Status, () => new Response("authentication failed", { status: 401, statusText: "Unauthorized" })),
			);

			const error = await runCompact(v2Preparation(), v2Model(), { fetch }).catch(cause => cause);

			expect(pathnames(requests)).toEqual(["/v1/responses", "/v1/responses/compact"]);
			expect(error).toBeInstanceOf(NativeCompactionError);
			expect(error).toMatchObject({ cause: { status: causeStatus }, transportRetried });
			expect(AIError.is(AIError.classify(error), AIError.Flag.AuthFailed)).toBe(authFailed);
		},
	);

	test("V2-fail fallback to V1 skips generic summarization and carries the explicit family key", async () => {
		// The V1 fallback re-enters the opted Go lane without V2's request
		// context: the explicit prompt-cache key must reach BOTH the gateway
		// session header and the Responses body key, exactly as V2 sends them.
		const completeSpy = mockLocalSummary();
		const model = v2Model({ ...GO, id: "muse-spark-1.2-contributor" });
		expect(resolveCatalogPolicy(model).sharedPromptCache).toBe(true);
		const { fetch, requests } = recordFetch(v2Fails(502));

		const result = await runCompact(v2Preparation(), model, {
			fetch,
			sessionId: "child-1",
			promptCacheKey: "parent:task",
		});

		expect(requests[0]?.url.endsWith("/responses")).toBe(true);
		const v1 = requests.at(-1);
		expect(v1?.url.endsWith("/responses/compact")).toBe(true);
		expect(result.shortSummary).toBe("Remote compaction");
		expect(completeSpy).not.toHaveBeenCalled();
		expect(v1?.headers.get("x-opencode-session")).toBe("parent:task");
		expect(v1?.body.prompt_cache_key).toBe("parent:task");
	});

	test("an explicit undefined remote key keeps the family key off the remote compaction request", async () => {
		// The active lane is opted in, but the caller gated the remote target and
		// found no key; compact() must not substitute the active-lane key.
		mockLocalSummary();
		const { fetch, requests } = recordFetch(v2Fails(502));

		await runCompact(v2Preparation(), v2Model({ ...GO, id: "muse-spark-1.2-contributor" }), {
			fetch,
			sessionId: "child-1",
			promptCacheKey: "parent:task",
			remotePromptCacheKey: undefined,
		});

		// V2 (with its transient retries) and the V1 fallback all stay child-scoped.
		expect(new Set(requests.map(request => request.headers.get("x-opencode-session")))).toEqual(new Set(["child-1"]));
		expect(requests.map(request => request.body.prompt_cache_key)).not.toContain("parent:task");
	});

	test("user abort during the remote compact request rejects without falling back to local summarization", async () => {
		// Esc is a cancellation, not a remote failure: local summarization must not run.
		const completeSpy = mockLocalSummary();
		const controller = new AbortController();
		const fetch: FetchImpl = (input, init) => {
			queueMicrotask(() => controller.abort());
			return hangingFetch(input, init);
		};

		await expect(
			compact(makePreparation(), makeOpenAiModel(), "test-key", undefined, controller.signal, { fetch }),
		).rejects.toThrow();
		expect(completeSpy).not.toHaveBeenCalled();
	});

	test("uses configured chat completions endpoints for openai-completions remote compaction", async () => {
		const completeSpy = mockLocalSummary("local fallback");
		const preparation = makePreparation({}, { remoteEndpoint: "http://127.0.0.1:8001/v1/chat/completions" });
		const model = makeModel("openai-completions", {
			id: "catalog-selection-id",
			requestModelId: "provider-wire-id",
			provider: "local-llama",
			baseUrl: "http://127.0.0.1:8001/v1",
		});
		const { fetch, requests } = recordFetch((_url, attempt) =>
			Response.json({
				choices: [{ message: { content: attempt === 1 ? "remote history summary" : "remote short summary" } }],
			}),
		);

		const result = await compact(preparation, model, "local-key", undefined, undefined, { fetch });

		expect(result.summary).toContain("remote history summary");
		expect(result.shortSummary).toBe("remote short summary");
		expect(completeSpy).not.toHaveBeenCalled();
		expect(requests).toHaveLength(2);
		expect(requests[0]?.headers.get("authorization")).toBe("Bearer local-key");
		expect(requests[0]?.body).toMatchObject({
			model: "provider-wire-id",
			messages: [{ role: "system" }, { role: "user", content: expect.stringContaining("long history") }],
			stream: false,
		});
	});

	test("uses an explicit remote endpoint after provider-native compaction fails", async () => {
		const completeSpy = mockLocalSummary("local fallback");
		const remoteEndpoint = "http://summary.test/v1/chat/completions";
		let summaries = 0;
		const { fetch, requests } = recordFetch(url => {
			if (url !== remoteEndpoint) return new Response("native compaction unavailable", { status: 400 });
			summaries++;
			const content = summaries === 1 ? "configured remote history summary" : "configured remote short summary";
			return Response.json({ choices: [{ message: { content } }] });
		});
		const loadExtraContext = vi.fn(async () => ["fresh pre-compaction memory"]);

		const result = await runCompact(
			makePreparation({}, { remoteEndpoint, remoteStreamingV2Enabled: true }),
			v2Model(),
			{ fetch, extraContext: ["extension context"], loadExtraContext },
		);

		expect(pathnames(requests)).toEqual([
			"/v1/responses",
			"/v1/responses/compact",
			"/v1/chat/completions",
			"/v1/chat/completions",
		]);
		expect(result.summary).toContain("configured remote history summary");
		expect(result.shortSummary).toBe("configured remote short summary");
		expect(completeSpy).not.toHaveBeenCalled();
		expect(loadExtraContext).toHaveBeenCalledTimes(1);
		expect(
			requests[2]?.body.messages?.some(
				message =>
					message.role === "user" &&
					message.content.includes("extension context") &&
					message.content.includes("fresh pre-compaction memory"),
			),
		).toBe(true);
	});

	test("cancels before the fallback request when recall is aborted", async () => {
		const remoteEndpoint = "http://summary.test/v1/chat/completions";
		const controller = new AbortController();
		const { fetch, requests } = recordFetch(() => new Response("native unavailable", { status: 400 }));

		await expect(
			compact(
				makePreparation({}, { remoteEndpoint, remoteStreamingV2Enabled: true }),
				v2Model(),
				"test-key",
				undefined,
				controller.signal,
				{
					fetch,
					loadExtraContext: async () => {
						controller.abort(new Error("recall cancelled"));
						return undefined;
					},
				},
			),
		).rejects.toThrow("recall cancelled");
		expect(requests.map(request => request.url)).not.toContain(remoteEndpoint);
	});

	test("native compaction server failure rejects without generic summarization", async () => {
		const completeSpy = mockLocalSummary();
		const { fetch } = recordFetch(() => new Response("nope", { status: 500, statusText: "Internal Server Error" }));

		await expect(runCompact(makePreparation(), makeOpenAiModel(), { fetch })).rejects.toThrow(
			"Remote compaction failed",
		);
		expect(completeSpy).not.toHaveBeenCalled();
	});
});

describe("Amazon Bedrock OpenAI routes", () => {
	const AWS_ENV_CLEARED = Object.fromEntries(
		[
			"AWS_REGION",
			"AWS_DEFAULT_REGION",
			"AWS_PROFILE",
			"AWS_BEARER_TOKEN_BEDROCK",
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
			"AWS_SESSION_TOKEN",
			"AWS_CONFIG_FILE",
			"AWS_SHARED_CREDENTIALS_FILE",
			"AWS_EC2_METADATA_DISABLED",
		].map(key => [key, undefined]),
	);
	const RUNTIME_URL = "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1";

	function withAwsEnv<T>(env: Record<string, string>, run: () => Promise<T>): Promise<T> {
		return withEnv({ ...AWS_ENV_CLEARED, ...env }, run, clearAwsCredentialCache);
	}

	function makeBedrockModel(
		baseUrl: string,
		overrides: Partial<ModelSpec<"openai-responses">> = {},
	): Model<"openai-responses"> {
		return makeOpenAiModel({ id: "us.openai.gpt-6-astra", provider: "bedrock-openai", baseUrl, ...overrides });
	}

	const mantleModel = () =>
		makeOpenAiModel({
			id: "openai.gpt-6-sol",
			provider: "bedrock-mantle",
			baseUrl: "https://bedrock-mantle.{region}.api.aws/openai/v1",
		});

	const RUNTIME_HOST = "bedrock-runtime.us-east-1.amazonaws.com";
	const VPCE = "vpce-0a1b2c3d4e5f67890-abcd1234";
	test.each([
		["bedrock-runtime", RUNTIME_URL, true],
		["templated bedrock-mantle", "https://bedrock-mantle.{region}.api.aws/openai/v1", true],
		["non-Bedrock custom host", "https://llm.example.com/openai/v1", false],
		["proxy embedding the Bedrock host", `https://proxy.example.com/${RUNTIME_HOST}/openai/v1`, false],
		["Bedrock Anthropic route", `https://${RUNTIME_HOST}/anthropic`, false],
		["Bedrock root", `https://${RUNTIME_HOST}`, false],
		["bedrock-runtime FIPS", "https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com/openai/v1", true],
		["bedrock-mantle documented /v1 base", "https://bedrock-mantle.us-east-1.api.aws/v1", true],
		// Only Mantle serves the OpenAI APIs at `/v1`; runtime keeps them under `/openai`.
		["bedrock-runtime /v1", `https://${RUNTIME_HOST}/v1`, false],
		["bedrock-runtime PrivateLink", `https://${VPCE}.bedrock-runtime.us-east-1.vpce.amazonaws.com/openai/v1`, true],
		[
			"bedrock-mantle zonal PrivateLink",
			`https://${VPCE}-us-east-1a.bedrock-mantle.us-east-1.vpce.amazonaws.com/v1`,
			true,
		],
		[
			"another PrivateLink service",
			`https://${VPCE}.bedrock-agent-runtime.us-east-1.vpce.amazonaws.com/openai/v1`,
			false,
		],
		["plain HTTP", `http://${RUNTIME_HOST}/openai/v1`, false],
	] as const)(
		"enables native V1 and V2 compaction without opt-in only on OpenAI routes: %s",
		(_route, baseUrl, expected) => {
			const model = makeBedrockModel(baseUrl);
			expect(shouldUseOpenAiRemoteCompaction(model)).toBe(expected);
			expect(shouldUseCompactionV2Streaming(model)).toBe(expected);
		},
	);

	test.each([
		[
			"the Chat Completions API",
			makeModel("openai-completions", { provider: "bedrock-openai", baseUrl: RUNTIME_URL }),
			false,
			false,
		],
		["an explicit disable", makeBedrockModel(RUNTIME_URL, { remoteCompaction: { enabled: false } }), false, false],
		[
			"an explicit V2 disable",
			makeBedrockModel(RUNTIME_URL, { remoteCompaction: { v2StreamingEnabled: false } }),
			true,
			false,
		],
	] as const)("narrows the Bedrock default for %s", (_name, model, v1, v2) => {
		expect(shouldUseOpenAiRemoteCompaction(model)).toBe(v1);
		expect(shouldUseCompactionV2Streaming(model)).toBe(v2);
	});

	test("sends V1 compaction for a templated Mantle model to the regional endpoint with the bearer token", async () => {
		const { fetch, requests } = recordFetch();

		await withAwsEnv({ AWS_REGION: "eu-west-2" }, () =>
			requestOpenAiRemoteCompaction(mantleModel(), "mantle-token", INPUT, "instructions", undefined, { fetch }),
		);

		expect(requests[0]?.url).toBe("https://bedrock-mantle.eu-west-2.api.aws/openai/v1/responses/compact");
		expect(requests[0]?.headers.get("authorization")).toBe("Bearer mantle-token");
	});

	test("signs V2 compaction for a templated Mantle model with SigV4 when no bearer token exists", async () => {
		const model = mantleModel();
		const { fetch, requests } = recordFetch();

		await withAwsEnv(
			{
				AWS_REGION: "us-west-2",
				AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
				AWS_SECRET_ACCESS_KEY: "secret",
				AWS_CONFIG_FILE: "/nonexistent/aws-config",
				AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/aws-credentials",
				AWS_EC2_METADATA_DISABLED: "true",
			},
			() => requestCompactionV2Streaming(model, NO_AUTH_SENTINEL, v2Request(model), undefined, { fetch }),
		);

		expect(requests[0]?.url).toBe("https://bedrock-mantle.us-west-2.api.aws/openai/v1/responses");
		expect(requests[0]?.headers.get("authorization")).toContain("/us-west-2/bedrock-mantle/aws4_request");
	});

	test("sends lazily resolved configured headers instead of a keyless bearer", async () => {
		const model: Model<"openai-responses"> = {
			...makeBedrockModel(RUNTIME_URL, { provider: "bedrock-lazy-headers" }),
			resolveHeaders: async () => ({ Authorization: "Bearer lazy-token" }),
		};
		const { fetch, requests } = recordFetch();

		await compactBothProtocols(model, NO_AUTH_SENTINEL, fetch);

		expect(requests.map(request => request.headers.get("authorization"))).toEqual([
			"Bearer lazy-token",
			"Bearer lazy-token",
		]);
	});

	test("routes compaction through the provider proxy", async () => {
		const model = makeBedrockModel(RUNTIME_URL, { provider: "compaction-proxy-test" });
		const { fetch, requests } = recordFetch();

		await withEnv(
			{ PI_PROXY_COMPACTION_PROXY_TEST: "http://proxy.example.test:8080" },
			() => compactBothProtocols(model, "test-key", fetch),
			__resetProxyCache,
		);

		expect(requests.map(request => request.proxy)).toEqual([
			"http://proxy.example.test:8080",
			"http://proxy.example.test:8080",
		]);
	});
});

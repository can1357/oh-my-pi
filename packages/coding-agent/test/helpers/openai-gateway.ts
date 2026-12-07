import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { TempDir } from "@oh-my-pi/pi-utils";

/**
 * A model gateway that serves Anthropic Messages at `/v1/messages` and OpenAI Responses at `/v1/responses`,
 * configured as a deployment's `models.yml` declares it. The host is neither loopback nor `.local`, so the
 * catalog treats it as a remote proxy.
 */
export const GATEWAY = "http://gateway.example.test:4000";
export const RESPONSES_GATEWAY_BASE_URL = `${GATEWAY}/v1`;
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/** The gateway's claude-opus-5-5 on Anthropic Messages. */
export function gatewayModelsYml(): string {
	return `providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    compat:
      replayUnsignedThinking: false
      supportsLongCacheRetention: true
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`;
}

/**
 * `gatewayModelsYml()` plus an `openai` Responses provider at `baseUrl` with GPT-6.2 Sol, GPT-6.2 Astra and
 * GPT-6.1 Sol. `supportsDeveloperRole` adds the per-model developer-role override a proxy needs.
 */
function appendOnlyModelsYml(baseUrl: string, supportsDeveloperRole: boolean): string {
	const developerRole = supportsDeveloperRole ? "        compat: {supportsDeveloperRole: true}\n" : "";
	return `${gatewayModelsYml()}  openai:
    baseUrl: ${baseUrl}
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    compat:
      statefulResponses: false
    models:
      - id: gpt-6.2-sol
        name: GPT-6.2 Sol
        reasoning: true
        input: [text, image]
        contextWindow: 922000
        maxTokens: 128000
        cost: {input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5}
${developerRole}      - id: gpt-6.2-astra
        name: GPT-6.2 Astra
        reasoning: true
        input: [text, image]
        contextWindow: 922000
        maxTokens: 128000
        cost: {input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10}
${developerRole}      - id: gpt-6.1-sol
        reasoning: true
`;
}

/** The OpenAI models behind the gateway's Responses path. */
export function appendOnlyGatewayModelsYml(supportsDeveloperRole = true): string {
	return appendOnlyModelsYml(RESPONSES_GATEWAY_BASE_URL, supportsDeveloperRole);
}

/** The same OpenAI models on the platform endpoint. */
export function apiOpenAIModelsYml(supportsDeveloperRole = true): string {
	return appendOnlyModelsYml(OPENAI_BASE_URL, supportsDeveloperRole);
}

/**
 * The `createAgentSession` options every gateway session passes: `tempDir` as its working and agent directory,
 * and no extension discovery, prompt templates, slash commands, MCP, LSP or Python preflight. A process the test
 * spawns passes the test's directory as `{ path }`.
 */
export function gatewaySessionOptions(tempDir: Pick<TempDir, "path">): CreateAgentSessionOptions {
	return {
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		disableExtensionDiscovery: true,
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	};
}

/** A message of a `/v1/messages` request. */
export interface WireMessage {
	role: string;
	content: unknown;
}

/** A request body as far as the tests read it, on the gateway's Anthropic or OpenAI APIs. */
export interface GatewayRequest {
	/** The system prompt of a `/v1/messages` request. */
	system?: unknown;
	/** The system prompt a Responses request sends as its instructions. */
	instructions?: unknown;
	tools?: unknown[];
	/** The messages of a `/v1/messages` request. */
	messages?: WireMessage[];
	/** The input items of a Responses request. */
	input?: ResponsesInputItem[];
	reasoning?: unknown;
	text?: unknown;
}

/** Responses input includes non-message items, such as tool declarations and effort updates. */
export interface ResponsesInputItem {
	type?: string;
	role?: string;
	content?: unknown;
	tools?: unknown[];
	reasoning?: unknown;
	output?: unknown;
	arguments?: unknown;
}

/** The request parts in the order the Responses prompt cache reads them. */
const RESPONSES_PARTS = ["tools", "instructions", "input", "reasoning", "text"] as const;
const utf8 = new TextEncoder();

/** The zero-based byte offset of the first mismatch, including the end of a shorter serialization. */
export function firstSerializedDifference(
	expected: string | undefined,
	actual: string | undefined,
): number | undefined {
	if (expected === actual) return undefined;
	const before = utf8.encode(expected);
	const after = utf8.encode(actual);
	let shared = 0;
	while (shared < before.length && before[shared] === after[shared]) shared++;
	return shared;
}

/**
 * Where `later` stops repeating `earlier` in cache order, as `first difference at byte <n> in <part> block <i>`,
 * ignoring only input items `later` appends. The byte offset is cumulative across the compared blocks, and the
 * blocks are compared raw, cache markers included. Undefined when `later` repeats all of `earlier`.
 */
export function firstResponsesDifference(earlier: GatewayRequest, later: GatewayRequest): string | undefined {
	let offset = 0;
	for (const part of RESPONSES_PARTS) {
		const before = earlier[part];
		const after = later[part];
		const was = before === undefined ? [] : Array.isArray(before) ? before : [before];
		const now = after === undefined ? [] : Array.isArray(after) ? after : [after];
		const length = part === "input" ? was.length : Math.max(was.length, now.length);
		for (let block = 0; block < length; block++) {
			const expected = JSON.stringify(was[block]);
			const difference = firstSerializedDifference(expected, JSON.stringify(now[block]));
			if (difference !== undefined)
				return `first difference at byte ${offset + difference} in ${part} block ${block}`;
			offset += Buffer.byteLength(expected ?? "");
		}
		if (part !== "input" && (before === undefined) !== (after === undefined)) {
			return `first difference at byte ${offset} in ${part} block 0`;
		}
	}
	return undefined;
}

/** Whether `later` repeats every part of `earlier` and only appends input. */
export function continuesResponsesPrefix(earlier: GatewayRequest, later: GatewayRequest): boolean {
	return firstResponsesDifference(earlier, later) === undefined;
}

/** Every text a wire value carries: text blocks, string contents and nested tool results. */
export function textOf(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(textOf).join("\n");
	if (typeof value !== "object" || value === null) return "";
	const record = value as Record<string, unknown>;
	return [record.text, record.content, record.output].map(textOf).join("\n");
}

/** `reply`, whose stream sends nothing until `released` settles: the request stays in flight until then. */
export function heldOpen(reply: Response, released: Promise<void>): Response {
	const body = reply.arrayBuffer();
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			await released;
			controller.enqueue(new Uint8Array(await body));
			controller.close();
		},
	});
	return new Response(stream, { status: reply.status, headers: reply.headers });
}

function eventStream(events: readonly (object | string)[], named = false): Response {
	const body = events
		.map(event => {
			const data = typeof event === "string" ? event : JSON.stringify(event);
			const name = named && typeof event === "object" && "type" in event ? `event: ${String(event.type)}\n` : "";
			return `${name}data: ${data}\n\n`;
		})
		.join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A streamed `/v1/messages` reply of one content block, the gateway's `turn`th; 100 tokens written to the cache. */
function messagesAnswer(turn: number, block: Record<string, unknown>, deltas: unknown[], stopReason: string): Response {
	return eventStream(
		[
			{
				type: "message_start",
				message: {
					id: `msg_${turn}`,
					type: "message",
					role: "assistant",
					content: [],
					model: "claude-opus-5-5",
					stop_reason: null,
					stop_sequence: null,
					usage: {
						input_tokens: 10,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 100,
						cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100 },
					},
				},
			},
			{ type: "content_block_start", index: 0, content_block: block },
			...deltas.map(delta => ({ type: "content_block_delta", index: 0, delta })),
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: stopReason, stop_sequence: null },
				usage: { output_tokens: 3 },
			},
			{ type: "message_stop" },
		],
		true,
	);
}

/** A streamed `/v1/messages` text reply. */
export function messagesTextAnswer(turn: number, text: string): Response {
	return messagesAnswer(turn, { type: "text", text: "" }, [{ type: "text_delta", text }], "end_turn");
}

/** A streamed `/v1/messages` reply calling `name` with `input`. */
export function messagesToolCallAnswer(turn: number, name: string, input: Record<string, unknown>): Response {
	return messagesAnswer(
		turn,
		{ type: "tool_use", id: `toolu_${turn}`, name, input: {} },
		[{ type: "input_json_delta", partial_json: JSON.stringify(input) }],
		"tool_use",
	);
}

function responsesAnswer(turn: number, added: object, done: object, deltas: object[] = []): Response {
	return eventStream([
		{ type: "response.output_item.added", output_index: 0, item: added },
		...deltas,
		{ type: "response.output_item.done", output_index: 0, item: done },
		{
			type: "response.completed",
			response: {
				id: `resp_${turn}`,
				status: "completed",
				usage: {
					input_tokens: 110,
					output_tokens: 3,
					total_tokens: 113,
					input_tokens_details: { cached_tokens: 100 },
				},
			},
		},
	]);
}

/** A streamed Responses text reply that read 100 of its request's 110 prompt tokens from the cache. */
export function responsesTextAnswer(turn: number, text: string): Response {
	const message = { type: "message", id: `msg_${turn}`, role: "assistant" };
	return responsesAnswer(
		turn,
		{ ...message, status: "in_progress", content: [] },
		{ ...message, status: "completed", content: [{ type: "output_text", text }] },
		[{ type: "response.output_text.delta", item_id: message.id, output_index: 0, content_index: 0, delta: text }],
	);
}

/** A streamed Responses reply calling `name` with `args`. */
export function responsesToolCallAnswer(turn: number, name: string, args: Record<string, unknown>): Response {
	const call = { type: "function_call", id: `fc_${turn}`, call_id: `call_${turn}`, name };
	return responsesAnswer(
		turn,
		{ ...call, status: "in_progress", arguments: "" },
		{ ...call, status: "completed", arguments: JSON.stringify(args) },
	);
}

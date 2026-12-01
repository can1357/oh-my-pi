import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type as schemaType } from "@oh-my-pi/omptype";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	ProviderSessionState,
	Tool,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as piUtils from "@oh-my-pi/pi-utils";
import { endpoint, type ResponsesWireEvent, send, sse, textEvents } from "./fixtures/openai-responses-server";
import { withOfficialVendorEndpoints } from "./helpers";
import { assistantMessage, captureRequest, responsesModel, toolResult, type WireItem } from "./helpers/tai4";

withOfficialVendorEndpoints();

// The Responses API sets `created_by` on output items (and on each entry of a
// `shell_call_output` item's `output`) and refuses a request whose input item
// holds it: `400 Unknown parameter: 'input[7].created_by'`. Stored output items
// are replayed, so every replay path must drop the key, at any value.

/** A stored item's `created_by`: a string, `null` (seen live on a compaction item), or absent. */
type CreatedBy = string | null | undefined;

const CREATED_BY_VALUES = [
	["a string", "resp_creator"],
	["null", null],
] as const;
const SYSTEM_PROMPT = ["You are a helpful assistant."];
const LOOKUP_TOOL: Tool = {
	name: "lookup",
	description: "Look something up",
	parameters: schemaType({ query: "string" }),
};
const httpModel = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;

const cleanups: Array<() => unknown> = [];

beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	vi.restoreAllMocks();
});

function withCreatedBy<T extends WireItem>(item: T, createdBy: CreatedBy): T {
	return createdBy === undefined ? item : { ...item, created_by: createdBy };
}

/** Where an item list holds its own `created_by` key: an item's top level, or a `shell_call_output` entry. */
function createdByPaths(items: readonly unknown[]): string[] {
	const paths: string[] = [];
	for (const [index, item] of items.entries()) {
		if (!piUtils.isRecord(item)) continue;
		if (Object.hasOwn(item, "created_by")) paths.push(`[${index}]`);
		if (item.type !== "shell_call_output" || !Array.isArray(item.output)) continue;
		for (const [entryIndex, entry] of item.output.entries()) {
			if (piUtils.isRecord(entry) && Object.hasOwn(entry, "created_by"))
				paths.push(`[${index}].output[${entryIndex}]`);
		}
	}
	return paths;
}

function inputOf(request: WireItem | undefined): WireItem[] {
	if (!Array.isArray(request?.input)) throw new Error("expected a request with an input list");
	return request.input as WireItem[];
}

function expectOne(input: WireItem[], type: string, key: string, value: string): void {
	expect(input.filter(item => item.type === type && item[key] === value)).toHaveLength(1);
}

function storedItems(message: AssistantMessage): unknown[] {
	const payload = message.providerPayload;
	if (payload?.type !== "openaiResponsesHistory") throw new Error("expected stored OpenAI Responses items");
	return payload.items;
}

function toolResultFor(message: AssistantMessage, text: string): ToolResultMessage {
	const call = message.content.find((block): block is ToolCall => block.type === "toolCall");
	if (!call) throw new Error(`expected a tool call in the turn (stop reason ${message.stopReason})`);
	return toolResult(call.id, call.name, text, { timestamp: message.timestamp + 1 });
}

/** One response's output as the API returns it: a hosted shell call and its output, then a function call. */
function turnItems(tag: string, createdBy: CreatedBy): WireItem[] {
	const entry = withCreatedBy(
		{ stdout: "README.md\n", stderr: "", outcome: { type: "exit", exit_code: 0 } },
		createdBy,
	);
	const call_id = `call_shell_${tag}`;
	return [
		{ id: `sh_${tag}`, type: "shell_call", call_id, action: { commands: ["ls"] } },
		{ id: `sho_${tag}`, type: "shell_call_output", call_id, output: [entry] },
		{
			id: `fc_${tag}`,
			type: "function_call",
			call_id: `call_${tag}`,
			name: "lookup",
			arguments: '{"query":"readme"}',
		},
	].map(item => withCreatedBy(item, createdBy));
}

function outputEvents(responseId: string, items: WireItem[]): ResponsesWireEvent[] {
	const usage = { input_tokens: 5, output_tokens: 3, total_tokens: 8 };
	return [
		{ type: "response.created", response: { id: responseId } },
		...items.flatMap((item, output_index) => [
			{ type: "response.output_item.added", output_index, item },
			{ type: "response.output_item.done", output_index, item },
		]),
		{ type: "response.completed", response: { id: responseId, status: "completed", output: items, usage } },
	];
}

/** Turns 1 and 2 answer with items that carry `created_by`; turn 3 answers with text. */
function respond(index: number, createdBy: CreatedBy): ResponsesWireEvent[] {
	if (index === 3) return textEvents("Done", `resp_${index}`);
	return outputEvents(`resp_${index}`, turnItems(`t${index}`, createdBy));
}

/** A summary message carrying stored items as its replacement history. */
function summaryWith(provider: string, items: WireItem[]): UserMessage {
	return {
		role: "user",
		content: "Summary of the earlier conversation",
		providerPayload: createOpenAIResponsesHistoryPayload(provider, items, false),
		timestamp: 0,
	};
}

/** A compaction's replacement history, as stored: an earlier call, its output and the compaction item. */
function replacementHistory(provider: string, createdBy: CreatedBy): UserMessage {
	return summaryWith(provider, [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "Earlier request" }] },
		...[
			{ id: "fc_earlier", type: "function_call", call_id: "call_earlier", name: "lookup", arguments: "{}" },
			{ id: "fco_earlier", type: "function_call_output", call_id: "call_earlier", output: "earlier" },
			{ id: "cmp_earlier", type: "compaction", encrypted_content: "enc_earlier" },
		].map(item => withCreatedBy(item, createdBy)),
	]);
}

// Routes that chain: the HTTP previous_response_id chain and both WebSocket sessions.

interface ChainRoute {
	provider: string;
	turn(context: Context, providerSessionState: Map<string, ProviderSessionState>): Promise<AssistantMessage>;
	requests(): WireItem[];
}

const chainOptions = { apiKey: "not-a-secret", sessionId: "created-by" };

/** A route answering over the loopback fixture on `transport`; `turn` streams against its base URL. */
function loopbackRoute(
	createdBy: CreatedBy,
	provider: string,
	transport: "http" | "ws",
	turn: (origin: string, context: Context, options: typeof chainOptions & StateOption) => Promise<AssistantMessage>,
): ChainRoute {
	const wire = endpoint((socket, _body, index) => send(socket, respond(index, createdBy)), {
		httpResponse: (_body, index) => sse(respond(index, createdBy)),
	});
	const sessions: Array<Map<string, ProviderSessionState>> = [];
	cleanups.push(async () => {
		for (const session of sessions) for (const state of session.values()) state.close();
		await wire.server.stop(true);
	});
	return {
		provider,
		turn: (context, providerSessionState) => {
			sessions.push(providerSessionState);
			return turn(`http://127.0.0.1:${wire.server.port}`, context, { ...chainOptions, providerSessionState });
		},
		requests: () => (transport === "http" ? wire.httpRequests : wire.requests.map(request => request.body)),
	};
}

type StateOption = { providerSessionState: Map<string, ProviderSessionState> };

const httpRoute = (createdBy: CreatedBy) =>
	loopbackRoute(createdBy, "openai", "http", (origin, context, options) => {
		const model = { ...httpModel, baseUrl: `${origin}/v1` };
		return streamOpenAIResponses(model, context, { ...options, statefulResponses: true }).result();
	});

const webSocketRoute = (createdBy: CreatedBy) =>
	loopbackRoute(createdBy, "openai", "ws", (origin, context, options) => {
		const model = { ...httpModel, baseUrl: `${origin}/v1` };
		return streamOpenAIResponses(model, context, { ...options, preferWebsockets: true }).result();
	});

const codexClaims = { "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } };
const codexWebSocketRoute = (createdBy: CreatedBy) =>
	loopbackRoute(createdBy, "openai-codex", "ws", (origin, context, options) => {
		const model = responsesModel<"openai-codex-responses">({
			id: "gpt-5.3-codex-spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: `${origin}/backend-api/codex`,
			preferWebsockets: true,
		});
		const apiKey = `aaa.${Buffer.from(JSON.stringify(codexClaims), "utf8").toBase64()}.bbb`;
		return streamOpenAICodexResponses(model, context, { ...options, apiKey }).result();
	});

/**
 * Turn 1 stores a response whose items carry `created_by`. In a new session,
 * turn 2 replays everything in full and its response carries the field again;
 * turn 3 must chain on turn 2's response with only the new tool result.
 */
async function runChain(route: ChainRoute, createdBy: CreatedBy) {
	const messages: Message[] = [
		replacementHistory(route.provider, createdBy),
		{ role: "user", content: "Find the readme", timestamp: 1 },
	];
	const context = (): Context => ({ systemPrompt: SYSTEM_PROMPT, messages: [...messages], tools: [LOOKUP_TOOL] });
	const first = await route.turn(context(), new Map());
	messages.push(first, toolResultFor(first, "one"));
	const session = new Map<string, ProviderSessionState>();
	const second = await route.turn(context(), session);
	messages.push(second, toolResultFor(second, "two"));
	expect((await route.turn(context(), session)).stopReason).toBe("stop");
	return { requests: route.requests(), stored: [...storedItems(first), ...storedItems(second)] };
}

describe.each([
	["the HTTP route", httpRoute],
	["the Responses WebSocket session", webSocketRoute],
	["the Codex WebSocket session", codexWebSocketRoute],
] as const)("created_by on %s", (_route, makeRoute) => {
	it.each(CREATED_BY_VALUES)(
		"replays stored items without created_by (%s) and still chains the next request",
		async (_label, createdBy) => {
			const run = await runChain(makeRoute(createdBy), createdBy);
			const control = await runChain(makeRoute(undefined), undefined);
			// The stub's created_by reached the stored items, so the probe can see it.
			expect(createdByPaths(run.stored)).toHaveLength(8);
			expect(run.requests).toHaveLength(3);
			const inputs = run.requests.map(inputOf);
			for (const input of inputs) expect(createdByPaths(input)).toEqual([]);
			const [, full, chained] = inputs;
			expect(run.requests[1]?.previous_response_id).toBeUndefined();
			expectOne(full, "function_call", "call_id", "call_t1");
			expectOne(full, "shell_call_output", "call_id", "call_shell_t1");
			expectOne(full, "function_call_output", "call_id", "call_earlier");
			expectOne(full, "compaction", "encrypted_content", "enc_earlier");
			expect(run.requests[2]?.previous_response_id).toBe("resp_2");
			expect(chained.map(item => item.type)).toEqual(["function_call_output"]);
			// Nothing but created_by changed.
			expect(inputs).toEqual(control.requests.map(inputOf));
		},
	);
});

// Azure: no native history of its own, only replayed payloads.

const azureModel = responsesModel<"azure-openai-responses">({
	id: "gpt-5-mini",
	api: "azure-openai-responses",
	provider: "azure",
	baseUrl: "https://example.openai.azure.com/openai/v1",
	reasoning: false,
});

async function azureInput(createdBy: CreatedBy): Promise<WireItem[]> {
	const assistant = assistantMessage(
		azureModel,
		[{ type: "toolCall", id: "call_t1|fc_t1", name: "lookup", arguments: { query: "readme" } }],
		{ providerPayload: createOpenAIResponsesHistoryPayload("azure", turnItems("t1", createdBy)), timestamp: 2 },
	);
	const messages: Message[] = [
		replacementHistory("azure", createdBy),
		{ role: "user", content: "Find the readme", timestamp: 1 },
		assistant,
		toolResultFor(assistant, "one"),
	];
	return inputOf(await captureRequest(azureModel, { systemPrompt: SYSTEM_PROMPT, messages, tools: [LOOKUP_TOOL] }));
}

it.each(CREATED_BY_VALUES)(
	"created_by on the Azure route: replays a replacement history and a stored turn without created_by (%s)",
	async (_label, createdBy) => {
		const input = await azureInput(createdBy);
		expect(createdByPaths(input)).toEqual([]);
		expectOne(input, "compaction", "encrypted_content", "enc_earlier");
		expectOne(input, "shell_call_output", "call_id", "call_shell_t1");
		expect(input).toEqual(await azureInput(undefined));
	},
);

// Item types no adapter rebuilds, and a tool parameter named created_by.

const SEARCHED_TOOLS = [
	{
		type: "function",
		name: "find_owner",
		description: "Find who created a record",
		parameters: { type: "object", properties: { created_by: { type: "string" } }, required: ["created_by"] },
		strict: false,
	},
];

/** Stored items of types that no replay adapter rebuilds for a model with freeform tools and computer use. */
function otherTypeItems(createdBy: CreatedBy): WireItem[] {
	const screenshot = { type: "computer_screenshot", image_url: "data:image/png;base64,ZmFrZQ==" };
	const tools = structuredClone(SEARCHED_TOOLS);
	return [
		{ type: "custom_tool_call", call_id: "call_custom", name: "apply_patch", input: "*** Begin Patch\n" },
		{ type: "custom_tool_call_output", call_id: "call_custom", output: "patched" },
		{ type: "computer_call", call_id: "call_computer", action: { type: "screenshot" }, pending_safety_checks: [] },
		{ type: "computer_call_output", call_id: "call_computer", output: screenshot },
		{ type: "tool_search_call", call_id: "call_search", arguments: { query: "owner" }, execution: "client" },
		{ type: "tool_search_output", call_id: "call_search", execution: "client", tools },
		{ type: "future_output_item", detail: "kept as stored" },
	].map(item => withCreatedBy({ ...item, status: "completed" }, createdBy));
}

async function otherTypesInput(createdBy: CreatedBy): Promise<WireItem[]> {
	const model: Model<"openai-responses"> = { ...httpModel, applyPatchToolType: "freeform", supportsComputerUse: true };
	const messages: Message[] = [
		summaryWith("openai", otherTypeItems(createdBy)),
		{ role: "user", content: "Continue", timestamp: 1 },
	];
	const context = { systemPrompt: SYSTEM_PROMPT, messages, tools: [LOOKUP_TOOL] };
	return inputOf(await captureRequest(model, context, { sessionId: "created-by" }));
}

it.each(CREATED_BY_VALUES)(
	"drops created_by (%s) from custom tool, computer, tool search and undeclared item types, keeping a tool parameter named created_by",
	async (_label, createdBy) => {
		expect(createdByPaths(otherTypeItems(createdBy))).toHaveLength(7);
		const input = await otherTypesInput(createdBy);
		expect(createdByPaths(input)).toEqual([]);
		// Replay drops item ids, so each type is found by its call id or, for the undeclared one, by type.
		for (const item of otherTypeItems(undefined)) {
			expect(input.filter(found => found.type === item.type && found.call_id === item.call_id)).toHaveLength(1);
		}
		expect(input.find(item => item.type === "tool_search_output")?.tools).toEqual(SEARCHED_TOOLS);
		expect(input).toEqual(await otherTypesInput(undefined));
	},
);

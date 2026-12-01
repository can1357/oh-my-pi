/**
 * With `OPENAI_BASE_URL` set, a built-in `openai` model sends what the model a
 * provider file builds for that URL sends: every flag derived from the official
 * address (official endpoint, stateful chaining, text verbosity, long prompt
 * cache retention, native computer use) follows the address the request goes to.
 */
import { describe, expect, it } from "bun:test";
import { stream } from "@oh-my-pi/pi-ai";
import { reachesBudgetedHost, reachesOfficialEndpoint } from "@oh-my-pi/pi-ai/providers/anthropic-state";
import type { Api, FetchImpl, Model, ProviderSessionState, Tool, UserMessage } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { withEnv } from "./helpers";

const OPENAI_VARIABLE_URL = "http://127.0.0.1:41001/v1";
const OPENAI_KEY = "sk-test-openai-key";

const VARIABLES = [
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_CLIENT_CERT",
	"CLAUDE_CODE_CLIENT_KEY",
] as const;
type Variables = Partial<Record<(typeof VARIABLES)[number], string>>;

/** `withEnv` overrides that set exactly `values` among {@link VARIABLES} and delete the rest. */
function exactly(values: Variables): Record<string, string | undefined> {
	return Object.fromEntries(VARIABLES.map(name => [name, values[name]]));
}

interface SentRequest {
	readonly url: string;
	readonly authorization: string | null;
	readonly body: Record<string, unknown>;
}

function decodeBody(init: RequestInit | undefined): Record<string, unknown> {
	const text = requestBodyText(init);
	if (text === undefined) return {};
	const parsed: unknown = JSON.parse(text);
	return parsed && typeof parsed === "object" ? Object.fromEntries(Object.entries(parsed)) : {};
}

function sse(events: readonly unknown[]): Response {
	const text = events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");
	return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function responsesTurn(turn: number): Response {
	const id = `resp_${turn}`;
	const text = `Answer ${turn}`;
	return sse([
		{ type: "response.created", response: { id } },
		{
			type: "response.output_item.added",
			item: { type: "message", id: `msg_${id}`, role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: text },
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: `msg_${id}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text }],
			},
		},
		{
			type: "response.completed",
			response: {
				id,
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	]);
}

function completionsTurn(turn: number): Response {
	const chunk = { id: `chatcmpl-${turn}`, object: "chat.completion.chunk", created: 0, model: "gpt-4o-mini" };
	return sse([
		{ ...chunk, choices: [{ index: 0, delta: { content: `Answer ${turn}` } }] },
		{
			...chunk,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
		},
		"[DONE]",
	]);
}

const COMPUTER_TOOL: Tool = {
	name: "computer",
	description: "Control the desktop",
	parameters: { type: "object", properties: {} },
	native: { type: "computer" },
};

interface TurnOptions {
	readonly textVerbosity?: "low" | "medium" | "high";
	readonly cacheRetention?: "short" | "long";
	readonly tools?: Tool[];
}

/** Two turns of one session through `stream()`; the second replays the first reply. */
async function twoTurns(model: Model<Api>, variables: Variables, options: TurnOptions = {}): Promise<SentRequest[]> {
	const sent: SentRequest[] = [];
	await withEnv(exactly(variables), async () => {
		const fetch: FetchImpl = async (input, init) => {
			const headers = new Headers(init?.headers);
			sent.push({
				url: String(input),
				authorization: headers.get("authorization"),
				body: decodeBody(init),
			});
			return model.api === "openai-completions" ? completionsTurn(sent.length) : responsesTurn(sent.length);
		};
		const streamOptions = {
			apiKey: OPENAI_KEY,
			sessionId: "flags-session",
			providerSessionState: new Map<string, ProviderSessionState>(),
			fetch,
			...(options.textVerbosity ? { textVerbosity: options.textVerbosity } : {}),
			...(options.cacheRetention ? { cacheRetention: options.cacheRetention } : {}),
		};
		const systemPrompt = ["You are a helpful assistant."];
		const first: UserMessage = { role: "user", content: "First question", timestamp: 1000 };
		const second: UserMessage = { role: "user", content: "Second question", timestamp: 1001 };
		const reply = await stream(
			model,
			{ systemPrompt, messages: [first], tools: options.tools },
			streamOptions,
		).result();
		await stream(
			model,
			{ systemPrompt, messages: [first, reply, second], tools: options.tools },
			streamOptions,
		).result();
	});
	return sent;
}

/** The address-derived fields a request to a provider-file address never carries. */
function officialOnlyFields(request: SentRequest): string[] {
	const { body } = request;
	const fields: string[] = [];
	const text = body.text;
	if (text && typeof text === "object" && "verbosity" in text) fields.push("text.verbosity");
	if (body.prompt_cache_retention !== undefined) fields.push("prompt_cache_retention");
	if (body.prompt_cache_options !== undefined) fields.push("prompt_cache_options");
	const tools = Array.isArray(body.tools) ? body.tools : [];
	if (tools.some(tool => tool && typeof tool === "object" && "type" in tool && tool.type === "computer")) {
		fields.push("computer tool");
	}
	return fields;
}

/** The model a provider file builds when it names `OPENAI_BASE_URL`'s value as `baseUrl`. */
function providerFileModel(model: Model<Api>): Model<Api> {
	return buildModel({ ...toModelSpec(model), baseUrl: OPENAI_VARIABLE_URL });
}

const RESPONSES_MODEL = getBundledModel("openai", "gpt-5.4");
const COMPLETIONS_MODEL = buildModel({
	...toModelSpec(getBundledModel("openai", "gpt-4o-mini")),
	api: "openai-completions",
});
const F4_OPTIONS: TurnOptions = { textVerbosity: "low", cacheRetention: "long", tools: [COMPUTER_TOOL] };

describe("OPENAI_BASE_URL and the official-endpoint flags", () => {
	it("F1 with OPENAI_BASE_URL set, a built-in openai model does not reach the official endpoint", async () => {
		const openai = getBundledModel("openai", "gpt-5-mini");
		const codex = getBundledModel("openai-codex", "gpt-5.6-sol");
		const flags = (model: Model<Api>) => ({
			official: reachesOfficialEndpoint(model),
			budgeted: reachesBudgetedHost(model),
		});
		/** The flags of both models with exactly `values` set. */
		const flagsWith = async (values: Variables) => {
			const observed: Record<string, { official: boolean; budgeted: boolean }> = {};
			await withEnv(exactly(values), () => {
				observed.openai = flags(openai);
				observed.codex = flags(codex);
			});
			return observed;
		};
		const withVariable = await flagsWith({ OPENAI_BASE_URL: OPENAI_VARIABLE_URL });
		const withoutVariable = await flagsWith({});

		expect({ withVariable, withoutVariable }).toEqual({
			withVariable: { openai: { official: false, budgeted: false }, codex: withoutVariable.codex },
			withoutVariable: { openai: { official: true, budgeted: true }, codex: withoutVariable.codex },
		});
	});

	it("F2 with OPENAI_BASE_URL set, two Responses turns send no store:true and no previous_response_id", async () => {
		const sent = await twoTurns(RESPONSES_MODEL, { OPENAI_BASE_URL: OPENAI_VARIABLE_URL });

		expect(sent.map(({ body }) => ({ store: body.store, previous_response_id: body.previous_response_id }))).toEqual([
			{ store: false, previous_response_id: undefined },
			{ store: false, previous_response_id: undefined },
		]);
	});

	it("F3 with OPENAI_BASE_URL deleted, two Responses turns chain as today", async () => {
		const sent = await twoTurns(RESPONSES_MODEL, {});

		expect({
			firstStore: sent[0]?.body.store,
			secondPreviousResponseId: sent[1]?.body.previous_response_id,
			secondInput: sent[1]?.body.input,
		}).toMatchObject({
			firstStore: true,
			secondPreviousResponseId: "resp_1",
			secondInput: [{ role: "user", content: [{ type: "input_text", text: "Second question" }] }],
		});
	});

	it.each([
		["Responses", RESPONSES_MODEL],
		["Chat Completions", COMPLETIONS_MODEL],
	] as const)(
		"F4 with OPENAI_BASE_URL set, the %s request equals the request for the provider-file address",
		async (_api, model) => {
			const observed = await twoTurns(model, { OPENAI_BASE_URL: OPENAI_VARIABLE_URL }, F4_OPTIONS);
			const reference = await twoTurns(providerFileModel(model), {}, F4_OPTIONS);

			expect({ requests: observed, officialOnlyFields: observed.flatMap(officialOnlyFields) }).toEqual({
				requests: reference,
				officialOnlyFields: [],
			});
		},
	);
});

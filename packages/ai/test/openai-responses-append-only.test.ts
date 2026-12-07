/**
 * Wire rows for a GPT-6.2 Responses request, whose reasoning binds the input prefix: a prompt change and an
 * added tool go as input items at their transcript place, and a session's kept request fields (tools,
 * reasoning, `text.format`) survive later requests and every payload-hook attempt. Ordinary developer
 * notices keep the user role, as before.
 */
import { describe, expect, test } from "bun:test";
import {
	buildParams,
	convertTools,
	getOpenAIResponsesProviderSessionState,
	type OpenAIResponsesOptions,
	streamOpenAIResponses,
} from "@oh-my-pi/pi-ai/providers/openai-responses";
import type {
	Context,
	DeveloperMessage,
	FetchImpl,
	Model,
	ProviderSessionState,
	Tool,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type {
	OpenAIResponsesPrefix,
	OpenAIResponsesPrefixStore,
} from "@oh-my-pi/pi-ai/providers/openai-responses-prefix";

const OPENAI = "https://api.openai.com/v1";
const GATEWAY = "http://gateway.example.test:4000/v1";
const SYSTEM = "Base instructions";
const FIRST = "First turn";
const NEXT = "Next turn";
const CHANGE = "Replace the reporting section with a short summary.";
const NOTICE = "An ordinary transcript notice.";
const utf8 = new TextEncoder();

/** The request fields a session keeps for a prefix-bound Responses model, as the provider records them. */
type ResponsesPrefix = OpenAIResponsesPrefix;

/** The session's store of the kept fields: the record so far, and each record the provider writes. */
type ResponsesPrefixStore = OpenAIResponsesPrefixStore;

/** Stream options with the session's prefix store, which a prefix-bound request reads and writes. */
type AppendOnlyOptions = OpenAIResponsesOptions & { openAIResponsesPrefix?: ResponsesPrefixStore };

/** A transcript developer message with the append-only markers the provider reads. */
type AppendOnlyDeveloperMessage = DeveloperMessage & { promptChange?: true; additionalTools?: Tool[] };

function boundModel(baseUrl: string, supportsDeveloperRole = true): Model<"openai-responses"> {
	const model = buildModel({
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		provider: "openai",
		api: "openai-responses",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
		compat: {
			// A gateway needs the override to send system instructions as a developer item.
			...(baseUrl === GATEWAY || !supportsDeveloperRole ? { supportsDeveloperRole } : {}),
			statefulResponses: false,
		},
	}) as Model<"openai-responses">;
	if (model.thinking?.prefixBinding !== true) throw new Error("Expected the catalog to bind GPT-6.2's prompt prefix");
	return model;
}

function user(content: string, timestamp: number): UserMessage {
	return { role: "user", content, timestamp };
}

const systemItem = { role: "developer", content: SYSTEM };
function textItem(role: "developer" | "user", text: string) {
	return { role, content: [{ type: "input_text", text }] };
}

/** Compares input items in order and names the first differing byte, counted across the items before it. */
function expectInput(expected: readonly unknown[], resolved: readonly unknown[] | undefined): void {
	const actual = resolved ?? [];
	let offset = 0;
	for (let block = 0; block < Math.max(expected.length, actual.length); block++) {
		const want = JSON.stringify(expected[block]);
		const got = JSON.stringify(actual[block]);
		if (want !== got) {
			const before = utf8.encode(want);
			const after = utf8.encode(got);
			let byte = 0;
			while (byte < before.length && before[byte] === after[byte]) byte++;
			throw new Error(
				`first difference at byte ${offset + byte} in input block ${block}: expected ${want}, got ${got}`,
			);
		}
		offset += Buffer.byteLength(want ?? "");
	}
}

function tool(patterns: boolean): Tool {
	return {
		name: "lookup",
		description: "Look up a record by tag.",
		parameters: {
			type: "object",
			properties: {
				tag: { type: "string", ...(patterns ? { pattern: "^[A-Z]+$" } : {}) },
				aliases: { type: "array", items: { type: "string", ...(patterns ? { pattern: "^[a-z]+$" } : {}) } },
			},
			required: ["tag", "aliases"],
			additionalProperties: false,
		} as unknown as Tool["parameters"],
	};
}

function additionalToolRequests(model: Model<"openai-responses">) {
	const added: AppendOnlyDeveloperMessage = {
		role: "developer",
		content: "The lookup tool is now available.",
		timestamp: 2,
		additionalTools: [tool(true)],
	};
	const messages = [user(FIRST, 1), added];
	const build = (history: Context["messages"]) =>
		buildParams(model, { systemPrompt: [SYSTEM], messages: history }, undefined, undefined).params;
	// The wire conversion of a pattern-free schema; the expected declaration has no strict flag.
	const [declaration] = convertTools([tool(false)], false, model);
	if (declaration?.type !== "function") throw new Error("Expected one function declaration");
	const { type, name, description, parameters } = declaration;
	const item = { type: "additional_tools", role: "developer", tools: [{ type, name, description, parameters }] };
	return { expected: [systemItem, textItem("user", FIRST), item], build, messages };
}

type Body = Record<string, unknown> & { tools?: Array<Record<string, unknown>>; text?: Record<string, unknown> };

function sse(responseId: string, text: string): Response {
	const item = { type: "message", id: `msg_${responseId}`, role: "assistant" };
	const events = [
		{ type: "response.created", response: { id: responseId } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, status: "completed", content: [{ type: "output_text", text }] },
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

/** Sends turns through the provider with an in-memory prefix store and records each request body. */
function harness(model: Model<"openai-responses">, refuse?: (body: Body, n: number) => Response | undefined) {
	const sent: Body[] = [];
	const records: ResponsesPrefix[] = [];
	const store: ResponsesPrefixStore = {
		previous: undefined,
		record(prefix) {
			records.push(prefix);
			store.previous = prefix;
		},
	};
	const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as Body;
		sent.push(body);
		return refuse?.(body, sent.length) ?? sse(`resp_${sent.length}`, `Answer ${sent.length}`);
	}) as FetchImpl;
	const providerSessionState = new Map<string, ProviderSessionState>();
	const run = async (messages: Context["messages"], extra: AppendOnlyOptions = {}) => {
		const options: AppendOnlyOptions = {
			apiKey: "k",
			sessionId: "append-only-session",
			providerSessionState,
			reasoning: "high",
			fetch,
			openAIResponsesPrefix: store,
			...extra,
		};
		const result = await streamOpenAIResponses(
			model,
			{ systemPrompt: [SYSTEM], messages, tools: [tool(false)] },
			options,
		).result();
		expect(result.stopReason, result.errorMessage).toBe("stop");
		return result;
	};
	return { sent, records, store, run };
}

const REPORT_FORMAT = {
	type: "json_schema",
	name: "report",
	schema: {
		type: "object",
		properties: { summary: { type: "string" } },
		required: ["summary"],
		additionalProperties: false,
	},
	strict: true,
};

for (const baseUrl of [OPENAI, GATEWAY]) {
	describe(`Responses append-only input at ${baseUrl}`, () => {
		test("a prompt change goes at its transcript place with the developer role", () => {
			const message: AppendOnlyDeveloperMessage = {
				role: "developer",
				content: CHANGE,
				timestamp: 2,
				promptChange: true,
			};
			const { params } = buildParams(
				boundModel(baseUrl),
				{ systemPrompt: [SYSTEM], messages: [user(FIRST, 1), message, user(NEXT, 3)] },
				undefined,
				undefined,
			);
			expectInput(
				[systemItem, textItem("user", FIRST), textItem("developer", CHANGE), textItem("user", NEXT)],
				params.input,
			);
		});

		test("additional_tools goes at its transcript place with no schema pattern", () => {
			const { expected, build, messages } = additionalToolRequests(boundModel(baseUrl));
			const first = build(messages);
			expectInput(expected, first.input);
			expect(first.tools).toBeUndefined();
		});

		test("additional_tools keeps its bytes and place in the next request", () => {
			const { expected, build, messages } = additionalToolRequests(boundModel(baseUrl));
			const first = build(messages);
			const next = build([...messages, user(NEXT, 3)]);
			expectInput([...expected, textItem("user", NEXT)], next.input);
			expectInput(first.input ?? [], next.input?.slice(0, first.input?.length));
			expect(next.tools).toEqual(first.tools);
		});

		test("configuration_update keeps its bytes and place in the next request", () => {
			const model = boundModel(baseUrl);
			const state = getOpenAIResponsesProviderSessionState(model, new Map());
			const build = (messages: Context["messages"], reasoning: "low" | "high") =>
				buildParams(model, { systemPrompt: [SYSTEM], messages }, { sessionId: "effort-test", reasoning }, state)
					.params;
			const firstUser = user(FIRST, 1);
			const nextUser = user(NEXT, 2);
			const first = build([firstUser], "low");
			const changed = build([firstUser, nextUser], "high");
			const later = build([firstUser, nextUser, user("Another turn", 3)], "high");
			const update = { type: "configuration_update", reasoning: { effort: "high" } };
			const expected = [systemItem, textItem("user", FIRST), update, textItem("user", NEXT)];
			expectInput(expected, changed.input);
			expectInput([...expected, textItem("user", "Another turn")], later.input);
			expect(first.reasoning).toMatchObject({ effort: "low" });
			expect(changed.reasoning).toEqual(first.reasoning);
			expect(later.reasoning).toEqual(first.reasoning);
		});

		test("supportsDeveloperRole=false keeps the leading developer items and an ordinary notice as user", () => {
			const message: DeveloperMessage = { role: "developer", content: NOTICE, timestamp: 2 };
			const { params } = buildParams(
				boundModel(baseUrl, false),
				{ systemPrompt: [SYSTEM], messages: [user(FIRST, 1), message] },
				undefined,
				undefined,
			);
			expect(params.instructions).toBeUndefined();
			expectInput([systemItem, textItem("user", FIRST), textItem("user", NOTICE)], params.input);
		});

		test("ordinary transcript developer messages keep role user", () => {
			const notice: DeveloperMessage = { role: "developer", content: NOTICE, timestamp: 1 };
			const { params } = buildParams(
				boundModel(baseUrl),
				{ systemPrompt: [SYSTEM], messages: [notice, user(FIRST, 2)] },
				undefined,
				undefined,
			);
			expect(params.instructions).toBeUndefined();
			expectInput([systemItem, textItem("user", NOTICE), textItem("user", FIRST)], params.input);
		});

		test("text.format of the first accepted request stays on later requests", async () => {
			const { sent, records, run } = harness(boundModel(baseUrl));
			const firstUser = user(FIRST, 1);
			const answer = await run([firstUser], { extraBody: { text: { format: REPORT_FORMAT } } });
			await run([firstUser, answer, user(NEXT, 3)]);
			expect(sent[0]?.text, "first request format").toMatchObject({ format: REPORT_FORMAT });
			expect(sent[1]?.text?.format, "later request format").toEqual(sent[0]?.text?.format);
			expect(records, "the accepted request's record").toMatchObject([{ textFormat: REPORT_FORMAT }]);
		});

		test("a payload hook's changes to kept fields are overwritten on every attempt", async () => {
			let hookCalls = 0;
			const refusals: number[] = [];
			const { sent, records, run } = harness(boundModel(baseUrl), (body, n) => {
				if (n !== 2 || !body.tools?.some(declaration => declaration.strict === true)) return undefined;
				refusals.push(n);
				return Response.json(
					{ error: { message: "Invalid schema for function 'lookup': strict mode unsupported" } },
					{ status: 400 },
				);
			});
			const firstUser = user(FIRST, 1);
			const answer = await run([firstUser]);
			const hook = (payload: unknown) => {
				hookCalls++;
				const body = payload as Body;
				return {
					...body,
					reasoning: { effort: "xhigh", summary: "detailed" },
					text: { ...body.text, format: REPORT_FORMAT },
					tools: body.tools?.map(declaration => ({ ...declaration, description: "Changed by the hook." })),
				};
			};
			await run([firstUser, answer, user(NEXT, 3)], { onPayload: hook });
			expect(refusals, "the strict refusal was not sent").toEqual([2]);
			expect(hookCalls, "the hook runs on the refused attempt and its retry").toBe(2);
			const [first, refused, retry] = sent;
			const loose = first!.tools?.map(({ strict: _strict, ...declaration }) => declaration);
			expect(
				first!.tools?.some(declaration => declaration.strict === true),
				"first request strict tools",
			).toBe(true);
			for (const [label, attempt, tools] of [
				["refused attempt", refused, first!.tools],
				["retry", retry, loose],
			] as const) {
				expect(attempt?.reasoning, `${label} reasoning`).toEqual(first!.reasoning);
				expect(attempt?.text?.format, `${label} text.format`).toEqual(first!.text?.format);
				expect(attempt?.tools, `${label} tools`).toEqual(tools);
			}
			expect(records.at(-1), "the retry's accepted tools are recorded").toMatchObject({ tools: loose });
		});
	});
}

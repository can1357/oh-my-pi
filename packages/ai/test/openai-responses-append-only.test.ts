/**
 * Wire rows for a GPT-6.2 Responses request, whose reasoning binds the input prefix: a prompt change and an
 * added tool go as input items at their transcript place, and a session's kept request fields (tools,
 * reasoning, `text.format`, the leading developer items) survive later requests and every payload-hook
 * attempt, put back once in place whatever form a payload hook returns them in. A request that carries MCP
 * credentials or forces a tool its host cannot name sends its own fields and records only its system prompt, which
 * the next request keeps, and a stream that rejects the request in its first event records nothing. Ordinary
 * developer notices keep the user role, as before.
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
	AssistantMessage,
	Context,
	DeveloperMessage,
	FetchImpl,
	Model,
	ProviderSessionState,
	Tool,
	ToolResultMessage,
	UserMessage,
	VideoReferenceContent,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type {
	OpenAIResponsesPrefix,
	OpenAIResponsesPrefixStore,
	OpenAIResponsesSystemPrompt,
} from "@oh-my-pi/pi-ai/providers/openai-responses-prefix";

const OPENAI = "https://api.openai.com/v1";
const GATEWAY = "http://gateway.example.test:4000/v1";
const SYSTEM = "Base instructions";
const FIRST = "First turn";
const NEXT = "Next turn";
const CHANGE = "Replace the reporting section with a short summary.";
const NOTICE = "An ordinary transcript notice.";
const utf8 = new TextEncoder();
const HOOK_SYSTEM = "Base instructions, as a payload hook rewrote them.";
const SECOND_SYSTEM = "Second instructions block";
const MCP_SERVER = { type: "mcp", server_label: "records", server_url: "https://mcp.example.test/mcp" };

/** The request fields a session keeps for a prefix-bound Responses model, as the provider records them. */
type ResponsesPrefix = OpenAIResponsesPrefix;

/**
 * The session's store of the kept fields: the record so far, the system prompt kept so far (also by a request that
 * keeps no fields), and each record the provider writes.
 */
type ResponsesPrefixStore = OpenAIResponsesPrefixStore;

/** Stream options with the session's prefix store, which a prefix-bound request reads and writes. */
type AppendOnlyOptions = OpenAIResponsesOptions & { openAIResponsesPrefix?: ResponsesPrefixStore };

/** A transcript developer message with the append-only markers the provider reads. */
type AppendOnlyDeveloperMessage = DeveloperMessage & { promptChange?: true; additionalTools?: Tool[] };

function boundModel(baseUrl: string, supportsDeveloperRole = true, namesTools = true): Model<"openai-responses"> {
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
			// A host that takes only string tool choices forces a named tool by restricting the tools.
			...(namesTools
				? {}
				: { supportsToolChoice: true, supportsForcedToolChoice: true, supportsNamedToolChoice: false }),
			statefulResponses: false,
		},
	}) as Model<"openai-responses">;
	if (model.thinking?.prefixBinding !== true) throw new Error("Expected the catalog to bind GPT-6.2's prompt prefix");
	if (!namesTools && model.compat.supportsNamedToolChoice !== false) throw new Error("Expected no named tool choice");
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

/** A second tool, so a request restricted to one named tool declares fewer tools than the conversation. */
const INSPECT: Tool = {
	name: "inspect",
	description: "Inspect a record's status.",
	parameters: {
		type: "object",
		properties: { tag: { type: "string" } },
		required: ["tag"],
		additionalProperties: false,
	} as unknown as Tool["parameters"],
};

/** The native client-side `video_read` tool, as the coding agent declares it. */
const VIDEO_READ: Tool = {
	name: "video_read",
	description: "Inspect attached videos.",
	parameters: { type: "object", properties: {}, additionalProperties: false } as unknown as Tool["parameters"],
	native: { type: "video_read", execution: "client" },
};

/** An attached video with its 1x1 contact-sheet preview. */
function videoBlock(videoId: string): VideoReferenceContent {
	const preview = {
		type: "image",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
		mimeType: "image/png",
	} as const;
	return { type: "video", videoId, sourcePath: "/tmp/clip.mp4", mimeType: "video/mp4", preview };
}

/** A user turn with an attached video. */
function videoUser(text: string, timestamp: number): UserMessage {
	return { role: "user", content: [{ type: "text", text }, videoBlock("vid_1")], timestamp };
}

/** A tool batch of `model`: a call to `lookup`, and its result, which carries a video. */
function videoToolBatch(model: Model<"openai-responses">, call: number, timestamp: number) {
	const id = `call_${call}|fc_${call}`;
	const turn: AssistantMessage = {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "lookup", arguments: { tag: "CLIP", aliases: [] } }],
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
		stopReason: "toolUse",
		timestamp,
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: id,
		toolName: "lookup",
		content: [{ type: "text", text: "The record's clip." }, videoBlock(`vid_${call + 1}`)],
		isError: false,
		timestamp: timestamp + 1,
	};
	return [turn, result];
}

/** GPT-6.3 Astra at `baseUrl`: it binds its prompt prefix and reads attached videos with `video_read`. */
function astraModel(baseUrl: string, namesTools = true): Model<"openai-responses"> {
	const model = buildModel({
		id: "gpt-6.3-astra",
		name: "GPT-6.3 Astra",
		provider: "openai",
		api: "openai-responses",
		baseUrl,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
		compat: {
			...(baseUrl === GATEWAY ? { supportsDeveloperRole: true } : {}),
			...(namesTools
				? {}
				: { supportsToolChoice: true, supportsForcedToolChoice: true, supportsNamedToolChoice: false }),
			statefulResponses: false,
		},
	}) as Model<"openai-responses">;
	if (model.thinking?.prefixBinding !== true || model.compat.supportsVideoRead !== true) {
		throw new Error("Expected GPT-6.3 Astra to bind its prompt prefix and read videos");
	}
	return model;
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

function inputOf(body: Body | undefined): unknown[] {
	const input = body?.input;
	return Array.isArray(input) ? input : [];
}

/** `later` repeats every input item of `earlier` at its place and only appends. */
function expectAppendedInput(earlier: Body | undefined, later: Body | undefined): void {
	const before = inputOf(earlier);
	expectInput(before, inputOf(later).slice(0, before.length));
}

/** The request fields an append-only conversation keeps: its tools, `text.format` and request-level reasoning. */
function keptFields(body: Body | undefined) {
	return { tools: body?.tools, format: body?.text?.format, reasoning: body?.reasoning };
}

function toolNames(body: Body | undefined): unknown[] | undefined {
	return body?.tools?.map(declaration => declaration.name);
}

/** A request's `video_read` declarations, which only its top-level tools can carry. */
function videoReadDeclarations(body: Body | undefined): unknown[] {
	return body?.tools?.filter(declaration => declaration.type === "video_read") ?? [];
}

/** No request sends an `input_video_reference` unless it declares `video_read` itself. */
function expectDeclaredVideoReferences(sent: readonly Body[]): void {
	for (const [index, body] of sent.entries()) {
		if (videoReadDeclarations(body).length > 0) continue;
		expect(JSON.stringify(body.input), `request ${index + 1}'s video references without video_read`).not.toContain(
			"input_video_reference",
		);
	}
}

/** The text of a developer input item, in the string or the explicit `input_text` form. */
function developerText(item: unknown): string | undefined {
	if (typeof item !== "object" || item === null || !("role" in item) || item.role !== "developer") return undefined;
	const content = "content" in item ? item.content : undefined;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	return content.map(part => (typeof part === "object" && part !== null && "text" in part ? part.text : "")).join("");
}

/** The input items of a request that carry the system prompt block `text`, in either form. */
function copiesOf(body: Body | undefined, text: string): unknown[] {
	return inputOf(body).filter(item => developerText(item) === text);
}

/** The `configuration_update` items of a request's input. */
function effortUpdates(body: Body | undefined): unknown[] {
	return inputOf(body).filter(
		item => typeof item === "object" && item !== null && "type" in item && item.type === "configuration_update",
	);
}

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

/** An HTTP 200 stream whose first event rejects the request. */
function rejectedStream(): Response {
	const event = { type: "error", code: "invalid_request_error", message: "Invalid 'text.format'.", param: "text" };
	return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

/** Sends turns through the provider with an in-memory prefix store and records each request body. */
function harness(
	model: Model<"openai-responses">,
	refuse?: (body: Body, n: number) => Response | undefined,
	tools: Tool[] = [tool(false)],
	systemPrompt: string[] = [SYSTEM],
) {
	const sent: Body[] = [];
	const records: ResponsesPrefix[] = [];
	const prompts: OpenAIResponsesSystemPrompt[] = [];
	const store: ResponsesPrefixStore = {
		previous: undefined,
		previousSystemPrompt: undefined,
		record(prefix) {
			records.push(prefix);
			store.previous = prefix;
			store.previousSystemPrompt = prefix;
		},
		recordSystemPrompt(prompt) {
			prompts.push(prompt);
			store.previousSystemPrompt = prompt;
		},
	};
	const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as Body;
		sent.push(body);
		return refuse?.(body, sent.length) ?? sse(`resp_${sent.length}`, `Answer ${sent.length}`);
	}) as FetchImpl;
	const providerSessionState = new Map<string, ProviderSessionState>();
	const send = (messages: Context["messages"], extra: AppendOnlyOptions = {}, prompt = systemPrompt) => {
		const options: AppendOnlyOptions = {
			apiKey: "k",
			sessionId: "append-only-session",
			providerSessionState,
			reasoning: "high",
			fetch,
			openAIResponsesPrefix: store,
			...extra,
		};
		return streamOpenAIResponses(model, { systemPrompt: prompt, messages, tools }, options).result();
	};
	const run = async (messages: Context["messages"], extra: AppendOnlyOptions = {}, prompt = systemPrompt) => {
		const result = await send(messages, extra, prompt);
		expect(result.stopReason, result.errorMessage).toBe("stop");
		return result;
	};
	return { sent, records, prompts, store, send, run };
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

		test("a payload hook's edit of the leading developer item is recorded as sent and sent again", async () => {
			const { sent, records, run } = harness(boundModel(baseUrl));
			const replaceLeading = (text: string) => (payload: unknown) => {
				const body = payload as Body;
				return { ...body, input: [{ role: "developer", content: text }, ...inputOf(body).slice(1)] };
			};
			const firstUser = user(FIRST, 1);
			const answer = await run([firstUser], { onPayload: replaceLeading(HOOK_SYSTEM) });
			await run([firstUser, answer, user(NEXT, 3)], { onPayload: replaceLeading("Rewritten by a later hook.") });
			expect(inputOf(sent[0])[0], "the first request's leading developer item").toEqual({
				role: "developer",
				content: HOOK_SYSTEM,
			});
			expect(records, "the record holds the developer item as sent").toMatchObject([
				{ systemPrompt: [HOOK_SYSTEM] },
			]);
			expectAppendedInput(sent[0], sent[1]);
		});

		test("a payload hook that removes the leading developer item records nothing", async () => {
			const { sent, records, run } = harness(boundModel(baseUrl));
			const dropLeading = (payload: unknown) => ({ ...(payload as Body), input: inputOf(payload as Body).slice(1) });
			const firstUser = user(FIRST, 1);
			const answer = await run([firstUser], { onPayload: dropLeading });
			expect(inputOf(sent[0]), "the request without its developer item").toHaveLength(1);
			expect(records, "a request without its developer item was recorded").toEqual([]);
			await run([firstUser, answer, user(NEXT, 3)]);
			expect(records, "the next request starts the record").toMatchObject([{ systemPrompt: [SYSTEM] }]);
		});

		test("a payload hook that reorders the leading developer items records nothing", async () => {
			const { sent, records, run } = harness(boundModel(baseUrl), undefined, [tool(false)], [SYSTEM, SECOND_SYSTEM]);
			const swapLeading = (payload: unknown) => {
				const body = payload as Body;
				const [one, two, ...rest] = inputOf(body);
				return { ...body, input: [two, one, ...rest] };
			};
			const firstUser = user(FIRST, 1);
			const answer = await run([firstUser], { onPayload: swapLeading });
			expect(inputOf(sent[0]).slice(0, 2), "the reordered developer items").toEqual([
				{ role: "developer", content: SECOND_SYSTEM },
				systemItem,
			]);
			expect(records, "a request with reordered developer items was recorded").toEqual([]);
			await run([firstUser, answer, user(NEXT, 3)]);
			expect(records, "the next request starts the record").toMatchObject([
				{ systemPrompt: [SYSTEM, SECOND_SYSTEM] },
			]);
		});

		test("a payload hook's explicit developer message is replaced in place, not sent twice", async () => {
			const { sent, run } = harness(boundModel(baseUrl));
			const explicit = (payload: unknown) => {
				const body = payload as Body;
				return {
					...body,
					input: inputOf(body).map(item =>
						developerText(item) === SYSTEM
							? { type: "message", role: "developer", content: [{ type: "input_text", text: SYSTEM }] }
							: item,
					),
				};
			};
			const firstUser = user(FIRST, 1);
			const answer = await run([firstUser]);
			await run([firstUser, answer, user(NEXT, 3)], { onPayload: explicit });
			expect(copiesOf(sent[1], SYSTEM), "the kept developer item's copies").toHaveLength(1);
			expectAppendedInput(sent[0], sent[1]);
		});

		test("a payload hook's item put in front leaves the kept developer item in place, sent once", async () => {
			const { sent, run } = harness(boundModel(baseUrl));
			const front = { role: "user", content: "Read the hook's notes first." };
			const putInFront = (payload: unknown) => ({
				...(payload as Body),
				input: [front, ...inputOf(payload as Body)],
			});
			const firstUser = user(FIRST, 1);
			const answer = await run([firstUser]);
			await run([firstUser, answer, user(NEXT, 3)], { onPayload: putInFront });
			expect(copiesOf(sent[1], SYSTEM), "the kept developer item's copies").toHaveLength(1);
			const earlier = inputOf(sent[0]);
			expectInput([front, ...earlier], inputOf(sent[1]).slice(0, earlier.length + 1));
		});

		test("a 200 stream whose first event rejects the request records nothing", async () => {
			let rejecting = true;
			const { sent, records, send, run } = harness(boundModel(baseUrl), () =>
				rejecting ? rejectedStream() : undefined,
			);
			const firstUser = user(FIRST, 1);
			const rejected = await send([firstUser]);
			expect(rejected.stopReason, "the rejected stream's result").toBe("error");
			expect(records, "a request its stream rejected was recorded").toEqual([]);
			rejecting = false;
			await run([firstUser]);
			expect(records, "the accepted request starts the record").toMatchObject([{ tools: sent.at(-1)?.tools }]);
		});

		test("a hook adding MCP credentials records nothing; the next request resumes the kept fields", async () => {
			const { sent, records, run } = harness(boundModel(baseUrl));
			const credentialed = { ...MCP_SERVER, authorization: "Bearer mcp-token" };
			const hook = (payload: unknown) => {
				const body = payload as Body;
				return {
					...body,
					tools: [...(body.tools ?? []), credentialed],
					reasoning: { effort: "low" },
					text: { ...body.text, format: { type: "text" } },
				};
			};
			const firstUser = user(FIRST, 1);
			const nextUser = user(NEXT, 3);
			const first = await run([firstUser], { extraBody: { text: { format: REPORT_FORMAT } } });
			const second = await run([firstUser, first, nextUser], { onPayload: hook });
			await run([firstUser, first, nextUser, second, user("Third turn", 5)]);
			expect(sent[1]?.tools, "the credentialed request sent the hook's MCP server").toContainEqual(credentialed);
			expect(sent[1]?.reasoning, "the credentialed request sent the hook's reasoning").toEqual({ effort: "low" });
			expect(records, "the credentialed request recorded nothing").toHaveLength(1);
			expect(JSON.stringify(records), "a record holds the MCP credential").not.toContain("mcp-token");
			expect(keptFields(sent[2]), "the next request resumes the kept fields").toEqual(keptFields(sent[0]));
			expectAppendedInput(sent[0], sent[1]);
			expectAppendedInput(sent[1], sent[2]);
		});

		test("a hook adding MCP credentials on an effort change leaves the update to the next request", async () => {
			const { sent, records, run } = harness(boundModel(baseUrl));
			const credentialed = { ...MCP_SERVER, authorization: "Bearer mcp-token" };
			const hook = (payload: unknown) => {
				const body = payload as Body;
				return { ...body, tools: [...(body.tools ?? []), credentialed] };
			};
			const firstUser = user(FIRST, 1);
			const nextUser = user(NEXT, 3);
			const first = await run([firstUser]);
			const second = await run([firstUser, first, nextUser], { onPayload: hook, reasoning: "low" });
			await run([firstUser, first, nextUser, second, user("Third turn", 5)], { reasoning: "low" });
			expectAppendedInput(sent[0], sent[1]);
			expectAppendedInput(sent[1], sent[2]);
			expect(effortUpdates(sent[2]), "the next request's effort update").toEqual([
				{ type: "configuration_update", reasoning: { effort: "low" } },
			]);
			expect(sent[1]?.reasoning, "the credentialed request's effort").toMatchObject({ effort: "low" });
			expect(records, "the credentialed request recorded nothing").toHaveLength(2);
		});

		test("MCP credentials in a first request's extra body record nothing; the next starts the record", async () => {
			const { sent, records, run } = harness(boundModel(baseUrl));
			const credentialed = { ...MCP_SERVER, headers: { Authorization: "Bearer mcp-token" } };
			const firstUser = user(FIRST, 1);
			const nextUser = user(NEXT, 3);
			const first = await run([firstUser], { extraBody: { tools: [credentialed] } });
			expect(sent[0]?.tools, "the credentialed request sent its own tools").toEqual([credentialed]);
			expect(records, "the credentialed request recorded nothing").toEqual([]);
			const second = await run([firstUser, first, nextUser]);
			await run([firstUser, first, nextUser, second, user("Third turn", 5)]);
			expect(records, "the next request starts the record").toMatchObject([{ tools: sent[1]?.tools }]);
			expect(keptFields(sent[2]), "the request after it keeps the fields").toEqual(keptFields(sent[1]));
			expectAppendedInput(sent[0], sent[1]);
			expectAppendedInput(sent[1], sent[2]);
		});

		test("a forced tool the host cannot name restricts tools; the next request resumes the kept fields", async () => {
			const { sent, records, run } = harness(boundModel(baseUrl, true, false), undefined, [tool(false), INSPECT]);
			const firstUser = user(FIRST, 1);
			const nextUser = user(NEXT, 3);
			const first = await run([firstUser], { extraBody: { text: { format: REPORT_FORMAT } } });
			const forced = { toolChoice: { type: "tool", name: INSPECT.name }, reasoning: "low" } as const;
			const second = await run([firstUser, first, nextUser], forced);
			await run([firstUser, first, nextUser, second, user("Third turn", 5)]);
			expect(toolNames(sent[1]), "the forced request's tools").toEqual([INSPECT.name]);
			expect(sent[1]?.tool_choice, "the forced request's tool choice").toBe("required");
			expect(records, "the forced request recorded nothing").toHaveLength(1);
			expect(keptFields(sent[2]), "the next request resumes the kept fields").toEqual(keptFields(sent[0]));
			expectAppendedInput(sent[0], sent[1]);
			expectAppendedInput(sent[1], sent[2]);
		});

		test("a first forced tool the host cannot name records nothing; the next starts the record", async () => {
			const { sent, records, run } = harness(boundModel(baseUrl, true, false), undefined, [tool(false), INSPECT]);
			const firstUser = user(FIRST, 1);
			const nextUser = user(NEXT, 3);
			const first = await run([firstUser], { toolChoice: { type: "tool", name: INSPECT.name } });
			expect(toolNames(sent[0]), "the forced request's tools").toEqual([INSPECT.name]);
			expect(records, "the forced request recorded nothing").toEqual([]);
			const second = await run([firstUser, first, nextUser]);
			await run([firstUser, first, nextUser, second, user("Third turn", 5)]);
			expect(toolNames(sent[1]), "the next request's tools").toEqual(["lookup", INSPECT.name]);
			expect(records, "the next request starts the record").toMatchObject([{ tools: sent[1]?.tools }]);
			expect(keptFields(sent[2]), "the request after it keeps the fields").toEqual(keptFields(sent[1]));
			expectAppendedInput(sent[0], sent[1]);
			expectAppendedInput(sent[1], sent[2]);
		});

		for (const kind of ["MCP credentials", "a forced tool the host cannot name"] as const) {
			test(`a first request with ${kind} keeps its system prompt for the next request`, async () => {
				const credentials = kind === "MCP credentials";
				const { sent, records, prompts, run } = harness(boundModel(baseUrl, true, credentials), undefined, [
					tool(false),
					INSPECT,
				]);
				const exceptional: AppendOnlyOptions = credentials
					? { extraBody: { tools: [{ ...MCP_SERVER, authorization: "Bearer mcp-token" }] } }
					: { toolChoice: { type: "tool", name: INSPECT.name } };
				const firstUser = user(FIRST, 1);
				const first = await run([firstUser], exceptional);
				const change: AppendOnlyDeveloperMessage = {
					role: "developer",
					content: CHANGE,
					timestamp: 2,
					promptChange: true,
				};
				await run([firstUser, first, change, user(NEXT, 3)], {}, [SECOND_SYSTEM]);
				expect(inputOf(sent[1])[0], "the next request's leading developer item").toEqual(systemItem);
				expectAppendedInput(sent[0], sent[1]);
				expect(prompts, "the system prompt the first request kept").toEqual([{ systemPrompt: [SYSTEM] }]);
				expect(records, "the next request starts the record").toMatchObject([{ systemPrompt: [SYSTEM] }]);
			});
		}

		// A hook that inserts a developer item in front of every request, the exceptional ones included: each request,
		// before and after the conversation keeps its prefix, sends the kept system items once and repeats the input.
		for (const kind of ["MCP credentials", "a forced tool the host cannot name"] as const) {
			test(`a hook's developer item in front: requests with ${kind} send the kept system items once`, async () => {
				const credentials = kind === "MCP credentials";
				const { sent, records, prompts, run } = harness(boundModel(baseUrl, true, credentials), undefined, [
					tool(false),
					INSPECT,
				]);
				const inserted = { role: "developer", content: "A developer item the hook inserts." };
				const onPayload = (payload: unknown) => ({
					...(payload as Body),
					input: [inserted, ...inputOf(payload as Body)],
				});
				const exceptional: AppendOnlyOptions = credentials
					? { onPayload, extraBody: { tools: [{ ...MCP_SERVER, authorization: "Bearer mcp-token" }] } }
					: { onPayload, toolChoice: { type: "tool", name: INSPECT.name } };
				const firstUser = user(FIRST, 1);
				const nextUser = user(NEXT, 3);
				const thirdUser = user("Third turn", 5);
				const first = await run([firstUser], exceptional);
				const second = await run([firstUser, first, nextUser], { onPayload });
				const third = await run([firstUser, first, nextUser, second, thirdUser], exceptional);
				await run([firstUser, first, nextUser, second, thirdUser, third, user("Fourth turn", 7)], { onPayload });
				for (const [index, body] of sent.entries()) {
					expect(copiesOf(body, SYSTEM), `request ${index + 1}'s kept system items`).toHaveLength(1);
					if (index > 0) expectAppendedInput(sent[index - 1], body);
				}
				expect(prompts, "the system prompt the first request kept").toEqual([{ systemPrompt: [SYSTEM] }]);
				expect(records, "the second request starts the record; the exceptional ones add none").toHaveLength(1);
			});
		}

		// A request that keeps no prefix declares `video_read` only when a video item exists, even after the
		// conversation's kept tools declare it.
		for (const kind of ["MCP credentials from a payload hook", "a forced tool the host cannot name"] as const) {
			test(`a GPT-6.3 Astra request with ${kind} and no video declares no video_read`, async () => {
				const credentials = kind === "MCP credentials from a payload hook";
				const { sent, run } = harness(astraModel(baseUrl, credentials), undefined, [
					tool(false),
					INSPECT,
					VIDEO_READ,
				]);
				const credentialed = { ...MCP_SERVER, authorization: "Bearer mcp-token" };
				const addCredentials = (payload: unknown) => {
					const body = payload as Body;
					return { ...body, tools: [...(body.tools ?? []), credentialed] };
				};
				const exceptional: AppendOnlyOptions = credentials
					? { onPayload: addCredentials }
					: { toolChoice: { type: "tool", name: INSPECT.name } };
				const firstUser = user(FIRST, 1);
				const first = await run([firstUser]);
				await run([firstUser, first, user(NEXT, 3)], exceptional);
				expect(
					sent[1]?.tools?.filter(declaration => declaration.type === "video_read"),
					"the request's video_read declarations",
				).toEqual([]);
			});
		}

		// A request that keeps no prefix from its start (MCP credentials in its extra body) sends the kept conversation's
		// input as it was: a video that went as its preview, while the kept prefix lacks `video_read`, stays one.
		test("extra-body MCP credentials keep the video preview of a kept prefix without video_read", async () => {
			const { sent, records, run } = harness(astraModel(baseUrl), undefined, [tool(false), VIDEO_READ]);
			const dropVideoRead = (payload: unknown) => {
				const body = payload as Body;
				return { ...body, tools: body.tools?.filter(declaration => declaration.type !== "video_read") };
			};
			const credentialed = { ...MCP_SERVER, authorization: "Bearer mcp-token" };
			const firstUser = user(FIRST, 1);
			const clip = videoUser("Check the attached clip.", 3);
			const first = await run([firstUser], { onPayload: dropVideoRead });
			const second = await run([firstUser, first, clip]);
			await run([firstUser, first, clip, second, user(NEXT, 5)], { extraBody: { tools: [credentialed] } });
			expect(
				records.at(-1)?.tools?.filter(declaration => declaration.type === "video_read"),
				"the kept tools' video_read",
			).toEqual([]);
			expect(JSON.stringify(sent[1]?.input), "the video request's preview").toContain('"input_image"');
			for (const [index, body] of sent.entries()) {
				expect(JSON.stringify(body.input), `request ${index + 1}'s video references`).not.toContain(
					"input_video_reference",
				);
			}
			expectAppendedInput(sent[1], sent[2]);
		});

		// A request whose own top-level tools lack `video_read` (extra-body MCP credentials replace them, or a forced
		// tool its host cannot name narrows them) sends its videos as their previews; the requests that keep the prefix
		// send theirs as before.
		for (const kind of ["extra-body MCP credentials", "a forced tool the host cannot name"] as const) {
			test(`a request with ${kind} before a kept prefix sends a video as its preview`, async () => {
				const credentials = kind === "extra-body MCP credentials";
				const { sent, run } = harness(astraModel(baseUrl, credentials), undefined, [
					tool(false),
					INSPECT,
					VIDEO_READ,
				]);
				const exceptional: AppendOnlyOptions = credentials
					? { extraBody: { tools: [{ ...MCP_SERVER, authorization: "Bearer mcp-token" }] } }
					: { toolChoice: { type: "tool", name: INSPECT.name } };
				const clip = videoUser("Check the attached clip.", 1);
				const first = await run([clip], exceptional);
				await run([clip, first, user(NEXT, 3)]);
				expect(videoReadDeclarations(sent[0]), "the exceptional request's video_read declarations").toEqual([]);
				expectDeclaredVideoReferences(sent);
				expect(JSON.stringify(sent[0]?.input), "the exceptional request's preview").toContain('"input_image"');
				expect(videoReadDeclarations(sent[1]), "the next request's video_read declarations").toHaveLength(1);
			});
		}

		test("a forced tool the host cannot name after kept video references sends a video as its preview", async () => {
			const { sent, run } = harness(astraModel(baseUrl, false), undefined, [tool(false), INSPECT, VIDEO_READ]);
			const firstUser = user(FIRST, 1);
			const clip = videoUser("Check the attached clip.", 3);
			const nextUser = user(NEXT, 5);
			const first = await run([firstUser]);
			const second = await run([firstUser, first, clip]);
			const third = await run([firstUser, first, clip, second, nextUser], {
				toolChoice: { type: "tool", name: INSPECT.name },
			});
			await run([firstUser, first, clip, second, nextUser, third, user("Fourth turn", 7)]);
			expect(JSON.stringify(sent[1]?.input), "the kept video reference").toContain("input_video_reference");
			expect(toolNames(sent[2]), "the forced request's tools").toEqual([INSPECT.name]);
			expectDeclaredVideoReferences(sent);
			expect(JSON.stringify(sent[2]?.input), "the forced request's preview").toContain('"input_image"');
			expectAppendedInput(sent[1], sent[3]);
		});

		test("extra-body MCP credentials after kept video references send a video as its preview", async () => {
			const { sent, run } = harness(astraModel(baseUrl), undefined, [tool(false), VIDEO_READ]);
			const credentialed = { ...MCP_SERVER, authorization: "Bearer mcp-token" };
			const firstUser = user(FIRST, 1);
			const clip = videoUser("Check the attached clip.", 3);
			const nextUser = user(NEXT, 5);
			const first = await run([firstUser]);
			const second = await run([firstUser, first, clip]);
			const third = await run([firstUser, first, clip, second, nextUser], { extraBody: { tools: [credentialed] } });
			await run([firstUser, first, clip, second, nextUser, third, user("Fourth turn", 7)]);
			expect(JSON.stringify(sent[1]?.input), "the kept video reference").toContain("input_video_reference");
			expect(sent[2]?.tools, "the credentialed request's tools").toEqual([credentialed]);
			expectDeclaredVideoReferences(sent);
			expect(JSON.stringify(sent[2]?.input), "the credentialed request's preview").toContain('"input_image"');
			expectAppendedInput(sent[1], sent[3]);
		});

		// The kept effort updates sit at places counted in the items the kept requests send, where each tool batch that
		// carries a video adds a user message after its outputs. A request rebuilt for its previews keeps no prefix: it
		// puts in none of them and sends its own effort.
		for (const kind of ["a forced tool the host cannot name", "extra-body MCP credentials"] as const) {
			test(`a request with ${kind} rebuilt for its video previews puts in no kept effort update`, async () => {
				const credentials = kind === "extra-body MCP credentials";
				const model = astraModel(baseUrl, credentials);
				const { sent, run } = harness(model, undefined, [tool(false), INSPECT, VIDEO_READ]);
				const exceptional: AppendOnlyOptions = credentials
					? { extraBody: { tools: [{ ...MCP_SERVER, authorization: "Bearer mcp-token" }] } }
					: { toolChoice: { type: "tool", name: INSPECT.name } };
				const firstUser = user(FIRST, 1);
				const first = await run([firstUser]);
				const reads = [
					firstUser,
					first,
					user("Read both clips.", 2),
					...videoToolBatch(model, 1, 3),
					...videoToolBatch(model, 2, 5),
				];
				const second = await run(reads);
				const changed = [...reads, second, user(NEXT, 7)];
				const third = await run(changed, { reasoning: "low" });
				await run([...changed, third, user("Fourth turn", 9)], { ...exceptional, reasoning: "low" });
				expect(JSON.stringify(sent[1]?.input), "the kept video references").toContain("input_video_reference");
				expect(effortUpdates(sent[2]), "the effort change's update").toEqual([
					{ type: "configuration_update", reasoning: { effort: "low" } },
				]);
				expectDeclaredVideoReferences(sent);
				expect(effortUpdates(sent[3]), "the rebuilt request's effort updates").toEqual([]);
				expect(sent[3]?.reasoning, "the rebuilt request's effort").toMatchObject({ effort: "low" });
				expect(JSON.stringify(sent[3]?.input), "the rebuilt request's previews").toContain('"input_image"');
			});
		}
	});
}

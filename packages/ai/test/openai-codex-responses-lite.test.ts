import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
	type CodexRequestOptions,
	type InputItem,
	moveCodexInstructionsToInput,
	transformRequestBody,
	withCodexRoutingFieldsFirst,
} from "@oh-my-pi/pi-ai/providers/openai-codex/request-transformer";
import {
	buildTransformedCodexRequestBody,
	convertCodexResponsesMessages,
	type OpenAICodexResponsesOptions,
	streamOpenAICodexResponses,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { resetOpenAICodexHistoryAfterCompaction } from "@oh-my-pi/pi-ai/providers/openai-codex-state";
import { configureCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type {
	AssistantMessageEvent,
	CodexCompactionRequestContext,
	Context,
	Model,
	ModelSpec,
	ProviderSessionState,
} from "@oh-my-pi/pi-ai/types";
import { isOpenAIResponsesProgressEvent } from "@oh-my-pi/pi-ai/utils/websocket";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { CODEX_BASE_URL } from "@oh-my-pi/pi-catalog/wire/codex";
import { createCodexModel } from "./helpers";
import {
	captureFetch,
	codexResponseEvents,
	createCodexTestContext,
	createCodexTestToken,
	installCodexTestHooks,
	nextTurn,
	parseTurnMetadata,
	requireRecord,
	sseResponse,
	toSse,
} from "./helpers/tai5";

installCodexTestHooks();
beforeAll(() => configureCredentialRedaction(true));
afterAll(() => configureCredentialRedaction(false));

/** The base-instructions developer item codex-rs leads every request with. */
function baseInstructions(text: string): Record<string, unknown> {
	return {
		type: "message",
		role: "developer",
		content: [{ type: "input_text", text }],
		internal_chat_message_metadata_passthrough: { content_item_kinds: ["model.base_instructions"] },
	};
}

const COMPLETED_EVENTS = codexResponseEvents({ text: "Hello" });

/** Streams one SSE turn answering with `events`; returns the result, emitted events, and captured requests. */
async function runSse(
	model: Model<"openai-codex-responses">,
	options: OpenAICodexResponsesOptions = {},
	events: unknown[] = COMPLETED_EVENTS,
	context: Context = createCodexTestContext(),
) {
	const fetchImpl = captureFetch(() => sseResponse(toSse(events)));
	const stream = streamOpenAICodexResponses(model, context, {
		apiKey: createCodexTestToken(),
		fetch: fetchImpl,
		...options,
	});
	const emitted: AssistantMessageEvent[] = [];
	for await (const event of stream) emitted.push(event);
	return { result: await stream.result(), emitted, requests: fetchImpl.requests };
}

const PRE_5_4_MODELS = ["gpt-5.1-codex", "gpt-5.3-codex", "gpt-5.3-codex-spark"];

describe("openai-codex optional response controls", () => {
	it("defaults reasoning.summary on and forwards explicit controls", async () => {
		const model = createCodexModel("gpt-5.5");
		// The backend emits no reasoning summaries unless `summary` is sent.
		const defaulted = await transformRequestBody({ model: model.id }, model, { reasoningEffort: "medium" });
		expect(defaulted.reasoning).toEqual({ effort: "medium", summary: "auto" });
		expect(defaulted).not.toHaveProperty("text");
		expect(defaulted).not.toHaveProperty("stream_options");

		const explicit = await transformRequestBody({ model: model.id }, model, {
			reasoningEffort: "medium",
			reasoningSummary: "concise",
			reasoningContext: "all_turns",
			textVerbosity: "low",
		});
		expect(explicit.reasoning).toEqual({ effort: "medium", summary: "concise", context: "all_turns" });
		expect(explicit.text).toEqual({ verbosity: "low" });
		expect(explicit).not.toHaveProperty("stream_options");
	});

	it("omits reasoning.summary when suppressed explicitly or by model compatibility", async () => {
		const model = createCodexModel("gpt-5.5");
		const suppressed = await transformRequestBody({ model: model.id }, model, {
			reasoningEffort: "medium",
			reasoningSummary: null,
		});
		expect(suppressed.reasoning).toEqual({ effort: "medium" });

		const unsupported = buildModel({
			...model,
			compat: { ...model.compatConfig, supportsReasoningSummary: false },
		} as ModelSpec<"openai-codex-responses">);
		const inherited = await transformRequestBody({ model: model.id, reasoning: { summary: "auto" } }, unsupported, {
			reasoningEffort: "medium",
			reasoningSummary: "detailed",
		});
		expect(inherited.reasoning).toEqual({ effort: "medium" });
	});

	it("disables native reasoning with effort none when an external scratchpad replaces it", async () => {
		const body = await buildTransformedCodexRequestBody(createCodexModel("gpt-5.5"), createCodexTestContext(), {
			forceReasoningOff: true,
		});
		expect(body.reasoning).toEqual({ effort: "none" });
	});

	it("forces reasoning.context to all_turns for Responses Lite", async () => {
		const model = createCodexModel("gpt-5.5");
		const missingEffort = await transformRequestBody({ model: model.id }, model, { responsesLite: true });
		expect(missingEffort.reasoning).toEqual({ context: "all_turns" });
		const noneEffort = await transformRequestBody({ model: model.id }, model, {
			reasoningEffort: "none",
			responsesLite: true,
			reasoningContext: "current_turn",
		});
		expect(noneEffort.reasoning).toEqual({ effort: "none", summary: "auto", context: "all_turns" });
		const plain = await transformRequestBody({ model: model.id }, model, { responsesLite: false });
		expect(plain.reasoning).toBeUndefined();
	});

	// These models reject `all_turns` and `reasoning.summary` ("not supported with this model").
	it.each(PRE_5_4_MODELS)("omits unsupported all_turns context and reasoning.summary for %s", async modelId => {
		const model = createCodexModel(modelId);
		const reasoning = async (options: CodexRequestOptions) =>
			(await transformRequestBody({ model: model.id }, model, { reasoningEffort: "medium", ...options })).reasoning;
		expect(await reasoning({ reasoningContext: "all_turns" })).toEqual({ effort: "medium" });
		expect(await reasoning({ reasoningContext: "current_turn" })).toEqual({
			effort: "medium",
			context: "current_turn",
		});
		expect(await reasoning({ reasoningSummary: "detailed" })).toEqual({ effort: "medium" });
	});
});

describe("Codex full Responses tool replay", () => {
	const astra = createCodexModel("gpt-6.3-astra", { baseUrl: CODEX_BASE_URL });
	const lookup = { name: "lookup", description: "Look up a record", parameters: { type: "object" } };
	const read = { ...lookup, name: "read" };
	const revised = { ...lookup, parameters: { type: "object", properties: { key: { type: "string" } } } };
	const first: Context = { ...createCodexTestContext(), tools: [lookup, read] };

	it("keeps earlier declarations ahead of reasoning and replays a changed schema only where it took effect", async () => {
		const session = { sessionId: "redefine", providerSessionState: new Map<string, ProviderSessionState>() };
		const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
		const events = [
			{ type: "response.output_item.added", item: reasoning },
			{ type: "response.output_item.done", item: reasoning },
			...COMPLETED_EVENTS,
		];
		const a = await runSse(astra, session, events, first);
		const next = { ...nextTurn(first, a.result, "again"), tools: [revised, read] };
		const b = await runSse(astra, session, COMPLETED_EVENTS, next);
		const c = await buildTransformedCodexRequestBody(astra, nextTurn(next, b.result, "third"), session);
		const input = b.requests[0]!.body.input;
		expect(input).toMatchObject([
			{ type: "additional_tools", tools: [lookup, read] },
			baseInstructions("You are a helpful assistant."),
			{ role: "user" },
			{ type: "reasoning", encrypted_content: "opaque" },
			{ role: "assistant" },
			{ type: "additional_tools", tools: [revised] },
			{ role: "user" },
		]);
		expect(input).toEqual(c.input?.slice(0, 7));
		expect(c.input?.slice(7).map(item => item.role)).toEqual(["assistant", "user"]);
		expect(c.tools).toBeUndefined();
	});

	it("does not leave a removed tool callable or carry a later update into a rewound branch", async () => {
		const session = { sessionId: "rewind", providerSessionState: new Map<string, ProviderSessionState>() };
		const a = await runSse(astra, session, COMPLETED_EVENTS, first);
		const next = nextTurn(first, a.result, "again");
		const b = await runSse(astra, session, COMPLETED_EVENTS, { ...next, tools: [revised, read] });
		const branch = { ...nextTurn(next, b.result, "branch"), tools: [revised, read] };
		const removed = await runSse(astra, session, COMPLETED_EVENTS, { ...branch, tools: [read] });
		const input = removed.requests[0]!.body.input;
		expect(Array.isArray(input) && input.filter(item => item.type === "additional_tools")).toMatchObject([
			{ tools: [read] },
		]);
		const restored = await buildTransformedCodexRequestBody(astra, branch, session);
		expect(restored.input?.filter(item => item.type === "additional_tools")).toMatchObject([
			{ tools: [lookup, read] },
			{ tools: [revised] },
		]);
		const rewind = await buildTransformedCodexRequestBody(astra, next, session);
		expect(rewind.input?.filter(item => item.type === "additional_tools")).toMatchObject([{ tools: [lookup, read] }]);
	});

	it.each([
		createCodexModel("gpt-6.3-astra", { baseUrl: "https://proxy.example/v1" }),
		createCodexModel("gpt-6.3-sol", { baseUrl: CODEX_BASE_URL }),
	])("keeps top-level tools on an unverified route ($id at $baseUrl)", async model => {
		const body = await buildTransformedCodexRequestBody(model, first, {
			sessionId: "unverified",
			providerSessionState: new Map(),
		});
		expect(body.tools).toMatchObject([lookup, read]);
		expect(body.input?.some(item => item.type === "additional_tools")).toBe(false);
	});

	it("forces a named tool without changing the layout or migrating an existing top-level session", async () => {
		const session = { sessionId: "forced", providerSessionState: new Map<string, ProviderSessionState>() };
		const a = await runSse(astra, session, COMPLETED_EVENTS, first);
		const next = nextTurn(first, a.result, "force");
		const toolChoice = { type: "function", name: "lookup" } as const;
		const forced = await buildTransformedCodexRequestBody(astra, next, { ...session, toolChoice });
		expect(forced.tool_choice).toEqual(toolChoice);
		expect(forced.tools).toBeUndefined();
		expect(forced.input?.[0]).toMatchObject({ type: "additional_tools", tools: [lookup, read] });

		const legacy = await runSse(astra, {}, COMPLETED_EVENTS, first);
		const resumed = await buildTransformedCodexRequestBody(astra, nextTurn(first, legacy.result, "resume"), session);
		expect(resumed.tools).toMatchObject([lookup, read]);
	});

	it("inherits parent tools past a synthetic reply, then keeps side updates on their own branch", async () => {
		const parent = { sessionId: "parent", providerSessionState: new Map<string, ProviderSessionState>() };
		const a = await runSse(astra, parent, COMPLETED_EVENTS, first);
		const side = { ...parent, sessionId: "aside", parentSessionId: parent.sessionId };
		const next = nextTurn(first, a.result, "aside");
		const fork = {
			...nextTurn(next, { ...a.result, providerPayload: undefined }, "follow up"),
			tools: [revised, read],
		};
		const b = await runSse(astra, side, COMPLETED_EVENTS, fork);
		const follow = await buildTransformedCodexRequestBody(astra, nextTurn(fork, b.result, "again"), side);
		expect(follow.input?.filter(item => item.type === "additional_tools")).toMatchObject([
			{ tools: [lookup, read] },
			{ tools: [revised] },
		]);
		const main = await buildTransformedCodexRequestBody(astra, next, parent);
		expect(main.input?.filter(item => item.type === "additional_tools")).toMatchObject([{ tools: [lookup, read] }]);
	});

	it("drops superseded schemas rather than replaying unbounded input", async () => {
		const session = { sessionId: "bounded", providerSessionState: new Map<string, ProviderSessionState>() };
		const large = { ...first, tools: [{ ...lookup, description: "x".repeat(40_000) }, read] };
		const a = await runSse(astra, session, COMPLETED_EVENTS, large);
		const next = { ...nextTurn(large, a.result, "again"), tools: [revised, read] };
		const body = await buildTransformedCodexRequestBody(astra, next, session);
		expect(body.input?.filter(item => item.type === "additional_tools")).toMatchObject([{ tools: [revised, read] }]);
	});
});

describe("openai-codex Responses Lite input shaping", () => {
	const shotTool = { type: "function", name: "shot", parameters: { type: "object" } };

	it("strips image detail and keeps lite when the input contains images", async () => {
		const model = createCodexModel("gpt-5.1-codex");
		const makeInput = (): InputItem[] => [
			{
				type: "message",
				role: "user",
				content: [
					{ type: "input_text", text: "look" },
					{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,AAAA" },
				],
			},
			{ type: "function_call", call_id: "call_1", name: "shot", arguments: "{}" },
			{
				type: "function_call_output",
				call_id: "call_1",
				output: [{ type: "input_image", detail: "high", image_url: "data:image/png;base64,BBBB" }],
			},
		];

		const lite = await transformRequestBody({ model: model.id, input: makeInput() }, model, { responsesLite: true });
		expect(lite.input?.[0]).toEqual({ type: "additional_tools", role: "developer", tools: [] });
		expect((lite.input?.[1]?.content as unknown[] | undefined)?.[1]).toEqual({
			type: "input_image",
			image_url: "data:image/png;base64,AAAA",
		});
		expect((lite.input?.[3]?.output as unknown[] | undefined)?.[0]).toEqual({
			type: "input_image",
			image_url: "data:image/png;base64,BBBB",
		});

		const plain = await transformRequestBody({ model: model.id, input: makeInput() }, model, {});
		expect(plain.input?.[0]?.content).toMatchObject([{}, { detail: "auto" }]);
	});

	it("clamps original image detail when Codex compat disables it", () => {
		const model = createCodexModel("gpt-5.5", {
			provider: "cc-switch",
			baseUrl: "http://127.0.0.1:8080/v1",
			input: ["text", "image"],
			compat: { supportsImageDetailOriginal: false },
		});
		const messages = convertCodexResponsesMessages(model, {
			messages: [
				{
					role: "user",
					timestamp: Date.now(),
					content: [
						{ type: "text", text: "look" },
						{ type: "image", mimeType: "image/png", data: "AAAA", detail: "original" },
					],
				},
			],
		});
		expect(messages[0]).toMatchObject({
			role: "user",
			content: [{ type: "input_text" }, { type: "input_image", detail: "auto" }],
		});
	});

	it("forces parallel_tool_calls off and moves tools into input under lite", async () => {
		const model = createCodexModel("gpt-5.1-codex");
		const tools = [shotTool];
		const lite = await transformRequestBody({ model: model.id, tools, parallel_tool_calls: true }, model, {
			responsesLite: true,
		});
		expect(lite.parallel_tool_calls).toBe(false);
		expect(lite.tools).toBeUndefined();
		expect(lite.input?.[0]).toEqual({ type: "additional_tools", role: "developer", tools });

		const plain = await transformRequestBody({ model: model.id, tools, parallel_tool_calls: true }, model, {});
		expect(plain.parallel_tool_calls).toBe(true);
		expect(plain.tools).toEqual(tools);

		const noTools = await transformRequestBody({ model: model.id }, model, { responsesLite: true });
		expect(noTools.parallel_tool_calls).toBe(false);
	});

	it.each([
		["a forced hosted tool choice falls back to auto", { type: "web_search" }, "auto"],
		["an explicit none stays none", "none", "none"],
	] as const)("under lite, %s", async (_name, toolChoice, expected) => {
		const model = createCodexModel("gpt-5.6-terra");
		const tools = [{ type: "function", name: "handoff", parameters: { type: "object" } }];
		const body = await transformRequestBody({ model: model.id, tools, tool_choice: toolChoice }, model, {
			responsesLite: true,
		});
		expect(body.tool_choice).toBe(expected);
		expect(body.tools).toBeUndefined();
	});

	it.each(["gpt-5.3-codex-spark", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-sol"])(
		"preserves a forced computer function through Lite for %s",
		async modelId => {
			const model = createCodexModel(modelId);
			const computer = { type: "function", name: "computer", parameters: { type: "object" } };
			const other = { type: "function", name: "read", parameters: { type: "object" } };
			const body = await transformRequestBody(
				{ model: model.id, tools: [computer, other], tool_choice: { type: "function", name: "computer" } },
				model,
				{ responsesLite: true },
			);
			expect(body.input?.[0]).toEqual({ type: "additional_tools", role: "developer", tools: [computer] });
			expect(body.tool_choice).toBe("required");
		},
	);

	it("moves instructions and tools into input items under lite", async () => {
		const model = createCodexModel("gpt-5.6-terra");
		const userItem: InputItem = { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] };
		const body = await transformRequestBody(
			{ model: model.id, instructions: "test instructions", tools: [shotTool], input: [userItem] },
			model,
			{ responsesLite: true },
		);
		expect(body.instructions).toBeUndefined();
		expect(body.tools).toBeUndefined();
		expect(body.input).toEqual([
			{ type: "additional_tools", role: "developer", tools: [shotTool] },
			baseInstructions("test instructions"),
			userItem,
		]);
	});

	it("defaults normal inference to full Responses and keeps explicit options above the environment", async () => {
		const previous = Bun.env.PI_CODEX_RESPONSES_LITE;
		const model = createCodexModel("gpt-5.6-terra", { useResponsesLite: true });
		const transform = (options: CodexRequestOptions) =>
			transformRequestBody({ model: model.id, instructions: "sys" }, model, options);
		try {
			delete Bun.env.PI_CODEX_RESPONSES_LITE;
			const defaultRequest = await transform({});
			expect(defaultRequest.input?.[0]).toEqual(baseInstructions("sys"));
			expect(defaultRequest.input?.some(item => item.type === "additional_tools")).toBe(false);

			Bun.env.PI_CODEX_RESPONSES_LITE = "true";
			const envOptIn = await transform({});
			expect(envOptIn.instructions).toBeUndefined();
			expect(envOptIn.input?.[0]?.type).toBe("additional_tools");

			const explicitOptOut = await transform({ responsesLite: false });
			expect(explicitOptOut.input?.[0]).toEqual(baseInstructions("sys"));
			expect(explicitOptOut.input?.some(item => item.type === "additional_tools")).toBe(false);
		} finally {
			if (previous === undefined) delete Bun.env.PI_CODEX_RESPONSES_LITE;
			else Bun.env.PI_CODEX_RESPONSES_LITE = previous;
		}
	});
});

describe("codex request body ordering", () => {
	it("leads with codex-rs routing fields and keeps the rest in place", () => {
		const body = {
			input: [],
			tools: [],
			previous_response_id: "resp_1",
			service_tier: "priority",
			stream: true,
			model: "gpt-6.2-sol",
			type: "response.create",
			store: false,
		};
		expect(Object.keys(withCodexRoutingFieldsFirst(body))).toEqual([
			"type",
			"model",
			"stream",
			"service_tier",
			"previous_response_id",
			"input",
			"tools",
			"store",
		]);
		expect(Object.keys(body)[0]).toBe("input");
	});

	it("moves instructions into a codex-rs item id derived from the thread and the text", () => {
		// uuid5(uuid5(NAMESPACE_OID, "thread-1"), "sys"), as codex-rs build_responses_request computes it.
		const body: Record<string, unknown> = {
			instructions: "sys",
			prompt_cache_key: "thread-1",
			input: [{ role: "user" }],
		};
		moveCodexInstructionsToInput(body);
		expect(body).toEqual({
			prompt_cache_key: "thread-1",
			input: [{ id: "msg_6e6ddc8f-32b3-592b-a5b6-b5f2aface174", ...baseInstructions("sys") }, { role: "user" }],
		});

		const empty: { instructions?: string; input: unknown[] } = { instructions: "", input: [] };
		moveCodexInstructionsToInput(empty);
		expect(empty).toEqual({ input: [] });
	});
});

describe("openai-codex fresh execution input shaping", () => {
	const systemPrompt = ["You are a helpful assistant.", "Read local://approved-plan.md and execute it."];
	const planItem = { type: "message", role: "developer", content: [{ type: "input_text", text: systemPrompt[1] }] };

	it.each([
		[
			"adds a user continuation when only instructions would be sent",
			[],
			{ type: "message", role: "user", content: [{ type: "input_text", text: systemPrompt[1] }] },
		],
		[
			"does not add a continuation when user input is present",
			[{ role: "user" as const, content: "Start execution", timestamp: Date.now() }],
			{ role: "user", content: [{ type: "input_text", text: "Start execution" }] },
		],
	])("%s", async (_name, messages, lastItem) => {
		const body = await buildTransformedCodexRequestBody(
			createCodexModel("gpt-5.1-codex"),
			{ systemPrompt, messages },
			undefined,
		);
		expect(body.instructions).toBeUndefined();
		expect(body.input).toEqual([baseInstructions(systemPrompt[0]!), planItem, lastItem]);
	});
});

describe("openai-codex Responses Lite and client metadata wire format", () => {
	it("sends canonical Codex metadata and protects reserved fields over SSE", async () => {
		const context = createCodexTestContext();
		const { result, requests } = await runSse(
			createCodexModel("gpt-5.1-codex"),
			{
				responsesLite: true,
				clientMetadata: {
					workspace_kind: "repo",
					workspace_path: "東京/🚀",
					session_id: "caller-session",
					"x-codex-turn-metadata": '{"turn_id":"caller-turn"}',
				},
			},
			COMPLETED_EVENTS,
			context,
		);

		expect(result.stopReason).toBe("stop");
		const [{ headers, body }] = requests;
		expect(headers.get("x-openai-internal-codex-responses-lite")).toBe("true");
		expect(headers.get("x-codex-installation-id")).toBeNull();
		const metadata = requireRecord(body.client_metadata, "client_metadata");
		const turnMetadata = parseTurnMetadata(metadata);
		expect(metadata.workspace_kind).toBeUndefined();
		expect(metadata.workspace_path).toBeUndefined();
		expect(metadata.session_id).not.toBe("caller-session");
		expect(turnMetadata).toMatchObject({
			request_kind: "turn",
			turn_started_at_unix_ms: context.messages[0]?.timestamp,
			workspace_kind: "repo",
			workspace_path: "東京/🚀",
			session_id: metadata.session_id,
			thread_id: metadata.thread_id,
			turn_id: metadata.turn_id,
			window_id: metadata["x-codex-window-id"],
		});
		expect(metadata["x-codex-installation-id"]).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
		);
		expect(metadata.session_id).toBe(headers.get("session-id"));
		expect(metadata.thread_id).toBe(headers.get("thread-id"));
		expect(metadata["x-codex-window-id"]).toBe(headers.get("x-codex-window-id"));
		const turnMetadataHeader = headers.get("x-codex-turn-metadata");
		expect(metadata["x-codex-turn-metadata"]).toBe(turnMetadataHeader);
		// The header stays printable ASCII and round-trips the non-ASCII path.
		expect(turnMetadataHeader).toMatch(/^[\x20-\x7e]+$/);
		expect(requireRecord(JSON.parse(turnMetadataHeader ?? "null"), "turn metadata").workspace_path).toBe("東京/🚀");
	});

	it("keeps the installation identity stable across provider sessions", async () => {
		const model = createCodexModel("gpt-5.1-codex");
		const metadataFor = async (sessionId: string) =>
			requireRecord((await runSse(model, { sessionId })).requests[0]?.body.client_metadata, "client_metadata");
		const first = await metadataFor("metadata-session-one");
		const second = await metadataFor("metadata-session-two");

		expect(first["x-codex-installation-id"]).toBe(second["x-codex-installation-id"]);
		expect(first.session_id).toBe("metadata-session-one");
		expect(second.session_id).toBe("metadata-session-two");
		expect(first.thread_id).not.toBe(second.thread_id);
	});

	it("rotates compaction turns by phase and reuses one operation across fan-out calls", async () => {
		const model = createCodexModel("gpt-5.1-codex");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "compaction-lifecycle-session";
		const turns: Array<Record<string, unknown>> = [];
		const send = async (codexCompaction?: CodexCompactionRequestContext) => {
			const { requests } = await runSse(model, { sessionId, providerSessionState, codexCompaction });
			turns.push(parseTurnMetadata(requireRecord(requests[0]?.body.client_metadata, "client_metadata")));
		};
		const compactionFields = {
			trigger: "auto",
			reason: "context_limit",
			implementation: "responses",
			phase: "pre_turn",
			strategy: "memento",
		} as const;
		const preTurn: CodexCompactionRequestContext = { ...compactionFields, operationId: "pre-turn-operation" };
		const standaloneFields = {
			...compactionFields,
			trigger: "manual",
			reason: "user_requested",
			phase: "standalone_turn",
		} as const;

		await send();
		await send(preTurn);
		await send(preTurn);
		resetOpenAICodexHistoryAfterCompaction({ providerSessionState, sessionId, compaction: preTurn });
		await send();
		await send({ ...preTurn, operationId: "mid-turn-operation", phase: "mid_turn" });
		await send({ ...standaloneFields, operationId: "standalone-operation" });

		expect(turns[0]?.request_kind).toBe("turn");
		expect(turns[1]?.turn_id).not.toBe(turns[0]?.turn_id);
		expect(turns[2]?.turn_id).toBe(turns[1]?.turn_id);
		expect(turns[2]?.turn_started_at_unix_ms).toBe(turns[1]?.turn_started_at_unix_ms);
		expect(turns[3]?.request_kind).toBe("turn");
		expect(turns[3]?.turn_id).toBe(turns[1]?.turn_id);
		expect(turns[3]?.window_id).not.toBe(turns[2]?.window_id);
		expect(turns[4]?.turn_id).toBe(turns[1]?.turn_id);
		expect(turns[5]?.turn_id).not.toBe(turns[4]?.turn_id);
		expect(turns[1]?.thread_id).toBe(turns[5]?.thread_id);
		// The nested metadata omits the operation id.
		expect(turns[1]?.compaction).toEqual(compactionFields);
		expect(turns[5]?.compaction).toEqual(standaloneFields);
	});

	it("keeps lite and strips image detail when a lite request contains images", async () => {
		const model = createCodexModel("gpt-5.5", { input: ["text", "image"] });
		const context: Context = {
			messages: [
				{
					role: "user",
					timestamp: Date.now(),
					content: [
						{ type: "text", text: "read this image" },
						{ type: "image", mimeType: "image/png", data: "AAAA" },
					],
				},
			],
		};
		const { result, requests } = await runSse(model, { responsesLite: true }, COMPLETED_EVENTS, context);

		expect(result.stopReason).toBe("stop");
		const [{ headers, body }] = requests;
		expect(headers.get("x-openai-internal-codex-responses-lite")).toBe("true");
		expect(body.reasoning).toEqual({ context: "all_turns" });
		expect(body.input).toEqual([
			{ type: "additional_tools", role: "developer", tools: [] },
			{
				role: "user",
				content: [
					{ type: "input_text", text: "read this image" },
					{ type: "input_image", image_url: "data:image/png;base64,AAAA" },
				],
			},
		]);
	});

	it("sends required lite context for opaque model codenames", async () => {
		const model = createCodexModel("gpt-daybreak-blue-latest", { useResponsesLite: true });
		const { result, requests } = await runSse(model, { responsesLite: true });

		expect(result.stopReason).toBe("stop");
		const [{ headers, body }] = requests;
		expect(headers.get("x-openai-internal-codex-responses-lite")).toBe("true");
		expect(body.reasoning).toEqual({ context: "all_turns" });
		expect(body.instructions).toBeUndefined();
		expect(body.tools).toBeUndefined();
		expect((body.input as Array<Record<string, unknown>>)[0]?.type).toBe("additional_tools");
	});

	it("uses full Responses for normal inference when the model advertises Lite", async () => {
		const { result, requests } = await runSse(createCodexModel("gpt-5.6-terra", { useResponsesLite: true }));

		expect(result.stopReason).toBe("stop");
		const [{ headers, body }] = requests;
		expect(headers.get("x-openai-internal-codex-responses-lite")).toBeNull();
		expect(body.instructions).toBeUndefined();
		expect(Object.keys(body).slice(0, 3)).toEqual(["model", "stream", "input"]);
		expect((body.input as Array<Record<string, unknown>>)[0]).toMatchObject(
			baseInstructions("You are a helpful assistant."),
		);
		expect(body.parallel_tool_calls).toBeUndefined();
		expect(body).toHaveProperty("client_metadata");
	});
});

describe("openai-codex response.metadata moderation", () => {
	const moderation = { decision: "flagged", categories: ["sensitive"] };
	const events = [
		{ type: "response.metadata", metadata: { openai_chatgpt_moderation_metadata: moderation } },
		...COMPLETED_EVENTS,
	];

	it("surfaces openai_chatgpt_moderation_metadata to onModerationMetadata", async () => {
		const seen: unknown[] = [];
		const { result } = await runSse(
			createCodexModel("gpt-5.1-codex"),
			{ onModerationMetadata: metadata => seen.push(metadata) },
			events,
		);
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "Hello" })]);
		expect(seen).toEqual([moderation]);
	});

	it("keeps the stream alive when the moderation observer throws", async () => {
		const { result } = await runSse(
			createCodexModel("gpt-5.1-codex"),
			{
				onModerationMetadata: () => {
					throw new Error("observer exploded");
				},
			},
			events,
		);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "Hello" })]);
	});
});

describe("openai-codex concurrent reasoning summaries", () => {
	// Sequential-cutoff delivery is opt-in (it cancels in-flight summary sections).
	let previousConcurrent: string | undefined;
	beforeEach(() => {
		previousConcurrent = Bun.env.PI_CODEX_CONCURRENT_SUMMARIES;
		Bun.env.PI_CODEX_CONCURRENT_SUMMARIES = "1";
	});
	afterEach(() => {
		if (previousConcurrent === undefined) delete Bun.env.PI_CODEX_CONCURRENT_SUMMARIES;
		else Bun.env.PI_CODEX_CONCURRENT_SUMMARIES = previousConcurrent;
	});

	const summaryOptions = { reasoning: "medium", reasoningSummary: "detailed" } as const;
	const reasoningItem = (id: string, summaries: string[] = []) => ({
		type: "reasoning",
		id,
		summary: summaries.map(text => ({ type: "summary_text", text })),
	});
	const added = (item: Record<string, unknown>, output_index: number) => ({
		type: "response.output_item.added",
		output_index,
		item,
	});
	const done = (item: Record<string, unknown>, output_index: number) => ({
		type: "response.output_item.done",
		output_index,
		item,
	});
	const summaryEvent = (
		type: string,
		item_id: string,
		output_index: number,
		summary_index: number,
		fields: Record<string, unknown>,
	) => ({
		type: `response.reasoning_summary_${type}`,
		item_id,
		output_index,
		summary_index,
		...fields,
	});
	const textDone = (itemId: string, outputIndex: number, summaryIndex: number, text: string) =>
		summaryEvent("text.done", itemId, outputIndex, summaryIndex, { text });
	const part = (type: "part.added" | "part.done", itemId: string, summaryIndex: number, text = "") =>
		summaryEvent(type, itemId, 0, summaryIndex, { part: { type: "summary_text", text } });
	const thinkingDeltas = (emitted: AssistantMessageEvent[]) =>
		emitted.flatMap(event => (event.type === "thinking_delta" ? [event.delta] : []));

	it("counts atomic summary dones as websocket watchdog progress", () => {
		expect(isOpenAIResponsesProgressEvent({ type: "response.reasoning_summary_text.done" })).toBe(true);
	});

	it("sends stream_options only when opted in, with a supported summary requested", async () => {
		const terra = createCodexModel("gpt-5.6-terra");
		const legacy = createCodexModel("gpt-5.1-codex");
		const summaryRequest = { reasoningEffort: "medium", reasoningSummary: "detailed" } as const;
		const transform = (model: Model<"openai-codex-responses">, options: CodexRequestOptions) =>
			transformRequestBody({ model: model.id }, model, options);

		const withSummary = await transform(terra, summaryRequest);
		expect(withSummary.stream_options).toEqual({ reasoning_summary_delivery: "sequential_cutoff" });
		expect(withSummary.reasoning?.summary).toBe("detailed");
		expect(
			(await transform(terra, { reasoningEffort: "medium", reasoningSummary: null })).stream_options,
		).toBeUndefined();
		expect((await transform(terra, {})).stream_options).toBeUndefined();
		expect((await transform(legacy, summaryRequest)).stream_options).toBeUndefined();

		// Opted out: the summary is still requested, only the delivery mode drops.
		delete Bun.env.PI_CODEX_CONCURRENT_SUMMARIES;
		const optedOut = await transform(terra, summaryRequest);
		expect(optedOut.stream_options).toBeUndefined();
		expect(optedOut.reasoning?.summary).toBe("detailed");
	});

	it("renders summary deltas when sequential-cutoff omits atomic done events", async () => {
		const { result, emitted } = await runSse(createCodexModel("gpt-5.6-terra"), summaryOptions, [
			added(reasoningItem("reason_delta"), 0),
			part("part.added", "reason_delta", 0),
			summaryEvent("text.delta", "reason_delta", 0, 0, { delta: "Streaming " }),
			part("part.done", "reason_delta", 0, "Streaming "),
			part("part.added", "reason_delta", 1),
			summaryEvent("text.delta", "reason_delta", 0, 0, { delta: "fallback" }),
			done(reasoningItem("reason_delta"), 0),
			...COMPLETED_EVENTS,
		]);

		expect(thinkingDeltas(emitted)).toEqual(["Streaming ", "\n\n", "fallback"]);
		expect(result.content.find(block => block.type === "thinking")?.thinking).toBe("Streaming \n\nfallback");
	});

	it("deduplicates cumulative atomic summaries and ignores legacy deltas under sequential cutoff", async () => {
		const unseen = "Plan\n\nPlanning details\n\nInspect details\n\nUnseen final";
		const { result, emitted, requests } = await runSse(createCodexModel("gpt-5.6-terra"), summaryOptions, [
			added(reasoningItem("reason_1"), 0),
			part("part.added", "reason_1", 0),
			summaryEvent("text.delta", "reason_1", 0, 0, { delta: "IGNORED" }),
			...(
				[
					[0, "Plan"],
					[1, "Planning details"],
					[1, "Planning details"],
					[2, "Plan\n\nPlanning details\n\nInspect"],
					[2, "Plan\n\nPlanning details\n\nInspect details"],
					[2, "Plan\n\nPlanning details\n\nInspect details"],
					[3, "Plan\n\nPlanning details\n\nInspect details"],
					[2, "Plan\n\nPlanning details\n\nReview"],
					[2, "Plan\n\nPlanning details\n\nReview output"],
					[3, "Plan\n\nPlanning details\n\nReview output"],
				] as const
			).map(([index, text]) => textDone("reason_1", 0, index, text)),
			part("part.done", "reason_1", 3, "Plan\n\nPlanning details\n\nInspect details"),
			done(reasoningItem("reason_1", ["Plan", "Planning details", unseen, unseen]), 0),
			...COMPLETED_EVENTS.slice(0, 3),
			textDone("reason_1", 0, 4, "STALE"),
			...COMPLETED_EVENTS.slice(3),
		]);

		expect(requests[0]?.body.stream_options).toEqual({ reasoning_summary_delivery: "sequential_cutoff" });
		const deltas = thinkingDeltas(emitted);
		expect(deltas).toEqual(["Plan", "\n\nPlanning details", "\n\nInspect", " details"]);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "thinking")?.thinking).toBe(deltas.join(""));
		expect(result.content.find(block => block.type === "text")?.text).toBe("Hello");
	});

	it("does not replay earlier sections across reasoning items under sequential cutoff", async () => {
		// gpt-5.6 sends response-global summary indices: each new reasoning item
		// replays the previous item's last section before its own, replay-only items
		// add nothing, and every done payload carries the cumulative summary array.
		const sections = ["Planning refactor", "Designing resolution", "Enhancing caching"];
		const { result, emitted } = await runSse(createCodexModel("gpt-5.6-terra"), summaryOptions, [
			added(reasoningItem("rs_1"), 0),
			textDone("rs_1", 0, 0, sections[0]!),
			done(reasoningItem("rs_1", sections.slice(0, 1)), 0),
			added(reasoningItem("rs_2"), 1),
			textDone("rs_2", 1, 0, sections[0]!),
			textDone("rs_2", 1, 1, sections[1]!),
			done(reasoningItem("rs_2", sections.slice(0, 2)), 1),
			// Replay-only item: no new section arrives before it closes.
			added(reasoningItem("rs_3"), 2),
			textDone("rs_3", 2, 1, sections[1]!),
			done(reasoningItem("rs_3", sections.slice(0, 2)), 2),
			// Payload-only item: its new section never streams a `.done` event.
			added(reasoningItem("rs_4"), 3),
			done(reasoningItem("rs_4", sections), 3),
			...COMPLETED_EVENTS,
		]);

		const thinkingBlocks = result.content.filter(block => block.type === "thinking");
		expect(thinkingBlocks.map(block => block.thinking)).toEqual([sections[0], sections[1], "", sections[2]]);
		// Streamed deltas match each block that streamed; the payload-only block surfaces at finalization.
		const deltasByBlock = new Map<number, string>();
		for (const event of emitted) {
			if (event.type === "thinking_delta")
				deltasByBlock.set(event.contentIndex, (deltasByBlock.get(event.contentIndex) ?? "") + event.delta);
		}
		expect([...deltasByBlock]).toEqual([
			[0, sections[0]],
			[1, sections[1]],
		]);
		// The replay-only block keeps its signed reasoning item for history replay.
		expect(JSON.parse(thinkingBlocks[2]?.thinkingSignature ?? "{}").id).toBe("rs_3");
		expect(result.content.find(block => block.type === "text")?.text).toBe("Hello");
	});
});

describe("openai-codex native history redaction", () => {
	it("redacts credentials from user provider history before replaying it", () => {
		const model = createCodexModel("gpt-5.1-codex");
		const context: Context = {
			messages: [
				{
					role: "user",
					content: "fallback",
					timestamp: Date.now(),
					providerPayload: {
						type: "openaiResponsesHistory",
						provider: model.provider,
						items: [
							{
								type: "message",
								role: "user",
								content: [
									{
										type: "input_text",
										text: "sk-ABCdef1234567890ABCdef1234567890ABCdef1234567890ABCdef123456",
									},
								],
							},
						],
					},
				} as Context["messages"][number],
			],
		};
		expect(convertCodexResponsesMessages(model, context)).toEqual([
			{ type: "message", role: "user", content: [{ type: "input_text", text: "[openai_token_redacted]" }] },
		]);
	});
});

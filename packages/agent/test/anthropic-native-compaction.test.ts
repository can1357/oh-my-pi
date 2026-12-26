/** Anthropic on-demand compaction: prefix-only requests, signed replay and failure fallback. */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import {
	type CompactionPreparation,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	findAnthropicCompactionCut,
	getAnthropicCompactionPayload,
	NativeCompactionError,
	prepareCompaction,
	remotePreserveReusable,
	requestAnthropicNativeCompaction,
	type SessionEntry,
	type SummaryOptions,
	shouldUseAnthropicNativeCompaction,
	shouldUseProviderNativeCompaction,
	withAnthropicCompactionPreserveData,
} from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type {
	AnthropicCompactionPayload,
	AnthropicRequestControls,
	AssistantMessage,
	Context,
	Message,
	Model,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers";

const NATIVE_SUMMARY = "## Goal\nAudit the handlers.\n\n## Next Steps\n1. Continue with chunk 11.";

/** A first-party Claude model with on-demand compaction; `spec` overrides any field. */
function makeModel(spec: Partial<ModelSpec<ai.Api>> = {}): Model {
	return buildModel({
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
		...spec,
	} as ModelSpec<ai.Api>);
}

/** Bedrock support resolves from the authored identity and compat rules, not generated model data. */
const makeBedrockModel = (spec: Partial<ModelSpec<ai.Api>> = {}) =>
	makeModel({
		id: "global.anthropic.claude-opus-5-5",
		name: "Claude Opus 5.5 (Global)",
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		contextWindow: 200_000,
		maxTokens: 32_000,
		...spec,
	});

const openAiModel = makeModel({
	id: "gpt-5",
	name: "GPT-5",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	contextWindow: 400_000,
});

/** A Stencil Cloud Claude row as discovery maps it when Cloud lists the `compaction` capability. */
const makeStencilModel = (spec: Partial<ModelSpec<ai.Api>> = {}) =>
	makeModel({
		id: "anthropic/claude-opus-5-5",
		name: "Claude Opus 5.5",
		provider: "stencil",
		baseUrl: "https://cloud.stencil.so",
		remoteCompaction: { api: "anthropic-messages", enabled: true },
		...spec,
	});

/** An extension's custom api that serves Claude over Anthropic Messages behind a gateway. */
const makeGatewayModel = (
	remoteCompaction: ModelSpec<ai.Api>["remoteCompaction"] = { api: "anthropic-messages", enabled: true },
	api: ai.Api = "acme-gateway",
) => makeModel({ api, provider: "acme", baseUrl: "https://llm-gateway.example.test/anthropic", remoteCompaction });

const assistantMessage = (model: Model, overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
	...createAssistantMessage([]),
	provider: model.provider,
	model: model.id,
	api: model.api,
	...overrides,
});

const user = (content: string, timestamp = 1): Message => ({ role: "user", content, timestamp });

function makePreparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [user("long history")],
		turnPrefixMessages: [],
		recentMessages: [assistantMessage(makeModel(), { content: [{ type: "text", text: "recent" }], timestamp: 2 })],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS },
		...overrides,
	};
}

/** Records every completion the native lane issues for `model` and answers with `respond`. */
function lane(model: Model, respond: (ctx: Context) => AssistantMessage) {
	const calls: Array<{ model: Model; ctx: Context; options: SimpleStreamOptions }> = [];
	const completeImpl = async <TApi extends ai.Api>(m: Model<TApi>, ctx: Context, options: SimpleStreamOptions) => {
		calls.push({ model: m, ctx, options });
		return respond(ctx);
	};
	const run = (preparation = makePreparation(), options: SummaryOptions = {}, signal?: AbortSignal) =>
		compact(preparation, model, "sk-ant-test", undefined, signal, { completeImpl, ...options });
	return { calls, completeImpl, run };
}

/** A lane whose every request returns a signed compaction block. */
const signedLane = (
	model: Model,
	payload: Partial<AnthropicCompactionPayload> = {},
	overrides: Partial<AssistantMessage> = {},
) =>
	lane(model, () =>
		assistantMessage(model, {
			providerPayload: {
				type: "anthropicCompaction",
				provider: model.provider,
				content: "summary",
				signature: "sig",
				...payload,
			},
			stopDetails: { type: "compaction" },
			...overrides,
		}),
	);

const previousSigned = (fields: { content: string } & Record<string, unknown>, timestamp?: number) => ({
	previousSummary: fields.content,
	...(timestamp === undefined ? {} : { previousSummaryTimestamp: new Date(timestamp).toISOString() }),
	previousPreserveData: { anthropicCompaction: { provider: "anthropic", ...fields } },
});

/** A previous signed summary carrying file metadata. */
const OLD_FILES = {
	content: "first",
	signature: "sig_1",
	filesText: "<files>old.ts (Read)</files>",
	exactTail: true as const,
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("shouldUseAnthropicNativeCompaction", () => {
	const gatewayUrl = "https://llm-gateway.example.com/bedrock";
	test.each<[string, Model, boolean]>([
		["a first-party beta model", makeModel(), true],
		["remote compaction disabled", makeModel({ remoteCompaction: { enabled: false } }), false],
		["server compaction unsupported by compat", makeModel({ compat: { supportsServerCompaction: false } }), false],
		// These generations lack the on-demand compaction capability in catalog policy.
		["Haiku 4.5", makeModel({ id: "claude-haiku-4-5", name: "Claude Haiku 4.5" }), false],
		["Sonnet 4.5", makeModel({ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }), false],
		// A first-party model routed through a proxy is not assumed to accept the beta.
		["a proxied first-party model", makeModel({ baseUrl: "https://proxy.example" }), false],
		[
			"an opted-in custom proxy provider",
			makeModel({
				provider: "custom-anthropic-proxy",
				baseUrl: "https://proxy.example",
				remoteCompaction: { enabled: true },
			}),
			false,
		],
		["an OpenAI model", openAiModel, false],
		["Bedrock Converse on AWS", makeBedrockModel(), true],
		[
			"Bedrock on a VPC endpoint",
			makeBedrockModel({ baseUrl: "https://vpce-0abc-xyz.bedrock-runtime.us-west-2.vpce.amazonaws.com" }),
			true,
		],
		["Bedrock with remote compaction disabled", makeBedrockModel({ remoteCompaction: { enabled: false } }), false],
		// A gateway may implement only Converse: native compaction needs an explicit opt-in.
		["a Bedrock gateway", makeBedrockModel({ baseUrl: gatewayUrl }), false],
		[
			"an opted-in Bedrock gateway",
			makeBedrockModel({ baseUrl: gatewayUrl, remoteCompaction: { enabled: true } }),
			true,
		],
		// Revisions without the model-card capability never take the lane, even when opted in.
		[
			"an opted-in Bedrock revision without the capability",
			makeBedrockModel({ id: "anthropic.claude-sonnet-4-6", remoteCompaction: { enabled: true } }),
			false,
		],
		["a Stencil Cloud row listing compaction", makeStencilModel(), true],
		["a Stencil Cloud row without it", makeStencilModel({ remoteCompaction: { enabled: false } }), false],
		// The capability declares Cloud's endpoint; the model line must still support the beta.
		["a Stencil Cloud Sonnet 4.5 row", makeStencilModel({ id: "anthropic/claude-sonnet-4-5" }), false],
		["a custom api declaring Anthropic compaction", makeGatewayModel(), true],
		[
			"a custom api declaring another compaction api",
			makeGatewayModel({ api: "openai-responses", enabled: true }),
			false,
		],
		["a custom api that does not opt in", makeGatewayModel({ api: "anthropic-messages" }), false],
		// A built-in adapter ignores `anthropicCompaction`, so the declaration never applies to one.
		["a built-in adapter declaring it", makeGatewayModel(undefined, "openai-completions"), false],
	])("%s → %p", (_name, model, expected) => {
		expect(shouldUseAnthropicNativeCompaction(model)).toBe(expected);
	});

	test("resolves the endpoint the way the transport does, so an ANTHROPIC_BASE_URL reroute is excluded", () => {
		const previous = Bun.env.ANTHROPIC_BASE_URL;
		Bun.env.ANTHROPIC_BASE_URL = "https://gateway.example.com";
		try {
			expect(shouldUseAnthropicNativeCompaction(makeModel())).toBe(false);
			expect(shouldUseAnthropicNativeCompaction(makeModel({ remoteCompaction: { enabled: true } }))).toBe(false);
		} finally {
			if (previous === undefined) delete Bun.env.ANTHROPIC_BASE_URL;
			else Bun.env.ANTHROPIC_BASE_URL = previous;
		}
	});

	test("counts as provider-native compaction behind the remote setting", () => {
		expect(shouldUseProviderNativeCompaction(makeModel(), { remoteEnabled: true })).toBe(true);
		expect(shouldUseProviderNativeCompaction(makeModel(), { remoteEnabled: false })).toBe(false);
		expect(shouldUseProviderNativeCompaction(makeBedrockModel(), { remoteEnabled: false })).toBe(false);
	});
});

describe("compact() Anthropic native lane", () => {
	test("compacts a custom-api model through its own api", async () => {
		const model = makeGatewayModel();
		const { calls, run } = signedLane(model, { content: NATIVE_SUMMARY, signature: "sig_gateway" });

		const result = await run();

		expect(calls).toHaveLength(1);
		expect(calls[0]?.model).toBe(model);
		expect(calls[0]?.options.anthropicCompaction).toBeDefined();
		expect(result.preserveData?.anthropicCompaction).toMatchObject({
			provider: "acme",
			content: NATIVE_SUMMARY,
			signature: "sig_gateway",
		});
	});

	test("sends only the summarized prefix with live controls and persists the signed summary", async () => {
		const completeSimple = vi.spyOn(ai, "completeSimple");
		const model = makeModel();
		const usage = { ...createAssistantMessage([]).usage, input: 64, output: 2002, cacheRead: 79_000 };
		const { calls, completeImpl } = signedLane(
			model,
			{ content: NATIVE_SUMMARY, signature: "sig_state_1" },
			{ usage },
		);
		const preparation = makePreparation();
		preparation.fileOps.read.add("/repo/src/handlers.ts");
		const tools = [
			{
				name: "read",
				description: "Read a file",
				parameters: { type: "object", properties: {} },
				execute: async () => ({ content: [{ type: "text" as const, text: "" }], details: undefined }),
			},
		];

		const result = await compact(preparation, model, "sk-ant-test", "keep the codeword", undefined, {
			completeImpl,
			remoteSystemPrompt: ["You are the live agent."],
			tools,
			extraContext: ["Branch: main"],
			loadExtraContext: async () => ["Fresh memory"],
		});

		expect(completeSimple).not.toHaveBeenCalled();
		expect(calls).toHaveLength(1);
		const [{ ctx, options }] = calls;
		// The tail is omitted, but live controls remain unchanged.
		expect(ctx.systemPrompt).toEqual(["You are the live agent."]);
		expect(ctx.tools).toBe(tools);
		expect(ctx.messages.map(message => message.content)).toEqual(["long history"]);
		// The first kept message is an assistant turn: metadata due before it closes the range.
		expect(options.anthropicCompaction).toEqual({
			instructions: expect.any(String),
			filesDueBefore: 2,
			retainedReplyAt: 2,
		});
		const instructions = options.anthropicCompaction?.instructions ?? "";
		expect(instructions).toContain("<additional-context>\n- Branch: main\n- Fresh memory\n</additional-context>");
		expect(instructions).toContain("The conversation above is the complete history to summarize.");
		expect(instructions).not.toContain("retained");
		expect(instructions.endsWith("respond with the summary text only.")).toBe(true);
		expect(instructions).toContain("MUST NOT call any tools");

		// The API's summary is the entry text, with the file lists the local summarizer
		// appends. The replay payload stays verbatim so the block matches the opaque state.
		const filesText = "<files>\n# /repo/src/\nhandlers.ts (Read)\n</files>";
		expect(result.summary).toContain(NATIVE_SUMMARY);
		expect(result.summary).toContain(filesText);
		expect(result.shortSummary).toBe("Remote compaction");
		expect(result.firstKeptEntryId).toBe("kept-1");
		const signed = { provider: "anthropic", content: NATIVE_SUMMARY, signature: "sig_state_1", filesText };
		expect(result.preserveData).toEqual({
			anthropicCompaction: { ...signed, model: "claude-fable-5", usedTokens: 79_064, exactTail: true },
		});
		expect(getAnthropicCompactionPayload(result.preserveData)).toEqual({
			type: "anthropicCompaction",
			...signed,
			exactTail: true,
		});
	});

	test("persists signed tool_changes verbatim and replays them with the previous summary", async () => {
		const model = makeModel();
		const toolChanges: Record<string, unknown>[] = [
			{ type: "tool_addition", tool: { type: "tool_reference", name: "lookup" }, opaque: { revision: 4 } },
			{ type: "tool_removal", tool: { type: "tool_reference", name: "legacy_lookup" } },
		];
		const { calls, run } = signedLane(model, { signature: "signed_1", toolChanges });

		const first = await run();
		expect(getAnthropicCompactionPayload(first.preserveData)?.toolChanges).toEqual(toolChanges);

		await run(makePreparation({ previousSummary: first.summary, previousPreserveData: first.preserveData }));
		expect(calls[1]?.ctx.messages[0]).toMatchObject({
			providerPayload: { type: "anthropicCompaction", signature: "signed_1", toolChanges },
		});
	});

	test("replays a signed summary written by another model of the same provider", async () => {
		const { calls, run } = signedLane(makeModel({ id: "claude-opus-5-5", name: "Claude Opus 5.5" }));
		await run(
			makePreparation(
				previousSigned({ content: "prior signed summary", signature: "fable_sig", model: "claude-fable-5" }),
			),
		);
		expect(calls[0]?.ctx.messages[0]).toMatchObject({
			providerPayload: { type: "anthropicCompaction", signature: "fable_sig" },
		});
	});

	test("compacts Bedrock Converse models through the native lane and persists the signed block", async () => {
		const model = makeBedrockModel();
		const { calls, run } = signedLane(model, { content: NATIVE_SUMMARY, signature: "bedrock_sig_2" });

		const result = await run(
			makePreparation({
				previousSummary: "prior Bedrock summary",
				previousPreserveData: {
					anthropicCompaction: {
						provider: model.provider,
						content: "prior Bedrock summary",
						signature: "bedrock_sig_1",
					},
				},
				recentMessages: [assistantMessage(model, { content: [{ type: "text", text: "recent" }], timestamp: 2 })],
			}),
		);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.model).toBe(model);
		expect(calls[0]?.options.anthropicCompaction).toEqual({
			instructions: expect.any(String),
			filesDueBefore: 2,
			retainedReplyAt: 2,
		});
		expect(calls[0]?.ctx.messages[0]).toMatchObject({
			providerPayload: { type: "anthropicCompaction", signature: "bedrock_sig_1" },
		});
		expect(result.preserveData?.anthropicCompaction).toMatchObject({
			provider: "amazon-bedrock",
			content: NATIVE_SUMMARY,
			signature: "bedrock_sig_2",
		});
	});

	test("moves the cut past tool pairs, same-role boundaries, and system/developer-first tails", () => {
		const assistant = (content: AssistantMessage["content"]): Message => assistantMessage(makeModel(), { content });
		const call = assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: {} }]);
		const result: Message = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "bytes" }],
			isError: false,
			timestamp: 2,
		};
		const done = assistant([{ type: "text", text: "done" }]);
		expect(findAnthropicCompactionCut([user("start"), call, result, done, user("next")], 2)).toBe(3);
		expect(findAnthropicCompactionCut([user("old"), user("same"), done], 1)).toBe(2);
		for (const role of ["developer", "system"] as const) {
			expect(findAnthropicCompactionCut([user("old"), { role, content: "control", timestamp: 2 }, done], 1)).toBe(2);
		}
		expect(findAnthropicCompactionCut([user("old"), user("same")], 1)).toBe(2);
		expect(findAnthropicCompactionCut([user("old"), call, result], 2)).toBe(3);
	});

	test("persists the advanced cut and summarizes everything when no safe tail exists", async () => {
		const model = makeModel();
		const { calls, run } = signedLane(model);
		const sent = () => calls.at(-1)?.ctx.messages.map(message => message.content);

		const advanced = await run(
			makePreparation({
				recentMessages: [
					user("same-role tail", 2),
					assistantMessage(model, { content: [{ type: "text", text: "safe tail" }], timestamp: 3 }),
				],
				recentEntryIds: ["kept-1", "kept-2"],
			}),
		);
		expect(advanced.firstKeptEntryId).toBe("kept-2");
		expect(sent()).toEqual(["long history", "same-role tail"]);

		const none = await run(
			makePreparation({ recentMessages: [user("no safe boundary", 2)], recentEntryIds: ["kept-1"] }),
		);
		expect(none.firstKeptEntryId).toBe("");
		expect(sent()).toEqual(["long history", "no safe boundary"]);
	});

	test("leads a follow-up compaction with a legacy replay block and replaces it with a signature", async () => {
		const { calls, run } = signedLane(makeModel(), { content: "second summary", signature: "sig_2" });
		const legacy = {
			provider: "anthropic",
			content: "first summary",
			encryptedContent: "enc_state_0",
			filesText: "<files>\n# /repo/src/\nold.ts (Read)\n</files>",
		};

		const result = await run(
			makePreparation({
				previousSummary: "first summary",
				// The previous summary committed after the retained message (t=2).
				previousSummaryTimestamp: new Date(1_500).toISOString(),
				previousPreserveData: { anthropicCompaction: { ...legacy, model: "claude-fable-5" }, appKey: "kept" },
			}),
		);

		const [{ ctx }] = calls;
		expect(ctx.messages[0]).toMatchObject({
			role: "user",
			providerPayload: { type: "anthropicCompaction", ...legacy },
		});
		expect(ctx.messages.slice(1).map(message => message.content)).toEqual(["long history"]);
		// The stale slot is replaced, unrelated preserve data survives. The previous summary
		// predates `exactTail`: its metadata replayed after the first retained turn, so it is
		// not carried by position.
		expect(result.preserveData).toEqual({
			appKey: "kept",
			anthropicCompaction: {
				provider: "anthropic",
				content: result.summary,
				signature: "sig_2",
				exactTail: true,
				model: "claude-fable-5",
				usedTokens: 0,
			},
		});
	});

	test("carries earlier file metadata replayed inside the new retained tail and drops it when it precedes the tail", async () => {
		const { run } = signedLane(makeModel());
		// Committed after the retained message (t=2).
		const carried = await run(makePreparation(previousSigned(OLD_FILES, 1_500)));
		expect(carried.preserveData?.anthropicCompaction).toMatchObject({
			exactTail: true,
			retainedFiles: [{ text: OLD_FILES.filesText, after: 1_500 }],
		});
		// Committed before the retained message: the old metadata sits inside the summarized
		// range and is summarized with it.
		const older = [{ text: "<files>older.ts (Read)</files>", after: 0 }];
		const dropped = await run(makePreparation(previousSigned({ ...OLD_FILES, retainedFiles: older }, 1)));
		expect(dropped.preserveData?.anthropicCompaction).not.toHaveProperty("retainedFiles");
	});

	test("keeps metadata due at the cut with a kept user turn instead of ending the request with it", async () => {
		const model = makeModel();
		const { calls, run } = signedLane(model);
		const result = await run(
			makePreparation({
				// The previous summary kept these two turns...
				messagesToSummarize: [
					user("old ask", 1_000),
					assistantMessage(model, { content: [{ type: "text", text: "old answer" }], timestamp: 1_100 }),
				],
				// ...and the cut lands on the first turn created after its commit, so live
				// requests sent its metadata merged into this user turn.
				recentMessages: [
					user("new ask", 2_000),
					assistantMessage(model, { content: [{ type: "text", text: "new answer" }], timestamp: 2_100 }),
				],
				...previousSigned(OLD_FILES, 1_500),
			}),
		);
		// The request ends on the summarized assistant turn; the new summary replays the
		// metadata before the kept user turn, where live requests had it.
		const dueBefore = calls[0]?.options.anthropicCompaction?.filesDueBefore ?? Number.POSITIVE_INFINITY;
		expect(1_500 < dueBefore).toBe(false);
		expect(result.preserveData?.anthropicCompaction).toMatchObject({
			retainedFiles: [{ text: OLD_FILES.filesText, after: 1_500 }],
		});
	});

	const HOUR = 3_600_000;
	const SAVED_AT = 10 * HOUR;
	const icon = "\ue0a0";
	/** A reply that ended at `at` on the local clock and started on a gateway's clock, `skew` apart. */
	const skewedReply = (id: string, at: number, skew: number, block?: "text"): AssistantMessage =>
		assistantMessage(makeModel(), {
			content: block
				? [{ type: "text", text: id }]
				: [
						{ type: "thinking", thinking: "plan", thinkingSignature: `sig-${id}` },
						{ type: "toolCall", id, name: "read", arguments: {} },
					],
			stopReason: block ? "stop" : "toolUse",
			timestamp: at + skew,
			completedAt: at,
		});
	const toolResult = (id: string, text: string, timestamp: number): Message => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp,
	});
	// Every history keeps one tool batch with an icon from before the previous summary.
	const iconBatch = (skew: number) => [
		skewedReply("k1", SAVED_AT - 90, skew),
		toolResult("k1", `out ${icon}`, SAVED_AT - 80),
	];
	const HISTORIES: Record<string, (skew: number) => { summarized: Message[]; retained: Message[] }> = {
		"a new reply": skew => ({
			summarized: iconBatch(skew),
			retained: [skewedReply("n1", SAVED_AT + 10, skew), toolResult("n1", "new", SAVED_AT + 20)],
		}),
		"a kept reply": skew => ({
			summarized: iconBatch(skew),
			retained: [
				skewedReply("k2", SAVED_AT - 70, skew),
				toolResult("k2", "kept", SAVED_AT - 60),
				skewedReply("n1", SAVED_AT + 10, skew, "text"),
			],
		}),
		"a prompt after a new reply": skew => ({
			summarized: [...iconBatch(skew), skewedReply("n1", SAVED_AT + 10, skew, "text")],
			retained: [user("next", SAVED_AT + 20), skewedReply("n2", SAVED_AT + 30, skew, "text")],
		}),
		"a prompt before a kept reply": skew => ({
			summarized: [...iconBatch(skew), skewedReply("k2", SAVED_AT - 70, skew, "text")],
			retained: [user("next", SAVED_AT - 60), skewedReply("k3", SAVED_AT - 50, skew, "text")],
		}),
		"a prompt no reply has followed": skew => ({
			summarized: [...iconBatch(skew), skewedReply("n1", SAVED_AT + 10, skew, "text")],
			retained: [user("next", SAVED_AT + 20)],
		}),
	};
	describe.each([
		{ clock: "equal to", skew: 0 },
		{ clock: "an hour behind", skew: -HOUR },
		{ clock: "an hour ahead of", skew: HOUR },
	])("with a gateway clock $clock the local one", ({ skew }) => {
		test.each(Object.keys(HISTORIES))(
			"sends a second compaction as live requests did, retaining from %s",
			async name => {
				const { summarized, retained } = HISTORIES[name]!(skew);
				const model = makeModel();
				const bodies: Array<{ messages: unknown[] }> = [];
				const fetch: ai.FetchImpl = async (_input, init) => {
					// Cache breakpoints follow the end of each request.
					bodies.push(
						JSON.parse(requestBodyText(init) ?? "{}", (key, value) =>
							key === "cache_control" ? undefined : value,
						),
					);
					return new Response(
						JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no" } }),
						{
							status: 400,
						},
					);
				};
				const previous = { content: "summary", signature: "sig", exactTail: true as const };
				await compact(
					makePreparation({
						messagesToSummarize: summarized,
						recentMessages: retained,
						recentEntryIds: retained.map((_, index) => `kept-${index + 1}`),
						...previousSigned(previous, SAVED_AT),
					}),
					model,
					"sk-ant-test",
					undefined,
					undefined,
					{ fetch, remoteSystemPrompt: ["plain"] },
				).catch(() => undefined);
				await ai
					.streamSimple(
						model,
						{
							systemPrompt: ["plain"],
							messages: [
								{
									role: "user",
									content: "summary",
									providerPayload: { type: "anthropicCompaction", provider: "anthropic", ...previous },
									timestamp: SAVED_AT,
								},
								...summarized,
								...retained,
								user("latest", SAVED_AT + 100),
							],
						},
						{ apiKey: "sk-ant-test", fetch },
					)
					.result();

				const [compaction, live] = [bodies[0]!, bodies.at(-1)!];
				expect(compaction).toHaveProperty("compaction");
				expect(compaction.messages.length).toBeGreaterThan(1);
				expect(live.messages.slice(0, compaction.messages.length)).toEqual(compaction.messages);
				expect(JSON.stringify(live).match(/<glyph-tokens>/g)).toHaveLength(1);
			},
		);
	});

	describe.each([
		{ clock: "equal to", skew: 0 },
		{ clock: "an hour behind", skew: -HOUR },
		{ clock: "an hour ahead of", skew: HOUR },
	])("in a running agent with a gateway clock $clock the local one", ({ skew }) => {
		const savedAt = Date.now() - 10_000;
		const keptBatches = (stamped: boolean) =>
			[
				skewedReply("k1", savedAt - 90, 0),
				toolResult("k1", `out ${icon}`, savedAt - 80),
				skewedReply("k2", savedAt - 70, 0),
				toolResult("k2", "plain", savedAt - 60),
			].map(message => (stamped || message.role !== "assistant" ? message : { ...message, completedAt: undefined }));
		const bash = [user("bash output", savedAt - 50)];
		const go = user("go", savedAt + 10);
		const developer: Message = { role: "developer", content: `go ${icon}`, timestamp: savedAt + 10 };
		test.each([
			{ history: "completed kept replies, then a tool call", kept: keptBatches(true), ask: go, calls: true },
			{ history: "completed kept replies, then an answer", kept: keptBatches(true), ask: go, calls: false },
			{ history: "kept replies without completedAt", kept: keptBatches(false), ask: go, calls: true },
			{ history: "no kept reply, then a tool call", kept: bash, ask: user(`go ${icon}`, savedAt + 10), calls: true },
			{ history: "no kept reply, then an answer", kept: bash, ask: user(`go ${icon}`, savedAt + 10), calls: false },
			{
				history: "a prompt from before the summary",
				kept: bash,
				ask: user(`go ${icon}`, savedAt - 10),
				calls: false,
			},
			{ history: "a developer message", kept: bash, ask: developer, calls: false },
		])(
			"sends the same messages in the run, at the next prompt and to compaction: $history",
			async ({ kept, ask, calls }) => {
				const model = makeModel();
				const bodies: Array<{ messages: unknown[] }> = [];
				const fetch: ai.FetchImpl = async (_input, init) => {
					// A cache breakpoint follows the end of each request and turns the string it lands on into a block.
					bodies.push(
						JSON.parse(requestBodyText(init) ?? "{}", (key, value) => {
							if (key === "cache_control") return undefined;
							return key === "content" && typeof value === "string" ? [{ type: "text", text: value }] : value;
						}),
					);
					return new Response(
						JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no" } }),
						{ status: 400 },
					);
				};
				const previous = { content: "summary", signature: "sig", exactTail: true as const };
				let replies = 0;
				const agent = new Agent({
					initialState: {
						model,
						systemPrompt: ["plain"],
						tools: [
							{
								name: "read",
								label: "Read",
								description: "reads",
								parameters: type({}),
								execute: async () => ({ content: [{ type: "text", text: "new" }] }),
							},
						],
						messages: [
							{
								role: "user",
								content: "summary",
								providerPayload: { type: "anthropicCompaction", provider: "anthropic", ...previous },
								timestamp: savedAt,
							},
							...kept,
						],
					},
					streamFn: async (requestModel, context) => {
						await ai.streamSimple(requestModel, context, { apiKey: "sk-ant-test", fetch }).result();
						const id = `n${++replies}`;
						const { completedAt: _local, ...message } = skewedReply(
							id,
							Date.now(),
							skew,
							calls && replies === 1 ? undefined : "text",
						);
						const stream = new AssistantMessageEventStream();
						stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
						return stream;
					},
				});
				// A session stamps the emitted copy, which the agent keeps for the next prompt.
				agent.subscribe(event => {
					if (event.type === "message_end" && event.message.role === "assistant")
						event.message.completedAt = Date.now();
				});
				agent.followUp(user("follow-up", Date.now()));
				await agent.prompt(ask);
				await agent.prompt(user("next", Date.now()));

				expect(bodies).toHaveLength(calls ? 4 : 3);
				for (const [index, body] of bodies.entries()) {
					expect(JSON.stringify(body).match(/<glyph-tokens>/g)).toHaveLength(1);
					const earlier = bodies[index - 1]?.messages ?? [];
					expect(body.messages.slice(0, earlier.length)).toEqual(earlier);
				}

				// A compaction that keeps the run's second reply summarizes exactly what its request sent.
				const history = agent.state.messages.slice(1);
				const cut = history.findIndex(
					message =>
						message.role === "assistant" &&
						message.content.some(block => block.type === "text" && block.text === "n2"),
				);
				const live = bodies[1]!;
				await compact(
					makePreparation({
						messagesToSummarize: history.slice(0, cut),
						recentMessages: history.slice(cut),
						recentEntryIds: history.slice(cut).map((_, index) => `kept-${index + 1}`),
						...previousSigned(previous, savedAt),
					}),
					model,
					"sk-ant-test",
					undefined,
					undefined,
					{ fetch, remoteSystemPrompt: ["plain"] },
				).catch(() => undefined);
				const compaction = bodies[calls ? 4 : 3];
				expect(compaction).toHaveProperty("compaction");
				expect(compaction?.messages).toEqual(live.messages);
			},
		);
	});

	test("builds the request from the host's live provider context of the whole history", async () => {
		const { calls, run } = signedLane(makeModel());
		const liveContext: Context = { systemPrompt: ["live prompt"], messages: [user("live bytes")], tools: [] };
		const built: unknown[][] = [];
		const text = (messages: AgentMessage[]) =>
			messages.map(message =>
				"content" in message && typeof message.content === "string" ? message.content : message.role,
			);
		await run(makePreparation(), {
			remoteSystemPrompt: ["stale prompt"],
			buildProviderContext: async (summarized, retained) => {
				built.push(text(summarized), text(retained));
				return liveContext;
			},
		});
		// The host sees the summarized range and the retained tail, and its result is sent as built.
		expect(built).toEqual([["long history"], ["assistant"]]);
		expect(calls[0]?.ctx).toBe(liveContext);
	});

	test("derives the rewrite marker from the oldest replayed message, not the previous commit", async () => {
		const { calls, run } = signedLane(makeModel());
		// Re-summarized turns can predate the previous compaction's commit.
		await run(
			makePreparation({
				messagesToSummarize: [user("long history", 2000)],
				recentMessages: [user("recent", 3000)],
				previousSummary: "first summary",
				previousSummaryTimestamp: new Date(90_000).toISOString(),
				previousPreserveData: { anthropicCompaction: { provider: "anthropic", content: "first summary" } },
			}),
		);

		const [first, second] = calls[0]!.ctx.messages as Array<Message & { historyRewriteAt?: number }>;
		expect(first?.historyRewriteAt).toBe(2_000 - 1);
		expect(first?.historyRewriteAt).toBeLessThan(second?.timestamp ?? 0);
	});

	test("re-issues the live turn's reasoning: its effort (none included) and forced-off reasoning", async () => {
		const request = async (options: SummaryOptions) => {
			const { calls, run } = signedLane(makeModel());
			await run(makePreparation(), options);
			expect(calls).toHaveLength(1);
			return calls[0]!.options;
		};
		// Without a live effort, Inherit falls back to the compaction default.
		expect((await request({ thinkingLevel: ThinkingLevel.Inherit })).reasoning).toBeDefined();
		expect(
			(await request({ thinkingLevel: ThinkingLevel.Inherit, liveEffort: { effort: undefined } })).reasoning,
		).toBeUndefined();
		expect(await request({ liveEffort: { effort: Effort.Low }, forceReasoningOff: true })).toMatchObject({
			reasoning: Effort.Low,
			forceReasoningOff: true,
		});
	});

	test("compacts below the old threshold without changing the live request controls", async () => {
		const { calls, run } = signedLane(makeModel(), { content: "small summary" });
		const result = await run(makePreparation({ tokensBefore: 1_000 }));
		expect(calls[0]?.ctx.systemPrompt).toEqual([]);
		expect(calls[0]?.options.anthropicCompaction).toEqual({
			instructions: expect.any(String),
			filesDueBefore: 2,
			retainedReplyAt: 2,
		});
		expect(result.preserveData?.anthropicCompaction).toMatchObject({ signature: "sig", content: "small summary" });
	});

	test.each<Pick<AssistantMessage, "stopReason" | "stopDetails">>([
		{ stopReason: "length", stopDetails: { type: "max_tokens" } },
		{ stopReason: "toolUse", stopDetails: { type: "tool_use" } },
		{ stopReason: "stop", stopDetails: { type: "refusal" } },
		{ stopReason: "stop", stopDetails: { type: "end_turn" } },
		{ stopReason: "length", stopDetails: { type: "context_window" } },
	])("no-summary stop $stopDetails.type falls through as NativeCompactionError", async stop => {
		const completeSimple = vi.spyOn(ai, "completeSimple");
		const model = makeModel();
		const { calls, run } = lane(model, () =>
			assistantMessage(model, { ...stop, content: [{ type: "text", text: "not a summary" }] }),
		);
		const failure = run();
		await expect(failure).rejects.toBeInstanceOf(NativeCompactionError);
		// The log line is the only place a user sees why native compaction fell back.
		await expect(failure).rejects.toThrow(`stop reason: ${stop.stopDetails?.type}`);
		expect(calls).toHaveLength(1);
		expect(completeSimple).not.toHaveBeenCalled();
	});

	test("rejects an unsigned compaction block rather than storing an unusable summary", async () => {
		const { run } = signedLane(makeModel(), { content: "unsigned", signature: undefined });
		await expect(run()).rejects.toBeInstanceOf(NativeCompactionError);
	});

	test.each([
		["a thrown abort", () => Promise.reject(new AIError.AbortError())],
		// completeSimple reports cancellation as a resolved message.
		[
			"a resolved aborted response",
			() => assistantMessage(makeModel(), { stopReason: "aborted", errorMessage: "Request was aborted" }),
		],
	])("%s during the native request propagates as the abort, not as a native failure", async (_name, respond) => {
		const controller = new AbortController();
		const { run } = lane(makeModel(), () => {
			controller.abort();
			return respond() as AssistantMessage;
		});
		await expect(run(makePreparation(), {}, controller.signal)).rejects.toBeInstanceOf(AIError.AbortError);
	});

	test("a resolved error response keeps its HTTP status for downstream classification", async () => {
		const model = makeModel();
		const { run } = lane(model, () =>
			assistantMessage(model, { stopReason: "error", errorMessage: "invalid x-api-key", errorStatus: 401 }),
		);

		const failure = await run().catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(NativeCompactionError);
		const cause = (failure as NativeCompactionError).cause;
		expect(cause).toBeInstanceOf(AIError.ProviderHttpError);
		expect((cause as AIError.ProviderHttpError).status).toBe(401);
		expect(AIError.is(AIError.classify(cause), AIError.Flag.AuthFailed)).toBe(true);
		// The Anthropic Messages provider loop owns transport retries; callers must not replay on top of it.
		expect((failure as NativeCompactionError).transportRetried).toBe(true);
	});

	test("honors the caller's oneshot retry opt-out: one full-context attempt, then the native failure", async () => {
		const { calls, run } = lane(makeModel(), () => {
			throw new AIError.ProviderHttpError("overloaded_error", 529);
		});

		await expect(run(makePreparation(), { oneshotRetry: false })).rejects.toBeInstanceOf(NativeCompactionError);
		expect(calls).toHaveLength(1);

		// The same transient failure retries under the default policy, so the single
		// attempt above is the opt-out at work, not an unretryable error.
		calls.length = 0;
		await expect(run()).rejects.toBeInstanceOf(NativeCompactionError);
		expect(calls.length).toBeGreaterThan(1);
	});

	test("carries a prior snapcompact archive once, inside the previous summary", async () => {
		const { calls, run } = signedLane(makeModel(), { signature: "sig_archive" });
		const text = "ARCHIVE-SENTINEL-7f3a";
		const result = await run(
			makePreparation({
				previousSummary: "snapcompact lead-in",
				previousPreserveData: {
					[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: text.length, truncatedChars: 0, text },
				},
			}),
		);

		expect(JSON.stringify(calls[0]?.ctx.messages).split(text).length - 1).toBe(1);
		expect(calls[0]?.ctx.messages.map(message => message.role)).toEqual(["user", "user"]);
		expect(result.preserveData).toEqual({
			anthropicCompaction: {
				provider: "anthropic",
				content: result.summary,
				signature: "sig_archive",
				exactTail: true,
				model: "claude-fable-5",
				usedTokens: 0,
			},
		});
	});

	test.each([true, false])(
		"reads a GPT snapcompact archive without reasoning for a Claude summarizer (remoteEnabled=%p)",
		async remoteEnabled => {
			const REASONING = "PRIVATE-REASONING";
			// A previous compaction archived under GPT, reasoning included, with a tool output
			// that quotes a reasoning label as file content.
			const archived = await snapcompact.compact({
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [
					...Array.from({ length: 4 }, (_, i) => [
						user(`turn ${i}`),
						assistantMessage(openAiModel, {
							content: [
								{ type: "thinking", thinking: `${REASONING} ${i}\n\n${REASONING} ${i} continued` },
								{ type: "text", text: `reply ${i}` },
							],
						}),
					]).flat(),
					assistantMessage(openAiModel, {
						content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
					}),
					{
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "read",
						content: [{ type: "text", text: "notes.md\n¶think: quoted in the file\nUSER_FILE_CONTENT" }],
						isError: false,
						timestamp: 2,
					},
				],
				turnPrefixMessages: [],
				tokensBefore: 50_000,
				fileOps: snapcompact.createFileOps(),
			});
			expect(archived.summary).toContain("¶think:");
			const model = makeModel();
			const { calls, run } = signedLane(
				model,
				{ content: "summarized" },
				{
					content: [{ type: "text", text: "summarized" }],
				},
			);

			await run(
				makePreparation({
					previousSummary: archived.summary,
					previousPreserveData: archived.preserveData,
					settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled },
				}),
			);

			const wire = JSON.stringify(calls.map(call => call.ctx.messages));
			expect(wire).toContain("reply 3");
			expect(wire).toContain("USER_FILE_CONTENT");
			expect(wire).not.toContain(REASONING);
			expect(wire).not.toContain("assistant reasoning");
		},
	);

	describe("budgets thinking for the effort in force, not one selected since the last turn", () => {
		const model = getBundledModel("anthropic", "claude-opus-5-5") as Model<"anthropic-messages">;
		test.each<[string, AnthropicRequestControls["effort"], Effort | undefined, string | undefined, number]>([
			[
				"high in force, low selected",
				{ topLevel: "high", tail: "high" },
				Effort.Low,
				"high",
				13_107 + ai.ANTHROPIC_THINKING.high,
			],
			// The request runs at the API's per-model default, unknown here, so it gets the
			// largest effort's allowance: never less than the wire uses. Claude 5.6 needs
			// at least 64,000 tokens there, or it can cut the summary off.
			[
				"API default in force, low selected",
				{ topLevel: null, tail: null },
				Effort.Low,
				undefined,
				32_000 + ai.ANTHROPIC_THINKING.max,
			],
			[
				"high in force, thinking turned off",
				{ topLevel: "high", tail: "high" },
				undefined,
				"high",
				13_107 + ai.ANTHROPIC_THINKING.high,
			],
		])("%s", async (_name, recorded, requested, effort, maxTokens) => {
			const bodies: Array<{ max_tokens?: number; output_config?: { effort?: string } }> = [];
			const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
				bodies.push(JSON.parse(String(init?.body)));
				return Response.json(
					{ type: "error", error: { type: "invalid_request_error", message: "captured" } },
					{
						status: 400,
					},
				);
			};
			const messages: Message[] = [
				user("Audit the handlers."),
				assistantMessage(model, {
					content: [{ type: "text", text: "Audited." }],
					timestamp: 2,
					requestControls: { messageIndex: 1, effort: recorded },
				}),
				user("Continue.", 3),
			];
			await expect(
				requestAnthropicNativeCompaction(
					model,
					"sk-ant-test",
					{
						context: { systemPrompt: ["Audit."], messages },
						instructions: "Summarize.",
						maxTokens: 13_107,
						reasoning: requested,
					},
					undefined,
					{ fetch, telemetry: undefined },
				),
			).rejects.toThrow("captured");
			expect(bodies).toHaveLength(1);
			expect(bodies[0]?.output_config?.effort).toBe(effort);
			expect(bodies[0]?.max_tokens).toBe(maxTokens);
		});
	});
});

describe("native compaction entries read back", () => {
	test("a native summary stays readable by every model and keeps its retained tail", () => {
		const ts = (n: number) => new Date(n).toISOString();
		const preserveData = withAnthropicCompactionPreserveData(undefined, {
			provider: "anthropic",
			content: "native summary text",
		});
		const message = (id: string, parentId: string | null, n: number, content: string): SessionEntry => ({
			type: "message",
			id,
			parentId,
			timestamp: ts(n),
			message: user(content, n),
		});
		const compaction = {
			type: "compaction" as const,
			id: "c1",
			parentId: "m2",
			timestamp: ts(3),
			summary: "native summary text",
			firstKeptEntryId: "m2",
			tokensBefore: 100_000,
			preserveData,
		};
		const head = [message("m1", null, 1, "summarized away"), message("m2", "m1", 2, "retained tail")];
		const after = message("m3", "c1", 4, "after compaction");
		const settings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 };
		const contents = (messages: AgentMessage[] | undefined) =>
			messages?.map(m => ("content" in m ? m.content : undefined));

		// Unlike an opaque OpenAI replay blob, the text summary is portable.
		expect(remotePreserveReusable(preserveData, openAiModel, settings)).toBe(true);
		expect(remotePreserveReusable(preserveData, makeModel(), settings)).toBe(true);

		const next = prepareCompaction([...head, compaction, after], settings, openAiModel);
		expect(next?.previousSummary).toBe("native summary text");
		expect(next?.previousSummaryTimestamp).toBe(ts(3));
		// The retained tail lives in entries (like a local summary), so the next compaction
		// re-reads it from `firstKeptEntryId` rather than from the payload.
		expect(contents(next?.messagesToSummarize)).toEqual(["retained tail"]);
		expect(contents(next?.recentMessages)).toEqual(["after compaction"]);

		// An empty snapshot tail must still expose turns appended while the signed summary
		// was being computed to the next compaction.
		const emptyTail = { ...compaction, firstKeptEntryId: "", providerReplayThroughEntryId: "m1" };
		const afterGrowth = prepareCompaction([...head, emptyTail, after], settings, makeModel());
		expect(contents(afterGrowth?.messagesToSummarize)).toEqual(["retained tail"]);
		expect(contents(afterGrowth?.recentMessages)).toEqual(["after compaction"]);
	});

	test("drops persisted signed state whose tool_changes are malformed instead of replaying a partial block", () => {
		expect(
			getAnthropicCompactionPayload({
				anthropicCompaction: {
					provider: "anthropic",
					content: "signed summary",
					signature: "signature",
					toolChanges: [{ type: "tool_addition" }, "malformed"],
				},
			}),
		).toBeUndefined();
	});
});

import { describe, expect, it } from "bun:test";
import {
	type AnthropicOptions,
	convertAnthropicMessages,
	streamAnthropic,
	supportsAnthropicCompaction,
} from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, Context, Message, Model, ModelSpec, Tool, UserMessage } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withEnv, withOfficialAnthropicEndpoint } from "./helpers";

const spec: ModelSpec<"anthropic-messages"> = {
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
const model = buildModel(spec);
const variant = (extra: Partial<ModelSpec<"anthropic-messages">>) => buildModel({ ...spec, ...extra });
const SUMMARY = "## Goal\nAudit the handlers.\n\n## Next Steps\nContinue with chunk 11.";
const SIGNATURE = "sig_opaque_on_demand";
const COMPACTION_BLOCK = { type: "compaction" as const, content: SUMMARY, signature: SIGNATURE };
const BETA = "compact-2026-09-04";
const SUMMARIZE = { type: "summarize" };
const CLEAR_THINKING = { edits: [{ type: "clear_thinking_20251015", keep: "all" }] };
const FILES = "<files>handlers.ts (Read)</files>";
// Opaque records covered by the signature; the lone surrogate must survive replay sanitization.
const SIGNED_TOOL_CHANGES: Record<string, unknown>[] = [
	{ type: "tool_addition", tool: { type: "tool_reference", name: "search" }, opaque: { exact: "\ud800" } },
	{ type: "tool_removal", tool: { type: "tool_reference", name: "legacy_search" } },
];
const ENCRYPTED = "enc_opaque_legacy";
const vertexUrl =
	"https://us-east5-aiplatform.googleapis.com/v1/projects/p/locations/us-east5/publishers/anthropic/models/claude-fable-5:rawPredict";
const context: Context = {
	systemPrompt: ["Keep the audit concise."],
	messages: [{ role: "user", content: "Audit the handlers.", timestamp: 1 }],
};

const user = (content: string, timestamp: number): UserMessage => ({ role: "user", content, timestamp });

function summaryMessage(
	state: {
		filesText?: string;
		retainedFiles?: Array<{ text: string; after: number }>;
		encryptedContent?: string;
	} = {},
	{ provider = "anthropic", timestamp = 1, signed = true } = {},
): UserMessage {
	const payload = { type: "anthropicCompaction" as const, provider, content: SUMMARY, exactTail: true as const };
	return {
		role: "user",
		content: `<summary>${SUMMARY}</summary>`,
		providerPayload: { ...payload, ...(signed ? { signature: SIGNATURE } : {}), ...state },
		timestamp,
	};
}

function assistantTurn(
	content: AssistantMessage["content"],
	timestamp: number,
	extra?: Partial<AssistantMessage>,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		timestamp,
		provider: "anthropic",
		model: model.id,
		api: "anthropic-messages",
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		...extra,
	};
}

interface Captured {
	beta: string;
	payload: Record<string, unknown>;
	message: AssistantMessage;
	wire: Array<Record<string, unknown> & { role: string; content?: unknown[]; output_config?: { effort?: string } }>;
	json: string;
}

async function captureRequest(
	requestModel: Model<"anthropic-messages">,
	options: AnthropicOptions,
	messages: Message[] = context.messages,
	tools?: Tool[],
	inactiveTools?: Tool[],
): Promise<Captured> {
	let beta = "";
	let payload: Record<string, unknown> = {};
	const fetchMock: typeof fetch = Object.assign(
		async (_input: string | URL | Request, init?: RequestInit) => {
			beta = new Headers(init?.headers).get("anthropic-beta") ?? "";
			payload = JSON.parse(requestBodyText(init) ?? "{}");
			return errorResponse(400, { type: "invalid_request_error", message: "captured" });
		},
		{ preconnect: fetch.preconnect },
	);
	const message = await streamAnthropic(
		requestModel,
		{ ...context, messages, tools, inactiveTools },
		{ apiKey: "sk-ant-test", ...options, fetch: fetchMock },
	).result();
	const wire = (payload.messages ?? []) as Captured["wire"];
	return { beta, payload, message, wire, json: JSON.stringify(wire) };
}

async function captureInjected(baseURL: string, options: AnthropicOptions = { anthropicCompaction: {} }) {
	let beta = "";
	let payload: Record<string, unknown> = {};
	await streamAnthropic(model, context, {
		apiKey: "sk-ant-test",
		...options,
		client: {
			baseURL,
			messages: {
				create: (value, requestOptions) => {
					payload = { ...value };
					beta = new Headers(requestOptions?.headers).get("anthropic-beta") ?? "";
					throw new Error("captured");
				},
			},
		},
	}).result();
	return { beta, payload };
}

function errorResponse(status: number, error: Record<string, unknown>): Response {
	return new Response(JSON.stringify({ type: "error", error }), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function compactionStream(stopReason: string, toolChanges?: unknown): Response {
	const events = [
		{
			type: "message_start",
			message: { id: "msg_compact", model: model.id, usage: { input_tokens: 0, output_tokens: 0 } },
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: { ...COMPACTION_BLOCK, ...(toolChanges !== undefined ? { tool_changes: toolChanges } : {}) },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: stopReason },
			usage: {
				input_tokens: 0,
				output_tokens: 0,
				iterations: [
					{ type: "compaction", input_tokens: 64, output_tokens: 2002, cache_creation_input_tokens: 80_082 },
				],
			},
		},
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "Content-Type": "text/event-stream" },
	});
}

/** Streams against `responses` in order (the last repeats); returns the result and request count. */
async function streamMocked(responses: Array<() => Response>, options: AnthropicOptions = { anthropicCompaction: {} }) {
	let requests = 0;
	const fetchMock: typeof fetch = Object.assign(async () => responses[Math.min(requests++, responses.length - 1)](), {
		preconnect: fetch.preconnect,
	});
	const result = await streamAnthropic(model, context, {
		apiKey: "sk-ant-test",
		...options,
		fetch: fetchMock,
	}).result();
	return { result, requests };
}

withOfficialAnthropicEndpoint();

describe("Anthropic on-demand compaction requests", () => {
	it("sends top-level summarize with instructions, strips conflicting controls and retains normal non-compaction behavior", async () => {
		const compacting = await captureRequest(model, {
			thinkingEnabled: true,
			toolChoice: "any",
			stopSequences: ["HALT"],
			taskBudget: { type: "tokens", total: 4096, remaining: 1024 },
			anthropicCompaction: { instructions: "Record the findings." },
		});
		expect(compacting.payload).toMatchObject({
			compaction: { type: "summarize", instructions: "Record the findings." },
			tool_choice: { type: "auto" },
			output_config: { task_budget: { type: "tokens", total: 4096 } },
		});
		expect(compacting.payload.context_management).toBeUndefined();
		expect(compacting.payload.stop_sequences).toBeUndefined();
		expect(JSON.stringify(compacting.payload.output_config)).not.toContain("remaining");
		expect(compacting.beta).toContain(BETA);
		expect(compacting.beta).not.toContain("compact-2026-01-12");
		const plain = await captureRequest(model, { thinkingEnabled: true, stopSequences: ["HALT"] });
		expect(plain.payload).toMatchObject({ context_management: CLEAR_THINKING, stop_sequences: ["HALT"] });
		expect(plain.payload.compaction).toBeUndefined();
		expect(plain.beta).not.toContain(BETA);
	});

	it("strips an overridden output format and incompatible fields before dispatch", async () => {
		const { payload } = await captureInjected("https://api.anthropic.com", {
			anthropicCompaction: {},
			onPayload: value => ({
				...(value as object),
				stop_sequences: ["HALT"],
				tool_choice: { type: "tool", name: "read" },
				context_management: CLEAR_THINKING,
				output_config: {
					format: { type: "json_schema" },
					task_budget: { type: "tokens", total: 4096, remaining: 1024 },
				},
			}),
		});
		expect(payload).toMatchObject({ compaction: SUMMARIZE, tool_choice: { type: "auto" } });
		expect(payload.output_config).toEqual({ task_budget: { type: "tokens", total: 4096 } });
		expect(payload.context_management).toBeUndefined();
		expect(payload.stop_sequences).toBeUndefined();
	});

	it("routes the beta through Vertex body and merges injected-client headers on the effective endpoint", async () => {
		const vertex = variant({ provider: "google-vertex", baseUrl: vertexUrl });
		expect(vertex.compat.supportsContextManagement).toBe(false);
		const direct = await captureRequest(vertex, { anthropicCompaction: {} });
		expect(direct.payload.compaction).toEqual(SUMMARIZE);
		for (const viaBody of [direct, await captureInjected(vertexUrl)]) {
			expect(viaBody.payload.anthropic_beta).toContain(BETA);
			expect(viaBody.beta).not.toContain(BETA);
		}
		const injectedOfficial = await captureInjected("https://api.anthropic.com");
		expect(injectedOfficial.payload.anthropic_beta).toBeUndefined();
		expect(injectedOfficial.beta).toContain(BETA);
		await withEnv({ ANTHROPIC_BASE_URL: vertexUrl }, async () => {
			const rerouted = await captureRequest(model, { thinkingEnabled: true, anthropicCompaction: {} });
			expect(rerouted.payload.compaction).toEqual(SUMMARIZE);
			expect(rerouted.payload.anthropic_beta).toContain(BETA);
			expect(rerouted.payload.context_management).toBeUndefined();
			expect(rerouted.beta).not.toContain(BETA);
		});
	});

	/** Asserts whether an on-demand compaction request carries `summarize` and its beta. */
	async function expectCompactionSent(requestModel: Model<"anthropic-messages">, sent: boolean) {
		const response = await captureRequest(requestModel, { anthropicCompaction: {} });
		expect(response.payload.compaction).toEqual(sent ? SUMMARIZE : undefined);
		expect(response.beta.includes(BETA)).toBe(sent);
	}

	const gatewayCompat = {
		provider: "llm-gateway",
		baseUrl: "https://llm-gateway.example.test/anthropic",
		compat: { supportsServerCompaction: true },
	};
	const optedInGateway = variant({ ...gatewayCompat, remoteCompaction: { api: "anthropic-messages", enabled: true } });
	const oldModel = variant({ id: "claude-sonnet-4-5" });
	const mantleUrl = "https://bedrock-mantle.us-west-2.api.aws";
	const runtimeRoute = "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic";
	const bedrockOptOut = { provider: "amazon-bedrock", baseUrl: runtimeRoute, compat: { bedrockMessagesApi: false } };

	it("sends only for supported models and deployments", async () => {
		expect(oldModel.compat.supportsServerCompaction).toBe(false);
		await expectCompactionSent(oldModel, false);
		await expectCompactionSent(variant({ provider: "amazon-bedrock", baseUrl: mantleUrl }), false);
		await expectCompactionSent(optedInGateway, true);
		await withEnv({ ANTHROPIC_BASE_URL: "https://gateway.example.test" }, () => expectCompactionSent(model, false));
	});

	it.each([
		["Foundry", model, "https://workspace.services.ai.azure.com/anthropic", true],
		["Claude Platform on AWS", model, "https://aws-external-anthropic.us-west-2.api.aws", true],
		["Bedrock runtime", model, "https://bedrock-runtime.us-west-2.amazonaws.com", false],
		["Bedrock mantle, remoteCompaction.enabled", variant({ remoteCompaction: { enabled: true } }), mantleUrl, false],
		["gateway with only the compat flag", variant(gatewayCompat), undefined, false],
		// `enabled` alone keeps an unknown gateway excluded, as before.
		[
			"gateway with only enabled",
			variant({ ...gatewayCompat, remoteCompaction: { enabled: true } }),
			undefined,
			false,
		],
		// The opt-in vouches for the configured endpoint, not a route elsewhere.
		["opted-in gateway rerouted", optedInGateway, "https://other-gateway.example.test/anthropic", false],
		// Rerouted without the flag: excluded, as before Bedrock support.
		["first-party rerouted to Bedrock", model, runtimeRoute, false],
		["bedrockMessagesApi reroute", variant({ compat: { bedrockMessagesApi: true } }), runtimeRoute, true],
		["bedrockMessagesApi: false", variant({ id: "us.anthropic.claude-fable-5", ...bedrockOptOut }), undefined, false],
	] as const)("supportsAnthropicCompaction for %s", (_label, requestModel, baseUrl, expected) => {
		expect(supportsAnthropicCompaction(requestModel, baseUrl)).toBe(expected);
	});

	it.each([
		["amazon-bedrock", "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic", "us.anthropic.claude-opus-5-5"],
		["bedrock-mantle", "https://bedrock-mantle.us-east-1.api.aws/anthropic", "anthropic.claude-opus-5-5"],
		["bedrock-mantle", "https://bedrock-mantle.{region}.api.aws/anthropic", "anthropic.claude-opus-5-5"],
		[
			"amazon-bedrock",
			"https://bedrock-runtime-fips.us-east-1.amazonaws.com/anthropic",
			"us.anthropic.claude-opus-5-5",
		],
		[
			"bedrock-mantle",
			"https://vpce-0a1b2c3d4e5f67890-abcd1234.bedrock-mantle.us-east-1.vpce.amazonaws.com/anthropic",
			"anthropic.claude-opus-5-5",
		],
	])("sends on-demand compaction for %s at %s", async (provider, baseUrl, id) => {
		const bedrock = variant({ id, provider, baseUrl });
		await expectCompactionSent(bedrock, true);
		const origin = new URL(baseUrl).origin;
		expect(supportsAnthropicCompaction(bedrock, origin)).toBe(false);
		expect(supportsAnthropicCompaction(bedrock, `${origin}/openai/v1`)).toBe(false);
	});
});

describe("Anthropic on-demand compaction response", () => {
	it("reads the complete signed block from content_block_start and sums usage iterations", async () => {
		const { result, requests } = await streamMocked([() => compactionStream("compaction")]);
		expect(result.providerPayload).toEqual({
			type: "anthropicCompaction",
			provider: "anthropic",
			content: SUMMARY,
			signature: SIGNATURE,
		});
		expect(result.stopDetails).toEqual({ type: "compaction" });
		expect(result.content).toEqual([]);
		expect(result.usage).toMatchObject({ input: 64, output: 2002, cacheWrite: 80_082, totalTokens: 82_148 });
		expect(requests).toBe(1);
	});

	it("advertises inline tools for a replayed block whose tool changes define one", async () => {
		const define = { type: "tool_definition", definition: { name: "search", input_schema: { type: "object" } } };
		for (const [tool, advertised] of [
			[define, true],
			[{ type: "tool_reference", name: "search" }, false],
		] as const) {
			const { result } = await streamMocked([
				() => compactionStream("compaction", [{ type: "tool_addition", tool }]),
			]);
			// The tool is gone since, so nothing else in the request defines one.
			const next = await captureRequest(model, {}, [result, user("Continue", 2)]);
			expect(next.beta.includes("inline-tools-2026-09-15")).toBe(advertised);
		}
	});

	it("keeps signed tool_changes and replays them byte-identical", async () => {
		const { result } = await streamMocked([() => compactionStream("compaction", SIGNED_TOOL_CHANGES)]);
		expect(result.providerPayload).toMatchObject({ signature: SIGNATURE, toolChanges: SIGNED_TOOL_CHANGES });
		const next = await captureRequest(model, {}, [result, user("Continue", 2)]);
		const block = next.wire[0]?.content?.[0] as Record<string, unknown>;
		expect(block).toMatchObject(COMPACTION_BLOCK);
		expect(block.tool_changes).toEqual(SIGNED_TOOL_CHANGES);
	});

	it.each([
		["signed tool_changes are malformed", "compaction", [SIGNED_TOOL_CHANGES[0], null], { type: "compaction" }],
		["the response stopped for another reason", "end_turn", undefined, undefined],
	])("publishes no block when %s", async (_label, stopReason, toolChanges, stopDetails) => {
		const { result } = await streamMocked([() => compactionStream(stopReason, toolChanges)]);
		expect(result.stopDetails).toEqual(stopDetails);
		expect(result.providerPayload).toBeUndefined();
	});

	it("retries a 529 compaction_unavailable response without losing the summary", async () => {
		const unavailable = {
			type: "overloaded_error",
			message: "Compaction unavailable",
			details: { error_code: "compaction_unavailable" },
		};
		const { result, requests } = await streamMocked(
			[() => errorResponse(529, unavailable), () => compactionStream("compaction")],
			{ anthropicCompaction: {}, providerRetryWait: async () => {} },
		);
		expect(requests).toBe(2);
		expect(result.providerPayload).toMatchObject({ content: SUMMARY, signature: SIGNATURE });
	});

	it("does not retry a compaction signature 400 as a thinking-signature failure", async () => {
		const message = "compaction_signature_invalid: Invalid `signature` in `thinking` block";
		const { result, requests } = await streamMocked(
			[() => errorResponse(400, { type: "invalid_request_error", message })],
			{ providerSessionState: new Map() },
		);
		expect(requests).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("compaction_signature_invalid");
	});
});

describe("Anthropic compaction replay", () => {
	it("replays signed bytes first, folds retained assistant and flushes file metadata after the retained tail", async () => {
		// Retained turns predate the summary's commit time; "next" follows it.
		const messages = [
			summaryMessage({ filesText: FILES }, { timestamp: 2 }),
			assistantTurn([{ type: "text", text: "Retained answer." }], 1),
			user("next", 3),
		];
		const wire = convertAnthropicMessages(messages, model, false, { replayCompaction: true });
		expect(wire.slice(0, 2)).toEqual([
			{ role: "assistant", content: [COMPACTION_BLOCK, { type: "text", text: "Retained answer." }] },
			{ role: "user", content: FILES },
		]);
		expect(wire[2]).toMatchObject({ role: "user", content: "next" });
		const request = await captureRequest(model, { thinkingEnabled: true }, messages);
		expect(request.beta).toContain(BETA);
		expect(request.payload.context_management).toEqual(CLEAR_THINKING);
		expect(request.json).toContain(SIGNATURE);
		expect(request.json).not.toContain("encrypted_content");
		const budget = await captureRequest(
			model,
			{ taskBudget: { type: "tokens", total: 4096, remaining: 500 } },
			messages,
		);
		expect(budget.payload.output_config).toEqual({ task_budget: { type: "tokens", total: 4096 } });
	});

	// Signed thinking in retained turns stays valid only while every byte before
	// it reaches the API as it was first sent; file metadata may only appear
	// where later turns already saw it.
	describe("retained tail stays byte-identical", () => {
		const call = assistantTurn(
			[
				{ type: "thinking", thinking: "plan", thinkingSignature: "sig-plan" },
				{ type: "toolCall", id: "t1", name: "read", arguments: {} },
			],
			10,
		);
		const result = (timestamp: number): Message => ({
			role: "toolResult",
			toolCallId: "t1",
			toolName: "read",
			content: [{ type: "text", text: "file bytes" }],
			isError: false,
			timestamp,
		});
		const answer = assistantTurn(
			[
				{ type: "thinking", thinking: "check", thinkingSignature: "sig-check" },
				{ type: "text", text: "done" },
			],
			12,
		);
		const summary = (timestamp: number, state = {}) => summaryMessage({ filesText: FILES, ...state }, { timestamp });
		/** String contents verbatim, other messages by role. */
		const roles = (messages: Message[], options = {}, requestModel = model) =>
			convertAnthropicMessages(messages, requestModel, false, { replayCompaction: true, ...options }).map(param =>
				typeof param.content === "string" ? param.content : param.role,
			);

		it("emits file metadata before the first message created after the summary, never inside the tail", () => {
			const messages = [summary(20), call, result(11), answer, user("next", 21)];
			expect(roles(messages)).toEqual(["assistant", "user", "assistant", FILES, "next"]);
			// The retained turns keep their signed thinking.
			const json = JSON.stringify(convertAnthropicMessages(messages, model, false, { replayCompaction: true }));
			expect(json).toContain("sig-plan");
			expect(json).toContain("sig-check");
		});

		it("defers file metadata past tool results that complete a retained tool_use turn", () => {
			expect(roles([summary(11), call, result(12), answer])).toEqual([
				"assistant",
				"user",
				FILES,
				"assistant",
				"Continue.",
			]);
		});

		it("keeps a developer message ending the retained tail a user turn ahead of trailing file metadata", () => {
			const reminder: Message = {
				role: "developer",
				content: "<system-reminder>budget</system-reminder>",
				timestamp: 12,
			};
			const messages = [summary(20), call, result(11), reminder];
			const wire = convertAnthropicMessages(messages, preserved, false, { replayCompaction: true });
			// As a `system` message it would sit before a user turn, which the API rejects.
			expect(wire.map(param => param.role)).toEqual(["assistant", "user", "user", "user"]);
			expect(roles(messages, {}, preserved).at(-1)).toBe(FILES);
		});

		it("replays earlier summaries' metadata at their own points inside the tail", () => {
			const older = "<files>old.ts (Read)</files>";
			const messages = [
				summary(20, { retainedFiles: [{ text: older, after: 11 }] }),
				call,
				result(11),
				answer,
				user("next", 21),
			];
			expect(roles(messages)).toEqual(["assistant", "user", older, "assistant", FILES, "next"]);
		});

		it("ends a compaction request where the summarized range ends", () => {
			const prefix = [summary(20), call, result(11), answer];
			// Metadata due at or after the cutoff replays with the retained tail: it stays
			// out, and a final assistant turn gets no `Continue.`.
			expect(roles(prefix, { compactionRequest: { filesDueBefore: 12 } })).toEqual([
				"assistant",
				"user",
				"assistant",
			]);
			// Metadata due before the cutoff closes the range.
			expect(roles(prefix, { compactionRequest: { filesDueBefore: 22 } })).toEqual([
				"assistant",
				"user",
				"assistant",
				FILES,
			]);
		});

		it("keeps the original layout for summaries persisted without exactTail", () => {
			// Thinking created after such a compaction was signed with the metadata right
			// after the first retained turn; moving it would change the bytes before it.
			const persisted = summary(20);
			if (persisted.providerPayload?.type !== "anthropicCompaction") throw new Error("expected payload");
			delete persisted.providerPayload.exactTail;
			const later = assistantTurn(
				[
					{ type: "thinking", thinking: "after", thinkingSignature: "sig-post-compaction" },
					{ type: "text", text: "ok" },
				],
				22,
			);
			const messages = [persisted, call, result(11), answer, user("next", 21), later, user("resume", 23)];
			expect(roles(messages)).toEqual(["assistant", "user", FILES, "assistant", "next", "assistant", "resume"]);
			expect(JSON.stringify(convertAnthropicMessages(messages, model, false, { replayCompaction: true }))).toContain(
				"sig-post-compaction",
			);
			// A compaction request over it stops before that metadata when the retained tail starts at the first turn.
			expect(roles([persisted], { compactionRequest: { filesDueBefore: 10 } })).toEqual(["assistant"]);
		});
	});

	it("keeps legacy encrypted replay read-only with its beta and never-firing edit", async () => {
		const messages = [summaryMessage({ encryptedContent: ENCRYPTED }, { signed: false }), user("next", 2)];
		const reply = await captureRequest(model, {}, messages);
		expect(reply.beta).toContain("compact-2026-01-12");
		expect(reply.beta).not.toContain(BETA);
		expect(reply.payload.context_management).toEqual({
			edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 1_000_000 } }],
		});
		expect(reply.json).toContain(ENCRYPTED);
		const newRequest = await captureRequest(model, { anthropicCompaction: {} }, messages);
		expect(newRequest.payload.compaction).toEqual(SUMMARIZE);
		expect(newRequest.payload.context_management).toBeUndefined();
		expect(newRequest.json).not.toContain(ENCRYPTED);
		expect(newRequest.json).toContain("<summary>");
	});

	it.each([
		["provider", model, "different-provider"],
		["model", variant({ id: "claude-sonnet-4-5" }), "anthropic"],
	])("keeps readable summary text if the %s cannot replay the block", async (_label, requestModel, provider) => {
		const response = await captureRequest(requestModel, {}, [summaryMessage({}, { provider }), user("next", 2)]);
		expect(response.beta).not.toContain(BETA);
		expect(response.json).toContain("<summary>");
	});

	const preserved = variant({ id: "claude-fable-5-1" });
	const tool = (name: string, description: string): Tool => ({
		name,
		description,
		parameters: { type: "object", properties: {} },
	});
	const readTool = tool("read", "Read a file");
	const removedTool = tool("grep", "Search files");
	const addedTool = tool("write", "Write a file");
	const tools = [readTool, addedTool];
	const options = { sessionId: "conversation" };
	const grepRemoval = { type: "tool_removal", tool: { type: "tool_reference", name: "grep" } };

	/** The retained assistant turn with signed thinking, answering the request `from` captured. */
	const keptFrom = (from?: Captured, extra?: Partial<AssistantMessage>) =>
		assistantTurn(
			[
				{ type: "thinking", thinking: "Keep this reasoning.", thinkingSignature: "sig_kept" },
				{ type: "text", text: "Audit continues." },
			],
			2,
			{ model: preserved.id, requestControls: from?.message.requestControls, ...extra },
		);

	/** Wire messages carrying `tool_addition`/`tool_removal` blocks, with their indices. */
	const toolControls = (wire: Captured["wire"]) =>
		wire
			.map((message, index) => ({ index, message, json: JSON.stringify(message) }))
			.filter(({ json }) => json.includes('"tool_addition"') || json.includes('"tool_removal"'));
	const indexOf = (wire: Captured["wire"], needle: string) => wire.findIndex(m => JSON.stringify(m).includes(needle));

	it("keeps the declared tools through compaction and re-issues absorbed roster changes after kept thinking", async () => {
		const first = await captureRequest(preserved, options, context.messages, [readTool, removedTool]);
		const later = [...context.messages, keptFrom(first), user("more", 3)];
		const changed = await captureRequest(preserved, options, later, tools, [removedTool]);
		expect(changed.json).toContain("tool_addition");
		expect(changed.json).toContain("tool_removal");
		expect(changed.message.requestControls).toMatchObject({
			messageIndex: 3,
			tools: { declared: ["read", "grep", "write"], deferred: ["write"], active: ["read", "write"] },
		});
		// Kept turn answering `first` (change still pending) or `changed` (change now inside the summary).
		for (const kept of [keptFrom(first), keptFrom(changed)]) {
			const swapped = await captureRequest(preserved, options, [summaryMessage(), kept, user("next", 4)], tools, [
				removedTool,
			]);
			expect(swapped.payload.tools).toEqual(changed.payload.tools);
			expect(swapped.payload.system).toEqual(changed.payload.system);
			const controls = toolControls(swapped.wire);
			expect(controls).toHaveLength(1);
			expect(controls[0]?.message.content).toEqual([
				grepRemoval,
				{ type: "tool_addition", tool: { type: "tool_reference", name: "write" } },
			]);
			expect(controls[0]?.index).toBeGreaterThan(indexOf(swapped.wire, '"next"'));
			const keptIndex = indexOf(swapped.wire, "sig_kept");
			expect(keptIndex).toBeGreaterThanOrEqual(0);
			expect(swapped.wire.slice(0, keptIndex).some(message => message.role === "system")).toBe(false);
		}
	});

	it("places a new tool addition after compaction file metadata, not before a user turn", async () => {
		const first = await captureRequest(preserved, options, context.messages, [readTool]);
		const summary = summaryMessage({ filesText: FILES }, { timestamp: 3 });
		const { wire } = await captureRequest(preserved, options, [...context.messages, keptFrom(first), summary], tools);
		const controls = toolControls(wire);
		expect(controls).toHaveLength(1);
		const controlIndex = controls[0]?.index ?? -1;
		expect(wire[controlIndex]?.role).toBe("system");
		const filesIndex = indexOf(wire, "<files>handlers.ts");
		expect(filesIndex).toBeGreaterThan(-1);
		expect(controlIndex).toBeGreaterThan(filesIndex);
		expect(wire[controlIndex + 1]?.role === "assistant" || controlIndex === wire.length - 1).toBe(true);
	});

	it("makes no tool or effort change of its own on a compaction request", async () => {
		const live = { ...options, thinkingEnabled: true, effort: "high" as const };
		const lowered = { ...options, thinkingEnabled: true, effort: "low" as const };
		const first = await captureRequest(preserved, live, context.messages, [readTool, removedTool]);
		const summarized = [...context.messages, keptFrom(first), user("more", 3)];
		// The live turn whose reply is kept after the summary.
		const kept = await captureRequest(preserved, live, summarized, [readTool, removedTool]);
		// Roster and effort change before compacting. Live turns send both after the
		// kept reply; between it and the summarized range they would break its thinking.
		const compaction = await captureRequest(
			preserved,
			{ ...lowered, anthropicCompaction: {} },
			summarized,
			[readTool],
			[removedTool],
		);
		const withoutCacheControl = (value: unknown): unknown =>
			JSON.parse(JSON.stringify(value), (key, inner) => (key === "cache_control" ? undefined : inner));
		expect(compaction.payload.compaction).toEqual(SUMMARIZE);
		expect(compaction.payload.tools).toEqual(kept.payload.tools);
		expect(compaction.payload.output_config).toEqual(kept.payload.output_config);
		expect(withoutCacheControl(compaction.wire)).toEqual(withoutCacheControl(kept.wire));

		// The next live turn sends both changes once, after the kept reply.
		const { wire } = await captureRequest(
			preserved,
			lowered,
			[summaryMessage(), keptFrom(kept), user("next", 4)],
			[readTool],
			[removedTool],
		);
		const controls = toolControls(wire);
		const efforts = wire.flatMap((message, index) => (message.output_config?.effort === "low" ? [index] : []));
		expect(controls).toHaveLength(1);
		expect(controls[0]?.message.content).toEqual([grepRemoval]);
		expect(efforts).toHaveLength(1);
		// The kept reply folds into the compaction block's assistant message.
		expect(indexOf(wire, "sig_kept")).toBe(0);
		expect(controls[0]?.index).toBeGreaterThan(0);
		expect(efforts[0]).toBeGreaterThan(0);
	});

	it.each([
		["keeps an effort change of the turn the block opened behind the compaction block", "anthropic"],
		["applies an effort change before a summary replayed as text", "different-provider"],
	])("%s", async (_label, provider) => {
		const opened = keptFrom(undefined, {
			requestControls: { messageIndex: 1, effort: { topLevel: "high", tail: "low" } },
		});
		const { wire, json } = await captureRequest(preserved, { ...options, thinkingEnabled: true, effort: "low" }, [
			summaryMessage({}, { provider }),
			opened,
			user("next", 3),
		]);
		const effortIndex = wire.findIndex(message => message.output_config?.effort === "low");
		if (provider === "anthropic") {
			expect(wire[0]?.content?.[0]).toEqual(COMPACTION_BLOCK);
			expect(effortIndex).toBe(1);
			expect(indexOf(wire, '"next"')).toBe(2);
		} else {
			expect(json).not.toContain('"type":"compaction"');
			expect(effortIndex).toBe(0);
			expect(JSON.stringify(wire[1])).toContain("<summary>");
		}
	});
});

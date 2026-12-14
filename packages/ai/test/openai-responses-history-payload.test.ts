import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	buildTransformedCodexRequestBody,
	convertCodexResponsesMessages,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { openAIResponsesReplaysNativeHistory } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import {
	type BuildResponsesInputOptions,
	buildResponsesInput,
	convertResponsesAssistantMessage,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { SYNTHETIC_REASONING_REPLAY_PLACEHOLDER } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import type {
	AssistantMessage,
	Context,
	Model,
	ModelSpec,
	ProviderSessionState,
	TextContent,
	ThinkingContent,
	Tool,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import {
	createOpenAIResponsesHistoryPayload as historyPayload,
	sanitizeOpenAIResponsesHistoryItemsForReplay,
	syncOpenAIResponsesHistoryTexts,
} from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createCodexModel } from "./helpers";

beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
});

afterEach(() => {
	vi.restoreAllMocks();
});

type Item = Record<string, unknown>;
type ResponsesModel = Model<"openai-responses">;
type CaptureOptions = Omit<OpenAIResponsesOptions, "apiKey" | "signal" | "providerSessionState" | "onPayload">;
type SessionState = Map<string, ProviderSessionState>;
type Spec = ModelSpec<"openai-responses">;
type InputOverrides = Partial<BuildResponsesInputOptions<"openai-responses">>;
type NativeTurnOptions = Partial<Pick<AssistantMessage, "content" | "stopReason" | "providerPayload">> & {
	incremental?: boolean;
	provider?: "openai" | "openai-codex" | "github-copilot";
	model?: string;
};
interface Payload {
	input?: Item[];
	instructions?: string;
	reasoning?: { effort?: string };
}

const EMPTY_PATCH = "*** Begin Patch\n*** End Patch\n";
const APPLY_PATCH_OUTPUT = "patch applied";
const PNG_URL = "data:image/png;base64,ZmFrZQ==";
const REBUILT = "generic assistant that should be rebuilt";
const SUMMARY = "summary that should be preserved";
const DEFAULT_MODEL = { openai: "gpt-5-mini", "openai-codex": "gpt-5.5", "github-copilot": "gpt-5.2" } as const;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const zeroUsage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };

const bundled = (provider: GeneratedProvider, id: string): ResponsesModel =>
	getBundledModel<"openai-responses">(provider, id);
const gpt5Mini = bundled("openai", "gpt-5-mini");
const copilot = bundled("github-copilot", "gpt-5.2");
const xai = bundled("xai-oauth", "grok-4.7");

function customModel(id: string, provider: string, baseUrl: string, extra: Partial<Spec> = {}): ResponsesModel {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost,
		contextWindow: 128_000,
		maxTokens: 16_000,
		...extra,
	} satisfies Spec);
}

const xaiOAuthModel = customModel("grok-build", "xai-oauth", "https://api.x.ai/v1", { input: ["text", "image"] });
// A self-hosted Responses server that returns reasoning as plaintext `reasoning_text` (no opaque
// `encrypted_content`) and caches the prompt it rendered, prior-turn thinking included.
const plaintextReasoningModel = customModel("local-reasoner", "self-hosted", "http://127.0.0.1:8000/v1");
const applyPatchTool: Tool = {
	name: "edit",
	customWireName: "apply_patch",
	description: "Apply a hashline patch",
	parameters: type({ input: "string" }),
	customFormat: { syntax: "lark", definition: 'start: "*** Begin Patch" LF\nLF: /\\n/' },
};

function asConnectionBound(model: ResponsesModel): ResponsesModel {
	return { ...model, compat: { ...model.compat, connectionBoundNativeHistory: true } };
}

function turnOf(model: Pick<AssistantMessage, "api" | "provider"> & { id: string }) {
	return { api: model.api, provider: model.provider, model: model.id };
}

function user(content: string, providerPayload?: UserMessage["providerPayload"]): UserMessage {
	return providerPayload
		? { role: "user", content, providerPayload, timestamp: 0 }
		: { role: "user", content, timestamp: 0 };
}

function assistant(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		...turnOf(gpt5Mini),
		usage: zeroUsage,
		stopReason: "stop",
		timestamp: 0,
		...extra,
	};
}

function nativeTurn(items: Item[], options: NativeTurnOptions = {}): AssistantMessage {
	const { incremental = false, provider = "openai", model = DEFAULT_MODEL[provider], ...rest } = options;
	return assistant([textBlock("ignored")], {
		api: provider === "openai-codex" ? "openai-codex-responses" : "openai-responses",
		provider,
		model,
		providerPayload: historyPayload(provider, items, incremental),
		...rest,
	});
}

function toolResult(toolCallId: string, toolName: string, text: string, isError = false): ToolResultMessage {
	return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp: 0 };
}

function textBlock(text: string): TextContent {
	return { type: "text", text };
}

function thinkingBlock(thinking: string, thinkingSignature?: string): ThinkingContent {
	return thinkingSignature ? { type: "thinking", thinking, thinkingSignature } : { type: "thinking", thinking };
}

function encryptedThinking(id: string, encrypted: string): ThinkingContent {
	return thinkingBlock("", JSON.stringify({ type: "reasoning", id, encrypted_content: encrypted }));
}

const nativeUser = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const nativeAssistant = (text: string) => ({
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text }],
});
const wireUser = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
const wireAssistant = (text: string) => ({
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text, annotations: [] }],
	status: "completed",
});
const screenshotOutput = (callId: string) => ({
	type: "computer_call_output",
	call_id: callId,
	output: { type: "computer_screenshot" as const, image_url: "data:image/png;base64,AAEC" },
});
const snapshotHistoryItems = [nativeUser("Canonical user"), nativeAssistant("Canonical assistant")];
const preservedHistoryItems = [nativeUser("Preserved user"), { type: "compaction", encrypted_content: "enc_123" }];

function capture(model: ResponsesModel, context: Context, state?: SessionState, options?: CaptureOptions) {
	const { promise, resolve } = Promise.withResolvers<Payload>();
	streamOpenAIResponses(model, context, {
		apiKey: "test-key",
		signal: AbortSignal.abort(),
		providerSessionState: state,
		...options,
		onPayload: payload => resolve(payload as Payload),
	});
	return promise;
}

function responsesInput(model: ResponsesModel, context: Context, overrides: InputOverrides = {}) {
	return buildResponsesInput({
		model,
		context,
		strictResponsesPairing: true,
		supportsImageDetailOriginal: true,
		nativeHistory: { replay: true, filterReasoning: false },
		repairOrphanOutputs: true,
		...overrides,
	});
}

function warm(state: SessionState): void {
	const value = state.values().next().value;
	if (!value) throw new Error("Expected OpenAI Responses provider session state");
	Object.assign(value, { nativeHistoryReplayWarmed: true });
}

function isRecord(value: unknown): value is Item {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function records(input: readonly unknown[] | undefined): Item[] {
	return (input ?? []).filter(isRecord);
}

function hasText(input: readonly unknown[] | undefined, role: "user" | "assistant", text: string): boolean {
	const partType = role === "user" ? "input_text" : "output_text";
	return records(input).some(
		item =>
			item.role === role &&
			Array.isArray(item.content) &&
			item.content.some(part => isRecord(part) && part.type === partType && part.text === text),
	);
}

function hasEncryptedReasoning(input: readonly unknown[] | undefined): boolean {
	return records(input).some(item => typeof item.encrypted_content === "string");
}

function findItem(input: readonly unknown[] | undefined, type: string, callId?: string): Item | undefined {
	return records(input).find(item => item.type === type && (callId === undefined || item.call_id === callId));
}

function listTools(input: readonly unknown[] | undefined): unknown[][] {
	return records(input)
		.filter(item => item.type === "function_call" || item.type === "function_call_output")
		.map(item => [item.type, item.call_id, item.name]);
}

/** Item kinds in order: `type:call_id` for tool items, else `type` or `role`. */
function kinds(input: readonly unknown[] | undefined): unknown[] {
	return records(input).map(item => (item.call_id ? `${item.type}:${item.call_id}` : (item.type ?? item.role)));
}

function reasoningItems(input: readonly unknown[] | undefined): Item[] {
	return records(input).filter(item => item.type === "reasoning");
}

function reasoningTexts(input: readonly unknown[] | undefined): string[] {
	return reasoningItems(input).flatMap(item =>
		Array.isArray(item.content)
			? item.content.flatMap(part => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
			: [],
	);
}

function imageDetails(input: unknown): string[] {
	return [...JSON.stringify(input).matchAll(/"detail":"(\w+)"/g)].map(match => match[1]!);
}

function orphanNote(input: readonly unknown[] | undefined, callId: string): unknown {
	return records(input).find(item => typeof item.content === "string" && item.content.includes(callId))?.content;
}

function resumedContext(provider: "openai" | "github-copilot"): Context {
	return {
		messages: [
			user(SUMMARY, historyPayload(provider, [nativeUser("Recovered user")], false)),
			nativeTurn([{ type: "reasoning", encrypted_content: "enc_123" }, ...snapshotHistoryItems], {
				provider,
				content: [textBlock(REBUILT)],
			}),
			user("follow-up user"),
		],
	};
}

function resumedEncryptedReasoningContext(model: ResponsesModel): Context {
	return {
		messages: [
			user("first question"),
			assistant([textBlock(REBUILT)], {
				...turnOf(model),
				providerPayload: historyPayload(model.provider, [
					{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_turn_1" },
					snapshotHistoryItems[1],
				]),
			}),
			user("follow-up user"),
		],
	};
}

function expectColdRebuild(input: Item[] | undefined): void {
	expect(hasEncryptedReasoning(input)).toBe(false);
	expect(hasText(input, "user", SUMMARY)).toBe(true);
	expect(hasText(input, "assistant", REBUILT)).toBe(true);
	expect(hasText(input, "assistant", "Canonical assistant")).toBe(false);
}

const plaintextReasoningItem = (id: string, text: string) => ({
	type: "reasoning",
	id,
	summary: [],
	content: [{ type: "reasoning_text", text }],
});
const readFunctionCall = (id: string, path: string) => ({
	type: "function_call",
	id: `fc_${id}`,
	call_id: `call_${id}`,
	name: "read",
	arguments: `{"path": "${path}"}`,
});
const readToolCall = (id: string, path: string) => ({
	type: "toolCall" as const,
	id: `call_${id}|fc_${id}`,
	name: "read",
	arguments: { path },
});
const readResult = (id: string, text: string) => toolResult(`call_${id}|fc_${id}`, "read", text);

function selfHostedTurn(
	content: AssistantMessage["content"],
	items: Item[],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return assistant(content, {
		...turnOf(plaintextReasoningModel),
		stopReason,
		providerPayload: historyPayload(plaintextReasoningModel.provider, items),
	});
}

describe("OpenAI responses history payload", () => {
	it("replays frozen native computer calls without writing to stored history", async () => {
		const computer = Object.freeze({
			type: "computer_call",
			id: "cu_stored",
			call_id: "call_stored",
			action: { type: "screenshot" },
			pending_safety_checks: [],
		});
		const context: Context = {
			messages: [
				nativeTurn([computer, screenshotOutput("call_stored")], { incremental: true, provider: "openai-codex" }),
				user("Continue"),
			],
		};
		const model = { ...createCodexModel("gpt-5.5"), supportsComputerUse: true };
		const payload = await buildTransformedCodexRequestBody(model, context, undefined);
		expect(findItem(payload.input, "computer_call")).toMatchObject({ id: "cu_stored", call_id: "call_stored" });
	});

	const metadataRows = (["openai", "openai-codex"] as const).flatMap(provider =>
		[false, true].map(snapshot => ({ provider, snapshot })),
	);
	it.each(metadataRows)("strips internal metadata ($provider, snapshot=$snapshot)", async ({ provider, snapshot }) => {
		const message = Object.freeze({
			type: "message",
			role: "assistant",
			phase: "commentary",
			content: [{ type: "output_text", text: "Previous answer", annotations: [] }],
			metadata: { turn_id: "turn_1" },
			internal_chat_message_metadata_passthrough: { content_token_count: 52, create_time: 1, turn_id: "turn_1" },
		});
		const context: Context = {
			messages: [
				snapshot
					? user("Compacted history", historyPayload(provider, [message], false))
					: nativeTurn([message], { incremental: true, provider }),
				user("Continue"),
			],
		};
		const payload =
			provider === "openai-codex"
				? await buildTransformedCodexRequestBody(createCodexModel("gpt-5.5"), context, undefined)
				: await capture(gpt5Mini, context);
		const { internal_chat_message_metadata_passthrough: _internal, ...expected } = message;
		expect(findItem(payload.input, "message")).toEqual(expected);
		expect(message.internal_chat_message_metadata_passthrough.content_token_count).toBe(52);
	});

	it("clamps stored original image hints when replay support is unknown", () => {
		const image = { type: "input_image", detail: "original", image_url: PNG_URL };
		const items = [image, { type: "message", role: "user", content: [{ ...image }] }];
		const supported = sanitizeOpenAIResponsesHistoryItemsForReplay(items, { supportsImageDetailOriginal: true });
		expect(imageDetails(sanitizeOpenAIResponsesHistoryItemsForReplay(items))).toEqual(["auto", "auto"]);
		expect(imageDetails(supported)).toEqual(["original", "original"]);
	});

	it("adapts persisted native and reconstructed apply_patch replay for xai-oauth, keeping OpenAI custom replay", () => {
		const patch = { input: EMPTY_PATCH };
		const call = {
			type: "toolCall" as const,
			id: "call_new",
			name: "apply_patch",
			arguments: patch,
			customWireName: "apply_patch",
		};
		const nativeFrame = { type: "input_image", detail: "original", image_url: PNG_URL };
		const frame = { type: "image" as const, mimeType: "image/png", data: "ZmFrZQ==", detail: "original" as const };
		const replay = (model: ResponsesModel) => {
			const providerPayload = historyPayload(model.provider, [
				{ ...nativeUser("native frame"), content: [nativeFrame] },
				{ type: "custom_tool_call", call_id: "call_old", name: "apply_patch", input: EMPTY_PATCH },
				{ type: "custom_tool_call_output", call_id: "call_old", output: APPLY_PATCH_OUTPUT },
			]);
			const messages: Context["messages"] = [
				assistant([textBlock("fallback should not be replayed")], { ...turnOf(model), providerPayload }),
				{ role: "user", content: [textBlock("previous frame"), frame], timestamp: 0 },
				assistant([call], { stopReason: "toolUse" }),
				toolResult("call_new", "edit", APPLY_PATCH_OUTPUT),
			];
			return buildResponsesInput({
				model,
				context: { messages, tools: [applyPatchTool] },
				strictResponsesPairing: false,
				supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
				nativeHistory: { replay: true, filterReasoning: model.compat.filterReasoningHistory },
			});
		};
		const toolItems = (input: unknown[]) => records(input).filter(item => typeof item.call_id === "string");
		const callIds = ["call_old", "call_new"];
		const xaiInput = replay(xaiOAuthModel);
		expect(toolItems(xaiInput)).toEqual(
			callIds.flatMap(call_id => [
				{ type: "function_call", call_id, name: "edit", arguments: JSON.stringify(patch) },
				{ type: "function_call_output", call_id, output: APPLY_PATCH_OUTPUT },
			]),
		);
		expect(imageDetails(xaiInput)).toEqual(["auto", "auto"]);

		const openaiInput = replay(gpt5Mini);
		expect(toolItems(openaiInput)).toEqual(
			callIds.flatMap(call_id => [
				{ type: "custom_tool_call", call_id, name: "apply_patch", input: EMPTY_PATCH },
				{ type: "custom_tool_call_output", call_id, output: APPLY_PATCH_OUTPUT },
			]),
		);
		expect(imageDetails(openaiInput)).toEqual(["original", "original"]);
	});

	it("uses canonical instructions field for endpoints without developer-role support", async () => {
		const model = buildModel({
			...gpt5Mini,
			baseUrl: "https://proxy.example.com/v1",
			compat: gpt5Mini.compatConfig,
		} as Spec);
		const payload = await capture(model, {
			systemPrompt: ["stable instructions", "second instructions"],
			messages: [user("hi")],
		});
		expect(payload.instructions).toBe("stable instructions\n\nsecond instructions");
		expect(payload.input).toEqual([wireUser("hi")]);
	});

	it.each([
		{ shape: "current", providerPayload: historyPayload("openai", snapshotHistoryItems, false) },
		// Backward compat: old full-snapshot payloads without the incremental flag still replace history.
		{ shape: "legacy", providerPayload: { type: "openaiResponsesHistory" as const, items: snapshotHistoryItems } },
	])("replaces history with a $shape full snapshot behind the system instructions", async ({ providerPayload }) => {
		const payload = await capture(gpt5Mini, {
			systemPrompt: ["stable instructions", "second instructions"],
			messages: [
				user("generic history that should be replaced"),
				nativeTurn([], { providerPayload }),
				user("follow-up"),
			],
		});
		expect(payload.input).toEqual([
			{ role: "developer", content: "stable instructions" },
			{ role: "developer", content: "second instructions" },
			...snapshotHistoryItems,
			wireUser("follow-up"),
		]);
	});

	it.each<{ name: string; context: Context }>([
		{ name: "native snapshots", context: resumedContext("openai") },
		{
			name: "stale thinking signatures",
			context: {
				messages: [
					user(SUMMARY),
					nativeTurn([{ type: "reasoning", encrypted_content: "enc_snapshot" }], {
						incremental: true,
						content: [encryptedThinking("stale", "enc_stale"), textBlock(REBUILT)],
					}),
					user("follow-up user"),
				],
			},
		},
	])("rebuilds history instead of replaying $name on a cold connection-bound session", async ({ context }) => {
		const payload = await capture(asConnectionBound(gpt5Mini), context, new Map());
		expectColdRebuild(payload.input);
	});

	it("preserves remote replacement history on cold openai session state", async () => {
		const context: Context = {
			messages: [
				user(SUMMARY, historyPayload("openai", preservedHistoryItems, false)),
				nativeTurn([], { content: [textBlock("generic assistant that should be preserved")] }),
				user("follow-up user"),
			],
		};
		const payload = await capture(asConnectionBound(gpt5Mini), context, new Map());
		expect(payload.input).toEqual([
			...preservedHistoryItems,
			wireAssistant("generic assistant that should be preserved"),
			wireUser("follow-up user"),
		]);
	});

	it("reports the replay decision each request makes through openAIResponsesReplaysNativeHistory", async () => {
		const observed: Array<{ step: string; reported: boolean; replayed: boolean }> = [];
		for (const model of [copilot, gpt5Mini, xai, bundled("openrouter", "z-ai/glm-5.3-flash")]) {
			const context = resumedEncryptedReasoningContext(model);
			const state: SessionState = new Map();
			const observe = async (step: string, sessionState: SessionState | undefined) => {
				const reported = openAIResponsesReplaysNativeHistory(model, sessionState);
				const replayed = hasEncryptedReasoning((await capture(model, context, sessionState)).input);
				observed.push({ step: `${model.provider} ${step}`, reported, replayed });
			};
			await observe("without session state", undefined);
			await observe("first request", state);
			warm(state);
			await observe("warmed", state);
			for (const value of state.values()) value.close();
			await observe("closed", state);
		}

		for (const { step, reported, replayed } of observed)
			expect({ step, reported }).toEqual({ step, reported: replayed });
		// Only the connection-bound host starts cold; every host is cold after a close.
		expect(observed.filter(o => !o.replayed).map(o => o.step)).toEqual([
			"github-copilot first request",
			"github-copilot closed",
			"openai closed",
			"xai-oauth closed",
			"openrouter closed",
		]);
	});

	it("keeps a closed provider session state cold when a request started before the close succeeds", async () => {
		const context = resumedEncryptedReasoningContext(xai);
		const state: SessionState = new Map();
		const requested = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const events = [
			{ type: "response.created", response: { id: "resp_side" } },
			{ type: "response.output_item.done", item: { id: "msg_side", ...wireAssistant("side answer") } },
			{ type: "response.completed", response: { id: "resp_side", status: "completed" } },
		];
		const inFlight = streamOpenAIResponses(xai, context, {
			apiKey: "test-key",
			providerSessionState: state,
			fetch: async () => {
				requested.resolve();
				await released.promise;
				return new Response(`${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			},
		}).result();
		await requested.promise;
		for (const value of state.values()) value.close();
		released.resolve();
		expect((await inFlight).stopReason).toBe("stop");

		expect(hasEncryptedReasoning((await capture(xai, context, state)).input)).toBe(false);
	});

	it("does not warm GitHub Copilot replay when only OpenAI replay state is warmed", async () => {
		const state: SessionState = new Map();
		await capture(gpt5Mini, resumedContext("openai"), state);
		warm(state);
		expectColdRebuild((await capture(copilot, resumedContext("github-copilot"), state)).input);
	});

	it("replays plaintext reasoning turns on a cold resumed session exactly as a warm session does", async () => {
		// A new process resumes a session whose server returned plaintext reasoning. Rebuilding those
		// turns dropped the reasoning and re-serialized tool arguments, so the first resumed request no
		// longer extended the prefix the server cached and it prefilled the whole context again.
		const context: Context = {
			messages: [
				user("Read note.txt, then reply."),
				selfHostedTurn(
					[thinkingBlock("Read the note first."), readToolCall("1", "note.txt")],
					[
						// An explicit `encrypted_content: null` carries no blob; the turn is still plaintext.
						{ ...plaintextReasoningItem("rs_1", "Read the note first."), encrypted_content: null },
						{ ...readFunctionCall("1", "note.txt"), status: "completed" },
					],
					"toolUse",
				),
				readResult("1", "hello"),
				selfHostedTurn(
					[thinkingBlock("The note says hello."), textBlock("It says hello.")],
					[
						plaintextReasoningItem("rs_2", "The note says hello."),
						{ ...wireAssistant("It says hello."), id: "msg_2" },
					],
				),
				user("Read it again."),
			],
		};

		const cold = await capture(asConnectionBound(plaintextReasoningModel), context, new Map());
		const warmPayload = await capture(plaintextReasoningModel, context);
		expect(reasoningTexts(cold.input)).toEqual(["Read the note first.", "The note says hello."]);
		expect(findItem(cold.input, "function_call", "call_1")?.arguments).toBe('{"path": "note.txt"}');
		expect(cold.input).toEqual(warmPayload.input);
	});

	it("replays only plaintext reasoning turns without server-issued state on a cold session", async () => {
		// Reasoning alone does not make a turn safe to replay across processes: an `encrypted_content`
		// blob or a surviving item id is exactly what #488's backends bind to one connection, and
		// summary-only reasoning is no evidence of a plaintext-reasoning server. Those turns stay
		// rebuilt even when an earlier turn of the same request replays natively.
		const context: Context = {
			messages: [
				user("Read a.txt and b.txt, then draw them."),
				selfHostedTurn(
					[readToolCall("a", "a.txt")],
					[plaintextReasoningItem("rs_a", "Start with a.txt."), readFunctionCall("a", "a.txt")],
					"toolUse",
				),
				readResult("a", "alpha"),
				selfHostedTurn(
					[readToolCall("b", "b.txt")],
					[
						{ ...plaintextReasoningItem("rs_b", "Now b.txt."), encrypted_content: "enc_b" },
						readFunctionCall("b", "b.txt"),
					],
					"toolUse",
				),
				readResult("b", "beta"),
				selfHostedTurn(
					[textBlock("Drawn.")],
					[
						plaintextReasoningItem("rs_c", "Draw both."),
						{ type: "image_generation_call", id: "ig_c", status: "completed", result: "aW1hZ2U=" },
						wireAssistant("Drawn."),
					],
				),
				user("Summarize."),
				selfHostedTurn(
					[textBlock("Summary.")],
					[
						{ type: "reasoning", id: "rs_d", summary: [{ type: "summary_text", text: "Summarize both." }] },
						wireAssistant("Summary."),
					],
				),
				user("Thanks."),
			],
		};

		const input = (await capture(asConnectionBound(plaintextReasoningModel), context, new Map())).input;
		expect(kinds(input)).toEqual([
			"user",
			"reasoning",
			"function_call:call_a",
			"function_call_output:call_a",
			"function_call:call_b",
			"function_call_output:call_b",
			"message",
			"user",
			"message",
			"user",
		]);
		expect(reasoningTexts(input)).toEqual(["Start with a.txt."]);
		expect(findItem(input, "function_call", "call_a")?.arguments).toBe('{"path": "a.txt"}');
		expect(hasEncryptedReasoning(input)).toBe(false);
		expect(JSON.stringify(input)).not.toContain("ig_c");
	});

	describe("summary-only reasoning on a warm session (#14288)", () => {
		// Servers that stream reasoning as summary text return reasoning items without
		// `reasoning_text`. A warm session replays them natively, so the targets that require
		// `reasoning_text` on every turn (DeepSeek family) need it filled in, as the cold rebuild does.
		const summary = (text: string) => [{ type: "summary_text", text }];
		const readA = { type: "toolCall" as const, id: "call_a", name: "read", arguments: { path: "a.txt" } };
		const readAItem = { type: "function_call", call_id: "call_a", name: "read", arguments: '{"path":"a.txt"}' };

		function readTurn(model: ResponsesModel, reasoningItem: Item): AssistantMessage {
			return assistant([thinkingBlock("Open a.txt."), readA], {
				...turnOf(model),
				stopReason: "toolUse",
				providerPayload: historyPayload(model.provider, [reasoningItem, readAItem]),
			});
		}

		function summaryOnlyReasoningContext(model: ResponsesModel): Context {
			const thinkingSignature = JSON.stringify({ type: "reasoning", id: "rs_b", summary: summary("It says A.") });
			return {
				messages: [
					user("Read a.txt."),
					readTurn(model, { type: "reasoning", id: "rs_a", summary: summary("Open a.txt.") }),
					toolResult("call_a", "read", "A"),
					// No native payload: the warm path replays the thinking signature.
					assistant([thinkingBlock("It says A.", thinkingSignature), textBlock("A.")], turnOf(model)),
					user("Thanks."),
				],
			};
		}

		it.each<{ name: string; model: ResponsesModel; expected: string[] }>([
			{
				name: "carries the cold rebuild's reasoning_text for targets that require it",
				model: bundled("commandcode", "deepseek/deepseek-v4.1-flash"),
				expected: ["Open a.txt.", "It says A."],
			},
			{
				name: "replays summary-only items verbatim for targets that do not require reasoning_text",
				model: plaintextReasoningModel,
				expected: [],
			},
		])("$name", async ({ model, expected }) => {
			const context = summaryOnlyReasoningContext(model);
			const options = { reasoning: Effort.Medium };
			const cold = await capture(asConnectionBound(model), context, new Map(), options);
			const warmPayload = await capture(model, context, undefined, options);
			expect(reasoningTexts(warmPayload.input)).toEqual(expected);
			expect(reasoningTexts(cold.input)).toEqual(expected);
		});

		it("replays encrypted summary items verbatim on OpenRouter tool-call turns", async () => {
			// OpenRouter requires reasoning on tool-call turns for every reasoning model; an
			// OpenAI-family item's opaque `encrypted_content` is its reasoning, so the summary must not
			// be injected as `reasoning_text`.
			const model = bundled("openrouter", "openai/gpt-5");
			const reasoningItem = { type: "reasoning", encrypted_content: "enc_blob", summary: summary("Open a.txt.") };
			const context: Context = {
				messages: [user("Read a.txt."), readTurn(model, reasoningItem), toolResult("call_a", "read", "A")],
			};
			const payload = await capture(model, context, undefined, { reasoning: Effort.Medium });
			expect(reasoningItems(payload.input)).toEqual([reasoningItem]);
		});

		it.each(["anthropic/claude-fable-5.2", "anthropic/claude-opus-5.5"])(
			"does not synthesize or duplicate foreign reasoning items on OpenRouter %s",
			async id => {
				// Rebuilt via buildModel (live KDL rules.json) rather than bundled JSON snapshot.
				const model = buildModel({
					id,
					name: id,
					api: "openrouter",
					provider: "openrouter",
					baseUrl: "https://openrouter.ai/api/v1",
					reasoning: true,
					input: ["text"],
					cost,
					contextWindow: 200_000,
					maxTokens: 16_000,
				}) as unknown as ResponsesModel;
				const structuredNote = "- `src/abi.h:12`: `OvnfsCtrlHdr` is 16 bytes";
				const foreignWithSpec = assistant(
					[
						thinkingBlock(`WHOA!\n${structuredNote}`),
						{ type: "toolCall", id: "call_spec", name: "read", arguments: { path: "abi.h" } },
					],
					{ api: "openrouter", provider: "openrouter", model: "google/gemini-4-neon", stopReason: "toolUse" },
				);
				const foreignProseOnly = assistant(
					[
						thinkingBlock("Let's check the next file!"),
						{ type: "toolCall", id: "call_prose", name: "read", arguments: { path: "next.h" } },
					],
					{ api: "openrouter", provider: "openrouter", model: "google/gemini-4-neon", stopReason: "toolUse" },
				);
				const nativeOwnItem = { type: "reasoning", encrypted_content: "enc_claude_own", summary: [] };
				const context: Context = {
					messages: [
						user("Inspect abi.h"),
						foreignWithSpec,
						toolResult("call_spec", "read", "abi.h contents"),
						foreignProseOnly,
						toolResult("call_prose", "read", "next.h contents"),
						readTurn(model, nativeOwnItem),
						toolResult("call_a", "read", "A"),
					],
				};

				const payload = await capture(model, context, undefined, {
					reasoning: Effort.Medium,
				});
				// Only the same-model Claude turn's native encrypted reasoning item replays;
				// zero synthetic "reasoning unavailable" items and zero duplicate foreign reasoning items.
				expect(reasoningItems(payload.input)).toEqual([nativeOwnItem]);
				const outputs = (payload.input ?? []).filter(item => item.type === "function_call_output");
				expect(String(outputs[0]?.output ?? "")).toBe("abi.h contents");
				expect(String(outputs[1]?.output ?? "")).toBe("next.h contents");
			},
		);
	});

	describe("DeepSeek Responses reasoning_text synthesis", () => {
		// DeepSeek-family Responses targets reject a thinking-mode continuation whose assistant turns
		// lack a reasoning item carrying non-empty `reasoning_text`:
		//   400 The reasoning_text in the thinking mode must be passed back to the API.
		// Replayed turns that lost their native reasoning (minted by another model before a switch, or
		// stripped by compaction) get a synthesized item with non-empty `reasoning_text`.
		const deepseek = bundled("opencode-go", "deepseek-v4-flash");
		const deepseekTurn = (content: AssistantMessage["content"]) => assistant(content, turnOf(deepseek));
		const xhigh = { reasoning: Effort.XHigh };

		function priorTurnContext(prior: AssistantMessage, followUp = "Run the tests"): Context {
			return { messages: [user("Edit bar"), prior, user(followUp)] };
		}

		const foreignResponsesTurn = assistant(
			[
				thinkingBlock("Refactor plan for foo.", '{"type":"reasoning","id":"rs_prev"}'),
				textBlock("Refactored bar.ts."),
			],
			{ provider: "github-copilot", model: "gpt-5.6-sol" },
		);

		it.each<{ name: string; context: Context; text: string }>([
			{
				// Same api, different provider+model -> block re-encode.
				name: "a foreign assistant turn replayed after a model switch",
				context: priorTurnContext(foreignResponsesTurn, "Now update the tests"),
				text: "Refactor plan for foo.",
			},
			{
				// No native providerPayload (dropped by compaction): the surviving thinking block has no
				// native signature, so its text rides in the synthesized item instead of the placeholder.
				name: "a same-model thinking block that survives replay",
				context: priorTurnContext(
					deepseekTurn([thinkingBlock("Inspect bar.ts before editing."), textBlock("Edited bar.ts.")]),
				),
				text: "Inspect bar.ts before editing.",
			},
			{
				// Compaction dropped the reasoning entirely; only the message survives.
				name: "a turn with no surviving thinking block",
				context: priorTurnContext(deepseekTurn([textBlock("Edited bar.ts.")])),
				text: SYNTHETIC_REASONING_REPLAY_PLACEHOLDER,
			},
			{
				// After a model switch, foreign thinking is demoted to text. A placeholder in each required
				// item became a few-shot pattern: DeepSeek and Kimi echoed "reasoning unavailable".
				name: "another model's demoted thinking",
				context: {
					messages: [
						user("Edit bar"),
						assistant(
							[
								thinkingBlock("Inspect bar.ts before editing.", "sig"),
								{ type: "toolCall", id: "toolu_read", name: "read", arguments: { path: "bar.ts" } },
							],
							{ api: "anthropic-messages", provider: "anthropic", model: "claude-opus", stopReason: "toolUse" },
						),
						toolResult("toolu_read", "read", "contents"),
					],
				},
				text: "Inspect bar.ts before editing.",
			},
		])("synthesizes one reasoning item ahead of $name", async ({ context, text }) => {
			const payload = await capture(deepseek, context, undefined, xhigh);
			expect(payload.reasoning?.effort).toBeDefined();
			expect(reasoningTexts(payload.input)).toEqual([text]);
			expect(kinds(payload.input)[1]).toBe("reasoning");
			const visible = payload.input?.filter(item => item.type === "message");
			expect(JSON.stringify(visible)).not.toContain(text);
		});

		it.each([
			{
				name: "reasoning is disabled for the turn",
				model: deepseek,
				prior: foreignResponsesTurn,
				options: { disableReasoning: true },
			},
			{
				name: "the target is not DeepSeek",
				model: gpt5Mini,
				prior: assistant([thinkingBlock("Cross-provider reasoning."), textBlock("Answer.")], {
					provider: "anthropic",
					model: "claude-sonnet-4-5",
				}),
				options: xhigh,
			},
		])("does not synthesize a reasoning item when $name", async ({ model, prior, options }) => {
			const payload = await capture(model, priorTurnContext(prior), undefined, options);
			expect(reasoningItems(payload.input)).toHaveLength(0);
		});

		it("substitutes a non-empty placeholder for an empty-text thinking block, preserving its upstream id", () => {
			// Driven through the encoder directly because transform-messages drops an empty-text
			// thinking block before the full stream path re-encodes it.
			const prior = deepseekTurn([
				{ type: "thinking", thinking: "", itemId: "rs_upstream" },
				textBlock("Edited bar.ts."),
			]);
			const items = convertResponsesAssistantMessage(
				prior,
				deepseek,
				0,
				new Set<string>(),
				true,
				undefined,
				false,
				true,
				undefined,
				undefined,
				true,
			);
			expect(reasoningItems(items)).toMatchObject([{ id: "rs_upstream" }]);
			expect(reasoningTexts(items)).toEqual([SYNTHETIC_REASONING_REPLAY_PLACEHOLDER]);
		});

		it("adds required reasoning before native history from a custom DeepSeek Responses model", async () => {
			const customDeepseek = customModel("deepseek-flash", "custom-deepseek", "https://api.deepseek.com", {
				thinking: { mode: "effort", efforts: [Effort.Low, Effort.High], defaultLevel: Effort.High },
			});
			const prior = assistant([textBlock("Done.")], {
				...turnOf(customDeepseek),
				providerPayload: historyPayload(
					customDeepseek.provider,
					[
						wireUser("Inspect and edit."),
						{ ...nativeAssistant("Inspecting."), status: "completed" },
						{ type: "function_call", call_id: "call_read", name: "read", arguments: "{}" },
						{ type: "function_call_output", call_id: "call_read", output: "contents" },
						{ ...nativeAssistant("Edited."), status: "completed" },
					],
					false,
				),
			});
			const input = (await capture(customDeepseek, priorTurnContext(prior), undefined, xhigh)).input;
			expect(reasoningTexts(input)).toEqual([
				SYNTHETIC_REASONING_REPLAY_PLACEHOLDER,
				SYNTHETIC_REASONING_REPLAY_PLACEHOLDER,
			]);
			expect(kinds(input)).toEqual([
				"user",
				"reasoning",
				"message",
				"function_call:call_read",
				"function_call_output:call_read",
				"reasoning",
				"message",
				"user",
			]);
		});
	});

	it("ignores incompatible native history snapshots across providers", async () => {
		const context: Context = {
			messages: [
				user("generic user before switch"),
				nativeTurn([{ type: "reasoning", encrypted_content: "enc_123" }, ...snapshotHistoryItems], {
					incremental: true,
					provider: "openai-codex",
					content: [textBlock(REBUILT)],
				}),
				user("follow-up user"),
			],
		};
		const payload = await capture(copilot, context);
		expect(hasEncryptedReasoning(payload.input)).toBe(false);
		expect(hasText(payload.input, "assistant", REBUILT)).toBe(true);
	});

	it.each([
		{ name: "warm", state: undefined },
		{ name: "cold provider session state", state: new Map() as SessionState },
	])("does not replay GitHub Copilot hidden-empty assistant native or fallback history ($name)", async ({ state }) => {
		const followUp = "continue after hidden empty assistant turn";
		const hidden = nativeTurn(
			[
				{ type: "reasoning", encrypted_content: "enc_hidden_empty" },
				{ ...nativeAssistant(""), status: "completed" },
			],
			{ provider: "github-copilot", content: [textBlock(""), encryptedThinking("rs_fallback", "enc_fallback")] },
		);
		const payload = await capture(copilot, { messages: [hidden, user(followUp)] }, state);
		expect(hasText(payload.input, "user", followUp)).toBe(true);
		expect(findItem(payload.input, "reasoning")).toBeUndefined();
		expect(hasText(payload.input, "assistant", "")).toBe(false);
	});

	it("preserves native-only assistant response items without visible assistant text", async () => {
		const followUp = "continue after native-only assistant turn";
		const context: Context = {
			messages: [
				nativeTurn([{ type: "web_search_call", id: "ws", status: "completed" }], { provider: "github-copilot" }),
				user(followUp),
			],
		};
		const input = (await capture(copilot, context)).input;
		const webSearchItem = findItem(input, "web_search_call");
		expect(webSearchItem).toMatchObject({ type: "web_search_call", status: "completed" });
		expect(webSearchItem?.id).toBeUndefined();
		expect(hasText(input, "assistant", "ignored")).toBe(false);
		expect(hasText(input, "user", followUp)).toBe(true);
	});

	it("builds up history incrementally from multiple assistant messages", async () => {
		const first = { ...nativeAssistant("First response"), phase: "commentary" };
		const second = { ...nativeAssistant("Second response"), phase: "final_answer" };
		const context: Context = {
			messages: [
				user("first question"),
				nativeTurn([{ ...first, status: "completed", id: "msg_1" }], { incremental: true }),
				user("second question"),
				nativeTurn([{ ...second, status: "completed", id: "msg_2" }], { incremental: true }),
				user("third question"),
			],
		};
		expect((await capture(gpt5Mini, context)).input).toEqual([
			wireUser("first question"),
			first,
			wireUser("second question"),
			second,
			wireUser("third question"),
		]);
	});

	const legacySignature = `item_${"copilot/legacy+opaque=".repeat(8)}`;
	it.each([
		{
			name: "preserves the JSON signature phase",
			signature: JSON.stringify({ v: 1, id: "msg_commentary", phase: "commentary" }),
			reasoning: false,
			extra: { phase: "commentary" },
		},
		{ name: "omits legacy plain-string signature ids", signature: "msg_legacy", reasoning: false, extra: {} },
		{ name: "omits long non-msg legacy signature ids", signature: legacySignature, reasoning: false, extra: {} },
		{
			name: "keeps hashed long legacy signature ids when the turn carries its reasoning item",
			signature: legacySignature,
			reasoning: true,
			extra: { id: `msg_${Bun.hash(legacySignature).toString(36)}` },
		},
	])("fallback replay $name", async ({ signature, reasoning, extra }) => {
		const content: AssistantMessage["content"] = [{ type: "text", text: "Answer", textSignature: signature }];
		if (reasoning) content.unshift(encryptedThinking("rs_keep", "enc_keep"));
		const payload = await capture(gpt5Mini, {
			messages: [user("first user"), assistant(content), user("follow-up")],
		});
		expect(payload.input).toEqual([
			wireUser("first user"),
			...(reasoning ? [{ type: "reasoning", id: "rs_keep", encrypted_content: "enc_keep" }] : []),
			{ ...wireAssistant("Answer"), ...extra },
			wireUser("follow-up"),
		]);
	});

	it.each([
		{ callSuffix: "|fc_call", resultSuffix: "" },
		{ callSuffix: "", resultSuffix: "|fc_result" },
	])("preserves real output for mixed Responses ids ($callSuffix, $resultSuffix)", ({ callSuffix, resultSuffix }) => {
		const callId = `googleai-ts1:${"opaque/signature+token=".repeat(12)}`;
		const call = { type: "toolCall" as const, id: `${callId}${callSuffix}`, name: "get_weather", arguments: {} };
		const context: Context = {
			messages: [
				user("weather?"),
				assistant([call], { stopReason: "toolUse" }),
				toolResult(`${callId}${resultSuffix}`, "get_weather", "15C"),
			],
		};
		const input = responsesInput(gpt5Mini, context, { nativeHistory: undefined, repairOrphanOutputs: false });
		expect(findItem(input, "function_call")?.call_id).toBe(callId);
		expect(input.filter(item => item.type === "function_call_output")).toEqual([
			{ type: "function_call_output", call_id: callId, output: "15C" },
		]);
	});

	it("fits whitespace-padded function calls into the replay limit without changing values or orphaning results", () => {
		const callId = "call_padded";
		const value = String.raw`{"value":"a  \"b\\",`;
		const number = '"n":9007199254740993}';
		const argumentsText = `\r\n${value}${" ".repeat(1_048_576)}\n\t${number}\r`;
		const input = responsesInput(gpt5Mini, {
			messages: [
				nativeTurn([
					{ type: "function_call", id: "fc_padded", call_id: callId, name: "lookup", arguments: argumentsText },
					{ type: "function_call_output", call_id: callId, output: "72F" },
				]),
			],
		});

		expect(findItem(input, "function_call")).toMatchObject({ call_id: callId, arguments: value + number });
		expect(findItem(input, "function_call_output")).toMatchObject({ call_id: callId, output: "72F" });
	});

	it("does not truncate a function argument whose value alone exceeds the replay limit", () => {
		const argumentsText = `{"value":"${" ".repeat(1_048_576)}end"}`;
		const input = responsesInput(gpt5Mini, {
			messages: [
				nativeTurn([
					{
						type: "function_call",
						id: "fc_large",
						call_id: "call_large",
						name: "lookup",
						arguments: argumentsText,
					},
					{ type: "function_call_output", call_id: "call_large", output: "72F" },
				]),
			],
		});

		expect(findItem(input, "function_call")?.arguments).toBe(argumentsText);
	});

	it("strips output-only replay metadata while echoing opaque call_id values verbatim", async () => {
		const messageId = `item_${"copilot/message+opaque=".repeat(8)}`;
		const callId = `googleai-ts1:${"function-signature.".repeat(12)}`;
		const customCallId = `googleai-ts1:${"custom-signature.".repeat(12)}`;
		const status = "completed";
		const items: Item[] = [
			{ type: "reasoning", id: `item_${"copilot/reasoning+token=".repeat(8)}`, encrypted_content: "enc", status },
			{ ...nativeAssistant("Sanitized assistant answer"), id: messageId, status },
			{ type: "function_call", id: "item_fc/+=", call_id: callId, name: "lookup", arguments: "{}", status },
			{ type: "function_call_output", id: "fco_should_be_removed", call_id: callId, output: "72F" },
			{
				type: "custom_tool_call",
				id: "ct/+=",
				call_id: customCallId,
				name: "apply_patch",
				input: EMPTY_PATCH,
				status,
			},
			{ type: "custom_tool_call_output", call_id: customCallId, output: APPLY_PATCH_OUTPUT },
			{ type: "compaction", encrypted_content: "encrypted-compaction", status },
			{ type: "compaction_summary", summary: "compacted context", status },
			{ type: "item_reference", id: messageId },
		];
		const stored = structuredClone(items);
		const payload = await capture(gpt5Mini, { messages: [nativeTurn(items), user("follow-up user")] });
		expect(payload.input).toStrictEqual([
			{ type: "reasoning", encrypted_content: "enc" },
			nativeAssistant("Sanitized assistant answer"),
			{ type: "function_call", call_id: callId, name: "lookup", arguments: "{}" },
			{ type: "function_call_output", call_id: callId, output: "72F" },
			{ type: "custom_tool_call", call_id: customCallId, name: "apply_patch", input: EMPTY_PATCH },
			{ type: "custom_tool_call_output", call_id: customCallId, output: APPLY_PATCH_OUTPUT },
			{ type: "compaction", encrypted_content: "encrypted-compaction" },
			{ type: "compaction_summary", summary: "compacted context" },
			wireUser("follow-up user"),
		]);
		expect(items).toEqual(stored);
	});

	it("replays Codex call and message statuses, which GPT-6.2 binds later reasoning to", async () => {
		// A side request or a reconnect replays the history the chained main turns left on the server;
		// a call replayed without its status reads as an edited prefix (`prefix_mismatch`).
		const model = createCodexModel("gpt-6.2-sol");
		const status = "completed";
		const items: Item[] = [
			{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_1" },
			{ ...nativeAssistant("Reading the file."), id: "msg_1", phase: "commentary", status },
			{ type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: '{"path":"a"}', status },
			{ type: "custom_tool_call", id: "ctc_2", call_id: "call_2", name: "apply_patch", input: EMPTY_PATCH, status },
		];
		const context: Context = {
			messages: [
				user("start"),
				nativeTurn(items, { provider: "openai-codex", model: model.id, incremental: true }),
				toolResult("call_1", "read", "contents"),
				toolResult("call_2", "edit", APPLY_PATCH_OUTPUT),
				user("side question"),
			],
		};
		const body = await buildTransformedCodexRequestBody(model, context, undefined);
		const statuses = records(body.input).flatMap(item => (item.status ? [[item.type, item.status]] : []));
		expect(statuses).toEqual([
			["message", status],
			["function_call", status],
			["custom_tool_call", status],
		]);
	});

	it.each([
		{ name: "in the same native turn", split: false },
		{ name: "as a later tool result", split: true },
	])("preserves the reasoning ID linked to a native computer call with its screenshot $name", async ({ split }) => {
		const reasoning = { type: "reasoning", id: "rs_computer", summary: [], encrypted_content: "enc_computer" };
		const computerCall = {
			type: "computer_call",
			id: "cu_computer",
			call_id: "call_computer",
			action: { type: "screenshot" },
			pending_safety_checks: [],
			status: "completed",
		};
		const native = [{ ...reasoning, status: "completed" }, computerCall];
		const toolCallId = "call_computer|cu_computer";
		const messages: Context["messages"] = split
			? [
					nativeTurn(native, {
						incremental: true,
						model: "gpt-5.4",
						content: [
							{
								type: "toolCall",
								id: toolCallId,
								name: "computer",
								arguments: { actions: [{ type: "screenshot" }] },
								providerMetadata: {
									type: "computer",
									providerItemId: "cu_computer",
									actions: [{ type: "screenshot" }],
									pendingSafetyChecks: [],
								},
							},
						],
					}),
					{
						...toolResult(toolCallId, "computer", ""),
						content: [{ type: "image", data: "AAEC", mimeType: "image/png" }],
						providerMetadata: {
							type: "computer",
							screenshot: screenshotOutput("").output,
							acknowledgedSafetyChecks: [],
						},
					},
				]
			: [nativeTurn([...native, screenshotOutput("call_computer")], { model: "gpt-5.4" })];
		const input = (await capture(bundled("openai", "gpt-5.4"), { messages: [...messages, user("continue")] })).input;
		const output = { ...screenshotOutput("call_computer"), ...(split ? { acknowledged_safety_checks: [] } : {}) };
		expect(input).toEqual([reasoning, computerCall, output, wireUser("continue")]);
	});

	it("rebuilds failed tool calls before replaying tool results for openai-responses", async () => {
		const context: Context = {
			messages: [
				user("Start"),
				assistant([{ type: "toolCall", id: "call_failed", name: "read", arguments: { path: "README.md" } }], {
					stopReason: "error",
					errorMessage: "Tool arguments were invalid.",
				}),
				toolResult("call_failed", "read", "Tool execution was aborted.", true),
				user("Resume"),
			],
		};
		const input = (await capture(gpt5Mini, context)).input;
		expect(records(input).filter(item => item.call_id === "call_failed")).toMatchObject([
			{ type: "function_call", name: "read", arguments: '{"path":"README.md"}' },
			{ type: "function_call_output", output: "Tool execution was aborted." },
		]);
	});

	it("keeps an invocation-text tool name from another API out of the Responses request", async () => {
		// Shape of a GLM-5.3 (openai-completions) turn whose gateway returned the whole tool invocation
		// as the name; OpenAI rejected the replay with `Invalid 'input[401].name': string too long`.
		const invocationName = "eval>\n<code>\n".padEnd(9654, "print('step')\n");
		const context: Context = {
			messages: [
				user("Run the script"),
				assistant(
					[
						textBlock("Running the script."),
						{ type: "toolCall", id: "chatcmpl-tool-invocation", name: invocationName, arguments: {} },
						{ type: "toolCall", id: "chatcmpl-tool-read", name: "read", arguments: { path: "README.md" } },
					],
					{ api: "openai-completions", provider: "zai", model: "glm-5.3", stopReason: "toolUse" },
				),
				toolResult("chatcmpl-tool-invocation", invocationName, "Tool not found", true),
				toolResult("chatcmpl-tool-read", "read", "file contents"),
				user("continue"),
			],
		};
		const input = (await capture(gpt5Mini, context)).input;
		expect(listTools(input)).toEqual([
			["function_call", "chatcmpl-tool-read", "read"],
			["function_call_output", "chatcmpl-tool-read", undefined],
		]);
		expect(hasText(input, "assistant", "Running the script.")).toBe(true);
	});

	describe("length-cut native tool calls (#17847)", () => {
		const writeCall = (id: string, name = "write") => ({
			type: "function_call",
			call_id: `call_${id}`,
			id: `fc_${id}`,
			name,
			arguments: "{}",
		});
		const writeToolCall = (id: string) => ({
			type: "toolCall" as const,
			id: `call_${id}|fc_${id}`,
			name: "write",
			arguments: {},
		});
		const cutResult = (id: string) => toolResult(`call_${id}|fc_${id}`, "write", "Stopped at output limit", true);

		function cutContext(
			native: Item[] = [nativeAssistant("Writing files"), writeCall("A")],
			{ calls = ["A", "B"], ...turn }: NativeTurnOptions & { calls?: string[] } = {},
		): Context {
			const content = [textBlock("Writing files"), ...calls.map(writeToolCall)];
			const cut = nativeTurn(native, { incremental: true, content, stopReason: "length", ...turn });
			return { messages: [user("Write files"), cut, ...calls.map(cutResult)] };
		}

		const pairedCalls = [
			["function_call", "call_A", "write"],
			["function_call", "call_B", "write"],
			["function_call_output", "call_A", undefined],
			["function_call_output", "call_B", undefined],
		];

		it.each([
			{ name: "Responses", input: () => responsesInput(gpt5Mini, cutContext()) },
			{
				name: "Codex native",
				input: () => {
					const model = createCodexModel("gpt-5.1-codex");
					return convertCodexResponsesMessages(
						model,
						cutContext(undefined, { provider: "openai-codex", model: model.id }),
					);
				},
			},
		])("pairs both synthetic results on $name replay instead of ending on an assistant prefill", ({ input }) => {
			const items = input();
			expect(listTools(items)).toEqual(pairedCalls);
			expect(items.at(-1)?.type).toBe("function_call_output");
		});

		it("rebuilds a cut call whose id an earlier snapshot round already used", () => {
			const context = cutContext(
				[
					nativeUser("Earlier round"),
					{ type: "function_call", call_id: "call_B", name: "write", arguments: '{"path":"old"}' },
					{ type: "function_call_output", call_id: "call_B", output: "old result" },
					nativeUser("Write files"),
					nativeAssistant("Writing files"),
					{ type: "function_call", call_id: "call_A", name: "write", arguments: "{}" },
				],
				{ incremental: false },
			);
			const input = responsesInput(gpt5Mini, context);
			expect(listTools(input)).toEqual([
				["function_call", "call_B", "write"],
				["function_call_output", "call_B", undefined],
				...pairedCalls,
			]);
			expect(input.at(-1)?.type).toBe("function_call_output");
		});

		// Failure mode: a model that requires reasoning before tool calls receives the cut call's turn
		// without it and rejects the continuation.
		it("replays the required reasoning item ahead of a turn whose only call was cut", () => {
			const input = responsesInput(gpt5Mini, cutContext([nativeAssistant("Writing files")], { calls: ["B"] }), {
				requiresReasoningReplayForToolCalls: true,
			});
			expect(kinds(input)).toEqual([
				"user",
				"reasoning",
				"message",
				"function_call:call_B",
				"function_call_output:call_B",
			]);
		});

		// Failure mode: on a host that prefixes tool names (Muse Code), the rebuilt call goes out under the
		// bare name the request never declares, next to the native call under the prefixed one.
		it("rebuilds a cut call under the host's prefixed tool name", () => {
			// The host answered under the prefixed names the request declared.
			const context = cutContext([nativeAssistant("Writing files"), writeCall("A", "_write")]);
			const input = responsesInput(gpt5Mini, context, { toolNaming: { prefix: "_", maxLength: undefined } });
			expect(listTools(input)).toEqual(pairedCalls.map(([type, id, name]) => [type, id, name && "_write"]));
		});
	});

	it("drops malformed tool names from same-model native history replay", async () => {
		const malformedName = 'bash\0arg_key="command"\0arg_value="ls -la"';
		const context: Context = {
			messages: [
				user("List the repo"),
				nativeTurn(
					[
						{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_tools" },
						{ type: "function_call", id: "fc_bad", call_id: "call_bad", name: malformedName, arguments: "{}" },
						{ ...readFunctionCall("read", "README.md"), arguments: '{"path":"README.md"}' },
					],
					{
						incremental: true,
						stopReason: "toolUse",
						content: [
							{ type: "toolCall", id: "call_bad|fc_bad", name: malformedName, arguments: {} },
							readToolCall("read", "README.md"),
						],
					},
				),
				toolResult("call_bad|fc_bad", malformedName, "Tool not found", true),
				readResult("read", "file contents"),
				user("continue"),
			],
		};
		const input = (await capture(gpt5Mini, context)).input;
		expect(hasEncryptedReasoning(input)).toBe(true);
		expect(listTools(input)).toEqual([
			["function_call", "call_read", "read"],
			["function_call_output", "call_read", undefined],
		]);
	});

	it("drops a same-model snapshot's paired malformed output and still notes a genuine orphan", () => {
		const malformedName = "bad invocation text";
		const turn = nativeTurn(
			[
				{ type: "reasoning", id: "rs_keep", summary: [], encrypted_content: "enc_keep" },
				{ type: "function_call", call_id: "call_shared", name: malformedName, arguments: "{}" },
				{ type: "function_call_output", call_id: "call_shared", output: "Tool not found" },
				{ type: "function_call", call_id: "call_shared", name: "read", arguments: '{"path":"README.md"}' },
				{ type: "function_call_output", call_id: "call_shared", output: "file contents" },
				{ type: "function_call_output", call_id: "call_genuine_orphan", output: "unrelated orphan" },
			],
			{ incremental: true, stopReason: "toolUse" },
		);
		const input = responsesInput(gpt5Mini, { messages: [user("List the repo"), turn, user("continue")] });
		const wire = JSON.stringify(input);
		expect(wire).not.toContain(malformedName);
		expect(wire).not.toContain("Tool not found");
		expect(wire).not.toContain("[Orphan tool result; call_id=call_shared]");
		expect(wire).toContain("[Orphan tool result; call_id=call_genuine_orphan]: unrelated orphan");
		expect(hasEncryptedReasoning(input)).toBe(true);
		expect(listTools(input)).toEqual([
			["function_call", "call_shared", "read"],
			["function_call_output", "call_shared", undefined],
		]);
		expect(findItem(input, "function_call_output", "call_shared")?.output).toBe("file contents");
	});

	it("converts orphan function_call_output replayed from providerPayload into an assistant note (issue #1351)", async () => {
		// A previous turn's snapshot carries a `function_call_output` whose `function_call` was wiped by
		// an earlier `dt: false` splice (or rejected locally). OpenAI rejects that with
		// `400 No tool call found for function call output with call_id …`.
		const orphanCallId = "call_jR3cVxeU10g0YVtR2KSgpveO";
		const items = [
			{ type: "function_call", call_id: "call_paired", name: "read", arguments: '{"path":"README.md"}' },
			{ type: "function_call_output", call_id: "call_paired", output: "file contents" },
			{ type: "function_call_output", call_id: orphanCallId, output: "(see attached image)" },
		];
		const input = (
			await capture(gpt5Mini, { messages: [user("follow-up after aborted turn", historyPayload("openai", items))] })
		).input;
		expect(findItem(input, "function_call_output", orphanCallId)).toBeUndefined();
		expect(records(input).filter(item => item.type === "function_call_output")).toHaveLength(1);
		expect(orphanNote(input, orphanCallId)).toContain("(see attached image)");
	});

	it("honors strict pairing overrides against opposite catalog defaults", async () => {
		const orphanCallId = "call_override_orphan";
		const snapshot = [
			nativeAssistant("snapshot"),
			{ type: "function_call", call_id: orphanCallId, name: "bad invocation text", arguments: "{}" },
		];
		const context: Context = {
			messages: [
				assistant([{ type: "toolCall", id: orphanCallId, name: "read", arguments: { path: "README.md" } }], {
					stopReason: "toolUse",
					providerPayload: historyPayload("openai", snapshot, false),
				}),
				toolResult(orphanCallId, "read", "orphan result"),
				user("Continue"),
			],
		};
		const catalogStrict = { ...gpt5Mini, compat: { ...gpt5Mini.compat, strictResponsesPairing: true } };
		const strict = await capture(gpt5Mini, context, undefined, { strictResponsesPairing: true });
		const nonStrict = await capture(catalogStrict, context, undefined, { strictResponsesPairing: false });
		expect(orphanNote(strict.input, orphanCallId)).toContain("[Orphan read result;");
		expect(orphanNote(strict.input, orphanCallId)).toContain("orphan result");
		expect(orphanNote(nonStrict.input, orphanCallId)).toContain("[Orphan tool result;");
		expect(orphanNote(nonStrict.input, orphanCallId)).toContain("orphan result");
	});

	it("pairs a call missing from a native snapshot before sending its result on a non-strict host", () => {
		// DeepSeek via openai-responses pairs tool calls by turn, so an assistant `message` wedged
		// between a `function_call` and its `function_call_output` closes the round early →
		// `400 No tool output found`.
		const model = customModel("deepseek-v4-flash", "opencode-go", "https://opencode.ai/zen/go/v1");
		const invalid = "Invalid todo arguments: op must be operation to apply";
		// A tool call omitted from a native snapshot still has a block and a result.
		const snapshot = [
			{ type: "reasoning", id: "rs_1", summary: [], content: [] },
			{ type: "function_call", call_id: "call_01", name: "bash", arguments: "{}" },
		];
		const calls: AssistantMessage["content"] = [
			{ type: "toolCall", id: "call_00", name: "todo", arguments: {} },
			{ type: "toolCall", id: "call_01", name: "bash", arguments: { command: "ls" } },
		];
		const turn = assistant(calls, {
			...turnOf(model),
			stopReason: "toolUse",
			providerPayload: historyPayload(model.provider, snapshot, false),
		});
		const messages = [turn, toolResult("call_00", "todo", invalid, true), toolResult("call_01", "bash", "ls")];
		const context: Context = { messages: [...messages, user("continue")] };
		const items = responsesInput(model, context, {
			strictResponsesPairing: false,
			supportsImageDetailOriginal: false,
		});
		expect(kinds(items)).toEqual([
			"reasoning",
			"function_call:call_01",
			"function_call:call_00",
			"function_call_output:call_00",
			"function_call_output:call_01",
			"user",
		]);
		expect(JSON.stringify(items)).not.toContain("[Orphan tool result; call_id=call_00]");
		expect(findItem(items, "function_call", "call_00")).toMatchObject({ name: "todo", arguments: "{}" });
		expect(findItem(items, "function_call_output", "call_00")).toMatchObject({ output: invalid });
	});
});

describe("assistant text rewrites reaching Codex native replay", () => {
	const codexModel = createCodexModel("gpt-5.6-codex");
	const codexPayload = (items: Item[]) => historyPayload(codexModel.provider, items);

	function fixtureMessage(): AssistantMessage {
		const textSignature = JSON.stringify({ v: 1, id: "msg_fixture", phase: "commentary" });
		const annotations = [{ type: "url_citation", url: "https://example.test/a" }];
		return assistant([{ type: "text", text: "original", textSignature }], {
			...turnOf(codexModel),
			providerPayload: codexPayload([
				{ type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "ENC" },
				{
					...nativeAssistant("original"),
					id: "msg_fixture",
					phase: "commentary",
					content: [{ type: "output_text", text: "original", annotations }],
				},
			]),
		});
	}

	function replayedOutputTexts(message: AssistantMessage): string[] {
		const context: Context = { systemPrompt: ["You are a helpful assistant."], messages: [user("hello"), message] };
		return records(convertCodexResponsesMessages(codexModel, context)).flatMap(item =>
			Array.isArray(item.content)
				? item.content.flatMap(part =>
						isRecord(part) && part.type === "output_text" && typeof part.text === "string" ? [part.text] : [],
					)
				: [],
		);
	}

	it("delivers the rewrite through same-model native replay once synced, keeping item ids and citations", () => {
		const message = fixtureMessage();
		const synced = syncOpenAIResponsesHistoryTexts(message.providerPayload, ["rewritten"]);
		const content = [{ ...(message.content[0] as TextContent), text: "rewritten" }];
		const texts = replayedOutputTexts({ ...message, content, providerPayload: synced });
		expect(texts).toContain("rewritten");
		expect(texts).not.toContain("original");
		const messageItem = synced?.items.find(item => item.type === "message") as {
			id: unknown;
			content: Array<{ annotations: unknown[] }>;
		};
		expect(messageItem.id).toBe("msg_fixture");
		expect(messageItem.content[0].annotations).toHaveLength(1);
	});

	it("pairs multiple text blocks across message items positionally", () => {
		const payload = codexPayload([
			{ ...nativeAssistant("one"), id: "msg_a" },
			{ type: "reasoning", id: "rs_b", summary: [] },
			{ ...nativeAssistant("two"), id: "msg_b" },
		]);
		const texts = syncOpenAIResponsesHistoryTexts(payload, ["ONE", "TWO"])
			?.items.filter(item => item.type === "message")
			.flatMap(item => (item.content as Array<{ text: string }>).map(part => part.text));
		expect(texts).toEqual(["ONE", "TWO"]);
	});

	it("leaves the payload untouched on shape mismatch instead of half-updating", () => {
		expect(syncOpenAIResponsesHistoryTexts(fixtureMessage().providerPayload, ["a", "b"])).toBeUndefined();
		const nonList = codexPayload([{ type: "message", id: "msg_x", role: "assistant", content: "suddenly a string" }]);
		expect(syncOpenAIResponsesHistoryTexts(nonList, ["a"])).toBeUndefined();
	});
});

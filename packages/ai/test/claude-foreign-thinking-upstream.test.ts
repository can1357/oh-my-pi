import { describe, expect, it } from "bun:test";
import { type AnthropicOptions, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamFactoryDroid } from "@oh-my-pi/pi-ai/providers/factory-droid";
import { streamGitLabDuo } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import { buildResponsesInput, replaysNativeResponsesHistory } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, Context, Model, TextContent, ThinkingContent, ToolCall } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { getGitLabDuoModels } from "@oh-my-pi/pi-catalog/provider-models";
import {
	type CapturedRequest,
	anthropicChunks,
	captureFetch,
	factoryModel,
	WORKOS_TOKEN,
} from "./helpers/factory-droid";

const FOREIGN_THINKING = "FOREIGN_THINKING: inspect config before editing the parser.";
const FOREIGN_ANSWER = "I will inspect config first.";
const OWN_THINKING = "OWN_THINKING: the parser handles this token.";

const SSE = new TextEncoder().encode(
	[
		{
			type: "message_start",
			message: {
				id: "msg_stub",
				type: "message",
				role: "assistant",
				model: "claude-opus-4-8",
				content: [],
				usage: { input_tokens: 1, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]
		.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join(""),
);

function claude(baseUrl: string, id = "claude-opus-4-8", provider = "anthropic"): Model<"anthropic-messages"> {
	return buildModel({
		id,
		name: "Claude Opus 4.8",
		api: "anthropic-messages",
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
}

function assistant(
	content: AssistantMessage["content"],
	api: AssistantMessage["api"],
	provider: string,
	model: string,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api,
		provider,
		model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
	};
}

async function send(
	messages: Context["messages"],
	options: AnthropicOptions = {},
	reader?: string,
	provider?: string,
): Promise<string> {
	let requestBody: unknown;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			requestBody = await request.json();
			return new Response(SSE, { headers: { "content-type": "text/event-stream" } });
		},
	});
	try {
		const model = claude(server.url.toString(), reader, provider);
		await streamAnthropic(model, { messages }, { apiKey: "sk-test", ...options }).result();
		if (requestBody === undefined) throw new Error("the Anthropic stub received no request");
		return JSON.stringify(requestBody);
	} finally {
		server.stop(true);
	}
}

interface SentRequest {
	thinking?: unknown;
	messages: Array<{ role: string; content: Array<{ type: string }> }>;
}

function foreignHistory(): Context["messages"] {
	return [
		{ role: "user", content: "Fix the parser.", timestamp: 0 },
		assistant(
			[
				{ type: "thinking", thinking: FOREIGN_THINKING, thinkingSignature: "reasoning_content" },
				{ type: "text", text: FOREIGN_ANSWER },
				{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "config.ts" } },
			],
			"openai-completions",
			"vertex",
			"google/gemini-3.1-pro-preview",
		),
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "export const config = {};" }],
			isError: false,
			timestamp: 2,
		},
		{ role: "user", content: "Continue.", timestamp: 3 },
	];
}

function expectForeignThinkingDropped(payload: unknown): void {
	const body = JSON.stringify(payload);
	expect(body).not.toContain(FOREIGN_THINKING);
	expect(body).toContain(FOREIGN_ANSWER);
	expect(body).toContain('"type":"tool_use"');
}

describe("Claude history on the Anthropic wire", () => {
	it("sends another model's answer and tool call without its thinking", async () => {
		const body = await send([
			{ role: "user", content: "Fix the parser.", timestamp: 0 },
			assistant(
				[
					{ type: "thinking", thinking: FOREIGN_THINKING, thinkingSignature: "reasoning_content" },
					{ type: "text", text: FOREIGN_ANSWER },
					{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "config.ts" } },
				],
				"openai-completions",
				"vertex",
				"google/gemini-3.1-pro-preview",
			),
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				content: [{ type: "text", text: "export const config = {};" }],
				isError: false,
				timestamp: 2,
			},
			{ role: "user", content: "Continue.", timestamp: 3 },
		]);

		expect(body).not.toContain(FOREIGN_THINKING);
		expect(body).toContain(FOREIGN_ANSWER);
		expect(body).toContain('"type":"tool_use"');
	});

	it("keeps Claude's own signed thinking", async () => {
		const body = await send([
			{ role: "user", content: "Fix the parser.", timestamp: 0 },
			assistant(
				[
					{ type: "thinking", thinking: OWN_THINKING, thinkingSignature: "sig_own" },
					{ type: "toolCall", id: "toolu_own", name: "read", arguments: { path: "config.ts" } },
				],
				"anthropic-messages",
				"anthropic",
				"claude-opus-4-8",
			),
			{
				role: "toolResult",
				toolCallId: "toolu_own",
				toolName: "read",
				content: [{ type: "text", text: "export const config = {};" }],
				isError: false,
				timestamp: 2,
			},
		]);

		expect(body).toContain(OWN_THINKING);
		expect(body).toContain("sig_own");
	});

	// A router served the turn: `model` keeps the id the reader was asked for, `upstreamModel` names the server.
	it.each([
		["another Claude family", "claude-opus-4-8", "claude-sonnet-4-6", false],
		["another revision of the family", "claude-opus-4-8", "claude-opus-4-6", false],
		["a dated id of the same model", "claude-opus-4-8", "claude-opus-4-8-20260101", true],
		["a concrete revision of a -latest alias", "~anthropic/claude-opus-latest", "claude-opus-5", true],
		["another family than a -latest alias", "~anthropic/claude-opus-latest", "claude-sonnet-5", false],
		["the same model under a dotted namespaced id", "anthropic/claude-opus-4.6", "claude-opus-4-6", true],
		["another family than a namespaced id", "anthropic/claude-opus-4.6", "claude-sonnet-4-6", false],
	] as const)("judges a turn by the model that served it: %s", async (_label, reader, served, keeps) => {
		const body = await send(
			[
				{ role: "user", content: "Fix the parser.", timestamp: 0 },
				{
					...assistant(
						[
							{ type: "thinking", thinking: FOREIGN_THINKING, thinkingSignature: "sig_served" },
							{ type: "toolCall", id: "toolu_served", name: "read", arguments: { path: "config.ts" } },
						],
						"anthropic-messages",
						"anthropic",
						reader,
					),
					upstreamModel: served,
				},
				{
					role: "toolResult",
					toolCallId: "toolu_served",
					toolName: "read",
					content: [{ type: "text", text: "export const config = {};" }],
					isError: false,
					timestamp: 2,
				},
			],
			{},
			reader,
		);

		expect(body).toContain('"type":"tool_use"');
		if (keeps) expect(body).toContain(FOREIGN_THINKING);
		else expect(body).not.toContain(FOREIGN_THINKING);
	});

	// The catalog leaves GitLab Duo's Claude aliases unclassified but gives them Claude's input classifier. The reader
	// drops thinking it did not write, and two unclassed ids must not count as the same model.
	it("drops the thinking when a GitLab Duo Claude alias reads a turn that another unclassed id served", async () => {
		const body = await send(
			[
				{ role: "user", content: "Fix the parser.", timestamp: 0 },
				{
					...assistant(
						[
							{ type: "thinking", thinking: FOREIGN_THINKING, thinkingSignature: "sig_duo" },
							{ type: "toolCall", id: "toolu_duo", name: "read", arguments: { path: "config.ts" } },
						],
						"anthropic-messages",
						"gitlab-duo",
						"duo-chat-opus-4-6",
					),
					upstreamModel: "duo-chat-opus-4-5",
				},
				{
					role: "toolResult",
					toolCallId: "toolu_duo",
					toolName: "read",
					content: [{ type: "text", text: "export const config = {};" }],
					isError: false,
					timestamp: 2,
				},
			],
			{},
			"duo-chat-opus-4-6",
			"gitlab-duo",
		);

		expect(body).not.toContain(FOREIGN_THINKING);
		expect(body).toContain('"type":"tool_use"');
	});

	it("sends a mid-tool-loop switch from another Claude model as it sends any other model's loop", async () => {
		const loopCall = { type: "toolCall", id: "toolu_loop", name: "read", arguments: { path: "config.ts" } } as const;
		const sonnet = assistant(
			[{ type: "thinking", thinking: FOREIGN_THINKING, thinkingSignature: "sig_sonnet" }, loopCall],
			"anthropic-messages",
			"anthropic",
			"claude-sonnet-4-6",
		);
		const gemini = assistant(
			[{ type: "thinking", thinking: FOREIGN_THINKING, thinkingSignature: "reasoning_content" }, loopCall],
			"openai-completions",
			"vertex",
			"google/gemini-3.1-pro-preview",
		);
		const requests: SentRequest[] = [];
		for (const source of [sonnet, gemini]) {
			const body = await send(
				[
					{ role: "user", content: "Fix the parser.", timestamp: 0 },
					source,
					{
						role: "toolResult",
						toolCallId: "toolu_loop",
						toolName: "read",
						content: [{ type: "text", text: "export const config = {};" }],
						isError: false,
						timestamp: 2,
					},
				],
				{ thinkingEnabled: true },
			);
			expect(body).not.toContain(FOREIGN_THINKING);
			const request = JSON.parse(body) as SentRequest;
			const [loopTurn, loopResult] = request.messages.slice(-2);
			expect(loopTurn?.role).toBe("assistant");
			expect(loopTurn?.content.map(block => block.type)).toEqual(["tool_use"]);
			expect(loopResult?.content.map(block => block.type)).toContain("tool_result");
			requests.push(request);
		}
		const [fromSonnet, fromGemini] = requests;
		expect(JSON.stringify(fromSonnet)).not.toContain("sig_sonnet");
		expect(fromSonnet?.thinking).toBeDefined();
		expect(fromSonnet?.thinking).toEqual(fromGemini?.thinking);
	});
});

describe("Claude history through provider wrappers", () => {
	it("removes foreign thinking through Factory Droid's Anthropic route", async () => {
		const captured: CapturedRequest[] = [];
		await streamFactoryDroid(
			factoryModel("claude-sonnet-4-5-20250929"),
			{ messages: foreignHistory() },
			{ apiKey: WORKOS_TOKEN, fetch: captureFetch(captured, anthropicChunks("OK")) },
		).result();

		expect(captured).toHaveLength(1);
		expectForeignThinkingDropped(captured[0]?.body);
	});

	it("removes foreign thinking through GitLab Duo's Anthropic route", async () => {
		const model = getGitLabDuoModels().find(candidate => candidate.id === "duo-chat-sonnet-4-5");
		if (!model) throw new Error("GitLab Duo Claude model is missing");
		let payload: unknown;
		await streamGitLabDuo(
			model,
			{ messages: foreignHistory() },
			{
				apiKey: "sk-test",
				fetch: async input => {
					if (String(input).includes("/direct_access")) {
						return new Response(JSON.stringify({ token: "direct-access-token", headers: {} }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					}
					throw new Error("the payload hook should stop the proxy request before fetch");
				},
				onPayload: body => {
					payload = body;
					throw new Error("stop after payload capture");
				},
			},
		).result();

		if (payload === undefined) throw new Error("GitLab Duo did not create an Anthropic request");
		expectForeignThinkingDropped(payload);
	});
});

describe("Claude history on the OpenAI Responses wire", () => {
	type Item = Record<string, unknown>;
	const reader = getBundledModel<"openai-responses">("openrouter", "anthropic/claude-opus-5.5");
	const SEALED = "SEALED_FOREIGN_REASONING";
	const answer: TextContent = { type: "text", text: "Reading config first." };
	const readCall: ToolCall = {
		type: "toolCall",
		id: "call_read|fc_read",
		name: "read",
		arguments: { path: "config.ts" },
	};
	const answerItem = { type: "message", role: "assistant", content: [{ type: "output_text", text: answer.text }] };
	const readItem = { type: "function_call", id: "fc_read", call_id: "call_read", name: "read", arguments: "{}" };
	const sealedItem = (blob: string): Item => ({
		type: "reasoning",
		id: "rs_read",
		summary: [],
		encrypted_content: blob,
	});
	const plaintextItem = {
		type: "reasoning",
		id: "rs_read",
		summary: [],
		content: [{ type: "reasoning_text", text: FOREIGN_THINKING }],
	};
	const sealedThinking: ThinkingContent = {
		type: "thinking",
		thinking: "",
		thinkingSignature: JSON.stringify(sealedItem(SEALED)),
	};
	const plaintextThinking: ThinkingContent = { type: "thinking", thinking: FOREIGN_THINKING };

	// OpenRouter answers under the requested id; `upstreamModel` names the model that served the turn.
	function responsesTurn(items: Item[], content: AssistantMessage["content"], served?: string): AssistantMessage {
		return {
			...assistant(content, reader.api, reader.provider, reader.id),
			...(served !== undefined && { upstreamModel: served }),
			providerPayload: createOpenAIResponsesHistoryPayload(reader.provider, items),
		};
	}

	function readHistory(turn: AssistantMessage): Context["messages"] {
		return [
			{ role: "user", content: "Fix the parser.", timestamp: 0 },
			turn,
			{
				role: "toolResult",
				toolCallId: "call_read|fc_read",
				toolName: "read",
				content: [{ type: "text", text: "export const config = {};" }],
				isError: false,
				timestamp: 2,
			},
		];
	}

	function request(messages: Context["messages"], replay: boolean): Item[] {
		return buildResponsesInput({
			model: reader,
			context: { messages },
			strictResponsesPairing: true,
			supportsImageDetailOriginal: true,
			nativeHistory: { replay, filterReasoning: false },
			repairOrphanOutputs: true,
		}) as unknown as Item[];
	}

	it.each<{ name: string; replay: boolean; items: Item[]; content: AssistantMessage["content"]; reasoning: string }>([
		{
			name: "on a warm session",
			replay: true,
			items: [sealedItem(SEALED), answerItem, readItem],
			content: [sealedThinking, answer, readCall],
			reasoning: SEALED,
		},
		{
			name: "held only in its native payload",
			replay: true,
			items: [sealedItem(SEALED), answerItem, readItem],
			content: [answer, readCall],
			reasoning: SEALED,
		},
		{
			name: "in plaintext on a cold session",
			replay: false,
			items: [plaintextItem, answerItem, readItem],
			content: [plaintextThinking, answer, readCall],
			reasoning: FOREIGN_THINKING,
		},
	])("replays no reasoning of a turn another model served, $name", ({ replay, items, content, reasoning }) => {
		const input = request(readHistory(responsesTurn(items, content, "claude-sonnet-4-6")), replay);

		expect(JSON.stringify(input)).not.toContain(reasoning);
		expect(JSON.stringify(input)).toContain(answer.text);
		expect(input.some(item => item.type === "function_call" && item.call_id === "call_read")).toBe(true);
	});

	it.each<{ name: string; served?: string }>([
		{ name: "with no serving model reported" },
		{ name: "served under its own id", served: "anthropic/claude-opus-5.5" },
	])("replays the native reasoning of the reader's own turn, $name", ({ served }) => {
		const own = responsesTurn([sealedItem("SEALED_OWN_REASONING"), answerItem, readItem], [answer, readCall], served);

		expect(JSON.stringify(request(readHistory(own), true))).toContain("SEALED_OWN_REASONING");
	});

	it("keeps the encrypted-reasoning floor that a turn another model served carries", () => {
		// The marker is no reasoning: the turns before it still replay none of the refused blobs.
		const own = responsesTurn([sealedItem("SEALED_REFUSED_BLOB"), answerItem, readItem], [answer, readCall]);
		const routed: AssistantMessage = {
			...responsesTurn([], [answer], "claude-sonnet-4-6"),
			stopReason: "stop",
			providerPayload: {
				...createOpenAIResponsesHistoryPayload(reader.provider, [sealedItem(SEALED), answerItem]),
				encryptedReasoningFloor: true,
			},
		};
		const input = request([...readHistory(own), routed, { role: "user", content: "Go on.", timestamp: 3 }], true);

		expect(JSON.stringify(input)).not.toContain("SEALED_REFUSED_BLOB");
	});

	it("rebuilds a cold turn another model served, as its request does", () => {
		// `/shake` reads this decision to tell whether a turn's thinking blocks reach the wire.
		const items = [plaintextItem, answerItem, readItem];
		const options = { nativeHistoryReplay: false };

		expect(replaysNativeResponsesHistory(responsesTurn(items, [answer, readCall]), reader, options)).toBe(true);
		expect(
			replaysNativeResponsesHistory(responsesTurn(items, [answer, readCall], "claude-sonnet-4-6"), reader, options),
		).toBe(false);
	});
});

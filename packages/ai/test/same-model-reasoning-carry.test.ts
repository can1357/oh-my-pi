import { describe, expect, it } from "bun:test";
import { gunzipSync } from "node:zlib";
import { streamDevin } from "@oh-my-pi/pi-ai/providers/devin";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Message, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { testModel } from "./helpers/uai2";
import { mockFetch } from "./helpers/fetch-mock";
import { assistant } from "./helpers/tai7";
import { chunk, sseResponse } from "./helpers/tai8";
import {
	GetChatMessageRequestSchema,
	GetChatMessageResponseSchema,
	GetUserJwtResponseSchema,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

const TRACE = "Earlier reasoning: read foo.ts, then patch bar().";
const THINK = `<think>\n${TRACE}\n</think>`;
const DEMOTED = `${THINK}\nPatched.`;

type Source = Pick<AssistantMessage, "provider" | "api" | "model">;

function priorTurn(source: Source, thinking: { thinkingSignature?: string; summary?: boolean } = {}): AssistantMessage {
	return assistant(
		[
			{ type: "thinking", thinking: TRACE, summary: false, ...thinking },
			{ type: "text", text: "Patched." },
		],
		{ ...source, timestamp: 1 },
	);
}

function history(prior: AssistantMessage): Message[] {
	return [
		{ role: "user", content: "fix the bug", timestamp: 0 },
		prior,
		{ role: "user", content: "continue", timestamp: 2 },
	];
}

function target<TApi extends Api>(
	api: TApi,
	provider: string,
	id: string,
	compat?: ModelSpec<TApi>["compat"],
): Model<TApi> {
	return testModel(api, provider, id, {
		baseUrl: "https://example.invalid/v1",
		contextWindow: 262_144,
		maxTokens: 32_768,
		compat,
	});
}

function completionsAssistant(model: Model<"openai-completions">, messages: Message[]): Record<string, unknown> {
	const assistant = convertMessages(model, { messages }, model.compat).find(message => message.role === "assistant");
	if (!assistant) throw new Error("assistant message missing");
	return assistant as unknown as Record<string, unknown>;
}

/**
 * The assistant-side input items of the Responses request omp sends on a fresh
 * provider session (the state right after a host switch), captured before any
 * network call.
 */
async function responsesAssistantItems(
	model: Model<"openrouter">,
	messages: Message[],
	options: { filterReasoningHistory?: boolean } = {},
): Promise<unknown[]> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	const controller = new AbortController();
	controller.abort();
	// OpenRouter's default wire is the Responses transport.
	const responsesModel = model as unknown as Model<"openai-responses">;
	streamOpenAIResponses(
		responsesModel,
		{ messages },
		{
			apiKey: "test-key",
			signal: controller.signal,
			providerSessionState: new Map(),
			reasoning: "low",
			...options,
			onPayload: payload => resolve(payload),
		},
	);
	const payload = await promise;
	const input = payload && typeof payload === "object" && "input" in payload ? payload.input : undefined;
	if (!Array.isArray(input)) throw new Error("Responses input missing");
	return input.filter(
		(item: unknown) =>
			typeof item === "object" &&
			item !== null &&
			(("type" in item && item.type === "reasoning") || ("role" in item && item.role === "assistant")),
	);
}

/** Captures the Cascade request omp's Devin provider sends, without a model call. */
async function devinRequest(model: Model<"devin-agent">, messages: Message[]) {
	const authPayload = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" }));
	let requestPayload: Uint8Array | undefined;
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input).includes("GetUserJwt")) return new Response(authPayload);
		requestPayload = new Uint8Array(init?.body as ArrayBuffer);
		return new Response(new Uint8Array());
	}) as typeof fetch;
	await streamDevin(model, { messages }, { apiKey: "token", fetch: fetchImpl }).result();
	if (!requestPayload) throw new Error("Devin chat request was not captured");
	const view = new DataView(requestPayload.buffer, requestPayload.byteOffset, requestPayload.byteLength);
	// Connect envelope: flag byte (bit 0 = gzip; small bodies go uncompressed), u32 length, message.
	const body = requestPayload.subarray(5, 5 + view.getUint32(1, false));
	return fromBinary(GetChatMessageRequestSchema, (requestPayload[0] & 1) !== 0 ? gunzipSync(body) : body);
}

const moonshotK3 = () => target("openai-completions", "moonshot", "kimi-k3");
const openRouterK3 = () => target("openrouter", "openrouter", "moonshotai/kimi-k3");
const fireworksK3: Source = { provider: "fireworks", api: "openai-completions", model: "kimi-k3" };
const fieldSignature = { thinkingSignature: "reasoning_content" };

describe("same-model reasoning carry", () => {
	it("replays another K3 host's reasoning in Moonshot's reasoning_content", () => {
		const wire = completionsAssistant(moonshotK3(), history(priorTurn(fireworksK3, fieldSignature)));

		expect(wire.reasoning_content).toBe(TRACE);
		expect(wire.content).toBe("Patched.");
	});

	it("drops another host's Responses item and replays only its text", () => {
		const openRouterItem = JSON.stringify({
			id: "rs_tmp_abc123",
			type: "reasoning",
			status: "completed",
			content: [{ type: "reasoning_text", text: TRACE }],
			summary: [],
		});
		const source: Source = { provider: "openrouter", api: "openrouter", model: "moonshotai/kimi-k3" };

		const wire = completionsAssistant(
			moonshotK3(),
			history(priorTurn(source, { thinkingSignature: openRouterItem })),
		);

		expect(wire.reasoning_content).toBe(TRACE);
		expect(wire.content).toBe("Patched.");
	});

	it("replays carried reasoning as an id-less plaintext item on a fresh OpenRouter Responses session", async () => {
		const items = await responsesAssistantItems(openRouterK3(), history(priorTurn(fireworksK3, fieldSignature)));

		expect(items).toEqual([
			{ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: TRACE }] },
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "Patched.", annotations: [] }],
				status: "completed",
			},
		]);
	});

	it("demotes instead of dropping when the request filters reasoning history", async () => {
		const items = await responsesAssistantItems(openRouterK3(), history(priorTurn(fireworksK3, fieldSignature)), {
			filterReasoningHistory: true,
		});

		expect(JSON.stringify(items)).toContain(`"text":${JSON.stringify(THINK)}`);
	});

	it("sends carried reasoning in Devin's thinking field", async () => {
		const request = await devinRequest(
			target("devin-agent", "devin", "kimi-k3"),
			history(priorTurn(fireworksK3, fieldSignature)),
		);

		expect(request.chatMessagePrompts[1]).toMatchObject({ prompt: "Patched.", thinking: TRACE, signature: "" });
	});

	it("still demotes on a host whose encoder drops its own reasoning", () => {
		// No flag makes this host's encoder write reasoning for its own turns,
		// so it has no native slot to carry into either.
		const noSlot = target("openai-completions", "custom-k3", "kimi-k3", {
			thinkingFormat: "openai",
			requiresReasoningContentForToolCalls: false,
		});
		const ownSource: Source = { provider: "custom-k3", api: "openai-completions", model: "kimi-k3" };
		expect(
			completionsAssistant(noSlot, history(priorTurn(ownSource, fieldSignature))).reasoning_content,
		).toBeUndefined();

		const carried = completionsAssistant(noSlot, history(priorTurn(fireworksK3, fieldSignature)));

		expect(carried.reasoning_content).toBeUndefined();
		expect(carried.content).toBe(DEMOTED);
	});

	it("never carries reasoning from a host that opts out", () => {
		const cursorK3: Source = { provider: "cursor", api: "cursor-agent", model: "kimi-k3" };

		const wire = completionsAssistant(moonshotK3(), history(priorTurn(cursorK3)));

		expect(wire.reasoning_content).not.toBe(TRACE);
		expect(wire.content).toBe(DEMOTED);
	});

	it("never carries reasoning from modified weights that classify as the base model", async () => {
		// Abliteration's Large is an abliterated GLM 5.2 and classifies as GLM 5.2.
		const abliterated: Source = {
			provider: "abliteration",
			api: "openai-responses",
			model: "abliterated-model-large",
		};

		const items = await responsesAssistantItems(
			target("openrouter", "openrouter", "z-ai/glm-5.2"),
			history(priorTurn(abliterated)),
		);

		expect(JSON.stringify(items)).toContain(`"text":${JSON.stringify(THINK)}`);
	});

	it("never carries a provider-written summary", () => {
		const source: Source = { provider: "openrouter", api: "openrouter", model: "moonshotai/kimi-k3" };

		const wire = completionsAssistant(moonshotK3(), history(priorTurn(source, { summary: true })));

		expect(wire.reasoning_content).not.toBe(TRACE);
		expect(wire.content).toBe(DEMOTED);
	});

	it.each(["signature", "item id", "native history only", "reparented"] as const)(
		"demotes unconfirmed legacy reasoning stored as %s",
		where => {
			const source: Source = { provider: "openrouter", api: "openrouter", model: "moonshotai/kimi-k3" };
			const summaryItem = { id: "rs_legacy", type: "reasoning", summary: [{ type: "summary_text", text: TRACE }] };
			const prior = priorTurn(source, {
				summary: undefined,
				thinkingSignature: where === "signature" ? JSON.stringify(summaryItem) : undefined,
			});
			if (where === "item id") prior.content[0] = { type: "thinking", thinking: TRACE, itemId: summaryItem.id };
			if (where === "item id" || where === "native history only") {
				prior.providerPayload = { type: "openaiResponsesHistory", items: [summaryItem] };
			}
			const replay = JSON.parse(JSON.stringify(prior)) as AssistantMessage;
			const wire = completionsAssistant(moonshotK3(), history(replay));
			expect(wire.reasoning_content).not.toBe(TRACE);
			expect(wire.content).toBe(DEMOTED);
		},
	);

	it("keeps an errored turn's reasoning as text on a Responses host", async () => {
		const prior = priorTurn(fireworksK3, fieldSignature);
		prior.stopReason = "error";

		const items = await responsesAssistantItems(openRouterK3(), history(prior));

		expect(JSON.stringify(items)).toContain(`"text":${JSON.stringify(THINK)}`);
	});

	it("judges a routed turn by the model that actually served it", () => {
		const devinK3: Source = { provider: "devin", api: "devin-agent", model: "kimi-k3" };
		const servedElsewhere = { ...priorTurn(devinK3), upstreamModel: "MODEL_GOOGLE_GEMINI_3_PRO" };
		const servedByK3 = { ...priorTurn(devinK3), upstreamModel: "kimi-k3" };

		expect(completionsAssistant(moonshotK3(), history(servedElsewhere)).content).toBe(DEMOTED);
		expect(completionsAssistant(moonshotK3(), history(servedByK3)).reasoning_content).toBe(TRACE);
	});

	it.each([
		["deepseek/deepseek-v4.1-flash", true],
		["deepseek/deepseek-v4-flash", false],
	] as const)("carries DeepSeek reasoning from %s only on the same revision", (model, same) => {
		const source: Source = { provider: "openrouter", api: "openrouter", model };
		const wire = completionsAssistant(
			target("openai-completions", "deepseek", "deepseek-v4.1-flash"),
			history(priorTurn(source, fieldSignature)),
		);
		expect(wire.content).toBe(same ? "Patched." : DEMOTED);
		if (same) expect(wire.reasoning_content).toBe(TRACE);
		else expect(wire.reasoning_content).not.toBe(TRACE);
	});

	it("keeps demoting a family that is not declared portable, even with a matching identity", async () => {
		// gpt-5.6-sol and gpt-5.6-terra share class/family/revision; GPT reasoning
		// reaches omp as summaries plus encrypted content, so it is not declared.
		const terra: Source = { provider: "openai-codex", api: "openai-codex-responses", model: "gpt-5.6-terra" };

		const items = await responsesAssistantItems(
			target("openrouter", "openrouter", "openai/gpt-5.6-sol"),
			history(priorTurn(terra)),
		);
		const wire = JSON.stringify(items);

		expect(wire).not.toContain(`"reasoning_text","text":${JSON.stringify(TRACE)}`);
		expect(wire).toContain(`"text":${JSON.stringify(THINK)}`);
	});
});

describe("Responses reasoning provenance is recorded at parse time", () => {
	/** A turn streamed from OpenRouter's Responses wire through the public `stream()` path. */
	async function parseTurn(events: Record<string, unknown>[]): Promise<AssistantMessage> {
		const all = [
			{ type: "response.created", response: { id: "resp_1", status: "in_progress" } },
			{ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
			...events,
			{
				type: "response.output_item.added",
				output_index: 1,
				item: { type: "message", id: "msg_1", role: "assistant", content: [] },
			},
			{ type: "response.output_text.delta", output_index: 1, item_id: "msg_1", content_index: 0, delta: "Patched." },
			{
				type: "response.output_item.done",
				output_index: 1,
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Patched.", annotations: [] }],
				},
			},
			{ type: "response.completed", response: { id: "resp_1", status: "completed" } },
		];
		const fetch = mockFetch(() => sseResponse(all, false));
		return stream(openRouterK3(), { messages: [] }, { apiKey: "test-key", fetch }).result();
	}
	const done = (item: Record<string, unknown>) => ({
		type: "response.output_item.done",
		output_index: 0,
		item: { type: "reasoning", id: "rs_1", ...item },
	});
	const delta = (type: string, text: string) => ({
		type,
		output_index: 0,
		item_id: "rs_1",
		content_index: 0,
		summary_index: 0,
		delta: text,
	});

	it.each([
		[true, true],
		[false, true],
		[true, false],
		[false, false],
	] as const)("records summary=%s provenance with final reasoning text present=%s", async (summary, includesText) => {
		const prior = await parseTurn([
			delta(summary ? "response.reasoning_summary_text.delta" : "response.reasoning_text.delta", TRACE),
			done({
				summary: summary && includesText ? [{ type: "summary_text", text: TRACE }] : [],
				content: !summary && includesText ? [{ type: "reasoning_text", text: TRACE }] : undefined,
			}),
		]);
		expect(prior.content[0]).toMatchObject({ type: "thinking", thinking: TRACE, summary });
		const wire = completionsAssistant(moonshotK3(), history(prior));
		expect(wire.content).toBe(summary ? DEMOTED : "Patched.");
		if (summary) expect(wire.reasoning_content).not.toBe(TRACE);
		else expect(wire.reasoning_content).toBe(TRACE);
	});
});

describe("chat-completions and Devin parsers confirm their reasoning as the trace", () => {
	it("carries a Moonshot reasoning_content turn to OpenRouter", async () => {
		const fetch = mockFetch(() =>
			sseResponse([
				// The fixture host echoes the id it was asked for: an echoing host
				// stays silent under the served-model capture, so the scenario
				// remains genuinely same-model.
				chunk({
					model: "kimi-k3",
					choices: [{ index: 0, delta: { role: "assistant", reasoning_content: TRACE } }],
				}),
				chunk({ model: "kimi-k3", choices: [{ index: 0, delta: { content: "Patched." } }] }),
				chunk({ model: "kimi-k3", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
			]),
		);
		const prior = await stream(moonshotK3(), { messages: [] }, { apiKey: "test-key", fetch }).result();

		expect(prior.content[0]).toMatchObject({ type: "thinking", thinking: TRACE, summary: false });
		const items = await responsesAssistantItems(openRouterK3(), history(prior));
		expect(items[0]).toEqual({ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: TRACE }] });
	});

	it("carries a Devin thinking turn to Moonshot", async () => {
		const authPayload = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" }));
		const frame = (fields: { deltaThinking?: string; deltaText?: string }) => {
			const payload = toBinary(
				GetChatMessageResponseSchema,
				create(GetChatMessageResponseSchema, { messageId: "m1", ...fields }),
			);
			const out = new Uint8Array(5 + payload.length);
			new DataView(out.buffer).setUint32(1, payload.length, false);
			out.set(payload, 5);
			return out;
		};
		const body = new Uint8Array([...frame({ deltaThinking: TRACE }), ...frame({ deltaText: "Patched." })]);
		const fetchImpl = (async (input: string | URL | Request) =>
			new Response(String(input).includes("GetUserJwt") ? authPayload : body)) as typeof fetch;
		const prior = await streamDevin(
			target("devin-agent", "devin", "kimi-k3"),
			{ messages: [{ role: "user", content: "fix the bug", timestamp: 0 }] },
			{ apiKey: "token", fetch: fetchImpl },
		).result();

		expect(prior.content[0]).toMatchObject({ type: "thinking", thinking: TRACE, summary: false });
		expect(completionsAssistant(moonshotK3(), history(prior)).reasoning_content).toBe(TRACE);
	});
});

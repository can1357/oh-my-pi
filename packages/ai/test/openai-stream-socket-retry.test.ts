import { beforeEach, afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { streamAzureOpenAIResponses } from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { sseResponse, deltaChunk, chunk } from "./helpers/tai8";
import { mockFetch } from "./helpers/fetch-mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const SOCKET_CLOSE_MESSAGE =
	"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
const context: Context = {
	messages: [{ role: "user", content: "Say hello", timestamp: 1_000 }],
};

const modelDefaults: Pick<ModelSpec, "id" | "name" | "reasoning" | "input" | "cost" | "contextWindow" | "maxTokens"> = {
	id: "gpt-test",
	name: "GPT test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 16_384,
};

const completionsModel: Model<"openai-completions"> = buildModel({
	...modelDefaults,
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.test/v1",
});

const responsesModel: Model<"openai-responses"> = buildModel({
	...modelDefaults,
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.test/v1",
});

const azureModel: Model<"azure-openai-responses"> = buildModel({
	...modelDefaults,
	api: "azure-openai-responses",
	provider: "azure",
	baseUrl: "https://example.openai.azure.com/openai/v1",
});

const codexModel: Model<"openai-codex-responses"> = buildModel({
	...modelDefaults,
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	preferWebsockets: false,
});

function createSocketCloseResponse(events: unknown[]): Response {
	const bytes = new TextEncoder().encode(`${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`);
	let sentPrefix = false;
	return new Response(
		new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					if (!sentPrefix) {
						sentPrefix = true;
						controller.enqueue(bytes);
						return;
					}
					controller.error(new TypeError(SOCKET_CLOSE_MESSAGE));
				},
			},
			{ highWaterMark: 0 },
		),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

const created = { type: "response.created", response: { id: "resp_test", status: "in_progress" } };
const responseItem = { type: "message", id: "msg_test", role: "assistant" };
const openText = [
	{
		type: "response.output_item.added",
		output_index: 0,
		item: { ...responseItem, status: "in_progress", content: [] },
	},
	{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
];
const textDelta = (delta: string) => ({
	type: "response.output_text.delta",
	output_index: 0,
	item_id: responseItem.id,
	delta,
});

function completedResponsesSse(codex = false): Response {
	const text = "recovered";
	return sseResponse(
		[
			...(codex ? openText : [created, openText[0]]),
			textDelta(text),
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { ...responseItem, status: "completed", content: [{ type: "output_text", text }] },
			},
			{
				type: "response.completed",
				response: {
					id: "resp_test",
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 2,
						total_tokens: 7,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
		],
		false,
	);
}

function completedCompletionsSse(): Response {
	return sseResponse([
		deltaChunk({ content: "recovered" }),
		chunk({
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
		}),
	]);
}

const options = (fetch: FetchImpl) => ({ apiKey: "test-key", fetch, providerRetryWait: async () => {} });
const codex = (fetch: FetchImpl) => streamOpenAICodexResponses(codexModel, context, options(fetch));

beforeEach(() => {
	vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("OpenAI-family mid-stream socket-close retry", () => {
	it.each([
		[
			"Responses",
			(fetch: FetchImpl) => streamOpenAIResponses(responsesModel, context, options(fetch)),
			[created],
			completedResponsesSse,
		],
		[
			"Completions",
			(fetch: FetchImpl) => streamOpenAICompletions(completionsModel, context, options(fetch)),
			[deltaChunk({ role: "assistant" })],
			completedCompletionsSse,
		],
		[
			"Azure",
			(fetch: FetchImpl) =>
				streamAzureOpenAIResponses(azureModel, context, {
					...options(fetch),
					azureBaseUrl: azureModel.baseUrl,
					azureApiVersion: "v1",
				}),
			[created],
			completedResponsesSse,
		],
		["Codex SSE", codex, [created], () => completedResponsesSse(true)],
	] as const)("retries %s before replay-unsafe output", async (_name, stream, prefix, success) => {
		let requests = 0;
		const fetch = mockFetch(() => (++requests === 1 ? createSocketCloseResponse([...prefix]) : success()));
		const result = await stream(fetch).result();
		expect(requests).toBe(2);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("recovered");
	});

	it("retries Codex after opening an empty block without orphaning its start event", async () => {
		let requests = 0;
		const stream = codex(
			mockFetch(() => (++requests === 1 ? createSocketCloseResponse(openText) : completedResponsesSse(true))),
		);
		const events: string[] = [];
		for await (const event of stream) events.push(event.type);
		const result = await stream.result();
		expect(requests).toBe(2);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("recovered");
		expect(events.filter(type => type === "text_start")).toHaveLength(
			events.filter(type => type === "text_end").length,
		);
	});

	it.each([
		["text", "partial"],
		["text", "  \n"],
		["thinking", "deliberating"],
	] as const)("does not retry Codex after emitting %s %j", async (type, delta) => {
		const prefix =
			type === "text"
				? [...openText, textDelta(delta)]
				: [
						{ type: "response.output_item.added", item: { type: "reasoning", id: "rs_partial", summary: [] } },
						{ type: "response.reasoning_text.delta", item_id: "rs_partial", delta },
					];
		let requests = 0;
		const result = await codex(
			mockFetch(() => {
				requests++;
				return createSocketCloseResponse(prefix);
			}),
		).result();
		expect(requests).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.content).toContainEqual(
			expect.objectContaining(type === "text" ? { type, text: delta } : { type, thinking: delta }),
		);
	});
});

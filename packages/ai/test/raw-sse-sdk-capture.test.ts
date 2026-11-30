import { expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AnthropicMessagesClientLike } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import { streamAzureOpenAIResponses } from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Context, Model, RawSseEvent, StreamOptions } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { anthropicSonnet, mockRequest, textEvents } from "./helpers/tai10-anthropic";
import { sse } from "./helpers/tai10-copilot";
import { gpt4oMini } from "./helpers/tai8";
import { testModel, userMessage } from "./helpers/uai7";

const context: Context = { messages: [userMessage("Say hello")] };
const responses = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
const azure = testModel({
	id: "gpt-5-mini",
	api: "azure-openai-responses",
	provider: "azure",
	baseUrl: "https://example.openai.azure.com/openai/v1",
	contextWindow: 400_000,
	maxTokens: 128_000,
});
const text = "Hello";
const responseId = "resp_raw_sse";
const item = { type: "message", id: "msg_raw_sse", role: "assistant" };
const openAIResponsesEvents = [
	{ type: "response.created", response: { id: responseId, status: "in_progress" } },
	{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
	{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
	{ type: "response.output_text.delta", delta: text },
	{
		type: "response.output_item.done",
		item: { ...item, status: "completed", content: [{ type: "output_text", text }] },
	},
	{
		type: "response.completed",
		response: {
			id: responseId,
			status: "completed",
			usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6, input_tokens_details: { cached_tokens: 0 } },
		},
	},
];

type Capture = Pick<StreamOptions, "apiKey" | "fetch" | "onSseEvent">;

function record() {
	const events: RawSseEvent[] = [];
	const onSseEvent = ({ event, data, raw }: RawSseEvent) => {
		events.push({ event, data, raw: [...raw] });
	};
	return { events, onSseEvent };
}

function expectFrame(observed: RawSseEvent, name: string, payload: unknown) {
	expect(observed.event).toBe(name);
	expect(JSON.parse(observed.data)).toEqual(payload);
	expect(observed.raw).toEqual([`event: ${name}`, `data: ${JSON.stringify(payload)}`]);
}

it.each<[string, (options: Capture) => Promise<{ stopReason: string }>]>([
	["Responses", options => streamOpenAIResponses(responses, context, options).result()],
	[
		"Azure Responses",
		options =>
			streamAzureOpenAIResponses(azure, context, {
				...options,
				azureBaseUrl: azure.baseUrl,
				azureApiVersion: "v1",
			}).result(),
	],
])("observes all %s SDK events as SSE frames", async (_name, start) => {
	const { events, onSseEvent } = record();
	let requests = 0;
	const result = await start({
		apiKey: "test-key",
		onSseEvent,
		fetch: async () => {
			requests++;
			const body = openAIResponsesEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		},
	});
	expect(result.stopReason).toBe("stop");
	expect(requests).toBe(1);
	expect(events.map(event => event.event)).toEqual(openAIResponsesEvents.map(event => event.type));
	expectFrame(events[0]!, "response.created", openAIResponsesEvents[0]);
	expect(JSON.parse(events.at(-1)!.data)).toEqual(openAIResponsesEvents.at(-1));
});

it("observes Chat Completions SDK chunks and the unnamed [DONE] sentinel", async () => {
	const { events, onSseEvent } = record();
	const common = { id: "chatcmpl_raw_sse", object: "chat.completion.chunk", created: 0, model: gpt4oMini.id };
	const first = { ...common, choices: [{ index: 0, delta: { content: text } }] };
	const finish = {
		...common,
		choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6, prompt_tokens_details: { cached_tokens: 0 } },
	};
	const result = await streamOpenAICompletions(gpt4oMini, context, {
		apiKey: "test-key",
		onSseEvent,
		fetch: async () => sse([first, finish], true),
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(events.map(event => event.event)).toEqual(["chat.completion.chunk", "chat.completion.chunk", null]);
	expectFrame(events[0]!, "chat.completion.chunk", first);
	expect(events.at(-1)).toEqual({ event: null, data: "[DONE]", raw: ["data: [DONE]"] });
});

it.each(["SDK iterator", "direct SSE"] as const)("observes Anthropic events via %s", async route => {
	const scripted = textEvents(text, "end_turn", "msg_raw_sse");
	const client: AnthropicMessagesClientLike = {
		messages: {
			create: () => (route === "SDK iterator" ? mockRequest(scripted) : { asResponse: async () => sse(scripted) }),
		},
	};
	const { events, onSseEvent } = record();
	const result = await streamAnthropic(anthropicSonnet, context, { client, onSseEvent }).result();
	expect(result.stopReason).toBe("stop");
	expect(events.map(event => event.event)).toEqual(scripted.map(event => String(event.type)));
	expectFrame(events[0]!, "message_start", scripted[0]);
});

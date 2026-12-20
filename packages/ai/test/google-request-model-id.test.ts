import { describe, expect, it } from "bun:test";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { buildInteractionsRequest } from "@oh-my-pi/pi-ai/providers/google-interactions";
import type { Api, AssistantMessageEvent, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

/** Zero-cost reasoning model; `id` doubles as the display name. */
function testModel<TApi extends Api>(
	api: TApi,
	provider: string,
	id: string,
	spec: Partial<ModelSpec<TApi>> = {},
): Model<TApi> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: "",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8_192,
		contextWindow: 200_000,
		reasoning: true,
		...spec,
	} as ModelSpec<TApi>);
}

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

function stopResponse(): Response {
	const event = { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
	return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

async function requestedUrl(requestModelId: string | undefined): Promise<string[]> {
	const urls: string[] = [];
	const fetch: FetchImpl = async input => {
		urls.push(String(input));
		return stopResponse();
	};
	const model = testModel("google-generative-ai", "google", "gemini-2.5-flash", {
		baseUrl: "https://gateway.example/v1beta",
		...(requestModelId ? { requestModelId } : {}),
	});
	const events: AssistantMessageEvent[] = [];
	for await (const event of streamGoogle(model, context, { apiKey: "k", fetch })) events.push(event);
	return urls;
}

describe("Google GenerateContent wire model id", () => {
	it.each([
		{
			name: "the id its endpoint listed",
			requestModelId: "google/gemini-2.5-flash",
			path: "google/gemini-2.5-flash",
		},
		{ name: "its own id when it carries no wire id", requestModelId: undefined, path: "gemini-2.5-flash" },
	])("requests $name", async ({ requestModelId, path }) => {
		expect(await requestedUrl(requestModelId)).toEqual([
			`https://gateway.example/v1beta/models/${path}:streamGenerateContent?alt=sse`,
		]);
	});
});

describe("Google Interactions wire model id", () => {
	it.each([
		{
			name: "the id its endpoint listed",
			requestModelId: "google/gemini-2.5-flash",
			wire: "google/gemini-2.5-flash",
		},
		{ name: "its own id when it carries no wire id", requestModelId: undefined, wire: "gemini-2.5-flash" },
	])("requests $name", ({ requestModelId, wire }) => {
		const model = testModel("google-interactions", "google", "gemini-2.5-flash", {
			baseUrl: "https://gateway.example/v1beta",
			...(requestModelId ? { requestModelId } : {}),
		});
		expect(buildInteractionsRequest(model, context).model).toBe(wire);
	});
});

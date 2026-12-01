import { describe, expect, test } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Api, Context, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { resolveOpenAIRequestSetup } from "../src/providers/openai-shared";
import { withOfficialVendorEndpoints } from "./helpers";

withOfficialVendorEndpoints();

const context: Context = { messages: [{ role: "user", content: "ping", timestamp: 0 }] };

function sse(events: unknown[]): Response {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function model<TApi extends Api>(api: TApi, provider: string, baseUrl: string): Model<TApi> {
	return buildModel({
		id: "test-model",
		name: "Test",
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	} as ModelSpec<TApi>);
}

async function captureStreamHeaders(
	run: (fetch: FetchImpl) => AsyncIterable<{ type: string }>,
	response: Response,
): Promise<{ url: string; userAgent: string | null }> {
	let url = "";
	let userAgent: string | null = null;
	const fetchMock: FetchImpl = async (input, init) => {
		url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		userAgent = new Headers(init?.headers).get("user-agent");
		return response;
	};
	for await (const event of run(fetchMock)) {
		if (event.type === "done" || event.type === "error") break;
	}
	return { url, userAgent };
}

describe("resolveOpenAIRequestSetup headers", () => {
	test.each(["User-Agent", "user-agent"])("does not override a caller-supplied xAI %s header", header => {
		const setup = resolveOpenAIRequestSetup(
			{
				provider: "xai",
				id: "grok-4.6",
				api: "openai-responses",
				reasoning: true,
				baseUrl: "https://api.x.ai/v1",
				headers: { [header]: "custom-xai-client/1.0" },
			},
			{ apiKey: "sk-test", messages: [] },
		);
		expect(new Headers(setup.headers).get("user-agent")).toBe("custom-xai-client/1.0");
		expect(Object.keys(setup.headers).filter(key => key.toLowerCase() === "user-agent")).toEqual([header]);
	});

	test("per-call headers replace differently cased model headers", () => {
		const setup = resolveOpenAIRequestSetup(
			{
				provider: "openai",
				id: "gpt-4o-mini",
				api: "openai-completions",
				reasoning: false,
				baseUrl: "https://api.openai.com/v1",
				headers: { "X-Client-Identity": "model-client" },
			},
			{ apiKey: "sk-test", messages: [], extraHeaders: { "x-client-identity": "request-client" } },
		);
		expect(new Headers(setup.headers).get("x-client-identity")).toBe("request-client");
	});
});

describe("stream User-Agent", () => {
	test.each(["xai", "xai-oauth"])("%s Responses POST sends omp User-Agent", async provider => {
		const captured = await captureStreamHeaders(
			fetch =>
				streamOpenAIResponses(model("openai-responses", provider, "https://api.x.ai/v1"), context, {
					apiKey: "sk-test",
					fetch,
				}),
			sse([
				{ type: "response.output_text.delta", delta: "ok" },
				{
					type: "response.completed",
					response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } },
				},
			]),
		);
		expect(captured.url).toBe("https://api.x.ai/v1/responses");
		expect(captured.userAgent).toBe(USER_AGENT);
		expect(captured.userAgent).toMatch(/^omp\/\d+\.\d+\.\d+$/);
	});

	test("OpenAI Completions POST does not send omp User-Agent", async () => {
		const captured = await captureStreamHeaders(
			fetch =>
				streamOpenAICompletions(model("openai-completions", "openai", "https://api.openai.com/v1"), context, {
					apiKey: "sk-test",
					fetch,
				}),
			sse([{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]),
		);
		expect(captured.url).toBe("https://api.openai.com/v1/chat/completions");
		expect(captured.userAgent).toBeNull();
	});
});

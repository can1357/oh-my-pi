import { describe, expect, test } from "bun:test";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const model = getBundledModel<"openai-responses">("openai-chatgpt", "gpt-6.2-sol");

function completion(): Response {
	const events = [
		{ type: "response.created", response: { id: "resp_1", status: "in_progress" } },
		{ type: "response.output_item.added", item: { type: "message", id: "msg_1", role: "assistant", content: [] } },
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: "ok" },
		{
			type: "response.output_item.done",
			item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
		},
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

describe("ChatGPT subscription Responses transport", () => {
	test("uses the public SSE endpoint and omits unsupported payload fields", async () => {
		let url: string | URL | Request | undefined;
		let init: RequestInit | undefined;
		const fetch: FetchImpl = async (input, requestInit) => {
			url = input;
			init = requestInit;
			return completion();
		};
		const events = streamOpenAIResponses(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
			{
				apiKey: "token",
				fetch,
				headers: { authorization: "Bearer sk-metered" },
				preferWebsockets: true,
				maxTokens: 10,
				temperature: 0.2,
				cacheRetention: "long",
				statefulResponses: true,
				onPayload: payload => ({
					...(payload as Record<string, unknown>),
					previous_response_id: "resp_previous",
					store: true,
					stream: false,
					prompt_cache_retention: "24h",
					prompt_cache_options: { mode: "implicit", ttl: "12h" },
					max_output_tokens: 10,
					temperature: 0.2,
				}),
			},
		);
		await events.result();
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		expect(String(url)).toBe("https://api.openai.com/v1/responses");
		expect(init?.redirect).toBe("error");
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
		expect(body).toMatchObject({ stream: true, store: false });
		for (const field of [
			"previous_response_id",
			"prompt_cache_retention",
			"prompt_cache_options",
			"max_output_tokens",
			"temperature",
		]) {
			expect(body).not.toHaveProperty(field);
		}
	});

	test("rejects legacy backend endpoint before fetch", async () => {
		let called = false;
		const fetch: FetchImpl = async () => {
			called = true;
			return completion();
		};
		const events = streamOpenAIResponses(
			{ ...model, baseUrl: "https://chatgpt.com/backend-api" },
			{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
			{ apiKey: "token", fetch },
		);
		const result = await events.result();
		expect(result.errorMessage).toContain("require https://api.openai.com/v1");
		expect(called).toBe(false);
	});

	test("rejects API transport overrides", () => {
		expect(() =>
			getProviderDefinition("openai-chatgpt")?.prepareModel?.({ ...model, api: "openai-completions" }),
		).toThrow("OpenAI ChatGPT subscription models require the openai-responses API");
	});

	test.each([undefined, "sk-metered"])("does not stream with an absent or metered credential (%s)", async apiKey => {
		let called = false;
		const fetch: FetchImpl = async () => {
			called = true;
			return completion();
		};
		const result = await streamOpenAIResponses(model, { messages: [] }, { apiKey, fetch }).result();
		expect(result.errorMessage).toContain("/login openai-chatgpt");
		expect(called).toBe(false);
	});
});

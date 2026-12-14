import { describe, expect, test } from "bun:test";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { generateHostedImage, generateImage } from "@oh-my-pi/pi-ai/images";
import { createNativeJudge } from "@oh-my-pi/pi-ai/judgment/native";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { rerank } from "@oh-my-pi/pi-ai/rerank";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { downloadVideo, pollVideo, submitVideo } from "@oh-my-pi/pi-ai/video";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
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
					conversation: "conv_previous",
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
			"conversation",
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
			{ ...model, providerType: "openai", baseUrl: "https://chatgpt.com/backend-api" },
			{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
			{ apiKey: "token", fetch },
		);
		const result = await events.result();
		expect(result.errorMessage).toContain("require https://api.openai.com/v1");
		expect(called).toBe(false);
	});

	test("runtime overlays cannot relax the destination or request restrictions", async () => {
		setRuntimeProviderRule("openai-chatgpt", {
			"supports-websockets": true,
			"responses-stateless-only": false,
			"omit-max-output-tokens": false,
			"responses-omit-request-fields": ["temperature"],
		});
		try {
			let called = false;
			const fetch: FetchImpl = async () => {
				called = true;
				return completion();
			};
			const result = await streamOpenAIResponses(
				{ ...model, providerType: "openai", baseUrl: "https://example.invalid/v1" },
				{ messages: [] },
				{ apiKey: "synthetic-token", fetch, preferWebsockets: true },
			).result();
			expect(result.errorMessage).toContain("require https://api.openai.com/v1");
			expect(called).toBe(false);

			let body: Record<string, unknown> | undefined;
			await streamOpenAIResponses(
				model,
				{ messages: [] },
				{
					apiKey: "synthetic-token",
					preferWebsockets: true,
					onPayload: payload => ({
						...(payload as object),
						store: true,
						stream: false,
						previous_response_id: "synthetic",
						max_output_tokens: 10,
						prompt_cache_retention: "24h",
					}),
					fetch: async (_input, init) => {
						body = JSON.parse(String(init?.body));
						return completion();
					},
				},
			).result();
			expect(body).toMatchObject({ store: false, stream: true });
			expect(body).not.toHaveProperty("previous_response_id");
			expect(body).not.toHaveProperty("max_output_tokens");
			expect(body).not.toHaveProperty("prompt_cache_retention");
		} finally {
			setRuntimeProviderRule("openai-chatgpt", undefined);
		}
	});
	test.each(["compaction", "compaction_summary", "compaction_trigger", "context_management"])(
		"rejects hook-injected %s before fetch",
		async type => {
			let called = false;
			const result = await streamOpenAIResponses(
				model,
				{ messages: [] },
				{
					apiKey: "synthetic-token",
					onPayload: payload => ({
						...(payload as object),
						...(type === "context_management"
							? { context_management: [{ type: "compaction", compact_threshold: 100 }] }
							: { input: [{ type }] }),
					}),
					fetch: async () => {
						called = true;
						return completion();
					},
				},
			).result();
			expect(result.errorMessage).toContain("Native compaction");
			expect(called).toBe(false);
		},
	);

	test("rejects saved compaction history before fetch", async () => {
		let called = false;
		const result = await streamOpenAIResponses(
			model,
			{
				messages: [
					{
						role: "user",
						content: "continue",
						timestamp: 0,
						providerPayload: {
							type: "openaiResponsesHistory",
							items: [{ type: "compaction", encrypted_content: "synthetic" }],
						},
					},
				],
			},
			{
				apiKey: "synthetic-token",
				fetch: async () => {
					called = true;
					return completion();
				},
			},
		).result();
		expect(result.errorMessage).toContain("Native compaction");
		expect(called).toBe(false);
	});

	test("permits encrypted reasoning in the final payload", async () => {
		let body: Record<string, unknown> | undefined;
		await streamOpenAIResponses(
			model,
			{ messages: [] },
			{
				apiKey: "synthetic-token",
				onPayload: payload => ({
					...(payload as object),
					input: [{ type: "reasoning", id: "rs_synthetic", summary: [], encrypted_content: "synthetic" }],
				}),
				fetch: async (_input, init) => {
					body = JSON.parse(String(init?.body));
					return completion();
				},
			},
		).result();
		expect(body?.input).toEqual([
			{ type: "reasoning", id: "rs_synthetic", summary: [], encrypted_content: "synthetic" },
		]);
	});

	test("plain Responses deployments retain conversation payloads", async () => {
		const apiModel = getBundledModel<"openai-responses">("openai", "gpt-5.4");
		let body: unknown;
		await streamOpenAIResponses(
			apiModel,
			{ messages: [] },
			{
				apiKey: "sk-api",
				preferWebsockets: false,
				statefulResponses: false,
				onPayload: payload => ({ ...(payload as object), conversation: "conv_existing" }),
				fetch: async (_input, init) => {
					body = JSON.parse(String(init?.body));
					return completion();
				},
			},
		).result();
		expect(body).toMatchObject({ conversation: "conv_existing" });
	});

	test("subscription models cannot promise a bounded output", () => {
		expect(supportsOutputTokenLimit(model)).toBe(false);
		expect(supportsOutputTokenLimit({ ...model, providerType: "openai", omitMaxOutputTokens: false })).toBe(false);
	});

	test("hosted image generation cannot forward the subscription bearer to an overridden endpoint", async () => {
		expect(model.hostedImage).toBeUndefined();
		const carrier = { ...model, providerType: "openai", baseUrl: "https://example.invalid/v1" };
		let sent = false;
		await expect(
			generateHostedImage(
				carrier,
				{ prompt: "image" },
				{
					carrier,
					apiKey: "token",
					fetch: async () => {
						sent = true;
						return completion();
					},
				},
			),
		).rejects.toThrow("Hosted image generation cannot use openai-chatgpt credentials");
		expect(sent).toBe(false);
		await expect(
			generateImage(
				{ ...carrier, api: "openai-images" },
				{ prompt: "image" },
				{
					apiKey: "token",
					fetch: async () => {
						sent = true;
						return completion();
					},
				},
			),
		).rejects.toThrow("Image generation cannot use openai-chatgpt credentials");
		expect(sent).toBe(false);
	});

	test("non-chat dispatch rejects restricted credentials before transport", () => {
		let called = false;
		const options = {
			apiKey: "synthetic",
			fetch: async () => {
				called = true;
				return new Response();
			},
		};
		const carrier = { ...model, providerType: "openai" };
		const calls = [
			() => embed({ ...carrier, api: "openai-embeddings" }, { input: "text", encodingFormat: "float" }, options),
			() => synthesizeSpeech({ ...carrier, api: "openai-speech" }, { text: "text", format: "mp3" }, options),
			() =>
				transcribeAudio(
					{ ...carrier, api: "openai-transcriptions" },
					{
						audio: new Uint8Array(),
						mimeType: "audio/wav",
						responseFormat: "json",
					},
					options,
				),
			() => rerank({ ...carrier, api: "openrouter-rerank" }, { query: "text", documents: [] }, options),
			() => submitVideo({ ...carrier, api: "openrouter-video" }, {}, options),
			() => pollVideo({ ...carrier, api: "openrouter-video" }, "job", options),
			() => downloadVideo({ ...carrier, api: "openrouter-video" }, "job", options),
		];
		for (const call of calls) expect(call).toThrow("cannot use openai-chatgpt credentials");
		expect(called).toBe(false);
	});

	test("native judge rejects restricted credentials before invoking its resolver or transport", () => {
		let resolved = false;
		let sent = false;
		expect(() =>
			createNativeJudge(
				{ ...model, api: "typesafe", providerType: "typesafe", baseUrl: "https://example.invalid" },
				{
					apiKey: () => {
						resolved = true;
						return "token";
					},
					fetch: async () => {
						sent = true;
						return new Response();
					},
				},
			),
		).toThrow("Native judgment cannot use openai-chatgpt credentials");
		expect(resolved).toBe(false);
		expect(sent).toBe(false);
	});

	test("rejects API transport overrides", () => {
		expect(() =>
			getProviderDefinition("openai-chatgpt")?.prepareModel?.({ ...model, api: "openai-completions" }),
		).toThrow("OpenAI ChatGPT subscription models require the openai-responses API");
	});

	test.each([stream, streamSimple])(
		"public stream dispatch rejects gateway transport before sending a request",
		send => {
			const gateway = { ...model, transport: "pi-native" as const };
			const fetch = async () => {
				throw new Error("restricted credential reached a network request");
			};
			expect(() => send(gateway, { messages: [] }, { apiKey: "token", fetch })).toThrow(
				"credentials require direct OpenAI Responses transport",
			);
		},
	);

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

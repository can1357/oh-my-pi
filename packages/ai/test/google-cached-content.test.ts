import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { buildGoogleGenerateContentParams, mapGoogleUsage } from "@oh-my-pi/pi-ai/providers/google-shared";
import { streamGoogleVertex } from "@oh-my-pi/pi-ai/providers/google-vertex";
import { parseRequest as parsePiNativeRequest } from "@oh-my-pi/pi-ai/providers/pi-native-server";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { ApiOptionsMap, AssistantMessageEvent, Context, FetchImpl, Model, Tool } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel } from "./helpers/uai2";

const CACHE_NAME = "cachedContents/caller-owned-corpus-abc";
const VERTEX_CACHE_NAME = "projects/demo-project/locations/us-central1/cachedContents/caller-owned-corpus-abc";

const tool: Tool = {
	name: "lookup",
	description: "Lookup a fact",
	parameters: { type: "object", properties: {}, additionalProperties: false } as never,
};
const cacheOnlyContext: Context = { messages: [{ role: "user", content: "use the cache", timestamp: 1 }] };

const geminiModel = testModel("google-generative-ai", "google", "gemini-2.5-flash", {
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	maxTokens: 32_000,
});
const vertexModel = testModel("google-vertex", "google-vertex", "gemini-2.5-flash", { maxTokens: 32_000 });
const openAiModel = testModel("openai-completions", "openai", "gpt-4.1-mini", {
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
});

function sse(event: unknown, done = false): Response {
	return new Response(`data: ${JSON.stringify(event)}\n\n${done ? "data: [DONE]\n\n" : ""}`, {
		headers: { "content-type": "text/event-stream" },
	});
}

function sseStop(
	usageMetadata: Record<string, number> = { promptTokenCount: 100, candidatesTokenCount: 4, totalTokenCount: 104 },
) {
	return sse({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata });
}

async function drain(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function capturingFetch(response: () => Response = () => sseStop()) {
	const calls: { url: string; body: Record<string, unknown> }[] = [];
	const fetch: FetchImpl = async (input, init) => {
		calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
		return response();
	};
	return { fetch, calls };
}

// Compile-time: cachedContent is on GenerateContent / Vertex options.
type _HasCachedContent = "cachedContent" extends keyof ApiOptionsMap["google-generative-ai"] &
	keyof ApiOptionsMap["google-vertex"]
	? true
	: never;
true satisfies _HasCachedContent;

describe("Google caller-owned cachedContent", () => {
	it.each([
		["Gemini", CACHE_NAME],
		["Vertex", VERTEX_CACHE_NAME],
	] as const)("sets exact cachedContent on the direct %s GenerateContent wire body", async (label, cachedContent) => {
		const { fetch, calls } = capturingFetch();
		await drain(
			label === "Gemini"
				? streamGoogle(geminiModel, cacheOnlyContext, { apiKey: "k", cachedContent, fetch })
				: streamGoogleVertex(vertexModel, cacheOnlyContext, {
						apiKey: "k",
						project: "demo-project",
						location: "us-central1",
						cachedContent,
						fetch,
					}),
		);
		expect(calls).toHaveLength(1);
		const { url, body } = calls[0]!;
		expect(url).toContain(":streamGenerateContent");
		expect(url).not.toMatch(/\/cachedContents(?:\/|$|\?)/);
		expect(body.cachedContent).toBe(cachedContent);
		expect(body.systemInstruction ?? body.tools ?? body.toolConfig).toBeUndefined();
	});

	it.each<[string, Model, string | undefined]>([
		["Gemini", geminiModel, CACHE_NAME],
		["Vertex", vertexModel, VERTEX_CACHE_NAME],
		["non-Google", openAiModel, undefined],
	])("forwards cachedContent through public dispatch to %s: %p", async (_label, model, expected) => {
		const { fetch, calls } = capturingFetch(() =>
			model === openAiModel
				? Response.json({ error: { message: "expected test rejection" } }, { status: 400 })
				: sseStop(),
		);
		await drain(streamSimple(model, cacheOnlyContext, { apiKey: "k", cachedContent: expected ?? CACHE_NAME, fetch }));
		expect(calls).toHaveLength(1);
		expect(calls[0]?.body.cachedContent).toBe(expected);
	});

	it("round-trips cachedContent through the pi-native gateway for Gemini and Vertex", async () => {
		const done = assistantMessage([], {
			api: "google-generative-ai",
			provider: "google",
			model: "gemini-2.5-flash",
			stopReason: "stop",
		});
		const { fetch, calls } = capturingFetch(() => sse({ type: "done", reason: "stop", message: done }, true));
		for (const [model, cachedContent] of [
			[geminiModel, CACHE_NAME],
			[vertexModel, VERTEX_CACHE_NAME],
		] as const) {
			const gateway = { ...model, baseUrl: "http://pi-native-gateway.test", transport: "pi-native" as const };
			await drain(streamSimple(gateway, cacheOnlyContext, { apiKey: "gateway-bearer", cachedContent, fetch }));
		}
		expect(calls.map(call => parsePiNativeRequest(call.body).options.cachedContent)).toEqual([
			CACHE_NAME,
			VERTEX_CACHE_NAME,
		]);
	});

	it("rejects blank cachedContent in the shared builder and in the stream before any fetch", async () => {
		for (const blank of ["", "   ", "\t\n"]) {
			expect(() =>
				buildGoogleGenerateContentParams(geminiModel, cacheOnlyContext, { apiKey: "k", cachedContent: blank }),
			).toThrow(AIError.ValidationError);
		}
		const { fetch, calls } = capturingFetch();
		const events = await drain(
			streamGoogle(geminiModel, cacheOnlyContext, { apiKey: "k", cachedContent: "  ", fetch }),
		);
		expect(calls).toHaveLength(0);
		const error = events.find(e => e.type === "error");
		expect(error?.type === "error" && error.error.errorMessage).toContain("cachedContent must not be blank");
	});

	it("omits cachedContent when the option is unset", () => {
		const context = { ...cacheOnlyContext, systemPrompt: ["stable system instruction"], tools: [tool] };
		expect(
			buildGoogleGenerateContentParams(geminiModel, context, { apiKey: "k" }).config?.cachedContent,
		).toBeUndefined();
	});

	it.each<[Partial<Context>, Record<string, unknown>, string]>([
		[{ systemPrompt: ["stable system instruction"] }, {}, "request-level systemInstruction"],
		[{ tools: [tool] }, {}, "request-level tools"],
		[{ tools: [tool] }, { toolChoice: "none" }, "request-level tools, toolConfig"],
	])("rejects cachedContent combined with %p %p", (context, options, conflict) => {
		expect(() =>
			buildGoogleGenerateContentParams(
				geminiModel,
				{ ...cacheOnlyContext, ...context },
				{ apiKey: "k", cachedContent: CACHE_NAME, ...options },
			),
		).toThrow(`cachedContent cannot be combined with ${conflict}`);
	});

	it("normalizes cachedContentTokenCount into Usage.cacheRead without double-counting input", async () => {
		const usage = {
			promptTokenCount: 100,
			cachedContentTokenCount: 80,
			candidatesTokenCount: 5,
			totalTokenCount: 105,
		};
		const { fetch } = capturingFetch(() => sseStop(usage));
		const result = await streamGoogle(geminiModel, cacheOnlyContext, {
			apiKey: "k",
			cachedContent: CACHE_NAME,
			fetch,
		}).result();
		expect(result.usage).toMatchObject({ input: 20, cacheRead: 80, cacheWrite: 0, output: 5, totalTokens: 105 });
	});
});

describe("mapGoogleUsage", () => {
	it("never reports negative input when promptTokenCount is missing or below the cache count", () => {
		// Seen in the wild: no promptTokenCount and a cache count larger than the prompt implied by the total.
		expect(
			mapGoogleUsage({
				cachedContentTokenCount: 303_104,
				candidatesTokenCount: 35,
				thoughtsTokenCount: 12,
				totalTokenCount: 297_578,
			}),
		).toMatchObject({ input: 0, cacheRead: 297_531, output: 47 });
		expect(
			mapGoogleUsage({ cachedContentTokenCount: 80_000, candidatesTokenCount: 10, totalTokenCount: 100_010 }),
		).toMatchObject({ input: 20_000, cacheRead: 80_000 });
	});
});

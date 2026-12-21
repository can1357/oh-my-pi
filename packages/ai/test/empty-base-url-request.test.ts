/**
 * A model whose `baseUrl` is empty reaches its transport: the registry no longer decides which
 * rows can resolve a root, because provider-specific resolution (an environment variable, a
 * credential's endpoint) happens here. Every transport that still has no root after its own
 * resolution refuses before it sends, instead of building a request on a relative URL: OpenAI
 * chat, the judges, the embedding, speech, rerank, video and transcription runners, and the image
 * runners (`openai-images`, `openrouter-images` and `google-generative-ai`). A hosted image takes
 * its carrier's vendor endpoint when the carrier's root is blank. The Antigravity CLI image route
 * runs the local `agy` binary and has no root.
 */
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { describe, expect, it } from "bun:test";
import { NativeJudge, stream } from "@oh-my-pi/pi-ai";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { ConfigurationError } from "@oh-my-pi/pi-ai/error";
import { rerank } from "@oh-my-pi/pi-ai/rerank";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { generateImage } from "@oh-my-pi/pi-ai/images";
import { downloadVideo, pollVideo, submitVideo } from "@oh-my-pi/pi-ai/video";

// The stubbed fetch reads no key; each transport needs one to build its request.
const placeholderKey = "probe-key";
// The transports retry a 5xx with backoff past a test's deadline; a 400 ends the request at once.
const refusedStatus = 400;

const request = {
	state: "Decide the request.",
	questions: { urgent: { type: "noul", instructions: "Urgent?" } },
} as const;

function rootlessModel(api: Api, provider: string): Model<Api> {
	return buildModel({
		id: `${provider}-rootless`,
		name: `${provider} rootless`,
		api,
		provider,
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
}

describe("a transport with no base URL of its own refuses before it sends", () => {
	it.each(["openai-completions", "openai-responses"] as const)("%s chat throws and sends nothing", async api => {
		const urls: string[] = [];
		const fetch = async (input: string | URL | Request) => {
			urls.push(input instanceof Request ? input.url : String(input));
			return new Response("{}", { status: refusedStatus });
		};
		const result = await stream(
			rootlessModel(api, "rootless-probe"),
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: placeholderKey, fetch },
		).result();
		expect({ urls, error: result.errorMessage }).toEqual({
			urls: [],
			error: "OpenAI request setup did not resolve a base URL",
		});
	});

	it.each([
		{ api: "typesafe", provider: "self-hosted", model: "jev-latest" },
		{ api: "openrouter-decisions", provider: "openrouter", model: "clef" },
		{ api: "workers-ai-systemone", provider: "cloudflare-workers-ai", model: "clef" },
		{ api: "openai-decisions", provider: "openai", model: "gpt-6-luna" },
	] as const)("$api judgment throws and sends nothing", async ({ api, provider, model }) => {
		const urls: string[] = [];
		const judge = new NativeJudge({
			api,
			provider,
			model,
			baseUrl: "",
			apiKey: api === "workers-ai-systemone" ? JSON.stringify({ token: "t", accountId: "a" }) : "probe-key",
			fetch: async url => {
				urls.push(String(url));
				return Response.json({});
			},
		});
		await expect(judge.judge(request)).rejects.toThrow(ConfigurationError);
		await expect(judge.judge(request)).rejects.toThrow("did not resolve a base URL");
		expect(urls).toEqual([]);
	});

	it("a judge whose base URL is only whitespace throws and sends nothing", async () => {
		const urls: string[] = [];
		const judge = new NativeJudge({
			apiKey: "ts-key",
			model: "jev-test",
			baseUrl: "   ",
			fetch: async url => {
				urls.push(String(url));
				return Response.json({});
			},
		});
		await expect(judge.judge(request)).rejects.toThrow(ConfigurationError);
		await expect(judge.judge(request)).rejects.toThrow("did not resolve a base URL");
		expect(urls).toEqual([]);
	});

	type Send = (model: Model<Api>, options: { apiKey: string; fetch: typeof fetch }) => Promise<unknown>;
	it.each([
		{
			api: "openai-embeddings",
			send: ((model, options) => embed(model, { input: ["probe"] } as never, options)) as Send,
		},
		{
			api: "openai-speech",
			send: ((model, options) =>
				synthesizeSpeech(model, { text: "probe", format: "mp3" } as never, options)) as Send,
		},
		{
			api: "xai-tts",
			send: ((model, options) =>
				synthesizeSpeech(model, { text: "probe", format: "mp3" } as never, options)) as Send,
		},
		{
			api: "openrouter-rerank",
			send: ((model, options) => rerank(model, { query: "q", documents: ["d"] }, options)) as Send,
		},
		{
			api: "openrouter-video",
			send: ((model, options) => submitVideo(model, { prompt: "probe" } as never, options)) as Send,
		},
		{
			api: "openrouter-video",
			send: ((model, options) => pollVideo(model, "job-1", options)) as Send,
		},
		{
			api: "openrouter-video",
			send: ((model, options) => downloadVideo(model, "job-1", options)) as Send,
		},
		{
			api: "openai-transcriptions",
			send: ((model, options) =>
				transcribeAudio(
					model,
					{ audio: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", responseFormat: "json" } as never,
					options,
				)) as Send,
		},
		{
			api: "xai-stt",
			send: ((model, options) =>
				transcribeAudio(
					model,
					{ audio: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", responseFormat: "json" } as never,
					options,
				)) as Send,
		},
	] as const)("an $api request throws and sends nothing", async ({ api, send }) => {
		const urls: string[] = [];
		const fetch = (async (input: string | URL | Request) => {
			urls.push(input instanceof Request ? input.url : String(input));
			return new Response("{}", { status: refusedStatus });
		}) as typeof globalThis.fetch;
		for (const baseUrl of ["", "   "]) {
			const model = { ...rootlessModel(api, "rootless-probe"), baseUrl };
			const failure = await send(model, { apiKey: placeholderKey, fetch }).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect({ baseUrl, configuration: failure instanceof ConfigurationError, message: String(failure) }).toEqual({
				baseUrl,
				configuration: true,
				message: expect.stringContaining("did not resolve a base URL"),
			});
		}
		expect(urls).toEqual([]);
	});

	it.each(["openai-images", "openrouter-images"] as const)(
		"an %s request with a whitespace root throws and sends nothing",
		async api => {
			const urls: string[] = [];
			const fetch = (async (input: string | URL | Request) => {
				urls.push(input instanceof Request ? input.url : String(input));
				return new Response("{}", { status: refusedStatus });
			}) as typeof globalThis.fetch;
			const model = { ...rootlessModel(api, "rootless-probe"), baseUrl: "   ", kind: "image" as const };
			const failure = await generateImage(model, { prompt: "probe" }, { apiKey: placeholderKey, fetch }).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect({ configuration: failure instanceof ConfigurationError, message: String(failure), urls }).toEqual({
				configuration: true,
				message: expect.stringContaining("did not resolve a base URL"),
				urls: [],
			});
		},
	);

	it("a hosted image whose carrier root is whitespace uses the carrier's vendor endpoint", async () => {
		// The carrier names the endpoint; a blank one is unset, as everywhere else, so the request
		// takes OpenAI's own root instead of a relative URL.
		const urls: string[] = [];
		const fetch = (async (input: string | URL | Request) => {
			urls.push(input instanceof Request ? input.url : String(input));
			return Response.json({ output: [{ type: "image_generation_call", result: "UklGRgAAAABXRUJQ" }] });
		}) as typeof globalThis.fetch;
		const carrier = { ...rootlessModel("openai-responses", "openai"), id: "gpt-6-luna", baseUrl: "   " };
		const image = { ...rootlessModel("openai-responses", "openai"), id: "gpt-image-2", kind: "image" as const };
		const result = await generateImage(image, { prompt: "probe" }, { apiKey: placeholderKey, carrier, fetch });
		expect({ images: result.images.length, urls }).toEqual({
			images: 1,
			urls: ["https://api.openai.com/v1/responses"],
		});
	});

	it("a judge with no configured base URL still uses the TypeSafe endpoint", async () => {
		const urls: string[] = [];
		const judge = new NativeJudge({
			apiKey: "ts-key",
			model: "jev-test",
			fetch: async url => {
				urls.push(String(url));
				return Response.json({
					model: "jev-test",
					answers: { urgent: { type: "noul", noul: 0.5 } },
					usage: { input_tokens: 1, output_tokens: 0 },
				});
			},
		});
		await judge.judge(request);
		expect(urls).toEqual(["https://api.typesafe.ai/v1/systemone"]);
	});

	it.each([
		{ api: "stencil-systemone", provider: "stencil" },
		{ api: "subq-systemone", provider: "subq" },
	] as const)("a $api judge with a blank base URL reaches its wire's own vendor root", async ({ api, provider }) => {
		// Each of these wires names its vendor root for a blank one, so the request is absolute and is sent.
		const urls: string[] = [];
		const judge = new NativeJudge({
			api,
			provider,
			model: "jev-test",
			baseUrl: "",
			apiKey: "probe-key",
			fetch: async url => {
				urls.push(String(url));
				return new Response("{}", { status: refusedStatus });
			},
		});
		await judge.judge(request).catch(() => undefined);
		expect(urls.length).toBeGreaterThan(0);
		expect(urls.every(url => url.startsWith("https://"))).toBe(true);
	});
});

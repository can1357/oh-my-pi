import { describe, expect, it } from "bun:test";
import { embedOpenAI } from "@oh-my-pi/pi-ai/embeddings/openai-embeddings";
import { streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import { synthesizeOpenAiSpeech } from "@oh-my-pi/pi-ai/speech/openai-speech";
import { transcribeOpenAI } from "@oh-my-pi/pi-ai/transcription/openai-transcriptions";
import { transcribeXai } from "@oh-my-pi/pi-ai/transcription/xai-stt";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

/** Zero-cost model; `id` doubles as the display name. */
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

/** The `model` field each request sent, read from its JSON or multipart body. */
async function sentModel(send: (fetch: FetchImpl) => Promise<unknown>, response: () => Response): Promise<unknown> {
	const sent: unknown[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		const body = init?.body;
		sent.push(body instanceof FormData ? body.get("model") : JSON.parse(String(body)).model);
		return response();
	};
	await send(fetch).catch(() => undefined);
	return sent[0];
}

const audio = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } });
const transcript = () => Response.json({ text: "ok", duration: 1 });
const vectors = () => Response.json({ data: [{ index: 0, embedding: [0.1] }], model: "m" });
const clip = { audio: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", responseFormat: "json" as const };

describe("media requests send the wire model id", () => {
	const tts = "Qwen/Qwen3-TTS";
	it.each([
		{ name: "the id its endpoint listed", requestModelId: `deepinfra/${tts}`, wire: `deepinfra/${tts}` },
		{ name: "its own id when it carries no wire id", requestModelId: undefined, wire: tts },
	])("speech sends $name", async ({ requestModelId, wire }) => {
		const model = testModel("openai-speech", "deepinfra", tts, {
			baseUrl: "https://gateway.example/v1",
			...(requestModelId ? { requestModelId } : {}),
		});
		const request = { text: "hi", format: "mp3" as const };
		const send = (fetch: FetchImpl) => synthesizeOpenAiSpeech(model, request, { apiKey: "k", fetch });
		expect(await sentModel(send, audio)).toBe(wire);
	});

	it.each([
		{ provider: "openai", api: "openai-transcriptions", transcribe: transcribeOpenAI },
		{ provider: "xai", api: "xai-stt", transcribe: transcribeXai },
	])("$provider transcription sends the id its endpoint listed", async ({ provider, api, transcribe }) => {
		const model = testModel(api as Api, provider, "whisper-1", {
			baseUrl: "https://gateway.example/v1",
			requestModelId: `${provider}/whisper-1`,
		});
		const send = (fetch: FetchImpl) => transcribe(model as never, clip as never, { apiKey: "k", fetch });
		expect(await sentModel(send, transcript)).toBe(`${provider}/whisper-1`);
	});

	it.each([
		{
			name: "the id its endpoint listed",
			requestModelId: "openai/text-embedding-3-small",
			wire: "openai/text-embedding-3-small",
		},
		{ name: "its own id when it carries no wire id", requestModelId: undefined, wire: "text-embedding-3-small" },
	])("embeddings send $name", async ({ requestModelId, wire }) => {
		const model = testModel("openai-embeddings", "openai", "text-embedding-3-small", {
			baseUrl: "https://gateway.example/v1",
			...(requestModelId ? { requestModelId } : {}),
		});
		const request = { input: "hi", encodingFormat: "float" as const };
		const send = (fetch: FetchImpl) => embedOpenAI(model as never, request, { apiKey: "k", fetch });
		expect(await sentModel(send, vectors)).toBe(wire);
	});

	it.each([
		{
			name: "the id its endpoint listed",
			requestModelId: "ollama-cloud/gpt-oss:120b",
			wire: "ollama-cloud/gpt-oss:120b",
		},
		{ name: "its own id when it carries no wire id", requestModelId: undefined, wire: "gpt-oss:120b" },
	])("Ollama chat sends $name", async ({ requestModelId, wire }) => {
		const model = testModel("ollama-chat", "ollama-cloud", "gpt-oss:120b", {
			baseUrl: "https://gateway.example",
			...(requestModelId ? { requestModelId } : {}),
		});
		const sent: unknown[] = [];
		const controller = new AbortController();
		const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };
		await streamOllama(model, context, {
			apiKey: "k",
			signal: controller.signal,
			// The payload is read and the request aborted before it is sent.
			onPayload: payload => {
				sent.push(payload && typeof payload === "object" && "model" in payload ? payload.model : undefined);
				controller.abort();
				return undefined;
			},
			fetch: async () => Response.json({ error: "the request was not aborted" }, { status: 400 }),
		}).result();
		expect(sent).toEqual([wire]);
	});
});

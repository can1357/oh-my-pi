import { describe, expect, it } from "bun:test";
import { synthesizeOpenAiSpeech } from "@oh-my-pi/pi-ai/speech/openai-speech";
import { transcribeOpenAI } from "@oh-my-pi/pi-ai/transcription/openai-transcriptions";
import { transcribeXai } from "@oh-my-pi/pi-ai/transcription/xai-stt";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { testModel } from "./helpers/uai2";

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
		const model = testModel(api as never, provider, "whisper-1", {
			baseUrl: "https://gateway.example/v1",
			requestModelId: `${provider}/whisper-1`,
		});
		const send = (fetch: FetchImpl) => transcribe(model as never, clip as never, { apiKey: "k", fetch });
		expect(await sentModel(send, transcript)).toBe(`${provider}/whisper-1`);
	});
});

import { describe, expect, it } from "bun:test";
import { ValidationError } from "../src/error";
import { synthesizeSpeech } from "../src/speech";
import { DEFAULT_MOSS_VOICE_ID } from "../src/speech/moss-tts";
import { captureFetch, modelFixture } from "./helpers/uai9";

const model = modelFixture({
	api: "moss-tts",
	provider: "moss",
	kind: "tts",
	id: "moss-tts-2.0-pro-preview",
	baseUrl: "https://moss.example.test/v1",
});

describe("MOSS speech", () => {
	it("requests raw audio with a voice ID and a full language name instead of an ISO tag", async () => {
		const { fetch, requests } = captureFetch(() => new Response(new Uint8Array([0, 255, 1, 128])));
		const result = await synthesizeSpeech(
			{ ...model, voice: "configured-voice" },
			{ text: "你好。[pause 0.8s]欢迎。", language: "zh-Hans-CN", voice: "chosen-voice", format: "pcm" },
			{ apiKey: "test-key", fetch },
		);
		expect(requests[0].url).toBe("https://moss.example.test/v1/audio/speech");
		expect(requests[0].body).toEqual({
			model: model.id,
			input: "你好。[pause 0.8s]欢迎。",
			voice_id: "chosen-voice",
			language: "Chinese",
			response_format: "pcm",
			delivery_method: "audio",
		});
		expect(result.audio).toEqual(new Uint8Array([0, 255, 1, 128]));
	});

	it("supplies the required public voice but omits the auto language sentinel", async () => {
		const { fetch, requests } = captureFetch(() => new Response("ID3"));
		await synthesizeSpeech(model, { text: "Hello", language: "auto", format: "mp3" }, { apiKey: "test-key", fetch });
		expect(requests[0].body).toMatchObject({ voice_id: DEFAULT_MOSS_VOICE_ID });
		expect(requests[0].body).not.toHaveProperty("language");
	});

	it.each([
		["日本語", "Japanese"],
		["中文", "Chinese"],
		["japanese", "Japanese"],
		["fa", "Farsi"],
		["es-ES", "Spanish (Spain)"],
		["Portuguese", "Portuguese (Portugal)"],
	])("sends %s using the provider's spelling %s", async (language, expected) => {
		const { fetch, requests } = captureFetch(() => new Response("ID3"));
		await synthesizeSpeech(model, { text: "Hello", language, format: "mp3" }, { apiKey: "test-key", fetch });
		expect(requests[0].body).toMatchObject({ language: expected });
	});

	it("rejects unsupported controls before sending a billable request", async () => {
		const { fetch, requests } = captureFetch(() => new Response("ID3"));
		const controls = [{ speed: 1.2 }, { sampleRate: 24_000 }, { bitRate: 128_000 }, { instructions: "Softly" }];
		for (const control of controls) {
			await expect(
				synthesizeSpeech(model, { text: "Hello", format: "mp3", ...control }, { apiKey: "test-key", fetch }),
			).rejects.toBeInstanceOf(ValidationError);
		}
		expect(requests).toHaveLength(0);
	});
});

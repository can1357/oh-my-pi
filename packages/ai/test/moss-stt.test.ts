import { describe, expect, it } from "bun:test";
import { ValidationError } from "../src/error";
import { transcribeAudio, type TranscriptionRequest } from "../src/transcription";
import { captureFetch, modelFixture } from "./helpers/uai9";

const model = modelFixture({
	api: "moss-stt",
	provider: "moss",
	kind: "stt",
	id: "moss-transcribe-diarize-pro",
	baseUrl: "https://moss.example.test/v1/",
});
const request: TranscriptionRequest = {
	audio: new Uint8Array([1, 2, 3]),
	fileName: "meeting.wav",
	mimeType: "audio/wav",
	responseFormat: "json",
};

describe("MOSS transcription", () => {
	it("uses synchronous JSON for verbose output and preserves absolute word times, speakers and billed seconds", async () => {
		const keyterms = ["MOSS", "𠀀".repeat(30)];
		const { fetch, requests } = captureFetch(() =>
			Response.json({
				text: "你好 MOSS",
				duration: 5.2,
				recording_language: { code: "zh", chinese_variety: { kind: "mandarin" } },
				segments: [
					{ id: "seg_001", speaker: "S01", start: 0, end: 1, text: "你好" },
					{
						id: "seg_002",
						speaker: "S02",
						start: 3,
						end: 5,
						text: "MOSS",
						words: [{ text: "MOSS", start: 3.1, end: 4.9 }],
					},
				],
				usage: { seconds: 6, input_audio_seconds: 5.2, prompt_tokens: 36, completion_tokens: 8, total_tokens: 44 },
			}),
		);
		const result = await transcribeAudio(
			model,
			{ ...request, responseFormat: "verbose_json", timestampGranularities: ["word"], diarize: true, keyterms },
			{ apiKey: "test-key", fetch },
		);
		const { url, body } = requests[0];
		expect(url).toBe("https://moss.example.test/v1/audio/transcriptions");
		if (!(body instanceof FormData)) throw new Error("Expected a multipart transcription");
		expect(body.get("model")).toBe(model.id);
		expect(body.get("response_format")).toBe("json");
		expect(body.get("detect_language")).toBe("true");
		expect(body.get("word_timestamps")).toBe("true");
		expect(body.get("diarize")).toBe("true");
		expect(body.get("keyterms")).toBe(JSON.stringify(keyterms));
		const file = body.get("file");
		if (!(file instanceof File)) throw new Error("Expected an audio upload");
		expect(file.name).toBe("meeting.wav");
		expect(request.audio).toEqual(await file.bytes());
		expect(result).toMatchObject({
			language: "zh",
			duration: 5.2,
			seconds: 6,
			usage: { input: 36, output: 8, totalTokens: 44 },
		});
		expect(result.segments?.[1]).toEqual({ id: "seg_002", speaker: "S02", start: 3, end: 5, text: "MOSS" });
		expect(result.words).toEqual([{ word: "MOSS", start: 3.1, end: 4.9, speaker: "S02" }]);
	});

	it("keeps the input duration without inferring billed seconds", async () => {
		const { fetch } = captureFetch(() => Response.json({ text: "Hello", usage: { input_audio_seconds: 2.88 } }));
		const result = await transcribeAudio(model, request, { apiKey: "test-key", fetch });
		expect(result.duration).toBe(2.88);
		expect(result.seconds).toBeUndefined();
	});

	it("ignores the dictation language hint and reports the detected language", async () => {
		const { fetch, requests } = captureFetch(() =>
			Response.json({ text: "你好", recording_language: { code: "zh" } }),
		);
		const result = await transcribeAudio(model, { ...request, language: "en" }, { apiKey: "test-key", fetch });
		const { body } = requests[0];
		if (!(body instanceof FormData)) throw new Error("Expected a multipart transcription");
		expect(body.has("language")).toBe(false);
		expect(body.get("detect_language")).toBe("true");
		expect(result.language).toBe("zh");
	});

	it("gets segment times without enabling diarization or exposing unrequested words", async () => {
		const { fetch, requests } = captureFetch(() =>
			Response.json({
				text: "Hi",
				segments: [{ text: "Hi", start: 0, end: 1, words: [{ text: "Hi", start: 0, end: 0.8 }] }],
			}),
		);
		const result = await transcribeAudio(
			model,
			{ ...request, timestampGranularities: ["segment"], diarize: false },
			{ apiKey: "test-key", fetch },
		);
		const { body } = requests[0];
		if (!(body instanceof FormData)) throw new Error("Expected a multipart transcription");
		expect(body.get("word_timestamps")).toBe("true");
		expect(body.get("diarize")).toBe("false");
		expect(result.segments).toEqual([{ text: "Hi", start: 0, end: 1 }]);
		expect(result.words).toBeUndefined();
	});

	it("rejects an HTTP 200 error even alongside a plausible transcript", async () => {
		const { fetch } = captureFetch(() =>
			Response.json({ text: "partial", error: { code: "invalid_field_value", message: "Invalid keyterms" } }),
		);
		await expect(transcribeAudio(model, request, { apiKey: "test-key", fetch })).rejects.toThrow("Invalid keyterms");
	});

	it("rejects unsupported hints and invalid keyterms before uploading audio", async () => {
		const { fetch, requests } = captureFetch(() => Response.json({ text: "" }));
		for (const fields of [
			{ prompt: "MOSS" },
			{ temperature: 0 },
			{ keyterms: [" \t"] },
			{ keyterms: ["𠀀".repeat(31)] },
			{ keyterms: Array.from({ length: 21 }, (_, i) => String(i)) },
		]) {
			await expect(
				transcribeAudio(model, { ...request, ...fields }, { apiKey: "test-key", fetch }),
			).rejects.toBeInstanceOf(ValidationError);
		}
		expect(requests).toHaveLength(0);
	});
});

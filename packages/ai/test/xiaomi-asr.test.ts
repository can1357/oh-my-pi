import { describe, expect, it, vi } from "bun:test";
import { ProviderResponseError, ValidationError } from "@oh-my-pi/pi-ai/error";
import { TranscriptionApiError, type TranscriptionRequest, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const MODEL = getBundledModel("xiaomi", "mimo-v2.5-asr");
const AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03, 0x04]);

function reply(text: string): string {
	return JSON.stringify({
		choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }],
		usage: {
			prompt_tokens: 136,
			completion_tokens: 15,
			total_tokens: 160,
			seconds: 4.25,
			prompt_tokens_details: { cached_tokens: 109 },
		},
	});
}

async function transcribe(request: TranscriptionRequest, body: string | (() => Response), apiKey = "secret") {
	let sent: Record<string, unknown> | undefined;
	let url = "";
	const result = await transcribeAudio(MODEL, request, {
		apiKey,
		fetch: async (input, init) => {
			url = String(input);
			sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return typeof body === "string"
				? new Response(body, { headers: { "Content-Type": "application/json" } })
				: body();
		},
	});
	return { result, sent, url };
}

describe("xiaomi-asr", () => {
	it("posts the audio as a base64 data URL, maps the language, and reads the transcript", async () => {
		const { result, sent, url } = await transcribe(
			{ audio: AUDIO, mimeType: "audio/wav", language: "zh-CN", responseFormat: "json" },
			reply("你好，世界。"),
		);
		expect(url).toBe("https://api.xiaomimimo.com/v1/chat/completions");
		expect(sent).toEqual({
			model: "mimo-v2.5-asr",
			messages: [
				{
					role: "user",
					content: [
						{
							type: "input_audio",
							input_audio: { data: `data:audio/wav;base64,${AUDIO.toBase64()}` },
						},
					],
				},
			],
			asr_options: { language: "zh" },
		});
		expect(result.text).toBe("你好，世界。");
		expect(result.seconds).toBe(4.25);
		// Xiaomi's reported total wins over the sum of the accounting buckets.
		expect(result.usage).toMatchObject({ input: 27, output: 15, cacheRead: 109, totalTokens: 160 });
	});

	it("normalizes mp3 MIME types and leaves unsupported languages to auto-detection", async () => {
		const { sent, result } = await transcribe(
			{ audio: AUDIO, mimeType: "audio/mp3", language: "de", responseFormat: "json" },
			reply("Hallo."),
		);
		expect(sent).toEqual({
			model: "mimo-v2.5-asr",
			messages: [
				{
					role: "user",
					content: [
						{
							type: "input_audio",
							input_audio: { data: `data:audio/mpeg;base64,${AUDIO.toBase64()}` },
						},
					],
				},
			],
		});
		expect(result.text).toBe("Hallo.");
	});

	it("sends Token Plan keys to their regional host", async () => {
		const { url } = await transcribe(
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			reply("Hi."),
			"tp-0123456789abcdef",
		);
		expect(url).toBe("https://token-plan-sgp.xiaomimimo.com/v1/chat/completions");
	});

	it("accepts Blob audio without copying it for the size check", async () => {
		const file = new File([AUDIO], "clip.wav", { type: "audio/wav" });
		const { sent, result } = await transcribe(
			{ audio: file, mimeType: "audio/wav", responseFormat: "json" },
			reply("Hi."),
		);
		expect(result.text).toBe("Hi.");
		expect(sent).toMatchObject({
			messages: [{ content: [{ input_audio: { data: `data:audio/wav;base64,${AUDIO.toBase64()}` } }] }],
		});
	});

	it("maps a non-2xx OpenAI envelope onto the reported status", async () => {
		const error = await transcribe({ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" }, () =>
			Response.json(
				{ error: { code: "402", message: "Insufficient account balance", type: "insufficient_balance" } },
				{ status: 402 },
			),
		).catch(caught => caught);
		expect(error).toBeInstanceOf(TranscriptionApiError);
		expect(error.status).toBe(402);
		expect(error.message).toContain("Insufficient account balance");
	});

	it("rejects a truncated reply instead of returning partial text", async () => {
		const error = await transcribe(
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "partial" } }] }),
		).catch(caught => caught);
		expect(error).toBeInstanceOf(ProviderResponseError);
		expect(error.message).toContain("truncated");
	});

	it("rejects malformed replies: an error body, a non-array choices, and no message content", async () => {
		const bodyError = await transcribe(
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			JSON.stringify({ error: { message: "bad audio" } }),
		).catch(caught => caught);
		expect(bodyError).toBeInstanceOf(ProviderResponseError);

		const shapes = await transcribe(
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			JSON.stringify({ choices: { "0": { message: { content: "ok" } } } }),
		).catch(caught => caught);
		expect(shapes).toBeInstanceOf(ProviderResponseError);
		expect(shapes.message).toContain("choices is not an array");

		const missing = await transcribe(
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			JSON.stringify({ choices: [{ message: { role: "assistant" } }] }),
		).catch(caught => caught);
		expect(missing).toBeInstanceOf(ProviderResponseError);
		expect(missing.message).toContain("no message content");
	});

	const rejected: { name: string; request: TranscriptionRequest }[] = [
		{ name: "an unsupported MIME type", request: { audio: AUDIO, mimeType: "audio/webm", responseFormat: "json" } },
		{
			name: "a verbose response format",
			request: { audio: AUDIO, mimeType: "audio/wav", responseFormat: "verbose_json" },
		},
		{ name: "a prompt", request: { audio: AUDIO, mimeType: "audio/wav", responseFormat: "json", prompt: "Names" } },
		{
			name: "a temperature",
			request: { audio: AUDIO, mimeType: "audio/wav", responseFormat: "json", temperature: 0.2 },
		},
		{
			name: "timestamp granularities",
			request: {
				audio: AUDIO,
				mimeType: "audio/wav",
				responseFormat: "json",
				timestampGranularities: ["word"],
			},
		},
		{
			name: "over-limit audio",
			request: { audio: new Uint8Array(7_864_321), mimeType: "audio/wav", responseFormat: "json" },
		},
	];
	it.each(rejected)("rejects $name before dispatch", async ({ request }) => {
		const error = await transcribeAudio(MODEL, request, {
			apiKey: "secret",
			fetch: () => Promise.reject(new Error("dispatched")),
		}).catch(caught => caught);
		expect(error).toBeInstanceOf(ValidationError);
	});

	it("checks an oversized Blob's size before reading it", async () => {
		const blob = new File([AUDIO], "clip.wav", { type: "audio/wav" });
		Object.defineProperty(blob, "size", { value: 8_000_000 });
		const copy = vi.spyOn(blob, "arrayBuffer");
		const error = await transcribeAudio(
			MODEL,
			{ audio: blob, mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "secret", fetch: () => Promise.reject(new Error("dispatched")) },
		).catch(caught => caught);
		expect(error).toBeInstanceOf(ValidationError);
		expect(copy).not.toHaveBeenCalled();
	});
});

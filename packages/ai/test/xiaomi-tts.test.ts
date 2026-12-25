import { describe, expect, it } from "bun:test";
import { ValidationError } from "@oh-my-pi/pi-ai/error";
import { SpeechApiError, type SpeechRequest, synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const MODEL = getBundledModel("xiaomi", "mimo-v2.5-tts");
const AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46]);

function reply(message: Record<string, unknown>): string {
	return JSON.stringify({
		choices: [{ message: { role: "assistant", content: "", ...message } }],
		usage: {
			prompt_tokens: 136,
			completion_tokens: 15,
			total_tokens: 151,
			prompt_tokens_details: { cached_tokens: 109 },
		},
	});
}

async function synthesize(request: SpeechRequest, body: string) {
	let sent: Record<string, unknown> | undefined;
	let url = "";
	const result = await synthesizeSpeech(MODEL, request, {
		apiKey: "secret",
		fetch: async (input, init) => {
			url = String(input);
			sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response(body, { headers: { "Content-Type": "application/json" } });
		},
	});
	return { result, sent, url };
}

describe("xiaomi-tts", () => {
	it("speaks the assistant message, instructions as a user message, and decodes the base64 reply", async () => {
		const { result, sent, url } = await synthesize(
			{ text: "Hello", instructions: "Calmly", voice: "冰糖", format: "wav" },
			reply({ audio: { data: AUDIO.toBase64() } }),
		);
		expect(url).toBe("https://api.xiaomimimo.com/v1/chat/completions");
		expect(sent).toEqual({
			model: "mimo-v2.5-tts",
			messages: [
				{ role: "user", content: "Calmly" },
				{ role: "assistant", content: "Hello" },
			],
			audio: { format: "wav", voice: "冰糖" },
		});
		expect(result.audio).toEqual(AUDIO);
		expect(result.mimeType).toBe("audio/wav");
		expect(result.usage).toMatchObject({ input: 27, output: 15, cacheRead: 109, totalTokens: 151 });
	});

	it("maps a 2xx JSON error body onto the status it reports", async () => {
		const error = await synthesize(
			{ text: "Hello", format: "wav" },
			JSON.stringify({ error: { code: "400", message: "Param Incorrect" } }),
		).catch(caught => caught);
		expect(error).toBeInstanceOf(SpeechApiError);
		expect(error.status).toBe(400);
	});

	it("rejects a reply without audio as a 502", async () => {
		const error = await synthesize({ text: "Hello", format: "wav" }, reply({ content: "hi" })).catch(
			caught => caught,
		);
		expect(error).toBeInstanceOf(SpeechApiError);
		expect(error.status).toBe(502);
	});

	it("rejects options the wire cannot carry before dispatch", async () => {
		const error = await synthesizeSpeech(
			MODEL,
			{ text: "Hello", format: "wav", speed: 1.2 },
			{ apiKey: "secret", fetch: () => Promise.reject(new Error("dispatched")) },
		).catch(caught => caught);
		expect(error).toBeInstanceOf(ValidationError);
	});
});

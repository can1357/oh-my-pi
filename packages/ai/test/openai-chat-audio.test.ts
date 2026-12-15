import { describe, expect, it } from "bun:test";
import { ProviderHttpError, ValidationError } from "@oh-my-pi/pi-ai/error";
import { SpeechApiError, synthesizeSpeech, type SpeechRequest, type SpeechResult } from "@oh-my-pi/pi-ai/speech";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const MODEL = buildModel({
	id: "mimo-v2.5-tts",
	name: "MiMo V2.5 TTS",
	api: "openai-chat-audio",
	provider: "xiaomi",
	baseUrl: "https://api.xiaomimimo.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: null,
	maxTokens: null,
});

const AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x01, 0x02, 0x03]);

interface Captured {
	url: string;
	authorization: string | null;
	body: Record<string, unknown>;
}

function chatReply(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		id: "chatcmpl-1",
		object: "chat.completion",
		model: "mimo-v2.5-tts",
		choices: [
			{
				index: 0,
				finish_reason: "stop",
				message: { role: "assistant", content: "", audio: { data: Buffer.from(AUDIO).toString("base64") } },
			},
		],
		usage: {
			prompt_tokens: 136,
			completion_tokens: 15,
			total_tokens: 151,
			prompt_tokens_details: { cached_tokens: 109 },
		},
		...overrides,
	});
}

async function synthesize(
	request: SpeechRequest,
	reply: string = chatReply(),
	status = 200,
): Promise<{ result: SpeechResult; captured: Captured }> {
	let captured: Captured | undefined;
	const result = await synthesizeSpeech(MODEL, request, {
		apiKey: "secret",
		fetch: async (input, init) => {
			const headers = new Headers(init?.headers);
			captured = {
				url: String(input),
				authorization: headers.get("Authorization"),
				body: JSON.parse(String(init?.body)) as Record<string, unknown>,
			};
			return new Response(reply, { status, headers: { "Content-Type": "application/json" } });
		},
	});
	if (!captured) throw new Error("upstream was not called");
	return { result, captured };
}

describe("openai-chat-audio transport", () => {
	it("posts a chat completion with the audio output object and decodes the reply", async () => {
		const { result, captured } = await synthesize({
			text: "Hello from MiMo",
			voice: "冰糖",
			instructions: "Read calmly",
			format: "wav",
		});
		expect(captured.url).toBe("https://api.xiaomimimo.com/v1/chat/completions");
		expect(captured.authorization).toBe("Bearer secret");
		expect(captured.body).toMatchObject({
			model: "mimo-v2.5-tts",
			messages: [
				{ role: "user", content: "Read calmly" },
				{ role: "assistant", content: "Hello from MiMo" },
			],
			audio: { format: "wav", voice: "冰糖" },
		});
		expect(result.audio).toEqual(AUDIO);
		expect(result.mimeType).toBe("audio/wav");
		expect(result.usage).toMatchObject({ input: 27, output: 15, cacheRead: 109, totalTokens: 151 });
	});

	it("speaks assistant-message text without style instructions", async () => {
		const { captured } = await synthesize({ text: "Plain read", format: "wav" });
		expect(captured.body.messages).toEqual([{ role: "assistant", content: "Plain read" }]);
		expect(captured.body.audio).toEqual({ format: "wav" });
	});

	it("rejects a chat reply that carries no audio", async () => {
		const reply = JSON.stringify({ choices: [{ message: { role: "assistant", content: "hi" } }] });
		const error = await synthesize({ text: "Hello", format: "wav" }, reply).catch(caught => caught);
		expect(error).toBeInstanceOf(SpeechApiError);
		expect(error).toBeInstanceOf(ProviderHttpError);
		expect(error.status).toBe(502);
	});

	it("maps a 2xx JSON error body onto the status it reports", async () => {
		const reply = JSON.stringify({ error: { code: "400", message: "Param Incorrect" } });
		const error = await synthesize({ text: "Hello", format: "wav" }, reply).catch(caught => caught);
		expect(error).toBeInstanceOf(SpeechApiError);
		expect(error.status).toBe(400);
		expect(error.message).toContain("Param Incorrect");
	});

	it("surfaces a non-2xx upstream failure with its status and detail", async () => {
		const reply = JSON.stringify({ error: { message: "Unsupported audio format: opus" } });
		const error = await synthesize({ text: "Hello", format: "wav" }, reply, 400).catch(caught => caught);
		expect(error).toBeInstanceOf(SpeechApiError);
		expect(error.status).toBe(400);
		expect(error.message).toContain("Unsupported audio format: opus");
	});

	const rejectedRequests: { name: string; request: SpeechRequest }[] = [
		{ name: "an unsupported output format", request: { text: "Hello", format: "opus" } },
		{ name: "a sampleRate the wire cannot carry", request: { text: "Hello", format: "wav", sampleRate: 24_000 } },
		{ name: "a bitRate the wire cannot carry", request: { text: "Hello", format: "wav", bitRate: 128_000 } },
		{ name: "a speed the wire cannot carry", request: { text: "Hello", format: "wav", speed: 1.2 } },
	];
	it.each(rejectedRequests)("rejects $name before dispatch", async ({ request }) => {
		let called = false;
		const error = await synthesizeSpeech(MODEL, request, {
			apiKey: "secret",
			fetch: async () => {
				called = true;
				return new Response(chatReply());
			},
		}).catch(caught => caught);
		expect(error).toBeInstanceOf(ValidationError);
		expect(called).toBe(false);
	});
});

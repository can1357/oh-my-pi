import { describe, expect, it } from "bun:test";
import { ProviderResponseError, ValidationError } from "@oh-my-pi/pi-ai/error";
import { isTranscriptionApi, TranscriptionApiError, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46, 5, 6, 7, 8]);

interface CapturedBody {
	model: string;
	messages: { role: string; content: unknown }[];
	temperature?: number;
	tools?: unknown;
	reasoning_effort?: unknown;
	reasoning?: unknown;
}

function sse(text: string, finishReason = "stop", completionTokens = 14): Response {
	const chunks = [
		{
			id: "gen-1",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { role: "assistant", ...(text && { content: text }) } }],
		},
		{
			id: "gen-1",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
			usage: { prompt_tokens: 81, completion_tokens: completionTokens, total_tokens: 81 + completionTokens },
		},
	];
	const body = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function upstream(respond: () => Response): { fetch: FetchImpl; bodies: CapturedBody[]; urls: string[] } {
	const bodies: CapturedBody[] = [];
	const urls: string[] = [];
	const fetch: FetchImpl = async (input, init) => {
		urls.push(String(input));
		if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
		return respond();
	};
	return { fetch, bodies, urls };
}

describe("openai-chat-transcribe runner", () => {
	it("is dispatchable and backs Kilo's free Nemotron Omni dictation row", () => {
		expect(isTranscriptionApi("openai-chat-transcribe")).toBe(true);
		expect(getBundledModel("kilo", "nemotron-omni-transcribe")).toMatchObject({
			api: "openai-chat-transcribe",
			kind: "stt",
			requestModelId: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
			baseUrl: "https://api.kilo.ai/api/gateway",
		});
	});

	it("sends an input_audio part ahead of the instruction to the chat model and unwraps the reply", async () => {
		const { fetch, bodies, urls } = upstream(() => sse('"The quick brown fox."'));
		const result = await transcribeAudio(
			getBundledModel("kilo", "nemotron-omni-transcribe"),
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json", language: "pt-BR", prompt: "omp-kilo-hint" },
			{ apiKey: "kilo-key", fetch },
		);
		expect(result.text).toBe("The quick brown fox.");
		expect(result.usage.input).toBe(81);
		expect(result.usage.output).toBe(14);

		expect(urls).toEqual(["https://api.kilo.ai/api/gateway/chat/completions"]);
		const [body] = bodies;
		expect(body.model).toBe("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free");
		expect(body.tools).toBeUndefined();
		expect(body.temperature).toBe(0);
		const system = body.messages.find(message => message.role === "system" || message.role === "developer");
		// The hints go into the user turn only: the system prompt of a request without them is the same.
		await transcribeAudio(
			getBundledModel("kilo", "nemotron-omni-transcribe"),
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "kilo-key", fetch },
		);
		const unhinted = bodies[1].messages.find(message => message.role === "system" || message.role === "developer");
		expect(system?.content).toEqual(unhinted?.content);
		const user = body.messages.filter(message => message.role === "user");
		expect(user).toHaveLength(1);
		const [audio, instruction] = user[0].content as { type: string; input_audio?: unknown; text?: string }[];
		expect(audio).toEqual({ type: "input_audio", input_audio: { data: AUDIO.toBase64(), format: "wav" } });
		expect(instruction.type).toBe("text");
		// Each hint on a line of its own after the base instruction.
		const lines = instruction.text?.split("\n").filter(line => line.trim()) ?? [];
		expect(lines).toHaveLength(3);
		expect(lines[1]).toContain("pt-BR");
		expect(lines[2]).toContain("omp-kilo-hint");
	});

	it("sends headers configured through the row's header resolver", async () => {
		const sent: Headers[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			sent.push(new Headers(init?.headers));
			return sse("hello");
		};
		const model = {
			...getBundledModel("kilo", "nemotron-omni-transcribe"),
			headers: undefined,
			resolveHeaders: async () => ({ "X-Org-Id": "abc" }),
		};
		const result = await transcribeAudio(
			model,
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "kilo-key", fetch },
		);
		expect(result.text).toBe("hello");
		expect(sent).toHaveLength(1);
		expect(sent[0].get("x-org-id")).toBe("abc");
	});

	it("surfaces an HTTP failure as a TranscriptionApiError with its status", async () => {
		const { fetch } = upstream(() =>
			Response.json({ error: { message: "Add credits to continue", code: 402 } }, { status: 402 }),
		);
		const error = await transcribeAudio(
			getBundledModel("kilo", "nemotron-omni-transcribe"),
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "k", fetch },
		).catch(e => e);
		expect(error).toBeInstanceOf(TranscriptionApiError);
		expect(error.status).toBe(402);
	});

	it("leaves hint lines out of the prompt when no language or context is given", async () => {
		const { fetch, bodies } = upstream(() => sse("hi"));
		await transcribeAudio(
			getBundledModel("kilo", "nemotron-omni-transcribe"),
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "k", fetch },
		);
		const user = bodies[0].messages.find(message => message.role === "user");
		const [, instruction] = (user?.content ?? []) as { text?: string }[];
		// Only the base instruction remains: no language or spelling-context line follows it.
		expect(instruction.text?.split("\n").filter(line => line.trim())).toHaveLength(1);
	});

	it("returns an empty transcript for a silent recording without re-sending it", async () => {
		const { fetch, urls } = upstream(() => sse("", "stop", 0));
		const result = await transcribeAudio(
			getBundledModel("kilo", "nemotron-omni-transcribe"),
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "k", fetch },
		);
		expect(result.text).toBe("");
		expect(urls).toHaveLength(1);
	});

	it("fails a token-limited reply instead of returning a partial transcript", async () => {
		const { fetch } = upstream(() => sse("The quick brown", "length"));
		await expect(
			transcribeAudio(
				getBundledModel("kilo", "nemotron-omni-transcribe"),
				{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
				{ apiKey: "k", fetch },
			),
		).rejects.toBeInstanceOf(ProviderResponseError);
	});

	it("rejects verbose_json before sending", async () => {
		const { fetch, urls } = upstream(() => sse("x"));
		await expect(
			transcribeAudio(
				getBundledModel("kilo", "nemotron-omni-transcribe"),
				{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "verbose_json" },
				{ apiKey: "k", fetch },
			),
		).rejects.toBeInstanceOf(ValidationError);
		expect(urls).toHaveLength(0);
	});

	it("rejects audio without an input_audio format before sending", async () => {
		const { fetch, urls } = upstream(() => sse("x"));
		await expect(
			transcribeAudio(
				getBundledModel("kilo", "nemotron-omni-transcribe"),
				{ audio: AUDIO, mimeType: "audio/x-unknown", responseFormat: "json" },
				{ apiKey: "k", fetch },
			),
		).rejects.toBeInstanceOf(ValidationError);
		expect(urls).toHaveLength(0);
	});

	it("rejects audio the chat input_audio part cannot carry before sending", async () => {
		const { fetch, urls } = upstream(() => sse("x"));
		for (const mimeType of ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg"]) {
			await expect(
				transcribeAudio(
					getBundledModel("kilo", "nemotron-omni-transcribe"),
					{ audio: AUDIO, mimeType, responseFormat: "json" },
					{ apiKey: "k", fetch },
				),
			).rejects.toBeInstanceOf(ValidationError);
		}
		expect(urls).toHaveLength(0);
	});
});

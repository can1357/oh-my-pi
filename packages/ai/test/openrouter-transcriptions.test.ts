import { afterEach, describe, expect, it } from "bun:test";
import { ValidationError } from "@oh-my-pi/pi-ai/error";
import { isTranscriptionApi, TranscriptionApiError, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46, 9, 8, 7]);

interface Captured {
	url: string;
	proxy: unknown;
	authorization: string | null;
	contentType: string | null;
	body: { input_audio?: { data: string; format: string }; [key: string]: unknown };
}

function upstream(respond: () => Response): { fetch: FetchImpl; calls: Captured[] } {
	const calls: Captured[] = [];
	const fetch: FetchImpl = async (input, init) => {
		if (typeof init?.body !== "string") throw new Error("expected a JSON body");
		const headers = new Headers(init.headers);
		calls.push({
			url: String(input),
			proxy: init && "proxy" in init ? init.proxy : undefined,
			authorization: headers.get("authorization"),
			contentType: headers.get("content-type"),
			body: JSON.parse(init.body),
		});
		return respond();
	};
	return { fetch, calls };
}

describe("openrouter-transcriptions runner", () => {
	it("is dispatchable and backs the Kilo stt rows", () => {
		expect(isTranscriptionApi("openrouter-transcriptions")).toBe(true);
		for (const [provider, id] of [
			["kilo", "openai/gpt-4o-mini-transcribe"],
			["kilo", "nvidia/parakeet-tdt-0.6b-v3"],
			["kilo", "google/chirp-3"],
		] as const) {
			expect(getBundledModel(provider, id)).toMatchObject({ api: "openrouter-transcriptions", kind: "stt" });
		}
		expect(getBundledModel("kilo", "openai/whisper-large-v3-turbo").baseUrl).toBe("https://api.kilo.ai/api/gateway");
	});

	it("posts JSON input_audio with the wav format and decodes text and billed usage", async () => {
		const { fetch, calls } = upstream(() =>
			Response.json({ text: "Hello brave world.", usage: { seconds: 2, cost: 0.0004 } }),
		);
		const model = getBundledModel("kilo", "nvidia/parakeet-tdt-0.6b-v3");
		const result = await transcribeAudio(
			model,
			{
				audio: new Blob([AUDIO]),
				mimeType: "audio/wav",
				responseFormat: "json",
				language: "en",
				prompt: "omp",
				temperature: 0,
			},
			{ apiKey: "kilo-key", fetch },
		);
		expect(result.text).toBe("Hello brave world.");
		expect(result.seconds).toBe(2);
		expect(result.usage.cost.total).toBe(0.0004);
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.kilo.ai/api/gateway/audio/transcriptions");
		expect(calls[0].authorization).toBe("Bearer kilo-key");
		expect(calls[0].contentType).toBe("application/json");
		expect(calls[0].body).toEqual({
			model: "nvidia/parakeet-tdt-0.6b-v3",
			input_audio: { data: AUDIO.toBase64(), format: "wav" },
			language: "en",
			prompt: "omp",
			temperature: 0,
		});
	});

	it("maps MIME types to input_audio formats and rejects unknown ones before sending", async () => {
		const { fetch, calls } = upstream(() => Response.json({ text: "ok" }));
		const model = getBundledModel("kilo", "openai/whisper-large-v3-turbo");
		for (const [mimeType, format] of [
			["audio/mpeg", "mp3"],
			["audio/webm;codecs=opus", "webm"],
			["audio/x-m4a", "m4a"],
		] as const) {
			await transcribeAudio(model, { audio: AUDIO, mimeType, responseFormat: "json" }, { apiKey: "k", fetch });
			expect(calls.at(-1)?.body.input_audio?.format).toBe(format);
		}
		expect(calls[0].url).toBe("https://api.kilo.ai/api/gateway/audio/transcriptions");
		const count = calls.length;
		for (const mimeType of ["video/mp4", "constructor", "__proto__"]) {
			await expect(
				transcribeAudio(model, { audio: AUDIO, mimeType, responseFormat: "json" }, { apiKey: "k", fetch }),
			).rejects.toBeInstanceOf(ValidationError);
		}
		expect(calls).toHaveLength(count);
	});

	it("rejects verbose_json before sending instead of returning a plain transcript", async () => {
		const { fetch, calls } = upstream(() => Response.json({ text: "ok" }));
		await expect(
			transcribeAudio(
				getBundledModel("kilo", "openai/whisper-large-v3-turbo"),
				{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "verbose_json" },
				{ apiKey: "k", fetch },
			),
		).rejects.toBeInstanceOf(ValidationError);
		expect(calls).toHaveLength(0);
	});

	it("surfaces a 402 credit refusal with its message and code", async () => {
		const { fetch } = upstream(() =>
			Response.json({ error: { message: "Low Credit Warning", code: "insufficient_credits" } }, { status: 402 }),
		);
		const error = await transcribeAudio(
			getBundledModel("kilo", "openai/whisper-large-v3-turbo"),
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "k", fetch },
		).catch(e => e);
		expect(error).toBeInstanceOf(TranscriptionApiError);
		expect(error.status).toBe(402);
		expect(error.code).toBe("insufficient_credits");
		expect(error.message).toContain("Low Credit Warning");
	});

	describe("provider proxy", () => {
		const saved = Bun.env.PI_PROXY_KILO;
		afterEach(() => {
			if (saved === undefined) delete Bun.env.PI_PROXY_KILO;
			else Bun.env.PI_PROXY_KILO = saved;
			__resetProxyCache();
		});

		it("routes the request through the provider's PI_PROXY_KILO proxy", async () => {
			Bun.env.PI_PROXY_KILO = "http://127.0.0.1:7890";
			__resetProxyCache();
			const { fetch, calls } = upstream(() => Response.json({ text: "hi" }));
			await transcribeAudio(
				getBundledModel("kilo", "nvidia/parakeet-tdt-0.6b-v3"),
				{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
				{ apiKey: "k", fetch },
			);
			expect(calls[0]?.proxy).toBe("http://127.0.0.1:7890");
		});
	});
});

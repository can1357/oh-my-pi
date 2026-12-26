import { afterEach, describe, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { type Gateway, GW_TOKEN, startGateway } from "./helpers/tai7";

const AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03, 0x04]);
const UPSTREAM_RESULT = {
	text: "Hello from audio.",
	language: "en",
	duration: 4.25,
	segments: [{ id: 0, start: 0, end: 4.25, text: "Hello from audio." }],
	words: [{ word: "Hello", start: 0, end: 0.4 }],
	usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11, cost: 0.0025, seconds: 4.25 },
};

interface UpstreamForm {
	url: string;
	authorization: string | null;
	model: unknown;
	responseFormat: unknown;
	language: unknown;
	timestampGranularities: unknown[];
	fileName: string;
	mimeType: string;
	audio: Uint8Array;
}

const transcriptionModel = (
	provider: string,
	id: string,
	api: Api = "openai-transcriptions",
	baseUrl?: string,
): Model<Api> =>
	buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: baseUrl ?? (provider === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.openai.com/v1"),
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		kind: "stt",
	} satisfies ModelSpec<Api>);

/** A multipart transcription body: `model`, a wav `file`, then `fields`. */
function form(
	model: string,
	fields: Record<string, string> = {},
	file = new File([AUDIO], "speech.wav", { type: "audio/wav" }),
) {
	const body = new FormData();
	body.append("model", model);
	body.append("file", file);
	for (const name in fields) body.append(name, fields[name]);
	return body;
}

describe("auth-gateway POST /v1/audio/transcriptions", () => {
	let gw: Gateway | undefined;
	let upstream: UpstreamForm[] = [];
	afterEach(async () => {
		vi.restoreAllMocks();
		await gw?.close();
		gw = undefined;
		upstream = [];
	});
	const boot = async () => {
		gw = await startGateway({
			keys: { openai: "openai-secret", openrouter: "openrouter-secret", xai: "xai-secret" },
			models: [
				transcriptionModel("openai", "whisper-1"),
				transcriptionModel("openrouter", "openai/whisper-large-v3"),
				transcriptionModel("local", "whisper-small", "local-inference", "local://inference"),
				transcriptionModel("xai", "grok-voice-transcribe-2.0", "xai-stt", "https://api.x.ai/v1"),
			],
			upstream: async ({ url, auth, init }) => {
				if (!(init?.body instanceof FormData)) throw new Error("Expected upstream multipart body");
				const file = init.body.get("file");
				if (!(file instanceof File)) throw new Error("Expected upstream audio file");
				upstream.push({
					url,
					authorization: auth,
					model: init.body.get("model"),
					responseFormat: init.body.get("response_format"),
					language: init.body.get("language"),
					timestampGranularities: init.body.getAll("timestamp_granularities[]"),
					fileName: file.name,
					mimeType: file.type,
					audio: new Uint8Array(await file.arrayBuffer()),
				});
				return Response.json(UPSTREAM_RESULT);
			},
		});
		return gw;
	};
	const send = (harness: Gateway, body: FormData, headers: Record<string, string> = {}) =>
		fetch(`${harness.url}/v1/audio/transcriptions`, {
			method: "POST",
			headers: { Authorization: `Bearer ${GW_TOKEN}`, ...headers },
			body,
		});

	it("forwards multipart audio bytes and model through the broker credential", async () => {
		const harness = await boot();
		const observed: object[] = [];
		vi.spyOn(harness.storage.usage, "observe").mockImplementation(entry => observed.push(entry));
		// Bun before 1.5 rewrote a multipart `audio/wav` part to `audio/x-wav`; `audio/mpeg` survives either way.
		const body = form(
			"openai/whisper-1",
			{ language: "en" },
			new File([AUDIO], "sample.mp3", { type: "audio/mpeg" }),
		);
		const response = await send(harness, body, { "x-omp-app": "dictation-client" });

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(UPSTREAM_RESULT);
		expect(upstream).toMatchObject([
			{
				url: "https://api.openai.com/v1/audio/transcriptions",
				authorization: "Bearer openai-secret",
				model: "whisper-1",
				responseFormat: "json",
				language: "en",
				fileName: "sample.mp3",
				mimeType: "audio/mpeg",
				audio: AUDIO,
			},
		]);
		expect(observed).toMatchObject([
			{ provider: "openai", model: "whisper-1", costUsd: 0.0025, client: { app: "dictation-client" } },
		]);
	});

	it("translates OpenRouter base64 JSON into the same upstream multipart contract", async () => {
		const harness = await boot();
		const response = await harness.post("/v1/audio/transcriptions", {
			model: "openrouter/openai/whisper-large-v3",
			input_audio: { data: AUDIO.toBase64(), format: "wav" },
			language: "ja",
			response_format: "json",
		});
		expect(response.status).toBe(200);
		expect(upstream).toMatchObject([
			{
				url: "https://openrouter.ai/api/v1/audio/transcriptions",
				authorization: "Bearer openrouter-secret",
				model: "openai/whisper-large-v3",
				responseFormat: "json",
				language: "ja",
				fileName: "audio.wav",
				mimeType: "audio/wav",
				audio: AUDIO,
			},
		]);
	});

	it("passes verbose transcript fields and timestamp controls through", async () => {
		const harness = await boot();
		const body = form(
			"whisper-1",
			{ response_format: "verbose_json", "timestamp_granularities[]": "word" },
			new File([AUDIO], "speech.mp3"),
		);
		const response = await send(harness, body);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(UPSTREAM_RESULT);
		expect(upstream).toMatchObject([
			{ responseFormat: "verbose_json", timestampGranularities: ["word"], mimeType: "audio/mpeg" },
		]);
	});

	it.each<{ name: string; model?: string; fields: Record<string, string>; message?: string }>([
		{ name: "unsupported response formats", fields: { response_format: "text" }, message: undefined },
		{
			name: "xai-stt prompt",
			model: "xai/grok-voice-transcribe-2.0",
			fields: { prompt: "Names" },
			message: "xai-stt does not support prompt",
		},
		{
			name: "xai-stt temperature",
			model: "xai/grok-voice-transcribe-2.0",
			fields: { temperature: "0.2" },
			message: "xai-stt does not support temperature",
		},
		{
			name: "xai-stt segment timestamps",
			model: "xai/grok-voice-transcribe-2.0",
			fields: { "timestamp_granularities[]": "segment" },
			message: "xai-stt does not support segment timestamps",
		},
		{ name: "local-only models", model: "local/whisper-small", fields: {}, message: "on-device only" },
	])("rejects $name as a client error without upstream dispatch", async ({ model = "whisper-1", fields, message }) => {
		const harness = await boot();
		const response = await send(harness, form(model, fields));
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: {
				code: 400,
				type: "invalid_request_error",
				...(message && { message: expect.stringContaining(message) }),
			},
		});
		expect(upstream).toHaveLength(0);
	});

	it("answers 404 for an unknown model", async () => {
		const harness = await boot();
		expect((await send(harness, form("missing-model"))).status).toBe(404);
		expect(upstream).toHaveLength(0);
	});
});

describe("transcribeOpenAI credential headers", () => {
	const keylessModel = buildModel({
		id: "whisper-small",
		name: "whisper-small",
		api: "openai-transcriptions",
		provider: "lan-whisper",
		baseUrl: "http://127.0.0.1:9/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		kind: "stt",
	} satisfies ModelSpec<Api>);

	it("never sends a keyless provider's sentinel as a bearer", async () => {
		const sent: Array<string | null> = [];
		const fetchImpl: FetchImpl = async (_input, init) => {
			sent.push(new Headers(init?.headers).get("authorization"));
			return Response.json({ text: "ok" });
		};
		const request = { audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" } as const;
		await transcribeAudio(keylessModel, request, { apiKey: "N/A", fetch: fetchImpl });
		await transcribeAudio(keylessModel, request, { apiKey: "real-secret", fetch: fetchImpl });
		expect(sent).toEqual([null, "Bearer real-secret"]);
	});
});

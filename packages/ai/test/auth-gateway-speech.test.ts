import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type Gateway, startGateway } from "./helpers/tai7";

const openaiSpeech = getBundledModel("deepinfra", "hexgrad/Kokoro-82M");
const xaiSpeech = getBundledModel("xai", "grok-tts");
const AUDIO = new Uint8Array([1, 3, 3, 7]);

let gw: Gateway;
beforeEach(async () => {
	gw = await startGateway({
		keys: { deepinfra: "deepinfra-secret", xai: "xai-secret" },
		models: [openaiSpeech, xaiSpeech],
		upstream: () => new Response(AUDIO, { headers: { "Content-Type": "application/octet-stream" } }),
	});
});
afterEach(() => gw.close());

describe("auth-gateway speech", () => {
	it.each([
		{
			name: "translates OpenAI speech JSON and returns raw MP3 bytes",
			request: {
				model: openaiSpeech.id,
				input: "Speak warmly",
				voice: "sky",
				response_format: "mp3",
				speed: 1.2,
				instructions: "Sound welcoming",
			},
			contentType: "audio/mpeg",
			upstream: {
				url: `${openaiSpeech.baseUrl}/audio/speech`,
				auth: "Bearer deepinfra-secret",
				json: {
					model: openaiSpeech.id,
					input: "Speak warmly",
					response_format: "mp3",
					voice: "sky",
					speed: 1.2,
					instructions: "Sound welcoming",
				},
			},
		},
		{
			name: "maps OpenAI speech fields to the xAI TTS payload",
			request: { model: xaiSpeech.id, input: "Hello from xAI", voice: "ara", response_format: "wav", speed: 1.2 },
			contentType: "audio/wav",
			upstream: {
				url: `${xaiSpeech.baseUrl}/tts`,
				auth: "Bearer xai-secret",
				json: {
					text: "Hello from xAI",
					voice_id: "ara",
					language: "auto",
					speed: 1.2,
					output_format: { codec: "wav", sample_rate: 24_000 },
				},
			},
		},
	])("$name", async ({ request, contentType, upstream }) => {
		const response = await gw.post("/v1/audio/speech", request);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(contentType);
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(AUDIO);
		expect(gw.calls).toHaveLength(1);
		expect(gw.calls[0]).toMatchObject(upstream);
		expect(gw.calls[0].json).toEqual(upstream.json);
	});

	it("refuses speech to a client with a budget, since no speech wire reports a cost", async () => {
		await gw.close();
		gw = await startGateway({
			keys: { deepinfra: "deepinfra-secret" },
			models: [openaiSpeech],
			clients: [
				{ name: "guest", tokenSha256: hashAuthGatewayToken("guest-token"), budgets: [{ usd: 5, window: "1h" }] },
			],
			upstream: () => new Response(AUDIO, { headers: { "Content-Type": "application/octet-stream" } }),
		});
		const refused = await gw.post(
			"/v1/audio/speech",
			{ model: openaiSpeech.id, input: "Free speech?", voice: "sky" },
			{ Authorization: "Bearer guest-token" },
		);
		expect(refused.status).toBe(403);
		expect(gw.calls).toHaveLength(0);
	});

	it.each([
		{
			name: "an unsupported response_format",
			request: { model: openaiSpeech.id, input: "No OGG", response_format: "ogg" },
			status: 400,
		},
		{
			name: "a schema-valid codec the xAI adapter rejects",
			request: { model: xaiSpeech.id, input: "No FLAC", response_format: "flac" },
			status: 400,
			message: "xai-tts does not support flac output; use mp3, wav or pcm",
		},
		{
			name: "xAI input past the adapter character limit",
			request: { model: xaiSpeech.id, input: "a".repeat(60_001) },
			status: 400,
			message: "xai-tts input exceeds the 60000-character limit",
		},
		{
			name: "an unknown speech model",
			request: { model: "missing-voice-model", input: "Hello" },
			status: 404,
			message: "Unknown model: missing-voice-model",
		},
	])("rejects $name before dispatch", async ({ request, status, message }) => {
		const response = await gw.post("/v1/audio/speech", request);
		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({
			error: { code: status, type: "invalid_request_error", ...(message && { message }) },
		});
		expect(gw.calls).toHaveLength(0);
	});
});

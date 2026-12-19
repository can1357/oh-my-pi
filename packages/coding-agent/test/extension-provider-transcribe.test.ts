import { expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { isTranscriptionApi, type TranscriptionRequest, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { ModelRegistry } from "../src/config/model-registry";

test("an extension provider transcribes with its own hook for its speech-to-text models", async () => {
	const storage = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(storage);
	const heard: string[] = [];
	try {
		registry.registerProvider("acme-voice", {
			// Nothing listens here: a request that reached the built-in transport would fail.
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "sk-acme",
			api: "openai-transcriptions",
			transcribe: async (model, request) => {
				heard.push(`${model.id}:${request.mimeType}`);
				return {
					text: "hello from acme",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				};
			},
			models: [
				{
					id: "acme-listen",
					name: "Acme Listen",
					kind: "stt",
					input: ["audio"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 0,
					maxTokens: 0,
				},
			],
		});
		const model = registry.getAll("stt").find(candidate => candidate.provider === "acme-voice")!;
		// Dictation and the gateway route list it as a transcription model.
		expect(isTranscriptionApi(model.api)).toBe(true);
		const request: TranscriptionRequest = {
			audio: new Uint8Array([1, 2, 3]),
			mimeType: "audio/wav",
			responseFormat: "json",
		};

		const result = await transcribeAudio(model, request, { apiKey: "sk-acme" });

		expect(result.text).toBe("hello from acme");
		expect(heard).toEqual(["acme-listen:audio/wav"]);
	} finally {
		registry.unregisterProvider("acme-voice");
		storage.close();
	}
});

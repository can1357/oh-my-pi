import { expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { type TranscriptionOptions, type TranscriptionRequest, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { ModelRegistry, type ProviderConfigInput } from "../src/config/model-registry";

const REQUEST: TranscriptionRequest = {
	audio: new Uint8Array([1, 2, 3]),
	mimeType: "audio/wav",
	responseFormat: "json",
};

/** A request that reached the built-in transport fails instead of touching the network. */
const OPTIONS: TranscriptionOptions = {
	apiKey: "sk-acme",
	fetch: async () => {
		throw new Error("dispatch reached the built-in transport");
	},
};

/** `acme-voice` with one speech-to-text model whose transcription answers `text`. */
function acmeVoice(text: string): ProviderConfigInput {
	return {
		baseUrl: "https://acme.invalid/v1",
		apiKey: "sk-acme",
		api: "openai-transcriptions",
		transcribe: async () => ({
			text,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		}),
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
	};
}

test("an extension taking over another extension's provider transcribes with its own handler", async () => {
	const storage = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(storage);
	try {
		registry.registerProvider("acme-voice", acmeVoice("first owner"), "ext-first");
		registry.registerProvider("acme-voice", acmeVoice("second owner"), "ext-second");

		const model = registry.getAll("stt").find(candidate => candidate.provider === "acme-voice")!;
		const result = await transcribeAudio(model, REQUEST, OPTIONS, registry.getProviderTranscribe(model.provider));

		expect(result.text).toBe("second owner");
	} finally {
		registry.unregisterProvider("acme-voice");
		storage.close();
	}
});

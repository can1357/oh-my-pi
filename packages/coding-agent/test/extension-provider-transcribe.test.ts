import { expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { type TranscriptionRequest, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { ModelRegistry, type ProviderConfigInput } from "../src/config/model-registry";

type WebSearch = NonNullable<ProviderConfigInput["webSearch"]>;

const REQUEST: TranscriptionRequest = {
	audio: new Uint8Array([1, 2, 3]),
	mimeType: "audio/wav",
	responseFormat: "json",
};

/** `acme-voice` with one speech-to-text model whose transcription answers `text`. */
function acmeVoice(text: string, webSearch: WebSearch): ProviderConfigInput {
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
		webSearch,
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

test("an extension taking over another extension's provider keeps its own hooks", async () => {
	const storage = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(storage);
	const firstSearch: WebSearch = async () => ({ provider: "none", sources: [] });
	const secondSearch: WebSearch = async () => ({ provider: "none", sources: [] });
	try {
		registry.registerProvider("acme-voice", acmeVoice("first owner", firstSearch), "ext-first");
		registry.registerProvider("acme-voice", acmeVoice("second owner", secondSearch), "ext-second");

		const model = registry.getAll("stt").find(candidate => candidate.provider === "acme-voice")!;
		const result = await transcribeAudio(
			model,
			REQUEST,
			{
				apiKey: "sk-acme",
				fetch: async () => {
					throw new Error("dispatch reached the built-in transport");
				},
			},
			registry.getProviderTranscribe(model.provider),
		);

		expect(result.text).toBe("second owner");
		expect(registry.getProviderWebSearch("acme-voice")).toBe(secondSearch);
	} finally {
		registry.unregisterProvider("acme-voice");
		storage.close();
	}
});

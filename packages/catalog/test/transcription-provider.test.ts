import { expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { compiledSeed } from "./helpers/ucatalog2";

test.each([
	["openai", ["gpt-transcribe", "whisper-1", "gpt-4o-transcribe", "gpt-4o-mini-transcribe"]],
	[
		"openrouter",
		[
			"openai/whisper-1",
			"openai/whisper-large-v3",
			"openai/gpt-4o-transcribe",
			"microsoft/mai-transcribe-1.5",
			"microsoft/mai-transcribe-2",
			"openai/gpt-transcribe",
			"openai/whisper-large-v3-turbo",
			"nvidia/nemotron-3.5-transcribe",
			"elevenlabs/scribe-v2",
			"assemblyai/universal-3-6-pro",
			"deepgram/nova-3",
			"qwen/qwen3-asr-1.7b",
			"x-ai/grok-stt-2.0",
		],
	],
] as const)("%s transcription seeds resolve onto the STT runner", async (provider, ids) => {
	const { models } = await compiledSeed(provider, "openai-transcriptions");
	expect(models.map(model => model.id)).toEqual([...ids]);
	for (const model of models) expect(model).toMatchObject({ kind: "stt", api: "openai-transcriptions" });
});

test("Kilo Gateway's transcription slugs resolve onto the JSON input_audio runner", async () => {
	const { models } = await compiledSeed("kilo", "openrouter-transcriptions");
	expect(models.map(model => model.id)).toEqual([
		"nvidia/parakeet-tdt-0.6b-v3",
		"openai/whisper-large-v3-turbo",
		"openai/gpt-4o-mini-transcribe",
		"google/chirp-3",
	]);
	for (const model of models) expect(model).toMatchObject({ kind: "stt", baseUrl: "https://api.kilo.ai/api/gateway" });
});

test("Kilo's free audio-input chat model backs a chat-transcribe stt row", async () => {
	const { models } = await compiledSeed("kilo", "openai-chat-transcribe");
	expect(models[0]).toMatchObject({
		id: "nemotron-omni-transcribe",
		kind: "stt",
		requestModelId: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
		baseUrl: "https://api.kilo.ai/api/gateway",
	});
});

test("Kilo's duration-billed transcription rows are not priced as free", () => {
	for (const id of [
		"nvidia/parakeet-tdt-0.6b-v3",
		"openai/whisper-large-v3-turbo",
		"openai/gpt-4o-mini-transcribe",
		"google/chirp-3",
	]) {
		expect(getBundledModel("kilo", id).pricingStatus).toBe("variable");
	}
});

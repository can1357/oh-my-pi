import { expect, test } from "bun:test";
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
			"microsoft/mai-transcribe-2.5",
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

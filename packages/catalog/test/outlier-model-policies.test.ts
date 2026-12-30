import { expect, test } from "bun:test";
import { buildModel } from "../src/build";
import { seedModels } from "../src/compat/providers";
import { type Api, modelKind } from "../src/types";
import { spec } from "./helpers/ucatalog2";

const probe = (provider: string, api: Api, id = "policy-probe") => buildModel(spec(api, provider, id));

test.each([
	// Local speech, dictation, and tiny role candidates.
	["local", "phonon-31m", "tts"],
	["local", "fluid-speech-pro", "stt"],
	["local", "parakeet-tdt-0.6b-v2", "stt"],
	["local", "gigaam-multilingual-v2", "stt"],
	["local", "nemotron-streaming-en-0.6b", "stt"],
	["local", "whisper-base", "stt"],
	["local", "whisper-small", "stt"],
	["local", "whisper-large-v3-turbo", "stt"],
	["local", "lfm2.5-230m", "tiny"],
	["local", "lfm2.5-350m", "tiny"],
	["local", "falcon-h1-90m", "tiny"],
	["local", "qwen3-1.7b", "tiny"],
	["local", "llama3.2:3b", "tiny"],
	["local", "gemma-3-1b", "tiny"],
	["local", "qwen2.5-1.5b", "tiny"],
	["local", "lfm2-1.2b", "tiny"],
	// Hosted seeds keep the kinds their dedicated runners require.
	["liquid", "d1.3", "judge"],
	["liquid", "d1.3-ultra", "judge"],
	["openai-codex", "gpt-image-2", "image"],
	["deepinfra", "black-forest-labs/FLUX-2-pro", "image"],
	["deepinfra", "hexgrad/Kokoro-82M", "tts"],
	["deepinfra", "Qwen/Qwen3-TTS", "tts"],
	["deepinfra", "sesame/csm-1b", "tts"],
	["xai", "grok-tts", "tts"],
	["xai-oauth", "grok-imagine-image", "image"],
	["xai-oauth", "grok-tts", "tts"],
] as const)("seed %s/%s builds as kind %s", (provider, id, kind) => {
	expect(buildModel(seedModels(provider).find(model => model.id === id)!).kind).toBe(kind);
});

test.each([
	["web", "web-search", "search"],
	["cloudflare-workers-ai", "workers-ai-systemone", "judge"],
	["liquid", "liquid-systemone", "judge"],
	["nace", "nace-systemone", "judge"],
	["typesafe", "typesafe", "judge"],
] as const)("%s seeds and %s models build as kind %s", (provider, api, kind) => {
	expect(probe(provider, api).kind).toBe(kind);
	const seeds = seedModels(provider);
	expect(seeds.length).toBeGreaterThan(0);
	for (const seed of seeds) expect(buildModel(seed)).toMatchObject({ api, kind });
});

test.each([
	["local", "openai-completions", "qwen3-coder-30b"],
	["local", "openai-completions", "qwen4-35b-a3b-ud-q4_k_xl"],
	["local", "openai-completions", "lfm2-24b"],
	["local", "anthropic-messages", "falcon-h1-90m"],
	["local", "openai-completions", "whisper-large-v3"],
	["local", "openai-responses", "phonon-31m"],
	["web", "openai-completions", "chat-model"],
	["cloudflare-workers-ai", "openai-completions", "chat-model"],
	["liquid", "openai-completions", "lfm2-24b"],
	["nace", "anthropic-messages", "chat-model"],
	["typesafe", "openai-responses", "chat-model"],
] as const)("%s via %s keeps %s in the chat kind", (provider, api, id) => {
	const model = probe(provider, api, id);
	expect(model.kind).toBeUndefined();
	expect(modelKind(model)).toBe("chat");
});

test("explicit kind config still selects a non-chat kind on a chat transport", () => {
	const model = buildModel(spec("openai-completions", "local", "qwen3-coder-30b", { kindConfig: "tiny" }));
	expect(modelKind(model)).toBe("tiny");
});

test("chat providers' grounding capability", () => {
	const grounding = [
		["google", "google-generative-ai", "gemini"],
		["anthropic", "anthropic-messages", "anthropic"],
		["openai-codex", "openai-codex-responses", "codex"],
		["xai", "openai-responses", "xai"],
		["xai-oauth", "openai-responses", "xai"],
		["openrouter", "openrouter", "openrouter"],
	] as const;
	for (const [provider, api, webSearch] of grounding) expect(probe(provider, api).webSearch).toBe(webSearch);
	// OpenAI grounding excludes Realtime-only models from Responses web search.
	expect(probe("openai", "openai-responses", "gpt-6-luna").webSearch).toBe("openai");
	expect(probe("openai", "openai-responses", "gpt-realtime-2.1").webSearch).toBeUndefined();
});

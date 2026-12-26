import { expect, test } from "bun:test";
import { bundledSeedRows } from "../scripts/generate-models";
import { buildModel } from "../src/build";
import { providerEntry, seedModels } from "../src/compat/providers";
import type { Api } from "../src/types";
import { spec } from "./helpers/ucatalog2";

const probe = (provider: string, api: Api, id = "policy-probe") => buildModel(spec(api, provider, id));

test.each([
	// Local speech, dictation, and tiny role candidates.
	["local", "phonon-31m", "tts"],
	["local", "fluid-speech-pro", "stt"],
	["local", "parakeet-tdt-0.6b-v2", "stt"],
	["local", "gigaam-multilingual-v2", "stt"],
	["local", "nemotron-streaming-en-0.6b", "stt"],
	["local", "whisper-large-v3-turbo", "stt"],
	["local", "lfm2.5-230m", "tiny"],
	// Hosted seeds keep the kinds their dedicated runners require.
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

test("OpenAI Sunburst and Flare use the Images API without a Responses carrier", () => {
	const seeds = seedModels("openai");
	for (const id of [
		"gpt-image-2.5-sunburst",
		"gpt-image-2.5-flare",
		"gpt-image-2.6-sunburst",
		"gpt-image-2.6-flare",
	]) {
		expect(buildModel(seeds.find(model => model.id === id)!)).toMatchObject({
			kind: "image",
			api: "openai-images",
			baseUrl: "https://api.openai.com/v1",
			input: ["text", "image"],
		});
	}
});

test("OpenAI direct-Images rows outrank a discovered same-id Responses row", () => {
	// The seed pass runs after upstream dedup and is prepended, so its rows win.
	const openai = providerEntry("openai")!;
	const ids = (precedence: "upstream" | "seed") =>
		bundledSeedRows(openai, precedence, [], new Set()).map(model => model.id);
	expect(ids("seed").sort()).toEqual([
		"gpt-image-2.5-flare",
		"gpt-image-2.5-sunburst",
		"gpt-image-2.6-flare",
		"gpt-image-2.6-sunburst",
	]);
	// The rest of the block keeps upstream precedence, so discovery still refreshes Daybreak.
	expect(ids("upstream")).toContain("daybreak-blue-latest");
	expect(ids("upstream").filter(id => id.startsWith("gpt-image-"))).toEqual([]);
});

test("api-level kinds and chat providers' grounding capability", () => {
	expect(probe("typesafe", "typesafe").kind).toBe("judge");
	expect(probe("web", "web-search").kind).toBe("search");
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

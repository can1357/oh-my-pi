import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveAudioInputRule } from "@oh-my-pi/pi-catalog/compat/audio-input";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { DEFAULT_MEDIA_TOKENIZATION, resolveMediaTokenization } from "@oh-my-pi/pi-catalog/compat/media-tokenization";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { type ModelManagerOptions, resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { githubCopilotModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Api, InputModality, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { applyGlobalModelsDevFallback } from "../scripts/generate-models";
import { withTempDir } from "./helpers/ucatalog2";

const EVERYTHING: InputModality[] = ["text", "image", "audio", "video"];

function specFor<TApi extends Api>(
	api: TApi,
	provider: string,
	id: string,
	input: InputModality[] = ["text", "image"],
): ModelSpec<TApi> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: true,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	};
}

describe("input modality rules", () => {
	it.each([
		["google-generative-ai", "google", "gemini-4-neon", EVERYTHING],
		["google-vertex", "google-vertex", "gemini-4-neon", EVERYTHING],
		["google-interactions", "google-ai-ultra", "gemini-4-hydrogen", EVERYTHING],
		["google-generative-ai", "opencode-go", "gemini-4-argon", EVERYTHING],
		["google-generative-ai", "opencode-zen", "gemini-4-neon", ["text", "image"]],
		["google-generative-ai", "google", "gemini-3-pro-image", ["text", "image"]],
		["google-generative-ai", "google", "gemini-nano-banana-3", ["text", "image"]],
		["google-generative-ai", "google", "gemini-2.5-computer-use-preview-10-2025", ["text", "image"]],
		["google-generative-ai", "google", "gemini-2.5-flash-preview-tts", ["text"]],
		["google-generative-ai", "google", "gemini-live-2.5-flash-preview-native-audio", ["text"]],
		["openai-completions", "vllm", "Qwen/Qwen3-Omni-30B-A3B", EVERYTHING],
		["openai-completions", "sglang", "qwen3.5-omni-flash", EVERYTHING],
		["openai-completions", "vllm", "Qwen/Qwen3-Omni-30B-A3B-Captioner", ["text", "audio"]],
		["openai-completions", "llama.cpp", "Qwen/Qwen3-Omni-30B-A3B", ["text", "image"]],
	] as const)("%s on %s: %s takes %p", (api, provider, id, expected) => {
		expect(buildModel(specFor(api, provider, id)).input).toEqual([...expected]);
	});

	it("tells Qwen Omni from the Omnimerge finetunes", () => {
		expect(classifyModel("vllm", "qwen3.5-omni", { lenient: true })).toMatchObject({ class: "qwen", family: "omni" });
		expect(classifyModel("nanogpt", "Qwen3.5-27B-Omnimerge-v2-Derestricted").family).toBeUndefined();
	});

	it("prices media per second by model line, with a default for unknown ones", () => {
		const rates = (id: string) => resolveMediaTokenization({ api: "openai-completions", provider: "vllm", id });
		expect(rates("Qwen/Qwen3-Omni-30B-A3B")).toEqual({ audioTokensPerSec: 25, videoTokensPerSec: 256 });
		expect(rates("unknown-chat")).toEqual(DEFAULT_MEDIA_TOKENIZATION);
	});
});

describe("media wire rules", () => {
	it("nests audio and video in tool results from Gemini 4 on", () => {
		const nests = (api: Api, provider: string, id: string) =>
			resolveCatalogPolicy(buildModel(specFor(api, provider, id))).multimodalFunctionResponseMedia;
		expect(nests("google-generative-ai", "google", "gemini-3.5-flash")).toBeUndefined();
		expect(nests("google-generative-ai", "google", "gemini-4-neon")).toBe(true);
		expect(nests("google-interactions", "google-ai-ultra", "gemini-4-neon")).toBe(true);
	});

	it("resolves the audio and video wire format of each host", () => {
		const compat = (api: Api, provider: string, id = "google/gemini-4-neon") =>
			buildModel(specFor(api, provider, id)).compat;
		const inputAudio = { openaiAudioInputFormat: "input-audio", openaiAudioFormats: ["wav", "mp3"] };
		expect(compat("openai-completions", "llama.cpp", "Qwen/Qwen3-Omni-30B-A3B")).toMatchObject({
			...inputAudio,
			openaiVideoInputFormat: "input-video-raw",
		});
		expect(compat("openai-completions", "vllm", "Qwen/Qwen3-Omni-30B-A3B")).toMatchObject({ useAudioInVideo: true });
		for (const api of ["openrouter", "openai-responses"] as const) {
			expect(compat(api, "openrouter")).toMatchObject({
				...inputAudio,
				supportsResponsesAudioInput: true,
				supportsResponsesVideoInput: true,
			});
		}
		for (const api of ["openai-responses", "openai-codex-responses", "azure-openai-responses"] as const) {
			expect(compat(api, "proxy", "gpt-6-astra")).toMatchObject({
				openaiAudioInputFormat: "audio-url",
				supportsResponsesAudioInput: true,
			});
		}
	});

	it("caps Responses recordings on every host and lets only Interactions take M4A and WebM for Gemini", () => {
		const rule = (api: Api, provider: string) =>
			resolveAudioInputRule(buildModel(specFor(api, provider, "any-model")));
		for (const api of ["openai-responses", "openai-codex-responses", "azure-openai-responses"] as const) {
			expect(rule(api, "proxy")).toMatchObject({ maxDurationSec: 1200, maxEncodedBytes: 52_428_800 });
		}
		const gemini = rule("google-generative-ai", "google")!.formats;
		const interactions = rule("google-interactions", "google-ai-ultra")!.formats;
		expect(interactions.filter(format => !gemini.includes(format))).toEqual(["m4a", "webm"]);
		expect(rule("openai-completions", "custom")).toBeUndefined();
	});
});

describe("live input modalities over bundled ones", () => {
	const ALT = "https://other.invalid/v1";
	it.each([
		["a full authority", EVERYTHING, ["text", "image"], true, undefined, ["text", "image"]],
		["an image-only authority", EVERYTHING, ["text"], ["image"], undefined, ["text", "audio", "video"]],
		["another endpoint", EVERYTHING, ["text", "image"], ["image"], ALT, ["text", "image"]],
		["no authority", ["text", "image"], ["text", "audio"], false, undefined, ["text", "image", "audio"]],
		["a full authority without text", ["text", "audio"], ["audio"], true, undefined, ["audio"]],
	] as [string, InputModality[], InputModality[], boolean | InputModality[], string | undefined, InputModality[]][])(
		"%s merges %p with live %p",
		async (_case, bundled, live, dynamicInputAuthoritative, baseUrl, expected) => {
			const staticModel = specFor("openai-completions", "custom", "vendor/model", bundled);
			const options: ModelManagerOptions<"openai-completions"> = {
				providerId: "custom",
				staticModels: [staticModel],
				cacheDbPath: ":memory:",
				dynamicInputAuthoritative,
				fetchDynamicModels: async () => [{ ...staticModel, input: live, ...(baseUrl && { baseUrl }) }],
			};
			expect((await resolveProviderModels(options, "online")).models[0]?.input).toEqual(expected);
		},
	);

	it("takes text and images but not audio or video from another provider's models.dev row", () => {
		const reference = (id: string) => specFor("google-generative-ai", "google", id, EVERYTHING);
		const row = (id: string, input: InputModality[]) => specFor("openai-completions", "github-copilot", id, input);
		const filled = applyGlobalModelsDevFallback(
			[row("chat", ["text"]), row("listener", ["text", "audio"]), row("speech-to-text", ["audio"])],
			["chat", "listener", "speech-to-text"].map(reference),
		);
		expect(filled.map(model => model.input)).toEqual([["text", "image"], ["text", "image", "audio"], ["audio"]]);
	});

	it("does not leak audio or video onto unbundled personal Copilot models omitting supports.vision", async () => {
		await withTempDir(async dir => {
			const options = githubCopilotModelManagerOptions({
				apiKey: "copilot-test-key",
				fetch: async () =>
					Response.json({
						data: [{ id: "gemini-3.6-flash", capabilities: { type: "chat", supports: { tool_calls: true } } }],
					}),
			});
			const { models } = await resolveProviderModels(
				{ ...options, cacheDbPath: path.join(dir, "copilot.db") },
				"online",
			);
			expect(models.find(model => model.id === "gemini-3.6-flash")?.input).toEqual(["text", "image"]);
		});
	});
});

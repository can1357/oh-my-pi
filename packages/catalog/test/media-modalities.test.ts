import { resolveAudioInputRule } from "@oh-my-pi/pi-catalog/compat/audio-input";
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { DEFAULT_MEDIA_TOKENIZATION, resolveMediaTokenization } from "@oh-my-pi/pi-catalog/compat/media-tokenization";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import {
	githubCopilotModelManagerOptions,
	openrouterModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { applyGlobalModelsDevFallback } from "../scripts/generate-models";
import type { Api, FetchImpl, InputModality, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { withTempDir } from "./helpers/ucatalog2";

function specFor<TApi extends Api>(api: TApi, provider: string, id: string): ModelSpec<TApi> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	};
}

describe("catalog audio and video modalities", () => {
	it.each([
		["google-generative-ai", "google", "gemini-4-neon"],
		["google-vertex", "google-vertex", "gemini-4-neon"],
		["google-generative-ai", "opencode-go", "gemini-4-argon"],
		["google-interactions", "google-ai-ultra", "gemini-4-hydrogen"],
	] as const)("grants audio and video input modalities to %s/%s (%s)", (api, provider, id) => {
		const model = buildModel(specFor(api, provider, id));
		expect(model.input).toEqual(["text", "image", "audio", "video"]);
		expect(resolveMediaTokenization({ api, provider, id })).toEqual({
			audioTokensPerSec: 32,
			videoTokensPerSec: 263,
		});
	});

	it("falls back to DEFAULT_MEDIA_TOKENIZATION for unclassified models while resolving non-default rules", () => {
		expect(resolveMediaTokenization({ api: "openai-completions", provider: "custom", id: "unknown-chat" })).toEqual(
			DEFAULT_MEDIA_TOKENIZATION,
		);
		const qwenRates = resolveMediaTokenization({
			api: "openai-completions",
			provider: "vllm",
			id: "Qwen/Qwen3-Omni-30B-A3B",
		});
		expect(qwenRates).toEqual({ audioTokensPerSec: 25, videoTokensPerSec: 256 });
	});

	it.each([
		["google-generative-ai", "google", "gemini-3-pro-image"],
		["google-generative-ai", "opencode-zen", "gemini-4-neon"],
		["google-generative-ai", "google", "gemini-nano-banana-3"],
		["google-generative-ai", "google", "gemini-2.5-computer-use-preview-10-2025"],
	] as const)("keeps image-only Gemini SKU %s/%s (%s) on text+image", (api, provider, id) => {
		const model = buildModel(specFor(api, provider, id));
		expect(model.input).toEqual(["text", "image"]);
	});

	it.each([
		["google-generative-ai", "google", "gemini-2.5-flash-preview-tts"],
		["google-generative-ai", "google", "gemini-2.5-pro-preview-tts"],
		["google-vertex", "google-vertex", "gemini-2.5-flash-preview-tts"],
	] as const)("keeps TTS Gemini SKU %s/%s (%s) on text only", (api, provider, id) => {
		const model = buildModel(specFor(api, provider, id));
		expect(model.input).toEqual(["text"]);
	});

	it.each(["Qwen/Qwen3-Omni-30B-A3B", "qwen3.5-omni", "qwen3.5-omni-flash"])(
		"classifies %s as qwen omni with audio/video support and tokenization",
		id => {
			expect(classifyModel("vllm", id, { lenient: true })).toMatchObject({ class: "qwen", family: "omni" });

			const vllmModel = buildModel(specFor("openai-completions", "vllm", id));
			const sglangModel = buildModel(specFor("openai-completions", "sglang", id));
			const openrouterModel = buildModel(specFor("openai-completions", "openrouter", id));
			const llamaCppTextOnly = buildModel({
				...specFor("openai-completions", "llama.cpp", id),
				input: ["text"],
			});

			expect(vllmModel.input).toEqual(["text", "image", "audio", "video"]);
			expect(sglangModel.input).toEqual(["text", "image", "audio", "video"]);
			expect(llamaCppTextOnly.input).toEqual(["text"]);
			expect(vllmModel.compat.useAudioInVideo).toBe(true);
			expect(sglangModel.compat.useAudioInVideo).toBe(true);
			expect(openrouterModel.compat.useAudioInVideo).toBeUndefined();
			expect(resolveMediaTokenization({ provider: "vllm", api: "openai-completions", id })).toEqual({
				audioTokensPerSec: 25,
				videoTokensPerSec: 256,
			});
		},
	);

	it("does not classify Omnimerge models as qwen omni", () => {
		expect(classifyModel("nanogpt", "Qwen3.5-27B-Omnimerge-v2-Derestricted").family).toBeUndefined();
		expect(classifyModel("nanogpt", "Qwen3.5-27B-Omnimerge-v2-Derestricted-Lite").family).toBeUndefined();
	});
	it("keeps non-omni Qwen VL and audio-only Omni Captioner models free of image/video mismatches", () => {
		const nonOmniVllm = buildModel(specFor("openai-completions", "vllm", "Qwen/Qwen3-VL-32B-Instruct"));
		expect(nonOmniVllm.compat.useAudioInVideo).toBeUndefined();

		const captionerVllm = buildModel(specFor("openai-completions", "vllm", "Qwen/Qwen3-Omni-30B-A3B-Captioner"));
		expect(captionerVllm.input).toEqual(["text", "audio"]);
		expect(captionerVllm.compat.useAudioInVideo).toBe(false);
	});

	it("gates multimodalFunctionResponseMedia to Gemini 4+ while keeping Gemini 3 multimodalFunctionResponse", () => {
		const g3 = buildModel(specFor("google-generative-ai", "google", "gemini-3.5-flash"));
		const g3Ultra = buildModel(specFor("google-interactions", "google-ai-ultra", "gemini-3.5-flash-lite"));
		const g4 = buildModel(specFor("google-generative-ai", "google", "gemini-4-neon"));
		const g4Ultra = buildModel(specFor("google-interactions", "google-ai-ultra", "gemini-4-neon"));
		expect(g3.compat.multimodalFunctionResponse).toBe(true);
		expect(resolveCatalogPolicy(g3).multimodalFunctionResponseMedia).toBeUndefined();
		expect(resolveCatalogPolicy(g3Ultra).multimodalFunctionResponseMedia).toBeUndefined();
		expect(g4.compat.multimodalFunctionResponse).toBe(true);
		expect(resolveCatalogPolicy(g4).multimodalFunctionResponseMedia).toBe(true);
		expect(resolveCatalogPolicy(g4Ultra).multimodalFunctionResponseMedia).toBe(true);
	});

	it("resolves audio/video wire formats per host for llama.cpp and OpenRouter", () => {
		const llamaCpp = buildModel(specFor("openai-completions", "llama.cpp", "Qwen/Qwen3-Omni-30B-A3B"));
		const openrouterCompletions = buildModel(specFor("openai-completions", "openrouter", "google/gemini-4-neon"));
		const openrouterApi = buildModel(specFor("openrouter", "openrouter", "google/gemini-4-neon"));
		const openrouterResponses = buildModel(specFor("openai-responses", "openrouter", "google/gemini-4-neon"));
		expect(llamaCpp.compat.openaiAudioFormats).toEqual(["wav", "mp3"]);
		expect(llamaCpp.compat.openaiVideoInputFormat).toBe("input-video-raw");
		expect(openrouterCompletions.compat.openaiAudioInputFormat).toBe("input-audio");
		expect(openrouterApi.compat.openaiAudioInputFormat).toBe("input-audio");
		expect(openrouterApi.compat.openaiAudioFormats).toEqual(["wav", "mp3"]);
		expect(openrouterApi.compat.supportsResponsesAudioInput).toBe(true);
		expect(openrouterApi.compat.supportsResponsesVideoInput).toBe(true);
		expect(openrouterResponses.compat.openaiAudioInputFormat).toBe("input-audio");
		expect(openrouterResponses.compat.openaiAudioFormats).toEqual(["wav", "mp3"]);
		expect(openrouterResponses.compat.supportsResponsesAudioInput).toBe(true);
		expect(openrouterResponses.compat.supportsResponsesVideoInput).toBe(true);
	});

	it("carries Responses audio as a data URL except on OpenRouter", () => {
		for (const [api, provider] of [
			["openai-responses", "openai"],
			["openai-codex-responses", "openai-codex"],
			["azure-openai-responses", "azure"],
		] as const) {
			const { compat } = buildModel(specFor(api, provider, "gpt-6-astra"));
			expect(compat).toMatchObject({ openaiAudioInputFormat: "audio-url", supportsResponsesAudioInput: true });
		}
	});

	it("preserves audio and video input modalities from upstream OpenRouter discovery", async () => {
		const baseUrl = "https://openrouter.ai/api/v1";
		const fetch: FetchImpl = async input => {
			const url = String(input);
			if (url === `${baseUrl}/models`) {
				return Response.json({
					data: [
						{
							id: "vendor/multimodal-array",
							name: "Multimodal Array",
							supported_parameters: ["tools"],
							architecture: {
								input_modalities: ["text", "image", "audio", "video"],
								modality: "text+image+audio+video->text",
							},
						},
						{
							id: "vendor/multimodal-summary",
							name: "Multimodal Summary",
							supported_parameters: ["tools"],
							architecture: {
								modality: "text+audio+video->text",
							},
						},
					],
				});
			}
			return Response.json({ data: [] });
		};
		const models = await openrouterModelManagerOptions({ fetch }).fetchDynamicModels?.();
		expect(models?.find(m => m.id === "vendor/multimodal-array")?.input).toEqual(["text", "image", "audio", "video"]);
		expect(models?.find(m => m.id === "vendor/multimodal-summary")?.input).toEqual(["text", "audio", "video"]);
	});
	it("scopes dynamicInputAuthoritative to specified modalities unless endpoint changes", async () => {
		const baseUrl = "https://example.invalid/v1";
		const altBaseUrl = "https://other.invalid/v1";
		const staticModel: ModelSpec<"openai-completions"> = {
			...specFor("openai-completions", "custom", "vendor/av-model"),
			baseUrl,
			input: ["text", "image", "audio", "video"],
		};
		await withTempDir(async dir => {
			const fullAuth = await resolveProviderModels<"openai-completions">(
				{
					providerId: "custom",
					staticModels: [staticModel],
					cacheDbPath: path.join(dir, "full.db"),
					dynamicInputAuthoritative: true,
					fetchDynamicModels: async () => [{ ...staticModel, input: ["text", "image"] }],
				},
				"online",
			);
			expect(fullAuth.models[0]?.input).toEqual(["text", "image"]);

			const imageOnlyAuth = await resolveProviderModels<"openai-completions">(
				{
					providerId: "custom",
					staticModels: [staticModel],
					cacheDbPath: path.join(dir, "image-only.db"),
					dynamicInputAuthoritative: ["image"],
					fetchDynamicModels: async () => [{ ...staticModel, input: ["text"] }],
				},
				"online",
			);
			expect(imageOnlyAuth.models[0]?.input).toEqual(["text", "audio", "video"]);

			const endpointChanged = await resolveProviderModels<"openai-completions">(
				{
					providerId: "custom",
					staticModels: [staticModel],
					cacheDbPath: path.join(dir, "endpoint.db"),
					dynamicInputAuthoritative: ["image"],
					fetchDynamicModels: async () => [{ ...staticModel, baseUrl: altBaseUrl, input: ["text", "image"] }],
				},
				"online",
			);
			expect(endpointChanged.models[0]?.input).toEqual(["text", "image"]);
		});
	});

	it("preserves audio-only inputs in authoritative, non-authoritative, and endpoint-changed merges", async () => {
		const staticTextAudio: ModelSpec<"openai-completions"> = {
			...specFor("openai-completions", "custom", "vendor/stt-only"),
			input: ["text", "audio"],
		};
		const staticAudioOnly: ModelSpec<"openai-completions"> = {
			...specFor("openai-completions", "custom", "vendor/stt-only"),
			input: ["audio"],
		};
		await withTempDir(async dir => {
			const authoritativeAudioOnly = await resolveProviderModels<"openai-completions">(
				{
					providerId: "custom",
					staticModels: [staticTextAudio],
					cacheDbPath: path.join(dir, "auth-audio.db"),
					dynamicInputAuthoritative: true,
					fetchDynamicModels: async () => [{ ...staticAudioOnly, input: ["audio"] }],
				},
				"online",
			);
			expect(authoritativeAudioOnly.models[0]?.input).toEqual(["audio"]);

			const nonAuthAudioOnly = await resolveProviderModels<"openai-completions">(
				{
					providerId: "custom",
					staticModels: [staticAudioOnly],
					cacheDbPath: path.join(dir, "nonauth-audio.db"),
					dynamicInputAuthoritative: false,
					fetchDynamicModels: async () => [{ ...staticAudioOnly, input: ["audio"] }],
				},
				"online",
			);
			expect(nonAuthAudioOnly.models[0]?.input).toEqual(["audio"]);

			const endpointChangedAudioOnly = await resolveProviderModels<"openai-completions">(
				{
					providerId: "custom",
					staticModels: [staticTextAudio],
					cacheDbPath: path.join(dir, "endpoint-audio.db"),
					dynamicInputAuthoritative: false,
					fetchDynamicModels: async () => [
						{ ...staticAudioOnly, baseUrl: "https://other.invalid/v1", input: ["audio"] },
					],
				},
				"online",
			);
			expect(endpointChangedAudioOnly.models[0]?.input).toEqual(["audio"]);
		});
	});

	it("does not copy audio or video across providers via models.dev fallback", () => {
		const reference: ModelSpec<"google-generative-ai"> = {
			...specFor("google-generative-ai", "google", "gemini-3-flash-preview"),
			input: ["text", "image", "audio", "video"],
		};
		const sameProviderRef: ModelSpec<"openai-completions"> = {
			...specFor("openai-completions", "xiaomi", "mimo-v2.6-pro"),
			input: ["text", "image", "audio", "video"],
		};
		const copilotRow: ModelSpec<"openai-completions"> = {
			...specFor("openai-completions", "github-copilot", "gemini-3-flash-preview"),
			input: ["text"],
		};
		const nativeRow: ModelSpec<"google-vertex"> = {
			...specFor("google-vertex", "google-vertex", "gemini-3-flash-preview"),
			input: ["text", "audio"],
		};
		const filled = applyGlobalModelsDevFallback(
			[copilotRow, nativeRow, sameProviderRef],
			[reference, sameProviderRef],
		);
		expect(filled[0]?.input).toEqual(["text", "image"]);
		expect(filled[1]?.input).toEqual(["text", "image", "audio"]);
		expect(filled[2]?.input).toEqual(["text", "image", "audio", "video"]);
	});

	it("preserves explicit audio-only inputs and falls back only from empty input in global models.dev fallback", () => {
		const ref = (id: string, input: InputModality[]): ModelSpec<"google-generative-ai"> => ({
			...specFor("google-generative-ai", "google", id),
			input,
		});
		const row = (id: string, input: InputModality[]): ModelSpec<"openai-completions"> => ({
			...specFor("openai-completions", "github-copilot", id),
			input,
		});
		const filled = applyGlobalModelsDevFallback(
			[
				row("stt-audio-ref", ["audio"]),
				row("stt-multi-ref", ["audio"]),
				row("chat-text-ref", ["text", "image"]),
				row("empty-multi-ref", []),
				row("empty-audio-ref", []),
			],
			[
				ref("stt-audio-ref", ["audio"]),
				ref("stt-multi-ref", ["text", "image", "audio"]),
				ref("chat-text-ref", ["text"]),
				ref("empty-multi-ref", ["text", "image", "audio"]),
				ref("empty-audio-ref", ["audio"]),
			],
		);
		expect(filled[0]?.input).toEqual(["audio"]);
		expect(filled[1]?.input).toEqual(["audio"]);
		expect(filled[2]?.input).toEqual(["text", "image"]);
		expect(filled[3]?.input).toEqual(["text", "image"]);
		expect(filled[4]?.input).toEqual(["text"]);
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
			const resolved = await resolveProviderModels(
				{ ...options, cacheDbPath: path.join(dir, "copilot.db") },
				"online",
			);
			const discovered = resolved.models.find(m => m.id === "gemini-3.6-flash");
			expect(discovered?.input).toEqual(["text", "image"]);
		});
	});
});

describe("audio-input", () => {
	const rule = (api: Api, provider: string) => resolveAudioInputRule(buildModel(specFor(api, provider, "any-model")));

	it("caps Responses recordings on every host and lets only Interactions take M4A and WebM for Gemini", () => {
		for (const api of ["openai-responses", "openai-codex-responses", "azure-openai-responses"] as const) {
			expect(rule(api, "proxy")).toMatchObject({ maxDurationSec: 1200, maxEncodedBytes: 52_428_800 });
		}
		const added = rule("google-interactions", "google-ai-ultra")!.formats.filter(
			format => !rule("google-generative-ai", "google")!.formats.includes(format),
		);
		expect(added).toEqual(["m4a", "webm"]);
		expect(rule("openai-completions", "custom")).toBeUndefined();
	});
});

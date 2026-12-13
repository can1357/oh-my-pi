import { describe, expect, it } from "bun:test";
import {
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	mapModelsDevToModels,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

const descriptors = (...ids: string[]) => MODELS_DEV_PROVIDER_DESCRIPTORS.filter(d => ids.includes(d.providerId));
const OPENROUTER = {
	modelsDevKey: "openrouter",
	providerId: "openrouter",
	api: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
} as const;
const TEXT_IMAGE = ["text", "image"];

describe("models.dev normalized kind mapping", () => {
	it("routes supported non-chat kinds while preserving ordinary chat mapping", () => {
		const models = mapModelsDevToModels(
			{
				openai: {
					models: {
						"gpt-image-1": {
							kind: "image",
							tool_call: false,
							modalities: { input: TEXT_IMAGE, output: ["image"] },
							cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 0.2 },
							limit: { context: 32_000, output: 4_096 },
						},
						"gpt-5": { tool_call: true, reasoning: true, modalities: { input: TEXT_IMAGE, output: ["text"] } },
					},
				},
				google: {
					models: {
						"gemini-2.5-flash-preview-tts": {
							kind: "tts",
							tool_call: false,
							modalities: { input: ["text"], output: ["audio"] },
						},
					},
				},
				openrouter: {
					models: {
						"openrouter/auto": {
							kind: "chat",
							tool_call: true,
							modalities: { input: TEXT_IMAGE, output: TEXT_IMAGE },
						},
						"openai/gpt-4o-mini-tts-2025-12-15": {
							kind: "tts",
							tool_call: false,
							modalities: { input: ["text"], output: ["speech"] },
						},
					},
				},
			},
			[...descriptors("openai", "google"), OPENROUTER],
		);
		const find = (provider: string, id: string) =>
			models.find(model => model.provider === provider && model.id === id);

		expect(find("openai", "gpt-image-1")).toMatchObject({
			api: "openai-responses",
			kind: "image",
			reasoning: false,
			input: TEXT_IMAGE,
			supportsTools: false,
			cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
			contextWindow: 32_000,
			maxTokens: 4_096,
		});
		expect(find("google", "gemini-2.5-flash-preview-tts")).toBeUndefined();
		const auto = find("openrouter", "openrouter/auto");
		expect(auto).toMatchObject({ api: "openrouter", input: TEXT_IMAGE });
		// The row reports no reasoning field: chat mapping keeps that silence.
		expect(auto?.reasoning).toBeUndefined();
		expect(auto?.kind).toBeUndefined();
		expect(find("openrouter", "openai/gpt-4o-mini-tts-2025-12-15")).toMatchObject({
			api: "openai-speech",
			kind: "tts",
			reasoning: false,
			input: ["text"],
			supportsTools: false,
		});
		expect(find("openai", "gpt-5")).toMatchObject({ api: "openai-responses", reasoning: true, input: TEXT_IMAGE });
		expect(find("openai", "gpt-5")?.kind).toBeUndefined();
	});

	it("lets reviewed catalog residue correct an ambiguous proxy kind", () => {
		const payload = {
			google: {
				models: {
					"gemini-3.1-flash-lite-image": {
						kind: "chat",
						tool_call: false,
						modalities: { input: TEXT_IMAGE, output: TEXT_IMAGE },
					},
				},
			},
		};
		expect(mapModelsDevToModels(payload, descriptors("google"))).toMatchObject([
			{
				id: "gemini-3.1-flash-lite-image",
				api: "google-generative-ai",
				kind: "image",
				reasoning: false,
				supportsTools: false,
			},
		]);
	});
});

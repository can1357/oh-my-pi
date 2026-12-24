import { describe, expect, it } from "bun:test";
import { convertInteractionSteps } from "@oh-my-pi/pi-ai/providers/google-interactions";
import { convertMessages as convertGoogleMessages } from "@oh-my-pi/pi-ai/providers/google-shared";
import { convertMessages as convertOpenAICompletionsMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { ResponseInputContent } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import {
	buildResponsesInput,
	convertResponsesInputContent,
	encodeResponsesToolResultOutput,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import {
	NON_AUDIO_PLACEHOLDER,
	NON_VIDEO_PLACEHOLDER,
	partitionMediaContent,
	sendsAudioInputOnWire,
	sendsVideoInputOnWire,
	UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER,
} from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { AudioContent, ImageContent, Model, VideoDataContent } from "@oh-my-pi/pi-ai/types";
import { audioMimeFromExtension } from "@oh-my-pi/pi-ai/utils/audio-mime";
import { UNRESOLVED_BLOB_AUDIO_PLACEHOLDER, UNRESOLVED_BLOB_VIDEO_PLACEHOLDER } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { assistantMessage, capturePayload, completionsModel, toolResult } from "./helpers/tai8";

const AUDIO: AudioContent = { type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg", durationSeconds: 2 };
const VIDEO: VideoDataContent = {
	type: "video_data",
	data: "VklERU8=",
	mimeType: "video/mp4",
	durationSeconds: 4,
	hasAudio: true,
};
const BLOB_REF = `blob:sha256:${"a".repeat(64)}`;

function googleModel(id: string, input: Model<"google-generative-ai">["input"] = ["text", "image", "audio", "video"]) {
	return buildModel({
		id,
		name: id,
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		reasoning: true,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
}

function interactionsModel(
	id: string,
	input: Model<"google-interactions">["input"] = ["text", "image", "audio", "video"],
) {
	return buildModel({
		id,
		name: id,
		api: "google-interactions",
		provider: "google-ai-ultra",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		reasoning: true,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
}

function openRouterResponsesModel(
	provider: string,
	id: string,
	input: Model<"openai-responses">["input"],
	compat?: Partial<Model<"openai-responses">["compat"]>,
): Model<"openai-responses"> {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: provider === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.openai.com/v1",
		reasoning: true,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 16_384,
		...(compat ? { compat } : {}),
	});
}

describe("vision-guard audio and video routing", () => {
	it("partitions media blocks and tracks omitted modalities", () => {
		const partitioned = partitionMediaContent([{ type: "text", text: "hi" }, AUDIO, VIDEO], {
			image: true,
			audio: false,
			video: true,
		});
		expect(partitioned.textBlocks).toEqual([{ type: "text", text: "hi" }]);
		expect(partitioned.mediaBlocks).toEqual([VIDEO]);
		expect(partitioned.omitted).toEqual({ omittedAudio: true });
	});

	it("respects transport gates and per-host Responses flags", () => {
		const gemini = googleModel("gemini-4-neon");
		expect(sendsAudioInputOnWire(gemini)).toBe(true);
		expect(sendsVideoInputOnWire(gemini)).toBe(true);

		const openrouterResp = openRouterResponsesModel("openrouter", "google/gemini-4-neon", [
			"text",
			"image",
			"audio",
			"video",
		]);
		expect(sendsAudioInputOnWire(openrouterResp)).toBe(true);
		expect(sendsVideoInputOnWire(openrouterResp)).toBe(true);

		const directOpenAIResp = openRouterResponsesModel("openai", "gpt-5.2", ["text", "image", "audio", "video"]);
		expect(sendsAudioInputOnWire(directOpenAIResp)).toBe(true);
		expect(sendsVideoInputOnWire(directOpenAIResp)).toBe(false);

		const blockedOpenAIResp = openRouterResponsesModel("openai", "gpt-5.2", ["text", "image", "audio", "video"], {
			supportsResponsesAudioInput: false,
		});
		expect(sendsAudioInputOnWire(blockedOpenAIResp)).toBe(false);
		expect(sendsVideoInputOnWire(blockedOpenAIResp)).toBe(false);
		const customSupportedResp = buildModel({
			id: "custom-omni",
			name: "custom-omni",
			api: "openai-responses",
			provider: "custom",
			baseUrl: "https://example.invalid/v1",
			reasoning: true,
			input: ["text", "image", "audio", "video"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400_000,
			maxTokens: 16_384,
			compat: { supportsResponsesAudioInput: true, supportsResponsesVideoInput: true },
		});
		expect(sendsAudioInputOnWire(customSupportedResp)).toBe(true);
		expect(sendsVideoInputOnWire(customSupportedResp)).toBe(true);
	});
});

describe("audio MIME types", () => {
	it("maps extensions to their container and leaves video containers alone", () => {
		expect(["mp3", ".M4A", ".opus", ".aif"].map(audioMimeFromExtension)).toEqual([
			"audio/mpeg",
			"audio/mp4",
			"audio/ogg",
			"audio/aiff",
		]);
		expect([".mp4", ".mpeg", ".txt", ""].map(audioMimeFromExtension)).toEqual(Array(4).fill(undefined));
	});
});

describe("media blocks without bytes", () => {
	it("become a placeholder on every wire when only another provider's file backs them", () => {
		const empty = { data: "", providerFile: { provider: "anthropic" as const, id: "file_1" } };
		const content = [
			{ ...empty, type: "image" as const, mimeType: "image/png" },
			{ ...empty, type: "audio" as const, mimeType: "audio/wav" },
			{ ...empty, type: "video_data" as const, mimeType: "video/mp4" },
		];
		const context = { messages: [{ role: "user" as const, content, timestamp: 1 }] };
		const chat = completionsModel({
			provider: "custom",
			id: "omni",
			baseUrl: "https://example.com/v1",
			input: ["text", "image", "audio", "video"],
		});
		const omitted = (kind: string) => `[${kind} omitted: unresolved blob reference]`;
		const placeholders = ["image", "audio", "video"].map(omitted);
		expect(convertGoogleMessages(googleModel("gemini-4-neon"), context)[0]?.parts).toEqual(
			placeholders.map(text => ({ text })),
		);
		expect(convertOpenAICompletionsMessages(chat, context, chat.compat)[0]?.content).toEqual(
			placeholders.map(text => ({ type: "text", text })),
		);
		expect(
			convertResponsesInputContent(content, true, false, false, true, false, {
				supportsVideo: true,
				audioInputFormat: "audio-url",
			}),
		).toEqual(placeholders.map(text => ({ type: "input_text", text })));
	});
});

describe("google-shared and google-interactions media wire formatting", () => {
	it("encodes inlineData, fileData, providerFile, videoMetadata, and unresolved blob refs", () => {
		const gemini4 = googleModel("gemini-4-neon");
		const contents = convertGoogleMessages(gemini4, {
			messages: [
				{
					role: "user",
					content: [
						AUDIO,
						{
							type: "video_data",
							data: "",
							mimeType: "video/mp4",
							url: "https://example.com/ignored.mp4",
							providerFile: {
								provider: "google",
								uri: "https://generativelanguage.googleapis.com/v1beta/files/v1",
							},
							startOffsetSec: 1.5,
							endOffsetSec: 4.25,
							fps: 2,
						},
						{ type: "audio", data: BLOB_REF, mimeType: "audio/mpeg" },
						{ type: "video_data", data: BLOB_REF, mimeType: "video/mp4" },
					],
					timestamp: 1,
				},
			],
		});
		expect(contents[0]?.parts).toEqual([
			{ inlineData: { mimeType: "audio/mpeg", data: AUDIO.data } },
			{
				fileData: { fileUri: "https://generativelanguage.googleapis.com/v1beta/files/v1", mimeType: "video/mp4" },
				videoMetadata: { startOffset: "1.5s", endOffset: "4.25s", fps: 2 },
			},
			{ text: UNRESOLVED_BLOB_AUDIO_PLACEHOLDER },
			{ text: UNRESOLVED_BLOB_VIDEO_PLACEHOLDER },
		]);
	});

	it("gates tool-result media nesting by Gemini generation and videoMetadata", () => {
		const callAssistant = (model: Model<"google-generative-ai">) =>
			assistantMessage([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "clip.mp4" } }], {
				api: model.api,
				provider: model.provider,
				model: model.id,
			});
		const image: ImageContent = { type: "image", data: "SU1H", mimeType: "image/png" };

		// Gemini 4 nests plain video inside functionResponse.parts while unresolved audio degrades to text output.
		const gemini4 = googleModel("gemini-4-neon");
		const nestedGemini4 = convertGoogleMessages(gemini4, {
			messages: [
				{ role: "user", content: "Inspect", timestamp: 1 },
				callAssistant(gemini4),
				toolResult("call_1", "Clip loaded", {
					content: [
						{ type: "text", text: "Clip loaded" },
						VIDEO,
						{ type: "audio", data: BLOB_REF, mimeType: "audio/mpeg" },
					],
				}),
			],
		});
		expect(gemini4.compat.multimodalFunctionResponse).toBe(true);
		const responsePart4 = nestedGemini4.at(-1)?.parts?.[0]?.functionResponse;
		expect(responsePart4?.response).toEqual({ output: `Clip loaded\n${UNRESOLVED_BLOB_AUDIO_PLACEHOLDER}` });
		expect(responsePart4?.parts).toEqual([{ inlineData: { mimeType: "video/mp4", data: VIDEO.data } }]);

		// Gemini 4 hoists tool-result videos carrying videoMetadata so startOffset/fps survive.
		const hoistedMetaGemini4 = convertGoogleMessages(gemini4, {
			messages: [
				{ role: "user", content: "Inspect", timestamp: 1 },
				callAssistant(gemini4),
				toolResult("call_1", "Clip loaded", {
					content: [
						{ type: "text", text: "Clip loaded" },
						{ ...VIDEO, fps: 2, startOffsetSec: 1 },
					],
				}),
			],
		});
		expect(hoistedMetaGemini4.at(-2)?.parts?.[0]?.functionResponse?.parts).toBeUndefined();
		expect(hoistedMetaGemini4.at(-1)).toEqual({
			role: "user",
			parts: [
				{ text: "Tool result media:" },
				{
					inlineData: { mimeType: "video/mp4", data: VIDEO.data },
					videoMetadata: { startOffset: "1s", fps: 2 },
				},
			],
		});

		// Gemini 3.5 keeps images nested in functionResponse.parts while hoisting audio/video.
		const gemini35 = googleModel("gemini-3.5-flash");
		const mixedGemini35 = convertGoogleMessages(gemini35, {
			messages: [
				{ role: "user", content: "Inspect", timestamp: 1 },
				callAssistant(gemini35),
				toolResult("call_1", "Mixed", { content: [{ type: "text", text: "Mixed" }, image, VIDEO] }),
			],
		});
		expect(mixedGemini35.at(-2)?.parts?.[0]?.functionResponse?.parts).toEqual([
			{ inlineData: { mimeType: "image/png", data: image.data } },
		]);
		expect(mixedGemini35.at(-1)).toEqual({
			role: "user",
			parts: [{ text: "Tool result media:" }, { inlineData: { mimeType: "video/mp4", data: VIDEO.data } }],
		});

		// Gemini 2.5 hoists all tool-result media to a follow-up user turn.
		const gemini25 = googleModel("gemini-2.5-pro");
		expect(gemini25.compat.multimodalFunctionResponse).toBe(false);
		const hoisted25 = convertGoogleMessages(gemini25, {
			messages: [
				{ role: "user", content: "Inspect", timestamp: 1 },
				callAssistant(gemini25),
				toolResult("call_1", "Clip loaded", { content: [{ type: "text", text: "Clip loaded" }, VIDEO] }),
			],
		});
		expect(hoisted25.at(-2)?.parts?.[0]?.functionResponse?.parts).toBeUndefined();
		expect(hoisted25.at(-1)).toEqual({
			role: "user",
			parts: [{ text: "Tool result media:" }, { inlineData: { mimeType: "video/mp4", data: VIDEO.data } }],
		});
	});

	it("gates google-interactions tool-result audio/video nesting to Gemini 4+ while keeping Gemini 3 images nested", () => {
		const image: ImageContent = { type: "image", data: "SU1H", mimeType: "image/png" };
		const callFor = (model: Model<"google-interactions">) =>
			assistantMessage([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "clip.mp4" } }], {
				api: model.api,
				provider: model.provider,
				model: model.id,
			});

		const g4 = interactionsModel("gemini-4-hydrogen");
		const g4Steps = convertInteractionSteps(g4, {
			messages: [
				{ role: "user", content: "Inspect", timestamp: 1 },
				callFor(g4),
				toolResult("call_1", "ok", { content: [{ type: "text", text: "ok" }, image, AUDIO, VIDEO] }),
			],
		});
		expect(g4Steps.at(-1)).toEqual({
			type: "function_result",
			call_id: "call_1",
			name: "tool",
			is_error: false,
			result: [
				{ type: "text", text: "ok" },
				{ type: "image", mime_type: "image/png", data: image.data },
				{ type: "audio", mime_type: "audio/mpeg", data: AUDIO.data },
				{ type: "video", mime_type: "video/mp4", data: VIDEO.data },
			],
		});

		const g35 = interactionsModel("gemini-3.5-flash");
		const g35Steps = convertInteractionSteps(g35, {
			messages: [
				{ role: "user", content: "Inspect", timestamp: 1 },
				callFor(g35),
				toolResult("call_1", "ok", { content: [{ type: "text", text: "ok" }, image, AUDIO, VIDEO] }),
			],
		});
		expect(g35Steps.at(-2)).toEqual({
			type: "function_result",
			call_id: "call_1",
			name: "tool",
			is_error: false,
			result: [
				{ type: "text", text: "ok" },
				{ type: "image", mime_type: "image/png", data: image.data },
			],
		});
		expect(g35Steps.at(-1)).toEqual({
			type: "user_input",
			content: [
				{ type: "text", text: "Tool result media:" },
				{ type: "audio", mime_type: "audio/mpeg", data: AUDIO.data },
				{ type: "video", mime_type: "video/mp4", data: VIDEO.data },
			],
		});
	});

	it("emits native audio/video parts in google-interactions or placeholders when unsupported", () => {
		const supported = interactionsModel("gemini-4-hydrogen");
		const steps = convertInteractionSteps(supported, {
			messages: [
				{
					role: "user",
					content: [
						AUDIO,
						{ type: "video_data", data: "", mimeType: "video/mp4", url: "https://example.com/demo.mp4" },
					],
					timestamp: 1,
				},
			],
		});
		expect(steps).toEqual([
			{
				type: "user_input",
				content: [
					{ type: "audio", mime_type: "audio/mpeg", data: AUDIO.data },
					{ type: "video", mime_type: "video/mp4", uri: "https://example.com/demo.mp4" },
				],
			},
		]);

		const imageOnly = interactionsModel("gemini-nano-banana-3");
		const strippedSteps = convertInteractionSteps(imageOnly, {
			messages: [{ role: "user", content: [AUDIO, VIDEO], timestamp: 1 }],
		});
		expect(strippedSteps).toEqual([
			{
				type: "user_input",
				content: [
					{ type: "text", text: NON_AUDIO_PLACEHOLDER },
					{ type: "text", text: NON_VIDEO_PLACEHOLDER },
				],
			},
		]);
	});
});

describe("openai-completions and openai-responses media wire formatting", () => {
	it("selects input_audio vs audio_url, video_url vs input_video, and hoists tool media", () => {
		const openrouter = completionsModel({
			provider: "openrouter",
			id: "google/gemini-4-neon",
			baseUrl: "https://openrouter.ai/api/v1",
			input: ["text", "image", "audio", "video"],
		});
		const openrouterMessages = convertOpenAICompletionsMessages(
			openrouter,
			{
				messages: [
					{ role: "user", content: [AUDIO, VIDEO], timestamp: 1 },
					assistantMessage([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "clip.mp4" } }], {
						api: openrouter.api,
						provider: openrouter.provider,
						model: openrouter.id,
					}),
					toolResult("call_1", "", { content: [AUDIO, VIDEO] }),
				],
			},
			openrouter.compat,
		);
		expect(openrouterMessages[0]).toEqual({
			role: "user",
			content: [
				{ type: "input_audio", input_audio: { data: AUDIO.data, format: "mp3" } },
				{ type: "video_url", video_url: { url: `data:video/mp4;base64,${VIDEO.data}` } },
			],
		});
		expect(openrouterMessages[2]).toMatchObject({
			role: "tool",
			content: JSON.stringify({ output: "(see attached media)" }),
		});
		expect(openrouterMessages[3]).toEqual({
			role: "user",
			content: [
				{ type: "text", text: "Attached media from tool result:" },
				{ type: "input_audio", input_audio: { data: AUDIO.data, format: "mp3" } },
				{ type: "video_url", video_url: { url: `data:video/mp4;base64,${VIDEO.data}` } },
			],
		});

		const audioUrlModel = completionsModel({
			provider: "custom",
			id: "custom-audio-url",
			baseUrl: "https://example.com/v1",
			input: ["text", "audio"],
			compat: { openaiAudioInputFormat: "audio-url" },
		});
		expect(
			convertOpenAICompletionsMessages(
				audioUrlModel,
				{ messages: [{ role: "user", content: [AUDIO], timestamp: 1 }] },
				audioUrlModel.compat,
			)[0],
		).toEqual({
			role: "user",
			content: [{ type: "audio_url", audio_url: { url: `data:audio/mpeg;base64,${AUDIO.data}` } }],
		});

		const blobAudioWithUrl: AudioContent = {
			type: "audio",
			data: BLOB_REF,
			mimeType: "audio/mpeg",
			url: "https://example.com/clip.mp3",
		};
		const convertedInputAudio = convertOpenAICompletionsMessages(
			openrouter,
			{ messages: [{ role: "user", content: [blobAudioWithUrl], timestamp: 1 }] },
			openrouter.compat,
		)[0];
		expect(convertedInputAudio).toEqual({
			role: "user",
			content: [{ type: "text", text: UNRESOLVED_BLOB_AUDIO_PLACEHOLDER }],
		});
		expect(
			convertOpenAICompletionsMessages(
				audioUrlModel,
				{ messages: [{ role: "user", content: [blobAudioWithUrl], timestamp: 1 }] },
				audioUrlModel.compat,
			)[0],
		).toEqual({
			role: "user",
			content: [{ type: "audio_url", audio_url: { url: "https://example.com/clip.mp3" } }],
		});

		const llamaCpp = completionsModel({
			provider: "llama.cpp",
			id: "qwen3-omni-30b-a3b",
			baseUrl: "http://127.0.0.1:8080/v1",
			input: ["text", "image", "audio", "video"],
		});
		expect(
			convertOpenAICompletionsMessages(
				llamaCpp,
				{ messages: [{ role: "user", content: [VIDEO], timestamp: 1 }] },
				llamaCpp.compat,
			)[0],
		).toEqual({
			role: "user",
			content: [{ type: "input_video", input_video: { data: VIDEO.data } }],
		});
	});

	it("emits mm_processor_kwargs.use_audio_in_video on vLLM Qwen omni only when video hasAudio !== false", async () => {
		const vllmOmni = completionsModel({
			provider: "vllm",
			id: "Qwen/Qwen3-Omni-30B-A3B",
			baseUrl: "http://127.0.0.1:8000/v1",
			input: ["text", "image", "audio", "video"],
		});
		const withAudioPayload = await capturePayload(vllmOmni, {
			messages: [{ role: "user", content: [VIDEO], timestamp: 1 }],
		});
		expect(withAudioPayload.mm_processor_kwargs).toEqual({ use_audio_in_video: true });

		const silentPayload = await capturePayload(vllmOmni, {
			messages: [{ role: "user", content: [{ ...VIDEO, hasAudio: false }], timestamp: 1 }],
		});
		expect(silentPayload.mm_processor_kwargs).toBeUndefined();

		const vllmVl = completionsModel({
			provider: "vllm",
			id: "Qwen/Qwen3-VL-32B-Instruct",
			baseUrl: "http://127.0.0.1:8000/v1",
			input: ["text", "image", "video"],
		});
		const vlPayload = await capturePayload(vllmVl, {
			messages: [{ role: "user", content: [VIDEO], timestamp: 1 }],
		});
		expect(vlPayload.mm_processor_kwargs).toBeUndefined();
	});

	it("serializes OpenRouter Responses audio/video and strips when unsupported", () => {
		const openrouterGemini = openRouterResponsesModel("openrouter", "google/gemini-4-neon", [
			"text",
			"image",
			"audio",
			"video",
		]);
		const mediaOptions = {
			supportsVideo: true,
			audioInputFormat: "input-audio",
			allowedAudioFormats: ["wav", "mp3"],
		} as const;
		const image: ImageContent = { type: "image", data: "SU1BR0U=", mimeType: "image/png" };
		// Text keeps its order, images follow, then audio and video in source order.
		expect(
			convertResponsesInputContent([image, { type: "text", text: "look" }], true, false, false, true, false),
		).toEqual([
			{ type: "input_text", text: "look" },
			{ type: "input_image", detail: "auto", image_url: `data:image/png;base64,${image.data}` },
		]);
		expect(
			convertResponsesInputContent(
				[{ type: "text", text: "first clip" }, VIDEO, { type: "text", text: "then this narration" }, AUDIO, image],
				true,
				false,
				false,
				true,
				false,
				mediaOptions,
			),
		).toEqual([
			{ type: "input_text", text: "first clip" },
			{ type: "input_text", text: "then this narration" },
			{ type: "input_image", detail: "auto", image_url: `data:image/png;base64,${image.data}` },
			{ type: "input_video", video_url: `data:video/mp4;base64,${VIDEO.data}` },
			{ type: "input_audio", input_audio: { data: AUDIO.data, format: "mp3" } },
		]);

		// An audio format outside openaiAudioFormats becomes its own placeholder, not "does not support audio".
		const oggAudio: AudioContent = { type: "audio", data: "T0dH", mimeType: "audio/ogg" };
		expect(
			convertResponsesInputContent([{ type: "text", text: "listen" }, oggAudio], true, false, false, true, false, {
				...mediaOptions,
				allowedAudioFormats: openrouterGemini.compat.openaiAudioFormats,
			}),
		).toEqual([
			{ type: "input_text", text: "listen" },
			{ type: "input_text", text: UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER },
		]);

		// OpenRouter Responses tool output keeps function_call_output.output schema-valid and hoists audio/video to a follow-up user turn.
		const hoistedMedia: ResponseInputContent[] = [];
		const supportedTool = encodeResponsesToolResultOutput(
			toolResult("call_1", "ok", {
				// The caption must not carry the path: it is added after secrets are redacted from the messages.
				content: [
					{ type: "text", text: "ok" },
					AUDIO,
					{ ...VIDEO, sourcePath: "/home/me/secret-project/clip.mp4" },
				],
			}),
			openrouterGemini,
			false,
			hoistedMedia,
		);
		expect(supportedTool.output).toBe(
			JSON.stringify({
				output: "ok\n(audio attached in following user message)\n(video attached in following user message)",
			}),
		);
		expect(hoistedMedia).toEqual([
			{ type: "input_text", text: "Attached audio from tool:" },
			{ type: "input_audio", input_audio: { data: AUDIO.data, format: "mp3" } },
			{ type: "input_text", text: "Attached video from tool:" },
			{ type: "input_video", video_url: `data:video/mp4;base64,${VIDEO.data}` },
		]);

		const responsesBatch = buildResponsesInput({
			model: openrouterGemini,
			strictResponsesPairing: true,
			supportsImageDetailOriginal: false,
			context: {
				messages: [
					{ role: "user", content: "Inspect both", timestamp: 1 },
					assistantMessage(
						[
							{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "clip.mp4" } },
							{ type: "toolCall", id: "call_2", name: "read", arguments: { path: "note.txt" } },
						],
						{ api: openrouterGemini.api, provider: openrouterGemini.provider, model: openrouterGemini.id },
					),
					toolResult("call_1", "ok", { content: [{ type: "text", text: "clip" }, VIDEO] }),
					toolResult("call_2", "note", { content: [{ type: "text", text: "note" }, oggAudio] }),
				],
			},
		});
		expect(responsesBatch.slice(-3)).toEqual([
			{
				type: "function_call_output",
				call_id: "call_1",
				output: JSON.stringify({ output: "clip\n(video attached in following user message)" }),
			},
			{
				type: "function_call_output",
				call_id: "call_2",
				output: JSON.stringify({ output: `note\n${UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER}` }),
			},
			{
				role: "user",
				content: [
					{ type: "input_text", text: "Attached video from tool:" },
					{ type: "input_video", video_url: `data:video/mp4;base64,${VIDEO.data}` },
				],
			},
		]);

		const gpt52 = openRouterResponsesModel("openai", "gpt-5.2", ["text", "image"]);
		const strippedHoisted: ResponseInputContent[] = [];
		const strippedTool = encodeResponsesToolResultOutput(
			toolResult("call_1", "ok", { content: [{ type: "text", text: "ok" }, AUDIO, VIDEO] }),
			gpt52,
			false,
			strippedHoisted,
		);
		expect(strippedTool.output).toBe(`ok\n${NON_AUDIO_PLACEHOLDER}\n${NON_VIDEO_PLACEHOLDER}`);
		expect(strippedHoisted).toEqual([]);
	});

	it("serializes Google Interactions static processing clip bounds and hoists clipped tool-result video", () => {
		const g4 = interactionsModel("gemini-4-hydrogen");
		const clippedUri: VideoDataContent = {
			type: "video_data",
			data: "",
			mimeType: "video/mp4",
			url: "https://example.com/demo.mp4",
			startOffsetSec: 10,
			endOffsetSec: 20,
			fps: 2,
		};
		const clippedInline: VideoDataContent = {
			...VIDEO,
			startOffsetSec: 1.5,
			endOffsetSec: 4.25,
			fps: 3,
		};
		const userSteps = convertInteractionSteps(g4, {
			messages: [{ role: "user", content: [clippedUri, clippedInline], timestamp: 1 }],
		});
		expect(userSteps).toEqual([
			{
				type: "user_input",
				content: [
					{
						type: "video",
						mime_type: "video/mp4",
						uri: "https://example.com/demo.mp4",
						processing: { type: "static", start_offset: "10s", end_offset: "20s", fps: 2 },
					},
					{
						type: "video",
						mime_type: "video/mp4",
						data: VIDEO.data,
						processing: { type: "static", start_offset: "1.5s", end_offset: "4.25s", fps: 3 },
					},
				],
			},
		]);

		const toolSteps = convertInteractionSteps(g4, {
			messages: [
				{ role: "user", content: "Inspect clip", timestamp: 1 },
				assistantMessage([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "clip.mp4" } }], {
					api: g4.api,
					provider: g4.provider,
					model: g4.id,
				}),
				toolResult("call_1", "ok", { content: [{ type: "text", text: "ok" }, clippedUri] }),
			],
		});
		expect(toolSteps.slice(-2)).toEqual([
			{ type: "function_result", call_id: "call_1", name: "tool", is_error: false, result: "ok" },
			{
				type: "user_input",
				content: [
					{ type: "text", text: "Tool result media:" },
					{
						type: "video",
						mime_type: "video/mp4",
						uri: "https://example.com/demo.mp4",
						processing: { type: "static", start_offset: "10s", end_offset: "20s", fps: 2 },
					},
				],
			},
		]);
	});

	it("gates use_audio_in_video on the encoded request and honors effective per-request compat", async () => {
		const vllmOmni = completionsModel({
			provider: "vllm",
			id: "Qwen/Qwen3-Omni-30B-A3B",
			baseUrl: "http://127.0.0.1:8000/v1",
			input: ["text", "image", "audio", "video"],
		});
		// Mixed video + standalone audio in the encoded request must NOT enable use_audio_in_video.
		const mixedPayload = await capturePayload(vllmOmni, {
			messages: [{ role: "user", content: [VIDEO, AUDIO], timestamp: 1 }],
		});
		expect(mixedPayload.mm_processor_kwargs).toBeUndefined();
	});

	it("sends only wav and mp3 as Chat Completions input_audio unless the host opts into more formats", () => {
		const m4a: AudioContent = { type: "audio", data: "TTRB", mimeType: "audio/mp4" };
		const flac: AudioContent = { type: "audio", data: "RkxBQw==", mimeType: "audio/flac" };
		const defaultHost = completionsModel({
			provider: "custom",
			id: "audio-model",
			baseUrl: "https://example.com/v1",
			input: ["text", "audio"],
		});
		const converted = convertOpenAICompletionsMessages(
			defaultHost,
			{
				messages: [
					{ role: "user", content: [AUDIO, m4a, flac], timestamp: 1 },
					assistantMessage([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.flac" } }], {
						api: defaultHost.api,
						provider: defaultHost.provider,
						model: defaultHost.id,
					}),
					toolResult("call_1", "a.flac", { content: [{ type: "text", text: "a.flac" }, flac] }),
				],
			},
			defaultHost.compat,
		);
		expect(converted[0]).toEqual({
			role: "user",
			content: [
				{ type: "input_audio", input_audio: { data: AUDIO.data, format: "mp3" } },
				{ type: "text", text: UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER },
			],
		});
		expect(converted[2]).toMatchObject({
			role: "tool",
			content: `a.flac\n${UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER}`,
		});
		expect(converted).toHaveLength(3);

		// An audio_url host that lists m4a receives it as a data URL.
		const audioUrlHost = completionsModel({
			provider: "custom",
			id: "audio-url-model",
			baseUrl: "https://example.com/v1",
			input: ["text", "audio"],
			compat: { openaiAudioInputFormat: "audio-url", openaiAudioFormats: ["wav", "mp3", "m4a"] },
		});
		expect(
			convertOpenAICompletionsMessages(
				audioUrlHost,
				{ messages: [{ role: "user", content: [m4a], timestamp: 1 }] },
				audioUrlHost.compat,
			)[0],
		).toEqual({
			role: "user",
			content: [{ type: "audio_url", audio_url: { url: `data:audio/mp4;base64,${m4a.data}` } }],
		});

		// input_audio cannot carry flac even when the host lists it.
		const flacListed = completionsModel({
			provider: "custom",
			id: "audio-model",
			baseUrl: "https://example.com/v1",
			input: ["text", "audio"],
			compat: { openaiAudioFormats: ["wav", "mp3", "flac"] },
		});
		expect(
			convertOpenAICompletionsMessages(
				flacListed,
				{ messages: [{ role: "user", content: [flac], timestamp: 1 }] },
				flacListed.compat,
			)[0],
		).toEqual({ role: "user", content: [{ type: "text", text: UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER }] });
	});
});

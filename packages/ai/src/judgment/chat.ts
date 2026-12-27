/**
 * {@link TextBackend} over a chat model: the bridge that lets any smol/tiny
 * LLM serve {@link TextJudge} when no native judgment provider is configured.
 *
 * Forwards only wire-verified inline image and audio blocks (never silently
 * substituting transcripts, contact sheets, or text extractions for video or PDFs).
 */
import { type } from "@oh-my-pi/omptype";
import * as AIError from "../error";
import { retryTransientCompletion } from "../oneshot-retry";
import {
	inlineMediaBudget,
	sendsAudioInputOnWire,
	sendsImageInputOnWire,
	takesResponsesAudio,
} from "../providers/vision-guard";
import { completeSimple } from "../stream";
import type { Api, AssistantMessage, Model, SimpleStreamOptions, Tool, UserContentBlock } from "../types";
import type { TextBackend, TextCompletion, TextPrompt } from "./text";
import type { JudgeOptions, JudgmentCapabilities, JudgmentMediaInputBounds } from "./types";

export const JUDGMENT_CHAT_MAX_TOKENS = 4096;

/** Exact audio MIME types encoded by `convertCompletionsAudio` without substituting an omission notice. */
const CHAT_COMPLETIONS_AUDIO_MIMES = ["audio/wav", "audio/x-wav", "audio/wave", "audio/mpeg", "audio/mp3"] as const;

/** Native audio MIME types encoded by `convertResponsesInputAudio`. */
const RESPONSES_AUDIO_MIMES = ["audio/wav", "audio/mpeg", "audio/mp4", "audio/webm", "audio/ogg", "audio/pcm"] as const;

/** Native audio MIME types accepted by Google chat APIs (`google-generative-ai`, `google-vertex`, `google-interactions`). */
const GOOGLE_CHAT_AUDIO_MIMES = [
	"audio/wav",
	"audio/mp3",
	"audio/mpeg",
	"audio/mp4",
	"audio/m4a",
	"audio/aiff",
	"audio/aac",
	"audio/ogg",
	"audio/flac",
	"audio/opus",
	"audio/webm",
] as const;

function chatAudioBounds(model: Model<Api>): JudgmentMediaInputBounds | undefined {
	if (!sendsAudioInputOnWire(model)) return undefined;
	if (model.api === "openai-completions") {
		return { mimeTypes: CHAT_COMPLETIONS_AUDIO_MIMES };
	}
	if (takesResponsesAudio(model.api)) {
		return { mimeTypes: RESPONSES_AUDIO_MIMES };
	}
	if (model.api === "google-generative-ai" || model.api === "google-vertex" || model.api === "google-interactions") {
		return { mimeTypes: GOOGLE_CHAT_AUDIO_MIMES };
	}
	return undefined;
}

const SUBMIT_JUDGMENT: Tool = {
	name: "submit_judgment",
	description: "Submit the exact requested answer label, or the requested question-id lines for a batched judgment.",
	parameters: type({ answer: "string" }),
	strict: true,
};

export type ChatTextBackendOptions = Pick<SimpleStreamOptions, "apiKey" | "sessionId" | "metadata"> & {
	/** Receives every completed attempt (including transient failures) for usage accounting. */
	onAttempt?: (message: AssistantMessage) => void;
};

/** Resolve multimodal capabilities supported on the wire by a chat judgment model. */
export function resolveChatJudgmentCapabilities(model: Model<Api>): JudgmentCapabilities {
	const supportsImages = sendsImageInputOnWire(model);
	const audio = chatAudioBounds(model);
	const supportsAudio = audio !== undefined;
	return {
		modalities: {
			...(supportsImages && { image: { supportsDetail: true } }),
			...(audio && { audio }),
		},
		questionTypes: ["noul", "choice", "score"],
		allowsMediaOnly: supportsImages || supportsAudio,
		...(supportsAudio && { limits: { maxInlineBytes: inlineMediaBudget(model) } }),
		upload: "none",
	};
}

/** Chat completions with reasoning disabled, temperature 0, and transient-failure retry. */
export function chatTextBackend(model: Model<Api>, options: ChatTextBackendOptions): TextBackend {
	const capabilities = resolveChatJudgmentCapabilities(model);
	const supportsImages = capabilities.modalities.image !== undefined;
	const supportsAudio = capabilities.modalities.audio !== undefined;
	return {
		api: model.api,
		provider: model.provider,
		model: model.id,
		capabilities,
		...(supportsImages ? { supportsImages: true } : {}),
		...(supportsAudio ? { supportsAudio: true } : {}),
		parseRetries: 2,
		async complete(prompt: TextPrompt, judge: JudgeOptions): Promise<TextCompletion> {
			const contentBlocks: UserContentBlock[] = [{ type: "text", text: prompt.user }];
			if (prompt.media?.length) {
				for (const item of prompt.media) {
					if (item.type === "image") {
						if (!supportsImages) {
							throw new AIError.ValidationError(
								`Chat judgment backend ${model.provider}/${model.id} does not support image inputs`,
							);
						}
						contentBlocks.push({
							type: "image",
							data: item.data,
							mimeType: item.mimeType,
							...(item.detail !== undefined && { detail: item.detail }),
						});
					} else if (item.type === "audio") {
						if (!supportsAudio) {
							throw new AIError.ValidationError(
								`Chat judgment backend ${model.provider}/${model.id} does not support audio inputs`,
							);
						}
						contentBlocks.push({
							type: "audio",
							data: item.data,
							mimeType: item.mimeType,
						});
					} else {
						throw new AIError.ValidationError(
							`Chat judgment backend ${model.provider}/${model.id} does not support ${item.type} inputs`,
						);
					}
				}
			} else if (prompt.images?.length) {
				if (!supportsImages) {
					throw new AIError.ValidationError(
						`Chat judgment backend ${model.provider}/${model.id} does not support image inputs`,
					);
				}
				contentBlocks.push(...prompt.images);
			}
			const response = await retryTransientCompletion(
				() =>
					completeSimple(
						model,
						{
							systemPrompt: [prompt.system],
							messages: [
								{
									role: "user",
									content: contentBlocks.length > 1 ? contentBlocks : prompt.user,
									timestamp: Date.now(),
								},
							],
							tools: prompt.retry ? [SUBMIT_JUDGMENT] : undefined,
						},
						{
							apiKey: options.apiKey,
							sessionId: options.sessionId,
							metadata: options.metadata,
							maxTokens: JUDGMENT_CHAT_MAX_TOKENS,
							temperature: 0,
							disableReasoning: true,
							toolChoice: prompt.retry ? { type: "function", name: SUBMIT_JUDGMENT.name } : undefined,
							signal: judge.signal,
							oneOff: true,
						},
					),
				{ signal: judge.signal, provider: model.provider, baseUrl: model.baseUrl, onAttempt: options.onAttempt },
			);
			if (response.stopReason === "aborted" || judge.signal?.aborted) {
				throw judge.signal?.reason instanceof Error
					? judge.signal.reason
					: new AIError.AbortError("judgment: completion aborted");
			}
			if (response.stopReason === "error") {
				throw new AIError.ProviderResponseError(response.errorMessage ?? "unknown error", {
					provider: model.provider,
				});
			}
			let text = "";
			for (const block of response.content) {
				if (block.type === "text") text += (text ? " " : "") + block.text;
				if (prompt.retry && block.type === "toolCall" && block.name === SUBMIT_JUDGMENT.name) {
					const answer = block.arguments.answer;
					if (typeof answer === "string") text += (text ? " " : "") + answer;
				}
			}
			return { text: text.trim(), usage: response.usage };
		},
	};
}

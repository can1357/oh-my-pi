import { $env } from "@oh-my-pi/pi-utils";
import type {
	Api,
	AudioContent,
	ImageContent,
	Model,
	TextContent,
	UserContentBlock,
	VideoReferenceContent,
} from "../types";
import { isUnresolvedBlobRef } from "../utils/blob-ref";
import { reachesBudgetedHost } from "./anthropic-state";
import { resolveInlineMediaByteBudget } from "@oh-my-pi/pi-catalog/compat/request-size";

export const NON_VISION_IMAGE_PLACEHOLDER = "[image omitted: model does not support vision]";
export const NON_AUDIO_PLACEHOLDER = "[audio omitted: model does not support audio]";
export const NON_VIDEO_PLACEHOLDER = "[video omitted: model does not support video]";

/** A video whose bytes this request carries. */
export type InlineVideo = VideoReferenceContent & { data: string };

/** Which inline media a request carries besides images. */
export interface InlineMedia {
	audio?: boolean;
	video?: boolean;
}

/**
 * Replace media the request does not carry with fallbacks: a video becomes its
 * contact sheet, or a note without one, and audio becomes a note. Returns the
 * original array if no blocks need replacing.
 */
export function flattenFallbackMediaBlocks(
	content: ReadonlyArray<UserContentBlock>,
): ReadonlyArray<TextContent | ImageContent>;
export function flattenFallbackMediaBlocks(
	content: ReadonlyArray<UserContentBlock>,
	keep: InlineMedia,
): ReadonlyArray<TextContent | ImageContent | AudioContent | InlineVideo>;
export function flattenFallbackMediaBlocks(
	content: ReadonlyArray<UserContentBlock>,
	keep: InlineMedia = {},
): ReadonlyArray<UserContentBlock> {
	const fallback = (block: UserContentBlock): UserContentBlock => {
		if (block.type === "video" && !(keep.video && block.data)) {
			return block.preview ?? { type: "text", text: NON_VIDEO_PLACEHOLDER };
		}
		if (block.type === "audio" && !(keep.audio && !isUnresolvedBlobRef(block.data))) {
			return { type: "text", text: NON_AUDIO_PLACEHOLDER };
		}
		return block;
	};
	return content.some(block => fallback(block) !== block) ? content.map(fallback) : content;
}

export function partitionVisionContent(
	content: ReadonlyArray<UserContentBlock>,
	supportsImages: boolean,
): {
	textBlocks: TextContent[];
	imageBlocks: ImageContent[];
	omittedImages: boolean;
} {
	const flattened = flattenFallbackMediaBlocks(content);
	const textBlocks = flattened.filter((block): block is TextContent => block.type === "text");
	const imageBlocks = flattened.filter((block): block is ImageContent => block.type === "image");
	return {
		textBlocks,
		imageBlocks: supportsImages ? imageBlocks : [],
		omittedImages: !supportsImages && imageBlocks.length > 0,
	};
}

export function joinTextWithImagePlaceholder(text: string, omittedImages: boolean): string {
	const parts: string[] = [];
	if (text.length > 0) {
		parts.push(text);
	}
	if (omittedImages) {
		parts.push(NON_VISION_IMAGE_PLACEHOLDER);
	}
	return parts.join("\n");
}

/**
 * Evaluates whether an OpenAI-compatible Chat Completions model genuinely
 * supports multimodal image inputs on the wire. Defensive guards override
 * misconfigured provider descriptors or user model entries (e.g. text-only
 * DashScope Qwen SKUs, DeepSeek models) whose endpoints reject `image_url`.
 */
export function isOpenAICompletionsVisionSupported(model: Model<"openai-completions" | "openrouter">): boolean {
	if (!model.input.includes("image")) return false;
	if (model.compat.stripImageInput) return false;
	return true;
}

/**
 * Whether the transport that will carry `model` sends image content on the wire.
 *
 * The `pi-native` transport forwards the original context (images included) to
 * the gateway, which resolves its own model server-side, so the Chat
 * Completions guard below never runs client-side and the declared input
 * applies. Otherwise the OpenAI Chat Completions path applies the text-only
 * guard, as does the OpenRouter chat fallback (`PI_OPENROUTER_RESPONSES=0`,
 * which dispatches `openrouter` models through `streamOpenAICompletions`);
 * every other API ships the modalities the model declares. Callers that report
 * or gate on the wire (for example the `omp models` table) read this
 * predicate; declared capability reads `model.input`.
 */
export function sendsImageInputOnWire(model: Model<Api>): boolean {
	if (model.transport === "pi-native") return model.input.includes("image");
	if (isGuardedCompletionsTransport(model)) return isOpenAICompletionsVisionSupported(model);
	return model.input.includes("image");
}

/** True for the transports that encode through the Chat Completions guard. */
function isGuardedCompletionsTransport(model: Model<Api>): model is Model<"openai-completions" | "openrouter"> {
	if (model.api === "openai-completions") return true;
	return model.api === "openrouter" && $env.PI_OPENROUTER_RESPONSES === "0";
}

const INLINE_MEDIA_APIS: Partial<Record<Api, true>> = {
	"google-generative-ai": true,
	"google-vertex": true,
	"google-interactions": true,
	"openai-completions": true,
};

/** Whether the transport carrying `model` sends inline audio. */
export function sendsAudioInputOnWire(model: Model<Api>): boolean {
	return model.input.includes("audio") && (INLINE_MEDIA_APIS[model.api] ?? takesResponsesAudio(model.api));
}

/** Whether `api` is an OpenAI Responses API, which takes M4A, Ogg and WebM audio besides MP3 and WAV. */
export function takesResponsesAudio(api: Api): boolean {
	return api === "openai-responses" || api === "openai-codex-responses" || api === "azure-openai-responses";
}

/** Whether the transport carrying `model` sends inline video. */
export function sendsVideoInputOnWire(model: Model<Api>): boolean {
	return model.input.includes("video") && INLINE_MEDIA_APIS[model.api] === true;
}

/** The highest rate Google samples a video at. */
export const MAX_VIDEO_SAMPLING_FPS = 24;

/** Whether the transport carrying `model` sends a video with the frame rate to look at it (`samplingFps`). */
export function takesVideoSamplingRate(model: Model<Api>): boolean {
	return (
		sendsVideoInputOnWire(model) &&
		(model.api === "google-generative-ai" || model.api === "google-vertex" || model.api === "google-interactions")
	);
}

/** Inline audio and video one request carries when no rule names a limit; Gemini takes 20 MiB requests. */
const DEFAULT_MEDIA_BUDGET = 20 * 1024 * 1024;

/** Most base64 characters of inline audio and video one request to `model` carries. */
export function inlineMediaBudget(model: Model<Api>): number {
	return resolveInlineMediaByteBudget(model, reachesBudgetedHost(model)) ?? DEFAULT_MEDIA_BUDGET;
}

/** Base64 characters `bytes` bytes encode to. */
export function base64Length(bytes: number): number {
	return Math.ceil(bytes / 3) * 4;
}

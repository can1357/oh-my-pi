import { $env } from "@oh-my-pi/pi-utils";
import type {
	Api,
	AudioContent,
	ImageContent,
	MediaContent,
	Model,
	TextContent,
	UserContentBlock,
	VideoDataContent,
} from "../types";

export const NON_VISION_IMAGE_PLACEHOLDER = "[image omitted: model does not support vision]";
export const NON_AUDIO_PLACEHOLDER = "[audio omitted: model does not support audio]";
export const NON_VIDEO_PLACEHOLDER = "[video omitted: model does not support video]";
export const UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER = "[audio omitted: audio format not accepted by this model]";

/**
 * Gemini APIs: they send inline audio and video natively and are the only
 * wires that carry `video_data` clip offsets (`startOffsetSec`, `endOffsetSec`,
 * `fps`) as video metadata; every other wire sends the whole clip.
 */
const GEMINI_MEDIA_APIS: Partial<Record<Api, true>> = {
	"google-generative-ai": true,
	"google-vertex": true,
	"google-interactions": true,
};

/** Whether requests on `api` trim `video_data` to its clip offsets. */
export function honorsVideoClipOffsets(api: Api | undefined): boolean {
	return api !== undefined && GEMINI_MEDIA_APIS[api] === true;
}

/** Whether `block` is a `video_data` clip carrying offsets or a frame rate for the provider to apply. */
export function hasVideoClipMetadata(block: UserContentBlock): boolean {
	return (
		block.type === "video_data" &&
		(block.startOffsetSec !== undefined || block.endOffsetSec !== undefined || block.fps !== undefined)
	);
}

export interface MediaSupport {
	image: boolean;
	audio: boolean;
	video: boolean;
}

export interface OmittedMediaFlags {
	omittedImages?: boolean;
	omittedAudio?: boolean;
	/** Audio the model takes, in a format its wire does not accept. */
	omittedAudioFormat?: boolean;
	omittedVideo?: boolean;
}

export interface PartitionedMediaContent {
	textBlocks: TextContent[];
	imageBlocks: ImageContent[];
	audioBlocks: AudioContent[];
	videoBlocks: VideoDataContent[];
	mediaBlocks: MediaContent[];
	omittedImages: boolean;
	omittedAudio: boolean;
	omittedVideo: boolean;
}

/**
 * Flatten `audio`, `video`, and `video_data` blocks for providers that only speak
 * text + images: videos degrade to their contact-sheet preview image (if present)
 * and audio degrades to a placeholder note. Returns the original array when no
 * audio or video blocks appear.
 */
export function flattenFallbackMediaBlocks(
	content: ReadonlyArray<UserContentBlock>,
): ReadonlyArray<TextContent | ImageContent> {
	if (!content.some(block => block.type === "audio" || block.type === "video" || block.type === "video_data")) {
		return content as ReadonlyArray<TextContent | ImageContent>;
	}
	const out: Array<TextContent | ImageContent> = [];
	for (const block of content) {
		if (block.type === "text" || block.type === "image") {
			out.push(block);
		} else if (block.type === "video" || block.type === "video_data") {
			if (block.preview) out.push(block.preview);
			else out.push({ type: "text", text: NON_VIDEO_PLACEHOLDER });
		} else if (block.type === "audio") {
			out.push({ type: "text", text: NON_AUDIO_PLACEHOLDER });
		}
	}
	return out;
}

export function partitionMediaContent(
	content: ReadonlyArray<UserContentBlock>,
	support: MediaSupport,
): PartitionedMediaContent {
	const textBlocks: TextContent[] = [];
	const imageBlocks: ImageContent[] = [];
	const audioBlocks: AudioContent[] = [];
	const videoBlocks: VideoDataContent[] = [];
	const mediaBlocks: MediaContent[] = [];
	let omittedImages = false;
	let omittedAudio = false;
	let omittedVideo = false;
	for (const block of content) {
		switch (block.type) {
			case "text":
				textBlocks.push(block);
				break;
			case "image":
				if (support.image) {
					imageBlocks.push(block);
					mediaBlocks.push(block);
				} else {
					omittedImages = true;
				}
				break;
			case "audio":
				if (support.audio) {
					audioBlocks.push(block);
					mediaBlocks.push(block);
				} else {
					omittedAudio = true;
				}
				break;
			case "video_data":
				if (support.video) {
					videoBlocks.push(block);
					mediaBlocks.push(block);
				} else if (block.preview) {
					if (support.image) {
						imageBlocks.push(block.preview);
						mediaBlocks.push(block.preview);
					} else {
						omittedImages = true;
					}
				} else {
					omittedVideo = true;
				}
				break;
			case "video":
				// Client video references are handled by Responses `video_read`; other routes degrade to preview.
				if (block.preview) {
					if (support.image) {
						imageBlocks.push(block.preview);
						mediaBlocks.push(block.preview);
					} else {
						omittedImages = true;
					}
				} else {
					omittedVideo = true;
				}
				break;
		}
	}
	return {
		textBlocks,
		imageBlocks,
		audioBlocks,
		videoBlocks,
		mediaBlocks,
		omittedImages,
		omittedAudio,
		omittedVideo,
	};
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

export function mediaOmissionPlaceholders(omitted: OmittedMediaFlags): string[] {
	const placeholders: string[] = [];
	if (omitted.omittedImages) placeholders.push(NON_VISION_IMAGE_PLACEHOLDER);
	if (omitted.omittedAudio) placeholders.push(NON_AUDIO_PLACEHOLDER);
	if (omitted.omittedAudioFormat) placeholders.push(UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER);
	if (omitted.omittedVideo) placeholders.push(NON_VIDEO_PLACEHOLDER);
	return placeholders;
}

export function joinTextWithMediaPlaceholders(text: string, omitted: OmittedMediaFlags): string {
	const parts: string[] = [];
	if (text.length > 0) {
		parts.push(text);
	}
	parts.push(...mediaOmissionPlaceholders(omitted));
	return parts.join("\n");
}

/** Strip flags a request may add on top of the catalog's (e.g. `whenThinking` overlays in the effective compat). */
export interface OpenAICompletionsMediaStripFlags {
	stripImageInput?: boolean;
	stripAudioInput?: boolean;
	stripVideoInput?: boolean;
}

/**
 * Evaluates whether an OpenAI-compatible Chat Completions model genuinely
 * supports multimodal image inputs on the wire. Defensive guards override
 * misconfigured provider descriptors or user model entries (e.g. text-only
 * DashScope Qwen SKUs, DeepSeek models) whose endpoints reject `image_url`.
 * The catalog's flags on `model.compat` always apply; `effective` can only strip more.
 */
export function isOpenAICompletionsVisionSupported(
	model: Model<"openai-completions" | "openrouter">,
	effective?: OpenAICompletionsMediaStripFlags,
): boolean {
	if (!model.input.includes("image")) return false;
	return !(model.compat.stripImageInput || effective?.stripImageInput);
}

export function isOpenAICompletionsAudioSupported(
	model: Model<"openai-completions" | "openrouter">,
	effective?: OpenAICompletionsMediaStripFlags,
): boolean {
	if (!model.input.includes("audio")) return false;
	return !(model.compat.stripAudioInput || effective?.stripAudioInput);
}

export function isOpenAICompletionsVideoSupported(
	model: Model<"openai-completions" | "openrouter">,
	effective?: OpenAICompletionsMediaStripFlags,
): boolean {
	if (!model.input.includes("video")) return false;
	return !(model.compat.stripVideoInput || effective?.stripVideoInput);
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

/** Whether the transport carrying `model` sends inline `audio` blocks on the wire. */
export function sendsAudioInputOnWire(model: Model<Api>): boolean {
	if (model.transport === "pi-native") return model.input.includes("audio");
	if (!model.input.includes("audio")) return false;
	if (model.compat && "stripAudioInput" in model.compat && model.compat.stripAudioInput) return false;
	if (isGuardedCompletionsTransport(model)) return isOpenAICompletionsAudioSupported(model);
	if (GEMINI_MEDIA_APIS[model.api]) return true;
	switch (model.api) {
		case "openrouter":
		case "openai-codex-responses":
		case "azure-openai-responses":
			return true;
		case "openai-responses":
			return !(
				model.compat &&
				"supportsResponsesAudioInput" in model.compat &&
				model.compat.supportsResponsesAudioInput === false
			);
		default:
			return false;
	}
}

/** Whether the transport carrying `model` sends inline `video_data` blocks on the wire. */
export function sendsVideoInputOnWire(model: Model<Api>): boolean {
	if (model.transport === "pi-native") return model.input.includes("video");
	if (!model.input.includes("video")) return false;
	if (model.compat && "stripVideoInput" in model.compat && model.compat.stripVideoInput) return false;
	if (isGuardedCompletionsTransport(model)) return isOpenAICompletionsVideoSupported(model);
	if (GEMINI_MEDIA_APIS[model.api]) return true;
	switch (model.api) {
		case "openrouter":
			return true;
		case "openai-responses":
			return Boolean(
				model.compat && "supportsResponsesVideoInput" in model.compat && model.compat.supportsResponsesVideoInput,
			);
		default:
			return false;
	}
}
/** True for the transports that encode through the Chat Completions guard. */
function isGuardedCompletionsTransport(model: Model<Api>): model is Model<"openai-completions" | "openrouter"> {
	if (model.api === "openai-completions") return true;
	return model.api === "openrouter" && $env.PI_OPENROUTER_RESPONSES === "0";
}

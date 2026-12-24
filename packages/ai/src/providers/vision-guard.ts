import { $env } from "@oh-my-pi/pi-utils";
import { getCustomApi } from "../api-registry";
import type {
	Api,
	ImageContent,
	MediaContent,
	Model,
	TextContent,
	UserContentBlock,
	VideoReferenceContent,
} from "../types";
import { isOpenAIAudioFormatAllowed } from "../utils/audio-mime";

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

/** What one request may carry natively; {@link wireMediaSupport} reads it from a model. */
export interface MediaSupport {
	image: boolean;
	audio: boolean;
	/** Inline `video_data` clips. */
	video: boolean;
	/** `openaiAudioFormats` allowlist; unset accepts every format. */
	audioFormats?: readonly string[];
}

export interface OmittedMediaFlags {
	omittedImages?: boolean;
	omittedAudio?: boolean;
	/** Audio the model takes, in a format its wire does not accept. */
	omittedAudioFormat?: boolean;
	omittedVideo?: boolean;
}

type MediaOmission = keyof OmittedMediaFlags;

/** The text standing in for each kind of omitted media, in the order requests list them. */
export const MEDIA_OMISSION_PLACEHOLDERS: Record<MediaOmission, string> = {
	omittedImages: NON_VISION_IMAGE_PLACEHOLDER,
	omittedAudio: NON_AUDIO_PLACEHOLDER,
	omittedAudioFormat: UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER,
	omittedVideo: NON_VIDEO_PLACEHOLDER,
};

/**
 * The block to encode for `block` under `support`: itself when the request
 * carries it, a video's contact-sheet preview when it does not, or which
 * omission to report when nothing can be sent. `videoRead` marks a request that
 * carries client-side `video` references (Responses `video_read`).
 */
export function degradeMediaBlock(
	block: MediaContent | VideoReferenceContent,
	support: MediaSupport & { videoRead?: undefined },
): MediaContent | MediaOmission;
export function degradeMediaBlock(
	block: MediaContent | VideoReferenceContent,
	support: MediaSupport & { videoRead: boolean },
): MediaContent | VideoReferenceContent | MediaOmission;
export function degradeMediaBlock(
	block: MediaContent | VideoReferenceContent,
	support: MediaSupport & { videoRead?: boolean },
): MediaContent | VideoReferenceContent | MediaOmission {
	switch (block.type) {
		case "image":
			return support.image ? block : "omittedImages";
		case "audio":
			if (!support.audio) return "omittedAudio";
			return isOpenAIAudioFormatAllowed(support.audioFormats, block.mimeType) ? block : "omittedAudioFormat";
		case "video_data":
		case "video":
			if (block.type === "video" ? support.videoRead : support.video) return block;
			if (!block.preview) return "omittedVideo";
			return support.image ? block.preview : "omittedImages";
	}
}

const IMAGES_ONLY = { image: true, audio: false, video: false } as const;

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
		if (block.type === "text") {
			out.push(block);
			continue;
		}
		const sent = degradeMediaBlock(block, IMAGES_ONLY);
		if (typeof sent === "string") out.push({ type: "text", text: MEDIA_OMISSION_PLACEHOLDERS[sent] });
		else if (sent.type === "image") out.push(sent);
	}
	return out;
}

/** Split `content` into its text and the media `support` lets the request carry. */
export function partitionMediaContent(
	content: ReadonlyArray<UserContentBlock>,
	support: MediaSupport,
): { textBlocks: TextContent[]; mediaBlocks: MediaContent[]; omitted: OmittedMediaFlags } {
	const textBlocks: TextContent[] = [];
	const mediaBlocks: MediaContent[] = [];
	const omitted: OmittedMediaFlags = {};
	for (const block of content) {
		if (block.type === "text") {
			textBlocks.push(block);
			continue;
		}
		const sent = degradeMediaBlock(block, support);
		if (typeof sent === "string") omitted[sent] = true;
		else mediaBlocks.push(sent);
	}
	return { textBlocks, mediaBlocks, omitted };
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

/** `content` as one string for a wire whose field is plain text, each media block named like `[image/png image]`. */
export function describeContentAsText(content: ReadonlyArray<UserContentBlock>): string {
	return content
		.map(block =>
			block.type === "text"
				? block.text
				: `[${block.mimeType} ${block.type === "video_data" ? "video" : block.type}]`,
		)
		.join("\n");
}

/** Text of a tool result that holds only `media` (never empty), which its request carries elsewhere. */
export function attachedMediaSummary(media: ReadonlyArray<MediaContent>): string {
	const type = media[0]!.type;
	if (media.some(item => item.type !== type)) return "(see attached media)";
	return `(see attached ${type === "video_data" ? "video" : type})`;
}

export function mediaOmissionPlaceholders(omitted: OmittedMediaFlags): string[] {
	const placeholders: string[] = [];
	for (const kind in MEDIA_OMISSION_PLACEHOLDERS) {
		if (omitted[kind as MediaOmission]) placeholders.push(MEDIA_OMISSION_PLACEHOLDERS[kind as MediaOmission]);
	}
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

/**
 * Evaluates whether an OpenAI-compatible Chat Completions model genuinely
 * supports multimodal image inputs on the wire. Defensive guards override
 * misconfigured provider descriptors or user model entries (e.g. text-only
 * DashScope Qwen SKUs, DeepSeek models) whose endpoints reject `image_url`.
 * The catalog's flags on `model.compat` always apply; `effective`, a request's compat
 * with its overlays (e.g. `whenThinking`), can only strip more.
 */
export function isOpenAICompletionsVisionSupported(
	model: Model<"openai-completions" | "openrouter">,
	effective?: { stripImageInput?: boolean },
): boolean {
	if (!model.input.includes("image")) return false;
	return !(model.compat?.stripImageInput || effective?.stripImageInput);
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
	if (!model.input.includes("audio")) return false;
	if (model.transport === "pi-native" || isGuardedCompletionsTransport(model) || GEMINI_MEDIA_APIS[model.api]) {
		return true;
	}
	switch (model.api) {
		case "openrouter":
		case "openai-codex-responses":
		case "azure-openai-responses":
		case "openai-responses":
			return Boolean(
				model.compat && "supportsResponsesAudioInput" in model.compat && model.compat.supportsResponsesAudioInput,
			);
		// An extension-registered API owns its stream function, so it encodes
		// the media its models declare.
		default:
			return getCustomApi(model.api) !== undefined;
	}
}

/** Whether the transport carrying `model` sends inline `video_data` blocks on the wire. */
export function sendsVideoInputOnWire(model: Model<Api>): boolean {
	if (!model.input.includes("video")) return false;
	if (model.transport === "pi-native" || isGuardedCompletionsTransport(model) || GEMINI_MEDIA_APIS[model.api]) {
		return true;
	}
	switch (model.api) {
		case "openrouter":
		case "openai-responses":
			return Boolean(
				model.compat && "supportsResponsesVideoInput" in model.compat && model.compat.supportsResponsesVideoInput,
			);
		default:
			return getCustomApi(model.api) !== undefined;
	}
}

/** The inline media the transport carrying `model` sends on the wire. */
export function wireMediaSupport(model: Model<Api>): MediaSupport {
	return {
		image: sendsImageInputOnWire(model),
		audio: sendsAudioInputOnWire(model),
		video: sendsVideoInputOnWire(model),
	};
}

/** True for the transports that encode through the Chat Completions guard. */
function isGuardedCompletionsTransport(model: Model<Api>): model is Model<"openai-completions" | "openrouter"> {
	if (model.api === "openai-completions") return true;
	return model.api === "openrouter" && $env.PI_OPENROUTER_RESPONSES === "0";
}

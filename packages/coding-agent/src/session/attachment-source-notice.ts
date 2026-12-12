import type { AudioContent, ImageContent, VideoReferenceContent } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import { formatWireReference } from "../atoms/wire-reference";
import audioAttachmentPrompt from "../prompts/system/audio-attachment.md" with { type: "text" };
import imageAttachmentPrompt from "../prompts/system/image-attachment.md" with { type: "text" };
import videoAttachmentPrompt from "../prompts/system/video-attachment.md" with { type: "text" };
import { imageAttachmentSource } from "../utils/image-source";
import { videoMimeForPath } from "../utils/video";
import { AUDIO_ATTACHMENT_TYPE, IMAGE_ATTACHMENT_TYPE, VIDEO_ATTACHMENT_TYPE } from "./queued-messages";

/** Structured copy of the notice's attachment index and source path for transcript renderers. */
export interface AttachmentSourceNoticeDetails {
	index: number;
	/** Session-wide wire number (`$$IMG<ref>$$` / `$$VID<ref>$$` / `$$AUD<ref>$$`), when bound. */
	ref?: number;
	path: string;
	/** Durable session-owned copy (`local://` URL) kept for client-side reads. */
	keptPath?: string;
	/** Stable client video ID (`vid_…`) for `input_video_reference` + `video_read`. */
	videoId?: string;
	/** Media MIME type when known. */
	mimeType?: string;
	/** Probed duration in seconds (audio attachments). */
	durationSeconds?: number;
	/** Optional probed stream metadata (video attachments). */
	videoMetadata?: VideoReferenceContent["metadata"];
}

/** Model-facing notice naming the file behind an image, video, or audio attachment. */
export interface AttachmentSourceNotice {
	customType: typeof IMAGE_ATTACHMENT_TYPE | typeof VIDEO_ATTACHMENT_TYPE | typeof AUDIO_ATTACHMENT_TYPE;
	content: string;
	details: AttachmentSourceNoticeDetails;
}

/**
 * Render the notice for attachment `[Image #index]` / `[Video #index]` so the model can `read`,
 * copy, or upload its file. Undefined when no file backs the attachment.
 */
export function renderAttachmentSourceNotice(
	image: ImageContent,
	index: number,
	options?: { askAnswer?: boolean; ref?: number },
): AttachmentSourceNotice | undefined {
	const source = imageAttachmentSource(image);
	if (!source) return undefined;
	const isVideo = source.kind === "video";
	const ref = options?.ref;
	const videoId = isVideo ? (source.videoId ?? `vid_${ref ?? index}`) : undefined;
	const mimeType = isVideo ? (videoMimeForPath(source.path) ?? "video/mp4") : undefined;
	return {
		customType: isVideo ? VIDEO_ATTACHMENT_TYPE : IMAGE_ATTACHMENT_TYPE,
		content: prompt.render(isVideo ? videoAttachmentPrompt : imageAttachmentPrompt, {
			index: String(index),
			ref: ref !== undefined ? formatWireReference(isVideo ? "VID" : "IMG", ref) : undefined,
			path: source.path,
			videoId,
			askAnswer: options?.askAnswer === true,
		}),
		details: {
			index,
			...(ref !== undefined ? { ref } : {}),
			path: source.path,
			...(source.keptPath ? { keptPath: source.keptPath } : {}),
			...(videoId ? { videoId } : {}),
			...(mimeType ? { mimeType } : {}),
			...(isVideo && source.metadata ? { videoMetadata: source.metadata } : {}),
		},
	};
}

/**
 * Render the hidden notice for an attached audio recording (`[Audio #index]` / `$$AUD<ref>$$`)
 * so the model knows its local file path alongside the native audio payload.
 */
export function renderAudioAttachmentSourceNotice(
	audio: AudioContent,
	index: number,
	options?: { ref?: number; displayPath?: string; details?: string },
): AttachmentSourceNotice | undefined {
	const displayPath = options?.displayPath ?? audio.sourcePath;
	if (!displayPath) return undefined;
	const ref = options?.ref;
	return {
		customType: AUDIO_ATTACHMENT_TYPE,
		content: prompt.render(audioAttachmentPrompt, {
			index: String(index),
			ref: ref !== undefined ? formatWireReference("AUD", ref) : undefined,
			path: displayPath,
			details: options?.details,
		}),
		details: {
			index,
			...(ref !== undefined ? { ref } : {}),
			path: displayPath,
			...(audio.sourcePath && audio.sourcePath !== displayPath ? { keptPath: audio.sourcePath } : {}),
			mimeType: audio.mimeType,
			...(audio.durationSeconds !== undefined ? { durationSeconds: audio.durationSeconds } : {}),
		},
	};
}

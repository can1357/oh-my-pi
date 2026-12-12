import type { ImageContent } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";

/** How an image attachment's backing file entered the session. */
export type ImageAttachmentSourceKind = "image" | "video";

/** Local file backing an image or video attachment. */
export interface ImageAttachmentSource {
	/** Absolute filesystem path, or a session-relative `local://` URL for images committed to the session. */
	readonly path: string;
	readonly kind: ImageAttachmentSourceKind;
	/** Durable session-owned copy (`local://` URL) kept for client-side `video_read` inspection. */
	readonly keptPath?: string;
	/** Optional pre-assigned client video ID (`vid_…`) for `input_video_reference`. */
	readonly videoId?: string;
}

const kImageAttachmentSource = Symbol("image.attachmentSource");

/** An image attachment tagged with the original local file it came from. */
export type SourceTaggedImage = ImageContent & {
	readonly [kImageAttachmentSource]: ImageAttachmentSource;
};

/** Create a model-ready image tagged with the local file it was loaded from. */
export function tagImageAttachmentSource(
	image: ImageContent,
	path: string,
	kind: ImageAttachmentSourceKind,
	extra?: { readonly keptPath?: string; readonly videoId?: string },
): SourceTaggedImage {
	return {
		type: "image",
		data: image.data,
		mimeType: image.mimeType,
		[kImageAttachmentSource]: {
			path,
			kind,
			...(extra?.keptPath ? { keptPath: extra.keptPath } : {}),
			...(extra?.videoId ? { videoId: extra.videoId } : {}),
		},
	};
}

function isImageAttachmentSource(value: unknown): value is ImageAttachmentSource {
	return isRecord(value) && typeof value.path === "string" && (value.kind === "image" || value.kind === "video");
}

/** Return the local file backing an image attachment, or undefined for payloads with no file on disk. */
export function imageAttachmentSource(image: ImageContent): ImageAttachmentSource | undefined {
	if (!(kImageAttachmentSource in image)) return undefined;
	const source = image[kImageAttachmentSource];
	return isImageAttachmentSource(source) ? source : undefined;
}

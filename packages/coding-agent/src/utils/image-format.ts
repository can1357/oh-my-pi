import { knownAudioFormat } from "@oh-my-pi/pi-ai/utils/audio-mime";

const IMAGE_EXTENSION_BY_MIME: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/svg+xml": "svg",
};

const VIDEO_EXTENSION_BY_MIME: Record<string, string> = {
	"video/mp4": "mp4",
	"video/webm": "webm",
	"video/quicktime": "mov",
	"video/x-matroska": "mkv",
	"video/x-msvideo": "avi",
	"video/mpeg": "mpeg",
	"video/3gpp": "3gp",
	"video/x-flv": "flv",
	"video/x-ms-wmv": "wmv",
};

/** Normalize a safe sidecar extension for image display files. */
export function normalizeBlobExtension(extension: string | undefined): string | undefined {
	if (!extension) return undefined;
	const normalized = extension.startsWith(".") ? extension.slice(1) : extension;
	if (normalized.length === 0 || normalized.length > 32) return undefined;
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(normalized)) return undefined;
	return normalized.toLowerCase();
}

/** Resolve a safe display-file extension from an image MIME type. */
export function blobExtensionForImageMimeType(mimeType: string | undefined): string | undefined {
	if (!mimeType) return undefined;
	const lower = mimeType.toLowerCase();
	const known = IMAGE_EXTENSION_BY_MIME[lower];
	if (known) return known;
	if (!lower.startsWith("image/")) return undefined;
	const subtype = lower.slice("image/".length).split(";")[0]?.split("+")[0];
	return normalizeBlobExtension(subtype);
}

/** Resolve a safe display-file extension from any image, audio, or video MIME type. */
export function blobExtensionForMediaMimeType(mimeType: string | undefined): string | undefined {
	if (!mimeType) return undefined;
	const lower = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
	if (lower.startsWith("image/")) return blobExtensionForImageMimeType(lower);
	const known = knownAudioFormat(lower) ?? VIDEO_EXTENSION_BY_MIME[lower];
	if (known) return known;
	if (!lower.startsWith("audio/") && !lower.startsWith("video/")) return undefined;
	return normalizeBlobExtension(
		lower
			.slice(lower.indexOf("/") + 1)
			.split("+")[0]
			?.replace(/^x-/, ""),
	);
}

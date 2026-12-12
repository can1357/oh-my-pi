const IMAGE_EXTENSION_BY_MIME: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/svg+xml": "svg",
};

const MEDIA_EXTENSION_BY_MIME: Record<string, string> = {
	...IMAGE_EXTENSION_BY_MIME,
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/wave": "wav",
	"audio/ogg": "ogg",
	"audio/opus": "opus",
	"audio/flac": "flac",
	"audio/x-flac": "flac",
	"audio/mp4": "m4a",
	"audio/x-m4a": "m4a",
	"audio/m4a": "m4a",
	"audio/aac": "aac",
	"audio/webm": "webm",
	"audio/aiff": "aiff",
	"audio/x-aiff": "aiff",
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
	const known = MEDIA_EXTENSION_BY_MIME[lower];
	if (known) return known;
	for (const prefix of ["image/", "audio/", "video/"] as const) {
		if (lower.startsWith(prefix)) {
			const subtype = lower.slice(prefix.length).split("+")[0]?.replace(/^x-/, "");
			return normalizeBlobExtension(subtype);
		}
	}
	return undefined;
}

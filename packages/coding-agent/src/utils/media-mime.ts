/** MIME types and file extensions of media files. */
import { parseImageMetadata } from "@oh-my-pi/pi-utils/mime";

/** Audio and video types by the extension their files take. */
export const MEDIA_EXTENSION_BY_MIME: ReadonlyMap<string, string> = new Map([
	["video/mp4", ".mp4"],
	["video/webm", ".webm"],
	["video/quicktime", ".mov"],
	["video/x-matroska", ".mkv"],
	["audio/mpeg", ".mp3"],
	["audio/mp3", ".mp3"],
	["audio/wav", ".wav"],
	["audio/x-wav", ".wav"],
	["audio/mp4", ".m4a"],
	["audio/x-m4a", ".m4a"],
	["audio/ogg", ".ogg"],
	["audio/flac", ".flac"],
	["audio/x-flac", ".flac"],
	["audio/aac", ".aac"],
]);

/** The other types a media model returns: images, 3D models, archives and transcripts. */
const GENERATED_EXTENSION_BY_MIME: ReadonlyMap<string, string> = new Map([
	["image/png", ".png"],
	["image/jpeg", ".jpg"],
	["image/webp", ".webp"],
	["image/gif", ".gif"],
	["image/svg+xml", ".svg"],
	["model/gltf-binary", ".glb"],
	["model/gltf+json", ".gltf"],
	["model/obj", ".obj"],
	["model/stl", ".stl"],
	["model/ply", ".ply"],
	["model/vnd.usdz+zip", ".usdz"],
	["application/zip", ".zip"],
	["application/json", ".json"],
	["application/x-subrip", ".srt"],
	["text/plain", ".txt"],
]);

const GENERATED_EXTENSIONS = new Set([
	...MEDIA_EXTENSION_BY_MIME.values(),
	...GENERATED_EXTENSION_BY_MIME.values(),
	".jpeg",
	".fbx",
	".mtl",
	".vtt",
]);

/** Types Stencil Cloud accepts as a media input, by extension, for files whose bytes do not tell. */
const INPUT_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
	".flac": "audio/flac",
	".m4a": "audio/mp4",
	".aac": "audio/aac",
	".weba": "audio/webm",
	".glb": "model/gltf-binary",
	".obj": "model/obj",
	".stl": "model/stl",
	".ply": "model/ply",
};

/** Leading bytes a file must be read by for {@link mediaInputMime}. */
export const MEDIA_SNIFF_BYTES = 64 * 1024;

/**
 * MIME type of a media input file, from its first {@link MEDIA_SNIFF_BYTES} where they tell and its
 * `extension` where they do not; `undefined` for a file that is no image, video, audio or 3D model
 * Stencil Cloud accepts.
 */
export function mediaInputMime(header: Uint8Array, extension: string): string | undefined {
	const image = parseImageMetadata(header)?.mimeType;
	if (image) return /^image\/(?:png|jpeg|webp|gif)$/.test(image) ? image : undefined;
	const named = INPUT_MIME_BY_EXTENSION[extension.toLowerCase()];
	const ascii = (start: number, end: number): string => String.fromCharCode(...header.subarray(start, end));
	const magic = ascii(0, 4);
	if (magic === "glTF") return "model/gltf-binary";
	if (magic === "fLaC") return "audio/flac";
	if (magic === "OggS") return "audio/ogg";
	if (magic === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
	if (magic.startsWith("ID3")) return "audio/mpeg";
	if (ascii(4, 8) === "ftyp") {
		const brand = ascii(8, 12);
		if (brand === "qt  ") return "video/quicktime";
		return brand.startsWith("M4A") || named === "audio/mp4" ? "audio/mp4" : "video/mp4";
	}
	// EBML: WebM and Matroska share the signature and differ in the DocType.
	if (magic === "\x1aE\xdf\xa3") {
		if (!ascii(0, 64).includes("webm")) return undefined;
		return named === "audio/webm" ? named : "video/webm";
	}
	return named;
}

/** Whether `extension` (with its dot, any case) names a file type a media model returns. */
export function isGeneratedMediaExtension(extension: string): boolean {
	return GENERATED_EXTENSIONS.has(extension.toLowerCase());
}

/** Extension of a generated file of type `mimeType` (parameters ignored), or `undefined` when the type names none. */
export function generatedMediaExtension(mimeType: string): string | undefined {
	const mime = mimeType.split(";", 1)[0]!.trim().toLowerCase();
	return MEDIA_EXTENSION_BY_MIME.get(mime) ?? GENERATED_EXTENSION_BY_MIME.get(mime);
}

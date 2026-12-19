import * as path from "node:path";

/** Audio container extensions recognized by paste, @mentions, CLI file args, and `read`. */
const AUDIO_MIME_BY_EXT: Record<string, string> = {
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".ogg": "audio/ogg",
	".opus": "audio/ogg",
	".flac": "audio/flac",
	".aac": "audio/aac",
	".aiff": "audio/aiff",
	".aif": "audio/aiff",
	".wma": "audio/x-ms-wma",
};

/** Media types accepted natively as inline `input_audio` data URLs on the OpenAI Responses API. */
const NATIVE_RESPONSES_AUDIO_MIMES: Record<string, true> = {
	"audio/wav": true,
	"audio/mpeg": true,
	"audio/mp4": true,
	"audio/webm": true,
	"audio/ogg": true,
	"audio/pcm": true,
};

/** True when `filePath` names a standalone audio file handled through the audio attachment pipeline. */
export function isAudioPath(filePath: string): boolean {
	return Object.hasOwn(AUDIO_MIME_BY_EXT, path.extname(filePath).toLowerCase());
}

/** Container MIME for an audio path (including audio-only `.webm`), or undefined for non-audio. */
export function audioMimeForPath(filePath: string): string | undefined {
	const ext = path.extname(filePath).toLowerCase();
	if (ext === ".webm") return "audio/webm";
	return AUDIO_MIME_BY_EXT[ext];
}

/** Alternate spellings of audio MIME types, mapped to the canonical types {@link AUDIO_MIME_BY_EXT} uses. */
const AUDIO_MIME_ALIASES: Record<string, string> = {
	"audio/mp3": "audio/mpeg",
	"audio/x-wav": "audio/wav",
	"audio/wave": "audio/wav",
	"audio/x-flac": "audio/flac",
	"audio/x-m4a": "audio/mp4",
	"audio/m4a": "audio/mp4",
	"audio/x-aiff": "audio/aiff",
};

/** File extension per canonical audio MIME type: the inverse of {@link AUDIO_MIME_BY_EXT} plus wire-only types. */
const AUDIO_EXTENSION_BY_MIME: Record<string, string> = {
	"audio/mpeg": "mp3",
	"audio/wav": "wav",
	"audio/mp4": "m4a",
	"audio/ogg": "ogg",
	"audio/opus": "opus",
	"audio/flac": "flac",
	"audio/aac": "aac",
	"audio/aiff": "aiff",
	"audio/x-ms-wma": "wma",
	"audio/webm": "webm",
	"audio/pcm": "pcm",
};

/** Canonical form of an audio MIME type: lowercased, parameters dropped, aliases (`audio/x-wav`) resolved. */
export function canonicalAudioMime(mimeType: string): string {
	const base = mimeType.split(";", 1)[0]!.trim().toLowerCase();
	return AUDIO_MIME_ALIASES[base] ?? base;
}

/** File extension for a known audio MIME type (aliases included), or undefined for any other type. */
export function audioExtensionForMime(mimeType: string): string | undefined {
	return AUDIO_EXTENSION_BY_MIME[canonicalAudioMime(mimeType)];
}

/** True when `mimeType` is accepted natively by the OpenAI Responses API without transcoding. */
export function isNativeResponsesAudioMime(mimeType: string | undefined): boolean {
	return mimeType !== undefined && Object.hasOwn(NATIVE_RESPONSES_AUDIO_MIMES, mimeType.toLowerCase());
}

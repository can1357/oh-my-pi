import * as path from "node:path";

/** Audio container extensions recognized by paste, @mentions, CLI file args, and `read`. */
export const AUDIO_MIME_BY_EXT: Record<string, string> = {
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

/** True when `mimeType` is accepted natively by the OpenAI Responses API without transcoding. */
export function isNativeResponsesAudioMime(mimeType: string | undefined): boolean {
	return mimeType !== undefined && Object.hasOwn(NATIVE_RESPONSES_AUDIO_MIMES, mimeType.toLowerCase());
}

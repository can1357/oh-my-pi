import * as path from "node:path";
import { audioMimeFromExtension } from "@oh-my-pi/pi-ai/utils/audio-mime";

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
	const ext = path.extname(filePath).toLowerCase();
	// `.webm` is usually video, and headerless `.pcm` cannot be read without its sample rate.
	return ext !== ".webm" && ext !== ".pcm" && audioMimeFromExtension(ext) !== undefined;
}

/** Container MIME for an audio path (including audio-only `.webm`), or undefined for non-audio. */
export function audioMimeForPath(filePath: string): string | undefined {
	return isAudioPath(filePath) || filePath.toLowerCase().endsWith(".webm")
		? audioMimeFromExtension(path.extname(filePath))
		: undefined;
}

/** True when `mimeType` is accepted natively by the OpenAI Responses API without transcoding. */
export function isNativeResponsesAudioMime(mimeType: string | undefined): boolean {
	return mimeType !== undefined && Object.hasOwn(NATIVE_RESPONSES_AUDIO_MIMES, mimeType.toLowerCase());
}

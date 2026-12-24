/** Alternate spellings of audio MIME types, mapped to the canonical type. */
const AUDIO_MIME_ALIASES: Record<string, string> = {
	"audio/mp3": "audio/mpeg",
	"audio/x-wav": "audio/wav",
	"audio/wave": "audio/wav",
	"audio/x-flac": "audio/flac",
	"audio/x-m4a": "audio/mp4",
	"audio/m4a": "audio/mp4",
	"audio/x-aiff": "audio/aiff",
	// An Opus file is an Ogg container; hosts list it as Ogg.
	"audio/opus": "audio/ogg",
};

/** Short format name per canonical audio MIME type; doubles as the file extension. */
const AUDIO_FORMAT_BY_MIME: Record<string, string> = {
	"audio/mpeg": "mp3",
	"audio/wav": "wav",
	"audio/mp4": "m4a",
	"audio/ogg": "ogg",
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

/** Canonical MIME type of each short format: the inverse of {@link AUDIO_FORMAT_BY_MIME}. */
const AUDIO_MIME_BY_FORMAT: Record<string, string> = Object.fromEntries(
	Object.entries(AUDIO_FORMAT_BY_MIME).map(([mime, format]) => [format, mime]),
);

/** File extensions that are not their format's name. */
const FORMAT_BY_EXTENSION: Record<string, string> = { opus: "ogg", aif: "aiff" };

/** Canonical MIME type of a known audio file extension (`.mp3`), or undefined for any other, `.mp4` included. */
export function audioMimeFromExtension(extension: string): string | undefined {
	const name = extension.replace(/^\./, "").toLowerCase();
	return AUDIO_MIME_BY_FORMAT[FORMAT_BY_EXTENSION[name] ?? name];
}

/** Canonical MIME type of a short audio format (`mp3` → `audio/mpeg`). */
export function audioMimeFromFormat(format: string): string {
	return AUDIO_MIME_BY_FORMAT[format] ?? `audio/${format}`;
}

/** Short format (`wav`, `mp3`, `ogg`, ...) of a known audio MIME type. */
export function knownAudioFormat(mimeType: string): string | undefined {
	return AUDIO_FORMAT_BY_MIME[canonicalAudioMime(mimeType)];
}

/** Short wire audio format of `mimeType`; an unknown `audio/*` type yields its subtype. */
export function audioFormatFromMime(mimeType: string): string {
	const known = knownAudioFormat(mimeType);
	if (known) return known;
	const mime = canonicalAudioMime(mimeType);
	if (mime.startsWith("audio/")) return mime.slice("audio/".length).replace(/^x-/, "");
	return mime || "wav";
}

/** Whether `mimeType`'s short wire format is allowed by an explicit `openaiAudioFormats` allowlist. */
export function isOpenAIAudioFormatAllowed(allowedFormats: readonly string[] | undefined, mimeType: string): boolean {
	return !allowedFormats?.length || allowedFormats.includes(audioFormatFromMime(mimeType));
}

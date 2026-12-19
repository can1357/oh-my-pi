/**
 * Audio attachment probing, validation, and preparation for native audio models.
 *
 * {@link prepareAudioContent} prepares a recording (or a `:start-end` clip of it) for the
 * audio contract of the receiving API ({@link audioInputTargetForModel}): OpenAI Responses
 * takes WAV, MP3, M4A, WebM, Ogg, or raw PCM up to 20 minutes and 50 MiB of data URL;
 * Gemini takes WAV, MP3, AIFF, AAC, Ogg, and FLAC; Chat Completions `input_audio` takes WAV
 * and MP3, narrowed or widened by a host's `openaiAudioFormats`. Accepted formats within the
 * budget ship verbatim without ffmpeg; anything else is stream-copied or transcoded via
 * system ffmpeg to a format the API accepts.
 */
import * as path from "node:path";
import type {
	AudioContent,
	Context,
	Message,
	Model,
	UserContentBlock,
	VideoDataContent,
	VideoReferenceContent,
} from "@oh-my-pi/pi-ai";
import { audioFormatFromMime, modelSupportsVideoRead } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { sendsAudioInputOnWire, sendsVideoInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { logger } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { reachesBudgetedHost } from "@oh-my-pi/pi-ai";
import { resolveInlineAudioByteBudget } from "@oh-my-pi/pi-catalog/compat/request-size";
import {
	audioExtensionForMime,
	audioMimeForPath,
	canonicalAudioMime,
	isAudioPath,
	isNativeResponsesAudioMime,
} from "./audio-preview";
import { isOfficialGeminiModel } from "./gemini-endpoint";
import { type MediaFileSession, resolveSessionMediaPath } from "./media-file";
import {
	findMediaBinary,
	formatByteSize,
	formatDurationLong,
	inlineMediaEncodedBudgetForModel,
	MAX_GEMINI_MEDIA_UPLOAD_BYTES,
	isDirectNativeVideoMime,
	MediaSizeLimitError,
	mediaCeilingBytesForModel,
	parseMediaTimeRange,
	probeVideo,
	remuxVideoToMp4Buffer,
	runFfmpeg,
	VideoError,
	VIDEO_REENCODE_DESCRIPTION,
	videoMimeForPath,
	waitForMediaProcess,
} from "./video";

/** Maximum single-recording duration accepted by the OpenAI Responses API (20 minutes). */
export const MAX_AUDIO_DURATION_SEC = 20 * 60;
/** Maximum inline `audio_url` data URL length accepted by the OpenAI Responses API (50 MiB). */
export const MAX_INLINE_AUDIO_DATA_URL_BYTES = 50 * 1024 * 1024;
/** Number of normalized amplitude bins extracted for audio attachment waveforms. */
export const AUDIO_WAVEFORM_BINS = 32;
/** Static waveform silhouette used when an audio file's peaks cannot be decoded locally. */
export const FALLBACK_AUDIO_WAVEFORM: readonly number[] = [
	0.18, 0.34, 0.56, 0.42, 0.78, 0.94, 0.62, 0.38, 0.72, 0.88, 0.54, 0.32, 0.64, 0.48, 0.28, 0.16,
];

/** Stream-level facts surfaced in audio attachment metadata text and hovercards. */
export interface AudioMetadata {
	readonly durationSec: number | undefined;
	readonly audioCodec: string | undefined;
	readonly sampleRate: number | undefined;
	readonly channels: number | undefined;
	readonly bitrate: number | undefined;
	readonly formatName: string | undefined;
}

/** Raised when an audio file cannot be probed, transcoded, or exceeds inline media limits. */
export class AudioError extends Error {}

export interface AudioSelector {
	readonly startSec: number;
	readonly endSec: number;
	readonly raw: string;
}

/** Parse an `:start-end` audio range selector, or return `null` when malformed. */
export function parseAudioSelector(rawSelector: string | undefined): AudioSelector | null {
	return parseMediaTimeRange(rawSelector);
}

const AUDIO_PATH_SELECTOR_RE = /^(.*\.[a-z0-9]+):(.+)$/is;

/** Split `<audio-path>:<start>-<end>` when the base is a recognized audio path and the suffix parses as a time range. */
export function splitAudioReadTarget(rawPath: string): { path: string; sel: string } | null {
	const match = AUDIO_PATH_SELECTOR_RE.exec(rawPath);
	if (!match) return null;
	const base = match[1]!;
	const sel = match[2]!;
	if (!isAudioPath(base) || parseAudioSelector(sel) === null) return null;
	return { path: base, sel };
}

/** Infer audio MIME type from path extension first, falling back to probed container/codec metadata. */
export function detectAudioMimeFromMetadata(filePath: string, meta?: AudioMetadata): string | undefined {
	const ext = path.extname(filePath).toLowerCase();
	// `.webm` belongs to video paths in audio-preview, so check codec/format below for audio-only WebM/MP4 containers.
	if (ext !== ".webm") {
		const byExt = audioMimeForPath(filePath);
		if (byExt) return byExt;
	}
	const codec = meta?.audioCodec?.toLowerCase();
	const formats = (meta?.formatName ?? "")
		.split(",")
		.map(part => part.trim().toLowerCase())
		.filter(Boolean);
	if (ext === ".webm" || (formats.includes("webm") && !formats.includes("matroska"))) return "audio/webm";
	if (formats.includes("mp3") || codec === "mp3") return "audio/mpeg";
	if (formats.includes("flac") || codec === "flac") return "audio/flac";
	if (formats.includes("wav") || codec?.startsWith("pcm_")) return "audio/wav";
	if (formats.includes("ogg")) return codec === "opus" ? "audio/opus" : "audio/ogg";
	if (formats.includes("opus") || codec === "opus") return "audio/opus";
	if (formats.includes("aac") || formats.includes("adts")) return "audio/aac";
	if (formats.includes("aiff")) return "audio/aiff";
	if (formats.some(fmt => fmt === "mp4" || fmt === "m4a" || fmt === "mov") && (codec === "aac" || codec === "alac")) {
		return "audio/mp4";
	}
	return audioMimeForPath(filePath);
}
interface FfprobeAudioStream {
	codec_type?: string;
	codec_name?: string;
	sample_rate?: string;
	channels?: number;
	bit_rate?: string;
	duration?: string;
}

interface FfprobeAudioFormat {
	duration?: string;
	format_name?: string;
	bit_rate?: string;
}

const EMPTY_AUDIO_METADATA: AudioMetadata = {
	durationSec: undefined,
	audioCodec: undefined,
	sampleRate: undefined,
	channels: undefined,
	bitrate: undefined,
	formatName: undefined,
};

/** Exact UTF-8 length of `data:<mime>;base64,<base64>` for a payload of `byteLength` raw bytes. */
export function inlineDataUrlLength(mimeType: string, byteLength: number): number {
	return `data:${mimeType};base64,`.length + 4 * Math.ceil(byteLength / 3);
}

/**
 * Probe audio container metadata with ffprobe. Returns empty metadata when ffprobe is
 * unavailable so native formats (`.mp3`, `.wav`, `.m4a`, `.ogg`) still attach without ffmpeg.
 */
export async function probeAudio(absolutePath: string, signal?: AbortSignal): Promise<AudioMetadata> {
	const ffprobe = findMediaBinary("ffprobe");
	if (!ffprobe) return EMPTY_AUDIO_METADATA;
	if (signal?.aborted) throw new AudioError("Audio operation aborted.");
	const child = Bun.spawn(
		[
			ffprobe,
			"-v",
			"error",
			"-show_entries",
			"format=duration,format_name,bit_rate:stream=codec_type,codec_name,sample_rate,channels,bit_rate,duration",
			"-of",
			"json",
			absolutePath,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	let stdout: string;
	let stderr: string;
	let exitCode: number;
	try {
		[stdout, stderr, exitCode] = await waitForMediaProcess(child, signal);
	} catch (error) {
		if (error instanceof VideoError) throw new AudioError(error.message);
		throw error;
	}
	if (exitCode !== 0) {
		throw new AudioError(
			`Could not probe audio '${path.basename(absolutePath)}': ${stderr.trim().slice(-300) || `ffprobe exited ${exitCode}`}`,
		);
	}
	let parsed: { streams?: FfprobeAudioStream[]; format?: FfprobeAudioFormat };
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return EMPTY_AUDIO_METADATA;
	}
	const audio = parsed.streams?.find(stream => stream.codec_type === "audio");
	const rawDuration = parsed.format?.duration ?? audio?.duration;
	const duration = rawDuration === undefined ? undefined : Number.parseFloat(rawDuration);
	const sampleRate = audio?.sample_rate === undefined ? undefined : Number.parseInt(audio.sample_rate, 10);
	const rawBitrate = audio?.bit_rate ?? parsed.format?.bit_rate;
	const bitrate = rawBitrate === undefined ? undefined : Number.parseInt(rawBitrate, 10);
	return {
		durationSec: duration !== undefined && Number.isFinite(duration) && duration > 0 ? duration : undefined,
		audioCodec: audio?.codec_name,
		sampleRate: sampleRate !== undefined && Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : undefined,
		channels: audio?.channels && audio.channels > 0 ? audio.channels : undefined,
		bitrate: bitrate !== undefined && Number.isFinite(bitrate) && bitrate > 0 ? bitrate : undefined,
		formatName: parsed.format?.format_name,
	};
}

/** One-line text details for an audio file: name, MIME, duration, codec, sample rate, channels, size. */
export function formatAudioDetails(
	displayPath: string,
	meta: AudioMetadata,
	fileSize: number,
	mimeType: string | undefined,
): string {
	const parts: string[] = [];
	if (mimeType) parts.push(mimeType);
	// The exact length matters once `:start-end` clips exist: a floored "5s" for 5.5 s hides the tail.
	if (meta.durationSec !== undefined) {
		parts.push(`${formatDurationLong(meta.durationSec)} (${meta.durationSec.toFixed(1)}s)`);
	}
	if (meta.audioCodec) parts.push(meta.audioCodec);
	if (meta.sampleRate !== undefined) {
		const khz =
			meta.sampleRate >= 1000 ? `${Number((meta.sampleRate / 1000).toFixed(1))} kHz` : `${meta.sampleRate} Hz`;
		parts.push(khz);
	}
	if (meta.channels !== undefined) {
		parts.push(meta.channels === 1 ? "mono" : meta.channels === 2 ? "stereo" : `${meta.channels}ch`);
	}
	parts.push(formatByteSize(fileSize));
	return `${displayPath} (${parts.join(", ")})`;
}

/** Short duration badge for audio chips and hovercards (`3m 24s`, `42s`). */
export function formatAudioDuration(seconds: number | undefined): string | undefined {
	if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined;
	return formatDurationLong(seconds);
}

export interface PreparedAudioResult {
	readonly audio: AudioContent;
	readonly meta: AudioMetadata;
	readonly transcoded: boolean;
	/** Normalized 0–1 amplitude peaks for UI waveform rendering, when decodable. */
	readonly waveform?: number[];
}

/** Bucket signed 16-bit PCM samples into `bins` normalized 0–1 amplitude bars. */
function computeWaveformPeaksFromPcm16(samples: Int16Array, stride: number, bins: number): number[] | undefined {
	const frames = Math.floor(samples.length / stride);
	if (frames === 0 || bins <= 0) return undefined;
	const raw = new Float64Array(bins);
	let globalMax = 0;
	for (let b = 0; b < bins; b++) {
		const start = Math.floor((b * frames) / bins);
		const end = Math.max(start + 1, Math.floor(((b + 1) * frames) / bins));
		let sumSq = 0;
		let peak = 0;
		let count = 0;
		for (let f = start; f < end && f < frames; f++) {
			let mono = 0;
			const base = f * stride;
			for (let ch = 0; ch < stride; ch++) {
				mono += samples[base + ch]! / 32768;
			}
			const abs = Math.abs(mono / stride);
			sumSq += abs * abs;
			if (abs > peak) peak = abs;
			count++;
		}
		if (count === 0) continue;
		const rms = Math.sqrt(sumSq / count);
		const level = 0.65 * rms + 0.35 * peak;
		raw[b] = level;
		if (level > globalMax) globalMax = level;
	}
	if (globalMax <= 1e-6) return Array.from({ length: bins }, () => 0);
	const out: number[] = [];
	for (let b = 0; b < bins; b++) {
		const norm = raw[b]! / globalMax;
		const shaped = norm > 0 ? Math.min(1, Math.pow(norm, 0.72)) : 0;
		out.push(Math.round(shaped * 100) / 100);
	}
	return out;
}

/** Fast in-process PCM16 WAV peak extraction without spawning ffmpeg. */
function extractWavPcm16Waveform(bytes: Uint8Array, bins: number): number[] | undefined {
	if (bytes.byteLength < 44) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (
		view.getUint32(0, false) !== 0x52494646 || // "RIFF"
		view.getUint32(8, false) !== 0x57415645 // "WAVE"
	) {
		return undefined;
	}
	let offset = 12;
	let audioFormat = 0;
	let channels = 0;
	let bitsPerSample = 0;
	let dataOffset = -1;
	let dataSize = 0;
	while (offset + 8 <= bytes.byteLength) {
		const chunkId = view.getUint32(offset, false);
		const chunkSize = view.getUint32(offset + 4, true);
		const payloadStart = offset + 8;
		if (chunkId === 0x666d7420 && chunkSize >= 16 && payloadStart + 16 <= bytes.byteLength) {
			audioFormat = view.getUint16(payloadStart, true);
			channels = view.getUint16(payloadStart + 2, true);
			bitsPerSample = view.getUint16(payloadStart + 14, true);
		} else if (chunkId === 0x64617461) {
			dataOffset = payloadStart;
			dataSize = Math.min(chunkSize, bytes.byteLength - payloadStart);
			break;
		}
		offset = payloadStart + chunkSize + (chunkSize & 1);
	}
	if (audioFormat !== 1 || bitsPerSample !== 16 || channels < 1 || dataOffset < 0 || dataSize < 2) {
		return undefined;
	}
	const sampleCount = Math.floor(dataSize / 2);
	const samples = new Int16Array(sampleCount);
	for (let i = 0; i < sampleCount; i++) {
		samples[i] = view.getInt16(dataOffset + i * 2, true);
	}
	return computeWaveformPeaksFromPcm16(samples, channels, bins);
}

/**
 * Extract normalized 0–1 amplitude peaks for UI waveform rendering.
 * Decodes PCM16 WAV directly in JS and falls back to a lightweight mono 1 kHz ffmpeg decode
 * for compressed formats (MP3, M4A, OGG, WebM, FLAC). Returns `undefined` when unavailable.
 */
export async function extractAudioWaveform(
	absolutePath: string,
	bins = AUDIO_WAVEFORM_BINS,
	signal?: AbortSignal,
	prefetchedBytes?: Uint8Array,
): Promise<number[] | undefined> {
	if (prefetchedBytes) {
		const wav = extractWavPcm16Waveform(prefetchedBytes, bins);
		if (wav) return wav;
	}
	const ffmpeg = findMediaBinary("ffmpeg");
	if (!ffmpeg || signal?.aborted) return undefined;
	try {
		const proc = Bun.spawn(
			[ffmpeg, "-v", "error", "-i", absolutePath, "-vn", "-ac", "1", "-ar", "1000", "-f", "s16le", "pipe:1"],
			{ stdout: "pipe", stderr: "ignore" },
		);
		const onAbort = () => {
			try {
				proc.kill();
			} catch {}
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const [pcmBuf, exitCode] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
			if (exitCode !== 0 || pcmBuf.byteLength < 2) return undefined;
			const sampleCount = Math.floor(pcmBuf.byteLength / 2);
			const view = new DataView(pcmBuf);
			const samples = new Int16Array(sampleCount);
			for (let i = 0; i < sampleCount; i++) samples[i] = view.getInt16(i * 2, true);
			return computeWaveformPeaksFromPcm16(samples, 1, bins);
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	} catch {
		return undefined;
	}
}

/** ffmpeg output a recording is transcoded to when the receiving API rejects its format or it exceeds the budget. */
interface AudioEncoding {
	readonly mimeType: string;
	readonly ext: string;
	readonly args: readonly string[];
}

/** Compressed targets downmix to mono 96 kbps (speech-first, like the upstream M4A path); WAV is the codec-free fallback. */
const AUDIO_ENCODINGS = {
	m4a: {
		mimeType: "audio/mp4",
		ext: "m4a",
		args: ["-ac", "1", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart"],
	},
	aac: { mimeType: "audio/aac", ext: "aac", args: ["-ac", "1", "-c:a", "aac", "-b:a", "96k"] },
	mp3: { mimeType: "audio/mpeg", ext: "mp3", args: ["-ac", "1", "-c:a", "libmp3lame", "-b:a", "96k"] },
	wav: { mimeType: "audio/wav", ext: "wav", args: ["-c:a", "pcm_s16le"] },
} as const satisfies Record<string, AudioEncoding>;

/** Short format name of an {@link AUDIO_ENCODINGS} target; matches the `openaiAudioFormats` vocabulary. */
export type AudioEncodingName = keyof typeof AUDIO_ENCODINGS;

/** The audio input contract of the API a prepared recording is sent to. */
export interface AudioInputTarget {
	/** Names the contract in transcode notes and limit errors (`OpenAI Responses audio input`). */
	readonly label: string;
	/** Whether the API takes a canonical audio MIME type as is. */
	readonly accepts: (mimeType: string) => boolean;
	/** Encodings a rejected or oversized recording is transcoded to, most preferred first. */
	readonly encodings: readonly AudioEncodingName[];
	/** Longest recording the API accepts, where it documents one. */
	readonly maxDurationSec?: number;
	/** Largest `data:<mime>;base64,…` length the host accepts for one recording. */
	readonly maxEncodedBytes: number;
}

type AudioInputFamily = Omit<AudioInputTarget, "maxEncodedBytes">;

/** OpenAI Responses `input_audio`: WAV, MP3, M4A, WebM, Ogg, PCM; 20 minutes per recording. */
const RESPONSES_AUDIO_INPUT: AudioInputFamily = {
	label: "OpenAI Responses audio input",
	accepts: isNativeResponsesAudioMime,
	encodings: ["m4a"],
	maxDurationSec: MAX_AUDIO_DURATION_SEC,
};

/** Gemini inline and Files API audio: https://ai.google.dev/gemini-api/docs/audio#supported-formats */
const GEMINI_AUDIO_MIMES: Record<string, true> = {
	"audio/wav": true,
	"audio/mpeg": true,
	"audio/aiff": true,
	"audio/aac": true,
	"audio/ogg": true,
	"audio/flac": true,
};
const GEMINI_AUDIO_INPUT: AudioInputFamily = {
	label: "Gemini audio input",
	accepts: mimeType => Object.hasOwn(GEMINI_AUDIO_MIMES, mimeType),
	encodings: ["aac", "wav"],
};

/** Chat Completions `input_audio` carries a `format` of `wav` or `mp3`. */
const CHAT_COMPLETIONS_AUDIO_INPUT: AudioInputFamily = {
	label: "Chat Completions audio input",
	accepts: mimeType => mimeType === "audio/wav" || mimeType === "audio/mpeg",
	encodings: ["mp3", "wav"],
};

/** Contract for callers without a model (composer, CLI, @mentions): OpenAI Responses at its 50 MiB data URL cap. */
const DEFAULT_AUDIO_INPUT_TARGET: AudioInputTarget = {
	...RESPONSES_AUDIO_INPUT,
	maxEncodedBytes: MAX_INLINE_AUDIO_DATA_URL_BYTES,
};

function audioInputFamilyForApi(api: Model["api"]): AudioInputFamily {
	switch (api) {
		case "google-generative-ai":
		case "google-vertex":
		case "google-interactions":
			return GEMINI_AUDIO_INPUT;
		case "openai-completions":
		case "openrouter":
			return CHAT_COMPLETIONS_AUDIO_INPUT;
		default:
			return RESPONSES_AUDIO_INPUT;
	}
}

/**
 * The audio contract `model`'s wire enforces: its API family's accepted formats and duration cap, narrowed or
 * widened by a host `openaiAudioFormats` allowlist (which carries no duration cap), and the host's KDL
 * `inline-audio-byte-budget` or else the default inline media budget. With `allowGeminiFilesUpload`, official
 * Gemini takes recordings up to the Files API upload ceiling, which the request path uploads instead of inlining.
 */
export function audioInputTargetForModel(
	model: Model,
	options?: { allowGeminiFilesUpload?: boolean },
): AudioInputTarget {
	const maxEncodedBytes =
		options?.allowGeminiFilesUpload === true && isOfficialGeminiModel(model)
			? Math.ceil((MAX_GEMINI_MEDIA_UPLOAD_BYTES * 4) / 3)
			: (resolveInlineAudioByteBudget(model, reachesBudgetedHost(model)) ?? inlineMediaEncodedBudgetForModel(model));
	const allowed = model.compat && "openaiAudioFormats" in model.compat ? model.compat.openaiAudioFormats : undefined;
	if (allowed && allowed.length > 0) {
		return {
			label: `${model.provider} audio input (${allowed.join(", ")})`,
			accepts: mimeType => allowed.includes(audioFormatFromMime(mimeType)),
			encodings: candidateSupportedAudioFormats(allowed),
			maxEncodedBytes,
		};
	}
	return { ...audioInputFamilyForApi(model.api), maxEncodedBytes };
}

/**
 * Prepare a local audio file, or a `range` clip of it, as an inline `AudioContent` block for `target`
 * (default: OpenAI Responses at 50 MiB). Enforces the target's duration cap and encoded budget. A standalone
 * file the target accepts ships verbatim without ffmpeg; a clip, or the audio track of a container that may
 * also carry video or cover art, is stream-copied when its codec is accepted; anything else is transcoded to
 * the target's first encoding ffmpeg can produce. Throws {@link MediaSizeLimitError} when even the transcode
 * exceeds the budget, {@link AudioError} for every other refusal.
 */
export async function prepareAudioContent(
	absolutePath: string,
	options?: {
		signal?: AbortSignal;
		/** Durable source path (`local://` URL or original path) attached to `AudioContent.sourcePath`. */
		sourcePath?: string;
		/** Pre-probed metadata to avoid spawning ffprobe twice. */
		meta?: AudioMetadata;
		/** Override detected MIME (e.g. `audio/webm` for audio-only `.webm` files). */
		mimeType?: string;
		/** Audio contract of the receiving API ({@link audioInputTargetForModel}). */
		target?: AudioInputTarget;
		/** Prepare only `[startSec, endSec)` of the recording. */
		range?: { readonly startSec: number; readonly endSec: number };
		/** Extract waveform peaks for UI rendering (default true; clips never get them). */
		waveform?: boolean;
	},
): Promise<PreparedAudioResult> {
	const signal = options?.signal;
	const target = options?.target ?? DEFAULT_AUDIO_INPUT_TARGET;
	const range = options?.range;
	const name = path.basename(absolutePath);
	const meta = options?.meta ?? (await probeAudio(absolutePath, signal));
	const durationSec = range
		? Math.max(0.05, Math.min(range.endSec, meta.durationSec ?? range.endSec) - range.startSec)
		: meta.durationSec;
	if (target.maxDurationSec !== undefined && durationSec !== undefined && durationSec > target.maxDurationSec) {
		throw new AudioError(
			`Audio '${name}'${range ? " clip" : ""} is ${formatDurationLong(durationSec)}, exceeding the ${formatDurationLong(target.maxDurationSec)} limit of ${target.label}${range ? "" : "; read a :<start>-<end> clip"}.`,
		);
	}
	const byteSize = Bun.file(absolutePath).size;
	if (byteSize === 0) {
		throw new AudioError(`Audio file '${name}' is empty.`);
	}

	const detected = options?.mimeType ?? audioMimeForPath(absolutePath);
	const sourceMime = detected === undefined ? undefined : canonicalAudioMime(detected);
	const accepted = sourceMime !== undefined && target.accepts(sourceMime);
	const withWaveform = options?.waveform !== false && !range;
	const finish = async (bytes: Buffer, mimeType: string, transcoded: boolean): Promise<PreparedAudioResult> => {
		const waveform = withWaveform
			? await extractAudioWaveform(absolutePath, AUDIO_WAVEFORM_BINS, signal, transcoded ? undefined : bytes)
			: undefined;
		return {
			audio: {
				type: "audio",
				data: bytes.toBase64(),
				mimeType,
				...(durationSec !== undefined ? { durationSeconds: durationSec } : {}),
				...(options?.sourcePath ? { sourcePath: options.sourcePath } : {}),
			},
			meta,
			transcoded,
			...(waveform ? { waveform } : {}),
		};
	};

	// A standalone audio file holds nothing but audio; other containers (`.mp4`, `.mkv`) may carry video or cover art.
	const standalone = isAudioPath(absolutePath) || sourceMime === "audio/webm";
	if (!range && standalone && accepted && inlineDataUrlLength(sourceMime, byteSize) <= target.maxEncodedBytes) {
		return await finish(Buffer.from(await Bun.file(absolutePath).arrayBuffer()), sourceMime, false);
	}

	if (!findMediaBinary("ffmpeg")) {
		if (range) {
			throw new AudioError(`Reading a clip of '${name}' requires ffmpeg (install ffmpeg, or read the whole file).`);
		}
		if (!accepted) {
			throw new AudioError(
				`Audio format '${path.extname(absolutePath) || sourceMime || "unknown"}' requires ffmpeg to transcode for ${target.label} (install ffmpeg, or convert to a format it accepts).`,
			);
		}
		throw new AudioError(
			standalone
				? `Audio '${name}' (${formatByteSize(byteSize)}) exceeds the ${formatByteSize(target.maxEncodedBytes)} inline limit and ffmpeg is not installed to compress it.`
				: `Extracting the audio track of '${name}' requires ffmpeg.`,
		);
	}

	const rangeArgs = range
		? ["-ss", String(range.startSec), "-t", String(Math.max(0.05, range.endSec - range.startSec))]
		: [];
	// `-fs` stops ffmpeg just past the budget instead of encoding a whole recording that cannot fit.
	const sizeArgs = ["-fs", String(Math.floor((target.maxEncodedBytes * 3) / 4) + 1)];
	const tmp = await TempDir.create("@pi-audio-prepare-");
	try {
		const copyMime = accepted && (range || !standalone) ? sourceMime : undefined;
		const copyExt = copyMime && audioExtensionForMime(copyMime);
		if (copyMime && copyExt) {
			const copyPath = tmp.join(`copy.${copyExt}`);
			let copySize = 0;
			try {
				await runFfmpeg(
					[...rangeArgs, "-i", absolutePath, "-vn", "-sn", "-dn", "-c:a", "copy", ...sizeArgs, copyPath],
					signal,
				);
				copySize = Bun.file(copyPath).size;
			} catch (error) {
				if (signal?.aborted) throw error;
			}
			if (copySize > 0 && inlineDataUrlLength(copyMime, copySize) <= target.maxEncodedBytes) {
				return await finish(Buffer.from(await Bun.file(copyPath).arrayBuffer()), copyMime, false);
			}
		}
		let lastError: unknown;
		for (const encodingName of target.encodings) {
			const encoding = AUDIO_ENCODINGS[encodingName];
			const outPath = tmp.join(`audio.${encoding.ext}`);
			try {
				await runFfmpeg([...rangeArgs, "-i", absolutePath, "-vn", ...encoding.args, ...sizeArgs, outPath], signal);
			} catch (error) {
				if (signal?.aborted) throw error;
				lastError = error;
				continue;
			}
			const size = Bun.file(outPath).size;
			if (size === 0) {
				lastError = new AudioError(`Audio '${name}' produced no decodable audio stream.`);
				continue;
			}
			if (inlineDataUrlLength(encoding.mimeType, size) > target.maxEncodedBytes) {
				throw new MediaSizeLimitError(
					`Audio '${name}'${range ? " clip" : ""} exceeds the ${formatByteSize(target.maxEncodedBytes)} encoded limit of ${target.label} even after transcoding to ${encoding.mimeType}.`,
				);
			}
			return await finish(Buffer.from(await Bun.file(outPath).arrayBuffer()), encoding.mimeType, true);
		}
		if (lastError === undefined) {
			throw new AudioError(`Audio format '${sourceMime ?? "unknown"}' is not accepted by ${target.label}.`);
		}
		throw new AudioError(lastError instanceof Error ? lastError.message : String(lastError));
	} finally {
		await tmp.remove().catch(() => {});
	}
}

/**
 * Prepare in-memory audio (fetched bytes, client-supplied blobs) for `target` through {@link prepareAudioContent}.
 * Bytes the target accepts within budget return as is; only a recording that needs probing (duration cap) or
 * transcoding is staged on disk.
 */
export async function prepareAudioBytes(
	bytes: Uint8Array,
	mimeType: string,
	options: { target: AudioInputTarget; signal?: AbortSignal; sourcePath?: string },
): Promise<PreparedAudioResult> {
	const canonical = canonicalAudioMime(mimeType);
	const { target } = options;
	if (bytes.byteLength === 0) throw new AudioError("Audio payload is empty.");
	if (
		target.accepts(canonical) &&
		target.maxDurationSec === undefined &&
		inlineDataUrlLength(canonical, bytes.byteLength) <= target.maxEncodedBytes
	) {
		return {
			audio: {
				type: "audio",
				data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toBase64(),
				mimeType: canonical,
				...(options.sourcePath ? { sourcePath: options.sourcePath } : {}),
			},
			meta: EMPTY_AUDIO_METADATA,
			transcoded: false,
		};
	}
	const tmp = await TempDir.create("@pi-audio-bytes-");
	try {
		const inputPath = tmp.join(`input.${audioExtensionForMime(canonical) ?? "bin"}`);
		await Bun.write(inputPath, bytes);
		return await prepareAudioContent(inputPath, {
			signal: options.signal,
			sourcePath: options.sourcePath,
			mimeType: canonical,
			target,
			waveform: false,
		});
	} finally {
		await tmp.remove().catch(() => {});
	}
}

type NormalizedAudioPayload = Pick<AudioContent, "data" | "mimeType">;
const transcodedAudioCache = new LRUCache<string, NormalizedAudioPayload>({
	max: 64,
	maxSize: 32 * 1024 * 1024,
	sizeCalculation: payload => Math.max(1, payload.data.length),
});

/** The {@link AUDIO_ENCODINGS} an `openaiAudioFormats` allowlist names, in transcode preference order. */
function candidateSupportedAudioFormats(allowed: readonly string[]): readonly AudioEncodingName[] {
	return (Object.keys(AUDIO_ENCODINGS) as AudioEncodingName[]).filter(format => allowed.includes(format));
}

export interface NormalizeProviderMediaOptions {
	sessionManager?: Partial<MediaFileSession>;
	allowGeminiFilesUpload?: boolean;
}

/**
 * Outcome of materializing one video reference: the blocks that replace it (a re-encode notice, then the
 * `video_data`), or `null` when it cannot be materialized and keeps its preview fallback.
 */
type MaterializedVideo = readonly UserContentBlock[] | null;

/**
 * Materialized videos by source file state and ceiling. The final block objects are cached, not their bytes,
 * so every request carries the same objects (provider-file uploads are keyed by block identity) and failures
 * are cached too, so a video that cannot fit is not re-encoded on every request. Bounded by base64 characters
 * at the encoded Files API upload ceiling: any admissible video fits, and at most about one ceiling's worth
 * stays resident between requests, which a request carrying it holds anyway while it is sent.
 */
const materializedVideoCache = new LRUCache<string, MaterializedVideo>({
	max: 8,
	maxSize: 4 * Math.ceil(MAX_GEMINI_MEDIA_UPLOAD_BYTES / 3),
	sizeCalculation: blocks =>
		Math.max(1, blocks?.reduce((sum, item) => sum + (item.type === "video_data" ? item.data.length : 0), 0) ?? 0),
});

async function materializeVideoReferenceBlock(
	block: VideoReferenceContent,
	model: Model,
	signal: AbortSignal | undefined,
	options: NormalizeProviderMediaOptions | undefined,
): Promise<MaterializedVideo> {
	signal?.throwIfAborted();
	const resolvedPath = resolveSessionMediaPath(block.sourcePath, options?.sessionManager);
	if (!resolvedPath) return null;
	const rawCeiling = mediaCeilingBytesForModel(model, {
		allowGeminiFilesUpload: options?.allowGeminiFilesUpload,
	});
	const file = Bun.file(resolvedPath);
	const stat = await file.stat().catch(() => undefined);
	if (!stat) return null;
	const sourceMime = block.mimeType || videoMimeForPath(resolvedPath) || "video/mp4";
	const cacheKey = `${block.sourcePath}:${resolvedPath}:${stat.size}:${Math.trunc(stat.mtimeMs)}:${rawCeiling}:${sourceMime}`;
	const cached = materializedVideoCache.get(cacheKey);
	if (cached !== undefined) return cached;
	let materialized: MaterializedVideo;
	try {
		let data: string;
		let mimeType: string;
		let notice: string | undefined;
		if (isDirectNativeVideoMime(sourceMime) && stat.size <= rawCeiling) {
			const bytes = await file.bytes();
			data = Buffer.from(bytes).toBase64();
			mimeType = sourceMime;
		} else {
			const remuxed = await remuxVideoToMp4Buffer(resolvedPath, rawCeiling, signal);
			data = remuxed.buffer.toBase64();
			mimeType = remuxed.mimeType;
			if (remuxed.reencoded) {
				notice = `Note: video ${block.sourcePath} was ${VIDEO_REENCODE_DESCRIPTION} to fit the ${formatByteSize(rawCeiling)} video input limit.`;
			}
		}
		const hasProbedDuration =
			block.metadata?.durationSeconds !== undefined &&
			Number.isFinite(block.metadata.durationSeconds) &&
			block.metadata.durationSeconds > 0;
		const probed = hasProbedDuration
			? undefined
			: await probeVideo(resolvedPath, signal).catch(error => {
					if (signal?.aborted) throw error;
					return undefined;
				});
		const durationSeconds = block.metadata?.durationSeconds ?? probed?.durationSec;
		const width = block.metadata?.width ?? probed?.width;
		const height = block.metadata?.height ?? probed?.height;
		const hasAudio = block.metadata?.hasAudio ?? (probed ? probed.audioCodec !== undefined : undefined);
		const video: VideoDataContent = {
			type: "video_data",
			data,
			mimeType,
			...(durationSeconds !== undefined ? { durationSeconds } : {}),
			...(width !== undefined ? { width } : {}),
			...(height !== undefined ? { height } : {}),
			...(hasAudio !== undefined ? { hasAudio } : {}),
			sourcePath: block.sourcePath,
			...(block.preview ? { preview: block.preview } : {}),
		};
		materialized = notice ? [{ type: "text", text: notice }, video] : [video];
	} catch (error) {
		if (signal?.aborted) throw error;
		logger.warn("video: failed to materialize video reference, keeping preview fallback", {
			sourcePath: block.sourcePath,
			error: error instanceof Error ? error.message : String(error),
		});
		materialized = null;
	}
	materializedVideoCache.set(cacheKey, materialized);
	return materialized;
}

/**
 * Transcode outbound `audio` blocks when a model's `compat.openaiAudioFormats`
 * declares a narrower list (e.g. `wav`, `mp3`), and materialize `video`
 * references into `video_data` blocks when targeting native-video models
 * without client-side `video_read`.
 */
export async function normalizeProviderContextMediaForModel(
	context: Context,
	model: Model,
	signal?: AbortSignal,
	options?: NormalizeProviderMediaOptions,
): Promise<Context> {
	const allowedFormats =
		sendsAudioInputOnWire(model) &&
		(model.api === "openai-completions" || model.api === "openrouter" || model.api === "openai-responses") &&
		model.compat &&
		"openaiAudioFormats" in model.compat
			? model.compat.openaiAudioFormats
			: undefined;
	const targetFormats =
		allowedFormats && allowedFormats.length > 0 ? candidateSupportedAudioFormats(allowedFormats) : [];
	const normalizeAudio = allowedFormats !== undefined && targetFormats.length > 0;
	const normalizeVideoRefs = sendsVideoInputOnWire(model) && !modelSupportsVideoRead(model);
	if (!normalizeAudio && !normalizeVideoRefs) return context;
	let messages: Message[] | undefined;
	for (let messageIndex = 0; messageIndex < context.messages.length; messageIndex++) {
		const message = context.messages[messageIndex]!;
		if (
			(message.role !== "user" && message.role !== "developer" && message.role !== "toolResult") ||
			!Array.isArray(message.content)
		) {
			continue;
		}
		let content: UserContentBlock[] | undefined;
		for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
			const part = message.content[partIndex]!;
			if (normalizeVideoRefs && part.type === "video") {
				const materialized = await materializeVideoReferenceBlock(part, model, signal, options);
				if (!materialized) {
					content?.push(part);
					continue;
				}
				content ??= message.content.slice(0, partIndex);
				content.push(...materialized);
				continue;
			}
			if (
				!normalizeAudio ||
				part.type !== "audio" ||
				part.url ||
				part.providerFile ||
				!part.data ||
				part.data.startsWith("blob:")
			) {
				content?.push(part);
				continue;
			}
			const currentFormat = audioFormatFromMime(part.mimeType);
			if (allowedFormats!.includes(currentFormat)) {
				content?.push(part);
				continue;
			}
			const target = audioInputTargetForModel(model);
			const cacheKey = `${target.label}:${target.maxEncodedBytes}:${part.mimeType}:${Bun.hash(part.data)}`;
			let normalized = transcodedAudioCache.get(cacheKey);
			if (!normalized) {
				try {
					const prepared = await prepareAudioBytes(Buffer.from(part.data, "base64"), part.mimeType, {
						target,
						signal,
					});
					normalized = { data: prepared.audio.data, mimeType: prepared.audio.mimeType };
					transcodedAudioCache.set(cacheKey, normalized);
				} catch (error) {
					if (signal?.aborted) throw error;
					logger.warn("audio: failed to transcode audio block, keeping original", {
						mimeType: part.mimeType,
						targetFormats,
						error: error instanceof Error ? error.message : String(error),
					});
					content?.push(part);
					continue;
				}
			}
			content ??= message.content.slice(0, partIndex);
			content.push({ ...part, data: normalized.data, mimeType: normalized.mimeType });
		}
		if (!content) continue;
		messages ??= context.messages.slice();
		messages[messageIndex] = { ...message, content } as Message;
	}
	return messages ? { ...context, messages } : context;
}

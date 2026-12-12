/**
 * Audio attachment probing, validation, and preparation for native audio models.
 *
 * {@link prepareAudioContent} prepares a recording (or a `:start-end` clip of it) for the
 * audio contract of the receiving API ({@link audioInputTargetForModel}), which the catalog's
 * `audio-input` rules and a host's `openaiAudioFormats` describe. Accepted formats within the
 * budget ship verbatim without ffmpeg; anything else is stream-copied or transcoded via
 * system ffmpeg to a format the API accepts.
 */
import * as path from "node:path";
import type { AudioContent, Context, Message, Model, UserContentBlock } from "@oh-my-pi/pi-ai";
import { sendsAudioInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { audioFormatFromMime, canonicalAudioMime, knownAudioFormat } from "@oh-my-pi/pi-ai/utils/audio-mime";
import { resolveAudioInputRule } from "@oh-my-pi/pi-catalog/compat/audio-input";
import { logger } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { oldestMediaToDrop } from "../session/provider-image-budget";
import { audioMimeForPath, isAudioPath, isNativeResponsesAudioMime } from "./audio-preview";
import {
	findMediaBinary,
	formatByteSize,
	formatDurationLong,
	inlineMediaBudgetForModel,
	type MediaLimitOptions,
	mediaUploadLimitForModel,
	omittedInlineMedia,
	parseMediaTimeRange,
	runFfmpeg,
	VideoError,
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

/** ffmpeg reports an abort as a {@link VideoError}; callers preparing audio only handle {@link AudioError}. */
function audioAbortError(error: unknown): unknown {
	return error instanceof VideoError ? new AudioError("Audio operation aborted.") : error;
}

/** Raised when an audio file cannot be probed, transcoded, or exceeds inline media limits. */
export class AudioError extends Error {}

/** A recording that does not fit the receiving API's limit even after transcoding. */
export class AudioSizeLimitError extends AudioError {}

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

const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

const ADTS_SCAN_CHUNK_BYTES = 1024 * 1024;

/** Length of a raw AAC (ADTS) stream, summed over its frame headers; undefined when `source` holds none. */
export async function adtsDurationSeconds(source: Blob): Promise<number | undefined> {
	const size = source.size;
	let chunk = new Uint8Array(0);
	let chunkStart = 0;
	/** Index in `chunk` of the `length` bytes at `offset`, reading the next chunk when they are not in it. */
	const locate = async (offset: number, length: number): Promise<number | undefined> => {
		if (offset + length > size) return undefined;
		if (offset < chunkStart || offset + length > chunkStart + chunk.length) {
			chunk = new Uint8Array(await source.slice(offset, offset + ADTS_SCAN_CHUNK_BYTES).arrayBuffer());
			chunkStart = offset;
			if (chunk.length < length) return undefined;
		}
		return offset - chunkStart;
	};
	let offset = 0;
	// An ID3v2 tag may precede the first frame; its size is four 7-bit bytes.
	if ((await locate(0, 10)) === 0 && chunk[0] === 0x49 && chunk[1] === 0x44 && chunk[2] === 0x33) {
		offset = 10 + ((chunk[6]! << 21) | (chunk[7]! << 14) | (chunk[8]! << 7) | chunk[9]!);
	}
	let seconds = 0;
	while (true) {
		// Awaiting every frame would cost a microtask each; only a chunk boundary reads.
		const inChunk = offset >= chunkStart && offset + 7 <= chunkStart + chunk.length;
		const at = inChunk ? offset - chunkStart : await locate(offset, 7);
		if (at === undefined || chunk[at] !== 0xff || (chunk[at + 1]! & 0xf6) !== 0xf0) break;
		const sampleRate = ADTS_SAMPLE_RATES[(chunk[at + 2]! >> 2) & 0xf];
		const frameLength = ((chunk[at + 3]! & 0x3) << 11) | (chunk[at + 4]! << 3) | (chunk[at + 5]! >> 5);
		if (sampleRate === undefined || frameLength < 7) break;
		seconds += (((chunk[at + 6]! & 0x3) + 1) * 1024) / sampleRate;
		offset += frameLength;
	}
	return seconds > 0 ? seconds : undefined;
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
	// Raw AAC states no length and ffprobe guesses one from the bitrate, tens of percent off.
	const adtsDuration =
		parsed.format?.format_name === "aac" ? await adtsDurationSeconds(Bun.file(absolutePath)) : undefined;
	const duration = adtsDuration ?? (rawDuration === undefined ? undefined : Number.parseFloat(rawDuration));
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

/** Format and data layout a WAV file's RIFF chunks declare ({@link readWavLayout}). */
export interface WavLayout {
	audioFormat: number;
	channels: number;
	/** Bytes of audio per second (`fmt ` byte rate). */
	byteRate: number;
	bitsPerSample: number;
	/** Offset of the `data` chunk's payload, or `-1` when `bytes` ends before it. */
	dataOffset: number;
	/** Declared `data` chunk size (may exceed what `bytes` holds). */
	dataSize: number;
}

/**
 * Walk a WAV file's RIFF chunks, `JUNK`/`LIST`/`bext` before `fmt ` included, up to the `data` chunk. `bytes` may be a
 * prefix of the file. `undefined` when it is not RIFF/WAVE or holds no `fmt ` chunk.
 */
export function readWavLayout(bytes: Uint8Array): WavLayout | undefined {
	if (bytes.byteLength < 12) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (
		view.getUint32(0, false) !== 0x52494646 || // "RIFF"
		view.getUint32(8, false) !== 0x57415645 // "WAVE"
	) {
		return undefined;
	}
	let layout: WavLayout | undefined;
	let offset = 12;
	while (offset + 8 <= bytes.byteLength) {
		const chunkId = view.getUint32(offset, false);
		const chunkSize = view.getUint32(offset + 4, true);
		const payloadStart = offset + 8;
		if (chunkId === 0x666d7420 && chunkSize >= 16 && payloadStart + 16 <= bytes.byteLength) {
			layout = {
				audioFormat: view.getUint16(payloadStart, true),
				channels: view.getUint16(payloadStart + 2, true),
				byteRate: view.getUint32(payloadStart + 8, true),
				bitsPerSample: view.getUint16(payloadStart + 14, true),
				dataOffset: -1,
				dataSize: 0,
			};
		} else if (chunkId === 0x64617461) {
			if (layout) {
				layout.dataOffset = payloadStart;
				layout.dataSize = chunkSize;
			}
			break;
		}
		offset = payloadStart + chunkSize + (chunkSize & 1);
	}
	return layout;
}

/**
 * Length of an MP4/M4A from the movie header (`mvhd`) in its leading `bytes`, or undefined when they are not MP4, hold
 * no movie header (it can trail the media) or leave the length open, as fragmented files do.
 */
export function readMp4DurationSeconds(bytes: Uint8Array): number | undefined {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (buffer.toString("latin1", 4, 8) !== "ftyp") return undefined;
	const box = buffer.indexOf("mvhd", 8, "latin1");
	if (box < 0 || box + 5 > buffer.byteLength) return undefined;
	const version = buffer[box + 4];
	if (version !== 0 && version !== 1) return undefined;
	// Version 1 widens the two timestamps before the timescale, and the duration after it, to 64 bits.
	const wide = version === 1;
	if (box + (wide ? 36 : 24) > buffer.byteLength) return undefined;
	const timescale = buffer.readUInt32BE(box + (wide ? 24 : 16));
	if (timescale <= 0) return undefined;
	if (wide) {
		const raw = buffer.readBigUInt64BE(box + 28);
		return raw > 0n && raw !== 0xffffffffffffffffn ? Number(raw) / timescale : undefined;
	}
	const duration = buffer.readUInt32BE(box + 20);
	return duration > 0 && duration !== 0xffffffff ? duration / timescale : undefined;
}

/** Fast in-process PCM16 WAV peak extraction without spawning ffmpeg. */
function extractWavPcm16Waveform(bytes: Uint8Array, bins: number): number[] | undefined {
	const layout = readWavLayout(bytes);
	if (!layout || layout.audioFormat !== 1 || layout.bitsPerSample !== 16 || layout.channels < 1) return undefined;
	const dataSize = Math.min(layout.dataSize, bytes.byteLength - layout.dataOffset);
	if (layout.dataOffset < 0 || dataSize < 2) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const sampleCount = Math.floor(dataSize / 2);
	const samples = new Int16Array(sampleCount);
	for (let i = 0; i < sampleCount; i++) {
		samples[i] = view.getInt16(layout.dataOffset + i * 2, true);
	}
	return computeWaveformPeaksFromPcm16(samples, layout.channels, bins);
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

/** Contract for callers without a model (composer, CLI, @mentions): OpenAI Responses at its 50 MiB data URL cap. */
const DEFAULT_AUDIO_INPUT_TARGET: AudioInputTarget = {
	label: "OpenAI Responses audio input",
	accepts: isNativeResponsesAudioMime,
	encodings: ["m4a"],
	maxDurationSec: MAX_AUDIO_DURATION_SEC,
	maxEncodedBytes: MAX_INLINE_AUDIO_DATA_URL_BYTES,
};

function isAudioEncodingName(format: string): format is AudioEncodingName {
	return Object.hasOwn(AUDIO_ENCODINGS, format);
}

/**
 * The audio contract `model`'s wire enforces: a host's `openaiAudioFormats` allowlist (which carries no duration
 * cap), else its API's `audio-input` rule. Undefined for an API neither describes. A recording the request path may
 * upload can be as long as the upload limit.
 */
function describedAudioInputTarget(model: Model, options?: MediaLimitOptions): AudioInputTarget | undefined {
	const rule = resolveAudioInputRule(model);
	const uploadLimit = mediaUploadLimitForModel(model, options);
	const maxEncodedBytes =
		uploadLimit !== undefined
			? Math.ceil((uploadLimit * 4) / 3)
			: (rule?.maxEncodedBytes ?? inlineMediaBudgetForModel(model).perClipChars);
	const allowed = model.compat && "openaiAudioFormats" in model.compat ? model.compat.openaiAudioFormats : undefined;
	if (allowed && allowed.length > 0) {
		return {
			label: `${model.provider} audio input (${allowed.join(", ")})`,
			accepts: mimeType => allowed.includes(audioFormatFromMime(mimeType)),
			encodings: candidateSupportedAudioFormats(allowed),
			maxEncodedBytes,
		};
	}
	if (!rule) return undefined;
	return {
		label: rule.label,
		accepts: mimeType => rule.formats.includes(audioFormatFromMime(mimeType)),
		encodings: rule.transcode.filter(isAudioEncodingName),
		maxDurationSec: rule.maxDurationSec,
		maxEncodedBytes,
	};
}

/** {@link describedAudioInputTarget}, or OpenAI Responses' contract for an API no rule describes. */
export function audioInputTargetForModel(model: Model, options?: MediaLimitOptions): AudioInputTarget {
	return describedAudioInputTarget(model, options) ?? DEFAULT_AUDIO_INPUT_TARGET;
}

/**
 * Prepare a local audio file, or a `range` clip of it, as an inline `AudioContent` block for `target`
 * (default: OpenAI Responses at 50 MiB). Enforces the target's duration cap and encoded budget. A standalone
 * file the target accepts ships verbatim without ffmpeg; a clip, or the audio track of a container that may
 * also carry video or cover art, is stream-copied when its codec is accepted; anything else is transcoded to
 * the target's first encoding ffmpeg can produce. Throws {@link AudioSizeLimitError} when even the transcode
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
		const copyExt = copyMime && knownAudioFormat(copyMime);
		if (copyMime && copyExt) {
			const copyPath = tmp.join(`copy.${copyExt}`);
			// Not copied: a FLAC stream keeps the source's header, which gives the clip the whole recording's length.
			const codec = range && copyMime === "audio/flac" ? "flac" : "copy";
			let copySize = 0;
			try {
				await runFfmpeg(
					[...rangeArgs, "-i", absolutePath, "-vn", "-sn", "-dn", "-c:a", codec, ...sizeArgs, copyPath],
					signal,
				);
				copySize = Bun.file(copyPath).size;
			} catch (error) {
				if (signal?.aborted) throw audioAbortError(error);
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
				if (signal?.aborted) throw audioAbortError(error);
				lastError = error;
				continue;
			}
			const size = Bun.file(outPath).size;
			if (size === 0) {
				lastError = new AudioError(`Audio '${name}' produced no decodable audio stream.`);
				continue;
			}
			if (inlineDataUrlLength(encoding.mimeType, size) > target.maxEncodedBytes) {
				throw new AudioSizeLimitError(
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
		const inputPath = tmp.join(`input.${knownAudioFormat(canonical) ?? "bin"}`);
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

/** The {@link AUDIO_ENCODINGS} an `openaiAudioFormats` allowlist names, in transcode preference order. */
function candidateSupportedAudioFormats(allowed: readonly string[]): readonly AudioEncodingName[] {
	return (Object.keys(AUDIO_ENCODINGS) as AudioEncodingName[]).filter(format => allowed.includes(format));
}

/** A media block that requests carry in another form than the history holds. */
interface MediaConversion {
	readonly kind: "audio" | "video";
	/** The block converted; its conversion lives as long as it does. */
	readonly source: UserContentBlock;
	/** Identifies the form wanted of `source`. */
	readonly key: string;
	/** The blocks to send in its place; rejects when the source cannot be converted. */
	readonly convert: () => Promise<readonly UserContentBlock[]>;
}

function inlineMediaChars(blocks: readonly UserContentBlock[]): number {
	return blocks.reduce(
		(sum, block) => sum + (block.type === "audio" || block.type === "video_data" ? block.data.length : 0),
		0,
	);
}

interface ConvertedMedia {
	/** The {@link MediaConversion.key} this was converted for; another model's form replaces it. */
	readonly key: string;
	/** Base64 length the conversion came to, or 0 when it failed. */
	readonly size: number;
	/** What to send, the same objects in every request. Absent once dropped for size, so it costs no memory. */
	readonly blocks?: readonly UserContentBlock[];
	/** When a failure may be tried again: it can be passing (a full disk, ffmpeg not installed yet). */
	readonly retryAt?: number;
}

const CONVERSION_RETRY_MS = 10 * 60 * 1000;

/** Keyed on the block in the session's history, which every request passes on uncopied. */
const convertedMedia = new WeakMap<UserContentBlock, ConvertedMedia>();

function knownConversion({ source, key }: MediaConversion): ConvertedMedia | undefined {
	const known = convertedMedia.get(source);
	if (known?.key !== key || (known.retryAt !== undefined && known.retryAt <= Date.now())) return undefined;
	return known;
}

/** Forget the converted payload of media the request drops, keeping its size. */
function releaseConversion({ source }: MediaConversion): void {
	const known = convertedMedia.get(source);
	if (known?.blocks) convertedMedia.set(source, { key: known.key, size: known.size });
}

/** Converts one block within `room` base64 characters: its blocks, `"over-budget"`, or `null` when it cannot be converted. */
async function convertMedia(
	conversion: MediaConversion,
	room: number,
	signal: AbortSignal | undefined,
): Promise<readonly UserContentBlock[] | "over-budget" | null> {
	const { key, source } = conversion;
	const known = knownConversion(conversion);
	if (known?.size === 0) return null;
	if (room <= 0 || (known !== undefined && known.size > room)) return "over-budget";
	let blocks = known?.blocks;
	if (!blocks) {
		signal?.throwIfAborted();
		try {
			blocks = await conversion.convert();
		} catch (error) {
			if (signal?.aborted) throw error;
			logger.warn(`${conversion.kind}: failed to convert a media block, sending it as it is`, {
				error: error instanceof Error ? error.message : String(error),
			});
			convertedMedia.set(source, { key, size: 0, retryAt: Date.now() + CONVERSION_RETRY_MS });
			return null;
		}
		convertedMedia.set(source, { key, size: inlineMediaChars(blocks), blocks });
	}
	return inlineMediaChars(blocks) > room ? "over-budget" : blocks;
}

/**
 * How many of the oldest `conversions` to drop so the cut moves in steps ({@link oldestMediaToDrop}). None until every
 * result's size is known: a guess would move the cut again once the real size is.
 */
function steppedMediaDrops(
	conversions: readonly { conversion: MediaConversion }[],
	budget: number,
	evictionStepPercent: number | undefined,
): number {
	const sizes: number[] = [];
	for (const { conversion } of conversions) {
		const size = knownConversion(conversion)?.size;
		if (size === undefined) return 0;
		sizes.push(size);
	}
	return oldestMediaToDrop(sizes, budget, evictionStepPercent);
}

/** The transcode `part` needs before `model`'s wire takes it; undefined when it is sent as it is. */
function audioConversion(
	part: UserContentBlock,
	target: AudioInputTarget,
	signal: AbortSignal | undefined,
): MediaConversion | undefined {
	if (part.type !== "audio" || part.url || part.providerFile || !part.data || part.data.startsWith("blob:")) {
		return undefined;
	}
	if (target.accepts(canonicalAudioMime(part.mimeType))) return undefined;
	return {
		kind: "audio",
		source: part,
		key: `${target.label}:${target.maxEncodedBytes}`,
		convert: async () => {
			const { audio } = await prepareAudioBytes(Buffer.from(part.data, "base64"), part.mimeType, {
				target,
				signal,
			});
			const { durationSeconds } = part;
			return [
				{
					type: "audio",
					data: audio.data,
					mimeType: audio.mimeType,
					...(durationSeconds !== undefined ? { durationSeconds } : {}),
				},
			];
		},
	};
}

/** The content of a message that carries media to the model. */
function mediaContent(message: Message): readonly UserContentBlock[] | undefined {
	if (message.role !== "user" && message.role !== "developer" && message.role !== "toolResult") return undefined;
	return Array.isArray(message.content) ? message.content : undefined;
}

/**
 * Transcode outbound `audio` blocks to a format `model`'s wire takes. A recording attached for another model may be
 * in one it does not, such as the composer's M4A for Gemini or a FLAC that Gemini was given for OpenAI.
 * Media past the request's inline budget is replaced by a note, oldest first,
 * without being converted.
 */
export async function normalizeProviderContextMediaForModel(
	context: Context,
	model: Model,
	signal?: AbortSignal,
	evictionStepPercent?: number,
): Promise<Context> {
	const target = sendsAudioInputOnWire(model) ? describedAudioInputTarget(model) : undefined;
	if (!target || target.encodings.length === 0) return context;
	const replacements = new Map<UserContentBlock, readonly UserContentBlock[]>();
	let room = inlineMediaBudgetForModel(model).perRequestChars;
	const conversions: { part: UserContentBlock; conversion: MediaConversion }[] = [];
	for (const message of context.messages) {
		for (const part of mediaContent(message) ?? []) {
			const conversion = audioConversion(part, target, signal);
			if (conversion) conversions.push({ part, conversion });
		}
	}
	const dropped = steppedMediaDrops(conversions, room, evictionStepPercent);
	for (let index = conversions.length - 1; index >= 0; index--) {
		const { part, conversion } = conversions[index]!;
		const blocks = index < dropped ? "over-budget" : await convertMedia(conversion, room, signal);
		if (blocks === null) continue;
		if (blocks === "over-budget") {
			// Whatever is older goes too, as the byte clamp drops it.
			room = 0;
			releaseConversion(conversion);
			replacements.set(part, [omittedInlineMedia(conversion.kind)]);
		} else {
			room -= inlineMediaChars(blocks);
			replacements.set(part, blocks);
		}
	}
	if (replacements.size === 0) return context;
	const messages = context.messages.map(message => {
		const content = mediaContent(message);
		if (!content?.some(part => replacements.has(part))) return message;
		return { ...message, content: content.flatMap(part => replacements.get(part) ?? [part]) } as Message;
	});
	return { ...context, messages };
}

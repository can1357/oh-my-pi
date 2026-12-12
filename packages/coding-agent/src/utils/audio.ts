/**
 * Audio attachment probing, validation, and preparation for native audio models.
 *
 * OpenAI Responses API (`gpt-6.3-astra`) accepts inline `input_audio` data URLs up to
 * 20 minutes and 50 MiB (including the data URL prefix and base64 payload) in WAV, MP3,
 * M4A, WebM, Ogg, or raw PCM. Native formats within those limits ship verbatim without
 * requiring ffmpeg; other formats (FLAC, AAC, AIFF, Opus, WMA) or oversized uncompressed
 * WAV files transcode to M4A via system ffmpeg.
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
import { audioMimeForPath, isAudioPath, isNativeResponsesAudioMime } from "./audio-preview";
import { blobExtensionForMediaMimeType } from "./image-format";
import { type MediaFileSession, resolveSessionMediaPath } from "./media-file";
import {
	findMediaBinary,
	formatByteSize,
	formatDurationLong,
	isDirectNativeVideoMime,
	mediaCeilingBytesForModel,
	parseMediaTimeRange,
	probeVideo,
	remuxVideoToMp4Buffer,
	runFfmpeg,
	VideoError,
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

/** Raised when even transcoded audio exceeds the inline/upload wire size ceiling. */
export class MediaSizeLimitError extends VideoError {}

export interface AudioSelector {
	readonly startSec: number;
	readonly endSec: number;
	readonly raw: string;
}

/** Parse an `:start-end` audio range selector, or return `null` when malformed. */
export function parseAudioSelector(rawSelector: string | undefined): AudioSelector | null {
	return parseMediaTimeRange(rawSelector);
}

const AUDIO_PATH_SELECTOR_RE = /^(.*\.(?:mp3|wav|ogg|opus|flac|m4a|aac|webm|aiff|aif|wma)):(.+)$/is;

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
	if (meta.durationSec !== undefined) parts.push(formatDurationLong(meta.durationSec));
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

/**
 * Prepare a local audio file as an inline `AudioContent` block ready for Responses API input.
 * Validates the 20-minute duration cap and 50 MiB inline data URL cap, transcoding non-native
 * formats or oversized uncompressed files to mono AAC M4A via ffmpeg when needed.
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
		/** Encoded data-URL ceiling (defaults to OpenAI Responses 50 MiB cap). */
		maxEncodedBytes?: number;
	},
): Promise<PreparedAudioResult> {
	const signal = options?.signal;
	const meta = options?.meta ?? (await probeAudio(absolutePath, signal));
	if (meta.durationSec !== undefined && meta.durationSec > MAX_AUDIO_DURATION_SEC) {
		throw new AudioError(
			`Audio '${path.basename(absolutePath)}' is ${formatDurationLong(meta.durationSec)}, exceeding the ${formatDurationLong(MAX_AUDIO_DURATION_SEC)} limit.`,
		);
	}

	const detectedMime = options?.mimeType ?? audioMimeForPath(absolutePath);
	const file = Bun.file(absolutePath);
	const byteSize = file.size;
	if (byteSize === 0) {
		throw new AudioError(`Audio file '${path.basename(absolutePath)}' is empty.`);
	}

	const encodedBudget = options?.maxEncodedBytes ?? MAX_INLINE_AUDIO_DATA_URL_BYTES;
	const nativeOk =
		detectedMime !== undefined &&
		isNativeResponsesAudioMime(detectedMime) &&
		inlineDataUrlLength(detectedMime, byteSize) <= encodedBudget;
	if (nativeOk) {
		const bytes = Buffer.from(await file.arrayBuffer());
		const waveform = await extractAudioWaveform(absolutePath, AUDIO_WAVEFORM_BINS, signal, bytes);
		return {
			audio: {
				type: "audio",
				data: bytes.toBase64(),
				mimeType: detectedMime,
				...(meta.durationSec !== undefined ? { durationSeconds: meta.durationSec } : {}),
				...(options?.sourcePath ? { sourcePath: options.sourcePath } : {}),
			},
			meta,
			transcoded: false,
			...(waveform ? { waveform } : {}),
		};
	}

	if (!findMediaBinary("ffmpeg")) {
		if (!isNativeResponsesAudioMime(detectedMime)) {
			throw new AudioError(
				`Audio format '${path.extname(absolutePath) || detectedMime || "unknown"}' requires ffmpeg to transcode (install ffmpeg, or convert to .mp3, .wav, .m4a, or .ogg).`,
			);
		}
		throw new AudioError(
			`Audio '${path.basename(absolutePath)}' (${formatByteSize(byteSize)}) exceeds the 50 MiB inline limit and ffmpeg is not installed to compress it.`,
		);
	}

	const tmp = TempDir.createSync("@pi-audio-transcode-");
	try {
		const outPath = path.join(tmp.path(), "audio.m4a");
		try {
			await runFfmpeg(
				[
					"-y",
					"-i",
					absolutePath,
					"-vn",
					"-ac",
					"1",
					"-c:a",
					"aac",
					"-b:a",
					"96k",
					"-movflags",
					"+faststart",
					outPath,
				],
				signal,
			);
		} catch (error) {
			if (error instanceof VideoError) throw new AudioError(error.message);
			throw error;
		}
		const transcodedBytes = Buffer.from(await Bun.file(outPath).arrayBuffer());
		if (transcodedBytes.byteLength === 0) {
			throw new AudioError(`Audio '${path.basename(absolutePath)}' produced no decodable audio stream.`);
		}
		const targetMime = "audio/mp4";
		if (inlineDataUrlLength(targetMime, transcodedBytes.byteLength) > encodedBudget) {
			throw new MediaSizeLimitError(
				`Audio '${path.basename(absolutePath)}' exceeds the ${formatByteSize(encodedBudget)} encoded limit even after transcoding.`,
			);
		}
		const waveform = await extractAudioWaveform(absolutePath, AUDIO_WAVEFORM_BINS, signal);
		return {
			audio: {
				type: "audio",
				data: transcodedBytes.toBase64(),
				mimeType: targetMime,
				...(meta.durationSec !== undefined ? { durationSeconds: meta.durationSec } : {}),
				...(options?.sourcePath ? { sourcePath: options.sourcePath } : {}),
			},
			meta,
			transcoded: true,
			...(waveform ? { waveform } : {}),
		};
	} finally {
		tmp.removeSync();
	}
}

const REMUX_PLAN_BY_CODEC: Readonly<Record<string, { ext: string; mimeType: string }>> = {
	aac: { ext: ".m4a", mimeType: "audio/mp4" },
	alac: { ext: ".m4a", mimeType: "audio/mp4" },
	mp3: { ext: ".mp3", mimeType: "audio/mpeg" },
	flac: { ext: ".flac", mimeType: "audio/flac" },
	opus: { ext: ".ogg", mimeType: "audio/opus" },
	vorbis: { ext: ".ogg", mimeType: "audio/ogg" },
};

async function extractOrSliceAudioBuffer(
	absolutePath: string,
	meta: AudioMetadata | undefined,
	maxBytes: number,
	range?: { startSec: number; endSec: number },
	signal?: AbortSignal,
): Promise<{ buffer: Buffer; mimeType: string }> {
	const rangeArgs = range
		? ["-ss", String(range.startSec), "-t", String(Math.max(0.05, range.endSec - range.startSec))]
		: [];
	const limitArgs = Number.isFinite(maxBytes) ? ["-fs", String(maxBytes + 1)] : [];
	const directMime = path.extname(absolutePath).toLowerCase() !== ".webm" ? audioMimeForPath(absolutePath) : undefined;
	const directExt = directMime ? path.extname(absolutePath).toLowerCase() : undefined;
	const sourceSize = directMime ? Bun.file(absolutePath).size : undefined;
	const codecKey = meta?.audioCodec?.toLowerCase();
	const remux = directExt
		? { ext: directExt, mimeType: directMime! }
		: codecKey
			? REMUX_PLAN_BY_CODEC[codecKey]
			: { ext: ".m4a", mimeType: "audio/mp4" };
	const tmp = await TempDir.create("omp-audio-slice-");
	try {
		// Skip whole-file stream-copy when the direct source already exceeds the cap; let compressed encoding shrink it.
		if (remux && (range !== undefined || sourceSize === undefined || sourceSize <= maxBytes)) {
			const copyOut = tmp.join(`slice${remux.ext}`);
			let copySize = 0;
			try {
				await runFfmpeg([...rangeArgs, "-i", absolutePath, "-vn", "-c", "copy", ...limitArgs, copyOut], signal);
				copySize = Bun.file(copyOut).size;
			} catch (error) {
				if (signal?.aborted) throw error;
			}
			if (copySize > 0 && copySize <= maxBytes) {
				return { buffer: Buffer.from(await Bun.file(copyOut).bytes()), mimeType: remux.mimeType };
			}
		}
		// Re-encode container mismatches or oversized lossless inputs: prefer compressed MP3 when libmp3lame is available.
		const mp3Out = tmp.join("slice.mp3");
		let mp3Size = 0;
		let mp3Failed = false;
		try {
			await runFfmpeg(
				[...rangeArgs, "-i", absolutePath, "-vn", "-c:a", "libmp3lame", "-q:a", "4", ...limitArgs, mp3Out],
				signal,
			);
			mp3Size = Bun.file(mp3Out).size;
		} catch (error) {
			if (signal?.aborted) throw error;
			mp3Failed = true;
		}
		if (mp3Size > maxBytes) {
			throw new MediaSizeLimitError(
				`Audio (${formatByteSize(mp3Size)}) exceeds ${formatByteSize(maxBytes)} limit; select a shorter :start-end range.`,
			);
		}
		if (!mp3Failed && mp3Size > 0) {
			return { buffer: Buffer.from(await Bun.file(mp3Out).bytes()), mimeType: "audio/mpeg" };
		}
		const fallbackOut = tmp.join("slice.wav");
		await runFfmpeg(
			[...rangeArgs, "-i", absolutePath, "-vn", "-c:a", "pcm_s16le", ...limitArgs, fallbackOut],
			signal,
		);
		const wavFile = Bun.file(fallbackOut);
		const wavSize = wavFile.size;
		if (wavSize === 0) throw new VideoError("Could not prepare audio payload.");
		if (wavSize > maxBytes) {
			throw new MediaSizeLimitError(
				`Audio (${formatByteSize(wavSize)}) exceeds ${formatByteSize(maxBytes)} limit; select a shorter :start-end range.`,
			);
		}
		return { buffer: Buffer.from(await wavFile.bytes()), mimeType: "audio/wav" };
	} finally {
		await tmp.remove().catch(() => {});
	}
}

/** Extract a `:start-end` audio clip bounded to `maxBytes`. */
export async function sliceAudioBuffer(
	absolutePath: string,
	startSec: number,
	endSec: number,
	maxBytes = Number.POSITIVE_INFINITY,
	signal?: AbortSignal,
	meta?: AudioMetadata,
): Promise<{ buffer: Buffer; mimeType: string }> {
	return await extractOrSliceAudioBuffer(absolutePath, meta, maxBytes, { startSec, endSec }, signal);
}

/** Load audio bytes for inline/provider wire use, stripping non-audio tracks or transcoding oversized lossless files. */
export async function prepareAudioBuffer(
	absolutePath: string,
	meta: AudioMetadata,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<{ buffer: Buffer; mimeType: string }> {
	const directMime = path.extname(absolutePath).toLowerCase() !== ".webm" ? audioMimeForPath(absolutePath) : undefined;
	if (directMime) {
		const file = Bun.file(absolutePath);
		if (file.size <= maxBytes) {
			return { buffer: Buffer.from(await file.bytes()), mimeType: directMime };
		}
	}
	return await extractOrSliceAudioBuffer(absolutePath, meta, maxBytes, undefined, signal);
}

/** Transcode an in-memory audio payload to MP3 or PCM WAV. */
export async function transcodeAudioToFormat(
	data: Buffer,
	sourceMimeType: string,
	targetFormat: "wav" | "mp3",
	signal?: AbortSignal,
): Promise<{ data: Buffer; mimeType: string }> {
	const tmp = await TempDir.create("omp-audio-transcode-");
	try {
		const ext = blobExtensionForMediaMimeType(sourceMimeType) ?? "bin";
		const inputPath = tmp.join(`input.${ext}`);
		const outputPath = tmp.join(`output.${targetFormat}`);
		await Bun.write(inputPath, data);
		const codecArgs = targetFormat === "mp3" ? ["-c:a", "libmp3lame", "-q:a", "4"] : ["-c:a", "pcm_s16le"];
		await runFfmpeg(["-i", inputPath, "-vn", ...codecArgs, outputPath], signal);
		const outBytes = await Bun.file(outputPath).bytes();
		if (outBytes.length === 0) throw new VideoError(`ffmpeg produced empty ${targetFormat} output`);
		return {
			data: Buffer.from(outBytes),
			mimeType: targetFormat === "mp3" ? "audio/mpeg" : "audio/wav",
		};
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

const SUPPORTED_AUDIO_TRANSCODE_TARGETS: readonly ("mp3" | "wav")[] = ["mp3", "wav"];

function candidateSupportedAudioFormats(allowed: readonly string[]): readonly ("mp3" | "wav")[] {
	return SUPPORTED_AUDIO_TRANSCODE_TARGETS.filter(format => allowed.includes(format));
}

export interface NormalizeProviderMediaOptions {
	sessionManager?: Partial<MediaFileSession>;
	allowGeminiFilesUpload?: boolean;
}

type MaterializedVideoPayload = Omit<VideoDataContent, "sourcePath" | "preview">;
const materializedVideoCache = new LRUCache<string, MaterializedVideoPayload>({
	max: 8,
	maxSize: 64 * 1024 * 1024,
	sizeCalculation: payload => Math.max(1, payload.data.length),
});

async function materializeVideoReferenceBlock(
	block: VideoReferenceContent,
	model: Model,
	signal: AbortSignal | undefined,
	options: NormalizeProviderMediaOptions | undefined,
): Promise<VideoDataContent | undefined> {
	signal?.throwIfAborted();
	const resolvedPath = resolveSessionMediaPath(block.sourcePath, options?.sessionManager);
	if (!resolvedPath) return undefined;
	try {
		const rawCeiling = mediaCeilingBytesForModel(model, {
			allowGeminiFilesUpload: options?.allowGeminiFilesUpload,
		});
		const file = Bun.file(resolvedPath);
		const stat = await file.stat();
		const sourceMime = block.mimeType || videoMimeForPath(resolvedPath) || "video/mp4";
		const cacheKey = `${resolvedPath}:${stat.size}:${Math.trunc(stat.mtimeMs)}:${rawCeiling}:${sourceMime}`;
		let payload = materializedVideoCache.get(cacheKey);
		if (!payload) {
			let data: string;
			let mimeType: string;
			if (isDirectNativeVideoMime(sourceMime) && stat.size <= rawCeiling) {
				const bytes = await file.bytes();
				data = Buffer.from(bytes).toBase64();
				mimeType = sourceMime;
			} else {
				const remuxed = await remuxVideoToMp4Buffer(resolvedPath, rawCeiling, signal);
				data = remuxed.buffer.toBase64();
				mimeType = remuxed.mimeType;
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
			payload = {
				type: "video_data",
				data,
				mimeType,
				...(durationSeconds !== undefined ? { durationSeconds } : {}),
				...(width !== undefined ? { width } : {}),
				...(height !== undefined ? { height } : {}),
				...(hasAudio !== undefined ? { hasAudio } : {}),
			};
			materializedVideoCache.set(cacheKey, payload);
		}
		return {
			...payload,
			sourcePath: block.sourcePath,
			...(block.preview ? { preview: block.preview } : {}),
		};
	} catch (error) {
		if (signal?.aborted) throw error;
		logger.warn("video: failed to materialize video reference, keeping preview fallback", {
			sourcePath: block.sourcePath,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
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
				content.push(materialized);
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
			let normalized: NormalizedAudioPayload | undefined;
			const dataHash = String(Bun.hash(part.data));
			for (const targetFormat of targetFormats) {
				const hit = transcodedAudioCache.get(`${targetFormat}:${part.mimeType}:${dataHash}`);
				if (hit) {
					normalized = hit;
					break;
				}
			}
			if (!normalized) {
				const raw = Buffer.from(part.data, "base64");
				let lastError: unknown;
				for (const targetFormat of targetFormats) {
					try {
						const result = await transcodeAudioToFormat(raw, part.mimeType, targetFormat, signal);
						normalized = { data: result.data.toBase64(), mimeType: result.mimeType };
						transcodedAudioCache.set(`${targetFormat}:${part.mimeType}:${dataHash}`, normalized);
						break;
					} catch (error) {
						if (signal?.aborted) throw error;
						lastError = error;
					}
				}
				if (!normalized) {
					logger.warn("audio: failed to transcode audio block, keeping original", {
						mimeType: part.mimeType,
						targetFormats,
						error: lastError instanceof Error ? lastError.message : String(lastError),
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

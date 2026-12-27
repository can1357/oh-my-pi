/**
 * Audio attachment probing, validation, and preparation for native audio models.
 *
 * OpenAI Responses API (`gpt-6.3-astra`) accepts inline `input_audio` data URLs up to
 * 20 minutes and 50 MiB (including the data URL prefix and base64 payload) in WAV, MP3,
 * M4A, WebM, Ogg, or raw PCM. Native formats within those limits ship verbatim without
 * requiring ffmpeg; other formats (FLAC, AAC, AIFF, Opus, WMA) or oversized uncompressed
 * WAV files transcode to MP3 via system ffmpeg.
 */
import * as path from "node:path";
import type { Api, AudioContent, Model } from "@oh-my-pi/pi-ai";
import { inlineMediaBudget, sendsAudioInputOnWire, takesResponsesAudio } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { resolveMaxRecordingSeconds } from "@oh-my-pi/pi-catalog/compat/request-size";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { audioMimeForPath, isNativeResponsesAudioMime } from "./audio-preview";
import {
	findMediaBinary,
	formatByteSize,
	formatDurationLong,
	type MediaRange,
	rangeInputArgs,
	requireMediaBinary,
	runFfmpeg,
	VideoError,
	waitForMediaProcess,
} from "./video";

const MP3_MIME = "audio/mpeg";

/** Longest recording to attach for a model whose catalog rules name no limit (20 minutes, OpenAI's limit). */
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
	/** ffprobe's guess at a length the format does not state, when ffmpeg is missing to measure it. */
	readonly guessedDurationSec?: number;
	readonly audioCodec: string | undefined;
	readonly sampleRate: number | undefined;
	readonly channels: number | undefined;
	readonly bitrate: number | undefined;
	readonly formatName: string | undefined;
}

/** Raised when an audio file cannot be probed, transcoded, or exceeds inline media limits. */
export class AudioError extends Error {}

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

/** Collect a media tool's output like `waitForMediaProcess`, reporting an abort as an `AudioError`. */
async function waitForAudioProcess(
	child: Bun.ReadableSubprocess,
	signal: AbortSignal | undefined,
): Promise<[stdout: string, stderr: string, exitCode: number]> {
	try {
		return await waitForMediaProcess(child, signal);
	} catch (error) {
		if (error instanceof VideoError) throw new AudioError(error.message);
		throw error;
	}
}

/** Length in seconds from the packet timestamps, without decoding; undefined when ffmpeg is missing or cannot tell. */
async function measureDuration(absolutePath: string, signal: AbortSignal | undefined): Promise<number | undefined> {
	const ffmpeg = findMediaBinary("ffmpeg");
	if (!ffmpeg) return undefined;
	const input = ["-v", "error", "-nostats", "-i", absolutePath, "-map", "0:a:0"];
	const child = Bun.spawn([ffmpeg, ...input, "-c", "copy", "-progress", "pipe:1", "-f", "null", "-"], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, , exitCode] = await waitForAudioProcess(child, signal);
	const microseconds = stdout.split("out_time_us=").at(-1)!;
	return exitCode === 0 ? Number.parseInt(microseconds, 10) / 1e6 : undefined;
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
			"warning",
			"-show_entries",
			"format=duration,format_name,bit_rate:stream=codec_type,codec_name,sample_rate,channels,bit_rate,duration",
			"-of",
			"json",
			absolutePath,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, exitCode] = await waitForAudioProcess(child, signal);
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
	const known = (value: number) => (Number.isFinite(value) && value > 0 ? value : undefined);
	const reported = rawDuration === undefined ? undefined : known(Number.parseFloat(rawDuration));
	// Raw AAC and MP3 without a length header get a guess from the bitrate, which can be several times off.
	const guessed = stderr.includes("Estimating duration from bitrate");
	const needsMeasuring = audio !== undefined && (reported === undefined || guessed);
	const durationSec = needsMeasuring ? known((await measureDuration(absolutePath, signal)) ?? 0) : reported;
	const sampleRate = audio?.sample_rate === undefined ? undefined : Number.parseInt(audio.sample_rate, 10);
	const rawBitrate = audio?.bit_rate ?? parsed.format?.bit_rate;
	const bitrate = rawBitrate === undefined ? undefined : Number.parseInt(rawBitrate, 10);
	return {
		durationSec,
		...(durationSec === undefined && reported !== undefined && { guessedDurationSec: reported }),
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

/**
 * Seconds of the recording a request would carry, or undefined when its length is unknown.
 * Throws when `range` starts past the end, or when that is over `maxSeconds`;
 * `clipSelector` is the shorter read the error suggests.
 */
export function checkedAudioDuration(
	absolutePath: string,
	meta: AudioMetadata,
	range: MediaRange | undefined,
	clipSelector: string,
	maxSeconds = MAX_AUDIO_DURATION_SEC,
): number | undefined {
	const end = Math.min(range?.end ?? Infinity, meta.durationSec ?? Infinity);
	const durationSec = Number.isFinite(end) ? end - (range?.start ?? 0) : undefined;
	if (durationSec !== undefined && durationSec <= 0) {
		throw new AudioError(
			`The clip starts after '${path.basename(absolutePath)}' ends (${formatDurationLong(meta.durationSec ?? 0)}).`,
		);
	}
	// Without ffmpeg to measure it, a guessed length still keeps a long recording out.
	const length = durationSec ?? meta.guessedDurationSec;
	if (length !== undefined && length > maxSeconds) {
		throw new AudioError(
			`Audio '${path.basename(absolutePath)}' is ${formatDurationLong(length)}, exceeding the ${formatDurationLong(maxSeconds)} limit. Read a shorter clip with ${clipSelector}.`,
		);
	}
	return durationSec;
}

/**
 * Prepare a local audio file as an inline `AudioContent` block, within what `model` takes per recording and per
 * request. Non-native formats, oversized uncompressed files and clips are transcoded to MP3 via ffmpeg.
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
		/** Attach only this part of the recording. */
		range?: MediaRange;
		/** Model the recording is for; OpenAI's limits apply without one. */
		model?: Model<Api>;
		/** Decode amplitude peaks for composer waveform rendering. Off by default. */
		waveform?: boolean;
	},
): Promise<PreparedAudioResult> {
	const signal = options?.signal;
	const wantWaveform = options?.waveform === true;
	const meta = options?.meta ?? (await probeAudio(absolutePath, signal));
	const range = options?.range;
	const model = options?.model;
	const maxSeconds = (model && resolveMaxRecordingSeconds(model)) ?? MAX_AUDIO_DURATION_SEC;
	const durationSec = checkedAudioDuration(absolutePath, meta, range, ":start-end (e.g. :0-1200)", maxSeconds);
	const sendsInline = model !== undefined && sendsAudioInputOnWire(model) && !takesResponsesAudio(model.api);
	const maxUrlBytes = sendsInline ? inlineMediaBudget(model) : MAX_INLINE_AUDIO_DATA_URL_BYTES;

	const detectedMime = options?.mimeType ?? audioMimeForPath(absolutePath);
	const file = Bun.file(absolutePath);
	const byteSize = file.size;
	if (byteSize === 0) {
		throw new AudioError(`Audio file '${path.basename(absolutePath)}' is empty.`);
	}

	const nativeOk =
		!range &&
		detectedMime !== undefined &&
		isNativeResponsesAudioMime(detectedMime) &&
		inlineDataUrlLength(detectedMime, byteSize) <= maxUrlBytes;

	if (nativeOk) {
		const bytes = Buffer.from(await file.arrayBuffer());
		const waveform = wantWaveform
			? await extractAudioWaveform(absolutePath, AUDIO_WAVEFORM_BINS, signal, bytes)
			: undefined;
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
		if (range)
			throw new AudioError("Reading part of a recording requires ffmpeg. Install it, or read the whole file.");
		throw new AudioError(
			`Audio '${path.basename(absolutePath)}' (${formatByteSize(byteSize)}) exceeds the ${formatByteSize(maxUrlBytes)} inline limit and ffmpeg is not installed to compress it.`,
		);
	}

	const transcodedBytes = await transcodeToMp3(absolutePath, range, signal);
	if (inlineDataUrlLength(MP3_MIME, transcodedBytes.byteLength) > maxUrlBytes) {
		throw new AudioError(
			`Audio '${path.basename(absolutePath)}' exceeds the ${formatByteSize(maxUrlBytes)} inline limit even after transcoding. Read a shorter clip with :start-end (e.g. :0-1200).`,
		);
	}
	const waveform =
		wantWaveform && !range ? await extractAudioWaveform(absolutePath, AUDIO_WAVEFORM_BINS, signal) : undefined;
	return {
		audio: {
			type: "audio",
			data: transcodedBytes.toBase64(),
			mimeType: MP3_MIME,
			...(durationSec !== undefined ? { durationSeconds: durationSec } : {}),
			...(options?.sourcePath ? { sourcePath: options.sourcePath } : {}),
		},
		meta,
		transcoded: true,
		...(waveform ? { waveform } : {}),
	};
}

/**
 * Decode a recording, or the `range` of it, for what its header may not say: how many seconds it
 * lasts and its loudest sample in dBFS. Either is undefined when ffmpeg reports none.
 */
export async function measureAudio(
	absolutePath: string,
	range: MediaRange | undefined,
	signal: AbortSignal | undefined,
): Promise<{ durationSec: number | undefined; peakDb: number | undefined }> {
	let stderr: string;
	try {
		const ffmpeg = requireMediaBinary("ffmpeg");
		const args = [...rangeInputArgs(range), "-i", absolutePath, "-vn", "-af", "volumedetect", "-f", "null", "-"];
		const child = Bun.spawn([ffmpeg, "-nostdin", "-hide_banner", ...args], { stdout: "pipe", stderr: "pipe" });
		[, stderr] = await waitForMediaProcess(child, signal);
	} catch (error) {
		if (error instanceof VideoError) throw new AudioError(error.message);
		throw error;
	}
	const peak = /max_volume: (-?[\d.]+) dB/.exec(stderr)?.[1];
	// Progress lines repeat; the last one is the end of the recording.
	const time = [...stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1);
	return {
		durationSec: time && Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]),
		peakDb: peak === undefined ? undefined : Number(peak),
	};
}

/** Encode a recording, or the `range` of it, as mono 96 kbps MP3, which every audio model takes. */
export async function transcodeToMp3(
	absolutePath: string,
	range: MediaRange | undefined,
	signal: AbortSignal | undefined,
): Promise<Buffer> {
	using tmp = TempDir.createSync("@pi-audio-transcode-");
	const outPath = tmp.join("audio.mp3");
	const encoding = ["-vn", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "96k", outPath];
	try {
		await runFfmpeg([...rangeInputArgs(range), "-i", absolutePath, ...encoding], signal);
	} catch (error) {
		if (error instanceof VideoError) throw new AudioError(error.message);
		throw error;
	}
	const bytes = Buffer.from(await Bun.file(outPath).arrayBuffer());
	if (bytes.byteLength === 0) {
		throw new AudioError(`Audio '${path.basename(absolutePath)}' produced no decodable audio stream.`);
	}
	return bytes;
}

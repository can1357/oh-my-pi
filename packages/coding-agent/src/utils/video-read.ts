/**
 * Local client-side decoder for OpenAI Responses `video_read` tool calls.
 *
 * Implements the client-execution wire contract documented in
 * https://developers.openai.com/api/docs/guides/tools-video-understanding and
 * OpenAI's reference `client_side_video_understanding` implementation using
 * system `ffprobe` and `ffmpeg`.
 *
 * All returned failure diagnostics are sanitized so local filesystem paths and
 * raw decoder errors never leak back to the model.
 */
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { VideoMetadataWireOutput, VideoReadFrameOptions, VideoReadMediaWireOutput } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { inlineDataUrlLength } from "./audio";
import { parseFrameRate, requireMediaBinary, VideoError, waitForMediaProcess } from "./video";

/** Maximum combined inline media data URLs per Responses request (512 MiB - 1). */
export const MAX_VIDEO_INLINE_BYTES = 512 * 1024 * 1024 - 1;
/** Maximum frames returned by a single `video_read_call_output`. */
export const MAX_VIDEO_FRAMES = 16_384;
/** Maximum decoded JPEG size before base64 encoding per frame (50 MiB). */
export const MAX_VIDEO_JPEG_BYTES = 50 * 1024 * 1024;
/** Maximum inline audio data URL size including prefix and base64 payload (50 MiB). */
export const MAX_VIDEO_AUDIO_URL_BYTES = 50 * 1024 * 1024;
/** Mono PCM sample rate used for WAV audio slices (matches OpenAI reference client). */
export const VIDEO_READ_AUDIO_RATE = 24_000;
/** Minimum audio clip length in samples at 24 kHz (12.5 ms). */
const MIN_VIDEO_AUDIO_SAMPLES = 300;
const TOO_LARGE_DIAGNOSTIC = "This read would exceed the inline media limit. Try a shorter interval or smaller frames.";

interface FfprobeSideData {
	side_data_type?: string;
	rotation?: number | string;
}

interface FfprobeDetailedStream {
	index?: number;
	codec_type?: string;
	width?: number;
	height?: number;
	sample_aspect_ratio?: string;
	avg_frame_rate?: string;
	r_frame_rate?: string;
	duration?: string;
	disposition?: {
		default?: number;
		attached_pic?: number;
	};
	tags?: {
		rotate?: string;
	};
	side_data_list?: FfprobeSideData[];
}

interface FfprobeDetailedFormat {
	duration?: string;
}

interface ProbedVideoReadInfo {
	readonly metadata: VideoMetadataWireOutput;
	readonly sarRatio: number;
}

/** Safe error message returned directly to the model as a `video_read` diagnostic. */
class SafeVideoReadError extends Error {}

function parseRatio(value: string | undefined): number {
	if (!value || value === "0:1" || value === "1:1" || value === "N/A") return 1;
	const sep = value.includes(":") ? ":" : "/";
	const idx = value.indexOf(sep);
	if (idx === -1) return 1;
	const num = Number.parseFloat(value.slice(0, idx));
	const den = Number.parseFloat(value.slice(idx + 1));
	if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return 1;
	return num / den;
}

function parseStreamRotation(stream: FfprobeDetailedStream): number {
	const sideRotation = stream.side_data_list?.find(
		entry => entry.rotation !== undefined && entry.rotation !== null,
	)?.rotation;
	const raw = sideRotation !== undefined ? Number(sideRotation) : stream.tags?.rotate ? Number(stream.tags.rotate) : 0;
	if (!Number.isFinite(raw)) return 0;
	const normalized = ((Math.round(raw) % 360) + 360) % 360;
	return normalized;
}

async function probeVideoReadInfo(absolutePath: string, signal?: AbortSignal): Promise<ProbedVideoReadInfo> {
	let ffprobe: string;
	try {
		ffprobe = requireMediaBinary("ffprobe");
	} catch {
		throw new SafeVideoReadError("Video inspection is unavailable because ffprobe is not installed on the host.");
	}
	if (signal?.aborted) throw new SafeVideoReadError("The video read was cancelled.");
	const child = Bun.spawn(
		[ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", absolutePath],
		{ stdout: "pipe", stderr: "pipe" },
	);
	let stdout: string;
	let exitCode: number;
	try {
		[stdout, , exitCode] = await waitForMediaProcess(child, signal);
	} catch (error) {
		if (signal?.aborted) throw new SafeVideoReadError("The video read was cancelled.");
		if (error instanceof VideoError) throw new SafeVideoReadError("The decoder could not inspect this video.");
		throw error;
	}
	if (exitCode !== 0) {
		throw new SafeVideoReadError("The decoder could not inspect this video.");
	}
	let parsed: { streams?: FfprobeDetailedStream[]; format?: FfprobeDetailedFormat };
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw new SafeVideoReadError("The decoder could not parse metadata for this video.");
	}

	const streams = parsed.streams ?? [];
	const videoStreams = streams.filter(s => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
	if (videoStreams.length === 0) {
		throw new SafeVideoReadError("The file has no video stream.");
	}
	const video = videoStreams.find(s => s.disposition?.default === 1) ?? videoStreams[0]!;
	const hasAudio = streams.some(s => s.codec_type === "audio");

	const formatDuration = parsed.format?.duration ? Number.parseFloat(parsed.format.duration) : Number.NaN;
	const streamDuration = video.duration ? Number.parseFloat(video.duration) : Number.NaN;
	const duration =
		Number.isFinite(formatDuration) && formatDuration > 0
			? formatDuration
			: Number.isFinite(streamDuration) && streamDuration > 0
				? streamDuration
				: 0;
	const sourceFps = parseFrameRate(video.avg_frame_rate) ?? parseFrameRate(video.r_frame_rate) ?? 0;
	if (duration <= 0 || sourceFps <= 0) {
		throw new SafeVideoReadError("The file needs a positive duration and measurable frame rate.");
	}

	const codedWidth = video.width ?? 0;
	const codedHeight = video.height ?? 0;
	if (codedWidth <= 0 || codedHeight <= 0) {
		throw new SafeVideoReadError("The file has invalid video dimensions.");
	}

	const sarRatio = parseRatio(video.sample_aspect_ratio);
	const rotation = parseStreamRotation(video);
	if (rotation !== 0 && rotation !== 90 && rotation !== 180 && rotation !== 270) {
		throw new SafeVideoReadError("Only right-angle display rotations are supported.");
	}
	const displayUnrotatedWidth = Math.max(1, Math.round(codedWidth * sarRatio));
	const displayUnrotatedHeight = codedHeight;
	const width = rotation % 180 === 0 ? displayUnrotatedWidth : displayUnrotatedHeight;
	const height = rotation % 180 === 0 ? displayUnrotatedHeight : displayUnrotatedWidth;

	return {
		metadata: {
			duration_seconds: duration,
			width,
			height,
			source_fps: sourceFps,
			has_audio: hasAudio,
		},
		sarRatio,
	};
}

/** Probe display metadata for a Responses `video_metadata_call_output`. Never leaks local paths. */
export async function probeVideoReadMetadata(
	absolutePath: string,
	signal?: AbortSignal,
): Promise<VideoMetadataWireOutput | string> {
	try {
		return (await probeVideoReadInfo(absolutePath, signal)).metadata;
	} catch (error) {
		if (error instanceof SafeVideoReadError) return error.message;
		return "The decoder could not inspect this video.";
	}
}

export interface VideoReadSegmentRequest {
	readonly startSeconds: number;
	readonly endSeconds: number;
	readonly modalities: readonly ("frames" | "audio")[];
	readonly frames?: VideoReadFrameOptions | null;
}

export interface VideoReadExecutionOptions {
	readonly signal?: AbortSignal;
	/** Remaining inline data-URL budget across the whole request (512 MiB cap minus prior reads). */
	readonly remainingInlineBytes?: number;
}

/**
 * ffmpeg input arguments to sample `absolutePath` from `start`, on the file's own clock. A recording that holds
 * still stores no frame until it changes, so the frame on screen at `start` can lie well before it: decoding
 * starts at the keyframe, and {@link samplingFilters} drops the frames that others replace before `start`.
 * The second before `start` matters in files whose frames before a keyframe need it (open GOP, usual in HEVC):
 * seeking right to them lands on that keyframe and loses them.
 */
export function samplingInput(absolutePath: string, start: number): string[] {
	const seek = start > 1 ? ["-ss", (start - 1).toFixed(6)] : [];
	return ["-copyts", "-start_at_zero", "-noaccurate_seek", ...seek, "-i", absolutePath, "-an", "-sn", "-dn"];
}

/** Filters that yield the picture on screen at `start`, `start + 1 / fps` and on, without end. */
export function samplingFilters(start: number, fps: number): string[] {
	return [
		"settb=AVTB",
		// The last picture stays on screen until the video ends, though nothing is stored after it. Must come before
		// `setpts`, which clears the frame rate in ffmpeg 7: the copies would then never advance in time.
		"tpad=stop=-1:stop_mode=clone",
		// Containers round times to their own tick (a millisecond in Matroska), which can put a frame just after its
		// step: 1 ms of slack keeps it there.
		"setpts=PTS-1000",
		// `round=up` shows the frame on screen at each step; rounding to the nearest shows one before it appears.
		`fps=${fps}:start_time=${start.toFixed(6)}:round=up`,
	];
}

/** Samples at `start`, `start + 1 / fps` and on, before `end`; the slack absorbs float error in the product. */
export function countSamples(start: number, end: number, fps: number): number {
	return Math.max(1, Math.ceil((end - start) * fps - 1e-6));
}

/** Checks `options` against the video and gives the ffmpeg run that samples it. */
function planSampling(
	info: ProbedVideoReadInfo,
	start: number,
	end: number,
	options: VideoReadFrameOptions,
): { ffmpeg: string; frameCount: number; filters: string[] } {
	if (!Number.isFinite(options.fps) || options.fps <= 0) {
		throw new SafeVideoReadError("Choose a positive frame rate.");
	}
	const { width, height } = info.metadata;
	const crop = options.crop ?? undefined;
	const x = crop ? crop.x : 0;
	const y = crop ? crop.y : 0;
	const w = crop ? crop.width : width;
	const h = crop ? crop.height : height;
	if (
		!Number.isInteger(x) ||
		!Number.isInteger(y) ||
		!Number.isInteger(w) ||
		!Number.isInteger(h) ||
		x < 0 ||
		y < 0 ||
		w <= 0 ||
		h <= 0 ||
		x + w > width ||
		y + h > height
	) {
		throw new SafeVideoReadError("Choose a crop inside the display dimensions.");
	}
	const size = options.size ?? undefined;
	if (
		size &&
		(!Number.isInteger(size.width) || !Number.isInteger(size.height) || size.width <= 0 || size.height <= 0)
	) {
		throw new SafeVideoReadError("Choose positive frame dimensions.");
	}

	const frameCount = countSamples(start, end, options.fps);
	if (frameCount > MAX_VIDEO_FRAMES) {
		throw new SafeVideoReadError("The read exceeds 16,384 frames. Try a shorter interval or lower frame rate.");
	}

	let ffmpeg: string;
	try {
		ffmpeg = requireMediaBinary("ffmpeg");
	} catch {
		throw new SafeVideoReadError("Video reading is unavailable because ffmpeg is not installed on the host.");
	}

	const filters = samplingFilters(start, options.fps);
	if (Math.abs(info.sarRatio - 1) > 1e-4) {
		filters.push(`scale=${info.metadata.width}:${info.metadata.height}:flags=bilinear`);
	}
	if (crop) {
		filters.push(`crop=${w}:${h}:${x}:${y}:exact=1`);
	}
	if (size && (size.width !== w || size.height !== h)) {
		filters.push(`scale=${size.width}:${size.height}:flags=lanczos`);
	}
	return { ffmpeg, frameCount, filters };
}

async function extractVideoReadFrames(
	absolutePath: string,
	info: ProbedVideoReadInfo,
	start: number,
	end: number,
	options: VideoReadFrameOptions,
	remainingBytes: number,
	signal: AbortSignal | undefined,
): Promise<{ frames: Array<{ timestamp_seconds: number; image_url: string }>; bytesUsed: number }> {
	const { ffmpeg, frameCount, filters } = planSampling(info, start, end, options);
	const tmp = TempDir.createSync("@pi-video-read-frames-");
	try {
		const outPattern = path.join(tmp.path(), "frame_%06d.jpg");
		const args = [
			ffmpeg,
			"-hide_banner",
			"-nostdin",
			"-loglevel",
			"error",
			...samplingInput(absolutePath, start),
			"-vf",
			filters.join(","),
			"-frames:v",
			String(frameCount),
			"-q:v",
			"5",
			outPattern,
		];
		const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
		let exitCode: number;
		try {
			[, , exitCode] = await waitForMediaProcess(child, signal);
		} catch {
			if (signal?.aborted) throw new SafeVideoReadError("The video read was cancelled.");
			throw new SafeVideoReadError("The decoder could not read this interval.");
		}
		if (exitCode !== 0) {
			throw new SafeVideoReadError("The decoder could not read this interval.");
		}

		const files = (await fsp.readdir(tmp.path()))
			.filter(name => name.startsWith("frame_") && name.endsWith(".jpg"))
			.sort();
		if (files.length === 0) {
			throw new SafeVideoReadError("No frame falls inside this interval. Try a wider interval.");
		}

		const frames: Array<{ timestamp_seconds: number; image_url: string }> = [];
		let bytesUsed = 0;
		const step = 1 / options.fps;

		for (let i = 0; i < files.length; i++) {
			const timestamp = start + i * step;
			const jpeg = Buffer.from(await Bun.file(path.join(tmp.path(), files[i]!)).arrayBuffer());
			if (jpeg.byteLength === 0) continue;
			if (jpeg.byteLength > MAX_VIDEO_JPEG_BYTES) {
				throw new SafeVideoReadError("An image exceeds 50 MiB. Try smaller frames.");
			}
			const url = `data:image/jpeg;base64,${jpeg.toBase64()}`;
			bytesUsed += url.length;
			if (bytesUsed > remainingBytes) {
				throw new SafeVideoReadError(TOO_LARGE_DIAGNOSTIC);
			}
			frames.push({ timestamp_seconds: Number(timestamp.toFixed(6)), image_url: url });
		}
		if (frames.length === 0) {
			throw new SafeVideoReadError("No frame falls inside this interval. Try a wider interval.");
		}
		return { frames, bytesUsed };
	} finally {
		tmp.removeSync();
	}
}

/**
 * Write the frames a read of `start` to `end` with `options` would return as an MP4 without sound, in which
 * frame `i` is on screen from `i / fps`. Returns how many there are, or a safe diagnostic on failure.
 */
export async function writeSampledClip(
	absolutePath: string,
	start: number,
	end: number,
	options: VideoReadFrameOptions,
	output: string,
	signal?: AbortSignal,
): Promise<number | string> {
	try {
		const info = await probeVideoReadInfo(absolutePath, signal);
		const { ffmpeg, frameCount, filters } = planSampling(info, start, end, options);
		filters.push("setpts=PTS-STARTPTS", "format=yuv420p");
		const child = Bun.spawn(
			[
				ffmpeg,
				"-hide_banner",
				"-nostdin",
				"-loglevel",
				"error",
				"-y",
				...samplingInput(absolutePath, start),
				"-vf",
				filters.join(","),
				"-frames:v",
				String(frameCount),
				// `setpts` clears the rate in ffmpeg 7, which would then write 25 frames per second.
				"-r",
				String(options.fps),
				"-c:v",
				"libx264",
				"-preset",
				"veryfast",
				"-crf",
				"18",
				"-movflags",
				"+faststart",
				output,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [, , exitCode] = await waitForMediaProcess(child, signal);
		return exitCode === 0 ? frameCount : "The decoder could not read this interval.";
	} catch (error) {
		if (error instanceof SafeVideoReadError) return error.message;
		return "The decoder could not read this interval.";
	}
}

async function extractVideoReadAudio(
	absolutePath: string,
	start: number,
	end: number,
	remainingBytes: number,
	signal: AbortSignal | undefined,
): Promise<{ audioUrl: string; bytesUsed: number }> {
	const duration = end - start;
	const samples = Math.round(duration * VIDEO_READ_AUDIO_RATE);
	if (samples < MIN_VIDEO_AUDIO_SAMPLES) {
		throw new SafeVideoReadError("Request at least 12.5 milliseconds of audio.");
	}
	const maxAudioUrlBytes = Math.min(remainingBytes, MAX_VIDEO_AUDIO_URL_BYTES);
	const estimatedWavUrlBytes = inlineDataUrlLength("audio/wav", 44 + 2 * samples);

	let ffmpeg: string;
	try {
		ffmpeg = requireMediaBinary("ffmpeg");
	} catch {
		throw new SafeVideoReadError("Video reading is unavailable because ffmpeg is not installed on the host.");
	}

	const tmp = TempDir.createSync("@pi-video-read-audio-");
	try {
		// Preroll before `-i` avoids dropping AAC priming packets near `start` (matching OpenAI's reference).
		const fastSeek = start > 0.5 ? start - 0.5 : 0;
		const postSeek = start - fastSeek;
		const seekArgs = [
			...(fastSeek > 0 ? ["-ss", fastSeek.toFixed(6)] : []),
			"-i",
			absolutePath,
			...(postSeek > 0 ? ["-ss", postSeek.toFixed(6)] : []),
			"-t",
			duration.toFixed(6),
		];

		const useM4a = estimatedWavUrlBytes > maxAudioUrlBytes;
		const outPath = path.join(tmp.path(), useM4a ? "slice.m4a" : "slice.wav");
		const mimeType = useM4a ? "audio/mp4" : "audio/wav";
		const codecArgs = useM4a
			? [
					"-vn",
					"-ac",
					"1",
					"-ar",
					String(VIDEO_READ_AUDIO_RATE),
					"-c:a",
					"aac",
					"-b:a",
					"96k",
					"-movflags",
					"+faststart",
				]
			: ["-vn", "-ac", "1", "-ar", String(VIDEO_READ_AUDIO_RATE), "-c:a", "pcm_s16le", "-f", "wav"];

		const child = Bun.spawn(
			[ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", ...seekArgs, ...codecArgs, outPath],
			{
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		let exitCode: number;
		try {
			[, , exitCode] = await waitForMediaProcess(child, signal);
		} catch {
			if (signal?.aborted) throw new SafeVideoReadError("The video read was cancelled.");
			throw new SafeVideoReadError("The decoder could not read this audio interval.");
		}
		if (exitCode !== 0) {
			throw new SafeVideoReadError("The decoder could not read this audio interval.");
		}
		const audioBytes = Buffer.from(await Bun.file(outPath).arrayBuffer());
		if (audioBytes.byteLength === 0) {
			throw new SafeVideoReadError("The decoder produced no audio for this interval.");
		}
		const url = `data:${mimeType};base64,${audioBytes.toBase64()}`;
		if (url.length > maxAudioUrlBytes) {
			throw new SafeVideoReadError(TOO_LARGE_DIAGNOSTIC);
		}
		return { audioUrl: url, bytesUsed: url.length };
	} finally {
		tmp.removeSync();
	}
}

/**
 * Execute one client-side `video_read_call` on an authorized local video file.
 * Returns media matching `ResponseVideoMediaInput`, or a safe diagnostic string on failure.
 */
export async function executeVideoRead(
	absolutePath: string,
	request: VideoReadSegmentRequest,
	options?: VideoReadExecutionOptions,
): Promise<VideoReadMediaWireOutput | string> {
	const signal = options?.signal;
	let remaining = Math.max(0, options?.remainingInlineBytes ?? MAX_VIDEO_INLINE_BYTES);
	try {
		const info = await probeVideoReadInfo(absolutePath, signal);
		const start = request.startSeconds;
		const rawEnd = request.endSeconds;
		if (!Number.isFinite(start) || !Number.isFinite(rawEnd)) {
			return "Specify a finite start and end time.";
		}
		const end = Math.min(rawEnd, info.metadata.duration_seconds);
		if (!(start >= 0 && start < end)) {
			return "Choose a nonempty interval inside the video.";
		}
		const modes = request.modalities;
		const validModes =
			modes.length > 0 && modes.length <= 2 && modes.every(mode => mode === "frames" || mode === "audio");
		const wantsFrames = modes.includes("frames");
		const wantsAudio = modes.includes("audio");
		if (!validModes || wantsFrames !== (request.frames !== undefined && request.frames !== null)) {
			return "Invalid modalities or frame options.";
		}

		const output: VideoReadMediaWireOutput = {};
		if (wantsFrames && request.frames) {
			const frameResult = await extractVideoReadFrames(
				absolutePath,
				info,
				start,
				end,
				request.frames,
				remaining,
				signal,
			);
			output.frames = frameResult.frames;
			remaining -= frameResult.bytesUsed;
		}
		if (wantsAudio && info.metadata.has_audio) {
			const audioResult = await extractVideoReadAudio(absolutePath, start, end, remaining, signal);
			output.audio = { start_seconds: start, audio_url: audioResult.audioUrl };
		}
		if (!output.frames && !output.audio) {
			return "This video has no audio track.";
		}
		return output;
	} catch (error) {
		if (error instanceof SafeVideoReadError) return error.message;
		return "The decoder could not read this interval.";
	}
}

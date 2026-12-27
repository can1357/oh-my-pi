/**
 * Video attachments via system ffmpeg/ffprobe.
 *
 * Vision models only see images, so videos enter context as a PNG contact
 * sheet (evenly spaced frames tiled into one image) plus a text block with
 * the usual metadata (resolution, codecs, duration, fps). A `:selector`
 * suffix extracts a single frame instead: a bare number is a frame index,
 * anything timestamp-shaped is a seek position.
 */
import * as path from "node:path";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { isVideoPath } from "./video-preview";
import { ptree } from "@oh-my-pi/pi-utils";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { $which, WhichCachePolicy } from "@oh-my-pi/pi-utils/which";

const VIDEO_MIME_BY_EXT: Record<string, string> = {
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".mkv": "video/x-matroska",
	".webm": "video/webm",
	".m4v": "video/x-m4v",
	".avi": "video/x-msvideo",
	".wmv": "video/x-ms-wmv",
};

/** Container MIME for a video path, or undefined for non-video. */
export function videoMimeForPath(filePath: string): string | undefined {
	return VIDEO_MIME_BY_EXT[path.extname(filePath).toLowerCase()];
}

/**
 * Frame (`clip.mp4:412`), timestamp (`clip.mp4:1h5m42s`) or clip-range
 * (`clip.mp4:90-150`, `clip.mp4:1h5m-1h7m`, `clip.mp4:90s-`) subread selector.
 */
export type VideoSelector =
	| { kind: "frame"; frame: number }
	| { kind: "time"; seconds: number; raw: string }
	| VideoClipRange;

/** Part of a recording or video, in seconds. */
export interface MediaRange {
	start: number;
	end: number;
}

/**
 * A clip window in seconds. An undefined `end` runs to the end of the video and
 * only bounds a `?q=` video question.
 */
export interface VideoClipRange {
	kind: "range";
	start: number;
	end: number | undefined;
	raw: string;
}

/** A selector naming a single frame. */
export type VideoFrameSelector = Exclude<VideoSelector, VideoClipRange>;

const FRAME_SELECTOR_RE = /^(?:f|frame)?(\d+)$/i;
const COLON_TIMESTAMP_RE = /^(?:(\d+):)?([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/;
const UNIT_TIMESTAMP_RE = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/i;
const BARE_SECONDS_RE = /^\d+\.\d+$/;

/**
 * Parse a read-selector suffix for a video path. Bare integers are frame
 * indices; colon/unit timestamps and fractional seconds are seek positions;
 * a `start-end` range ({@link parseMediaRange}), or one timestamp followed by
 * `-`, is a clip. Returns null when the suffix is not video-selector-shaped.
 */
export function parseVideoSelector(sel: string | undefined): VideoSelector | null {
	if (sel === undefined || sel.length === 0) return null;
	const trimmed = sel.trim();
	const range = parseMediaRange(trimmed);
	if (range) return { kind: "range", ...range, raw: trimmed };
	const frameMatch = FRAME_SELECTOR_RE.exec(trimmed);
	// A bare integer is always a frame index — timestamps need a unit, a colon,
	// or a fraction, so `:412` means frame 412 while `:42s` seeks to 42 seconds.
	if (frameMatch && !trimmed.includes(":") && !trimmed.toLowerCase().endsWith("s")) {
		const frame = Number.parseInt(frameMatch[1]!, 10);
		return Number.isSafeInteger(frame) ? { kind: "frame", frame } : null;
	}
	if (trimmed.endsWith("-")) {
		const startText = trimmed.slice(0, -1);
		const start = startText === "0" ? 0 : parseVideoTimestamp(startText);
		return start === null ? null : { kind: "range", start, end: undefined, raw: trimmed };
	}
	const seconds = parseVideoTimestamp(trimmed);
	return seconds === null ? null : { kind: "time", seconds, raw: trimmed };
}

/** Parse a `start-end` clip selector (`90-150`, `1:30-2:30`, `90s-2m`); a bare number is seconds. */
export function parseMediaRange(value: string | undefined): MediaRange | null {
	const parts = value?.split("-");
	if (parts?.length !== 2) return null;
	const [start, end] = parts.map(part => (/^\d+$/.test(part) ? Number(part) : parseVideoTimestamp(part)));
	return start != null && end != null && end > start ? { start, end } : null;
}

/** ffmpeg input options that seek to `range`. */
export function rangeInputArgs(range: MediaRange | undefined): string[] {
	return range ? ["-ss", String(range.start), "-t", String(range.end - range.start)] : [];
}

/** Parse a timestamp suffix into seconds, or null when not timestamp-shaped. */
export function parseVideoTimestamp(value: string): number | null {
	const colon = COLON_TIMESTAMP_RE.exec(value);
	if (colon) {
		const hours = colon[1] === undefined ? 0 : Number.parseInt(colon[1], 10);
		const minutes = Number.parseInt(colon[2]!, 10);
		const seconds = Number.parseFloat(colon[3]!);
		return hours * 3600 + minutes * 60 + seconds;
	}
	const unit = UNIT_TIMESTAMP_RE.exec(value);
	if (unit && (unit[1] !== undefined || unit[2] !== undefined || unit[3] !== undefined)) {
		const hours = unit[1] === undefined ? 0 : Number.parseFloat(unit[1]);
		const minutes = unit[2] === undefined ? 0 : Number.parseFloat(unit[2]);
		const seconds = unit[3] === undefined ? 0 : Number.parseFloat(unit[3]);
		if (value.toLowerCase().endsWith("m") && unit[3] === undefined) return hours * 3600 + minutes * 60;
		return hours * 3600 + minutes * 60 + seconds;
	}
	if (BARE_SECONDS_RE.test(value)) return Number.parseFloat(value);
	return null;
}

/**
 * Split a trailing video selector off a raw read path (`clip.mp4:1h5m42s`).
 * Pure string split — the caller checks the base resolves to a video file so
 * real filenames containing colons keep precedence.
 */
const VIDEO_PATH_SELECTOR_RE =
	/^(.*\.(?:mp4|mov|mkv|webm|m4v|avi|wmv|mp3|wav|m4a|aac|flac|ogg|oga|opus|aiff?|wma)):(.+)$/is;

export function splitVideoReadTarget(rawPath: string): { path: string; sel: string } | null {
	const match = VIDEO_PATH_SELECTOR_RE.exec(rawPath);
	if (!match) return null;
	const base = match[1]!;
	const sel = match[2]!;
	if ((isVideoPath(base) ? parseVideoSelector(sel) : parseMediaRange(sel)) === null) return null;
	return { path: base, sel };
}

/** Stream-level facts surfaced in the text details block. */
export interface VideoMetadata {
	readonly durationSec: number | undefined;
	readonly videoCodec: string | undefined;
	readonly audioCodec: string | undefined;
	readonly width: number | undefined;
	readonly height: number | undefined;
	readonly fps: number | undefined;
	readonly formatName: string | undefined;
}

/** Raised when ffmpeg/ffprobe is missing or a video operation fails. Message is user-facing. */
export class VideoError extends Error {}

interface FfmpegRelease {
	readonly major: number;
	readonly minor: number;
}

let ffmpegReleaseProbe: { binary: string; release: Promise<FfmpegRelease | undefined> } | undefined;

/** Major and minor release from `ffmpeg -version`, probed once per binary; undefined for unnumbered (git) builds. */
function ffmpegRelease(): Promise<FfmpegRelease | undefined> {
	const binary = requireMediaBinary("ffmpeg");
	if (ffmpegReleaseProbe?.binary !== binary) {
		ffmpegReleaseProbe = { binary, release: probeFfmpegRelease(binary) };
	}
	return ffmpegReleaseProbe.release;
}

async function probeFfmpegRelease(binary: string): Promise<FfmpegRelease | undefined> {
	try {
		const child = Bun.spawn([binary, "-version"], { stdout: "pipe", stderr: "pipe" });
		const [stdout] = await Promise.all([
			Bun.readableStreamToText(child.stdout),
			Bun.readableStreamToText(child.stderr),
			child.exited,
		]);
		const match = /^ffmpeg version n?(\d+)\.(\d+)/.exec(stdout);
		return match ? { major: Number(match[1]), minor: Number(match[2]) } : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Frame-passthrough flag across the ffmpeg 5.1 rename (`-vsync 0` became
 * `-fps_mode passthrough`, and ffmpeg 9 removed `-vsync` entirely). Unknown
 * releases keep the modern spelling.
 */
async function framePassthroughFlag(): Promise<string[]> {
	try {
		const release = await ffmpegRelease();
		if (release && release.major < 5) return ["-vsync", "0"];
	} catch {}
	return ["-fps_mode", "passthrough"];
}

/**
 * Package-manager bin dirs a GUI-launched or service process often lacks on PATH: Homebrew on macOS (Apple
 * Silicon, Intel) and WinGet's links dir on Windows.
 */
function mediaBinaryFallbackPath(): string {
	const dirs = ["/opt/homebrew/bin", "/usr/local/bin"];
	if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"));
	return dirs.join(path.delimiter);
}

/** Locate a system media binary on PATH or standard package-manager fallback dirs, or undefined if absent. */
export function findMediaBinary(name: "ffmpeg" | "ffprobe"): string | undefined {
	return $which(name) ?? $which(name, { PATH: mediaBinaryFallbackPath() }) ?? undefined;
}

/** What to tell a user who sends media without the binary `name` installed. */
function missingMediaBinaryMessage(name: "ffmpeg" | "ffprobe"): string {
	const install =
		process.platform === "win32"
			? "Run `winget install Gyan.FFmpeg`"
			: process.platform === "darwin"
				? "Run `brew install ffmpeg`"
				: "Install `ffmpeg` with your package manager";
	return `Audio and video need ${name}, which is not installed. ${install} (it includes ffmpeg and ffprobe) and try again.`;
}

/** Resolve a system media binary or throw a user-facing install hint. */
export function requireMediaBinary(name: "ffmpeg" | "ffprobe"): string {
	const found = findMediaBinary(name);
	if (!found) throw new VideoError(missingMediaBinaryMessage(name));
	return found;
}

interface FfprobeStream {
	codec_type?: string;
	codec_name?: string;
	width?: number;
	height?: number;
	avg_frame_rate?: string;
	r_frame_rate?: string;
}

interface FfprobeFormat {
	duration?: string;
	format_name?: string;
}

export function parseFrameRate(value: string | undefined): number | undefined {
	if (!value || value === "0/0") return undefined;
	const slash = value.indexOf("/");
	if (slash === -1) {
		const parsed = Number.parseFloat(value);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
	}
	const num = Number.parseFloat(value.slice(0, slash));
	const den = Number.parseFloat(value.slice(slash + 1));
	if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0 || num <= 0) return undefined;
	return num / den;
}

/**
 * Probe container metadata with ffprobe. Never throws on unparseable output —
 * unknown fields come back undefined so the read still yields a contact sheet.
 */
export async function probeVideo(absolutePath: string, signal?: AbortSignal): Promise<VideoMetadata> {
	const ffprobe = requireMediaBinary("ffprobe");
	if (signal?.aborted) throw new VideoError("Video operation aborted.");
	const child = Bun.spawn(
		[
			ffprobe,
			"-v",
			"error",
			"-show_entries",
			"format=duration,format_name:stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate",
			"-of",
			"json",
			absolutePath,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, exitCode] = await waitForMediaProcess(child, signal);
	if (exitCode !== 0) {
		throw new VideoError(
			`Could not probe video '${path.basename(absolutePath)}': ${stderr.trim().slice(-300) || `ffprobe exited ${exitCode}`}`,
		);
	}
	let parsed: { streams?: FfprobeStream[]; format?: FfprobeFormat };
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw new VideoError(`Could not probe video '${path.basename(absolutePath)}': unexpected ffprobe output.`);
	}
	const video = parsed.streams?.find(stream => stream.codec_type === "video");
	const audio = parsed.streams?.find(stream => stream.codec_type === "audio");
	const duration = parsed.format?.duration === undefined ? undefined : Number.parseFloat(parsed.format.duration);
	return {
		durationSec: duration !== undefined && Number.isFinite(duration) && duration > 0 ? duration : undefined,
		videoCodec: video?.codec_name,
		audioCodec: audio?.codec_name,
		width: video?.width,
		height: video?.height,
		fps: parseFrameRate(video?.avg_frame_rate) ?? parseFrameRate(video?.r_frame_rate),
		formatName: parsed.format?.format_name,
	};
}

/** Collects a media tool's stdout, stderr and exit code, killing it when `signal` aborts (reported as a `VideoError`). */
export async function waitForMediaProcess(
	child: {
		readonly stdout: ReadableStream<Uint8Array>;
		readonly stderr: ReadableStream<Uint8Array>;
		readonly exited: Promise<number>;
		kill(): void;
	},
	signal: AbortSignal | undefined,
): Promise<[stdout: string, stderr: string, exitCode: number]> {
	const killOnAbort = () => {
		child.kill();
	};
	signal?.addEventListener("abort", killOnAbort, { once: true });
	try {
		return await untilAborted(
			signal,
			Promise.all([Bun.readableStreamToText(child.stdout), Bun.readableStreamToText(child.stderr), child.exited]),
		);
	} catch (error) {
		if (signal?.aborted) throw new VideoError("Video operation aborted.");
		throw error;
	} finally {
		signal?.removeEventListener("abort", killOnAbort);
	}
}

/** Whole hours, minutes and seconds of a non-negative duration (negative clamps to zero). */
function splitHms(totalSeconds: number): { hours: number; minutes: number; seconds: number } {
	const floored = Math.max(0, Math.floor(totalSeconds));
	const hours = Math.floor(floored / 3600);
	const minutes = Math.floor((floored % 3600) / 60);
	const seconds = floored % 60;
	return { hours, minutes, seconds };
}

/** Format seconds as `1h5m42s` (or `m:ss` below an hour) for details blocks. */
export function formatVideoTimestamp(totalSeconds: number): string {
	const { hours, minutes, seconds } = splitHms(totalSeconds);
	if (hours > 0) return `${hours}h${minutes}m${String(seconds).padStart(2, "0")}s`;
	return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatDurationLong(totalSeconds: number): string {
	const { hours, minutes, seconds } = splitHms(totalSeconds);
	const parts: string[] = [];
	if (hours > 0) parts.push(`${hours}h`);
	if (minutes > 0 || hours > 0) parts.push(`${minutes}m`);
	parts.push(`${seconds}s`);
	return parts.join(" ");
}

/**
 * One-line text details for a video: name, container, duration, resolution,
 * fps, codecs, file size. Shared by reads and @mention/CLI attachments.
 */
export function formatVideoDetails(
	displayPath: string,
	meta: VideoMetadata,
	fileSize: number,
	mimeType: string | undefined,
): string {
	const lines = [`Video: ${displayPath}`];
	if (mimeType) lines.push(`- Container: ${mimeType}${meta.formatName ? ` (${meta.formatName})` : ""}`);
	else if (meta.formatName) lines.push(`- Container: ${meta.formatName}`);
	lines.push(
		`- Duration: ${meta.durationSec !== undefined ? `${formatDurationLong(meta.durationSec)} (${meta.durationSec.toFixed(1)}s)` : "unknown"}`,
		`- Resolution: ${meta.width !== undefined && meta.height !== undefined ? `${meta.width}x${meta.height}` : "unknown"}`,
		`- FPS: ${meta.fps !== undefined ? meta.fps.toFixed(2) : "unknown"}`,
		`- Video codec: ${meta.videoCodec ?? "unknown"}`,
		`- Audio codec: ${meta.audioCodec ?? "none"}`,
		`- Size: ${formatByteSize(fileSize)}`,
	);
	return lines.join("\n");
}

/** Binary-unit size (`512 B`, `1.5 KiB`, `3.2 MiB`) for resource details. */
export function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const kib = bytes / 1024;
	if (kib < 1024) return `${kib.toFixed(1)} KiB`;
	const mib = kib / 1024;
	if (mib < 1024) return `${mib.toFixed(1)} MiB`;
	return `${(mib / 1024).toFixed(1)} GiB`;
}

/** Base64 PNG bytes plus its MIME, ready to attach as an image block. */
export interface VideoPng {
	readonly data: string;
	readonly mimeType: "image/png";
}

/** Run ffmpeg with bounded, abort-aware process cleanup and a user-facing failure. */
export async function runFfmpeg(args: string[], signal?: AbortSignal): Promise<void> {
	const ffmpeg = requireMediaBinary("ffmpeg");
	if (signal?.aborted) throw new VideoError("Video operation aborted.");
	const child = Bun.spawn([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [, stderr, exitCode] = await waitForMediaProcess(child, signal);
	if (exitCode !== 0) throw new VideoError(`ffmpeg failed (exit ${exitCode}): ${stderr.trim().slice(-300)}`);
}

/** Whether models that take inline video read this container as it is. */
export function isInlineVideoMime(mimeType: string | undefined): boolean {
	return mimeType === "video/mp4" || mimeType === "video/webm" || mimeType === "video/quicktime";
}

/**
 * Write a video, or the `range` of it, to `output` as MP4. A whole H.264 or HEVC file only changes container; anything
 * else is encoded at up to 1280 pixels wide, since copying streams can cut only at keyframes.
 */
export async function writeMp4(
	absolutePath: string,
	output: string,
	meta: VideoMetadata,
	range: MediaRange | undefined,
	signal?: AbortSignal,
): Promise<void> {
	const copy = !range && (meta.videoCodec === "h264" || meta.videoCodec === "hevc");
	const video = copy
		? ["-c:v", "copy"]
		: [
				"-c:v",
				"libx264",
				"-preset",
				"veryfast",
				"-crf",
				"28",
				"-pix_fmt",
				"yuv420p",
				"-vf",
				"scale='trunc(min(1280,iw)/2)*2':-2",
			];
	const streams = ["-map", "0:v:0", "-map", "0:a:0?", ...video, "-c:a", "aac", "-b:a", "96k", "-ac", "2"];
	await runFfmpeg(
		[...rangeInputArgs(range), "-i", absolutePath, ...streams, "-movflags", "+faststart", output],
		signal,
	);
}

/**
 * The yt-dlp binary, or null when it is not installed. A hit comes from the shared `$which` cache; a miss is looked
 * up again, so a yt-dlp installed after the first miss is found without a restart.
 */
export function findYtDlp(): string | null {
	const lookup = (cache?: WhichCachePolicy) =>
		$which("yt-dlp", { cache }) ?? $which("yt-dlp", { PATH: mediaBinaryFallbackPath(), cache });
	return lookup() ?? lookup(WhichCachePolicy.Fresh);
}

/**
 * Run yt-dlp; resolves its stdout, throws a `VideoError` on failure. yt-dlp starts ffmpeg to merge tracks, so an
 * abort stops its whole process tree and waits until it is gone, leaving no writer in the download directory.
 */
export async function runYtDlp(binary: string, args: string[], signal?: AbortSignal): Promise<string> {
	if (signal?.aborted) throw new VideoError("Video operation aborted.");
	const child = ptree.spawn([binary, ...args], { signal, detached: true });
	const { stdout, stderr, exitCode, exitError } = await child.wait({ allowAbort: true, allowNonZero: true });
	if (exitError?.aborted) throw new VideoError("Video operation aborted.");
	if (exitCode !== 0) throw new VideoError(`yt-dlp failed (exit ${exitCode}): ${stderr.trim().slice(-300)}`);
	return stdout;
}

/**
 * Output heights tried, largest first, when a video must shrink to ride inline.
 * Gemini samples 1 frame/s at low media resolution by default, so a 1 fps
 * re-encode loses nothing the model would have seen.
 */
const INLINE_VIDEO_HEIGHTS = [720, 480, 360] as const;

/**
 * Re-encode `absolutePath` (optionally cut to `range`) into `out`, an MP4 of at
 * most `maxBytes`. Each pass trades height for size at 1 fps with mono
 * speech-grade audio; the first pass that fits stays at `out`, or a `VideoError`
 * is thrown when even the smallest does not. FFmpeg stops a pass once its output
 * passes `maxBytes`, so no pass writes more than the limit to disk. Nothing is
 * read into memory, so an upload can stream `out` as a file-backed Blob.
 */
export async function transcodeVideoToFile(
	absolutePath: string,
	range: VideoClipRange | undefined,
	maxBytes: number,
	out: string,
	signal?: AbortSignal,
): Promise<void> {
	const cut = range
		? ["-ss", String(range.start), ...(range.end === undefined ? [] : ["-to", String(range.end)])]
		: [];
	for (const height of INLINE_VIDEO_HEIGHTS) {
		await runFfmpeg(
			[
				...cut,
				"-i",
				absolutePath,
				"-vf",
				// yuv420p needs even dimensions: an odd source height below the cap is rounded down, and `-2` keeps the
				// derived width even.
				`fps=1,scale=-2:'trunc(min(${height},ih)/2)*2'`,
				"-c:v",
				"libx264",
				"-preset",
				"veryfast",
				"-crf",
				"30",
				"-pix_fmt",
				"yuv420p",
				"-c:a",
				"aac",
				"-b:a",
				"32k",
				"-ac",
				"1",
				"-movflags",
				"+faststart",
				// Stop the pass once it has written past the limit: a pass cut there ends above `maxBytes`, so it is
				// retried smaller like one that finished too large, and never fills the temp volume first.
				"-fs",
				String(maxBytes + 1),
				out,
			],
			signal,
		);
		// Size the pass on disk: an over-limit pass is retried smaller, never read into memory.
		const size = Bun.file(out).size;
		if (size === 0) throw new VideoError("ffmpeg produced an empty clip; is the range past the end?");
		if (size <= maxBytes) return;
	}
	throw new VideoError(
		`Video is too large to send inline even at ${INLINE_VIDEO_HEIGHTS.at(-1)}p and 1 fps (over ${formatByteSize(maxBytes)}). Ask about a shorter clip range (e.g. :10m-15m).`,
	);
}

/**
 * {@link transcodeVideoToFile} for wires that only take inline video: the bytes
 * of the clip that fits `maxBytes`, which an inline request carries anyway.
 */
export async function transcodeVideoForInline(
	absolutePath: string,
	range: VideoClipRange | undefined,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	const tmp = await TempDir.create("@omp-video-inline-");
	try {
		const out = tmp.join("clip.mp4");
		await transcodeVideoToFile(absolutePath, range, maxBytes, out, signal);
		return await Bun.file(out).bytes();
	} finally {
		await tmp.remove().catch(() => {});
	}
}

/** The thumbnails that materialized (non-empty files); throws `VideoError(emptyMessage)` when none did. */
function materializedThumbs(thumbPaths: readonly string[], emptyMessage: string): string[] {
	const available = thumbPaths.filter(thumb => Bun.file(thumb).size > 0);
	if (available.length === 0) throw new VideoError(emptyMessage);
	return available;
}

/** Tile `thumbs` into one frame at `output`; `tile` is the ffmpeg tile spec (`COLSxROWS[:options]`). */
async function tileThumbs(
	thumbs: readonly string[],
	tile: string,
	output: string,
	signal?: AbortSignal,
): Promise<void> {
	// Tile lays out consecutive frames of one stream, so concat the stills
	// first — without it only the first thumb fills the grid.
	const concat = thumbs.map((_, i) => `[${i}:v]`).join("");
	await runFfmpeg(
		[
			...thumbs.flatMap(thumb => ["-i", thumb]),
			"-filter_complex",
			`${concat}concat=n=${thumbs.length}:v=1:a=0,tile=${tile}`,
			"-frames:v",
			"1",
			output,
		],
		signal,
	);
}

/**
 * Extract one frame as PNG: timestamp selectors seek (`-ss` before `-i`),
 * frame indices use the `select` filter from the start.
 */
export async function extractVideoFramePng(
	absolutePath: string,
	selector: VideoFrameSelector,
	signal?: AbortSignal,
): Promise<VideoPng> {
	const tmp = await TempDir.create("omp-video-frame-");
	try {
		const out = tmp.join("frame.png");
		if (selector.kind === "time") {
			await runFfmpeg(["-ss", String(selector.seconds), "-i", absolutePath, "-frames:v", "1", out], signal);
		} else {
			await runFfmpeg(
				[
					"-i",
					absolutePath,
					"-vf",
					`select='eq(n\\,${selector.frame})'`,
					...(await framePassthroughFlag()),
					"-frames:v",
					"1",
					out,
				],
				signal,
			);
		}
		const bytes = await Bun.file(out)
			.bytes()
			.catch(() => null);
		if (!bytes || bytes.length === 0) {
			const at = selector.kind === "time" ? `timestamp ${selector.raw}` : `frame ${selector.frame}`;
			throw new VideoError(`No frame at ${at} — it may be past the end of the video.`);
		}
		return { data: Buffer.from(bytes).toBase64(), mimeType: "image/png" };
	} finally {
		await tmp.remove().catch(() => {});
	}
}

/** ffmpeg `-q:v` JPEG qualities for HEIF stills: near-lossless, then a pass under half that size. */
const STILL_IMAGE_JPEG_QUALITIES = [3, 12] as const;

/**
 * Decode a HEIC, HEIF or AVIF still, which the image pipeline cannot read, to a full-resolution
 * JPEG of at most `maxBytes`, so the resize note keeps the photo's true size. A dense
 * high-megapixel photo over the cap at near-lossless quality gets one lower-quality pass. Camera
 * photos are tiled, and before 8.1 the ffmpeg CLI decodes only one tile of them.
 */
export async function decodeStillImageJpeg(
	absolutePath: string,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	const release = await ffmpegRelease();
	if (release && (release.major < 8 || (release.major === 8 && release.minor < 1))) {
		throw new VideoError(
			`ffmpeg ${release.major}.${release.minor} cannot decode tiled HEIF images such as camera photos; ffmpeg 8.1 or newer can.`,
		);
	}
	const tmp = await TempDir.create("omp-still-image-");
	try {
		const out = tmp.join("image.jpg");
		let decodedBytes = 0;
		for (const quality of STILL_IMAGE_JPEG_QUALITIES) {
			await runFfmpeg(["-i", absolutePath, "-frames:v", "1", "-q:v", String(quality), out], signal);
			const bytes = await Bun.file(out)
				.bytes()
				.catch(() => null);
			if (!bytes || bytes.length === 0) throw new VideoError("ffmpeg wrote no image.");
			if (bytes.length <= maxBytes) return bytes;
			decodedBytes = bytes.length;
		}
		throw new VideoError(
			`It decodes to ${formatByteSize(decodedBytes)} of JPEG, over the ${formatByteSize(maxBytes)} image limit.`,
		);
	} finally {
		await tmp.remove().catch(() => {});
	}
}

/** Contact-sheet layout: thumbnails, grid columns/rows. */
export interface ContactSheet {
	readonly png: VideoPng;
	readonly thumbs: number;
	readonly cols: number;
	readonly rows: number;
}

const CONTACT_SHEET_THUMBS = 6;
const CONTACT_SHEET_COLS = 3;
const CONTACT_SHEET_THUMB_WIDTH = 320;

/**
 * Build a contact-sheet preview: evenly spaced frames across the duration,
 * tiled into one PNG. Input seeks keep each extraction cheap even on long
 * files; the tile pass only ever sees thumbnail-sized inputs.
 */
export async function buildVideoContactSheetPng(
	absolutePath: string,
	meta: VideoMetadata,
	signal?: AbortSignal,
): Promise<ContactSheet> {
	const thumbs = CONTACT_SHEET_THUMBS;
	const cols = CONTACT_SHEET_COLS;
	const rows = Math.ceil(thumbs / cols);
	const tmp = await TempDir.create("omp-video-sheet-");
	try {
		const duration = meta.durationSec;
		const times: number[] =
			duration !== undefined && duration > 0
				? Array.from({ length: thumbs }, (_, i) => (duration * (i + 0.5)) / thumbs)
				: Array.from({ length: thumbs }, (_, i) => i);
		const thumbPaths = times.map((_, i) => tmp.join(`thumb-${i}.png`));
		await Promise.all(
			times.map((time, i) =>
				runFfmpeg(
					[
						"-ss",
						String(time),
						"-i",
						absolutePath,
						"-frames:v",
						"1",
						"-vf",
						`scale=${CONTACT_SHEET_THUMB_WIDTH}:-1`,
						thumbPaths[i]!,
					],
					signal,
				).catch(error => {
					// Past-the-end seeks on short/odd files leave a hole; the tile
					// pass runs over whatever thumbs materialized instead. Cancellation
					// is not a missing frame and must still stop every worker promptly.
					if (signal?.aborted) throw error;
				}),
			),
		);
		const available = materializedThumbs(thumbPaths, "Could not extract any preview frames from this video.");
		const sheet = tmp.join("sheet.png");
		await tileThumbs(available, `${cols}x${rows}`, sheet, signal);
		const bytes = await Bun.file(sheet)
			.bytes()
			.catch(() => null);
		if (!bytes || bytes.length === 0) throw new VideoError("Could not build a video preview grid for this file.");
		return {
			png: { data: Buffer.from(bytes).toBase64(), mimeType: "image/png" },
			thumbs: available.length,
			cols,
			rows,
		};
	} finally {
		await tmp.remove().catch(() => {});
	}
}

/** Options for selecting changed frames and composing a labeled recording contact sheet. */
export interface ChangedFrameContactSheetOptions {
	/** Destination PNG path. */
	readonly outputPath: string;
	/** Constant frame rate of the encoded source. */
	readonly fps: number;
	/** Minimum changed-pixel ratio needed to retain an intermediate frame. */
	readonly threshold: number;
	/** Maximum number of tiles, including the first and last frames. */
	readonly maxTiles?: number;
}

/** A labeled contact sheet built from visually changed frames. */
export interface ChangedFrameContactSheet {
	/** Absolute destination path. */
	readonly path: string;
	/** PNG bytes ready for a vision image block. */
	readonly png: VideoPng;
	/** Number of rendered thumbnails. */
	readonly thumbs: number;
	/** Tile-grid columns. */
	readonly cols: number;
	/** Tile-grid rows. */
	readonly rows: number;
	/** Output PNG width. */
	readonly width: number;
	/** Output PNG height. */
	readonly height: number;
}

interface ScoredFrame {
	index: number;
	score: number;
}

const CHANGE_SAMPLE_WIDTH = 64;
const CHANGE_SAMPLE_HEIGHT = 64;
const CHANGE_PIXEL_DELTA = 16;
const RECORDING_CONTACT_THUMB_WIDTH = 320;

function formatContactSheetTimestamp(seconds: number): string {
	const tenths = Math.max(0, Math.round(seconds * 10));
	const minutes = Math.floor(tenths / 600);
	const secondsWithinMinute = Math.floor((tenths % 600) / 10);
	return `${String(minutes).padStart(2, "0")}:${String(secondsWithinMinute).padStart(2, "0")}.${tenths % 10}`;
}

async function selectChangedFrames(
	rawPath: string,
	threshold: number,
	maxTiles: number,
	signal?: AbortSignal,
): Promise<number[]> {
	const frameBytes = CHANGE_SAMPLE_WIDTH * CHANGE_SAMPLE_HEIGHT;
	const reader = Bun.file(rawPath).stream().getReader();
	let pending = Buffer.alloc(0);
	let previous: Buffer | undefined;
	let frameIndex = 0;
	let lastIndex = -1;
	const changed: ScoredFrame[] = [];
	try {
		for (;;) {
			if (signal?.aborted) throw new VideoError("Video operation aborted.");
			const { done, value } = await reader.read();
			if (done) break;
			pending =
				pending.length === 0
					? Buffer.from(value)
					: Buffer.concat([pending, Buffer.from(value)], pending.length + value.length);
			while (pending.length >= frameBytes) {
				const frame = pending.subarray(0, frameBytes);
				pending = pending.subarray(frameBytes);
				if (previous) {
					let changedPixels = 0;
					for (let i = 0; i < frameBytes; i++) {
						if (Math.abs(frame[i]! - previous[i]!) > CHANGE_PIXEL_DELTA) changedPixels++;
					}
					const score = changedPixels / frameBytes;
					if (score >= threshold) {
						changed.push({ index: frameIndex, score });
						changed.sort((a, b) => b.score - a.score || a.index - b.index);
						if (changed.length > Math.max(0, maxTiles - 2)) changed.pop();
					}
				}
				previous = Buffer.from(frame);
				lastIndex = frameIndex;
				frameIndex++;
			}
		}
	} finally {
		reader.releaseLock();
	}
	if (lastIndex < 0) throw new VideoError("Could not decode frames for the recording contact sheet.");
	const selected = new Set<number>([0, lastIndex]);
	for (const frame of changed) selected.add(frame.index);
	return [...selected].sort((a, b) => a - b);
}

/**
 * Select visually changed frames from a constant-frame-rate video and write a
 * timestamp-labeled PNG contact sheet. Analysis is disk-backed and streamed.
 */
export async function buildChangedFrameContactSheetPng(
	absolutePath: string,
	options: ChangedFrameContactSheetOptions,
	signal?: AbortSignal,
): Promise<ChangedFrameContactSheet> {
	const maxTiles = Math.max(2, Math.min(12, Math.floor(options.maxTiles ?? 12)));
	const tmp = await TempDir.create("omp-video-change-sheet-");
	try {
		const raw = tmp.join("frames.gray");
		await runFfmpeg(
			[
				"-i",
				absolutePath,
				"-vf",
				`scale=${CHANGE_SAMPLE_WIDTH}:${CHANGE_SAMPLE_HEIGHT},format=gray`,
				"-f",
				"rawvideo",
				raw,
			],
			signal,
		);
		const indexes = await selectChangedFrames(raw, options.threshold, maxTiles, signal);
		const rawThumbPaths = indexes.map((_, i) => tmp.join(`thumb-raw-${i}.png`));
		const labelPaths = indexes.map((_, i) => tmp.join(`label-${i}.png`));
		const thumbPaths = indexes.map((_, i) => tmp.join(`thumb-${i}.png`));
		await Promise.all(
			indexes.map(async (index, i) => {
				const seconds = index / options.fps;
				const label = formatContactSheetTimestamp(seconds);
				try {
					await runFfmpeg(
						[
							"-ss",
							String(Math.max(0, seconds - 0.001)),
							"-i",
							absolutePath,
							"-frames:v",
							"1",
							"-vf",
							`scale=${RECORDING_CONTACT_THUMB_WIDTH}:-2`,
							rawThumbPaths[i]!,
						],
						signal,
					);
					const labelSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${RECORDING_CONTACT_THUMB_WIDTH}" height="30"><rect width="100%" height="100%" fill="#000" fill-opacity=".7"/><text x="8" y="22" fill="#fff" font-size="18" font-family="monospace">${label}</text></svg>`;
					const labelPng = await rasterizeSvg(Buffer.from(labelSvg), RECORDING_CONTACT_THUMB_WIDTH, 30);
					await Bun.write(labelPaths[i]!, labelPng);
					await runFfmpeg(
						[
							"-i",
							rawThumbPaths[i]!,
							"-i",
							labelPaths[i]!,
							"-filter_complex",
							"[0:v][1:v]overlay=0:H-h",
							"-frames:v",
							"1",
							thumbPaths[i]!,
						],
						signal,
					);
				} catch (error) {
					if (signal?.aborted) throw error;
				}
			}),
		);
		const available = materializedThumbs(thumbPaths, "Could not extract contact-sheet frames from the recording.");
		const cols = Math.min(CONTACT_SHEET_COLS, available.length);
		const rows = Math.ceil(available.length / cols);
		await tileThumbs(available, `${cols}x${rows}:padding=0:margin=0:color=black`, options.outputPath, signal);
		const bytes = await Bun.file(options.outputPath)
			.bytes()
			.catch(() => null);
		if (!bytes || bytes.length === 0) throw new VideoError("Could not build the recording contact sheet.");
		const metadata = await new Bun.Image(bytes).metadata();
		return {
			path: options.outputPath,
			png: { data: Buffer.from(bytes).toBase64(), mimeType: "image/png" },
			thumbs: available.length,
			cols,
			rows,
			width: metadata.width,
			height: metadata.height,
		};
	} finally {
		await tmp.remove().catch(() => {});
	}
}

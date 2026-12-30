import * as fs from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { modelSupportsVideoRead } from "@oh-my-pi/pi-ai/providers/openai-shared";
import {
	base64Length,
	inlineMediaBudget,
	MAX_VIDEO_SAMPLING_FPS,
	sendsAudioInputOnWire,
	sendsImageInputOnWire,
	takesVideoSamplingRate,
} from "@oh-my-pi/pi-ai/providers/vision-guard";
import { isEnoent, logger, prompt } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { providerImageBudget } from "@oh-my-pi/snapcompact";
import { InternalUrlRouter, sessionResolveContext } from "../internal-urls";
import viewVideoDescription from "../prompts/tools/view-video.md" with { type: "text" };
import { AudioError, findSounds, MAX_AUDIO_DURATION_SEC, prepareAudioContent, SILENCE_DB } from "../utils/audio";
import { transcriptHint } from "../utils/media-transcript";
import { buildVideoContactSheetPng, type MediaRange, probeVideo } from "../utils/video";
import {
	findPictureChanges,
	MAX_COMPARED_SECONDS,
	type PictureChange,
	type PictureChanges,
} from "../utils/video-changes";
import { isVideoPath } from "../utils/video-preview";
import { executeVideoRead, probeVideoReadMetadata, writeSampledClip } from "../utils/video-read";
import { formatPathRelativeToCwd, resolveReadPath, specialFileKind } from "./path-utils";
import type { ToolSession } from "./registry";
import { ToolError } from "./tool-errors";

/** Frames one call may return as pictures; each one stays in context as its own image. */
const MAX_FRAMES = 40;
/** Frames one call may return as a clip, which costs a model that takes video a fraction of the pictures. */
const MAX_CLIP_FRAMES = 240;
const DEFAULT_SHORT_SIDE = 360;
/** Longest edge every image-capable provider accepts in a request with many images. */
const MAX_LONG_EDGE = 2000;
/** Entries a measured list may have before the rest is only counted. */
const MAX_LISTED = 24;
/** Times listed of one area that keeps changing. */
const MAX_TIMES = 6;

const viewVideoSchema = type({
	path: type("string").describe("video file"),
	"start?": type("number").describe("seconds; default 0"),
	"end?": type("number").describe("seconds; default the end of the video"),
	"fps?": type("number").describe("frames per second; default 1, or fewer when the part is long"),
	"size?": type("number").describe(`short side of each frame in pixels; default ${DEFAULT_SHORT_SIDE}`),
	"crop?": type({ x: "number", y: "number", width: "number", height: "number" }).describe(
		"area to zoom into, in source pixels",
	),
	"audio?": type("boolean").describe("include the sound; default true"),
});

export interface ViewVideoToolDetails {
	readonly path: string;
	readonly startSeconds: number;
	readonly endSeconds: number;
	readonly frameCount: number;
	readonly hasAudio: boolean;
}

type Content = AgentToolResult["content"];

interface Shown {
	content: Content;
	frameCount: number;
	/** Base64 characters of the request a clip takes. */
	clipLength?: number;
}

/** The frames to return of a video, once checked. */
interface View {
	file: string;
	start: number;
	end: number;
	frames: { fps: number; size: { width: number; height: number }; crop?: typeof viewVideoSchema.infer.crop };
}

/**
 * Whether `model` is sent images and has no `video_read` of its own. A model that is sent whole videos
 * qualifies too: it sees them at a fixed rate and size (Gemini: 1 fps), so it needs this for the rest.
 */
export function supportsViewVideo(model: Model | null | undefined): boolean {
	return model != null && sendsImageInputOnWire(model) && !modelSupportsVideoRead(model);
}

const seconds = (value: number): string => String(Number(value.toFixed(3)));
const span = ({ start, end }: MediaRange): string =>
	end - start < 0.0005 ? `${seconds(start)}s` : `${seconds(start)}-${seconds(end)}s`;

/** `value` cut, never rounded up, to three significant digits. */
function floorToThreeDigits(value: number): number {
	const unit = 10 ** (Math.floor(Math.log10(value)) - 2);
	return Number((Math.floor(value / unit) * unit).toPrecision(3));
}

function listed(lines: string[]): string {
	const rest = lines.length - MAX_LISTED;
	return lines.slice(0, MAX_LISTED).join("\n") + (rest > 0 ? `\n… and ${rest} more; narrow the part to see them` : "");
}

function describeTimes(changes: PictureChange[]): string {
	const times = changes.map(change => `${span(change)}${change.count > 1 ? ` (${change.count} changes)` : ""}`);
	if (times.length <= MAX_TIMES) return times.join(", ");
	return `${times.slice(0, MAX_TIMES - 1).join(", ")}, … ${times.at(-1)} (${times.length} times in all)`;
}

function describeChanges(measured: PictureChanges | undefined, length: number, cropped: boolean): string {
	const head = `Picture changes${cropped ? " in the crop" : ""}`;
	if (length > MAX_COMPARED_SECONDS) {
		return `${head}: not measured, the part is longer than ${MAX_COMPARED_SECONDS / 60} minutes.`;
	}
	if (!measured) return `${head}: could not be measured.`;
	const { fps, areas } = measured;
	const rate = `measured at ${Number(fps.toFixed(2))} frames per second`;
	if (areas.length === 0) return `${head}, ${rate}: none.`;
	const lines = areas.map(
		({ x, y, width, height, changes }) => `${describeTimes(changes)} at x ${x}, y ${y}, ${width}x${height}`,
	);
	return `${head}, ${rate}, with the area in source pixels:\n${listed(lines)}`;
}

function describeSounds(sounds: MediaRange[] | undefined, length: number): string {
	if (length > MAX_AUDIO_DURATION_SEC) {
		return `Sound: not measured, the part is longer than ${MAX_AUDIO_DURATION_SEC / 60} minutes.`;
	}
	if (!sounds) return "Sound: could not be measured.";
	return sounds.length === 0
		? `Sound, measured: nothing above ${SILENCE_DB} dB in the first audio track.`
		: `Sound, measured (${sounds.length}): ${listed(sounds.map(span)).replaceAll("s\n", "s, ")}`;
}

/** `task`, or undefined when it fails: the result is worth having without a measurement or a preview. */
async function optional<T>(task: Promise<T>): Promise<T | undefined> {
	try {
		return await task;
	} catch (error) {
		logger.debug("view_video went on without a part of its result", { error });
		return undefined;
	}
}

/**
 * `video_read` for models whose API has no such tool: the same frames as ordinary images, each after its
 * time, or as a clip for a model that samples video at a given rate, and the soundtrack as ordinary audio.
 */
export class ViewVideoTool implements AgentTool<typeof viewVideoSchema, ViewVideoToolDetails> {
	readonly name = "view_video";
	readonly approval = "read" as const;
	readonly label = "View Video";
	readonly summary = "Look closely at part of a video, with its sound";
	readonly description = prompt.render(viewVideoDescription, {
		maxFrames: MAX_FRAMES,
		maxClipFrames: MAX_CLIP_FRAMES,
		maxClipFps: MAX_VIDEO_SAMPLING_FPS,
		maxComparedMinutes: MAX_COMPARED_SECONDS / 60,
	});
	readonly parameters = viewVideoSchema;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: typeof viewVideoSchema.infer,
		signal?: AbortSignal,
	): Promise<AgentToolResult<ViewVideoToolDetails>> {
		const file = await this.#resolve(params.path, signal);
		const meta = await probeVideoReadMetadata(file, signal);
		signal?.throwIfAborted();
		if (typeof meta === "string") throw new ToolError(meta);

		const start = params.start ?? 0;
		const end = Math.min(params.end ?? meta.duration_seconds, meta.duration_seconds);
		if (!(start >= 0 && start < end)) {
			throw new ToolError(`Choose a part inside the video, which is ${seconds(meta.duration_seconds)}s long.`);
		}
		const length = end - start;
		const model = this.session.getActiveModel?.();
		const asClip =
			model !== undefined &&
			takesVideoSamplingRate(model) &&
			// A clip is sent from the session's own copy, which an unsaved session cannot keep.
			this.session.keepMediaFile !== undefined &&
			!!this.session.getArtifactsDir?.();
		const maxFrames = asClip ? MAX_CLIP_FRAMES : Math.min(MAX_FRAMES, providerImageBudget(model));
		const asked = params.fps ?? Math.min(1, maxFrames / length);
		// Above what the model samples, pictures would cost many times the clip for a few more frames.
		const fps = asClip ? Math.min(asked, MAX_VIDEO_SAMPLING_FPS) : asked;
		if (!(fps > 0)) throw new ToolError("Choose a positive fps.");
		// The slack keeps `maxFrames / length` itself from counting as one frame more.
		if (length * fps > maxFrames + 1e-6) {
			throw new ToolError(
				`${seconds(length)}s at ${fps} fps is ${Math.ceil(length * fps)} frames; one call returns at most ${maxFrames}. Shorten the part or use fps ${floorToThreeDigits(maxFrames / length)} or less.`,
			);
		}

		// Models that fill in every option send an empty crop for none.
		const crop = params.crop?.width === 0 && params.crop.height === 0 ? undefined : params.crop;
		const { width, height } = crop ?? meta;
		const shortSide = params.size ?? DEFAULT_SHORT_SIDE;
		const scale = Math.min(shortSide / Math.min(width, height), MAX_LONG_EDGE / Math.max(width, height));
		if (!(scale > 0 && Number.isFinite(scale))) throw new ToolError("Choose a positive size and crop.");
		// H.264 takes even sizes only.
		const step = asClip ? 2 : 1;
		const toSize = (value: number) => Math.max(step, Math.round((value * scale) / step) * step);
		const size = { width: toSize(width), height: toSize(height) };

		const view: View = { file, start, end, frames: { fps, size, crop } };
		const withSound = meta.has_audio && params.audio !== false;
		// Without frames there is no result: stop measuring.
		const failed = new AbortController();
		const running = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal;
		const [shown, changes, sounds] = await Promise.all([
			asClip ? this.#clip(view, inlineMediaBudget(model), running) : this.#pictures(view, running),
			length > MAX_COMPARED_SECONDS
				? undefined
				: optional(findPictureChanges(file, meta, start, end, crop, running)),
			withSound && length <= MAX_AUDIO_DURATION_SEC
				? optional(findSounds(file, { start, end }, running))
				: undefined,
		]).catch(error => {
			failed.abort();
			throw error;
		});
		signal?.throwIfAborted();

		const displayPath = formatPathRelativeToCwd(file, this.session.cwd);
		const part = `${displayPath}:${seconds(start)}-${seconds(end)}`;
		const content: Content = [
			{
				type: "text",
				text: [
					`Video ${part} of ${seconds(meta.duration_seconds)}s, ${meta.width}x${meta.height}, ${meta.has_audio ? "with sound" : "no sound"}. Frames at ${Number(fps.toPrecision(3))} fps, ${size.width}x${size.height}${crop ? ` of only the area at x ${crop.x}, y ${crop.y}, ${crop.width}x${crop.height}` : ""}.`,
					describeChanges(changes, length, crop !== undefined),
					...(withSound ? [describeSounds(sounds, length)] : []),
				].join("\n"),
			},
			...shown.content,
		];

		let hasAudio = false;
		if (withSound) {
			if (model && sendsAudioInputOnWire(model)) {
				try {
					const { audio } = await prepareAudioContent(file, { signal, range: { start, end }, padSilence: true });
					// Past the limit the request would drop the clip, which comes first.
					if (shown.clipLength && shown.clipLength + audio.data.length > inlineMediaBudget(model)) {
						throw new AudioError("with the clip it is over the request size limit; choose a shorter part.");
					}
					content.push(
						{ type: "text", text: `Sound from ${seconds(start)}s to ${seconds(end)}s:` },
						{ ...audio, sourcePath: file },
					);
					hasAudio = true;
				} catch (error) {
					if (!(error instanceof AudioError)) throw error;
					signal?.throwIfAborted();
					content.push({ type: "text", text: `Sound left out: ${error.message}` });
				}
			} else {
				const hint = transcriptHint(this.session, part).trim();
				if (hint) content.push({ type: "text", text: hint });
			}
		}
		return {
			content,
			details: { path: file, startSeconds: start, endSeconds: end, frameCount: shown.frameCount, hasAudio },
		};
	}

	/** Each frame after its time; equal ones in a row once. */
	async #pictures(view: View, signal: AbortSignal): Promise<Shown> {
		const output = await executeVideoRead(
			view.file,
			{ startSeconds: view.start, endSeconds: view.end, modalities: ["frames"], frames: view.frames },
			{ signal },
		);
		signal?.throwIfAborted();
		if (typeof output === "string") throw new ToolError(output);
		const frames = output.frames ?? [];
		const content: Content = [];
		for (let first = 0; first < frames.length;) {
			const frame = frames[first]!;
			let next = first + 1;
			while (next < frames.length && frames[next]!.image_url === frame.image_url) next++;
			const same =
				next - first > 1 ? `-${seconds(frames[next - 1]!.timestamp_seconds)}s, ${next - first} equal frames` : "";
			content.push(
				{ type: "text", text: `${seconds(frame.timestamp_seconds)}s${same}` },
				{
					type: "image",
					data: frame.image_url.slice(frame.image_url.indexOf(",") + 1),
					mimeType: "image/jpeg",
				},
			);
			first = next;
		}
		return { content, frameCount: frames.length };
	}

	/** The frames as a video that holds exactly them, with the rate that makes the model look at each one. */
	async #clip(view: View, budget: number, signal: AbortSignal): Promise<Shown> {
		using tmp = TempDir.createSync("@pi-view-video-");
		const path = tmp.join("clip.mp4");
		const { fps, size } = view.frames;
		const frameCount = await writeSampledClip(view.file, view.start, view.end, view.frames, path, signal);
		signal?.throwIfAborted();
		if (typeof frameCount === "string") throw new ToolError(frameCount);
		const fileSize = Bun.file(path).size;
		const clipLength = base64Length(fileSize);
		if (clipLength > budget) {
			throw new ToolError(
				`The clip is ${(clipLength / 2 ** 20).toFixed(1)} MB, and a request takes ${(budget / 2 ** 20).toFixed(1)} MB. Use a smaller size or crop, a lower fps or a shorter part.`,
			);
		}
		const kept = await this.session.keepMediaFile?.(path, "video");
		if (!kept) throw new ToolError("The clip could not be stored in the session.");
		// For a model that takes no video, should the session move to one.
		const preview = await optional(this.#preview(path, view, frameCount, signal));
		return {
			content: [
				{
					type: "text",
					text: `The attached clip starts at ${seconds(view.start)}s of the video: add ${seconds(view.start)} to times in it.`,
				},
				{
					type: "video",
					videoId: `vid_v_${Bun.hash(kept.url).toString(36).slice(0, 12)}`,
					sourcePath: kept.url,
					mimeType: "video/mp4",
					samplingFps: fps,
					...(preview ? { preview } : {}),
					metadata: {
						durationSeconds: frameCount / fps,
						...size,
						sourceFps: fps,
						hasAudio: false,
						fileSize,
					},
				},
			],
			frameCount,
			clipLength,
		};
	}

	/** The clip at `path` as one picture. */
	async #preview(
		path: string,
		view: View,
		frameCount: number,
		signal: AbortSignal,
	): Promise<ImageContent | undefined> {
		if (frameCount === 1) {
			const { content } = await this.#pictures(view, signal);
			return content.find(block => block.type === "image");
		}
		const { png } = await buildVideoContactSheetPng(path, await probeVideo(path, signal), signal);
		return { type: "image", data: png.data, mimeType: png.mimeType };
	}

	/** The video file behind a path or a URL with a local file, such as an attached `local://` one. */
	async #resolve(input: string, signal: AbortSignal | undefined): Promise<string> {
		const router = InternalUrlRouter.instance();
		const file = router.canResolve(input)
			? await router.locate(input, sessionResolveContext(this.session, { signal }))
			: await resolveReadPath(input, this.session.cwd);
		if (file === null) throw new ToolError(`Video not found: ${input}`);
		try {
			const stat = await fs.stat(file);
			if (stat.isDirectory()) throw new ToolError(`'${input}' is a directory, not a video.`);
			const kind = specialFileKind(stat);
			if (kind) throw new ToolError(`'${input}' is a ${kind}, not a video.`);
		} catch (error) {
			if (isEnoent(error)) throw new ToolError(`Video not found: ${input}`);
			throw error;
		}
		// Seeking in other containers (MPEG-TS, FLV) can land past the requested time and show later pictures.
		if (!isVideoPath(file)) {
			throw new ToolError(`'${input}' is not a video type this opens. Convert it to MP4 with ffmpeg first.`);
		}
		return file;
	}
}

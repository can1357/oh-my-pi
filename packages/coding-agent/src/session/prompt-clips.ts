/** Audio and video a client sends with a prompt, fitted to the model that will read them. */
import type { AudioContent, Model, VideoDataContent } from "@oh-my-pi/pi-ai";
import { sendsAudioInputOnWire, sendsVideoInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { isGeminiFilesUploadEnabled } from "../blob-broker/settings";
import type { Settings } from "../config/settings";
import { encodePcm16Wav } from "../stt/wav";
import { canonicalAudioMime } from "@oh-my-pi/pi-ai/utils/audio-mime";
import { AudioError, audioInputTargetForModel, inlineDataUrlLength, prepareAudioBytes } from "../utils/audio";
import {
	formatByteSize,
	isDirectNativeVideoMime,
	MediaSizeLimitError,
	mediaCeilingBytesForModel,
	VideoError,
} from "../utils/video";
import type { PromptClips } from "./agent-session-types";

/** {@link PromptClips} fitted to a model. */
export type FittedClips = { [K in "audios" | "videos"]-?: NonNullable<PromptClips[K]> } & { omitted: string[] };

interface UploadOptions {
	readonly allowGeminiFilesUpload: boolean;
}

/** `clip` with the fields later code relies on: the Rust and Go clients may leave out `type`, `data` and `mimeType`. */
function complete<T extends AudioContent | VideoDataContent>(clip: T, type: T["type"]): T {
	return { ...clip, type, data: clip.data ?? "", mimeType: clip.mimeType ?? "" };
}

/** A clip the client named by URL or provider file: there are no bytes to check or convert. */
function isReference(clip: AudioContent | VideoDataContent): boolean {
	return !clip.data && Boolean(clip.url || clip.providerFile);
}

/** Base64 as providers take it; a client's may hold line breaks, which decoding it cleans up. */
const CLEAN_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function withDuration(audio: AudioContent, durationSeconds: number | undefined): AudioContent {
	return durationSeconds === undefined ? audio : { ...audio, durationSeconds };
}

async function fitAudio(
	audio: AudioContent,
	model: Model,
	options: UploadOptions,
	signal: AbortSignal | undefined,
): Promise<AudioContent> {
	if (!sendsAudioInputOnWire(model)) throw new AudioError(`${model.name} does not take audio input`);
	if (isReference(audio)) return audio;
	let mimeType = canonicalAudioMime(audio.mimeType);
	const target = audioInputTargetForModel(model, options);
	const size = Buffer.byteLength(audio.data, "base64");
	const clean = size > 0 && audio.data.length % 4 === 0 && CLEAN_BASE64_RE.test(audio.data);
	// Sent as it came: nothing to convert, and no length limit to probe it for.
	if (
		clean &&
		target.maxDurationSec === undefined &&
		target.accepts(mimeType) &&
		inlineDataUrlLength(mimeType, size) <= target.maxEncodedBytes
	) {
		return withDuration({ type: "audio", data: audio.data, mimeType }, audio.durationSeconds);
	}
	let bytes: Uint8Array = Buffer.from(audio.data, "base64");
	let base64 = clean ? audio.data : undefined;
	if (bytes.byteLength === 0) throw new AudioError("the clip is empty");
	if (mimeType === "audio/pcm") {
		// Headerless samples do not say how to read them; as a WAV file, ffmpeg and every model can.
		const samples = new Int16Array(bytes.byteLength >> 1);
		new Uint8Array(samples.buffer).set(bytes.subarray(0, samples.byteLength));
		bytes = encodePcm16Wav([samples], audio.format?.sampleRate);
		mimeType = "audio/wav";
		base64 = undefined;
	}
	const { audio: fitted } = await prepareAudioBytes(bytes, mimeType, { target, signal, base64 });
	return withDuration(fitted, fitted.durationSeconds ?? audio.durationSeconds);
}

function fitVideo(video: VideoDataContent, model: Model, options: UploadOptions): VideoDataContent {
	if (!sendsVideoInputOnWire(model)) throw new VideoError(`${model.name} does not take video input`);
	if (isReference(video)) return video;
	const mimeType = video.mimeType.split(";", 1)[0]!.trim().toLowerCase();
	if (!isDirectNativeVideoMime(mimeType))
		throw new VideoError(`${mimeType || "its type"} is not MP4, WebM or QuickTime`);
	const size = Buffer.byteLength(video.data, "base64");
	if (size === 0) throw new VideoError("the clip is empty");
	assertVideoFits(size, model, options);
	return { ...video, mimeType };
}

/** Throws {@link MediaSizeLimitError} for a video of `size` bytes over what `model` takes in one. */
export function assertVideoFits(size: number, model: Model, options: UploadOptions): void {
	const ceiling = mediaCeilingBytesForModel(model, options);
	if (size <= ceiling) return;
	throw new MediaSizeLimitError(
		`${formatByteSize(size)} is over the ${formatByteSize(ceiling)} ${model.name} takes in one video`,
	);
}

/**
 * Fits the clips a client sent (RPC, ACP) to `session`'s model as `read` fits a file: audio is converted to a format,
 * length and size its wire takes, and a clip it cannot take is left out with a line saying why. Attachments made in
 * the TUI are prepared from their files when they are attached instead.
 */
export async function fitPromptClips(
	session: {
		readonly model: Model | undefined;
		readonly settings: Settings;
		readonly startupModelRebind?: Promise<void> | undefined;
	},
	clips: PromptClips,
	signal?: AbortSignal,
): Promise<FittedClips> {
	// Until discovery settles, the model may not list the audio or video it takes.
	if (session.startupModelRebind) await untilAborted(signal, session.startupModelRebind);
	const { model, settings } = session;
	const audios = (clips.audios ?? []).map(clip => complete(clip, "audio"));
	const videos = (clips.videos ?? []).map(clip => complete(clip, "video_data"));
	// Without a model the prompt is refused whole, and the client keeps its clips.
	if (!model) return { audios, videos, omitted: [] };
	const options: UploadOptions = { allowGeminiFilesUpload: isGeminiFilesUploadEnabled(settings) };
	const fitted: FittedClips = { audios: [], videos: [], omitted: [] };
	const omit = (kind: "audio" | "video", error: unknown): void => {
		signal?.throwIfAborted();
		const refused =
			error instanceof AudioError || error instanceof VideoError || error instanceof MediaSizeLimitError;
		if (!refused) throw error;
		fitted.omitted.push(`[${kind} omitted: ${error.message}]`);
	};
	for (const audio of audios) {
		try {
			fitted.audios.push(await fitAudio(audio, model, options, signal));
		} catch (error) {
			omit("audio", error);
		}
	}
	for (const video of videos) {
		try {
			fitted.videos.push(fitVideo(video, model, options));
		} catch (error) {
			omit("video", error);
		}
	}
	return fitted;
}

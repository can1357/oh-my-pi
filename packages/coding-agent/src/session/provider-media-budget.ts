/**
 * What audio and video one provider request carries: converted to what the model's wire takes, within the request's
 * inline media budget, oldest dropped first.
 */
import * as fs from "node:fs/promises";
import type { Context, Message, Model, UserContentBlock, VideoDataContent } from "@oh-my-pi/pi-ai";
import { modelSupportsVideoRead } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { sendsAudioInputOnWire, sendsVideoInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { canonicalAudioMime } from "@oh-my-pi/pi-ai/utils/audio-mime";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { logger } from "@oh-my-pi/pi-utils";
import { type AudioInputTarget, base64Length, describedAudioInputTarget, prepareAudioBytes } from "../utils/audio";
import { type MediaFileSession, resolveSessionMediaPath } from "../utils/media-file";
import {
	formatByteSize,
	inlineMediaBudgetForModel,
	isDirectNativeVideoMime,
	mediaCeilingBytesForModel,
	omittedInlineMedia,
	probeVideo,
	remuxVideoToMp4Buffer,
	VIDEO_REENCODE_DESCRIPTION,
	videoMimeForPath,
} from "../utils/video";
import { DEFAULT_EVICTION_STEP_PERCENT, oldestMediaToDrop } from "./provider-image-budget";

/** A media block that requests carry in another form than the history holds. */
interface MediaConversion {
	readonly kind: "audio" | "video";
	/** The block converted; its conversion lives as long as it does. */
	readonly source: UserContentBlock;
	/** Identifies the form wanted of `source`. */
	readonly key: string;
	/** Base64 length of the result, when it is known without converting. */
	readonly size?: number;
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
	const size = known?.size ?? conversion.size;
	if (room <= 0 || (size !== undefined && size > room)) return "over-budget";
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
		const size = knownConversion(conversion)?.size ?? conversion.size;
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

/** The file behind a video reference, as the model takes it; undefined when no file backs the reference. */
async function videoConversion(
	part: UserContentBlock,
	rawCeiling: number,
	signal: AbortSignal | undefined,
	options: NormalizeProviderMediaOptions | undefined,
): Promise<MediaConversion | undefined> {
	if (part.type !== "video") return undefined;
	const resolvedPath = resolveSessionMediaPath(part.sourcePath, options?.sessionManager);
	if (!resolvedPath) return undefined;
	const stat = await fs.stat(resolvedPath, { bigint: true }).catch(() => undefined);
	if (!stat) return undefined;
	const sourceMime = part.mimeType || videoMimeForPath(resolvedPath) || "video/mp4";
	const direct = isDirectNativeVideoMime(sourceMime) && stat.size <= rawCeiling;
	return {
		kind: "video",
		source: part,
		// Size and millisecond times alone would serve the old bytes of a file replaced in place.
		key: `${resolvedPath}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${rawCeiling}:${sourceMime}`,
		...(direct ? { size: base64Length(Number(stat.size)) } : {}),
		convert: async () => {
			const remuxed = direct ? undefined : await remuxVideoToMp4Buffer(resolvedPath, rawCeiling, signal);
			const metadata = part.metadata;
			const probed = metadata?.durationSeconds
				? undefined
				: await probeVideo(resolvedPath, signal).catch(error => {
						if (signal?.aborted) throw error;
						return undefined;
					});
			const durationSeconds = metadata?.durationSeconds ?? probed?.durationSec;
			const width = metadata?.width ?? probed?.width;
			const height = metadata?.height ?? probed?.height;
			const hasAudio = metadata?.hasAudio ?? (probed ? probed.audioCodec !== undefined : undefined);
			// Neither a source path nor a preview: the block is built after secrets are redacted and blocked images
			// are dropped, and it outlives a change of either setting.
			const video: VideoDataContent = {
				type: "video_data",
				data: (remuxed?.buffer ?? (await Bun.file(resolvedPath).bytes())).toBase64(),
				mimeType: remuxed?.mimeType ?? sourceMime,
				...(durationSeconds !== undefined ? { durationSeconds } : {}),
				...(width !== undefined ? { width } : {}),
				...(height !== undefined ? { height } : {}),
				...(hasAudio !== undefined ? { hasAudio } : {}),
			};
			if (!remuxed?.reencoded) return [video];
			const limit = formatByteSize(rawCeiling);
			return [
				{
					type: "text",
					text: `Note: this video was ${VIDEO_REENCODE_DESCRIPTION} to fit the ${limit} video input limit.`,
				},
				video,
			];
		},
	};
}

/** The content of a message that carries media to the model. */
function mediaContent(message: Message): readonly UserContentBlock[] | undefined {
	if (message.role !== "user" && message.role !== "developer" && message.role !== "toolResult") return undefined;
	return Array.isArray(message.content) ? message.content : undefined;
}

export interface NormalizeProviderMediaOptions {
	sessionManager?: Partial<MediaFileSession>;
	allowGeminiFilesUpload?: boolean;
	/** Step the oldest media is dropped in, as a percent of the budget (`images.evictionStep`). */
	readonly evictionStepPercent?: number;
}

/**
 * Put outbound audio and video in a form `model`'s wire takes.
 *
 * Audio in another format is transcoded: a recording attached for another model may be in one this wire does not
 * take, such as the composer's M4A for Gemini or a FLAC that Gemini was given for OpenAI. `video` references are
 * loaded into `video_data` blocks for models that take native video but have no client-side `video_read`; a
 * reference whose video cannot be sent stays, and providers send its preview.
 *
 * Media past the request's budget is replaced by a note, oldest first, without being converted.
 */
export async function normalizeProviderContextMediaForModel(
	context: Context,
	model: Model,
	signal?: AbortSignal,
	options?: NormalizeProviderMediaOptions,
): Promise<Context> {
	const target = sendsAudioInputOnWire(model) ? describedAudioInputTarget(model) : undefined;
	const audioTarget = target && target.encodings.length > 0 ? target : undefined;
	const loadsVideo = sendsVideoInputOnWire(model) && !modelSupportsVideoRead(model);
	if (!audioTarget && !loadsVideo) return context;

	const videoCeiling = mediaCeilingBytesForModel(model, {
		allowGeminiFilesUpload: options?.allowGeminiFilesUpload,
	});
	const replacements = new Map<UserContentBlock, readonly UserContentBlock[]>();
	// Videos over the inline limit are uploaded, so then the upload limit bounds what one request loads.
	let room = Math.max(inlineMediaBudgetForModel(model).perRequestChars, loadsVideo ? base64Length(videoCeiling) : 0);
	const conversions: { part: UserContentBlock; conversion: MediaConversion }[] = [];
	for (const message of context.messages) {
		for (const part of mediaContent(message) ?? []) {
			const conversion =
				(audioTarget && audioConversion(part, audioTarget, signal)) ??
				(loadsVideo ? await videoConversion(part, videoCeiling, signal, options) : undefined);
			if (conversion) conversions.push({ part, conversion });
		}
	}
	const dropped = steppedMediaDrops(conversions, room, options?.evictionStepPercent);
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

/** Base64 bytes `block` sends inline: audio/video_data the wire carries, not already a URL or provider-file reference. */
function inlineMediaBytes(block: UserContentBlock, sendsAudio: boolean, sendsVideo: boolean): number {
	if (block.type !== "audio" && block.type !== "video_data") return 0;
	if (!(block.type === "audio" ? sendsAudio : sendsVideo)) return 0;
	if (block.providerFile || block.url || isUnresolvedBlobRef(block.data)) return 0;
	return block.data.length;
}

/**
 * Drops the oldest inline audio and video blocks until the request's inline audio/video base64 fits `model`'s request
 * budget, in {@link steppedExcess} steps and keeping the newest; each dropped block becomes a note saying how to resend it. Runs after URL and
 * provider-file decoration: blocks the provider receives as references carry no inline bytes.
 */
export function clampProviderContextMediaBytes(
	context: Context,
	model: Model,
	evictionStepPercent = DEFAULT_EVICTION_STEP_PERCENT,
): Context {
	const sendsAudio = sendsAudioInputOnWire(model);
	const sendsVideo = sendsVideoInputOnWire(model);
	if (!sendsAudio && !sendsVideo) return context;
	const budget = inlineMediaBudgetForModel(model).perRequestChars;
	const sizes: number[] = [];
	for (const message of context.messages) {
		if (message.role === "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			const bytes = inlineMediaBytes(block, sendsAudio, sendsVideo);
			if (bytes > 0) sizes.push(bytes);
		}
	}
	let drops = oldestMediaToDrop(sizes, budget, evictionStepPercent);
	if (drops === 0) return context;
	const messages = context.messages.map(message => {
		if (drops === 0 || message.role === "assistant" || !Array.isArray(message.content)) return message;
		let content: UserContentBlock[] | undefined;
		for (let index = 0; index < message.content.length; index++) {
			const block = message.content[index];
			const bytes = drops > 0 ? inlineMediaBytes(block, sendsAudio, sendsVideo) : 0;
			if (bytes > 0 && (block.type === "audio" || block.type === "video_data")) {
				content ??= message.content.slice(0, index);
				content.push(omittedInlineMedia(block.type === "audio" ? "audio" : "video"));
				drops--;
			} else {
				content?.push(block);
			}
		}
		if (!content) return message;
		return message.role === "toolResult"
			? { ...message, content }
			: { ...message, content, providerPayload: undefined };
	});
	return { ...context, messages };
}

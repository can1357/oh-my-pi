import * as fs from "node:fs/promises";
import { type AudioContent, type Context, type Model, type UserContentBlock } from "@oh-my-pi/pi-ai";
import {
	base64Length,
	inlineMediaBudget,
	sendsAudioInputOnWire,
	sendsVideoInputOnWire,
	takesResponsesAudio,
} from "@oh-my-pi/pi-ai/providers/vision-guard";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { transcodeToMp3 } from "../utils/audio";
import { type MediaFileSession, resolveSessionMediaPath } from "../utils/media-file";
import { isInlineVideoMime, probeVideo, writeMp4 } from "../utils/video";
import { steppedExcess } from "./provider-image-budget";

const PORTABLE_AUDIO: Record<string, true> = {
	"audio/wav": true,
	"audio/x-wav": true,
	"audio/wave": true,
	"audio/mpeg": true,
	"audio/mp3": true,
};

// Keyed on the history block, so a recording is converted once and every request repeats the same bytes.
const converted = new WeakMap<AudioContent, Promise<AudioContent | undefined>>();

/** `audio` as MP3, or undefined when it cannot be converted. */
async function convertToMp3(audio: AudioContent): Promise<AudioContent | undefined> {
	using tmp = TempDir.createSync("@pi-audio-request-");
	const input = tmp.join("input");
	try {
		await Bun.write(input, Buffer.from(audio.data, "base64"));
		const bytes = await transcodeToMp3(input, undefined, undefined);
		return { ...audio, data: bytes.toBase64(), mimeType: "audio/mpeg", format: undefined };
	} catch (error) {
		logger.warn("Could not convert audio for the model", { mimeType: audio.mimeType, error: errorMessage(error) });
		return undefined;
	}
}

// One conversion per kept file: concurrent requests share it, and one that failed is not repeated.
const mp4Copies = new Map<string, Promise<string | undefined>>();

/** Path of the MP4 made from the kept video `source`, stored beside it so later sessions reuse it. */
function mp4Copy(source: string): Promise<string | undefined> {
	let copy = mp4Copies.get(source);
	if (!copy) {
		copy = convertToMp4(source);
		mp4Copies.set(source, copy);
	}
	return copy;
}

async function convertToMp4(source: string): Promise<string | undefined> {
	const output = `${source}.mp4`;
	if (await Bun.file(output).exists()) return output;
	const partial = `${source}.${process.pid}.tmp.mp4`;
	try {
		await writeMp4(source, partial, await probeVideo(source), undefined);
		await fs.rename(partial, output);
		return output;
	} catch (error) {
		await fs.rm(partial, { force: true }).catch(() => {});
		// Another process may have finished the same copy first.
		if (await Bun.file(output).exists()) return output;
		logger.warn("Could not convert video for the model", { source, error: errorMessage(error) });
		return undefined;
	}
}

const VIDEO_LEFT_OUT: UserContentBlock = {
	type: "text",
	text: "[only a preview of this video is included: request size limit; read a shorter clip to see it]",
};

interface Clip {
	message: number;
	block: number;
	size: number;
	/** The block with its bytes loaded. */
	load(): Promise<UserContentBlock>;
	/** What the request carries instead when the clip does not fit. */
	omitted: UserContentBlock[];
}

/**
 * Give a request the audio and video its model takes: load referenced videos, convert what the API cannot read to
 * MP4 or MP3, and keep the total under the model's limit by leaving out the oldest first. A video left out stays a
 * reference, which providers send as its contact sheet. OpenAI Responses models are left alone: they read videos
 * through `video_read` and have their own audio budget.
 */
export async function loadProviderMedia(
	context: Context,
	model: Model,
	evictionStep: number | undefined,
	session: Partial<MediaFileSession>,
	signal?: AbortSignal,
): Promise<Context> {
	if (takesResponsesAudio(model.api)) return context;
	const sendsAudio = sendsAudioInputOnWire(model);
	const sendsVideo = sendsVideoInputOnWire(model);
	if (!sendsAudio && !sendsVideo) return context;

	const budget = inlineMediaBudget(model);
	const clips: Clip[] = [];
	for (const [message, { role, content }] of context.messages.entries()) {
		if (role === "assistant" || typeof content === "string") continue;
		for (const [block, item] of content.entries()) {
			if (item.type === "video" && sendsVideo) {
				let filePath = resolveSessionMediaPath(item.sourcePath, session);
				let mimeType = item.mimeType;
				if (filePath && !isInlineVideoMime(mimeType)) {
					// Only the session's own copy gets a file written beside it, never the user's original.
					const convertible = filePath !== item.sourcePath && base64Length(Bun.file(filePath).size) <= budget;
					filePath = convertible ? await untilAborted(signal, mp4Copy(filePath)) : undefined;
					mimeType = "video/mp4";
				}
				const file = filePath ? Bun.file(filePath) : undefined;
				if (!file?.size) continue;
				const load = async () => ({ ...item, mimeType, data: (await file.bytes()).toBase64() });
				const omitted = [item, VIDEO_LEFT_OUT];
				clips.push({ message, block, size: base64Length(file.size), load, omitted });
			} else if (item.type === "audio" && sendsAudio && !isUnresolvedBlobRef(item.data)) {
				let audio: AudioContent | undefined = item;
				if (!PORTABLE_AUDIO[item.mimeType.toLowerCase()] || item.data.length > budget) {
					const conversion = converted.get(item) ?? convertToMp3(item);
					converted.set(item, conversion);
					audio = await untilAborted(signal, conversion);
				}
				// Runs after secrets are redacted, so the note names no file.
				const why = audio ? "request size limit; read a shorter clip to hear it" : "it could not be converted";
				const omitted: UserContentBlock = { type: "text", text: `[audio omitted: ${why}]` };
				const sent = audio ?? omitted;
				const size = audio?.data.length ?? 0;
				clips.push({ message, block, size, load: async () => sent, omitted: [omitted] });
			}
		}
	}
	if (clips.length === 0) return context;

	const total = clips.reduce((sum, clip) => sum + (clip.size > budget ? 0 : clip.size), 0);
	let toFree = total > budget ? steppedExcess(total - budget, budget, evictionStep) : 0;
	const leftOut = clips.map((clip, index) => {
		if (clip.size > budget) return true;
		if (toFree <= 0 || index === clips.length - 1) return false;
		toFree -= clip.size;
		return true;
	});
	const messages = context.messages.slice();
	// Last first: a note added after a block keeps the indexes of the blocks before it.
	for (let index = clips.length - 1; index >= 0; index--) {
		const clip = clips[index]!;
		const message = messages[clip.message]!;
		if (message.role === "assistant" || typeof message.content === "string") continue;
		const content = message.content.slice() as UserContentBlock[];
		content.splice(clip.block, 1, ...(leftOut[index] ? clip.omitted : [await clip.load()]));
		messages[clip.message] = { ...message, content } as typeof message;
	}
	return { ...context, messages };
}

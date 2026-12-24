import * as path from "node:path";
import {
	type AudioContent,
	type Context,
	type Model,
	reachesBudgetedHost,
	type UserContentBlock,
} from "@oh-my-pi/pi-ai";
import {
	sendsAudioInputOnWire,
	sendsVideoInputOnWire,
	takesResponsesAudio,
} from "@oh-my-pi/pi-ai/providers/vision-guard";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { resolveInlineMediaByteBudget } from "@oh-my-pi/pi-catalog/compat/request-size";
import { logger } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { AudioError, transcodeToMp3 } from "../utils/audio";
import { type MediaFileSession, resolveSessionMediaPath } from "../utils/media-file";
import { isInlineVideoMime } from "../utils/video";
import { steppedExcess } from "./provider-image-budget";

/** Inline audio and video one request carries when no rule names a limit; Gemini takes 20 MiB requests. */
const DEFAULT_MEDIA_BUDGET = 20 * 1024 * 1024;

const PORTABLE_AUDIO: Record<string, true> = {
	"audio/wav": true,
	"audio/x-wav": true,
	"audio/wave": true,
	"audio/mpeg": true,
	"audio/mp3": true,
};

/** Most base64 characters of inline audio and video one request to `model` carries. */
export function inlineMediaBudget(model: Model): number {
	return resolveInlineMediaByteBudget(model, reachesBudgetedHost(model)) ?? DEFAULT_MEDIA_BUDGET;
}

export function base64Length(bytes: number): number {
	return Math.ceil(bytes / 3) * 4;
}

// Keyed on the history block, so a recording is converted once and every request repeats the same bytes.
const converted = new WeakMap<AudioContent, Promise<AudioContent | string>>();

/** `audio` as MP3, or the reason it cannot be. */
async function convertToMp3(audio: AudioContent): Promise<AudioContent | string> {
	using tmp = TempDir.createSync("@pi-audio-request-");
	const input = tmp.join("input");
	try {
		await Bun.write(input, Buffer.from(audio.data, "base64"));
		const bytes = await transcodeToMp3(input, undefined, undefined);
		return { ...audio, data: bytes.toBase64(), mimeType: "audio/mpeg", format: undefined };
	} catch (error) {
		if (!(error instanceof AudioError)) throw error;
		logger.warn("Could not convert audio for the model", { mimeType: audio.mimeType, error: error.message });
		return error.message;
	}
}

interface Clip {
	message: number;
	block: number;
	size: number;
	/** The block with its bytes loaded. */
	load(): Promise<UserContentBlock>;
	/** What the request carries instead when the clip does not fit. */
	omitted: UserContentBlock;
}

/**
 * Give a request the audio and video its model takes: load referenced videos, convert recordings the API cannot read
 * to MP3, and keep the total under the model's limit by leaving out the oldest first. A video left out stays a
 * reference, which providers send as its contact sheet. OpenAI Responses models are left alone: they read videos
 * through `video_read` and have their own audio budget.
 */
export async function loadProviderMedia(
	context: Context,
	model: Model,
	evictionStep: number | undefined,
	session: Partial<MediaFileSession>,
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
			if (item.type === "video" && sendsVideo && isInlineVideoMime(item.mimeType)) {
				const filePath = resolveSessionMediaPath(item.sourcePath, session);
				const file = filePath ? Bun.file(filePath) : undefined;
				if (!file?.size) continue;
				const load = async () => ({ ...item, data: (await file.bytes()).toBase64() });
				clips.push({ message, block, size: base64Length(file.size), load, omitted: item });
			} else if (item.type === "audio" && sendsAudio && !isUnresolvedBlobRef(item.data)) {
				let audio: AudioContent | string = item;
				if (!PORTABLE_AUDIO[item.mimeType.toLowerCase()] || item.data.length > budget) {
					const conversion = converted.get(item) ?? convertToMp3(item);
					converted.set(item, conversion);
					audio = await conversion;
				}
				const name = item.sourcePath ? `; source: ${path.basename(item.sourcePath)}` : "";
				const why = typeof audio === "string" ? audio : "request size limit; read a shorter clip to hear it";
				const omitted: UserContentBlock = { type: "text", text: `[audio omitted: ${why}${name}]` };
				const sent = typeof audio === "string" ? omitted : audio;
				const size = typeof audio === "string" ? 0 : audio.data.length;
				clips.push({ message, block, size, load: async () => sent, omitted });
			}
		}
	}
	if (clips.length === 0) return context;

	const total = clips.reduce((sum, clip) => sum + (clip.size > budget ? 0 : clip.size), 0);
	let toFree = total > budget ? steppedExcess(total - budget, budget, evictionStep) : 0;
	const messages = context.messages.slice();
	for (const [index, clip] of clips.entries()) {
		const tooBig = clip.size > budget;
		const evict = !tooBig && toFree > 0 && index < clips.length - 1;
		if (evict) toFree -= clip.size;
		const replacement = tooBig || evict ? clip.omitted : await clip.load();
		const message = messages[clip.message]!;
		if (message.role === "assistant" || typeof message.content === "string") continue;
		const content = message.content.slice() as UserContentBlock[];
		content[clip.block] = replacement;
		messages[clip.message] = { ...message, content } as typeof message;
	}
	return { ...context, messages };
}

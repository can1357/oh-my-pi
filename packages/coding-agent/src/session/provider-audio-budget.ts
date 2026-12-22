import type { Context, Message, Model, TextContent } from "@oh-my-pi/pi-ai";
import { modelSupportsVideoRead } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { type DecodedDataUri, decodeDataUri } from "@oh-my-pi/pi-ai/providers/openai-data-uri";
import { getOpenAIResponsesHistoryItems } from "@oh-my-pi/pi-ai/utils";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { resolveDecodedAudioBudget } from "@oh-my-pi/pi-catalog/compat/request-size";
import { isRecord } from "@oh-my-pi/pi-utils";
import { MAX_AUDIO_DURATION_SEC, readMp4DurationSeconds, readWavLayout } from "../utils/audio";
import { DEFAULT_EVICTION_STEP_PERCENT, steppedExcess } from "./provider-image-budget";

/** Sample rate the Responses wire assumes for headerless `audio/pcm` without one (`convertResponsesInputAudio`). */
const DEFAULT_PCM_SAMPLE_RATE = 16_000;

/**
 * Base64 characters decoded to find a WAV's `fmt ` chunk or an M4A's movie header: 3 KiB, past the `LIST`/`bext`
 * chunks exporters lead with.
 */
const HEADER_BASE64_CHARS = 4096;

/**
 * Why a recording left the context a request sends:
 * - `limit`: older audio pushed the request past the model's decoded-audio budget.
 * - `oversize`: the recording alone exceeds that budget.
 */
type AudioOmissionReason = "limit" | "oversize";

const OMISSION_REASON_TEXT: Record<AudioOmissionReason, string> = {
	limit: "provider audio limit",
	oversize: "recording exceeds the provider audio limit",
};

/**
 * The note that stands in for one recording dropped from a request. It names only that recording, so notes already
 * sent stay byte-identical as more recordings are dropped, and its source path lets the model read it again.
 */
function formatAudioOmission(
	reason: AudioOmissionReason,
	{ durationSeconds, sourcePath }: { durationSeconds?: number; sourcePath?: string },
): string {
	let text = `[audio omitted: ${OMISSION_REASON_TEXT[reason]}`;
	if (durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds > 0) {
		text += `; ${durationSeconds >= 1 ? `${Math.round(durationSeconds)}s` : "<1s"}`;
	}
	if (sourcePath) text += `; source: ${sourcePath}`;
	return `${text}]`;
}

/** Where a recording sits in the message the request sends. */
type RecordingSite =
	/** An audio block of the message's `content`. */
	| { kind: "block"; blockIndex: number }
	/** The soundtrack of a `video_read` result's provider metadata. */
	| { kind: "soundtrack" }
	/** An `input_audio` part of a native replay item (`providerPayload` history replaces the content). */
	| { kind: "replay"; itemIndex: number; partIndex: number }
	/** The soundtrack of a replayed `video_read_call_output` item. */
	| { kind: "replaySoundtrack"; itemIndex: number };

interface Recording {
	messageIndex: number;
	site: RecordingSite;
	bytes: number;
	/** Charged from a bitrate bound, not a known length: never judged too long to send. */
	estimated: boolean;
	durationSeconds?: number;
	sourcePath?: string;
}

/**
 * Seconds of audio in a payload without a probed duration. Headerless PCM gives it by its sample rate, a WAV by its
 * `fmt ` byte rate and an M4A by its movie header, whatever its MIME label. Any other encoding (no ffprobe) is charged
 * {@link MAX_AUDIO_DURATION_SEC}, the longest recording `read` attaches and OpenAI accepts: its size bounds nothing,
 * since a low bitrate decodes to far more than any fixed ratio assumes.
 */
function payloadSeconds(
	base64: string,
	mimeType: string,
	pcmSampleRate: number | undefined,
): { seconds: number; estimated: boolean } {
	const bytes = Math.floor((base64.length * 3) / 4);
	if (mimeType.split(";")[0]!.trim().toLowerCase() === "audio/pcm") {
		return { seconds: bytes / (2 * (pcmSampleRate ?? DEFAULT_PCM_SAMPLE_RATE)), estimated: false };
	}
	const header = Buffer.from(base64.slice(0, HEADER_BASE64_CHARS), "base64");
	const wav = readWavLayout(header);
	if (wav && wav.byteRate > 0) {
		// A streamed or unfinalised WAV declares no data size; decoders read it to the end.
		const available = wav.dataOffset < 0 ? bytes : bytes - wav.dataOffset;
		const dataBytes = wav.dataSize > 0 ? Math.min(wav.dataSize, available) : available;
		return { seconds: Math.max(0, dataBytes) / wav.byteRate, estimated: false };
	}
	const mp4Seconds = readMp4DurationSeconds(header);
	if (mp4Seconds !== undefined) return { seconds: mp4Seconds, estimated: false };
	return { seconds: MAX_AUDIO_DURATION_SEC, estimated: true };
}

/** A `video_read` call's source and requested range, by tool call id. */
interface VideoReadCall {
	source: string;
	seconds: number;
}

/** `video_read` call `id` reading `video` from `start` to `end` seconds. */
function videoReadCall(id: unknown, video: unknown, start: unknown, end: unknown): [string, VideoReadCall] | undefined {
	if (typeof id !== "string" || typeof start !== "number" || typeof end !== "number" || !(end > start)) return;
	return [id, { source: `video ${typeof video === "string" ? video : "?"} ${start}s–${end}s`, seconds: end - start }];
}

/**
 * Length of a `video_read` soundtrack: exact from its own header, else the requested range. The read clamps that range
 * to the video's end, so it only bounds the length and never makes the soundtrack too long to send.
 */
function soundtrackSeconds(
	audio: DecodedDataUri,
	call: VideoReadCall | undefined,
): { seconds: number; estimated: boolean } {
	const length = payloadSeconds(audio.data, audio.mimeType, undefined);
	return length.estimated && call ? { seconds: call.seconds, estimated: true } : length;
}

/** Every recording `context` sends, oldest first, charged at `bytesPerSecond`. */
function collectRecordings(context: Context, model: Model, bytesPerSecond: number): Recording[] {
	const recordings: Recording[] = [];
	const add = (
		messageIndex: number,
		site: RecordingSite,
		length: { seconds: number; estimated: boolean },
		durationSeconds: number | undefined,
		sourcePath?: string,
	) =>
		recordings.push({
			messageIndex,
			site,
			bytes: Math.ceil(length.seconds * bytesPerSecond),
			estimated: length.estimated,
			durationSeconds,
			sourcePath,
		});
	// Soundtracks travel only where the model reads video natively; elsewhere the result goes as a text summary.
	const sendsSoundtracks = modelSupportsVideoRead(model);
	const videoReads = new Map<string, VideoReadCall>();
	for (let messageIndex = 0; messageIndex < context.messages.length; messageIndex++) {
		const message = context.messages[messageIndex]!;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall" || block.providerMetadata?.type !== "video_read") continue;
				const { videoId, fileId, startSeconds, endSeconds } = block.providerMetadata;
				const call = videoReadCall(block.id, videoId ?? fileId, startSeconds, endSeconds);
				if (call) videoReads.set(...call);
			}
			continue;
		}
		const replayItems =
			message.role === "user" || message.role === "developer"
				? getOpenAIResponsesHistoryItems(message.providerPayload, model.provider)
				: undefined;
		if (replayItems) {
			// The payload goes out in place of the content.
			const replayReads = new Map<string, VideoReadCall>();
			for (let itemIndex = 0; itemIndex < replayItems.length; itemIndex++) {
				const item = replayItems[itemIndex]!;
				if (item.type === "video_read_call") {
					const call = videoReadCall(
						item.call_id,
						item.video_id ?? item.file_id,
						item.start_seconds,
						item.end_seconds,
					);
					if (call) replayReads.set(...call);
					continue;
				}
				if (item.type === "video_read_call_output" && isRecord(item.output)) {
					const url = isRecord(item.output.audio) ? item.output.audio.audio_url : undefined;
					const audio = sendsSoundtracks && typeof url === "string" ? decodeDataUri(url) : undefined;
					if (!audio) continue;
					const call = typeof item.call_id === "string" ? replayReads.get(item.call_id) : undefined;
					const length = soundtrackSeconds(audio, call);
					const durationSeconds =
						length.estimated || length.seconds === call?.seconds ? undefined : length.seconds;
					add(messageIndex, { kind: "replaySoundtrack", itemIndex }, length, durationSeconds, call?.source);
					continue;
				}
				if (!Array.isArray(item.content)) continue;
				for (let partIndex = 0; partIndex < item.content.length; partIndex++) {
					const part: unknown = item.content[partIndex];
					if (!isRecord(part) || part.type !== "input_audio" || typeof part.audio_url !== "string") continue;
					const audio = decodeDataUri(part.audio_url);
					if (!audio) continue;
					const rate =
						isRecord(part.format) && typeof part.format.sample_rate === "number"
							? part.format.sample_rate
							: undefined;
					const length = payloadSeconds(audio.data, audio.mimeType, rate);
					add(
						messageIndex,
						{ kind: "replay", itemIndex, partIndex },
						length,
						length.estimated ? undefined : length.seconds,
					);
				}
			}
			continue;
		}
		if (Array.isArray(message.content)) {
			for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
				const block = message.content[blockIndex]!;
				// An unresolved blob ref holds no audio to count.
				if (block.type !== "audio" || isUnresolvedBlobRef(block.data)) continue;
				const probed = block.durationSeconds;
				const length =
					probed !== undefined && Number.isFinite(probed) && probed > 0
						? { seconds: probed, estimated: false }
						: payloadSeconds(block.data, block.mimeType, block.format?.sampleRate);
				const durationSeconds = length.estimated ? undefined : length.seconds;
				add(messageIndex, { kind: "block", blockIndex }, length, durationSeconds, block.sourcePath);
			}
		}
		if (!sendsSoundtracks || message.role !== "toolResult" || message.providerMetadata?.type !== "video_read") {
			continue;
		}
		const output = message.providerMetadata.output;
		const url = typeof output === "object" ? output.audio?.audio_url : undefined;
		const audio = url ? decodeDataUri(url) : undefined;
		if (!audio) continue;
		const call = videoReads.get(message.toolCallId);
		const length = soundtrackSeconds(audio, call);
		// The source names the range; a length bounded by it would only repeat it.
		const durationSeconds = length.estimated || length.seconds === call?.seconds ? undefined : length.seconds;
		add(messageIndex, { kind: "soundtrack" }, length, durationSeconds, call?.source);
	}
	return recordings;
}

/**
 * Recordings to drop and why. A recording whose known length alone exceeds the budget can never be sent: it goes
 * wherever it sits, which keeps the choice stable as newer audio arrives. Then the oldest go while the rest exceed the
 * budget, and on toward a {@link steppedExcess} step past it, so the requests between steps send the same notes and
 * extend the cached prefix. The step stops at a recording larger than a step, which fits and would only be dropped
 * early. The newest recording is kept: it is what the model just asked to hear.
 */
function chooseEvictions(
	recordings: readonly Recording[],
	budget: number,
	evictionStepPercent: number,
): Map<Recording, AudioOmissionReason> {
	const evicted = new Map<Recording, AudioOmissionReason>();
	let kept = 0;
	for (const recording of recordings) {
		if (!recording.estimated && recording.bytes > budget) evicted.set(recording, "oversize");
		else kept += recording.bytes;
	}
	if (kept <= budget) return evicted;
	const target = Math.max(0, kept - steppedExcess(kept - budget, budget, evictionStepPercent));
	const step = steppedExcess(1, budget, evictionStepPercent);
	const newest = recordings.findLast(recording => !evicted.has(recording));
	for (const recording of recordings) {
		if (recording === newest || evicted.has(recording)) continue;
		if (kept <= budget && (kept <= target || recording.bytes > step)) break;
		evicted.set(recording, "limit");
		kept -= recording.bytes;
	}
	return evicted;
}

/** `message` with each evicted recording replaced by its note. */
function rewriteMessage(message: Message, notes: ReadonlyArray<[RecordingSite, string]>): Message {
	if (message.role === "assistant") return message;
	if (message.role !== "toolResult" && message.providerPayload?.type === "openaiResponsesHistory") {
		const items: Array<Record<string, unknown>> = [];
		const replayNotes = new Map<number, Array<[RecordingSite, string]>>();
		for (const [site, text] of notes) {
			if (site.kind !== "replay" && site.kind !== "replaySoundtrack") continue;
			const itemNotes = replayNotes.get(site.itemIndex);
			if (itemNotes) itemNotes.push([site, text]);
			else replayNotes.set(site.itemIndex, [[site, text]]);
		}
		for (let itemIndex = 0; itemIndex < message.providerPayload.items.length; itemIndex++) {
			const item = message.providerPayload.items[itemIndex]!;
			const itemNotes = replayNotes.get(itemIndex);
			if (!itemNotes) {
				items.push(item);
				continue;
			}
			const content = Array.isArray(item.content) ? [...item.content] : undefined;
			for (const [site, text] of itemNotes) {
				if (site.kind === "replay" && content) {
					content[site.partIndex] = { type: "input_text", text };
				} else if (site.kind === "replaySoundtrack") {
					const frames = isRecord(item.output) && Array.isArray(item.output.frames) ? item.output.frames : [];
					if (frames.length === 0) {
						items.push({ ...item, output: text });
					} else {
						// The output has no field for text, so the note follows it as a message.
						items.push(
							{ ...item, output: { frames } },
							{ type: "message", role: "user", content: [{ type: "input_text", text }] },
						);
					}
				}
			}
			if (content) items.push({ ...item, content });
		}
		if (replayNotes.size > 0) return { ...message, providerPayload: { ...message.providerPayload, items } };
	}
	const blockNotes = new Map<number, string>();
	let soundtrackNote: string | undefined;
	for (const [site, text] of notes) {
		if (site.kind === "block") blockNotes.set(site.blockIndex, text);
		else if (site.kind === "soundtrack") soundtrackNote = text;
	}
	const noted = (index: number): TextContent | undefined => {
		const text = blockNotes.get(index);
		return text === undefined ? undefined : { type: "text", text };
	};
	switch (message.role) {
		case "toolResult": {
			const content = message.content.map((block, index) => noted(index) ?? block);
			if (soundtrackNote === undefined || message.providerMetadata?.type !== "video_read") {
				return { ...message, content };
			}
			const output = message.providerMetadata.output;
			// Frames stay, with the note sent after them; a read that returned only audio says why it has none.
			const kept =
				typeof output === "object" && output.frames?.length
					? { output: { frames: output.frames }, note: soundtrackNote }
					: { output: soundtrackNote };
			return { ...message, content, providerMetadata: { ...message.providerMetadata, ...kept } };
		}
		// The dropped audio must not return through a native replay of the original message.
		case "user":
			if (typeof message.content === "string") return message;
			return {
				...message,
				content: message.content.map((block, index) => noted(index) ?? block),
				providerPayload: undefined,
			};
		case "developer":
			if (typeof message.content === "string") return message;
			return {
				...message,
				content: message.content.map((block, index) => noted(index) ?? block),
				providerPayload: undefined,
			};
		default:
			return message;
	}
}

/**
 * Drops the oldest recordings so the request's decoded audio fits the model's budget
 * (`decoded-audio-byte-budget`), replacing each with a note naming its source so the model can read it again.
 * Request-time only: the session keeps every recording, and a model with a larger budget gets them back.
 */
export function clampProviderContextAudio(
	context: Context,
	model: Model,
	evictionStepPercent = DEFAULT_EVICTION_STEP_PERCENT,
): Context {
	if (!model.input.includes("audio")) return context;
	const budget = resolveDecodedAudioBudget(model);
	if (!budget) return context;
	const recordings = collectRecordings(context, model, budget.bytesPerSecond);
	let total = 0;
	for (const recording of recordings) total += recording.bytes;
	if (total <= budget.byteBudget) return context;
	const notesByMessage = new Map<number, Array<[RecordingSite, string]>>();
	for (const [recording, reason] of chooseEvictions(recordings, budget.byteBudget, evictionStepPercent)) {
		let notes = notesByMessage.get(recording.messageIndex);
		if (!notes) {
			notes = [];
			notesByMessage.set(recording.messageIndex, notes);
		}
		notes.push([
			recording.site,
			formatAudioOmission(reason, { durationSeconds: recording.durationSeconds, sourcePath: recording.sourcePath }),
		]);
	}
	if (notesByMessage.size === 0) return context;
	const messages = context.messages.map((message, index) => {
		const notes = notesByMessage.get(index);
		return notes ? rewriteMessage(message, notes) : message;
	});
	return { ...context, messages };
}

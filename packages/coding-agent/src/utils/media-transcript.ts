/**
 * Timestamped transcripts of recordings for `read <file>:transcript`, from a chat model that takes
 * audio input, so a session on a model that takes none still gets what is said.
 */
import * as path from "node:path";
import type { completeSimple } from "@oh-my-pi/pi-ai";
import { sendsAudioInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { prompt } from "@oh-my-pi/pi-utils";
import { extractTextContent } from "../commit/utils";
import transcribeInstruction from "../prompts/tools/media-transcript.md" with { type: "text" };
import transcribeSystemPrompt from "../prompts/tools/media-transcript-system.md" with { type: "text" };
import { withReadableCopy } from "../sandbox/file-access";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import { checkedAudioDuration, measureAudio, probeAudio, transcodeToMp3 } from "./audio";
import {
	completeMediaRequest,
	type MediaRequestKind,
	type ResolvedMediaModel,
	resolveMediaModel,
} from "./image-question";
import { formatMediaTimestamp, type MediaRange } from "./video";

const TRANSCRIPT: MediaRequestKind = {
	accepts: sendsAudioInputOnWire,
	label: "Transcript",
	input: "audio",
	capable: "audio-capable",
	remedy: "Set modelRoles.vision to a model that takes audio, or add one to retry.fallbackChains.vision.",
	declaredOnly: true,
};

/** Resolve the model `:transcript` uses; throws a {@link ToolError} saying why there is none. */
export function resolveTranscriptModel(session: ToolSession): ResolvedMediaModel {
	return resolveMediaModel(session, TRANSCRIPT);
}

/** The line that offers `:transcript` on a read without one, or "" when no model could write it. */
export function transcriptHint(session: ToolSession, displayPath: string): string {
	try {
		const { model } = resolveTranscriptModel(session);
		return `\nFor timestamped speech only, ${displayPath}:transcript sends the audio to ${model.provider}/${model.id}.`;
	} catch (error) {
		if (error instanceof ToolError) return "";
		throw error;
	}
}

// Speech peaks far above this even in a quiet recording; a muted microphone's track stays at or near digital zero.
const SILENCE_PEAK_DB = -60;

/** The time that opens a transcript line: `[1:02.5]`, `[00:01:02]`, `[62.5]`, `[0:01 - 0:04]`, `**[0:01]**`. */
const LINE_TIME_RE =
	/^[ \t*•-]*\[[ \t]*(?:(?:(\d+):)?(\d+):)?(\d+(?:[.,]\d+)?)s?[ \t]*(?:(?:-|–|to)[^\]\n]*)?\][ \t*:]*/gm;

/**
 * Transcribe the first audio stream of `absolutePath`, or `range` of it, with one request.
 * Line times count from the start of the file. Returns undefined, without a request, for a silent one.
 */
export async function transcribeRecording(
	session: ToolSession,
	resolved: ResolvedMediaModel,
	absolutePath: string,
	range: MediaRange | undefined,
	signal: AbortSignal | undefined,
	completeImpl: typeof completeSimple,
): Promise<string | undefined> {
	// The audio helpers run host ffmpeg on a path, so a contained read hands them a private copy.
	const clip = await withReadableCopy(absolutePath, path.basename(absolutePath), async source => {
		const meta = await probeAudio(source, signal);
		const clipSelector = ":<start>-<end>:transcript (e.g. :0-1200:transcript)";
		checkedAudioDuration(absolutePath, meta, range, clipSelector);
		const measured = await measureAudio(source, range, signal);
		if (measured.peakDb === undefined) {
			const where = range ? ` from ${range.start}s to ${range.end}s; that may be past its end` : "";
			throw new ToolError(`The file has no audio to transcribe${where}.`);
		}
		if (measured.durationSec !== undefined) {
			// A header can state no length (piped and browser-recorded files) or a wrong one (variable-bitrate MP3).
			const durationSec = (range?.start ?? 0) + measured.durationSec;
			checkedAudioDuration(absolutePath, { ...meta, durationSec }, range, clipSelector);
		}
		// Models invent speech for a silent recording.
		if (measured.peakDb < SILENCE_PEAK_DB) return undefined;
		return { measured, audio: await transcodeToMp3(source, range, signal) };
	});
	if (!clip) return undefined;
	const { measured, audio } = clip;
	const response = await completeMediaRequest(
		session,
		resolved,
		{
			kind: TRANSCRIPT,
			media: { type: "audio", data: audio.toBase64(), mimeType: "audio/mpeg" },
			systemPrompt: prompt.render(transcribeSystemPrompt),
			question: prompt.render(transcribeInstruction),
			journal: { purpose: "media-transcript" },
			oneshotKind: "media_transcript",
		},
		signal,
		completeImpl,
	);
	const text = extractTextContent(response).trim();
	const name = `${resolved.model.provider}/${resolved.model.id}`;
	if (!text) throw new ToolError(`${name} returned no transcript text.`);
	const offset = range?.start ?? 0;
	let lastTime: number | undefined;
	const transcript = text.replace(LINE_TIME_RE, (_line, hours = "0", minutes = "0", seconds: string) => {
		lastTime = offset + Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds.replace(",", "."));
		return `[${formatMediaTimestamp(lastTime)}] `;
	});
	const notes: string[] = [];
	if (lastTime === undefined && !/no speech/i.test(text)) notes.push(`[${name} gave no times.]`);
	if (response.stopReason === "length") {
		const end = Math.min(range?.end ?? Infinity, offset + (measured.durationSec ?? Infinity));
		// The last line may be cut off, so the rest starts with it.
		const rest =
			lastTime !== undefined && lastTime > offset && lastTime < end && Number.isFinite(end)
				? `Read the rest with :${formatMediaTimestamp(lastTime)}-${formatMediaTimestamp(end)}:transcript.`
				: "Read shorter clips with :<start>-<end>:transcript.";
		notes.push(`[Stops here: ${name} reached its output limit. ${rest}]`);
	}
	return [transcript, ...notes].join("\n");
}

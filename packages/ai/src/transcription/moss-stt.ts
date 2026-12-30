import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type } from "@oh-my-pi/omptype";
import * as AIError from "../error";
import { decodeTranscriptionUsage, postTranscriptionForm, type TranscriptionOptions } from "./openai-transcriptions";
import type { TranscriptionRequest, TranscriptionResult, TranscriptionSegment, TranscriptionWord } from "./types";

const wordSchema = type({ text: "string", start: "number", end: "number" });
const segmentSchema = type({
	"id?": "string",
	"type?": "string",
	"speaker?": "string",
	text: "string",
	start: "number",
	end: "number",
	"words?": wordSchema.array(),
});
const responseSchema = type({
	text: "string",
	"duration?": "number",
	"recording_language?": type({ code: "string" }),
	"segments?": segmentSchema.array(),
	"usage?": type({
		"seconds?": "number",
		"input_audio_seconds?": "number",
		"prompt_tokens?": "number",
		"completion_tokens?": "number",
		"total_tokens?": "number",
		"cost?": "number",
	}),
});

/** Synchronous MOSS transcription. `verbose_json` is only available over SSE. */
export async function transcribeMoss(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	if (request.prompt !== undefined) throw new AIError.ValidationError("moss-stt does not support prompt");
	if (request.temperature !== undefined) throw new AIError.ValidationError("moss-stt does not support temperature");

	const form = new FormData();
	form.append("model", model.id);
	form.append("response_format", "json");
	// A dictation language is only a hint. MOSS detects the language instead of accepting that field.
	form.append("detect_language", "true");
	if (request.diarize !== undefined) form.append("diarize", String(request.diarize));
	if (request.keyterms?.length) {
		if (request.keyterms.length > 20) throw new AIError.ValidationError("moss-stt accepts at most 20 keyterms");
		// Unicode mode counts code points, not UTF-16 code units.
		if (request.keyterms.some(term => !/^.{1,30}$/su.test(term) || !/\S/u.test(term))) {
			throw new AIError.ValidationError(
				"moss-stt keyterms must be nonblank and at most 30 Unicode code points each",
			);
		}
		form.append("keyterms", JSON.stringify(request.keyterms));
	}
	const wantWords = request.timestampGranularities?.includes("word");
	// Diarization already yields segments; otherwise word alignment is the only way to request them.
	const wantSegments =
		request.timestampGranularities?.includes("segment") || request.responseFormat === "verbose_json";
	if (wantWords || (wantSegments && !request.diarize)) form.append("word_timestamps", "true");
	form.append("file", new File([request.audio], request.fileName?.trim() || "audio", { type: request.mimeType }));

	const body = await postTranscriptionForm(model, form, options);
	if (isRecord(body) && body.error != null) {
		const { detail, code } = AIError.OpenAIHttpError.parseEnvelope(body, undefined);
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} transcription failed${code ? ` (${code})` : ""}: ${detail ?? "unknown error"}`,
			{ provider: model.provider, kind: "runtime" },
		);
	}
	const parsed = responseSchema(body);
	if (parsed instanceof type.errors) {
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} transcription response is malformed: ${parsed.summary}`,
			{ provider: model.provider, kind: "envelope" },
		);
	}

	const words: TranscriptionWord[] | undefined = wantWords ? [] : undefined;
	const segments: TranscriptionSegment[] | undefined = parsed.segments?.map(raw => {
		if (!raw.words) return raw;
		const { words: aligned, ...segment } = raw;
		if (words) {
			// Word offsets are already absolute, even for segments starting well into the recording.
			for (const { text, ...timing } of aligned) {
				words.push({ ...timing, word: text, ...(segment.speaker !== undefined && { speaker: segment.speaker }) });
			}
		}
		return segment;
	});
	const { usage } = parsed;
	const duration = parsed.duration ?? usage?.input_audio_seconds;
	const decoded = decodeTranscriptionUsage(model, {
		...usage,
		input_tokens: usage?.prompt_tokens,
		output_tokens: usage?.completion_tokens,
		seconds: usage?.seconds ?? usage?.input_audio_seconds ?? duration,
	});
	return {
		text: parsed.text,
		...(parsed.recording_language && { language: parsed.recording_language.code }),
		...(duration !== undefined && { duration }),
		...(segments && { segments }),
		...(words && { words }),
		...(decoded.seconds !== undefined && { seconds: decoded.seconds }),
		usage: decoded.usage,
	};
}

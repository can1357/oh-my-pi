import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { transportFetch } from "../utils/transport-fetch";
import {
	decodeTranscriptionResponse,
	type TranscriptionOptions,
	transcriptionResponseError,
} from "./openai-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

/** `input_audio.format` for each accepted audio MIME type. */
const AUDIO_FORMATS: Readonly<Record<string, string>> = {
	"audio/wav": "wav",
	"audio/wave": "wav",
	"audio/x-wav": "wav",
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/flac": "flac",
	"audio/x-flac": "flac",
	"audio/mp4": "m4a",
	"audio/m4a": "m4a",
	"audio/x-m4a": "m4a",
	"audio/ogg": "ogg",
	"audio/webm": "webm",
	"audio/aac": "aac",
};

/** OpenAI/OpenRouter `input_audio.format` for a MIME type (parameters such as `;codecs=` ignored); undefined when unsupported. */
export function inputAudioFormat(mimeType: string): string | undefined {
	const key = mimeType.split(";")[0].trim().toLowerCase();
	return Object.hasOwn(AUDIO_FORMATS, key) ? AUDIO_FORMATS[key] : undefined;
}

/**
 * Transcribe through Kilo Gateway's JSON `POST /audio/transcriptions`
 * (`{ model, input_audio: { data, format }, language?, prompt?, temperature? }` → `{ text, usage? }`),
 * the OpenRouter-shaped body Kilo's own clients send. Base64 audio replaces the OpenAI multipart file.
 */
export async function transcribeOpenRouter(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	const label = `${model.provider}/${model.id}`;
	if (request.timestampGranularities?.length) {
		throw new AIError.ValidationError(`${label} does not support timestamp granularities`);
	}
	if (request.responseFormat !== "json") {
		throw new AIError.ValidationError(`${label} does not support ${request.responseFormat} responses`);
	}
	const format = inputAudioFormat(request.mimeType);
	if (!format) throw new AIError.ValidationError(`${label} does not accept ${request.mimeType} audio`);
	const bytes =
		request.audio instanceof Uint8Array ? request.audio : new Uint8Array(await request.audio.arrayBuffer());
	const body = JSON.stringify({
		model: model.requestModelId ?? model.id,
		input_audio: { data: bytes.toBase64(), format },
		...(request.language !== undefined && { language: request.language }),
		...(request.prompt !== undefined && { prompt: request.prompt }),
		...(request.temperature !== undefined && { temperature: request.temperature }),
	});

	const fetchImpl = transportFetch(model, options.fetch);
	const response = await withAuth(
		options.apiKey,
		async key => {
			const configuredHeaders = model.resolveHeaders ? await model.resolveHeaders(options.signal) : model.headers;
			const headers = new Headers(configuredHeaders);
			headers.set("Authorization", `Bearer ${key}`);
			headers.set("Accept", "application/json");
			headers.set("Content-Type", "application/json");
			const attempt = await fetchImpl(`${model.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`, {
				method: "POST",
				headers,
				body,
				signal: options.signal,
			});
			if (!attempt.ok) throw await transcriptionResponseError(attempt, model);
			return attempt;
		},
		{ signal: options.signal },
	);
	return decodeTranscriptionResponse(model, await response.json());
}

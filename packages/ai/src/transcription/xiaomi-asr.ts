import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { isRecord, tryParseJson } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { calculateOpenAIUsageAccounting } from "../providers/openai-shared";
import { resolveXiaomiRequestBaseUrl } from "../registry/oauth/xiaomi";
import { type TranscriptionOptions, transcriptionResponseError } from "./openai-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

/** MiMo caps the base64 data URL at 10 MB; raw bytes fit 3/4 of that before encoding. */
const MAX_AUDIO_BYTES = 7_864_320;

/** The MIME types MiMo's `input_audio` accepts for wav and mp3 bytes. */
function wireMime(mimeType: string): "audio/wav" | "audio/mpeg" {
	const mime = mimeType.toLowerCase().split(";")[0]?.trim();
	if (mime === "audio/wav" || mime === "audio/x-wav") return "audio/wav";
	if (mime === "audio/mpeg" || mime === "audio/mp3") return "audio/mpeg";
	throw new AIError.ValidationError(`xiaomi-asr does not support ${mimeType} input; use wav or mp3`);
}

/** MiMo accepts `auto`, `zh`, and `en`; other languages fall back to its auto-detection. */
function asrLanguage(language: string | undefined): "zh" | "en" | undefined {
	const tag = language?.trim().toLowerCase();
	if (tag === "zh" || tag?.startsWith("zh-")) return "zh";
	if (tag === "en" || tag?.startsWith("en-")) return "en";
	return undefined;
}

/** Usage from the chat completion, normalized onto the shared OpenAI accounting. */
function asrUsage(model: Model<Api>, raw: Record<string, unknown> | undefined): Usage {
	const prompt = typeof raw?.prompt_tokens === "number" ? raw.prompt_tokens : 0;
	const completion = typeof raw?.completion_tokens === "number" ? raw.completion_tokens : 0;
	const cachedTokens = isRecord(raw?.prompt_tokens_details) ? raw.prompt_tokens_details.cached_tokens : undefined;
	const cached = typeof cachedTokens === "number" ? cachedTokens : 0;
	const accounting = calculateOpenAIUsageAccounting({
		promptTokens: prompt,
		outputTokens: completion,
		cachedTokens: Math.min(cached, prompt),
		reasoningTokens: 0,
		cacheWriteOpenRouter: undefined,
		cacheWriteDeepSeek: undefined,
		hasDeepSeekCacheHitAndMiss: false,
	});
	// Xiaomi reports its own token total; keep it when valid and only fall back to the sum.
	const reportedTotal =
		typeof raw?.total_tokens === "number" && Number.isFinite(raw.total_tokens) ? raw.total_tokens : undefined;
	const usage: Usage = {
		...accounting,
		...(reportedTotal !== undefined && { totalTokens: reportedTotal }),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return usage;
}

function malformed(model: Model<Api>, detail: string): AIError.ProviderResponseError {
	return new AIError.ProviderResponseError(
		`${model.provider}/${model.id} transcription response is malformed: ${detail}`,
		{ provider: model.provider, kind: "envelope" },
	);
}

/**
 * Transcribe through Xiaomi MiMo ASR. Its speech-to-text wire rides Chat
 * Completions: the audio travels as a base64 data URL in an `input_audio`
 * content part, an optional `asr_options.language` names the spoken language,
 * and the transcript is the assistant message's `content`.
 */
export async function transcribeXiaomiAsr(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	if (request.responseFormat !== "json") {
		throw new AIError.ValidationError("xiaomi-asr only returns json transcripts");
	}
	if (request.prompt !== undefined) throw new AIError.ValidationError("xiaomi-asr does not support prompt");
	if (request.temperature !== undefined) throw new AIError.ValidationError("xiaomi-asr does not support temperature");
	if (request.timestampGranularities?.length) {
		throw new AIError.ValidationError("xiaomi-asr does not support timestamp granularities");
	}
	const mime = wireMime(request.mimeType);
	const audioSize = request.audio instanceof Blob ? request.audio.size : request.audio.byteLength;
	if (audioSize > MAX_AUDIO_BYTES) {
		throw new AIError.ValidationError("xiaomi-asr accepts at most 7.5 MB of audio (a 10 MB base64 data URL)");
	}
	const audio = request.audio instanceof Blob ? new Uint8Array(await request.audio.arrayBuffer()) : request.audio;

	const language = asrLanguage(request.language);
	const payload: Record<string, unknown> = {
		model: model.requestModelId ?? model.id,
		messages: [
			{
				role: "user",
				content: [
					{
						type: "input_audio",
						input_audio: { data: `data:${mime};base64,${audio.toBase64()}` },
					},
				],
			},
		],
		...(language !== undefined ? { asr_options: { language } } : {}),
	};

	const fetchImpl = options.fetch ?? fetch;
	const response = await withAuth(
		options.apiKey,
		async key => {
			// Token Plan keys bill through their regional hosts; the bundled base
			// URL only serves ordinary pay-as-you-go keys.
			const baseUrl =
				resolveXiaomiRequestBaseUrl({ provider: model.provider, baseUrl: model.baseUrl }, key) ?? model.baseUrl;
			const attempt = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
				method: "POST",
				headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify(payload),
				signal: options.signal,
			});
			if (!attempt.ok) throw await transcriptionResponseError(attempt, model);
			return attempt;
		},
		{ signal: options.signal },
	);

	const parsed = tryParseJson(await response.text());
	if (!isRecord(parsed)) throw malformed(model, "not a JSON object");
	if (parsed.error !== undefined) {
		const detail = isRecord(parsed.error) ? JSON.stringify(parsed.error).slice(0, 300) : String(parsed.error);
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} transcription API returned an error body: ${detail}`,
			{ provider: model.provider, kind: "envelope" },
		);
	}
	const choices = parsed.choices;
	if (!Array.isArray(choices)) throw malformed(model, "choices is not an array");
	const choice = choices[0];
	if (!isRecord(choice)) throw malformed(model, "no choice object");
	// MiMo reports `finish_reason: "length"` when generation hit its cap; the
	// text is partial and must not be handed to callers as a complete transcript.
	if (choice.finish_reason === "length") {
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} transcription was truncated (finish_reason length)`,
			{ provider: model.provider, kind: "envelope" },
		);
	}
	const message = choice.message;
	const text = isRecord(message) ? message.content : undefined;
	if (typeof text !== "string") throw malformed(model, "no message content");
	const usage = isRecord(parsed.usage) ? parsed.usage : undefined;
	const seconds = typeof usage?.seconds === "number" && Number.isFinite(usage.seconds) ? usage.seconds : undefined;
	return {
		text,
		usage: asrUsage(model, usage),
		...(seconds !== undefined && { seconds }),
	};
}

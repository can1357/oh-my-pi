import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { tryParseJson } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { calculateOpenAIUsageAccounting } from "../providers/openai-shared";
import { type TranscriptionOptions, transcriptionResponseError } from "./openai-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

/** MiMo caps the base64 data URL at 10 MB; raw bytes fit 3/4 of that before encoding. */
const MAX_AUDIO_BYTES = 7_864_320;

/** Chat-completions reply carrying the transcript and the tokens the request billed. */
interface MimoAsrReply {
	error?: unknown;
	choices?: {
		message?: {
			content?: unknown;
		};
	}[];
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
		seconds?: number;
		prompt_tokens_details?: {
			cached_tokens?: number;
		};
	};
}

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
function asrUsage(model: Model<Api>, reply: MimoAsrReply): Usage {
	const prompt = typeof reply.usage?.prompt_tokens === "number" ? reply.usage.prompt_tokens : 0;
	const cached =
		typeof reply.usage?.prompt_tokens_details?.cached_tokens === "number"
			? reply.usage.prompt_tokens_details.cached_tokens
			: 0;
	const completion = typeof reply.usage?.completion_tokens === "number" ? reply.usage.completion_tokens : 0;
	const accounting = calculateOpenAIUsageAccounting({
		promptTokens: prompt,
		outputTokens: completion,
		cachedTokens: Math.min(cached, prompt),
		reasoningTokens: 0,
		cacheWriteOpenRouter: undefined,
		cacheWriteDeepSeek: undefined,
		hasDeepSeekCacheHitAndMiss: false,
	});
	const usage: Usage = { ...accounting, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	calculateCost(model, usage);
	return usage;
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
	const audio = request.audio instanceof Blob ? new Uint8Array(await request.audio.arrayBuffer()) : request.audio;
	if (audio.length > MAX_AUDIO_BYTES) {
		throw new AIError.ValidationError("xiaomi-asr accepts at most 7.5 MB of audio (a 10 MB base64 data URL)");
	}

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
			const attempt = await fetchImpl(`${model.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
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
	if (typeof parsed !== "object" || parsed === null) {
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} transcription response is malformed: not a JSON object`,
			{ provider: model.provider, kind: "envelope" },
		);
	}
	const reply = parsed as MimoAsrReply;
	if (reply.error !== undefined) {
		const detail = typeof reply.error === "object" ? JSON.stringify(reply.error).slice(0, 300) : String(reply.error);
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} transcription API returned an error body: ${detail}`,
			{ provider: model.provider, kind: "envelope" },
		);
	}
	const text = reply.choices?.[0]?.message?.content;
	if (typeof text !== "string") {
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} transcription response is malformed: no message content`,
			{ provider: model.provider, kind: "envelope" },
		);
	}
	const seconds = typeof reply.usage?.seconds === "number" ? reply.usage.seconds : undefined;
	return { text, usage: asrUsage(model, reply), ...(seconds !== undefined && { seconds }) };
}

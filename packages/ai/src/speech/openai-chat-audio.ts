import type { Api, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { tryParseJson } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { calculateOpenAIUsageAccounting } from "../providers/openai-shared";
import { jsonBodyError, postSpeechRequest, SpeechApiError } from "./transport";
import type { SpeechFormat, SpeechOptions, SpeechRequest, SpeechResult } from "./types";

/** Status of a 2xx chat completion that carries no usable audio payload. */
const UNUSABLE_AUDIO_BODY_STATUS = 502;

/** Audio containers MiMo's `audio.format` serves; anything else is rejected before dispatch. */
const CHAT_AUDIO_FORMATS: readonly SpeechFormat[] = ["wav", "mp3", "pcm"];

/**
 * OpenAI chat-completions audio reply, as far as this transport reads it.
 * The wire is `chat.completion` JSON with the synthesized audio base64-encoded
 * under `choices[0].message.audio.data`.
 */
interface ChatAudioPayload {
	error?: unknown;
	choices?: {
		message?: {
			audio?: {
				data?: unknown;
			};
		};
	}[];
	usage?: {
		prompt_tokens?: unknown;
		completion_tokens?: unknown;
		total_tokens?: unknown;
		prompt_tokens_details?: {
			cached_tokens?: unknown;
		};
	};
}

function tokenCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Usage from the chat completion, normalized onto the shared OpenAI accounting. */
function chatAudioUsage(payload: ChatAudioPayload): Usage {
	const prompt = tokenCount(payload.usage?.prompt_tokens) ?? 0;
	const accounting = calculateOpenAIUsageAccounting({
		promptTokens: prompt,
		outputTokens: tokenCount(payload.usage?.completion_tokens) ?? 0,
		cachedTokens: Math.min(tokenCount(payload.usage?.prompt_tokens_details?.cached_tokens) ?? 0, prompt),
		reasoningTokens: 0,
		cacheWriteOpenRouter: undefined,
		cacheWriteDeepSeek: undefined,
		hasDeepSeekCacheHitAndMiss: false,
	});
	return { ...accounting, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function parsePayload(text: string): ChatAudioPayload | null {
	const parsed = tryParseJson(text);
	return typeof parsed === "object" && parsed !== null ? (parsed as ChatAudioPayload) : null;
}

/**
 * Synthesize speech through a Chat Completions endpoint that returns audio in
 * the response body (Xiaomi MiMo TTS is the first provider). The text to speak
 * rides an `assistant` message — the wire treats a `user` message as style
 * instructions, and a text-only `user` message is rejected upstream.
 */
export async function synthesizeOpenAiChatAudio(
	model: Model<Api>,
	request: SpeechRequest,
	options: SpeechOptions,
): Promise<SpeechResult> {
	if (request.sampleRate !== undefined) {
		throw new AIError.ValidationError("openai-chat-audio does not support sampleRate");
	}
	if (request.bitRate !== undefined) {
		throw new AIError.ValidationError("openai-chat-audio does not support bitRate");
	}
	if (request.speed !== undefined) {
		throw new AIError.ValidationError("openai-chat-audio does not support speed");
	}
	if (!CHAT_AUDIO_FORMATS.includes(request.format)) {
		throw new AIError.ValidationError(
			`openai-chat-audio does not support ${request.format} output; use wav, mp3 or pcm`,
		);
	}

	const messages =
		request.instructions !== undefined
			? [
					{ role: "user", content: request.instructions },
					{ role: "assistant", content: request.text },
				]
			: [{ role: "assistant", content: request.text }];
	const payload: Record<string, unknown> = {
		model: model.requestModelId ?? model.id,
		messages,
		audio: {
			format: request.format,
			...(request.voice !== undefined ? { voice: request.voice } : {}),
		},
	};

	const label = `${model.provider}/${model.id}`;
	return postSpeechRequest(model, "/chat/completions", payload, request.format, options, (text, headers) => {
		const body = parsePayload(text);
		if (body === null) {
			throw new SpeechApiError(`${label} speech API returned a non-JSON body`, UNUSABLE_AUDIO_BODY_STATUS, {
				headers,
			});
		}
		if (body.error !== undefined) throw jsonBodyError(label, text, headers);
		const data = body.choices?.[0]?.message?.audio?.data;
		if (typeof data !== "string" || data.length === 0) {
			throw new SpeechApiError(`${label} chat completion carried no audio`, UNUSABLE_AUDIO_BODY_STATUS, {
				headers,
			});
		}
		let audio: Uint8Array;
		try {
			audio = Uint8Array.fromBase64(data);
		} catch {
			throw new SpeechApiError(
				`${label} chat completion carried malformed base64 audio`,
				UNUSABLE_AUDIO_BODY_STATUS,
				{
					headers,
				},
			);
		}
		return { audio, usage: chatAudioUsage(body) };
	});
}

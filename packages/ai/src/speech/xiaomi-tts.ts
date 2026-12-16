import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { tryParseJson } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { calculateOpenAIUsageAccounting } from "../providers/openai-shared";
import { jsonBodyError, postSpeechRequest, SpeechApiError } from "./transport";
import type { SpeechOptions, SpeechRequest, SpeechResult } from "./types";

interface MimoReply {
	error?: unknown;
	choices?: { message?: { audio?: { data?: unknown } } }[];
	usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
}

/**
 * Xiaomi MiMo TTS. Its speech wire lives at `/chat/completions`: the text to
 * speak is the assistant message, an optional user message carries style
 * instructions, and the reply holds base64 audio at
 * `choices[0].message.audio.data`. MiMo's wire only, not a general way to get
 * audio out of chat models.
 */
export async function synthesizeXiaomiSpeech(
	model: Model<Api>,
	request: SpeechRequest,
	options: SpeechOptions,
): Promise<SpeechResult> {
	if (request.sampleRate !== undefined || request.bitRate !== undefined || request.speed !== undefined) {
		throw new AIError.ValidationError("xiaomi-tts does not support sampleRate, bitRate or speed");
	}
	const payload = {
		model: model.id,
		messages: [
			...(request.instructions !== undefined ? [{ role: "user", content: request.instructions }] : []),
			{ role: "assistant", content: request.text },
		],
		audio: { format: request.format, ...(request.voice !== undefined ? { voice: request.voice } : {}) },
	};
	const label = `${model.provider}/${model.id}`;
	return postSpeechRequest(model, "/chat/completions", payload, request.format, options, (text, headers) => {
		const reply = tryParseJson<MimoReply>(text);
		if (reply?.error !== undefined) throw jsonBodyError(label, text, headers);
		const data = reply?.choices?.[0]?.message?.audio?.data;
		let audio: Uint8Array | undefined;
		try {
			if (typeof data === "string") audio = Uint8Array.fromBase64(data);
		} catch {}
		if (!audio?.length) throw new SpeechApiError(`${label} reply carried no audio`, 502, { headers });
		const usage = calculateOpenAIUsageAccounting({
			promptTokens: reply?.usage?.prompt_tokens ?? 0,
			outputTokens: reply?.usage?.completion_tokens ?? 0,
			cachedTokens: reply?.usage?.prompt_tokens_details?.cached_tokens ?? 0,
			reasoningTokens: 0,
			cacheWriteOpenRouter: undefined,
			cacheWriteDeepSeek: undefined,
			hasDeepSeekCacheHitAndMiss: false,
		});
		return { audio, usage: { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
	});
}

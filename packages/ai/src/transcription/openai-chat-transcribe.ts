import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { completeSimple } from "../stream";
import type { Context } from "../types";
import { type TranscriptionOptions, TranscriptionApiError } from "./openai-transcriptions";
import { inputAudioFormat } from "./openrouter-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

/** System instruction that turns a chat model into a verbatim transcriber. */
export const CHAT_TRANSCRIBE_INSTRUCTION =
	"You are a speech-to-text engine. Transcribe the attached audio verbatim, in the language spoken. " +
	"Output only the transcript text: no quotes, labels, timestamps, translations, summaries, or commentary. " +
	"If the audio contains no speech, output nothing.";

interface InputAudioPart {
	type: "input_audio";
	input_audio: { data: string; format: string };
}

/**
 * Transcribe through an OpenAI-compatible chat completions model that accepts
 * `input_audio` content parts (e.g. Kilo's free Nemotron Omni), for gateways
 * whose audio-capable chat models have no transcription endpoint. The stt row's
 * `requestModelId` names the chat model; the request goes out on `openai-completions`
 * with the audio in the user turn next to a verbatim-transcription instruction.
 * Quotes and fences the model adds around the transcript are stripped.
 */
export async function transcribeOpenAIChat(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	const label = `${model.provider}/${model.id}`;
	if (request.timestampGranularities?.length) {
		throw new AIError.ValidationError(`${label} does not support timestamp granularities`);
	}
	const format = inputAudioFormat(request.mimeType);
	if (!format) throw new AIError.ValidationError(`${label} does not accept ${request.mimeType} audio`);
	const bytes =
		request.audio instanceof Uint8Array ? request.audio : new Uint8Array(await request.audio.arrayBuffer());
	const audioPart: InputAudioPart = { type: "input_audio", input_audio: { data: bytes.toBase64(), format } };

	// `reasoning: false` sends no thinking or effort parameters: the model thinks at its server default.
	const chatModel = buildModel({
		id: model.requestModelId ?? model.id,
		name: model.name,
		api: "openai-completions",
		provider: model.provider,
		baseUrl: model.baseUrl,
		reasoning: false,
		input: ["text"],
		cost: model.cost,
		contextWindow: null,
		maxTokens: null,
		...(model.headers && { headers: model.headers }),
		...(model.resolveHeaders && { resolveHeaders: model.resolveHeaders }),
	});
	const hints = [
		request.language && `The spoken language is most likely ${request.language}.`,
		request.prompt && `Context that may help with spelling: ${request.prompt}`,
	].filter(Boolean);
	const context: Context = {
		systemPrompt: [CHAT_TRANSCRIBE_INSTRUCTION],
		messages: [
			{
				role: "user",
				content: ["Transcribe this audio.", ...hints].join("\n"),
				timestamp: Date.now(),
			},
		],
	};

	const response = await completeSimple(chatModel, context, {
		apiKey: options.apiKey,
		signal: options.signal,
		temperature: request.temperature ?? 0,
		...(options.fetch && { fetch: options.fetch }),
		// The chat context has no audio content block; the audio goes into the only user turn of the built payload.
		onPayload: payload => {
			if (!attachAudio(payload, audioPart)) {
				throw new AIError.ProviderResponseError(`${label}: unexpected openai-completions request shape`, {
					provider: model.provider,
					kind: "envelope",
				});
			}
			return undefined;
		},
	});
	if (response.stopReason === "aborted") {
		throw options.signal?.reason instanceof Error
			? options.signal.reason
			: new AIError.AbortError(`${label} transcription aborted`);
	}
	if (response.stopReason === "error") {
		const message = `${label} transcription failed: ${response.errorMessage ?? "unknown error"}`;
		if (response.errorStatus !== undefined) throw new TranscriptionApiError(message, response.errorStatus);
		throw new AIError.ProviderResponseError(message, { provider: model.provider });
	}
	let text = "";
	for (const block of response.content) if (block.type === "text") text += block.text;
	return { text: unwrapTranscript(text), usage: response.usage };
}

/** Put the audio part first in the payload's last user message; false when the payload has none. */
function attachAudio(payload: unknown, part: InputAudioPart): boolean {
	if (!payload || typeof payload !== "object" || !("messages" in payload) || !Array.isArray(payload.messages)) {
		return false;
	}
	for (let index = payload.messages.length - 1; index >= 0; index--) {
		const message: unknown = payload.messages[index];
		if (!message || typeof message !== "object" || !("role" in message) || message.role !== "user") continue;
		if (!("content" in message)) return false;
		const content = message.content;
		if (typeof content === "string") message.content = [part, { type: "text", text: content }];
		else if (Array.isArray(content)) content.unshift(part);
		else return false;
		return true;
	}
	return false;
}

const WRAPPERS: ReadonlyArray<readonly [string, string]> = [
	['"', '"'],
	["'", "'"],
	["\u201c", "\u201d"],
	["\u2018", "\u2019"],
	["\u00ab", "\u00bb"],
];

/** Strip a code fence and matching wrapper quotes a chat model may add around the transcript. */
export function unwrapTranscript(raw: string): string {
	let text = raw.trim();
	const fenced = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(text);
	if (fenced) text = fenced[1].trim();
	for (;;) {
		const pair = WRAPPERS.find(([open, close]) => text.length >= 2 && text.startsWith(open) && text.endsWith(close));
		if (!pair) return text;
		const inner = text.slice(pair[0].length, -pair[1].length);
		// `"a" and "b"` is quoted speech, not a wrapper.
		if (inner.includes(pair[0]) || inner.includes(pair[1])) return text;
		text = inner.trim();
	}
}

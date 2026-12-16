import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { prompt } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { completeSimple } from "../stream";
import type { Context } from "../types";
import { type TranscriptionOptions, TranscriptionApiError } from "./openai-transcriptions";
import { inputAudioFormat } from "./openrouter-transcriptions";
import systemPrompt from "./prompts/chat-transcribe-system.md" with { type: "text" };
import userPrompt from "./prompts/chat-transcribe-user.md" with { type: "text" };
import type { TranscriptionRequest, TranscriptionResult } from "./types";

/** The only `input_audio.format` values the chat completions wire carries. */
type ChatAudioFormat = "wav" | "mp3";

interface InputAudioPart {
	type: "input_audio";
	input_audio: { data: string; format: ChatAudioFormat };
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
	if (request.responseFormat !== "json") {
		throw new AIError.ValidationError(`${label} does not support ${request.responseFormat} responses`);
	}
	const format = inputAudioFormat(request.mimeType);
	if (format !== "wav" && format !== "mp3") {
		throw new AIError.ValidationError(`${label} does not accept ${request.mimeType} audio`);
	}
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
	const context: Context = {
		systemPrompt: [prompt.render(systemPrompt)],
		messages: [
			{
				role: "user",
				content: prompt.render(userPrompt, { language: request.language, prompt: request.prompt }),
				timestamp: Date.now(),
			},
		],
	};

	const response = await completeSimple(chatModel, context, {
		apiKey: options.apiKey,
		signal: options.signal,
		temperature: request.temperature ?? 0,
		// A silent recording correctly transcribes to nothing; an empty completion is the answer, not a reason to resend.
		acceptEmptyResponse: true,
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
	if (response.stopReason === "length") {
		// A reply cut at the output limit is a partial transcript; inserting it as dictated text loses the rest silently.
		throw new AIError.ProviderResponseError(`${label} transcription was cut off at the output token limit`, {
			provider: model.provider,
		});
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

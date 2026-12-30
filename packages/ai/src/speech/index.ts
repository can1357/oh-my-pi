import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { DEFAULT_MOSS_VOICE_ID, synthesizeMossSpeech } from "./moss-tts";
import { synthesizeOpenAiSpeech } from "./openai-speech";
import type { SpeechFormat, SpeechOptions, SpeechRequest, SpeechResult } from "./types";
import { DEFAULT_XAI_VOICE_ID, synthesizeXaiSpeech, XAI_MAX_TEXT_LENGTH } from "./xai-tts";
import { synthesizeXiaomiSpeech } from "./xiaomi-tts";

export * from "./openai-speech";
export * from "./transport";
export * from "./types";
export * from "./xai-tts";
export * from "./xiaomi-tts";

/** Catalog APIs {@link synthesizeSpeech} serves; media generation and the gateway gate on these. */
export const SPEECH_APIS = ["xai-tts", "openai-speech", "xiaomi-tts", "moss-tts"] as const;
export type SpeechApi = (typeof SPEECH_APIS)[number];

interface SpeechCapabilities {
	readonly formats?: readonly SpeechFormat[];
	readonly speed?: readonly [number, number];
	readonly language?: "code" | "name";
	readonly instructions?: boolean;
	readonly sampleRate?: boolean;
	readonly bitRate?: boolean;
	readonly defaultVoice?: string;
	readonly opaqueVoiceId?: boolean;
	readonly maxTextChars?: number;
}

/** Wire controls for callers that adapt optional settings before synthesis. */
export const SPEECH_CAPABILITIES: Readonly<Record<SpeechApi, SpeechCapabilities>> = {
	"xai-tts": {
		formats: ["mp3", "wav", "pcm"],
		speed: [0.7, 1.5],
		language: "code",
		sampleRate: true,
		bitRate: true,
		defaultVoice: DEFAULT_XAI_VOICE_ID,
		maxTextChars: XAI_MAX_TEXT_LENGTH,
	},
	"openai-speech": { speed: [0.25, 4], instructions: true },
	"xiaomi-tts": { instructions: true },
	"moss-tts": { language: "name", defaultVoice: DEFAULT_MOSS_VOICE_ID, opaqueVoiceId: true },
};

/** Whether a catalog API synthesizes speech through a cloud transport (local inference is tool-only). */
export function isSpeechApi(api: Api): api is SpeechApi {
	return SPEECH_APIS.some(id => id === api);
}

/** Whether a speech model returns `format`; a model without `speechFormats` accepts every format. */
export function speechModelSupportsFormat(model: Model<Api>, format: SpeechFormat): boolean {
	return model.speechFormats?.includes(format) ?? true;
}

/**
 * Synthesize speech through the transport selected by the catalog model's `api`.
 * A request without a voice takes the model's configured default (`voice`).
 */
export function synthesizeSpeech(
	model: Model<Api>,
	request: SpeechRequest,
	options: SpeechOptions,
): Promise<SpeechResult> {
	if (request.voice === undefined && model.voice !== undefined) request = { ...request, voice: model.voice };
	switch (model.api) {
		case "moss-tts":
			return synthesizeMossSpeech(model, request, options);
		case "xai-tts":
			return synthesizeXaiSpeech(model, request, options);
		case "openai-speech":
			return synthesizeOpenAiSpeech(model, request, options);
		case "xiaomi-tts":
			return synthesizeXiaomiSpeech(model, request, options);
		default:
			throw new AIError.ConfigurationError(`Unsupported speech API: ${model.api}`);
	}
}

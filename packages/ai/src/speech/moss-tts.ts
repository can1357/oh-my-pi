import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { postSpeechRequest } from "./transport";
import type { SpeechOptions, SpeechRequest, SpeechResult } from "./types";

/** 暖暖, a public voice from the MOSS voice library. */
export const DEFAULT_MOSS_VOICE_ID = "6c3152b1-1d4f-4e49-ade3-09f447712fec";

let languageNames: Intl.DisplayNames | undefined;
const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
	中文: "Chinese",
	汉语: "Chinese",
	日本語: "Japanese",
	日语: "Japanese",
	日文: "Japanese",
	persian: "Farsi",
	portuguese: "Portuguese (Portugal)",
	"portuguese (portugal)": "Portuguese (Portugal)",
	spanish: "Spanish (Spain)",
	"spanish (spain)": "Spanish (Spain)",
	tagalog: "Filipino",
	"norwegian bokmål": "Norwegian",
	"norwegian nynorsk": "Norwegian",
};

/** MOSS expects English language names, with a few spellings specific to its speech wire. */
function mossLanguage(language: string | undefined): string | undefined {
	const value = language?.trim().toLowerCase();
	if (!value || value === "auto") return undefined;
	const tag = /^([a-z]{2,3})(?:[-_]|$)/.exec(value);
	let name = value;
	if (tag) {
		languageNames ??= new Intl.DisplayNames("en", { type: "language", fallback: "none" });
		const english = languageNames.of(tag[1]);
		if (!english) throw new AIError.ValidationError(`moss-tts: unknown language ${language}`);
		name = english.toLowerCase();
	}
	return Object.hasOwn(LANGUAGE_ALIASES, name) ? LANGUAGE_ALIASES[name] : name.charAt(0).toUpperCase() + name.slice(1);
}

export async function synthesizeMossSpeech(
	model: Model<Api>,
	request: SpeechRequest,
	options: SpeechOptions,
): Promise<SpeechResult> {
	if (request.sampleRate !== undefined || request.bitRate !== undefined || request.speed !== undefined) {
		throw new AIError.ValidationError("moss-tts does not support sampleRate, bitRate or speed");
	}
	if (request.instructions !== undefined) throw new AIError.ValidationError("moss-tts does not support instructions");
	const payload = {
		model: model.id,
		input: request.text,
		voice_id: request.voice ?? DEFAULT_MOSS_VOICE_ID,
		language: mossLanguage(request.language),
		response_format: request.format,
		delivery_method: "audio",
	};
	return postSpeechRequest(model, "/audio/speech", payload, request.format, options);
}

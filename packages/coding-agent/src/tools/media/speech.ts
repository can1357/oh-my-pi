/**
 * `media.speech` actions: speak, transcribe, dialogue and convert across local inference, cloud
 * speech/transcription transports and hosted fal speech models.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { MediaJobUnsettledError, MissingApiKeyError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import {
	DEFAULT_XAI_VOICE_ID,
	isSpeechApi,
	SPEECH_FORMAT_MIME_TYPES,
	speechModelSupportsFormat,
	synthesizeSpeech,
} from "@oh-my-pi/pi-ai/speech";
import { isTranscriptionApi, type TranscriptionResult, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { formatBytes, isRecord } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import type { ModelRegistry } from "../../config/model-registry";
import { resolveModelRoleValue, resolveRoleChain, type RoleChainCandidate } from "../../config/model-resolver";
import { formatModelRoleAlias, roleCandidatePool } from "../../config/model-roles";
import { settings as defaultSettings, type Settings } from "../../config/settings";
import { cfgRetryFallbackChains } from "../../session/settings";
import { sttClient } from "../../stt/asr-client";
import { getSttModelSpec, isSttModelKey } from "../../stt/models";
import { MediaClient, type MediaJobClient } from "../../stencil/media-client";
import type { MediaKind } from "../../stencil/media-roster";
import {
	TTS_LOCAL_VOICES,
	TTS_SPEED_MAX,
	TTS_SPEED_MIN,
	isTtsLocalModelKey,
	resolveTtsSpeed,
	resolveTtsVoice,
} from "../../tts/models";
import { cfgTtsLocalSpeed, cfgTtsLocalVoice } from "../../tts/settings";
import { ttsClient } from "../../tts/tts-client";
import { decodeWav, encodeWav, resamplePcm } from "../../tts/wav";
import { mediaInputMime } from "../../utils/media-mime";
import { mediaDestination, type SavedMedia } from "../media-files";
import { withJobFollowUp } from "../media-job";
import { MAX_SPEECH_CHARS, resolveSpeechCandidates } from "../media-speech";
import { formatPathRelativeToCwd, resolveReadPath, resolveToCwd } from "../path-utils";
import { renderError, ToolError, throwIfAborted } from "../tool-errors";
import { callMediaHook, hookErrorStatus, hookSignal } from "./extension-client";
import type { ExtensionSpeechRequest, ExtensionSpeechResult, SpeechDefinition } from "./extension-definition";
import {
	clampNumber,
	type HealResult,
	isNullable,
	leaves,
	normalizeAudioFormat,
	nonNullLeaves,
	type RootSchema,
	type SchemaNode,
	snapToNumericEnum,
} from "./heal";
import { runBoundHostedJob } from "./job-runner";
import { type MediaRoute, resolveMediaRoute, roleProviders, roleRoutes } from "./role-routing";
import { getModelSchema, type ModelSchemaEntry } from "./schema-cache";
import { bindForm, type FieldBinding } from "./schema-fit";
import {
	type MediaActionDetails,
	type MediaActionOutcome,
	type MediaAvailability,
	type MediaContext,
	formatAdjustmentsLine,
	mediaOutputOption,
	normalizeHostedModelId,
	unwrapFileInput,
} from "./types";

/** The four `media.speech` actions. */
export const MEDIA_SPEECH_ACTIONS = ["speak", "transcribe", "dialogue", "convert"] as const;
export type MediaSpeechAction = (typeof MEDIA_SPEECH_ACTIONS)[number];

const XAI_MAX_TEXT_CHARS = 60_000;
const MODEL_TEXT_CAPS: Readonly<Record<string, number>> = {
	"fal/f5-tts": 5_000,
	"fal/chatterbox/text-to-speech/multilingual": 300,
};
const HOSTED_TTS_FALLBACK = ["fal/elevenlabs/tts/eleven-v3", "fal/gemini-tts"] as const;
const HOSTED_CLONE_FALLBACK = ["fal/chatterbox/text-to-speech", "fal/f5-tts", "fal/zonos2"] as const;
/** Schema fields that take the voice sample to clone, preferred first. */
const REFERENCE_FIELDS = ["reference_audio_url", "ref_audio_url", "audio_url"] as const;
/** Takes a speaker embedding made from a voice sample, not the sample itself. */
const EMBEDDING_FIELD = "speaker_voice_embedding_file_url";
const EMBEDDING_FILE = /\.safetensors(?:$|[?#])/i;
const CHATTERBOX_MULTILINGUAL = "fal/chatterbox/text-to-speech/multilingual";
const VOICE_DESIGN_MODELS: Readonly<Record<string, true>> = {
	"fal/minimax/voice-design": true,
	"fal/qwen-3-tts/voice-design/1.7b": true,
};
const HOSTED_DIALOGUE_FALLBACK = [
	"fal/elevenlabs/text-to-dialogue/eleven-v3",
	"fal/gemini-tts",
	"fal/vibevoice/7b",
] as const;
const HOSTED_DIALOGUE_CLONE_FALLBACK = ["fal/vibevoice/7b", "fal/vibevoice"] as const;
const DIALOGUE_MODELS: Readonly<Record<string, true>> = {
	"fal/elevenlabs/text-to-dialogue/eleven-v3": true,
	"fal/gemini-tts": true,
	"fal/vibevoice": true,
	"fal/vibevoice/7b": true,
	"fal/vibevoice/0.5b": true,
};
const CONVERT_MODELS: Readonly<Record<string, true>> = {
	"fal/elevenlabs/voice-changer": true,
	"fal/chatterbox/speech-to-speech": true,
};
const VOICE_ARTIFACT_MODELS: Readonly<Record<string, true>> = {
	"fal/qwen-3-tts/clone-voice/0.6b": true,
	"fal/qwen-3-tts/clone-voice/1.7b": true,
	"fal/kling-video/create-voice": true,
};
const DEFAULT_DIALOGUE_VOICES = ["Rachel", "Adam", "Antoni", "Bella", "Domi", "Josh", "Arnold", "Sam"];
const DEFAULT_GEMINI_VOICES = ["Kore", "Puck", "Charon", "Aoede", "Fenrir", "Leda", "Orus", "Zephyr"];
const DEFAULT_VIBEVOICE_PRESETS = [
	"Alice [EN]",
	"Carter [EN]",
	"Frank [EN]",
	"Mary [EN] (Background Music)",
	"Maya [EN]",
	"Anchen [ZH] (Background Music)",
	"Bowen [ZH]",
	"Xinran [ZH]",
];
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const SPEECH_FORMATS = ["mp3", "wav", "pcm", "opus", "aac", "flac"] as const;
type SpeechFormatToken = (typeof SPEECH_FORMATS)[number];
type Params = Record<string, unknown>;

/** Available transcription models: the dictation pool plus API-tagged STT models outside it (e.g. xai-stt). */
function transcriptionPool(settingsInstance: Settings, registry: ModelRegistry): Model[] {
	const pool = roleCandidatePool("dictation", settingsInstance, registry);
	const seen = new Set<string>();
	for (const model of pool) seen.add(`${model.provider}/${model.id}`);
	const out = [...pool];
	for (const model of registry.getAvailable("all")) {
		if (!isTranscriptionApi(model.api)) continue;
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(model);
	}
	return out;
}

/** Speech-to-text backends available to a session: local inference and authenticated cloud transports. */
export function sttAvailability(
	settingsInstance: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): readonly string[] {
	const backends = new Set<string>();
	const offline = cfgOffline.get(settingsInstance);
	for (const model of transcriptionPool(settingsInstance, registry)) {
		if (offline && model.provider !== sessionModel?.provider) continue;
		if (model.api === "local-inference") backends.add("local-inference");
		else if (isTranscriptionApi(model.api)) backends.add(model.api);
	}
	return [...backends].sort();
}

const OUTPUT_ALIASES = [
	"outputPath",
	"output_path",
	"out",
	"output",
	"saveTo",
	"save_to",
	"filePath",
	"file_path",
	"dest",
] as const;
const VOICE_ALIASES = ["voice", "voiceId", "voice_id", "speakerId", "speaker_id"] as const;
const LANGUAGE_ALIASES = ["language", "lang", "languageCode", "language_code", "locale"] as const;
const SPEED_ALIASES = ["speed", "rate", "speakingRate", "speaking_rate", "voiceSpeed", "voice_speed", "pace"] as const;
const PITCH_ALIASES = ["pitch", "semitones"] as const;
const VOLUME_ALIASES = ["volume", "vol", "gain"] as const;
const INSTRUCTION_ALIASES = [
	"instructions",
	"styleInstructions",
	"style_instructions",
	"voiceInstruction",
	"voice_instruction",
	"voicePrompt",
	"voice_prompt",
] as const;
const REFERENCE_AUDIO_ALIASES = [
	"referenceAudio",
	"reference_audio",
	"refAudio",
	"ref_audio",
	"ref",
	"cloneAudio",
	"clone_audio",
	"voiceAudio",
	"voice_audio",
	"targetVoice",
	"target_voice",
	"targetVoiceAudio",
	"target_voice_audio",
	"audioRef",
	"audio_ref",
] as const;
const REFERENCE_TEXT_ALIASES = [
	"referenceText",
	"reference_text",
	"refText",
	"ref_text",
	"cloneText",
	"clone_text",
] as const;
const FORMAT_ALIASES = [
	"format",
	"codec",
	"outputFormat",
	"output_format",
	"responseFormat",
	"response_format",
	"audioFormat",
	"audio_format",
] as const;
const SAMPLE_RATE_ALIASES = ["sampleRate", "sample_rate", "sampleRateHertz", "sample_rate_hertz", "sr", "hz"] as const;
const BIT_RATE_ALIASES = ["bitRate", "bit_rate", "bitrate", "kbps"] as const;
const SEED_ALIASES = ["seed"] as const;
const TIMESTAMPS_ALIASES = ["timestamps", "granularity", "chunkLevel", "chunk_level"] as const;
const KEYTERM_ALIASES = ["keyterms", "keyTerms", "key_terms", "keywords", "terms", "vocabulary", "hints"] as const;
const DIARIZE_ALIASES = ["diarize", "speakerLabels", "speaker_labels"] as const;
const PUNCTUATION_ALIASES = ["punctuation", "pnc", "usePnc", "use_pnc"] as const;
const TAG_AUDIO_ALIASES = ["tagAudioEvents", "tag_audio_events"] as const;
const REMOVE_NOISE_ALIASES = [
	"removeNoise",
	"remove_noise",
	"removeBackgroundNoise",
	"remove_background_noise",
] as const;
const MODE_ALIASES = ["mode", "voiceChangerMode", "voice_changer_mode"] as const;
const AUDIO_ALIASES = ["audio", "sourceAudio", "source_audio"] as const;
const KNOWN_KEYS = new Set<string>([
	"op",
	"action",
	"text",
	"audio",
	"turns",
	"speakers",
	"model",
	"silent",
	"extra",
	"emotion",
	"prompt",
	"task",
	"temperature",
	"input",
	"file",
	"src",
	"source",
	"path",
	"url",
	...OUTPUT_ALIASES,
	...VOICE_ALIASES,
	...LANGUAGE_ALIASES,
	...SPEED_ALIASES,
	...PITCH_ALIASES,
	...VOLUME_ALIASES,
	...INSTRUCTION_ALIASES,
	...REFERENCE_AUDIO_ALIASES,
	...REFERENCE_TEXT_ALIASES,
	...FORMAT_ALIASES,
	...SAMPLE_RATE_ALIASES,
	...BIT_RATE_ALIASES,
	...SEED_ALIASES,
	...TIMESTAMPS_ALIASES,
	...KEYTERM_ALIASES,
	...DIARIZE_ALIASES,
	...PUNCTUATION_ALIASES,
	...TAG_AUDIO_ALIASES,
	...REMOVE_NOISE_ALIASES,
	...MODE_ALIASES,
	...AUDIO_ALIASES,
]);
const KNOWN_NORMALIZED = new Set<string>();
for (const key of KNOWN_KEYS) KNOWN_NORMALIZED.add(normalizeKey(key));

function normalizeKey(key: string): string {
	return key.replace(/[-_\s]/g, "").toLowerCase();
}

/** Read the first present alias of an option, case- and separator-insensitive. */
function readParam(params: Params, ...names: readonly string[]): unknown {
	for (const name of names) {
		const value = params[name];
		if (value !== undefined && value !== null) return value;
	}
	let normalized: Map<string, unknown> | undefined;
	for (const key in params) {
		const value = params[key];
		if (value === undefined || value === null) continue;
		normalized ??= new Map();
		normalized.set(normalizeKey(key), value);
	}
	if (!normalized) return undefined;
	for (const name of names) {
		const hit = normalized.get(normalizeKey(name));
		if (hit !== undefined) return hit;
	}
	return undefined;
}

function readString(params: Params, ...names: readonly string[]): string | undefined {
	const value = readParam(params, ...names);
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

const BOOL_WORDS: Readonly<Record<string, boolean>> = {
	true: true,
	"1": true,
	yes: true,
	on: true,
	false: false,
	"0": false,
	no: false,
	off: false,
};
const FALSY_TIMESTAMP_WORDS = ["", "false", "0", "no", "none", "off"];

function readBooleanOption(params: Params, ...names: readonly string[]): boolean | undefined {
	const value = readParam(params, ...names);
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
	if (typeof value === "string")
		return Object.hasOwn(BOOL_WORDS, value.trim().toLowerCase()) ? BOOL_WORDS[value.trim().toLowerCase()] : undefined;
	return undefined;
}

function readNumberOption(params: Params, ...names: readonly string[]): number | undefined {
	const value = readParam(params, ...names);
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value.trim());
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

function parseSpeedOption(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string") return undefined;
	const text = value.trim().toLowerCase();
	const percent = text.match(/^(-?\d+(?:\.\d+)?)\s*%$/);
	if (percent) return Number(percent[1]) / 100;
	const match = text.match(/^(-?\d+(?:\.\d+)?)\s*(?:x|×)?$/);
	return match ? Number(match[1]) : undefined;
}

function parsePitchOption(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string") return undefined;
	const match = value
		.trim()
		.toLowerCase()
		.match(/^([+-]?\d+(?:\.\d+)?)\s*(?:st|semis?|semitones?)?$/);
	return match ? Number(match[1]) : undefined;
}

function parseRateOption(value: unknown, unitPattern: RegExp, kiloUnits: readonly string[]): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
	if (typeof value !== "string") return undefined;
	const match = value.trim().toLowerCase().match(unitPattern);
	const parsed = match ? Number(match[1]) : Number.NaN;
	if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
	return Math.round(kiloUnits.includes(match![2] ?? "") ? parsed * 1000 : parsed);
}

const parseSampleRateOption = (value: unknown): number | undefined =>
	parseRateOption(value, /^(\d+(?:\.\d+)?)\s*(k|khz|hz)?$/, ["k", "khz"]);
const parseBitRateOption = (value: unknown): number | undefined =>
	parseRateOption(value, /^(\d+(?:\.\d+)?)\s*(k|kbps|kb\/s|bps)?$/, ["k", "kbps", "kb/s"]);

const bitRateToBps = (value: number): number => (value >= 1000 ? Math.round(value) : Math.round(value * 1000));
const bitRateToKbps = (value: number): number => (value >= 1000 ? Math.round(value / 1000) : Math.round(value));

function canonicalFormat(value: unknown): SpeechFormatToken | undefined {
	const normalized = normalizeAudioFormat(value);
	if (normalized === "ogg") return "opus";
	if (normalized === "m4a") return "aac";
	if (
		normalized === "mp3" ||
		normalized === "wav" ||
		normalized === "pcm" ||
		normalized === "opus" ||
		normalized === "aac" ||
		normalized === "flac"
	) {
		return normalized;
	}
	return undefined;
}

function formatFromOutputPath(outputPath: string | undefined): SpeechFormatToken | undefined {
	const extension = outputPath ? path.extname(outputPath.replace(/[\\/]+$/, "")) : "";
	return extension ? canonicalFormat(extension.slice(1)) : undefined;
}

function contentTypeForFormat(format: string): string {
	const canonical = canonicalFormat(format);
	return canonical ? SPEECH_FORMAT_MIME_TYPES[canonical] : "application/octet-stream";
}

function parseSeedOption(value: unknown, node?: SchemaNode): { value?: number; adjustment?: string } {
	const raw = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
	if (!Number.isFinite(raw)) return {};
	const bounds = nodeBounds(node);
	const rounded = Math.round(raw);
	const clamped = clampNumber(rounded, bounds.minimum ?? 0, bounds.maximum ?? 2_147_483_647);
	const notes: string[] = [];
	if (rounded !== raw) notes.push(`seed rounded to ${clamped}`);
	if (clamped !== rounded) notes.push(`seed clamped to ${clamped}`);
	return { value: clamped, ...(notes.length > 0 && { adjustment: notes.join("; ") }) };
}

function parseKeyterms(value: unknown): string[] {
	const out: string[] = [];
	const add = (item: unknown): void => {
		if (typeof item !== "string") return;
		const trimmed = item.trim();
		if (trimmed && !out.includes(trimmed)) out.push(trimmed);
	};
	if (Array.isArray(value)) for (const item of value) add(item);
	else add(value);
	return out;
}

interface TimestampsOption {
	requested: boolean;
	granularities: ("word" | "segment")[];
}

function parseTimestampsOption(value: unknown): TimestampsOption {
	if (typeof value === "boolean") {
		return value ? { requested: true, granularities: ["segment", "word"] } : { requested: false, granularities: [] };
	}
	if (typeof value === "string") {
		const text = value.trim().toLowerCase();
		if (FALSY_TIMESTAMP_WORDS.includes(text)) return { requested: false, granularities: [] };
		if (["word", "words", "word_level"].includes(text)) return { requested: true, granularities: ["word"] };
		if (["segment", "segments", "sentence", "chunk"].includes(text))
			return { requested: true, granularities: ["segment"] };
		return { requested: true, granularities: ["segment", "word"] };
	}
	if (!Array.isArray(value)) return { requested: false, granularities: [] };
	const granularities = new Set<"word" | "segment">();
	for (const item of value) {
		if (typeof item !== "string") continue;
		const text = item.trim().toLowerCase();
		if (text.includes("word")) granularities.add("word");
		else if (text.includes("seg") || text.includes("chunk") || text.includes("sentence"))
			granularities.add("segment");
	}
	return { requested: granularities.size > 0, granularities: [...granularities] };
}

function userExtraOf(params: Params): Params {
	const extra: Params = {};
	const rawExtra = readParam(params, "extra");
	if (isRecord(rawExtra)) {
		for (const key in rawExtra) if (rawExtra[key] !== undefined) extra[key] = rawExtra[key];
	}
	for (const key in params) {
		if (params[key] === undefined || KNOWN_KEYS.has(key) || KNOWN_NORMALIZED.has(normalizeKey(key))) continue;
		if (
			key === "style" &&
			typeof params[key] === "string" &&
			!/^[+-]?\d+(?:\.\d+)?$/.test(String(params[key]).trim())
		)
			continue;
		extra[key] = params[key];
	}
	return extra;
}

function nodeDefault(node: SchemaNode | undefined): unknown {
	if (!node) return undefined;
	if (node.default !== undefined) return node.default;
	for (const branch of [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]) {
		const value = nodeDefault(branch);
		if (value !== undefined) return value;
	}
	return undefined;
}

function nodeEnum(node: SchemaNode | undefined): unknown[] | undefined {
	if (!node) return undefined;
	const values: unknown[] = [];
	const visit = (current: SchemaNode | undefined): void => {
		if (!current) return;
		if (Array.isArray(current.enum))
			for (const entry of current.enum) if (entry !== null && !values.includes(entry)) values.push(entry);
		for (const branch of [...(current.anyOf ?? []), ...(current.oneOf ?? []), ...(current.allOf ?? [])])
			visit(branch);
	};
	visit(node);
	return values.length > 0 ? values : undefined;
}

const stringEnum = (node: SchemaNode | undefined): string[] =>
	(nodeEnum(node) ?? []).filter((value): value is string => typeof value === "string");
const numericEnum = (node: SchemaNode | undefined): number[] =>
	(nodeEnum(node) ?? []).filter((value): value is number => typeof value === "number" && Number.isFinite(value));

function nodeBounds(node: SchemaNode | undefined): { minimum?: number; maximum?: number } {
	let minimum: number | undefined;
	let maximum: number | undefined;
	for (const leaf of leaves(node)) {
		if (typeof leaf.minimum === "number")
			minimum = minimum === undefined ? leaf.minimum : Math.max(minimum, leaf.minimum);
		if (typeof leaf.maximum === "number")
			maximum = maximum === undefined ? leaf.maximum : Math.min(maximum, leaf.maximum);
	}
	return { ...(minimum !== undefined && { minimum }), ...(maximum !== undefined && { maximum }) };
}

function nestedNode(schema: RootSchema, objectKey: string, fieldKey: string): SchemaNode | undefined {
	for (const leaf of leaves(schema.fields[objectKey])) {
		if (leaf.properties?.[fieldKey]) return leaf.properties[fieldKey];
	}
	return undefined;
}

function nestedDefaults(schema: RootSchema, objectKey: string): Record<string, unknown> {
	const merged: Record<string, unknown> = {};
	const defaultValue = nodeDefault(schema.fields[objectKey]);
	if (isRecord(defaultValue)) for (const key in defaultValue) merged[key] = defaultValue[key];
	for (const leaf of leaves(schema.fields[objectKey])) {
		for (const key in leaf.properties ?? {}) {
			const value = nodeDefault(leaf.properties?.[key]);
			if (value !== undefined) merged[key] = value;
		}
	}
	return merged;
}

function clampNumberOption(
	value: number,
	node: SchemaNode | undefined,
	name: string,
	integer = false,
): { value: number; adjustment?: string } {
	const rounded = integer ? Math.round(value) : value;
	const bounds = nodeBounds(node);
	const clamped = clampNumber(rounded, bounds.minimum, bounds.maximum);
	const notes: string[] = [];
	if (integer && rounded !== value) notes.push(`${name} rounded to ${clamped}`);
	if (clamped !== rounded) notes.push(`${name} clamped to ${clamped}`);
	return { value: clamped, ...(notes.length > 0 && { adjustment: notes.join("; ") }) };
}

const LANGUAGE_TABLE = `
af:afrikaans am:amharic ar:arabic as:assamese az:azerbaijani ba:bashkir be:belarusian bg:bulgarian bn:bengali|bangla bo:tibetan br:breton bs:bosnian
ca:catalan cs:czech|ces cy:welsh|cym da:danish de:german|deu|ger|deutsch el:greek|ell en:english|eng es:spanish|spa|castilian et:estonian
eu:basque|eus fa:persian|fas|farsi fi:finnish fo:faroese fr:french|fra|fre gl:galician gu:gujarati ha:hausa haw:hawaiian he:hebrew|heb
hi:hindi hr:croatian ht:haitian creole|haitian hu:hungarian hy:armenian id:indonesian|bahasa is:icelandic it:italian ja:japanese|jpn
jw:javanese ka:georgian kk:kazakh km:khmer|cambodian kn:kannada ko:korean|kor la:latin lb:luxembourgish ln:lingala lo:lao lt:lithuanian lv:latvian
mg:malagasy mi:maori mk:macedonian ml:malayalam mn:mongolian mr:marathi ms:malay|msa mt:maltese my:burmese ne:nepali nl:dutch|nld|dut|flemish
nn:norwegian nynorsk|nynorsk|nno no:norwegian|nor|norwegian bokmal|bokmal|nob|nb oc:occitan pa:punjabi|panjabi pl:polish ps:pashto
pt:portuguese|por|brazilian portuguese ro:romanian ru:russian|rus sa:sanskrit sd:sindhi si:sinhala|sinhalese sk:slovak|slk sl:slovenian|slv
sn:shona so:somali sq:albanian sr:serbian su:sundanese sv:swedish sw:swahili|swa|kiswahili ta:tamil te:telugu tg:tajik th:thai
tk:turkmen tl:tagalog|filipino tr:turkish tt:tatar uk:ukrainian ur:urdu uz:uzbek vi:vietnamese|vie yi:yiddish yo:yoruba
zh:chinese|zho|chi|mandarin|chinese mandarin|cmn|mandarin chinese
`.trim();

const LANGUAGE_BY_NAME = new Map<string, string>();
const LANGUAGE_NAME_BY_CODE = new Map<string, string>();
for (const spec of LANGUAGE_TABLE.split(/\s+/)) {
	const [code, names] = spec.split(":");
	if (!code || !names) continue;
	const [name, ...aliases] = names.split("|");
	const canonical = name ?? code;
	LANGUAGE_NAME_BY_CODE.set(code, canonical);
	LANGUAGE_BY_NAME.set(code, code);
	LANGUAGE_BY_NAME.set(canonical, code);
	for (const alias of aliases) LANGUAGE_BY_NAME.set(alias, code);
}

const REGION_ALIASES: Readonly<Record<string, string>> = {
	"united states": "us",
	usa: "us",
	america: "us",
	american: "us",
	"united kingdom": "gb",
	uk: "gb",
	britain: "gb",
	"great britain": "gb",
	british: "gb",
	china: "cn",
	"mainland china": "cn",
	taiwan: "tw",
	brazil: "br",
	brazilian: "br",
	portugal: "pt",
	mexico: "mx",
	mexican: "mx",
	spain: "es",
	france: "fr",
	germany: "de",
	japan: "jp",
	korea: "kr",
	"south korea": "kr",
	india: "in",
	australia: "au",
	canada: "ca",
	"latin america": "419",
	"hong kong": "hk",
	singapore: "sg",
	italy: "it",
	indonesia: "id",
	turkey: "tr",
	vietnam: "vn",
	thailand: "th",
	russia: "ru",
	ukraine: "ua",
	netherlands: "nl",
	poland: "pl",
	sweden: "se",
	norway: "no",
	denmark: "dk",
	finland: "fi",
	greece: "gr",
	israel: "il",
	"saudi arabia": "sa",
	egypt: "eg",
	"south africa": "za",
	nigeria: "ng",
	kenya: "ke",
	pakistan: "pk",
	bangladesh: "bd",
	philippines: "ph",
	malaysia: "my",
	argentina: "ar",
	chile: "cl",
	colombia: "co",
	peru: "pe",
};
const PREFERRED_REGION: Readonly<Record<string, string>> = {
	en: "us",
	pt: "br",
	es: "es",
	zh: "cn",
	fr: "fr",
	de: "de",
	ja: "jp",
	ko: "kr",
	ar: "eg",
	it: "it",
	ru: "ru",
	hi: "in",
};
const ZONOS_DEFAULT_LANGUAGE: Readonly<Record<string, string>> = {
	en: "en_us",
	pt: "pt_br",
	es: "es_es",
	fr: "fr_fr",
	de: "de_de",
	ja: "ja_jp",
	zh: "cmn",
	it: "it_it",
	ko: "ko_kr",
	ru: "ru_ru",
};

interface ParsedLanguage {
	raw: string;
	auto: boolean;
	code?: string;
	name: string;
	region?: string;
}

function normalizeRegion(value: string): string | undefined {
	const key = value.trim().toLowerCase().replace(/[.]/g, "").replace(/\s+/g, " ");
	if (key === "") return undefined;
	return REGION_ALIASES[key] ?? key;
}

function parseLanguage(raw: string): ParsedLanguage {
	const trimmed = raw.trim();
	let base = trimmed.toLowerCase().replace(/_/g, "-").replace(/\s+/g, " ").trim();
	if (base === "" || ["auto", "automatic", "detect", "auto-detect", "auto detect"].includes(base)) {
		return { raw: trimmed, auto: true, name: "" };
	}
	let region: string | undefined;
	const parenthetical = base.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
	if (parenthetical) {
		base = parenthetical[1]!.trim();
		region = normalizeRegion(parenthetical[2]!);
	}
	const hints: [RegExp, string][] = [
		[/^brazilian /, "br"],
		[/^american /, "us"],
		[/^british /, "gb"],
		[/^mexican /, "mx"],
		[/^latin american /, "419"],
		[/^taiwanese /, "tw"],
		[/mandarin$/, "cn"],
	];
	for (const [pattern, hint] of hints) if (pattern.test(base) && !region) region = hint;
	if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(base)) {
		const parts = base.split("-");
		const first = parts[0]!;
		if (parts.length > 1 && !region) region = normalizeRegion(parts.slice(1).join("-"));
		let code = LANGUAGE_NAME_BY_CODE.has(first) ? first : LANGUAGE_BY_NAME.get(first);
		if (code === undefined && (first === "cmn" || first === "yue")) code = "zh";
		if (code !== undefined) {
			return {
				raw: trimmed,
				auto: false,
				code,
				name: LANGUAGE_NAME_BY_CODE.get(code) ?? base,
				...(region && { region }),
			};
		}
		return {
			raw: trimmed,
			auto: false,
			...(first.length === 2 && { code: first }),
			name: first,
			...(region && { region }),
		};
	}
	const nameKey = base.replace(/[^a-z0-9]+/g, " ").trim();
	const code = LANGUAGE_BY_NAME.get(nameKey);
	return {
		raw: trimmed,
		auto: false,
		...(code && { code }),
		name: code ? (LANGUAGE_NAME_BY_CODE.get(code) ?? nameKey) : nameKey,
		...(region && { region }),
	};
}

interface LanguageResolution {
	value?: unknown;
	adjustment?: string;
}

function chooseLanguageEnum(
	enumValues: readonly string[],
	parsed: ParsedLanguage,
	allowAuto: boolean,
): LanguageResolution {
	if (parsed.auto) {
		if (allowAuto) {
			const auto = enumValues.find(value => value.trim().toLowerCase() === "auto");
			if (auto)
				return auto.toLowerCase() === parsed.raw.toLowerCase()
					? { value: auto }
					: { value: auto, adjustment: `language '${parsed.raw}' -> '${auto}'` };
		}
		return { adjustment: `language '${parsed.raw}' is not supported by this model; using its default` };
	}
	let best: { value: string; score: number } | undefined;
	for (const value of enumValues) {
		const candidate = parseLanguage(value);
		if (candidate.auto) continue;
		let score = 0;
		if (value.trim().toLowerCase() === parsed.raw.trim().toLowerCase()) score += 1000;
		if (parsed.code && candidate.code === parsed.code) score += 100;
		if (parsed.name && candidate.name && parsed.name === candidate.name) score += 80;
		else if (
			(parsed.name && candidate.name && candidate.name.startsWith(`${parsed.name} `)) ||
			(candidate.name && parsed.name.startsWith(`${candidate.name} `))
		) {
			score += 40;
		}
		if (parsed.code && candidate.code && parsed.code !== candidate.code) score -= 200;
		if (parsed.region) {
			if (candidate.region === parsed.region) score += 50;
			else if (candidate.region) score -= 20;
			else score += 5;
		} else {
			const preferred = PREFERRED_REGION[parsed.code ?? ""];
			if (preferred && candidate.region === preferred) score += 15;
			else if (preferred && candidate.region && candidate.region !== preferred) score -= 5;
		}
		if (score > 0 && (!best || score > best.score)) best = { value, score };
	}
	if (!best) return { adjustment: `language '${parsed.raw}' is not supported by this model; dropped` };
	const changed = best.value.trim().toLowerCase() !== parsed.raw.trim().toLowerCase();
	return { value: best.value, ...(changed && { adjustment: `language '${parsed.raw}' -> '${best.value}'` }) };
}

function resolveLanguageForField(field: string, node: SchemaNode | undefined, raw: string): LanguageResolution {
	const parsed = parseLanguage(raw);
	const enumValues = stringEnum(node);
	if (enumValues.length > 0) {
		const allowAuto = enumValues.some(value => value.trim().toLowerCase() === "auto");
		return chooseLanguageEnum(enumValues, parsed, allowAuto);
	}
	if (parsed.auto)
		return field === "language_code"
			? {}
			: { adjustment: `language '${raw}' is not supported by this model; using its default` };
	if (!parsed.code) return { adjustment: `language '${raw}' is not recognized; dropped` };
	const defaultValue = nodeDefault(node);
	const value =
		field === "language" && typeof defaultValue === "string" && /^[a-z]{2}_[a-z]{2}$/.test(defaultValue)
			? (ZONOS_DEFAULT_LANGUAGE[parsed.code] ?? `${parsed.code}_${parsed.code}`)
			: parsed.code;
	const changed = value.toLowerCase() !== raw.trim().toLowerCase();
	return { value, ...(changed && { adjustment: `language '${raw}' -> '${value}'` }) };
}

const KOKORO_LANG_BY_LETTER: Readonly<Record<string, string>> = {
	a: "en",
	b: "en",
	e: "es",
	f: "fr",
	h: "hi",
	i: "it",
	j: "ja",
	p: "pt",
	z: "zh",
};
const normalizeVoiceName = (value: string): string =>
	value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();

function stripVoiceConvention(entry: string): string {
	return entry
		.trim()
		.replace(/^[abefhijmpz][fm]_/i, "")
		.replace(/\s*\([a-z-]+\)\s*$/i, "")
		.replace(/(?:_(?:mixed|en|zh|ja|es|id|pt|ko|it|de|fr))+$/i, "")
		.replace(/\s*\[[A-Z]+\](?:\s*\([^)]*\))?$/, "")
		.trim();
}

function voiceEntryLanguage(entry: string): string | undefined {
	const tag = entry.match(/\[([A-Z]{2})\]/);
	if (tag) return tag[1]!.toLowerCase();
	const inworld = entry.match(/\(([a-z]{2,3})\)\s*$/i);
	if (inworld) return inworld[1]!.toLowerCase();
	const kokoro = entry.match(/^([abefhijmpz])[fm]_/i);
	if (kokoro) return KOKORO_LANG_BY_LETTER[kokoro[1]!.toLowerCase()];
	const seed = entry.match(/_((?:mixed_)?(?:en|zh|ja|es|id|pt|ko|it|de|fr)(?:_(?:en|zh|ja|es|id|pt|ko|it|de|fr))*)$/i);
	return seed?.[1]
		?.split("_")
		.find(part => part !== "mixed")
		?.toLowerCase();
}

interface VoiceResolution {
	value: string;
	adjustment?: string;
}

function matchVoice(
	requested: string,
	node: SchemaNode | undefined,
	modelId: string,
	languageCode?: string,
	fallbackOverride?: string,
): VoiceResolution {
	const values = stringEnum(node);
	if (values.length === 0) return { value: requested.trim() };
	const want = requested.trim();
	if (values.includes(want)) return { value: want };
	const ci = values.find(value => value.toLowerCase() === want.toLowerCase());
	if (ci) return { value: ci, adjustment: `voice '${want}' -> '${ci}'` };
	const wantNorm = normalizeVoiceName(want);
	const entries = values.map(value => ({
		value,
		base: normalizeVoiceName(stripVoiceConvention(value)),
		lang: voiceEntryLanguage(value),
	}));
	const pick = (candidates: typeof entries): (typeof entries)[number] | undefined => {
		if (candidates.length === 0) return undefined;
		if (languageCode) {
			const byLanguage = candidates.find(candidate => candidate.lang === languageCode);
			if (byLanguage) return byLanguage;
		}
		return candidates.length === 1 ? candidates[0] : undefined;
	};
	const exact = entries.filter(entry => entry.base === wantNorm);
	if (exact.length > 0) {
		const chosen = pick(exact) ?? exact[0]!;
		return { value: chosen.value, adjustment: `voice '${want}' -> '${chosen.value}'` };
	}
	const prefix = entries.filter(entry => entry.base.startsWith(wantNorm) || wantNorm.startsWith(entry.base));
	const prefixed = pick(prefix);
	if (prefixed) return { value: prefixed.value, adjustment: `voice '${want}' -> '${prefixed.value}'` };
	const substring = entries.filter(entry => entry.base.includes(wantNorm));
	const contained = pick(substring);
	if (contained) return { value: contained.value, adjustment: `voice '${want}' -> '${contained.value}'` };
	const fallback =
		fallbackOverride && values.includes(fallbackOverride)
			? fallbackOverride
			: typeof nodeDefault(node) === "string" && values.includes(String(nodeDefault(node)))
				? String(nodeDefault(node))
				: values[0]!;
	return { value: fallback, adjustment: `voice '${want}' not available on ${modelId}; using '${fallback}'` };
}

/** Bind dot-path input fields onto a schema, default required enums, heal extras and preserve nullable nulls. */
function finalizeHosted(
	schema: RootSchema,
	modelId: string,
	raw: Record<string, unknown>,
	notes: string[],
	extra: Params,
	fileHints?: readonly string[],
): HealResult {
	for (const key of schema.required) {
		if (raw[key] !== undefined || extra[key] !== undefined) continue;
		const node = schema.fields[key];
		if (!node || nodeDefault(node) !== undefined) continue;
		const values = stringEnum(node);
		if (values.length === 0) continue;
		raw[key] = values[0];
		notes.push(`required '${key}' defaulted to '${values[0]}' for ${modelId}`);
	}
	const params: Params = {};
	const bindings: FieldBinding<Params>[] = [];
	let index = 0;
	for (const key in raw) {
		if (raw[key] === undefined) continue;
		const param = `bound_${index++}`;
		params[param] = raw[key];
		bindings.push({ param, paths: [key] });
	}
	const healed = bindForm(schema, params, bindings, extra);
	const input: Record<string, unknown> = { ...healed.input };
	for (const key in raw) {
		if (raw[key] !== null || key in input) continue;
		const node = schema.fields[key];
		if (node && isNullable(node)) input[key] = null;
	}
	for (const hint of fileHints ?? []) healed.fileFields.set(hint, "strict");
	return { ...healed, input, adjustments: [...notes, ...healed.adjustments] };
}

function applyLanguageField(
	schema: RootSchema,
	field: string,
	raw: Record<string, unknown>,
	language: string,
	notes: string[],
): void {
	const resolved = resolveLanguageForField(field, schema.fields[field], language);
	if (resolved.adjustment) notes.push(resolved.adjustment);
	if (resolved.value !== undefined) raw[field] = resolved.value;
}

function applySeedField(
	raw: Record<string, unknown>,
	seedNode: SchemaNode | undefined,
	seedRaw: unknown,
	modelId: string,
	notes: string[],
): void {
	if (!seedNode) {
		notes.push(`seed not supported by ${modelId}; dropped`);
		return;
	}
	const seed = parseSeedOption(seedRaw, seedNode);
	if (seed.value === undefined) {
		notes.push(`seed '${String(seedRaw)}' is not a number; dropped`);
		return;
	}
	raw.seed = seed.value;
	if (seed.adjustment) notes.push(seed.adjustment);
}

function requiredEnumDefault(
	schema: RootSchema,
	key: string,
	node: SchemaNode | undefined,
	modelId: string,
): { value: string; note: string } | undefined {
	if (!schema.required.includes(key) || nodeDefault(node) !== undefined) return undefined;
	const values = stringEnum(node);
	if (values.length === 0) return undefined;
	return { value: values[0]!, note: `required '${key}' defaulted to '${values[0]}' for ${modelId}` };
}

const isCompoundFormatNode = (node: SchemaNode | undefined): boolean =>
	stringEnum(node).some(value => /^(?:mp3|wav|pcm|opus|ulaw|alaw)_\d+/i.test(value));

function chooseCompoundFormat(
	node: SchemaNode | undefined,
	options: { requestedFormat?: string; sampleRate?: number; bitRateKbps?: number; model: string },
): { value: string; adjustment?: string } {
	const values = stringEnum(node);
	const defaultValue = typeof nodeDefault(node) === "string" ? String(nodeDefault(node)) : undefined;
	const entries: { value: string; codec: string; sampleRate: number; bitRateKbps?: number }[] = [];
	for (const value of values) {
		const match = value.match(/^(mp3|wav|pcm|opus|ulaw|alaw)_(\d+)(?:_(\d+))?$/i);
		if (match) {
			entries.push({
				value,
				codec: match[1]!.toLowerCase(),
				sampleRate: Number(match[2]),
				...(match[3] !== undefined && { bitRateKbps: Number(match[3]) }),
			});
		}
	}
	if (entries.length === 0) return { value: defaultValue ?? values[0] ?? "" };
	const defaultEntry = entries.find(entry => entry.value === defaultValue);
	const targetCodec = options.requestedFormat ?? defaultEntry?.codec ?? "mp3";
	let candidates = entries.filter(entry => entry.codec === targetCodec);
	let codecFallback = false;
	if (candidates.length === 0) {
		codecFallback = options.requestedFormat !== undefined;
		const defaultCodec = defaultEntry?.codec ?? "mp3";
		candidates = entries.filter(entry => entry.codec === defaultCodec);
		if (candidates.length === 0) candidates = entries;
	}
	let chosen = candidates[0]!;
	let bestScore = Number.NEGATIVE_INFINITY;
	for (const entry of candidates) {
		let score = 0;
		if (options.sampleRate !== undefined && entry.sampleRate === options.sampleRate) score += 5;
		if (options.bitRateKbps !== undefined && entry.bitRateKbps === options.bitRateKbps) score += 4;
		if (defaultValue !== undefined && entry.value === defaultValue) score += 2;
		if (entry.value === "pcm_24000") score += 1;
		if (options.bitRateKbps === undefined && entry.bitRateKbps === 128) score += 1;
		if (options.sampleRate === undefined && entry.sampleRate === 44100) score += 1;
		if (score > bestScore) {
			bestScore = score;
			chosen = entry;
		}
	}
	const notes: string[] = [];
	if (codecFallback) {
		notes.push(`format '${options.requestedFormat}' not supported by ${options.model}; using '${chosen.value}'`);
	} else {
		if (options.sampleRate !== undefined && chosen.sampleRate !== options.sampleRate) {
			notes.push(`sampleRate ${options.sampleRate} -> ${chosen.sampleRate} (${chosen.value})`);
		}
		if (options.bitRateKbps !== undefined) {
			if (chosen.bitRateKbps === undefined) notes.push(`bitRate not supported by ${chosen.value}; ignored`);
			else if (chosen.bitRateKbps !== options.bitRateKbps) {
				notes.push(`bitRate ${options.bitRateKbps}k -> ${chosen.bitRateKbps}k (${chosen.value})`);
			}
		}
	}
	return { value: chosen.value, ...(notes.length > 0 && { adjustment: notes.join("; ") }) };
}

function pickEnumFormat(
	allowed: readonly string[],
	requested: string | undefined,
	modelId: string,
	notes: string[],
	defaultValue?: string,
): string | undefined {
	if (requested === undefined || allowed.length === 0) return undefined;
	let chosen = allowed.find(value => value.toLowerCase() === requested.toLowerCase());
	if (!chosen && (requested === "opus" || requested === "ogg")) {
		chosen = allowed.find(value => value.toLowerCase() === "ogg_opus" || value.toLowerCase() === "opus");
	}
	if (chosen) {
		if (chosen.toLowerCase() !== requested.toLowerCase()) notes.push(`format '${requested}' -> '${chosen}'`);
		return chosen;
	}
	const fallback = defaultValue !== undefined && allowed.includes(defaultValue) ? defaultValue : allowed[0]!;
	notes.push(`format '${requested}' not supported by ${modelId}; using '${fallback}'`);
	return fallback;
}

function noteDroppedKnobs(opts: CommonOptions, modelId: string, notes: string[], supported: readonly string[]): void {
	const keep = (key: string): boolean => supported.includes(key);
	if (opts.speed !== undefined && !keep("speed")) notes.push(`speed not supported by ${modelId}; dropped`);
	if (opts.pitch !== undefined && !keep("pitch")) notes.push(`pitch not supported by ${modelId}; dropped`);
	if (opts.volume !== undefined && !keep("volume")) notes.push(`volume not supported by ${modelId}; dropped`);
	if (opts.emotion !== undefined && !keep("emotion"))
		notes.push(`emotion '${opts.emotion}' not supported by ${modelId}; dropped`);
	if (opts.instructions !== undefined && !keep("instructions"))
		notes.push(`instructions not supported by ${modelId}; dropped`);
	if (opts.referenceText !== undefined && !keep("referenceText"))
		notes.push(`referenceText not supported by ${modelId}; dropped`);
	if (opts.format !== undefined && !keep("format"))
		notes.push(`format '${opts.format}' not supported by ${modelId}; using the model's default`);
	if (opts.sampleRate !== undefined && !keep("sampleRate"))
		notes.push(`sampleRate not supported by ${modelId}; dropped`);
	if (opts.bitRate !== undefined && !keep("bitRate")) notes.push(`bitRate not supported by ${modelId}; dropped`);
	if (opts.seedRaw !== undefined && !keep("seedRaw")) notes.push(`seed not supported by ${modelId}; dropped`);
	if (opts.timestampsRaw !== undefined && !keep("timestampsRaw"))
		notes.push(`timestamps not supported by ${modelId}; dropped`);
}

interface CommonOptions {
	voice?: string;
	language?: string;
	speed?: number;
	pitch?: number;
	volume?: number;
	emotion?: string;
	instructions?: string;
	referenceAudio?: string;
	referenceText?: string;
	format?: SpeechFormatToken;
	formatGiven: boolean;
	sampleRate?: number;
	bitRate?: number;
	seedRaw?: unknown;
	timestampsRaw?: unknown;
	extra: Params;
}

function parseCommonOptions(params: Params, outputPath: string | undefined): CommonOptions {
	let instructions = readString(params, ...INSTRUCTION_ALIASES);
	const style = readParam(params, "style");
	if (
		instructions === undefined &&
		typeof style === "string" &&
		style.trim() !== "" &&
		!/^[+-]?\d+(?:\.\d+)?$/.test(style.trim())
	) {
		instructions = style.trim();
	}
	const explicitFormat = canonicalFormat(readParam(params, ...FORMAT_ALIASES));
	const format = explicitFormat ?? formatFromOutputPath(outputPath);
	const voice = readString(params, ...VOICE_ALIASES) ?? readString(params, "speaker");
	const language = readString(params, ...LANGUAGE_ALIASES);
	const speed = parseSpeedOption(readParam(params, ...SPEED_ALIASES));
	const pitch = parsePitchOption(readParam(params, ...PITCH_ALIASES));
	const volume = readNumberOption(params, ...VOLUME_ALIASES);
	const emotion = readString(params, "emotion");
	const referenceAudio = unwrapFileInput(readParam(params, ...REFERENCE_AUDIO_ALIASES));
	const referenceText = readString(params, ...REFERENCE_TEXT_ALIASES);
	const sampleRate = parseSampleRateOption(readParam(params, ...SAMPLE_RATE_ALIASES));
	const bitRate = parseBitRateOption(readParam(params, ...BIT_RATE_ALIASES));
	const seedRaw = readParam(params, ...SEED_ALIASES);
	const timestampsRaw = readParam(params, ...TIMESTAMPS_ALIASES);
	return {
		...(voice !== undefined && { voice }),
		...(language !== undefined && { language }),
		...(speed !== undefined && { speed }),
		...(pitch !== undefined && { pitch }),
		...(volume !== undefined && { volume }),
		...(emotion !== undefined && { emotion }),
		...(instructions !== undefined && { instructions }),
		...(referenceAudio !== undefined && { referenceAudio }),
		...(referenceText !== undefined && { referenceText }),
		...(format !== undefined && { format }),
		formatGiven: explicitFormat !== undefined,
		...(sampleRate !== undefined && { sampleRate }),
		...(bitRate !== undefined && { bitRate }),
		...(seedRaw !== undefined && { seedRaw }),
		...(timestampsRaw !== undefined && { timestampsRaw }),
		extra: userExtraOf(params),
	};
}

interface MaterializedFile {
	value: string;
	cleanup?: () => Promise<void>;
}

function dataUriBytes(uri: string): { bytes: Uint8Array; mimeType?: string } {
	const match = uri.match(/^data:([^;,]*)(;base64)?,(.*)$/s);
	if (!match) throw new ToolError("Invalid data URI input.");
	if (!match[2]) throw new ToolError("Audio data URIs must be base64-encoded (data:<mime>;base64,<data>).");
	let bytes: Uint8Array;
	try {
		bytes = Uint8Array.fromBase64(match[3] ?? "");
	} catch {
		throw new ToolError("Invalid base64 payload in data URI.");
	}
	const mimeType = match[1] ? match[1].toLowerCase() : undefined;
	return { bytes, ...(mimeType && { mimeType }) };
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
	"audio/mpeg": ".mp3",
	"audio/mp3": ".mp3",
	"audio/wav": ".wav",
	"audio/x-wav": ".wav",
	"audio/ogg": ".ogg",
	"audio/opus": ".opus",
	"audio/flac": ".flac",
	"audio/x-flac": ".flac",
	"audio/mp4": ".m4a",
	"audio/x-m4a": ".m4a",
	"audio/aac": ".aac",
	"audio/webm": ".weba",
	"application/octet-stream": ".bin",
};

async function materializeHostedFile(value: string, cwd: string): Promise<MaterializedFile> {
	if (/^https?:\/\//i.test(value)) return { value };
	if (/^data:/i.test(value)) {
		const { bytes, mimeType } = dataUriBytes(value);
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-media-speech-"));
		const file = path.join(dir, `input${(mimeType && MIME_EXTENSIONS[mimeType]) || ".bin"}`);
		await Bun.write(file, bytes);
		return { value: file, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
	}
	const resolved = await resolveReadPath(value, cwd);
	const stat = await fs.stat(resolved).catch(() => undefined);
	if (!stat) throw new ToolError(`Input file not found: ${value}`);
	if (!stat.isFile()) throw new ToolError(`Input path is not a regular file: ${value}`);
	if (stat.size > MAX_UPLOAD_BYTES) throw new ToolError(`Input file is over 512 MiB: ${value}`);
	return { value: resolved };
}

async function cleanupMaterialized(files: readonly MaterializedFile[]): Promise<void> {
	for (const file of files) {
		if (!file.cleanup) continue;
		try {
			await file.cleanup();
		} catch {}
	}
}

/** The input field through which a model clones the voice of `referenceAudio`; undefined when it cannot. */
function cloneField({ id, parsed: { fields } }: ModelSchemaEntry): string | undefined {
	const modelId = normalizeHostedModelId(id);
	if (Object.hasOwn(VOICE_DESIGN_MODELS, modelId)) return undefined;
	if (modelId === CHATTERBOX_MULTILINGUAL) return "voice";
	if (fields[EMBEDDING_FIELD] !== undefined) return EMBEDDING_FIELD;
	if (fields.speakers !== undefined && fields.script !== undefined) return "speakers";
	return REFERENCE_FIELDS.find(key => fields[key] !== undefined);
}

function buildHostedSpeak(
	entry: ModelSchemaEntry,
	text: string,
	opts: CommonOptions,
	materializedReference?: string,
): HealResult {
	const modelId = normalizeHostedModelId(entry.id);
	const schema = entry.parsed;
	const fields = schema.fields;
	const raw: Record<string, unknown> = {};
	const notes: string[] = [];
	const fileHints: string[] = [];
	const referenceAudio = materializedReference ?? opts.referenceAudio;
	const has = (key: string): boolean => fields[key] !== undefined;
	const drop = (what: string, value?: string): void => {
		notes.push(
			value === undefined
				? `${what} not supported by ${modelId}; dropped`
				: `${what} '${value}' not supported by ${modelId}; dropped`,
		);
	};
	const isMinimax = has("voice_setting") && has("audio_setting");
	const isChatterboxMulti = modelId === CHATTERBOX_MULTILINGUAL;
	const isVoiceDesign = Object.hasOwn(VOICE_DESIGN_MODELS, modelId);
	const isDialogueInputs = has("inputs");
	const isVibevoiceMulti = has("speakers") && has("script");
	const textField = ["text", "gen_text", "preview_text", "script", "prompt", "inputs"].find(has);
	if (!textField) throw new ToolError(`${modelId} has no text input field.`);
	const languageCode = opts.language !== undefined ? parseLanguage(opts.language).code : undefined;

	if (isVoiceDesign) {
		let description = opts.instructions;
		if (description === undefined && opts.voice !== undefined) {
			description = opts.voice;
			notes.push(`voice '${opts.voice}' used as the voice description`);
		} else if (description !== undefined && opts.voice !== undefined) {
			drop("voice", opts.voice);
		}
		if (description === undefined) {
			throw new ToolError(
				`${modelId} designs a voice from a text description; pass instructions describing the voice.`,
			);
		}
		raw.prompt = description;
		if (textField !== "prompt") raw[textField] = text;
		if (opts.language !== undefined) {
			if (has("language")) applyLanguageField(schema, "language", raw, opts.language, notes);
			else drop("language", opts.language);
		}
		if (referenceAudio !== undefined) drop("referenceAudio");
		noteDroppedKnobs(opts, modelId, notes, ["instructions"]);
		return finalizeHosted(schema, modelId, raw, notes, opts.extra, fileHints);
	}

	if (!isDialogueInputs) raw[textField] = text;
	const referenceField = cloneField(entry);
	const requiresReference = REFERENCE_FIELDS.some(key => schema.required.includes(key));
	if (referenceAudio !== undefined) {
		if (referenceField === undefined) {
			throw new ToolError(
				`${modelId} does not accept referenceAudio (zero-shot voice cloning). Use fal/chatterbox/text-to-speech, fal/f5-tts, or fal/zonos2, or omit referenceAudio.`,
			);
		}
		if (referenceField === EMBEDDING_FIELD && !EMBEDDING_FILE.test(opts.referenceAudio ?? referenceAudio)) {
			throw new ToolError(
				`${modelId} takes a .safetensors speaker embedding as referenceAudio, not audio. Run fal/qwen-3-tts/clone-voice/1.7b via media.job.run, or use a one-step cloning model such as fal/chatterbox/text-to-speech or fal/f5-tts.`,
			);
		}
		// The speakers array is built with the voices below.
		if (referenceField !== "speakers") raw[referenceField] = referenceAudio;
		if (isChatterboxMulti) fileHints.push("voice");
	} else if (requiresReference) {
		throw new ToolError(
			`${modelId} needs referenceAudio (a voice sample audio file or https URL) for zero-shot cloning.`,
		);
	}
	if (opts.referenceText !== undefined) {
		if (has("ref_text")) raw.ref_text = opts.referenceText;
		else if (has("reference_text")) raw.reference_text = opts.referenceText;
		else drop("referenceText");
	}

	const setEnumVoice = (key: string, make: () => VoiceResolution): void => {
		const resolved = make();
		raw[key] = resolved.value;
		if (resolved.adjustment) notes.push(resolved.adjustment);
	};

	if (isChatterboxMulti) {
		const langEnum = stringEnum(fields.custom_audio_language);
		const chatLang = (value: string): string | undefined => {
			const parsed = parseLanguage(value);
			if (langEnum.length === 0) return parsed.auto ? undefined : parsed.name.toLowerCase().replace(/\s+/g, "-");
			const resolved = chooseLanguageEnum(langEnum, parsed, false);
			if (resolved.adjustment && resolved.value !== undefined) notes.push(resolved.adjustment);
			return resolved.value !== undefined ? String(resolved.value) : undefined;
		};
		if (opts.voice !== undefined) {
			if (referenceAudio !== undefined) {
				notes.push(`voice '${opts.voice}' ignored: voice is the reference audio on ${modelId}`);
			} else {
				const lang = chatLang(opts.voice);
				if (lang !== undefined) {
					raw.voice = lang;
					notes.push(`voice '${opts.voice}' used as language '${lang}'`);
				} else {
					notes.push(`voice '${opts.voice}' not available on ${modelId}; dropped`);
				}
			}
		}
		if (opts.language !== undefined) {
			if (referenceAudio !== undefined) {
				applyLanguageField(schema, "custom_audio_language", raw, opts.language, notes);
			} else if (raw.voice === undefined && opts.voice === undefined) {
				const lang = chatLang(opts.language);
				if (lang !== undefined) raw.voice = lang;
				else drop("language", opts.language);
			}
		}
	} else if (isVibevoiceMulti) {
		const presetNode = nonNullLeaves(fields.speakers)[0]?.items?.properties?.preset;
		const presets = stringEnum(presetNode);
		if (referenceAudio !== undefined) {
			raw.speakers = [{ audio_url: referenceAudio }];
			if (opts.voice !== undefined)
				notes.push(`voice '${opts.voice}' ignored: referenceAudio sets the speaker on ${modelId}`);
		} else if (opts.voice !== undefined) {
			const resolved = matchVoice(opts.voice, presetNode, modelId, languageCode, presets[0]);
			if (resolved.adjustment) notes.push(resolved.adjustment);
			raw.speakers = [{ preset: resolved.value }];
		} else {
			const preset =
				presets.find(value => (languageCode ? voiceEntryLanguage(value) === languageCode : true)) ??
				(typeof nodeDefault(presetNode) === "string" ? String(nodeDefault(presetNode)) : presets[0]) ??
				"Alice [EN]";
			raw.speakers = [{ preset }];
			notes.push(`required 'speakers' defaulted to '${preset}' for ${modelId}`);
		}
	} else if (has("voice")) {
		const node = fields.voice;
		if (opts.voice !== undefined) {
			setEnumVoice("voice", () => matchVoice(opts.voice!, node, modelId, languageCode));
		} else {
			const fallback = requiredEnumDefault(schema, "voice", node, modelId);
			if (fallback) {
				raw.voice = fallback.value;
				notes.push(fallback.note);
			}
		}
	} else if (has("speaker")) {
		const node = fields.speaker;
		if (opts.voice !== undefined) {
			setEnumVoice("speaker", () => matchVoice(opts.voice!, node, modelId, languageCode));
		} else {
			const fallback = requiredEnumDefault(schema, "speaker", node, modelId);
			if (fallback) {
				raw.speaker = fallback.value;
				notes.push(fallback.note);
			}
		}
	} else if (has("voice_id")) {
		if (opts.voice !== undefined)
			setEnumVoice("voice_id", () => matchVoice(opts.voice!, fields.voice_id, modelId, languageCode));
	} else if (!isDialogueInputs && !isMinimax && opts.voice !== undefined) {
		drop("voice", opts.voice);
	}

	if (isDialogueInputs) {
		const voice = opts.voice ?? "Rachel";
		if (opts.voice === undefined) notes.push(`voice defaulted to 'Rachel' for ${modelId}`);
		raw.inputs = [{ text, voice }];
	}

	let emotionHandled = false;
	let instructionsUsed = false;
	const styleField = has("style_instructions")
		? "style_instructions"
		: has("voice_instruction")
			? "voice_instruction"
			: undefined;
	if (styleField) {
		if (opts.instructions !== undefined && opts.emotion !== undefined) {
			raw[styleField] = `${opts.instructions}; emotion: ${opts.emotion}`;
			notes.push(`emotion '${opts.emotion}' folded into ${styleField}`);
			instructionsUsed = true;
			emotionHandled = true;
		} else if (opts.instructions !== undefined) {
			raw[styleField] = opts.instructions;
			instructionsUsed = true;
		} else if (opts.emotion !== undefined) {
			raw[styleField] = `Emotion: ${opts.emotion}`;
			notes.push(`emotion '${opts.emotion}' folded into ${styleField}`);
			instructionsUsed = true;
			emotionHandled = true;
		}
	} else if (has("emotion_prompt") && has("should_use_prompt_for_emotion")) {
		if (opts.instructions !== undefined || opts.emotion !== undefined) {
			raw.emotion_prompt =
				opts.instructions !== undefined && opts.emotion !== undefined
					? `${opts.instructions}; emotion: ${opts.emotion}`
					: (opts.instructions ?? opts.emotion);
			if (opts.instructions !== undefined && opts.emotion !== undefined) {
				notes.push(`emotion '${opts.emotion}' folded into emotion_prompt`);
			}
			raw.should_use_prompt_for_emotion = true;
			instructionsUsed = true;
			emotionHandled = true;
		}
	} else if (has("prompt") && textField !== "prompt" && has("text") && opts.instructions !== undefined) {
		raw.prompt = opts.instructions;
		instructionsUsed = true;
	}
	if (opts.instructions !== undefined && !instructionsUsed) drop("instructions", opts.instructions);

	if (!isChatterboxMulti) {
		const languageField = has("language_code")
			? "language_code"
			: has("language")
				? "language"
				: has("language_boost")
					? "language_boost"
					: has("custom_audio_language")
						? "custom_audio_language"
						: undefined;
		if (languageField && opts.language !== undefined) {
			applyLanguageField(schema, languageField, raw, opts.language, notes);
		} else if (!languageField && opts.language !== undefined) {
			drop("language", opts.language);
		}
	}

	if (isMinimax) {
		const voiceSetting = nestedDefaults(schema, "voice_setting");
		if (opts.voice !== undefined) voiceSetting.voice_id = opts.voice;
		if (opts.speed !== undefined) {
			const healed = clampNumberOption(opts.speed, nestedNode(schema, "voice_setting", "speed"), "speed");
			voiceSetting.speed = healed.value;
			if (healed.adjustment) notes.push(healed.adjustment);
		}
		if (opts.pitch !== undefined) {
			const healed = clampNumberOption(opts.pitch, nestedNode(schema, "voice_setting", "pitch"), "pitch", true);
			voiceSetting.pitch = healed.value;
			if (healed.adjustment) notes.push(healed.adjustment);
		}
		if (opts.volume !== undefined) {
			const healed = clampNumberOption(opts.volume, nestedNode(schema, "voice_setting", "vol"), "volume");
			voiceSetting.vol = healed.value;
			if (healed.adjustment) notes.push(healed.adjustment);
		}
		if (opts.emotion !== undefined) {
			const allowed = stringEnum(nestedNode(schema, "voice_setting", "emotion"));
			const matched = allowed.find(value => value.toLowerCase() === opts.emotion!.toLowerCase());
			if (matched) {
				voiceSetting.emotion = matched;
				if (matched !== opts.emotion) notes.push(`emotion '${opts.emotion}' -> '${matched}'`);
			} else {
				drop("emotion", opts.emotion);
			}
			emotionHandled = true;
		}
		raw.voice_setting = voiceSetting;
	} else {
		if (opts.speed !== undefined) {
			const field = has("speed") ? "speed" : has("voice_speed") ? "voice_speed" : undefined;
			if (field) {
				const healed = clampNumberOption(opts.speed, fields[field], "speed");
				raw[field] = healed.value;
				if (healed.adjustment) notes.push(healed.adjustment);
			} else {
				drop("speed");
			}
		}
		if (opts.pitch !== undefined) {
			if (has("pitch")) {
				const healed = clampNumberOption(opts.pitch, fields.pitch, "pitch", true);
				raw.pitch = healed.value;
				if (healed.adjustment) notes.push(healed.adjustment);
			} else drop("pitch");
		}
		if (opts.volume !== undefined) {
			if (has("volume")) {
				const healed = clampNumberOption(opts.volume, fields.volume, "volume");
				raw.volume = healed.value;
				if (healed.adjustment) notes.push(healed.adjustment);
			} else drop("volume");
		}
		if (opts.emotion !== undefined && !emotionHandled) drop("emotion", opts.emotion);
	}

	if (isMinimax) {
		raw.output_format = "url";
		const audioSetting = nestedDefaults(schema, "audio_setting");
		const allowedFormats = stringEnum(nestedNode(schema, "audio_setting", "format"));
		if (opts.format !== undefined) {
			const chosen =
				allowedFormats.length === 0 || allowedFormats.includes(opts.format)
					? opts.format
					: allowedFormats.includes("mp3")
						? "mp3"
						: allowedFormats[0]!;
			if (chosen !== opts.format)
				notes.push(`format '${opts.format}' not supported by ${modelId}; using '${chosen}'`);
			audioSetting.format = chosen;
		}
		if (opts.sampleRate !== undefined) {
			const allowed = numericEnum(nestedNode(schema, "audio_setting", "sample_rate"));
			const snapped =
				allowed.length > 0 ? (snapToNumericEnum(opts.sampleRate, allowed) ?? opts.sampleRate) : opts.sampleRate;
			audioSetting.sample_rate = snapped;
			if (snapped !== opts.sampleRate) notes.push(`sampleRate ${opts.sampleRate} -> ${snapped} (${modelId})`);
		}
		if (opts.bitRate !== undefined) {
			const allowed = numericEnum(nestedNode(schema, "audio_setting", "bitrate"));
			const bps = bitRateToBps(opts.bitRate);
			const snapped = allowed.length > 0 ? (snapToNumericEnum(bps, allowed) ?? bps) : bps;
			audioSetting.bitrate = snapped;
			if (snapped !== bps) notes.push(`bitRate ${bps} -> ${snapped} bps (${modelId})`);
		}
		raw.audio_setting = audioSetting;
	} else if (isCompoundFormatNode(fields.output_format)) {
		const choice = chooseCompoundFormat(fields.output_format, {
			...(opts.format !== undefined && { requestedFormat: opts.format }),
			...(opts.sampleRate !== undefined && { sampleRate: opts.sampleRate }),
			...(opts.bitRate !== undefined && { bitRateKbps: bitRateToKbps(opts.bitRate) }),
			model: modelId,
		});
		if (choice.value) raw.output_format = choice.value;
		if (choice.adjustment) notes.push(choice.adjustment);
	} else {
		if (has("output_format")) {
			const allowed = stringEnum(fields.output_format);
			const defaultFormat =
				typeof nodeDefault(fields.output_format) === "string"
					? String(nodeDefault(fields.output_format))
					: undefined;
			const chosen = pickEnumFormat(allowed, opts.format, modelId, notes, defaultFormat);
			if (chosen) raw.output_format = chosen;
		} else if (opts.format !== undefined) {
			notes.push(`format '${opts.format}' not supported by ${modelId}; using the model's default`);
		}
		if (opts.sampleRate !== undefined) {
			const field = has("sample_rate") ? "sample_rate" : has("sample_rate_hertz") ? "sample_rate_hertz" : undefined;
			if (field) {
				const allowed = numericEnum(fields[field]);
				const snapped =
					allowed.length > 0 ? (snapToNumericEnum(opts.sampleRate, allowed) ?? opts.sampleRate) : opts.sampleRate;
				raw[field] = snapped;
				if (snapped !== opts.sampleRate) notes.push(`sampleRate ${opts.sampleRate} -> ${snapped} (${modelId})`);
			} else {
				drop("sampleRate");
			}
		}
		if (opts.bitRate !== undefined) drop("bitRate");
	}

	if (opts.timestampsRaw !== undefined) {
		const parsed = parseTimestampsOption(opts.timestampsRaw);
		const flag =
			typeof opts.timestampsRaw === "boolean"
				? opts.timestampsRaw
				: typeof opts.timestampsRaw === "string"
					? !["", "false", "0", "no", "none", "off"].includes(opts.timestampsRaw.trim().toLowerCase())
					: parsed.requested;
		if (has("timestamps")) raw.timestamps = flag;
		else if (flag) drop("timestamps");
	}
	if (opts.seedRaw !== undefined) applySeedField(raw, fields.seed, opts.seedRaw, modelId, notes);
	return finalizeHosted(schema, modelId, raw, notes, opts.extra, fileHints);
}

interface DialogueTurn {
	text: string;
	voice?: string;
	speaker?: string;
	referenceAudio?: string;
}

interface DialogueOptions extends CommonOptions {
	turns: DialogueTurn[];
}

function parseDialogueScript(script: string): DialogueTurn[] {
	const turns: DialogueTurn[] = [];
	for (const rawLine of script.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "") continue;
		const match = line.match(/^([^:\n]{1,40}):\s*(.+)$/);
		if (match && match[2]!.trim() !== "") turns.push({ speaker: match[1]!.trim(), text: match[2]!.trim() });
		else if (turns.length > 0) turns[turns.length - 1]!.text = `${turns[turns.length - 1]!.text} ${line}`;
		else turns.push({ text: line });
	}
	if (turns.length === 0) throw new ToolError("Dialogue needs at least one non-empty turn.");
	return turns;
}

function parseDialogueTurns(params: Params): DialogueTurn[] {
	const rawTurns = readParam(params, "turns", "script", "messages", "dialogue");
	let turns: DialogueTurn[];
	if (typeof rawTurns === "string") {
		turns = parseDialogueScript(rawTurns);
	} else if (Array.isArray(rawTurns)) {
		turns = [];
		for (const item of rawTurns) {
			if (typeof item === "string") {
				if (item.trim() !== "") turns.push({ text: item.trim() });
				continue;
			}
			if (!isRecord(item)) continue;
			const text = typeof item.text === "string" ? item.text : "";
			if (text.trim() === "") throw new ToolError("Every dialogue turn needs non-empty text.");
			const voice = readString(item, ...VOICE_ALIASES);
			const speaker = readString(item, "speaker", "speakerId", "speaker_id", "name");
			const referenceAudio = unwrapFileInput(readParam(item, ...REFERENCE_AUDIO_ALIASES));
			turns.push({
				text,
				...(voice !== undefined && { voice }),
				...(speaker !== undefined && { speaker }),
				...(referenceAudio !== undefined && { referenceAudio }),
			});
		}
	} else {
		throw new ToolError(
			"Dialogue needs turns: an array of { text, voice?, speaker?, referenceAudio? } or a 'Name: line' script.",
		);
	}
	if (turns.length === 0) throw new ToolError("Dialogue needs at least one non-empty turn.");

	const rawSpeakers = readParam(params, "speakers");
	if (isRecord(rawSpeakers)) {
		const speakerMap = new Map<string, { voice?: string; referenceAudio?: string }>();
		for (const name in rawSpeakers) {
			const entry = rawSpeakers[name];
			if (typeof entry === "string" && entry.trim() !== "") {
				speakerMap.set(normalizeKey(name), { voice: entry.trim() });
			} else if (isRecord(entry)) {
				const voice = readString(entry, ...VOICE_ALIASES);
				const referenceAudio = unwrapFileInput(readParam(entry, ...REFERENCE_AUDIO_ALIASES));
				speakerMap.set(normalizeKey(name), {
					...(voice !== undefined && { voice }),
					...(referenceAudio !== undefined && { referenceAudio }),
				});
			}
		}
		for (const turn of turns) {
			const entry = turn.speaker ? speakerMap.get(normalizeKey(turn.speaker)) : undefined;
			if (!entry) continue;
			if (turn.voice === undefined && entry.voice !== undefined) turn.voice = entry.voice;
			if (turn.referenceAudio === undefined && entry.referenceAudio !== undefined)
				turn.referenceAudio = entry.referenceAudio;
		}
	}
	return turns;
}

function groupDialogueSpeakers(turns: readonly DialogueTurn[]): {
	labels: string[];
	order: string[];
	info: Map<string, { voice?: string; referenceAudio?: string }>;
} {
	const labels: string[] = [];
	const order: string[] = [];
	const info = new Map<string, { voice?: string; referenceAudio?: string }>();
	for (let index = 0; index < turns.length; index++) {
		const turn = turns[index]!;
		const label = turn.speaker?.trim() || `Speaker ${index + 1}`;
		labels.push(label);
		const key = normalizeKey(label);
		if (!info.has(key)) {
			order.push(label);
			info.set(key, {});
		}
		const entry = info.get(key)!;
		if (entry.voice === undefined && turn.voice !== undefined) entry.voice = turn.voice;
		if (entry.referenceAudio === undefined && turn.referenceAudio !== undefined)
			entry.referenceAudio = turn.referenceAudio;
	}
	return { labels, order, info };
}

function buildHostedDialogue(entry: ModelSchemaEntry, opts: DialogueOptions): HealResult {
	const modelId = normalizeHostedModelId(entry.id);
	const schema = entry.parsed;
	const fields = schema.fields;
	const raw: Record<string, unknown> = {};
	const notes: string[] = [];
	const has = (key: string): boolean => fields[key] !== undefined;
	const { labels, order, info } = groupDialogueSpeakers(opts.turns);
	const languageCode = opts.language !== undefined ? parseLanguage(opts.language).code : undefined;

	if (has("inputs") && !has("prompt")) {
		raw.inputs = opts.turns.map((turn, index) => {
			let voice = turn.voice;
			if (voice === undefined) {
				voice = DEFAULT_DIALOGUE_VOICES[index % DEFAULT_DIALOGUE_VOICES.length]!;
				notes.push(`voice for turn ${index + 1} defaulted to '${voice}'`);
			}
			return { text: turn.text, voice };
		});
		if (opts.turns.some(turn => turn.referenceAudio !== undefined))
			notes.push(`referenceAudio not supported by ${modelId}; dropped`);
		if (opts.language !== undefined) applyLanguageField(schema, "language_code", raw, opts.language, notes);
		if (opts.seedRaw !== undefined) applySeedField(raw, fields.seed, opts.seedRaw, modelId, notes);
		noteDroppedKnobs(opts, modelId, notes, ["seedRaw"]);
		return finalizeHosted(schema, modelId, raw, notes, opts.extra);
	}

	if (has("script") && has("speaker")) {
		if (order.length > 1) {
			throw new ToolError(
				`${modelId} supports a single speaker at a time; use fal/vibevoice/7b or fal/gemini-tts for multi-speaker dialogue.`,
			);
		}
		const turn = opts.turns[0]!;
		raw.script = opts.turns.map(item => item.text).join(" ");
		const node = fields.speaker;
		const want = turn.voice ?? opts.voice;
		if (want !== undefined) {
			const resolved = matchVoice(want, node, modelId, languageCode);
			raw.speaker = resolved.value;
			if (resolved.adjustment) notes.push(resolved.adjustment);
		} else if (schema.required.includes("speaker") && nodeDefault(node) === undefined) {
			const allowed = stringEnum(node);
			if (allowed.length > 0) {
				raw.speaker = allowed[0];
				notes.push(`required 'speaker' defaulted to '${allowed[0]}' for ${modelId}`);
			}
		}
		if (turn.referenceAudio !== undefined) notes.push(`referenceAudio not supported by ${modelId}; dropped`);
		noteDroppedKnobs(opts, modelId, notes, ["voice"]);
		return finalizeHosted(schema, modelId, raw, notes, opts.extra);
	}

	if (has("script") && has("speakers")) {
		const presetNode = nonNullLeaves(fields.speakers)[0]?.items?.properties?.preset;
		const presets = stringEnum(presetNode);
		const fallbackPreset =
			typeof nodeDefault(presetNode) === "string" ? String(nodeDefault(presetNode)) : "Alice [EN]";
		const usable = DEFAULT_VIBEVOICE_PRESETS.filter(preset => presets.length === 0 || presets.includes(preset));
		const cycle = usable.length > 0 ? usable : presets.length > 0 ? presets : [fallbackPreset];
		raw.script = opts.turns.map((turn, index) => `${labels[index]}: ${turn.text}`).join("\n");
		raw.speakers = order.map((label, index) => {
			const entry = info.get(normalizeKey(label))!;
			if (entry.referenceAudio !== undefined) return { audio_url: entry.referenceAudio };
			const want = entry.voice ?? opts.voice;
			const fallback = cycle[index % cycle.length] ?? fallbackPreset;
			if (want !== undefined) {
				const resolved = matchVoice(want, presetNode, modelId, languageCode, fallback);
				if (resolved.adjustment) notes.push(resolved.adjustment);
				return { preset: resolved.value };
			}
			notes.push(`voice for speaker '${label}' defaulted to '${fallback}'`);
			return { preset: fallback };
		});
		if (opts.language !== undefined) notes.push(`language '${opts.language}' not supported by ${modelId}; dropped`);
		if (opts.seedRaw !== undefined) applySeedField(raw, fields.seed, opts.seedRaw, modelId, notes);
		noteDroppedKnobs(opts, modelId, notes, ["seedRaw"]);
		return finalizeHosted(schema, modelId, raw, notes, opts.extra);
	}

	if (has("prompt") && has("speakers")) {
		const voiceNode = fields.voice ?? nonNullLeaves(fields.speakers)[0]?.items?.properties?.voice;
		const voiceEnum = stringEnum(voiceNode);
		const usable = DEFAULT_GEMINI_VOICES.filter(voice => voiceEnum.length === 0 || voiceEnum.includes(voice));
		const cycle = usable.length > 0 ? usable : voiceEnum.length > 0 ? voiceEnum : DEFAULT_GEMINI_VOICES;
		raw.prompt = opts.turns.map((turn, index) => `${labels[index]}: ${turn.text}`).join("\n");
		raw.speakers = order.map((label, index) => {
			const entry = info.get(normalizeKey(label))!;
			const want = entry.voice ?? opts.voice;
			const fallback = cycle[index % cycle.length]!;
			if (want !== undefined) {
				const resolved = matchVoice(want, voiceNode, modelId, languageCode, fallback);
				if (resolved.adjustment) notes.push(resolved.adjustment);
				return { speaker_id: label, voice: resolved.value };
			}
			notes.push(`voice for speaker '${label}' defaulted to '${fallback}'`);
			return { speaker_id: label, voice: fallback };
		});
		if (opts.turns.some(turn => turn.referenceAudio !== undefined))
			notes.push(`referenceAudio not supported by ${modelId}; dropped`);
		if (opts.language !== undefined) {
			if (has("language_code")) applyLanguageField(schema, "language_code", raw, opts.language, notes);
			else notes.push(`language '${opts.language}' not supported by ${modelId}; dropped`);
		}
		if (opts.instructions !== undefined && has("style_instructions")) raw.style_instructions = opts.instructions;
		if (opts.format !== undefined) {
			if (has("output_format")) {
				const allowed = stringEnum(fields.output_format);
				const defaultFormat =
					typeof nodeDefault(fields.output_format) === "string"
						? String(nodeDefault(fields.output_format))
						: undefined;
				const chosen = pickEnumFormat(allowed, opts.format, modelId, notes, defaultFormat);
				if (chosen) raw.output_format = chosen;
			} else {
				notes.push(`format '${opts.format}' not supported by ${modelId}; using the model's default`);
			}
		}
		noteDroppedKnobs(opts, modelId, notes, ["instructions", "format", "voice"]);
		return finalizeHosted(schema, modelId, raw, notes, opts.extra);
	}
	throw new ToolError(`${modelId} does not support multi-speaker dialogue.`);
}

interface ConvertOptions {
	common: CommonOptions;
	removeNoise?: boolean;
	mode?: string;
}

function buildHostedConvert(
	entry: ModelSchemaEntry,
	audio: string,
	options: ConvertOptions,
	materializedReference?: string,
): HealResult {
	const modelId = normalizeHostedModelId(entry.id);
	const schema = entry.parsed;
	const fields = schema.fields;
	const raw: Record<string, unknown> = {};
	const notes: string[] = [];
	const opts = options.common;
	const referenceAudio = materializedReference ?? opts.referenceAudio;
	const has = (key: string): boolean => fields[key] !== undefined;

	if (modelId === "fal/elevenlabs/voice-changer" || (has("audio_url") && has("voice_changer_mode"))) {
		raw.audio_url = audio;
		if (opts.voice !== undefined) raw.voice = opts.voice;
		if (referenceAudio !== undefined)
			notes.push(`referenceAudio not supported by ${modelId}; use voice or fal/chatterbox/speech-to-speech`);
		if (options.removeNoise !== undefined && has("remove_background_noise"))
			raw.remove_background_noise = options.removeNoise;
		else if (options.removeNoise) notes.push(`removeNoise not supported by ${modelId}; dropped`);
		if (options.mode !== undefined) {
			const lowered = options.mode.toLowerCase();
			const mode =
				lowered === "speech" || lowered === "singing"
					? lowered
					: lowered === "sing"
						? "singing"
						: lowered === "talk" || lowered === "speaking"
							? "speech"
							: undefined;
			if (mode) {
				raw.voice_changer_mode = mode;
				raw.model_id = "eleven_voice_changer_v2";
				if (mode !== options.mode) notes.push(`mode '${options.mode}' -> '${mode}'`);
			} else {
				notes.push(`mode '${options.mode}' not supported by ${modelId} (use speech or singing); dropped`);
			}
		}
		if (opts.format !== undefined || opts.sampleRate !== undefined || opts.bitRate !== undefined) {
			const choice = chooseCompoundFormat(fields.output_format, {
				...(opts.format !== undefined && { requestedFormat: opts.format }),
				...(opts.sampleRate !== undefined && { sampleRate: opts.sampleRate }),
				...(opts.bitRate !== undefined && { bitRateKbps: bitRateToKbps(opts.bitRate) }),
				model: modelId,
			});
			if (choice.value) raw.output_format = choice.value;
			if (choice.adjustment) notes.push(choice.adjustment);
		}
		if (opts.seedRaw !== undefined) applySeedField(raw, fields.seed, opts.seedRaw, modelId, notes);
		noteDroppedKnobs(opts, modelId, notes, ["voice", "referenceAudio", "format", "sampleRate", "bitRate", "seedRaw"]);
		return finalizeHosted(schema, modelId, raw, notes, opts.extra);
	}

	if (modelId === "fal/chatterbox/speech-to-speech" || has("source_audio_url")) {
		raw.source_audio_url = audio;
		if (referenceAudio === undefined)
			throw new ToolError(`${modelId} needs referenceAudio (the target voice audio sample) to convert voices.`);
		raw.target_voice_audio_url = referenceAudio;
		noteDroppedKnobs(opts, modelId, notes, ["referenceAudio"]);
		return finalizeHosted(schema, modelId, raw, notes, opts.extra);
	}
	throw new ToolError(
		`${modelId} is not a speech-to-speech voice conversion model. Use fal/elevenlabs/voice-changer or fal/chatterbox/speech-to-speech.`,
	);
}

interface SttOptions {
	language?: string;
	diarize?: boolean;
	timestamps: TimestampsOption;
	punctuation?: boolean;
	keyterms: string[];
	prompt?: string;
	tagAudioEvents?: boolean;
	task?: string;
	temperature?: number;
	extra: Params;
}

function buildHostedStt(entry: ModelSchemaEntry, audioUrl: string, options: SttOptions): HealResult {
	const modelId = normalizeHostedModelId(entry.id);
	const schema = entry.parsed;
	const fields = schema.fields;
	const has = (key: string): boolean => fields[key] !== undefined;
	const audioField = ["audio_url", "audio", "audio_file", "input_audio", "file_url", "file", "url"].find(has);
	if (!audioField) throw new ToolError(`${modelId} has no audio input field.`);
	const raw: Record<string, unknown> = { [audioField]: audioUrl };
	const notes: string[] = [];

	if (options.language !== undefined) {
		const parsed = parseLanguage(options.language);
		if (has("language_code")) {
			if (!parsed.auto) applyLanguageField(schema, "language_code", raw, options.language, notes);
		} else if (has("language")) {
			if (modelId === "fal/wizper" && parsed.auto) raw.language = null;
			else applyLanguageField(schema, "language", raw, options.language, notes);
		} else {
			notes.push(`language '${options.language}' not supported by ${modelId}; dropped`);
		}
	}
	if (options.diarize !== undefined) {
		if (has("diarize")) raw.diarize = options.diarize;
		else if (options.diarize) notes.push(`diarize not supported by ${modelId}; dropped`);
	}
	if (options.timestamps.requested) {
		if (has("chunk_level")) raw.chunk_level = "segment";
		else if (!modelId.startsWith("fal/elevenlabs/speech-to-text"))
			notes.push(`timestamps not supported by ${modelId}; dropped`);
	}
	if (options.punctuation !== undefined) {
		if (has("punctuation")) raw.punctuation = options.punctuation;
		else if (has("use_pnc")) raw.use_pnc = options.punctuation;
		else notes.push(`punctuation not supported by ${modelId}; dropped`);
	}
	if (options.keyterms.length > 0 || options.prompt !== undefined) {
		if (has("keyterms")) {
			let terms =
				options.keyterms.length > 0
					? [...options.keyterms]
					: (options.prompt ?? "")
							.split(",")
							.map(part => part.trim())
							.filter(part => part !== "");
			if (terms.length > 100) {
				terms = terms.slice(0, 100);
				notes.push(`keyterms capped at 100 items`);
			}
			let truncated = false;
			terms = terms.map(term => {
				if (term.length <= 50) return term;
				truncated = true;
				return term.slice(0, 50);
			});
			if (truncated) notes.push(`keyterms truncated to 50 characters each`);
			raw.keyterms = terms;
		} else {
			notes.push(`prompt/keyterms not supported by ${modelId}; dropped`);
		}
	}
	if (options.tagAudioEvents !== undefined) {
		if (has("tag_audio_events")) raw.tag_audio_events = options.tagAudioEvents;
		else if (options.tagAudioEvents) notes.push(`tagAudioEvents not supported by ${modelId}; dropped`);
	}
	if (options.task !== undefined) {
		const task = options.task.toLowerCase();
		if (has("task")) {
			const matched = stringEnum(fields.task).find(value => value.toLowerCase() === task);
			if (matched) {
				raw.task = matched;
				if (matched !== options.task) notes.push(`task '${options.task}' -> '${matched}'`);
			} else {
				notes.push(`task '${options.task}' not supported by ${modelId}; dropped`);
			}
		} else if (task === "translate") {
			notes.push(`translation not supported by ${modelId}; transcribing in the source language`);
		}
	}
	if (options.temperature !== undefined) notes.push(`temperature not supported by ${modelId}; dropped`);
	for (const key in options.extra) notes.push(`dropped unsupported field '${key}' for ${modelId}`);
	return finalizeHosted(schema, modelId, raw, notes, options.extra, [audioField]);
}

interface TranscriptSegment {
	start: number;
	end: number;
	text: string;
	speaker?: string | number;
}

interface TranscriptWord {
	word: string;
	start: number;
	end: number;
	speaker?: string | number;
	confidence?: number;
}

interface TranscriptData {
	text: string;
	language?: string;
	duration?: number;
	segments?: TranscriptSegment[];
	words?: TranscriptWord[];
	raw?: unknown;
}

const asSpeaker = (value: unknown): string | number | undefined =>
	typeof value === "string" || typeof value === "number" ? value : undefined;

function normalizeTimedItems(items: readonly unknown[], chunks: boolean): TranscriptSegment[] | undefined {
	const segments: TranscriptSegment[] = [];
	for (const item of items) {
		if (!isRecord(item)) continue;
		const text = (
			typeof item.text === "string" ? item.text : chunks && typeof item.content === "string" ? item.content : ""
		).trim();
		if (chunks && text === "") continue;
		const timestamps = Array.isArray(item.timestamp)
			? item.timestamp
			: Array.isArray(item.timestamps)
				? item.timestamps
				: undefined;
		const start =
			typeof item.start === "number" ? item.start : typeof timestamps?.[0] === "number" ? timestamps[0] : undefined;
		const end =
			typeof item.end === "number" ? item.end : typeof timestamps?.[1] === "number" ? timestamps[1] : undefined;
		if (start === undefined || end === undefined) continue;
		const speaker = asSpeaker(item.speaker ?? item.speaker_id);
		segments.push({ start, end, text, ...(speaker !== undefined && { speaker }) });
	}
	return segments.length > 0 ? segments : undefined;
}

function groupWordsIntoSegments(words: readonly TranscriptWord[], groupBySpeaker: boolean): TranscriptSegment[] {
	const segments: TranscriptSegment[] = [];
	let current: { start: number; end: number; parts: string[]; speaker?: string | number } | undefined;
	const flush = (): void => {
		if (!current) return;
		const text = current.parts.join(" ").trim();
		if (text !== "") {
			segments.push({
				start: current.start,
				end: current.end,
				text,
				...(current.speaker !== undefined && { speaker: current.speaker }),
			});
		}
	};
	for (const word of words) {
		const speaker = groupBySpeaker ? word.speaker : undefined;
		if (!current || (groupBySpeaker && speaker !== current.speaker)) {
			flush();
			current = { start: word.start, end: word.end, parts: [word.word], ...(speaker !== undefined && { speaker }) };
		} else {
			current.end = Math.max(current.end, word.end);
			current.parts.push(word.word);
		}
	}
	flush();
	return segments;
}

function normalizeHostedTranscript(raw: unknown): TranscriptData {
	if (typeof raw === "string") return { text: raw };
	if (!isRecord(raw)) return { text: typeof raw === "number" || typeof raw === "boolean" ? String(raw) : "" };
	let text = typeof raw.text === "string" ? raw.text : typeof raw.transcript === "string" ? raw.transcript : "";
	let language =
		typeof raw.language_code === "string"
			? raw.language_code
			: typeof raw.language === "string"
				? raw.language
				: undefined;
	let duration = typeof raw.duration === "number" && Number.isFinite(raw.duration) ? raw.duration : undefined;
	let words: TranscriptWord[] | undefined;
	if (Array.isArray(raw.words)) {
		const parsed: TranscriptWord[] = [];
		for (const item of raw.words) {
			if (!isRecord(item)) continue;
			const type = typeof item.type === "string" ? item.type.toLowerCase() : undefined;
			if (type !== undefined && type !== "word" && type !== "audio_event") continue;
			const word = typeof item.word === "string" ? item.word : typeof item.text === "string" ? item.text : undefined;
			if (word === undefined) continue;
			const start = typeof item.start === "number" ? item.start : 0;
			const end = typeof item.end === "number" ? item.end : start;
			const speaker = asSpeaker(item.speaker ?? item.speaker_id);
			const confidence =
				typeof (item.confidence ?? item.logprob) === "number" ? Number(item.confidence ?? item.logprob) : undefined;
			parsed.push({
				word,
				start,
				end,
				...(speaker !== undefined && { speaker }),
				...(confidence !== undefined && { confidence }),
			});
		}
		if (parsed.length > 0) words = parsed;
	}
	let segments = Array.isArray(raw.segments)
		? normalizeTimedItems(raw.segments, false)
		: Array.isArray(raw.chunks)
			? normalizeTimedItems(raw.chunks, true)
			: undefined;
	if (segments === undefined && words !== undefined) {
		const grouped = groupWordsIntoSegments(words, true);
		if (grouped.length > 0) segments = grouped;
	}
	if (text === "" && segments !== undefined) text = segments.map(segment => segment.text).join(" ");
	if (duration === undefined) {
		const ends = [...(segments ?? []).map(segment => segment.end), ...(words ?? []).map(word => word.end)].filter(
			value => Number.isFinite(value),
		);
		if (ends.length > 0) duration = Math.max(...ends);
	}
	if (language === undefined && typeof raw.detected_language === "string") language = raw.detected_language;
	return {
		text,
		...(language !== undefined && { language }),
		...(duration !== undefined && { duration }),
		...(segments !== undefined && { segments }),
		...(words !== undefined && { words }),
	};
}

function formatClock(seconds: number, separator: "," | "."): string {
	const totalMs = Math.max(0, Math.round(seconds * 1000));
	const totalSeconds = Math.floor(totalMs / 1000);
	const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
	return `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor(totalSeconds / 60) % 60)}:${pad(totalSeconds % 60)}${separator}${pad(totalMs % 1000, 3)}`;
}

function transcriptCues(data: TranscriptData): TranscriptSegment[] {
	if (data.segments && data.segments.length > 0) return data.segments;
	if (data.words && data.words.length > 0) {
		const grouped = groupWordsIntoSegments(data.words, false);
		if (grouped.length > 0) return grouped;
	}
	return data.text.trim() === "" ? [] : [{ start: 0, end: data.duration ?? 0, text: data.text.trim() }];
}

function renderSrt(data: TranscriptData): string {
	const blocks = transcriptCues(data).map(
		(cue, index) => `${index + 1}\n${formatClock(cue.start, ",")} --> ${formatClock(cue.end, ",")}\n${cue.text}`,
	);
	return blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "";
}

function renderVtt(data: TranscriptData): string {
	const blocks = transcriptCues(data).map(
		cue => `${formatClock(cue.start, ".")} --> ${formatClock(cue.end, ".")}\n${cue.text}`,
	);
	return `WEBVTT\n\n${blocks.length > 0 ? `${blocks.join("\n\n")}\n` : ""}`;
}

interface TranscriptOutputData extends TranscriptData {
	model: string;
	provider: string;
	jobId?: string;
	adjustments?: string[];
}

async function writeTranscriptOutput(outputPath: string, cwd: string, data: TranscriptOutputData): Promise<SavedMedia> {
	const resolved = resolveToCwd(outputPath, cwd);
	let target = resolved;
	let extension = path.extname(target).toLowerCase();
	const stat = await fs.stat(target).catch(() => undefined);
	if (/[\\/]$/.test(outputPath) || stat?.isDirectory() === true) {
		let candidate = path.join(target, "transcript.txt");
		for (let n = 2; await fs.exists(candidate); n++) candidate = path.join(target, `transcript-${n}.txt`);
		target = candidate;
		extension = ".txt";
	} else if (extension === "") {
		target = `${target}.txt`;
		extension = ".txt";
	}
	let content: string;
	let contentType: string;
	if (extension === ".srt") {
		content = renderSrt(data);
		contentType = "application/x-subrip";
	} else if (extension === ".vtt") {
		content = renderVtt(data);
		contentType = "text/vtt";
	} else if (extension === ".json") {
		content = `${JSON.stringify(
			{
				text: data.text,
				...(data.language !== undefined && { language: data.language }),
				...(data.duration !== undefined && { duration: data.duration }),
				...(data.segments !== undefined && { segments: data.segments }),
				...(data.words !== undefined && { words: data.words }),
				model: data.model,
				provider: data.provider,
				...(data.jobId !== undefined && { jobId: data.jobId }),
				...(data.adjustments && data.adjustments.length > 0 && { adjustments: data.adjustments }),
			},
			null,
			2,
		)}\n`;
		contentType = "application/json";
	} else {
		content = data.text.endsWith("\n") || data.text === "" ? data.text : `${data.text}\n`;
		contentType = "text/plain";
	}
	const bytes = new TextEncoder().encode(content);
	assertNotHeldOpen(target);
	await fs.mkdir(path.dirname(target), { recursive: true });
	await Bun.write(target, bytes);
	return { path: target, size: bytes.length, contentType };
}

interface AudioBytes {
	bytes: Uint8Array;
	fileName: string;
	mimeType: string;
	sourcePath?: string;
}

function isWavBytes(bytes: Uint8Array): boolean {
	if (bytes.length < 12) return false;
	const ascii = (start: number, end: number): string => String.fromCharCode(...bytes.subarray(start, end));
	return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE";
}

async function loadAudioBytes(
	value: string,
	cwd: string,
	fetchImpl: MediaContext["fetch"],
	signal?: AbortSignal,
): Promise<AudioBytes> {
	if (/^data:/i.test(value)) {
		const { bytes, mimeType } = dataUriBytes(value);
		if (bytes.length > MAX_AUDIO_BYTES) throw new ToolError("Audio data URI is over 100 MiB.");
		const resolvedMime = mimeType ?? mediaInputMime(bytes, "");
		if (!resolvedMime) throw new ToolError("Unsupported audio type in data URI.");
		const extension = MIME_EXTENSIONS[resolvedMime] ?? ".bin";
		return { bytes, fileName: `input${extension}`, mimeType: resolvedMime };
	}
	if (/^https?:\/\//i.test(value)) {
		const response = await (fetchImpl ?? fetch)(value, { signal });
		if (!response.ok) throw new ToolError(`Fetching audio failed (HTTP ${response.status}): ${value}`);
		const declared = Number(response.headers.get("content-length") ?? "");
		if (Number.isFinite(declared) && declared > MAX_AUDIO_BYTES)
			throw new ToolError(`Audio file is over 100 MiB: ${value}`);
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (bytes.length > MAX_AUDIO_BYTES) throw new ToolError(`Audio file is over 100 MiB: ${value}`);
		const urlName = (() => {
			try {
				return decodeURIComponent(path.posix.basename(new URL(value).pathname));
			} catch {
				return "";
			}
		})();
		const headerMime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
		const mimeType =
			mediaInputMime(bytes, path.extname(urlName)) ??
			(headerMime && headerMime.startsWith("audio/") ? headerMime : undefined) ??
			mediaInputMime(bytes, "");
		if (!mimeType) throw new ToolError(`Unsupported audio type: ${value}`);
		return { bytes, fileName: urlName || `audio${MIME_EXTENSIONS[mimeType] ?? ".bin"}`, mimeType };
	}
	const resolved = await resolveReadPath(value, cwd);
	const stat = await fs.stat(resolved).catch(() => undefined);
	if (!stat) throw new ToolError(`Input file not found: ${value}`);
	if (!stat.isFile()) throw new ToolError(`Input path is not a regular file: ${value}`);
	if (stat.size > MAX_AUDIO_BYTES) throw new ToolError(`Audio file is over 100 MiB: ${value}`);
	const bytes = new Uint8Array(await Bun.file(resolved).arrayBuffer());
	const mimeType = mediaInputMime(bytes, path.extname(resolved));
	if (!mimeType) throw new ToolError(`Unsupported audio format: ${value}`);
	return { bytes, fileName: path.basename(resolved), mimeType, sourcePath: resolved };
}

async function decodeCompressedAudio(
	audio: AudioBytes,
): Promise<{ pcm: Float32Array; sampleRate: number } | undefined> {
	let tempDir: string | undefined;
	let file = audio.sourcePath;
	const decodeWavFile = (bytes: Uint8Array): { pcm: Float32Array; sampleRate: number } | undefined =>
		isWavBytes(bytes) ? decodeWav(bytes) : undefined;
	try {
		if (!file) {
			tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stt-"));
			file = path.join(tempDir, `input${path.extname(audio.fileName) || ".audio"}`);
			await Bun.write(file, audio.bytes);
		}
		try {
			const proc = Bun.spawn(
				["ffmpeg", "-v", "error", "-i", file, "-ar", "16000", "-ac", "1", "-f", "wav", "pipe:1"],
				{
					stdout: "pipe",
					stderr: "ignore",
				},
			);
			const [buffer, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
			if (code === 0) {
				const decoded = await decodeWavFile(new Uint8Array(buffer));
				if (decoded) return decoded;
			}
		} catch {}
		const out = path.join(os.tmpdir(), `omp-stt-${crypto.randomUUID()}.wav`);
		try {
			const proc = Bun.spawn(["afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", file, out], {
				stdout: "ignore",
				stderr: "ignore",
			});
			if ((await proc.exited) === 0) return decodeWavFile(await Bun.file(out).bytes());
		} catch {
		} finally {
			await fs.rm(out, { force: true }).catch(() => {});
		}
		return undefined;
	} finally {
		if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
}

class LocalDecoderUnavailableError extends ToolError {
	constructor(message: string) {
		super(message);
		this.name = "LocalDecoderUnavailableError";
	}
}

function mediaClientFor(ctx: MediaContext): MediaClient {
	return new MediaClient({
		authStorage: ctx.modelRegistry.authStorage,
		sessionId: ctx.sessionManager.getSessionId(),
		fetch: ctx.fetch,
	});
}

function actionOutcome(details: MediaActionDetails, lines: readonly string[]): MediaActionOutcome {
	const content = lines.filter(line => line !== "");
	const adjustmentLine = details.adjustments?.length ? formatAdjustmentsLine(details.adjustments) : undefined;
	if (adjustmentLine && !content.some(line => line.includes(adjustmentLine))) content.push(adjustmentLine);
	return { content: [{ type: "text", text: content.join("\n") }], details };
}

async function saveAudioFile(
	bytes: Uint8Array,
	extension: string,
	outputPath: string | undefined,
	cwd: string,
	callId: string,
): Promise<SavedMedia> {
	const destination = await mediaDestination(outputPath, cwd, callId);
	const file = await destination("speech", 0, extension);
	assertNotHeldOpen(file);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, bytes);
	return { path: file, size: bytes.length, contentType: contentTypeForFormat(extension.replace(/^\./, "")) };
}

interface SpeakRun {
	text: string;
	opts: CommonOptions;
	callId: string;
	ctx: MediaContext;
	cwd: string;
	outputPath?: string;
	signal?: AbortSignal;
	settingsInstance: Settings;
}

function dropUnsupportedCloudExtras(extra: Params, label: string, notes: string[]): void {
	for (const key in extra) notes.push(`dropped unsupported field '${key}' for ${label}`);
}

async function speakLocalModel(model: Model, run: SpeakRun): Promise<MediaActionOutcome> {
	const label = `${model.provider}/${model.id}`;
	const notes: string[] = [];
	const opts = run.opts;
	if (opts.referenceAudio !== undefined) {
		throw new ToolError(
			`${label} does not support referenceAudio (zero-shot voice cloning). Omit model to auto-route to a hosted cloning model, or use fal/chatterbox/text-to-speech.`,
		);
	}
	const settingsVoice = resolveTtsVoice(model.id, cfgTtsLocalVoice.get(run.settingsInstance));
	let voice = settingsVoice;
	if (opts.voice !== undefined) {
		const node: SchemaNode = { enum: TTS_LOCAL_VOICES.map(entry => entry.id), default: settingsVoice };
		const resolved = matchVoice(opts.voice, node, label);
		voice = resolved.value;
		if (resolved.adjustment) notes.push(resolved.adjustment);
	}
	let speed = resolveTtsSpeed(cfgTtsLocalSpeed.get(run.settingsInstance));
	if (opts.speed !== undefined) {
		const clamped = clampNumber(opts.speed, TTS_SPEED_MIN, TTS_SPEED_MAX);
		if (clamped !== opts.speed) notes.push(`speed clamped to ${clamped} (${label})`);
		speed = clamped;
	}
	if (opts.language !== undefined)
		notes.push(`language '${opts.language}' is not sent by ${label} (English voices only); dropped`);
	noteDroppedKnobs(opts, label, notes, ["voice", "speed", "format"]);
	let onlyWavLine: string | undefined;
	if (opts.format !== undefined && opts.format !== "wav") {
		notes.push(`format '${opts.format}' not supported by ${label}; saved WAV`);
		onlyWavLine = "This model only returns WAV.";
	}
	dropUnsupportedCloudExtras(opts.extra, label, notes);
	const audio = await ttsClient.synthesize(model.id, run.text, { voice, speed, signal: run.signal });
	if (!audio)
		throw new ToolError(
			`On-device speech failed (${model.id}). Its worker may be unavailable or the model download was interrupted.`,
		);
	const file = await saveAudioFile(
		encodeWav(audio.pcm, audio.sampleRate),
		".wav",
		run.outputPath,
		run.cwd,
		run.callId,
	);
	const lines = [
		`Model: ${label} (voice ${voice})`,
		`Saved ${formatPathRelativeToCwd(file.path, run.cwd)} (${file.contentType}, ${formatBytes(file.size)})`,
		...(onlyWavLine ? [onlyWavLine] : []),
	];
	const details: MediaActionDetails = {
		files: [file],
		model: label,
		provider: model.provider,
		text: lines.join("\n"),
		...(notes.length > 0 && { adjustments: notes }),
	};
	return actionOutcome(details, lines);
}

const SUPPORTED_FORMATS_BY_API: Readonly<Record<string, readonly SpeechFormatToken[]>> = {
	"xai-tts": ["mp3", "wav", "pcm"],
	"openai-speech": ["mp3", "wav", "pcm", "opus", "aac", "flac"],
	"xiaomi-tts": ["mp3", "wav", "pcm", "opus", "aac", "flac"],
};
const CLOUD_SPEED_BOUNDS: Readonly<Record<string, readonly [number, number]>> = {
	"xai-tts": [0.7, 1.5],
	"openai-speech": [0.25, 4],
};

async function speakCloudModel(model: Model, run: SpeakRun): Promise<MediaActionOutcome> {
	if (!isSpeechApi(model.api)) throw new ToolError(`${model.provider}/${model.id} cannot synthesize speech.`);
	const api = model.api;
	const label = `${model.provider}/${model.id}`;
	const notes: string[] = [];
	const opts = run.opts;
	if (opts.referenceAudio !== undefined) {
		throw new ToolError(
			`${label} does not support referenceAudio (zero-shot voice cloning). Omit model to auto-route to a hosted cloning model, or use fal/chatterbox/text-to-speech.`,
		);
	}
	if (opts.referenceText !== undefined) notes.push(`referenceText not supported by ${label}; dropped`);

	const canonicalRequested: SpeechFormatToken = opts.format ?? "mp3";
	let format: SpeechFormatToken = canonicalRequested;
	const supported = (candidate: SpeechFormatToken): boolean =>
		(SUPPORTED_FORMATS_BY_API[api]?.includes(candidate) ?? false) && speechModelSupportsFormat(model, candidate);
	if (!supported(format)) {
		const alternates: SpeechFormatToken[] = canonicalRequested === "wav" ? ["wav", "mp3"] : ["mp3", "wav"];
		format = alternates.find(supported) ?? SUPPORTED_FORMATS_BY_API[api]?.find(supported) ?? "mp3";
		if (opts.format !== undefined || canonicalRequested !== "mp3") {
			notes.push(`format '${canonicalRequested}' not supported by ${label}; using '${format}'`);
		}
	}

	let speed: number | undefined;
	if (opts.speed !== undefined) {
		if (api === "xiaomi-tts") {
			notes.push(`speed not supported by ${label}; dropped`);
		} else {
			const bounds = CLOUD_SPEED_BOUNDS[api] ?? [0.25, 4];
			const clamped = clampNumber(opts.speed, bounds[0], bounds[1]);
			if (clamped !== opts.speed) notes.push(`speed clamped to ${clamped} (${label})`);
			speed = clamped;
		}
	}
	let instructions = opts.instructions;
	if (api === "xai-tts") {
		if (instructions !== undefined) {
			notes.push(`instructions not supported by ${label}; dropped`);
			instructions = undefined;
		}
		if (opts.emotion !== undefined) notes.push(`emotion '${opts.emotion}' not supported by ${label}; dropped`);
	} else if (opts.emotion !== undefined) {
		instructions =
			instructions !== undefined ? `${instructions}; emotion: ${opts.emotion}` : `Emotion: ${opts.emotion}`;
		notes.push(`emotion '${opts.emotion}' folded into instructions`);
	}
	let language: string | undefined;
	if (opts.language !== undefined) {
		if (api === "xai-tts") {
			const resolved = resolveLanguageForField("language_code", undefined, opts.language);
			if (resolved.adjustment) notes.push(resolved.adjustment);
			if (typeof resolved.value === "string") language = resolved.value;
		} else {
			notes.push(`language '${opts.language}' not supported by ${label}; dropped`);
		}
	}
	let sampleRate: number | undefined;
	if (opts.sampleRate !== undefined) {
		if (api === "xai-tts") sampleRate = opts.sampleRate;
		else notes.push(`sampleRate not supported by ${label}; dropped`);
	}
	let bitRate: number | undefined;
	if (opts.bitRate !== undefined) {
		if (api === "xai-tts") bitRate = bitRateToBps(opts.bitRate);
		else notes.push(`bitRate not supported by ${label}; dropped`);
	}
	if (opts.pitch !== undefined) notes.push(`pitch not supported by ${label}; dropped`);
	if (opts.volume !== undefined) notes.push(`volume not supported by ${label}; dropped`);
	if (opts.seedRaw !== undefined) notes.push(`seed not supported by ${label}; dropped`);
	if (opts.timestampsRaw !== undefined) notes.push(`timestamps not supported by ${label}; dropped`);
	dropUnsupportedCloudExtras(opts.extra, label, notes);

	const sessionId = run.ctx.sessionManager.getSessionId();
	const result = await synthesizeSpeech(
		model,
		{
			text: run.text,
			format,
			...(opts.voice !== undefined && { voice: opts.voice }),
			...(language !== undefined && { language }),
			...(speed !== undefined && { speed }),
			...(sampleRate !== undefined && { sampleRate }),
			...(bitRate !== undefined && { bitRate }),
			...(instructions !== undefined && { instructions }),
		},
		{ apiKey: run.ctx.modelRegistry.resolver(model, sessionId), fetch: run.ctx.fetch, signal: run.signal, sessionId },
	);
	const file = await saveAudioFile(result.audio, `.${result.format}`, run.outputPath, run.cwd, run.callId);
	const displayVoice = opts.voice ?? model.voice ?? (api === "xai-tts" ? DEFAULT_XAI_VOICE_ID : "default");
	const lines = [
		`Model: ${label} (voice ${displayVoice})`,
		`Saved ${formatPathRelativeToCwd(file.path, run.cwd)} (${file.contentType}, ${formatBytes(file.size)})`,
	];
	if (opts.format !== undefined && opts.format !== result.format)
		lines.push(`This model only returns ${result.format.toUpperCase()}.`);
	const details: MediaActionDetails = {
		files: [file],
		model: label,
		provider: model.provider,
		text: lines.join("\n"),
		...(notes.length > 0 && { adjustments: notes }),
		...(result.usage !== undefined && { raw: { usage: result.usage } }),
	};
	return actionOutcome(details, lines);
}

/** Speak through an extension's `speech` hook, sending only the options its provider declared. */
async function speakExtensionModel(model: Model, speech: SpeechDefinition, run: SpeakRun): Promise<MediaActionOutcome> {
	const { capabilities } = speech;
	const { opts, ctx } = run;
	const label = `${model.provider}/${model.id}`;
	if (opts.referenceAudio !== undefined) {
		throw new ToolError(`${label} does not support referenceAudio (zero-shot voice cloning).`);
	}
	if (capabilities.maxChars !== undefined && run.text.length > capabilities.maxChars) {
		throw new ToolError(
			`text is ${run.text.length} characters; ${label} accepts at most ${capabilities.maxChars}. Split it into several calls.`,
		);
	}
	const supported = capabilities.options ?? [];
	const notes: string[] = [];
	noteDroppedKnobs(opts, label, notes, [...supported, "format"]);
	dropUnsupportedCloudExtras(opts.extra, label, notes);

	const request: ExtensionSpeechRequest = { text: run.text, format: opts.format ?? capabilities.formats[0]! };
	if (!capabilities.formats.includes(request.format)) {
		request.format = capabilities.formats[0]!;
		notes.push(`format '${opts.format}' not supported by ${label}; using '${request.format}'`);
	}
	if (supported.includes("voice")) {
		const voice = opts.voice ?? model.voice;
		if (voice !== undefined) request.voice = voice;
	} else if (opts.voice !== undefined) {
		notes.push(`voice '${opts.voice}' not supported by ${label}; dropped`);
	}
	if (opts.language !== undefined) {
		if (supported.includes("language")) {
			const { value, adjustment } = resolveLanguageForField("language_code", undefined, opts.language);
			if (adjustment) notes.push(adjustment);
			if (typeof value === "string") request.language = value;
		} else {
			notes.push(`language '${opts.language}' not supported by ${label}; dropped`);
		}
	}
	if (opts.speed !== undefined && supported.includes("speed")) {
		request.speed = capabilities.speed ? clampNumber(opts.speed, ...capabilities.speed) : opts.speed;
		if (request.speed !== opts.speed) notes.push(`speed clamped to ${request.speed} (${label})`);
	}
	if (opts.sampleRate !== undefined && supported.includes("sampleRate")) request.sampleRate = opts.sampleRate;
	if (opts.bitRate !== undefined && supported.includes("bitRate")) request.bitRate = bitRateToBps(opts.bitRate);
	if (opts.instructions !== undefined && supported.includes("instructions")) {
		request.instructions = opts.instructions;
	}

	let result: ExtensionSpeechResult;
	try {
		result = await callMediaHook(
			ctx,
			ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()),
			options => speech.synthesize(model, request, options),
			{ signal: hookSignal(run.signal) },
		);
	} catch (error) {
		const status = hookErrorStatus(error);
		if (status === undefined || error instanceof ProviderHttpError) throw error;
		throw new ProviderHttpError(`${label}: ${renderError(error)}`, status, { cause: error });
	}
	if (!(result?.audio instanceof Uint8Array) || result.audio.length === 0) {
		throw new ToolError(`${label} returned no audio.`);
	}
	if (!SPEECH_FORMATS.includes(result.format)) {
		throw new ToolError(`${label} returned audio of unknown format '${result.format}'.`);
	}
	const file = await saveAudioFile(result.audio, `.${result.format}`, run.outputPath, run.cwd, run.callId);
	const lines = [
		`Model: ${label}${request.voice === undefined ? "" : ` (voice ${request.voice})`}`,
		`Saved ${formatPathRelativeToCwd(file.path, run.cwd)} (${file.contentType}, ${formatBytes(file.size)})`,
	];
	const details: MediaActionDetails = {
		files: [file],
		model: label,
		provider: model.provider,
		text: lines.join("\n"),
		...(notes.length > 0 && { adjustments: notes }),
		...(result.usage !== undefined && { raw: { usage: result.usage } }),
	};
	return actionOutcome(details, lines);
}

async function speakCatalogModel(model: Model, run: SpeakRun): Promise<MediaActionOutcome> {
	const speech = run.ctx.modelRegistry.getProviderSpeech(model.provider);
	if (speech) return speakExtensionModel(model, speech, run);
	if (model.api === "local-inference") return speakLocalModel(model, run);
	return speakCloudModel(model, run);
}

async function speakHostedModel(
	modelId: string,
	run: SpeakRun,
	client: MediaJobClient = mediaClientFor(run.ctx),
): Promise<MediaActionOutcome> {
	const cap = MODEL_TEXT_CAPS[modelId];
	if (cap !== undefined && run.text.length > cap) {
		throw new ToolError(
			`text is ${run.text.length} characters; ${modelId} accepts at most ${cap}. Split it into several calls.`,
		);
	}
	const materialized: MaterializedFile[] = [];
	try {
		let materializedReference: string | undefined;
		const rawReference = run.opts.referenceAudio;
		if (rawReference !== undefined) {
			const isEmbedding =
				modelId.startsWith("fal/qwen-3-tts/text-to-speech/") &&
				EMBEDDING_FILE.test(rawReference) &&
				!/^https?:\/\//i.test(rawReference) &&
				!/^data:/i.test(rawReference);
			if (isEmbedding) {
				const resolved = await resolveReadPath(rawReference, run.cwd);
				const stat = await fs.stat(resolved).catch(() => undefined);
				if (!stat) throw new ToolError(`Input file not found: ${rawReference}`);
				if (!stat.isFile()) throw new ToolError(`Input path is not a regular file: ${rawReference}`);
				materializedReference = await client.upload(resolved, "application/octet-stream", stat.size, run.signal);
			} else {
				const item = await materializeHostedFile(rawReference, run.cwd);
				materialized.push(item);
				materializedReference = item.value;
			}
		}
		return await runBoundHostedJob(
			client,
			modelId,
			entry => buildHostedSpeak(entry, run.text, run.opts, materializedReference),
			{
				...(run.outputPath !== undefined && { outputPath: run.outputPath }),
				cwd: run.cwd,
				signal: run.signal,
			},
		);
	} finally {
		await cleanupMaterialized(materialized);
	}
}

function normalizeCloudTranscript(
	result: TranscriptionResult,
	requestedLanguage?: string,
): { data: TranscriptData; raw: unknown } {
	const segments = result.segments?.map(segment => ({
		start: segment.start,
		end: segment.end,
		text: segment.text,
		...(segment.speaker !== undefined && { speaker: segment.speaker }),
	}));
	const words = result.words?.map(word => ({
		word: word.word,
		start: word.start,
		end: word.end,
		...(word.speaker !== undefined && { speaker: word.speaker }),
		...(typeof word.confidence === "number" && { confidence: word.confidence }),
	}));
	const language = result.language ?? requestedLanguage;
	return {
		data: {
			text: result.text,
			...(language !== undefined && { language }),
			...(result.duration !== undefined && { duration: result.duration }),
			...(segments && segments.length > 0 && { segments }),
			...(words && words.length > 0 && { words }),
		},
		raw: { usage: result.usage, ...(result.seconds !== undefined && { seconds: result.seconds }) },
	};
}

interface TranscriptOutcomeInput {
	data: TranscriptData;
	raw?: unknown;
	model: string;
	provider: string;
	jobId?: string;
	adjustments: string[];
	outputPath?: string;
	cwd: string;
}

async function buildTranscriptOutcome(input: TranscriptOutcomeInput): Promise<MediaActionOutcome> {
	const adjustments = [...input.adjustments];
	const outputFile = input.outputPath
		? await writeTranscriptOutput(input.outputPath, input.cwd, {
				...input.data,
				model: input.model,
				provider: input.provider,
				...(input.jobId !== undefined && { jobId: input.jobId }),
				...(adjustments.length > 0 && { adjustments }),
			})
		: undefined;
	const details: MediaActionDetails = {
		files: outputFile ? [outputFile] : [],
		model: input.model,
		provider: input.provider,
		...(input.jobId !== undefined && { jobId: input.jobId }),
		text: input.data.text,
		...(input.data.language !== undefined && { language: input.data.language }),
		...(input.data.duration !== undefined && { duration: input.data.duration }),
		...(input.data.segments !== undefined && { segments: input.data.segments }),
		...(input.data.words !== undefined && { words: input.data.words }),
		...(adjustments.length > 0 && { adjustments }),
		...(input.raw !== undefined && { raw: input.raw }),
	};
	const lines: string[] = [];
	if (input.data.text !== "") lines.push(input.data.text);
	if (outputFile) {
		lines.push(
			`Saved ${formatPathRelativeToCwd(outputFile.path, input.cwd)} (${outputFile.contentType}, ${formatBytes(outputFile.size)})`,
		);
	}
	return actionOutcome(details, lines);
}

async function transcribeLocalModel(
	model: Model,
	audioValue: string,
	options: SttOptions,
	outputPath: string | undefined,
	cwd: string,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
): Promise<MediaActionOutcome> {
	const label = `${model.provider}/${model.id}`;
	const modelKey = model.id;
	const spec = getSttModelSpec(modelKey);
	if (!spec || !isSttModelKey(modelKey)) throw new ToolError(`Unknown local transcription model: ${modelKey}`);
	const notes: string[] = [];
	const audio = await loadAudioBytes(audioValue, cwd, ctx.fetch, signal);
	let pcm: Float32Array;
	if (isWavBytes(audio.bytes)) {
		try {
			const decoded = decodeWav(audio.bytes);
			pcm = resamplePcm(decoded.pcm, decoded.sampleRate, 16_000);
		} catch (error) {
			throw new ToolError(
				`Cannot decode WAV audio for on-device transcription: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	} else {
		const decoded = await decodeCompressedAudio(audio);
		if (!decoded) {
			throw new LocalDecoderUnavailableError(
				`Cannot decode '${audioValue}' for on-device transcription: it is not WAV and no ffmpeg/afconvert decoder is available. Convert it to WAV, install ffmpeg, or choose a cloud or hosted transcription model (e.g. fal/elevenlabs/speech-to-text/scribe-v2).`,
			);
		}
		pcm = resamplePcm(decoded.pcm, decoded.sampleRate, 16_000);
	}
	let language: string | undefined;
	if (options.language !== undefined) {
		const parsed = parseLanguage(options.language);
		if (!parsed.auto) {
			if (spec.englishOnly) {
				if (parsed.code !== "en")
					notes.push(`language '${options.language}' is not supported by English-only ${label}; dropped`);
			} else if (parsed.code !== undefined) {
				language = parsed.code;
				if (parsed.code.toLowerCase() !== options.language.trim().toLowerCase())
					notes.push(`language '${options.language}' -> '${parsed.code}'`);
			} else {
				notes.push(`language '${options.language}' is not recognized; dropped`);
			}
		}
	}
	if (options.diarize) notes.push(`diarize not supported by ${label}; dropped`);
	if (options.timestamps.requested) notes.push(`timestamps not supported by ${label}; dropped`);
	if (options.punctuation !== undefined) notes.push(`punctuation not supported by ${label}; dropped`);
	if (options.keyterms.length > 0) notes.push(`keyterms not supported by ${label}; dropped`);
	if (options.prompt !== undefined) notes.push(`prompt not supported by ${label}; dropped`);
	if (options.tagAudioEvents) notes.push(`tagAudioEvents not supported by ${label}; dropped`);
	if (options.task?.toLowerCase() === "translate")
		notes.push(`translation not supported by ${label}; transcribing in the source language`);
	if (options.temperature !== undefined) notes.push(`temperature not supported by ${label}; dropped`);
	for (const key in options.extra) notes.push(`dropped unsupported field '${key}' for ${label}`);
	const transcript = await sttClient.transcribe(modelKey, pcm, {
		...(language !== undefined && { language }),
		signal,
	});
	const duration = pcm.length > 0 ? pcm.length / 16_000 : undefined;
	return buildTranscriptOutcome({
		data: {
			text: transcript,
			...(language !== undefined && { language }),
			...(duration !== undefined && { duration }),
		},
		model: label,
		provider: model.provider,
		adjustments: notes,
		...(outputPath !== undefined && { outputPath }),
		cwd,
	});
}

async function transcribeCloudModel(
	model: Model,
	audioValue: string,
	options: SttOptions,
	outputPath: string | undefined,
	cwd: string,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
): Promise<MediaActionOutcome> {
	if (!isTranscriptionApi(model.api)) throw new ToolError(`${model.provider}/${model.id} cannot transcribe audio.`);
	const label = `${model.provider}/${model.id}`;
	const xai = model.api === "xai-stt";
	const notes: string[] = [];
	const audio = await loadAudioBytes(audioValue, cwd, ctx.fetch, signal);
	let language: string | undefined;
	if (options.language !== undefined) {
		const resolved = resolveLanguageForField("language_code", undefined, options.language);
		if (resolved.adjustment) notes.push(resolved.adjustment);
		if (typeof resolved.value === "string") language = resolved.value;
	}
	let prompt = options.prompt ?? (options.keyterms.length > 0 ? options.keyterms.join(", ") : undefined);
	if (xai) {
		if (prompt !== undefined) {
			notes.push(`prompt not supported by ${label}; dropped`);
			prompt = undefined;
		}
		if (options.temperature !== undefined) notes.push(`temperature not supported by ${label}; dropped`);
	} else if (options.diarize !== undefined) {
		notes.push(`diarize not supported by ${label}; dropped`);
	}
	if (options.punctuation !== undefined) notes.push(`punctuation not supported by ${label}; dropped`);
	if (options.tagAudioEvents) notes.push(`tagAudioEvents not supported by ${label}; dropped`);
	if (options.task !== undefined && options.task.toLowerCase() !== "transcribe") {
		notes.push(`translation not supported by ${label}; transcribing in the source language`);
	}
	let temperature: number | undefined;
	if (options.temperature !== undefined && !xai) {
		temperature = clampNumber(options.temperature, 0, 1);
		if (temperature !== options.temperature) notes.push(`temperature clamped to ${temperature}`);
	}
	let responseFormat: "json" | "verbose_json" = "json";
	let timestampGranularities: ("word" | "segment")[] | undefined;
	if (xai) {
		if (options.timestamps.granularities.includes("segment")) {
			notes.push(`xai-stt returns word timestamps only; segment timestamps dropped`);
		}
	} else if (options.timestamps.granularities.length > 0) {
		responseFormat = "verbose_json";
		timestampGranularities = options.timestamps.granularities;
	}
	for (const key in options.extra) notes.push(`dropped unsupported field '${key}' for ${label}`);
	const result = await transcribeAudio(
		model,
		{
			audio: audio.bytes,
			mimeType: audio.mimeType,
			fileName: audio.fileName,
			...(language !== undefined && { language }),
			...(prompt !== undefined && { prompt }),
			...(temperature !== undefined && { temperature }),
			responseFormat,
			...(timestampGranularities !== undefined && { timestampGranularities }),
		},
		{ apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()), fetch: ctx.fetch, signal },
	);
	const { data, raw } = normalizeCloudTranscript(result, language);
	return buildTranscriptOutcome({
		data,
		raw,
		model: label,
		provider: model.provider,
		adjustments: notes,
		...(outputPath !== undefined && { outputPath }),
		cwd,
	});
}

async function transcribeHostedModel(
	modelId: string,
	audioValue: string,
	options: SttOptions,
	outputPath: string | undefined,
	cwd: string,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
	client: MediaJobClient = mediaClientFor(ctx),
): Promise<MediaActionOutcome> {
	const materialized = await materializeHostedFile(audioValue, cwd);
	try {
		const outcome = await runBoundHostedJob(
			client,
			modelId,
			entry => buildHostedStt(entry, materialized.value, options),
			{ cwd, signal },
		);
		const details = outcome.details ?? { files: [], model: modelId };
		const data = normalizeHostedTranscript(details.raw);
		if (data.text === "" && typeof details.text === "string") data.text = details.text;
		const requested = options.language !== undefined ? parseLanguage(options.language) : undefined;
		if (data.language === undefined && requested && !requested.auto && requested.code !== undefined)
			data.language = requested.code;
		return await buildTranscriptOutcome({
			data,
			...(details.raw !== undefined && { raw: details.raw }),
			model: modelId,
			provider: details.provider ?? "fal",
			...(details.jobId !== undefined && { jobId: details.jobId }),
			adjustments: details.adjustments ?? [],
			...(outputPath !== undefined && { outputPath }),
			cwd,
		});
	} finally {
		await cleanupMaterialized([materialized]);
	}
}

function mergeOutcomeAdjustments(outcome: MediaActionOutcome, extra: readonly string[]): MediaActionOutcome {
	if (extra.length === 0) return outcome;
	const details: MediaActionDetails = {
		...(outcome.details ?? { files: [], model: "" }),
		files: outcome.details?.files ?? [],
	};
	const merged: string[] = [];
	for (const note of [...(details.adjustments ?? []), ...extra]) if (note && !merged.includes(note)) merged.push(note);
	details.adjustments = merged;
	const firstBlock = outcome.content.find(block => block.type === "text");
	const existing = firstBlock?.type === "text" ? firstBlock.text : "";
	const adjustmentLine = formatAdjustmentsLine(merged);
	const contentText =
		adjustmentLine && !existing.includes(adjustmentLine)
			? existing === ""
				? adjustmentLine
				: `${existing}\n${adjustmentLine}`
			: existing;
	const rest = outcome.content.filter(block => block !== firstBlock);
	return { ...outcome, content: [{ type: "text", text: contentText }, ...rest], details };
}

function hasExplicitRole(settingsInstance: Settings, role: "speech" | "dictation"): boolean {
	if ((settingsInstance.getModelRole(role) ?? "").trim() !== "") return true;
	return Array.isArray(cfgRetryFallbackChains.get(settingsInstance)[role]);
}

function hostsAnyKind(available: MediaAvailability, kinds: readonly MediaKind[]): boolean {
	return kinds.some(kind => available.kinds.includes(kind));
}

/** Record an auth/HTTP candidate failure; rethrow aborts, local failures and uncertain/paid jobs. */
function recordCandidateFailure(
	error: unknown,
	signal: AbortSignal | undefined,
	local: boolean,
	label: string,
	failures: string[],
): void {
	if (error instanceof MediaJobUnsettledError) throw withJobFollowUp(error);
	if (signal?.aborted || local || !(error instanceof MissingApiKeyError || error instanceof ProviderHttpError))
		throw error;
	failures.push(`${label}: ${error.message}`);
}

function hostedAllowed(available: MediaAvailability, kinds: readonly MediaKind[], ctx: MediaContext): boolean {
	const settingsInstance = ctx.settings ?? defaultSettings;
	if (cfgOffline.get(settingsInstance) && ctx.model?.provider !== STENCIL_PROVIDER) return false;
	return hostsAnyKind(available, kinds);
}

function requireHostedKinds(
	available: MediaAvailability,
	kinds: readonly MediaKind[],
	what: string,
	ctx: MediaContext,
): void {
	const settingsInstance = ctx.settings ?? defaultSettings;
	if (cfgOffline.get(settingsInstance) && ctx.model?.provider !== STENCIL_PROVIDER) {
		throw new ToolError(`${what} cannot run in offline mode for this session provider.`);
	}
	if (hostsAnyKind(available, kinds)) return;
	if (available.kinds.length === 0) throw new ToolError(`${what} needs a Stencil login (/login).`);
	throw new ToolError(`${what} needs hosted ${kinds.join(" or ")} models, which this login's roster does not offer.`);
}

function splitHostedSelector(selector: string): string | undefined {
	const normalized = normalizeHostedModelId(selector);
	return normalized.startsWith("fal/") ? normalized : undefined;
}

function assertNotVoiceArtifact(modelId: string): void {
	if (!Object.hasOwn(VOICE_ARTIFACT_MODELS, modelId)) return;
	throw new ToolError(
		`${modelId} produces a reusable voice artifact, not speech. Run it with media.job.run(...), or clone in one step with media.speech.speak using referenceAudio on fal/chatterbox/text-to-speech or fal/f5-tts.`,
	);
}

/** A hosted target runs as a media job: on Stencil Cloud, or on the extension provider behind `client`. */
type SpeechTarget = { kind: "model"; model: Model } | { kind: "hosted"; id: string; client?: MediaJobClient };

const targetLabel = (target: SpeechTarget): string =>
	target.kind === "model" ? `${target.model.provider}/${target.model.id}` : target.id;

function resolveCatalogSpeechModel(
	selector: string,
	role: "speech" | "dictation",
	ctx: MediaContext,
	settingsInstance: Settings,
	action: "speak" | "transcribe",
): Model {
	const pool =
		role === "dictation"
			? transcriptionPool(settingsInstance, ctx.modelRegistry)
			: roleCandidatePool(role, settingsInstance, ctx.modelRegistry);
	let model: Model | undefined;
	try {
		model = resolveModelRoleValue(selector, pool, { settings: settingsInstance }).model;
	} catch {}
	if (!model) {
		const fallbackPool = ctx.modelRegistry.getAvailable("all").filter(candidate => {
			if (action === "speak") {
				return (
					isSpeechApi(candidate.api) || (candidate.api === "local-inference" && isTtsLocalModelKey(candidate.id))
				);
			}
			return (
				isTranscriptionApi(candidate.api) || (candidate.api === "local-inference" && isSttModelKey(candidate.id))
			);
		});
		try {
			model = resolveModelRoleValue(selector, fallbackPool, { settings: settingsInstance }).model;
		} catch {}
	}
	if (!model) {
		const names = pool.slice(0, 12).map(candidate => `${candidate.provider}/${candidate.id}`);
		const kind = action === "speak" ? "tts" : "stt";
		throw new ToolError(
			`Unknown ${action === "speak" ? "speech" : "transcription"} model '${selector}'. Available: ${
				names.length > 0 ? names.join(", ") : "none"
			}. Hosted fal models use 'fal/<slug>' — find them with media.job.models("", { kind: "${kind}" }).`,
		);
	}
	if (cfgOffline.get(settingsInstance) && model.provider !== ctx.model?.provider) {
		throw new ToolError(`${model.provider}/${model.id} is not the active session provider in offline mode.`);
	}
	if (action === "speak") {
		const synthesized = modelKind(model) === "tts" && ctx.modelRegistry.getProviderSpeech(model.provider);
		if (!synthesized && model.api !== "local-inference" && !isSpeechApi(model.api))
			throw new ToolError(`${model.provider}/${model.id} cannot synthesize speech.`);
	} else if (model.api !== "local-inference" && !isTranscriptionApi(model.api)) {
		throw new ToolError(`${model.provider}/${model.id} cannot transcribe audio.`);
	}
	return model;
}

/** The one target `selector` names among the catalog and hosted models. */
function selectTarget(
	selector: string,
	action: "speak" | "transcribe",
	available: MediaAvailability,
	ctx: MediaContext,
	settingsInstance: Settings,
): SpeechTarget {
	const speak = action === "speak";
	let hostedId = splitHostedSelector(selector);
	if (hostedId) {
		if (speak) assertNotVoiceArtifact(hostedId);
	} else {
		const role = speak ? "speech" : "dictation";
		const model = resolveCatalogSpeechModel(selector, role, ctx, settingsInstance, action);
		if (model.provider !== STENCIL_PROVIDER || !model.id.startsWith("fal/")) return { kind: "model", model };
		hostedId = model.id;
	}
	const what = `Hosted ${speak ? "speech" : "transcription"} model '${hostedId}'`;
	requireHostedKinds(available, speak ? ["tts", "audio"] : ["stt"], what, ctx);
	return { kind: "hosted", id: hostedId };
}

/**
 * What to try for a request, best first: only an explicit `selector`, else every entry of the role and its fallback
 * chain, then `defaults`. `refusal` is why a job model among the entries cannot run.
 */
function chooseTargets(
	selector: string | undefined,
	action: "speak" | "transcribe",
	available: MediaAvailability,
	ctx: MediaContext,
	settingsInstance: Settings,
	defaults: () => SpeechTarget[],
): { targets: SpeechTarget[]; refusal?: ToolError } {
	const op = `speech.${action}`;
	const routeCtx = { ...ctx, settings: settingsInstance };
	const toTarget = (route: MediaRoute): SpeechTarget =>
		route.kind === "extension"
			? { kind: "hosted", id: route.model, client: route.client }
			: selectTarget(route.model, action, available, ctx, settingsInstance);
	if (selector !== undefined) {
		const route = resolveMediaRoute(op, { model: selector }, available, routeCtx);
		return { targets: [toTarget(route ?? { kind: "catalog", model: selector })] };
	}
	const role = action === "speak" ? "speech" : "dictation";
	const { routes, refusal } = roleRoutes(op, available, routeCtx);
	// The fallback chain of an unset role follows the default model it is a fallback for, even when it lists that model.
	if (routes.length > 0 && !settingsInstance.getModelRole(role)?.trim()) {
		routes.unshift({ kind: "catalog", model: formatModelRoleAlias(role) });
	}
	const listed = new Map<string, SpeechTarget>();
	for (const route of routes) {
		try {
			const target = toTarget(route);
			listed.set(targetLabel(target), target);
		} catch (error) {
			// An entry this action cannot use, such as a cloud model in offline mode, is passed over.
			if (!(error instanceof ToolError)) throw error;
		}
	}
	const others = defaults().filter(target => !listed.has(targetLabel(target)));
	return { targets: [...listed.values(), ...others], refusal };
}

/**
 * Chain entries that may run. Once the user sets the role, omp's own defaults stand in for it only on this device or
 * at a provider the role names: another one would bill an account the user did not choose.
 */
function configuredCandidates(
	role: "speech" | "dictation",
	settingsInstance: Settings,
	candidates: RoleChainCandidate[],
): RoleChainCandidate[] {
	if (!settingsInstance.getModelRole(role)?.trim()) return candidates;
	const providers = roleProviders(role, settingsInstance);
	// A selector without a provider names the one it resolved to.
	for (const { explicit, model } of candidates) if (explicit) providers.add(model.provider);
	return candidates.filter(({ model }) => model.api === "local-inference" || providers.has(model.provider));
}

function noTargetError(role: "speech" | "dictation", settingsInstance: Settings): ToolError {
	const what = role === "speech" ? "speech" : "transcription";
	const configured = settingsInstance.getModelRole(role)?.trim();
	return new ToolError(
		`No ${what} model can run with the current settings${configured ? ` (modelRoles.${role}: ${configured})` : ""}.`,
	);
}

function defaultSpeakTargets(
	settingsInstance: Settings,
	ctx: MediaContext,
	opts: CommonOptions,
	available: MediaAvailability,
): SpeechTarget[] {
	const explicit = hasExplicitRole(settingsInstance, "speech");
	const offline = cfgOffline.get(settingsInstance);
	const wantsMp3 = opts.format !== undefined && opts.format !== "wav";
	const parsedLanguage = opts.language !== undefined ? parseLanguage(opts.language) : undefined;
	const wantsNonEnglish =
		parsedLanguage !== undefined &&
		!parsedLanguage.auto &&
		parsedLanguage.code !== undefined &&
		parsedLanguage.code !== "en";
	let models = configuredCandidates(
		"speech",
		settingsInstance,
		resolveSpeechCandidates(settingsInstance, ctx.modelRegistry, wantsMp3),
	).map(candidate => candidate.model);
	if (!explicit && (wantsMp3 || wantsNonEnglish)) {
		models = [
			...models.filter(model => model.api !== "local-inference"),
			...models.filter(model => model.api === "local-inference"),
		];
	}
	const hostedOk = hostedAllowed(available, ["tts", "audio"], ctx);
	const targets: SpeechTarget[] = [];
	for (const model of models) {
		if (offline && model.provider !== ctx.model?.provider) continue;
		if (model.provider === STENCIL_PROVIDER && model.id.startsWith("fal/")) {
			if (hostedOk) targets.push({ kind: "hosted", id: model.id });
		} else {
			targets.push({ kind: "model", model });
		}
	}
	if (!explicit && hostedOk) for (const id of HOSTED_TTS_FALLBACK) targets.push({ kind: "hosted", id });
	return targets;
}

function defaultTranscribeTargets(
	settingsInstance: Settings,
	ctx: MediaContext,
	options: SttOptions,
	available: MediaAvailability,
): SpeechTarget[] {
	const pool = transcriptionPool(settingsInstance, ctx.modelRegistry);
	const explicit = hasExplicitRole(settingsInstance, "dictation");
	const offline = cfgOffline.get(settingsInstance);
	const hostedStt = hostedAllowed(available, ["stt"], ctx);
	if (explicit) {
		const explicitTargets: SpeechTarget[] = [];
		const chain = resolveRoleChain("dictation", settingsInstance, pool);
		for (const { model } of configuredCandidates("dictation", settingsInstance, chain)) {
			if (offline && model.provider !== ctx.model?.provider) continue;
			if (model.provider === STENCIL_PROVIDER && model.id.startsWith("fal/")) {
				if (hostedStt) explicitTargets.push({ kind: "hosted", id: model.id });
			} else {
				explicitTargets.push({ kind: "model", model });
			}
		}
		return explicitTargets;
	}
	const toTargets = (models: readonly Model[]): SpeechTarget[] => {
		const out: SpeechTarget[] = [];
		for (const model of models) {
			if (offline && model.provider !== ctx.model?.provider) continue;
			out.push({ kind: "model", model });
		}
		return out;
	};
	const localModels = pool.filter(model => model.api === "local-inference");
	const cloudModels = pool.filter(model => isTranscriptionApi(model.api));
	const ordered = [...localModels, ...cloudModels];
	const scribe: SpeechTarget = { kind: "hosted", id: "fal/elevenlabs/speech-to-text/scribe-v2" };
	const wizper: SpeechTarget = { kind: "hosted", id: "fal/wizper" };
	const targets: SpeechTarget[] = [];
	if (options.task?.toLowerCase() === "translate" && hostedStt) targets.push(wizper);
	if (options.diarize || options.tagAudioEvents) {
		targets.push(...toTargets(ordered.filter(model => model.api === "xai-stt")));
		if (hostedStt) targets.push(scribe);
		targets.push(...toTargets(ordered.filter(model => model.api !== "xai-stt")));
		if (hostedStt) targets.push(wizper);
	} else {
		targets.push(...toTargets(ordered));
		if (hostedStt) targets.push(scribe, wizper);
	}
	const seen = new Set<string>();
	return targets.filter(target => {
		const key = target.kind === "model" ? `${target.model.provider}/${target.model.id}` : target.id;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

function parseSttOptions(params: Params): SttOptions {
	const language = readString(params, ...LANGUAGE_ALIASES);
	const diarize = readBooleanOption(params, ...DIARIZE_ALIASES, "speakers");
	const punctuation = readBooleanOption(params, ...PUNCTUATION_ALIASES);
	const prompt = readString(params, "prompt");
	const tagAudioEvents = readBooleanOption(params, ...TAG_AUDIO_ALIASES);
	const task = readString(params, "task");
	const temperature = readNumberOption(params, "temperature");
	return {
		...(language !== undefined && { language }),
		...(diarize !== undefined && { diarize }),
		timestamps: parseTimestampsOption(readParam(params, ...TIMESTAMPS_ALIASES)),
		...(punctuation !== undefined && { punctuation }),
		keyterms: parseKeyterms(readParam(params, ...KEYTERM_ALIASES)),
		...(prompt !== undefined && { prompt }),
		...(tagAudioEvents !== undefined && { tagAudioEvents }),
		...(task !== undefined && { task }),
		...(temperature !== undefined && { temperature }),
		extra: userExtraOf(params),
	};
}

const audioInputValue = (params: Params): string | undefined =>
	unwrapFileInput(readParam(params, ...AUDIO_ALIASES, "input", "file", "src", "source", "path", "url"));

async function runSpeak(
	params: Params,
	available: MediaAvailability,
	callId: string,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
): Promise<MediaActionOutcome> {
	const settingsInstance = ctx.settings ?? defaultSettings;
	const cwd = ctx.sessionManager.getCwd();
	const outputPath = readString(params, ...OUTPUT_ALIASES) ?? mediaOutputOption(params);
	const textValue = readParam(params, "text");
	if (typeof textValue !== "string" || textValue.trim() === "") throw new ToolError("Speech needs text to say.");
	const text = textValue;
	const opts = parseCommonOptions(params, outputPath);
	const selector = readString(params, "model");
	const chosen = chooseTargets(selector, "speak", available, ctx, settingsInstance, () =>
		defaultSpeakTargets(settingsInstance, ctx, opts, available),
	);
	let { targets } = chosen;
	if (selector === undefined && opts.referenceAudio !== undefined) {
		let cloning: SpeechTarget | undefined;
		let { refusal } = chosen;
		if (hasExplicitRole(settingsInstance, "speech")) {
			for (const target of targets) {
				if (target.kind !== "hosted") continue;
				let schema: ModelSchemaEntry;
				try {
					schema = await getModelSchema(target.client ?? mediaClientFor(ctx), target.id, signal);
				} catch (error) {
					// Nothing was sent yet, so a model whose inputs cannot be read only loses its turn.
					if (signal?.aborted || !(error instanceof ToolError)) throw error;
					if (target.client) refusal ??= error;
					continue;
				}
				const field = cloneField(schema);
				if (field === undefined || (field === EMBEDDING_FIELD && !EMBEDDING_FILE.test(opts.referenceAudio)))
					continue;
				cloning = target;
				break;
			}
		}
		if (cloning) {
			targets = [cloning];
		} else {
			// A listed extension that cannot run now says why: another service does not get its request.
			if (refusal) throw refusal;
			requireHostedKinds(available, ["tts", "audio"], "referenceAudio (zero-shot voice cloning)", ctx);
			targets = HOSTED_CLONE_FALLBACK.map(id => ({ kind: "hosted", id }));
		}
	}
	if (targets.length === 0) throw chosen.refusal ?? noTargetError("speech", settingsInstance);
	const first = targets[0]!;
	const cap =
		selector !== undefined
			? first.kind === "hosted"
				? (MODEL_TEXT_CAPS[first.id] ?? MAX_SPEECH_CHARS)
				: first.model.api === "xai-tts"
					? XAI_MAX_TEXT_CHARS
					: MAX_SPEECH_CHARS
			: MAX_SPEECH_CHARS;
	if (text.length > cap)
		throw new ToolError(`text is ${text.length} characters; the limit is ${cap}. Split it into several calls.`);
	const failures: string[] = [];
	for (const target of targets) {
		const label = targetLabel(target);
		const run: SpeakRun = {
			text,
			opts,
			callId,
			ctx,
			cwd,
			...(outputPath !== undefined && { outputPath }),
			signal,
			settingsInstance,
		};
		try {
			return target.kind === "model"
				? await speakCatalogModel(target.model, run)
				: await speakHostedModel(target.id, run, target.client);
		} catch (error) {
			recordCandidateFailure(
				error,
				signal,
				target.kind === "model" && target.model.api === "local-inference",
				label,
				failures,
			);
		}
	}
	throw new ToolError(
		failures.length > 0
			? `No speech model could speak: ${failures.join("; ")}`
			: "No available model matches the speech role.",
	);
}

async function runTranscribe(
	params: Params,
	available: MediaAvailability,
	callId: string,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
): Promise<MediaActionOutcome> {
	const settingsInstance = ctx.settings ?? defaultSettings;
	const cwd = ctx.sessionManager.getCwd();
	const outputPath = readString(params, ...OUTPUT_ALIASES) ?? mediaOutputOption(params);
	const audioValue = audioInputValue(params);
	if (audioValue === undefined) {
		throw new ToolError(
			"Transcription needs audio: a local file path, { path } from another media call, or an https URL.",
		);
	}
	const options = parseSttOptions(params);
	const selector = readString(params, "model");
	const { targets, refusal } = chooseTargets(selector, "transcribe", available, ctx, settingsInstance, () =>
		defaultTranscribeTargets(settingsInstance, ctx, options, available),
	);
	if (targets.length === 0) throw refusal ?? noTargetError("dictation", settingsInstance);
	const failures: string[] = [];
	const skipped: string[] = [];
	let decodeError: string | undefined;
	for (const target of targets) {
		const label = targetLabel(target);
		try {
			let outcome: MediaActionOutcome;
			if (target.kind === "hosted") {
				outcome = await transcribeHostedModel(
					target.id,
					audioValue,
					options,
					outputPath,
					cwd,
					ctx,
					signal,
					target.client,
				);
			} else if (target.model.api === "local-inference") {
				try {
					outcome = await transcribeLocalModel(target.model, audioValue, options, outputPath, cwd, ctx, signal);
				} catch (error) {
					if (error instanceof LocalDecoderUnavailableError && selector === undefined) {
						decodeError = error.message;
						skipped.push("compressed audio routed to cloud STT (no local decoder)");
						continue;
					}
					throw error;
				}
			} else {
				outcome = await transcribeCloudModel(target.model, audioValue, options, outputPath, cwd, ctx, signal);
			}
			return mergeOutcomeAdjustments(outcome, skipped);
		} catch (error) {
			recordCandidateFailure(
				error,
				signal,
				target.kind === "model" && target.model.api === "local-inference",
				label,
				failures,
			);
		}
	}
	if (failures.length > 0) throw new ToolError(`No transcription model could run: ${failures.join("; ")}`);
	if (decodeError !== undefined) throw new ToolError(decodeError);
	throw new ToolError("No available model matches the dictation role.");
}

async function runDialogue(
	params: Params,
	available: MediaAvailability,
	callId: string,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
): Promise<MediaActionOutcome> {
	const cwd = ctx.sessionManager.getCwd();
	const outputPath = readString(params, ...OUTPUT_ALIASES) ?? mediaOutputOption(params);
	const turns = parseDialogueTurns(params);
	const opts: DialogueOptions = { ...parseCommonOptions(params, outputPath), turns };
	const selector = readString(params, "model");
	let targets: string[];
	if (selector !== undefined) {
		const hostedId = splitHostedSelector(selector);
		if (!hostedId) {
			throw new ToolError(
				`media.speech.dialogue needs a hosted fal model; got '${selector}'. Supported: ${Object.keys(DIALOGUE_MODELS).join(", ")}.`,
			);
		}
		assertNotVoiceArtifact(hostedId);
		if (!Object.hasOwn(DIALOGUE_MODELS, hostedId)) {
			throw new ToolError(
				`${hostedId} is not a multi-speaker dialogue model. Supported: ${Object.keys(DIALOGUE_MODELS).join(", ")}.`,
			);
		}
		requireHostedKinds(available, ["tts", "audio"], `Hosted dialogue model '${hostedId}'`, ctx);
		targets = [hostedId];
	} else {
		requireHostedKinds(available, ["tts", "audio"], "media.speech.dialogue", ctx);
		targets = turns.some(turn => turn.referenceAudio !== undefined)
			? [...HOSTED_DIALOGUE_CLONE_FALLBACK]
			: [...HOSTED_DIALOGUE_FALLBACK];
	}
	const materialized: MaterializedFile[] = [];
	for (const turn of turns) {
		if (turn.referenceAudio === undefined) continue;
		const item = await materializeHostedFile(turn.referenceAudio, cwd);
		materialized.push(item);
		turn.referenceAudio = item.value;
	}
	delete opts.referenceAudio;
	const failures: string[] = [];
	try {
		for (const modelId of targets) {
			try {
				return await runBoundHostedJob(mediaClientFor(ctx), modelId, entry => buildHostedDialogue(entry, opts), {
					...(outputPath !== undefined && { outputPath }),
					cwd,
					signal,
				});
			} catch (error) {
				recordCandidateFailure(error, signal, false, modelId, failures);
			}
		}
	} finally {
		await cleanupMaterialized(materialized);
	}
	throw new ToolError(
		failures.length > 0 ? `No dialogue model could speak: ${failures.join("; ")}` : "No dialogue model could run.",
	);
}

async function runConvert(
	params: Params,
	available: MediaAvailability,
	callId: string,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
): Promise<MediaActionOutcome> {
	const cwd = ctx.sessionManager.getCwd();
	const outputPath = readString(params, ...OUTPUT_ALIASES) ?? mediaOutputOption(params);
	const audioValue = audioInputValue(params);
	if (audioValue === undefined)
		throw new ToolError("Voice conversion needs audio: a local file path, { path }, or https URL.");
	const common = parseCommonOptions(params, outputPath);
	const removeNoise = readBooleanOption(params, ...REMOVE_NOISE_ALIASES);
	const mode = readString(params, ...MODE_ALIASES);
	const selector = readString(params, "model");
	let targets: string[];
	if (selector !== undefined) {
		const hostedId = splitHostedSelector(selector);
		if (!hostedId) {
			throw new ToolError(
				`media.speech.convert needs a hosted fal model (${Object.keys(CONVERT_MODELS).join(" or ")}); got '${selector}'.`,
			);
		}
		assertNotVoiceArtifact(hostedId);
		if (!Object.hasOwn(CONVERT_MODELS, hostedId)) {
			throw new ToolError(
				`${hostedId} is not a voice-conversion model. Use ${Object.keys(CONVERT_MODELS).join(" or ")}.`,
			);
		}
		requireHostedKinds(available, ["audio"], `Hosted conversion model '${hostedId}'`, ctx);
		targets = [hostedId];
	} else {
		requireHostedKinds(available, ["audio"], "media.speech.convert", ctx);
		targets = [
			common.referenceAudio !== undefined ? "fal/chatterbox/speech-to-speech" : "fal/elevenlabs/voice-changer",
		];
	}
	const materialized: MaterializedFile[] = [];
	try {
		const audio = await materializeHostedFile(audioValue, cwd);
		materialized.push(audio);
		let reference: MaterializedFile | undefined;
		if (common.referenceAudio !== undefined) {
			reference = await materializeHostedFile(common.referenceAudio, cwd);
			materialized.push(reference);
		}
		const failures: string[] = [];
		for (const modelId of targets) {
			try {
				return await runBoundHostedJob(
					mediaClientFor(ctx),
					modelId,
					entry =>
						buildHostedConvert(
							entry,
							audio.value,
							{
								common,
								...(removeNoise !== undefined && { removeNoise }),
								...(mode !== undefined && { mode }),
							},
							reference?.value,
						),
					{ ...(outputPath !== undefined && { outputPath }), cwd, signal },
				);
			} catch (error) {
				recordCandidateFailure(error, signal, false, modelId, failures);
			}
		}
		throw new ToolError(
			failures.length > 0
				? `No conversion model could run: ${failures.join("; ")}`
				: "No conversion model could run.",
		);
	} finally {
		await cleanupMaterialized(materialized);
	}
}

/** Run one `media.speech` action with healed options across local, cloud and hosted backends. */
export async function runMediaSpeechAction(
	action: MediaSpeechAction,
	params: Record<string, unknown>,
	available: MediaAvailability,
	callId: string,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	throwIfAborted(signal);
	switch (action) {
		case "speak":
			return runSpeak(params, available, callId, ctx, signal);
		case "transcribe":
			return runTranscribe(params, available, callId, ctx, signal);
		case "dialogue":
			return runDialogue(params, available, callId, ctx, signal);
		case "convert":
			return runConvert(params, available, callId, ctx, signal);
		default: {
			const unknownAction: never = action;
			throw new ToolError(`Unknown media.speech action ${JSON.stringify(unknownAction)}.`);
		}
	}
}

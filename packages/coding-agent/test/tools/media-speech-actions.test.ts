import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sttClient } from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import {
	MEDIA_SPEECH_ACTIONS,
	runMediaSpeechAction,
	type MediaSpeechAction,
	sttAvailability,
} from "@oh-my-pi/pi-coding-agent/tools/media/speech";
import type { MediaActionOutcome, MediaAvailability } from "@oh-my-pi/pi-coding-agent/tools/media/types";
import { ttsClient } from "@oh-my-pi/pi-coding-agent/tts/tts-client";
import { encodeWav } from "@oh-my-pi/pi-coding-agent/tts/wav";

function requireModel(provider: GeneratedProvider, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Missing bundled test model: ${provider}/${id}`);
	return model;
}

const ELEVEN_VOICES = [
	"Achernar",
	"Achird",
	"Algenib",
	"Algieba",
	"Alnilam",
	"Aoede",
	"Autonoe",
	"Callirrhoe",
	"Charon",
	"Despina",
	"Enceladus",
	"Erinome",
	"Fenrir",
	"Gacrux",
	"Iapetus",
	"Kore",
	"Laomedeia",
	"Leda",
	"Orus",
	"Pulcherrima",
	"Puck",
	"Rasalgethi",
	"Sadachbia",
	"Sadaltager",
	"Schedar",
	"Sulafat",
	"Umbriel",
	"Vindemiatrix",
	"Zephyr",
	"Zubenelgenubi",
];

const VIBEVOICE_PRESETS = [
	"Alice [EN]",
	"Carter [EN]",
	"Frank [EN]",
	"Mary [EN] (Background Music)",
	"Maya [EN]",
	"Anchen [ZH] (Background Music)",
	"Bowen [ZH]",
	"Xinran [ZH]",
];

const SCHEMAS: Record<string, Record<string, unknown>> = {
	"fal/elevenlabs/tts/eleven-v3": {
		type: "object",
		required: ["text"],
		properties: {
			text: { type: "string" },
			voice: { type: "string", default: "Rachel" },
			language_code: { anyOf: [{ type: "string" }, { type: "null" }] },
			output_format: {
				type: "string",
				default: "mp3_44100_128",
				enum: [
					"mp3_22050_32",
					"mp3_44100_32",
					"mp3_44100_64",
					"mp3_44100_96",
					"mp3_44100_128",
					"mp3_44100_192",
					"pcm_8000",
					"pcm_16000",
					"pcm_22050",
					"pcm_24000",
					"pcm_44100",
					"pcm_48000",
					"ulaw_8000",
					"alaw_8000",
					"opus_48000_32",
					"opus_48000_64",
					"opus_48000_96",
					"opus_48000_128",
					"opus_48000_192",
				],
			},
			timestamps: { type: "boolean", default: false },
		},
	},
	"fal/kokoro/american-english": {
		type: "object",
		properties: {
			speed: { type: "number", default: 1, minimum: 0.1, maximum: 5 },
			voice: {
				type: "string",
				default: "af_heart",
				enum: [
					"af_heart",
					"af_alloy",
					"af_aoede",
					"af_bella",
					"af_jessica",
					"af_kore",
					"af_nicole",
					"af_nova",
					"af_river",
					"af_sarah",
					"af_sky",
					"am_adam",
					"am_echo",
					"am_eric",
					"am_fenrir",
					"am_liam",
					"am_michael",
				],
			},
			prompt: { type: "string", default: "" },
		},
	},
	"fal/kokoro/british-english": {
		type: "object",
		required: ["prompt", "voice"],
		properties: {
			speed: { type: "number", default: 1, minimum: 0.1, maximum: 5 },
			voice: { type: "string", enum: ["bf_alice", "bf_emma", "bf_isabella", "bm_daniel"] },
			prompt: { type: "string" },
		},
	},
	"fal/gemini-tts": {
		type: "object",
		required: ["prompt"],
		properties: {
			voice: { type: "string", enum: ELEVEN_VOICES, default: "Kore" },
			prompt: { type: "string" },
			speakers: {
				anyOf: [
					{
						type: "array",
						items: {
							type: "object",
							required: ["voice", "speaker_id"],
							properties: { voice: { type: "string", enum: ELEVEN_VOICES }, speaker_id: { type: "string" } },
						},
					},
					{ type: "null" },
				],
			},
			language_code: {
				anyOf: [
					{
						type: "string",
						enum: [
							"English (US)",
							"English (UK)",
							"English (Australia)",
							"Portuguese (Brazil)",
							"Portuguese (Portugal)",
							"Chinese Mandarin (China)",
							"Chinese Mandarin (Taiwan)",
							"French (France)",
							"Spanish (Spain)",
							"Japanese (Japan)",
						],
					},
					{ type: "null" },
				],
			},
			output_format: { type: "string", enum: ["wav", "mp3", "ogg_opus"], default: "mp3" },
			style_instructions: { anyOf: [{ type: "string" }, { type: "null" }] },
		},
	},
	"fal/f5-tts": {
		type: "object",
		required: ["gen_text", "ref_audio_url", "model_type"],
		properties: {
			gen_text: { type: "string" },
			ref_text: { type: "string", default: "" },
			model_type: { type: "string", enum: ["F5-TTS", "E2-TTS"] },
			ref_audio_url: { type: "string" },
		},
	},
	"fal/minimax/speech-2.6-hd": {
		type: "object",
		required: ["prompt"],
		properties: {
			prompt: { type: "string" },
			audio_setting: {
				type: "object",
				properties: {
					format: { type: "string", enum: ["mp3", "pcm", "flac"], default: "mp3" },
					bitrate: { type: "integer", enum: [32000, 64000, 128000, 256000], default: 128000 },
					channel: { type: "integer", enum: [1, 2], default: 1 },
					sample_rate: { type: "integer", enum: [8000, 16000, 22050, 24000, 32000, 44100], default: 32000 },
				},
			},
			output_format: { type: "string", enum: ["url", "hex"], default: "hex" },
			voice_setting: {
				type: "object",
				default: {
					vol: 1,
					pitch: 0,
					speed: 1,
					voice_id: "Wise_Woman",
					english_normalization: false,
				},
				properties: {
					vol: { type: "number", default: 1, minimum: 0.01, maximum: 10 },
					pitch: { type: "integer", default: 0, minimum: -12, maximum: 12 },
					speed: { type: "number", default: 1, minimum: 0.5, maximum: 2 },
					emotion: {
						anyOf: [
							{
								type: "string",
								enum: ["happy", "sad", "angry", "fearful", "disgusted", "surprised", "neutral"],
							},
							{ type: "null" },
						],
					},
					voice_id: { type: "string", default: "Wise_Woman" },
					english_normalization: { type: "boolean", default: false },
				},
			},
			language_boost: {
				anyOf: [
					{
						type: "string",
						enum: [
							"Chinese",
							"Chinese,Yue",
							"English",
							"Arabic",
							"Russian",
							"Spanish",
							"French",
							"Portuguese",
							"German",
							"Japanese",
							"Italian",
							"Korean",
							"Nynorsk",
							"auto",
						],
					},
					{ type: "null" },
				],
			},
		},
	},
	"fal/qwen-3-tts/text-to-speech/1.7b": {
		type: "object",
		required: ["text"],
		properties: {
			text: { type: "string" },
			voice: {
				anyOf: [
					{
						type: "string",
						enum: ["Vivian", "Serena", "Uncle_Fu", "Dylan", "Eric", "Ryan", "Aiden", "Ono_Anna", "Sohee"],
					},
					{ type: "null" },
				],
			},
			prompt: { anyOf: [{ type: "string" }, { type: "null" }] },
			language: {
				type: "string",
				default: "Auto",
				enum: [
					"Auto",
					"English",
					"Chinese",
					"Spanish",
					"French",
					"German",
					"Italian",
					"Japanese",
					"Korean",
					"Portuguese",
					"Russian",
				],
			},
			reference_text: { anyOf: [{ type: "string" }, { type: "null" }] },
			speaker_voice_embedding_file_url: { anyOf: [{ type: "string" }, { type: "null" }] },
		},
	},
	"fal/minimax/preview/speech-2.5-hd": {
		type: "object",
		required: ["text"],
		properties: {
			text: { type: "string" },
			output_format: { type: "string", enum: ["url", "hex"], default: "hex" },
			voice_setting: {
				type: "object",
				default: { vol: 1, pitch: 0, speed: 1, voice_id: "Wise_Woman", english_normalization: false },
				properties: {
					vol: { type: "number", default: 1, minimum: 0.01, maximum: 10 },
					pitch: { type: "integer", default: 0, minimum: -12, maximum: 12 },
					speed: { type: "number", default: 1, minimum: 0.5, maximum: 2 },
					emotion: {
						anyOf: [
							{
								type: "string",
								enum: ["happy", "sad", "angry", "fearful", "disgusted", "surprised", "neutral"],
							},
							{ type: "null" },
						],
					},
					voice_id: { type: "string", default: "Wise_Woman" },
					english_normalization: { type: "boolean", default: false },
				},
			},
			audio_setting: {
				type: "object",
				properties: {
					format: { type: "string", enum: ["mp3", "pcm", "flac"], default: "mp3" },
					bitrate: { type: "integer", enum: [32000, 64000, 128000, 256000], default: 128000 },
					channel: { type: "integer", enum: [1, 2], default: 1 },
					sample_rate: { type: "integer", enum: [8000, 16000, 22050, 24000, 32000, 44100], default: 32000 },
				},
			},
		},
	},
	"fal/minimax/voice-design": {
		type: "object",
		required: ["prompt", "preview_text"],
		properties: { prompt: { type: "string" }, preview_text: { type: "string" } },
	},
	"fal/qwen-3-tts/voice-design/1.7b": {
		type: "object",
		required: ["text", "prompt"],
		properties: {
			text: { type: "string" },
			prompt: { type: "string" },
			language: {
				type: "string",
				default: "Auto",
				enum: [
					"Auto",
					"English",
					"Chinese",
					"Spanish",
					"French",
					"German",
					"Italian",
					"Japanese",
					"Korean",
					"Portuguese",
					"Russian",
				],
			},
		},
	},
	"fal/vibevoice": {
		type: "object",
		required: ["script", "speakers"],
		properties: {
			script: { type: "string" },
			seed: { anyOf: [{ type: "integer" }, { type: "null" }] },
			speakers: {
				type: "array",
				items: {
					type: "object",
					properties: {
						preset: { type: "string", enum: VIBEVOICE_PRESETS, default: "Alice [EN]" },
						audio_url: { anyOf: [{ type: "string" }, { type: "null" }] },
					},
				},
			},
		},
	},
	"fal/vibevoice/7b": {
		type: "object",
		required: ["script", "speakers"],
		properties: {
			script: { type: "string" },
			seed: { anyOf: [{ type: "integer" }, { type: "null" }] },
			speakers: {
				type: "array",
				items: {
					type: "object",
					properties: {
						preset: { type: "string", enum: VIBEVOICE_PRESETS, default: "Alice [EN]" },
						audio_url: { anyOf: [{ type: "string" }, { type: "null" }] },
					},
				},
			},
		},
	},
	"fal/chatterbox/text-to-speech": {
		type: "object",
		required: ["text"],
		properties: {
			text: { type: "string" },
			audio_url: {
				anyOf: [{ type: "string" }, { type: "null" }],
				default: "https://storage.googleapis.com/chatterbox-demo-samples/prompts/male_rickmorty.mp3",
			},
		},
	},
	"fal/chatterbox/text-to-speech/multilingual": {
		type: "object",
		required: ["text"],
		properties: {
			text: { type: "string" },
			voice: { type: "string", default: "english" },
			custom_audio_language: {
				anyOf: [
					{
						type: "string",
						enum: [
							"english",
							"arabic",
							"danish",
							"german",
							"greek",
							"spanish",
							"finnish",
							"french",
							"hebrew",
							"hindi",
							"italian",
							"japanese",
							"korean",
							"malay",
							"dutch",
							"norwegian",
							"polish",
							"portuguese",
							"russian",
							"swedish",
							"swahili",
							"turkish",
							"chinese",
						],
					},
					{ type: "null" },
				],
			},
		},
	},
	"fal/elevenlabs/text-to-dialogue/eleven-v3": {
		type: "object",
		required: ["inputs"],
		properties: {
			seed: { anyOf: [{ type: "integer" }, { type: "null" }] },
			inputs: {
				type: "array",
				items: {
					type: "object",
					required: ["text", "voice"],
					properties: { text: { type: "string" }, voice: { type: "string" } },
				},
			},
			language_code: { anyOf: [{ type: "string" }, { type: "null" }] },
		},
	},
	"fal/elevenlabs/voice-changer": {
		type: "object",
		required: ["audio_url"],
		properties: {
			seed: { type: "integer" },
			voice: { type: "string", default: "Rachel" },
			model_id: {
				type: "string",
				enum: ["eleven_multilingual_sts_v2", "eleven_english_sts_v2", "eleven_voice_changer_v2"],
				default: "eleven_multilingual_sts_v2",
			},
			audio_url: { type: "string" },
			output_format: {
				type: "string",
				default: "mp3_44100_128",
				enum: [
					"mp3_44100_128",
					"mp3_44100_192",
					"wav_8000",
					"wav_16000",
					"wav_24000",
					"wav_44100",
					"opus_48000_96",
				],
			},
			voice_changer_mode: { anyOf: [{ type: "string", enum: ["speech", "singing"] }, { type: "null" }] },
			remove_background_noise: { type: "boolean", default: false },
		},
	},
	"fal/chatterbox/speech-to-speech": {
		type: "object",
		required: ["source_audio_url"],
		properties: {
			source_audio_url: { type: "string" },
			target_voice_audio_url: { anyOf: [{ type: "string" }, { type: "null" }] },
		},
	},
	"fal/elevenlabs/speech-to-text/scribe-v2": {
		type: "object",
		required: ["audio_url"],
		properties: {
			diarize: { type: "boolean", default: true },
			keyterms: { type: "array", default: [], items: { type: "string" } },
			audio_url: { type: "string" },
			language_code: { anyOf: [{ type: "string" }, { type: "null" }] },
			tag_audio_events: { type: "boolean", default: true },
		},
	},
	"fal/wizper": {
		type: "object",
		required: ["audio_url"],
		properties: {
			task: { type: "string", enum: ["transcribe", "translate"], default: "transcribe" },
			language: {
				default: "en",
				anyOf: [
					{
						type: "string",
						enum: ["en", "fr", "de", "es", "it", "pt", "ja", "zh", "ko", "ru", "ar"],
					},
					{ type: "null" },
				],
			},
			audio_url: { type: "string" },
			chunk_level: { type: "string", enum: ["segment"], default: "segment" },
			merge_chunks: { type: "boolean", default: true },
			max_segment_len: { type: "integer", default: 29, minimum: 10, maximum: 29 },
		},
	},
};

const AUDIO_BYTES = new Uint8Array([1, 2, 3, 4, 5]);
const HOSTED: MediaAvailability = {
	image: undefined,
	speechTts: [],
	speechStt: [],
	openrouterVideo: false,
	kinds: ["tts", "audio", "stt"],
};
const LOCAL: MediaAvailability = {
	image: undefined,
	speechTts: ["local-inference"],
	speechStt: ["local-inference"],
	openrouterVideo: false,
	kinds: [],
};

interface HostedJobRecord {
	model: string;
	input: Record<string, unknown>;
}

function createFetch(
	options: {
		cloud?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;
		jobResults?: Record<string, unknown>;
		jobOutputs?: Record<string, Record<string, unknown>[]>;
		schemas?: Record<string, Record<string, unknown>>;
	} = {},
): { fetch: FetchImpl; jobs: HostedJobRecord[]; uploads: string[]; schemaRequests: string[] } {
	const jobs: HostedJobRecord[] = [];
	const uploads: string[] = [];
	const schemaRequests: string[] = [];
	const schemas = options.schemas ?? SCHEMAS;
	let uploadSeq = 0;
	const fetchImpl: FetchImpl = async (input, init) => {
		const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const url = new URL(rawUrl);
		if (url.hostname === "upload.test") return new Response(null, { status: 200 });
		if (url.hostname === "files.test") {
			return new Response(AUDIO_BYTES, { status: 200, headers: { "content-type": "audio/mpeg" } });
		}
		if (url.hostname === "cloud.stencil.so") {
			if (init?.method === "POST" && url.pathname === "/v1/media/uploads") {
				uploadSeq++;
				return Response.json({
					upload_url: `https://upload.test/u${uploadSeq}`,
					headers: {},
					url: `https://files.test/uploaded/audio-${uploadSeq}.wav`,
				});
			}
			if (url.pathname.startsWith("/v1/media/models/")) {
				const id = decodeURIComponent(url.pathname.slice("/v1/media/models/".length));
				schemaRequests.push(id);
				const schema = schemas[id];
				if (!schema) {
					return Response.json({ error: { type: "model_not_found", message: `No model ${id}` } }, { status: 404 });
				}
				return Response.json({
					id,
					name: id,
					kind: "tts",
					category: "text-to-speech",
					description: "",
					input_schema: schema,
				});
			}
			if (init?.method === "POST" && url.pathname === "/v1/media/jobs") {
				const body = JSON.parse(String(init.body)) as { model: string; input: Record<string, unknown> };
				jobs.push({ model: body.model, input: body.input });
				const outputs = options.jobOutputs?.[body.model];
				const result = options.jobResults?.[body.model];
				const hasResult = result !== undefined;
				const defaultOutput = {
					url: "https://files.test/out.mp3",
					content_type: "audio/mpeg",
					file_name: "out.mp3",
					field: "audio_file",
				};
				return Response.json({
					id: `job_${jobs.length}`,
					model: body.model,
					status: "succeeded",
					...(outputs !== undefined ? { outputs } : hasResult ? {} : { outputs: [defaultOutput] }),
					...(hasResult ? { result } : {}),
				});
			}
		}
		const response = await options.cloud?.(url, init);
		if (response) return response;
		return Response.json({ error: { type: "invalid_request", message: `Unexpected ${url.href}` } }, { status: 400 });
	};
	return { fetch: fetchImpl, jobs, uploads, schemaRequests };
}

let authStorage: AuthStorage;
let tempDir: string;

beforeEach(async () => {
	authStorage = await AuthStorage.create(":memory:");
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-media-speech-actions-"));
});

afterEach(() => {
	vi.restoreAllMocks();
	authStorage.close();
	fs.rmSync(tempDir, { recursive: true, force: true });
});

function makeContext(settings: Settings, fetchImpl: FetchImpl) {
	const sessionManager = SessionManager.create(tempDir, tempDir);
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { settings });
	return { sessionManager, modelRegistry, model: undefined, settings, fetch: fetchImpl };
}

async function run(
	action: MediaSpeechAction,
	params: Record<string, unknown>,
	available: MediaAvailability,
	settings: Settings,
	fetchImpl: FetchImpl,
): Promise<{ outcome?: MediaActionOutcome; error?: string }> {
	// MediaClient resolves a login before reaching the fixture's fetch, even on a schema-cache hit.
	if (available.kinds.length > 0) await withCredential("stencil", "sk-omp-test");
	try {
		const outcome = await runMediaSpeechAction(
			action,
			params,
			available,
			"call-test",
			makeContext(settings, fetchImpl),
			undefined,
		);
		return { outcome };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

const writeAudio = (name: string, bytes = new Uint8Array([1, 2, 3, 4])) => {
	const file = path.join(tempDir, name);
	fs.writeFileSync(file, bytes);
	return file;
};

const writeWav = (name: string, samples = 2400, sampleRate = 24_000) => {
	const bytes = encodeWav(new Float32Array(samples).fill(0.1), sampleRate);
	const file = path.join(tempDir, name);
	fs.writeFileSync(file, bytes);
	return file;
};

async function withCredential(provider: string, key = `${provider}-test-key`) {
	await authStorage.credentials.set(provider, [{ type: "api_key", key }]);
}

describe("media.speech surface", () => {
	test("exports the four actions and reports STT availability", async () => {
		expect(MEDIA_SPEECH_ACTIONS).toEqual(["speak", "transcribe", "dialogue", "convert"]);
		const settings = Settings.isolated();
		const registry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { settings });
		expect(sttAvailability(settings, registry, undefined)).toContain("local-inference");
		await withCredential("openai");
		await withCredential("xai-oauth");
		const available = sttAvailability(
			settings,
			new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { settings }),
			undefined,
		);
		expect(available).toEqual(["local-inference", "openai-transcriptions", "xai-stt"]);
	});
});

describe("speak", () => {
	test("local speech honors voice and speed, clamps speed, and defaults to settings", async () => {
		const synthesis = spyOn(ttsClient, "synthesize").mockResolvedValue({
			pcm: new Float32Array([0, 0.25, -0.25]),
			sampleRate: 24_000,
		});
		const settings = Settings.isolated();
		const fetch = createFetch().fetch;
		const first = await run(
			"speak",
			{ text: "Hello local", voice: "HADLEY", speed: "2x", language: "fr", outputPath: "voice.wav" },
			LOCAL,
			settings,
			fetch,
		);
		expect(first.error).toBeUndefined();
		expect(synthesis).toHaveBeenCalledWith("phonon-31m", "Hello local", {
			voice: "hadley",
			speed: 1.3,
			signal: undefined,
		});
		expect(first.outcome?.details?.model).toBe("local/phonon-31m");
		expect(first.outcome?.details?.files?.[0]?.path).toBe(path.join(tempDir, "voice.wav"));
		expect(first.outcome?.details?.files?.[0]?.contentType).toBe("audio/wav");
		expect(first.outcome?.details?.adjustments?.some(note => note.includes("speed clamped"))).toBe(true);
		expect(first.outcome?.details?.adjustments?.some(note => note.includes("language"))).toBe(true);

		const configured = Settings.isolated({ "tts.localVoice": "maeve", "tts.localSpeed": 1.1 });
		const second = await run("speak", { text: "Hi" }, LOCAL, configured, fetch);
		expect(second.error).toBeUndefined();
		expect(synthesis).toHaveBeenLastCalledWith("phonon-31m", "Hi", { voice: "maeve", speed: 1.1, signal: undefined });
		expect(second.outcome?.details?.files?.[0]?.path).toContain(path.join("omp-media", "call-test"));
	});

	test("cloud xAI clamps speed, heals language and drops instructions instead of throwing", async () => {
		await withCredential("xai");
		const bodies: Record<string, unknown>[] = [];
		const fetch = createFetch({
			cloud: (url, init) => {
				if (url.href === "https://api.x.ai/v1/tts") {
					bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
					return new Response(AUDIO_BYTES, { status: 200 });
				}
				return undefined;
			},
		}).fetch;
		const settings = Settings.isolated();
		const result = await run(
			"speak",
			{
				text: "Bonjour",
				model: "xai/grok-tts",
				voice: "ara",
				language: "en-US",
				speed: 2,
				instructions: "calm",
				sampleRate: 44100,
				bitRate: 128,
				outputPath: "voice.mp3",
			},
			LOCAL,
			settings,
			fetch,
		);
		expect(result.error).toBeUndefined();
		expect(bodies).toEqual([
			{
				text: "Bonjour",
				voice_id: "ara",
				language: "en",
				speed: 1.5,
				output_format: { codec: "mp3", sample_rate: 44100, bit_rate: 128000 },
			},
		]);
		const adjustments = result.outcome?.details?.adjustments ?? [];
		expect(adjustments.some(note => note.includes("language 'en-US' -> 'en'"))).toBe(true);
		expect(adjustments.some(note => note.includes("speed clamped to 1.5"))).toBe(true);
		expect(adjustments.some(note => note.includes("instructions not supported"))).toBe(true);
		expect(result.outcome?.details?.files?.[0]?.path).toBe(path.join(tempDir, "voice.mp3"));
	});

	test("openai-speech and xiaomi drop unsupported knobs with adjustments", async () => {
		await withCredential("deepinfra");
		await withCredential("xiaomi");
		const bodies: { url: string; body: Record<string, unknown> }[] = [];
		const fetch = createFetch({
			cloud: (url, init) => {
				bodies.push({ url: url.href, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
				if (url.href.endsWith("/chat/completions")) {
					return Response.json({
						choices: [
							{
								message: { audio: { data: Buffer.from(AUDIO_BYTES).toString("base64") } },
							},
						],
					});
				}
				return new Response(AUDIO_BYTES, { status: 200 });
			},
		}).fetch;
		const settings = Settings.isolated();
		const openai = await run(
			"speak",
			{
				text: "Hello cloud",
				model: "deepinfra/hexgrad/Kokoro-82M",
				voice: "sky",
				speed: "1.5",
				language: "en",
				sampleRate: 44100,
				bitRate: 128,
				instructions: "cheerful",
				outputPath: "voice.mp3",
			},
			LOCAL,
			settings,
			fetch,
		);
		expect(openai.error).toBeUndefined();
		const deepInfra = requireModel("deepinfra", "hexgrad/Kokoro-82M");
		expect(bodies[0]!.url).toBe(`${deepInfra.baseUrl}/audio/speech`);
		expect(bodies[0]!.body).toEqual({
			model: "hexgrad/Kokoro-82M",
			input: "Hello cloud",
			response_format: "mp3",
			voice: "sky",
			speed: 1.5,
			instructions: "cheerful",
		});
		const openaiAdjustments = openai.outcome?.details?.adjustments ?? [];
		expect(openaiAdjustments.some(note => note.includes("sampleRate"))).toBe(true);
		expect(openaiAdjustments.some(note => note.includes("bitRate"))).toBe(true);
		expect(openaiAdjustments.some(note => note.includes("language 'en'"))).toBe(true);

		bodies.length = 0;
		const xiaomi = await run(
			"speak",
			{
				text: "Hi",
				model: "xiaomi/mimo-v2.5-tts",
				voice: "default",
				speed: 1.2,
				instructions: "warm",
				outputPath: "mimo.mp3",
			},
			LOCAL,
			settings,
			fetch,
		);
		expect(xiaomi.error).toBeUndefined();
		expect(bodies[0]!.url).toBe("https://api.xiaomimimo.com/v1/chat/completions");
		expect(bodies[0]!.body).toEqual({
			model: "mimo-v2.5-tts",
			messages: [
				{ role: "user", content: "warm" },
				{ role: "assistant", content: "Hi" },
			],
			audio: { format: "mp3", voice: "default" },
		});
		expect(xiaomi.outcome?.details?.adjustments?.some(note => note.includes("speed not supported"))).toBe(true);
	});

	test("hosted eleven-v3 (kind audio) runs through media jobs with compound format healing", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		const result = await run(
			"speak",
			{
				text: "Breaking news from orbit.",
				model: "fal/elevenlabs/tts/eleven-v3",
				voice: "Rachel",
				language: "en-US",
				format: "mp3",
				sampleRate: 44100,
				bitRate: 192,
				timestamps: "true",
				outputPath: "el.mp3",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs).toHaveLength(1);
		expect(mock.jobs[0]!.model).toBe("fal/elevenlabs/tts/eleven-v3");
		expect(mock.jobs[0]!.input).toMatchObject({
			text: "Breaking news from orbit.",
			voice: "Rachel",
			language_code: "en",
			output_format: "mp3_44100_192",
			timestamps: true,
		});
		expect(result.outcome?.details?.model).toBe("fal/elevenlabs/tts/eleven-v3");
		expect(result.outcome?.details?.provider).toBe("fal");
		expect(result.outcome?.details?.jobId).toBe("job_1");
		expect(result.outcome?.details?.files?.[0]?.path).toBe(path.join(tempDir, "el.mp3"));
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("language 'en-US' -> 'en'"))).toBe(true);

		const wavFallback = await run(
			"speak",
			{ text: "Fallback", model: "fal/elevenlabs/tts/eleven-v3", format: "wav" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(wavFallback.error).toBeUndefined();
		expect(mock.jobs[1]!.input.output_format).toBe("mp3_44100_128");
		expect(wavFallback.outcome?.details?.adjustments?.some(note => note.includes("format 'wav' not supported"))).toBe(
			true,
		);
	});

	test("hosted kokoro (kind audio) maps text to prompt, fuzzy-matches voices and defaults required voice", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		const result = await run(
			"speak",
			{ text: "Kokoro hello", model: "fal/kokoro/american-english", voice: "heart", speed: 10 },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({ prompt: "Kokoro hello", voice: "af_heart", speed: 5 });
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("voice 'heart' -> 'af_heart'"))).toBe(
			true,
		);
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("speed clamped to 5"))).toBe(true);

		const british = await run(
			"speak",
			{ text: "British hello", model: "fal/kokoro/british-english" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(british.error).toBeUndefined();
		expect(mock.jobs[1]!.input).toMatchObject({ prompt: "British hello", voice: "bf_alice" });
		expect(british.outcome?.details?.adjustments?.some(note => note.includes("defaulted to 'bf_alice'"))).toBe(true);
	});

	test("hosted gemini-tts builds single-speaker input with language enum and inferred format", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		const result = await run(
			"speak",
			{
				text: "Hello Gemini",
				model: "fal/gemini-tts",
				voice: "kore",
				language: "en-US",
				instructions: "upbeat",
				outputPath: "gemini.wav",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			prompt: "Hello Gemini",
			voice: "Kore",
			language_code: "English (US)",
			style_instructions: "upbeat",
			output_format: "wav",
		});
	});

	test("hosted f5-tts requires referenceAudio, uploads it and defaults model_type", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		writeAudio("sample.wav");
		const result = await run(
			"speak",
			{
				text: "Clone me",
				model: "fal/f5-tts",
				referenceAudio: "sample.wav",
				referenceText: "a reference",
				format: "mp3",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			gen_text: "Clone me",
			ref_audio_url: "https://files.test/uploaded/audio-1.wav",
			model_type: "F5-TTS",
			ref_text: "a reference",
		});
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("model_type"))).toBe(true);
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("format 'mp3' not supported"))).toBe(
			true,
		);

		const missing = await run("speak", { text: "No ref", model: "fal/f5-tts" }, HOSTED, settings, mock.fetch);
		expect(missing.error).toContain("needs referenceAudio");
	});

	test("hosted minimax merges nested settings, forces url output and heals format/units", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		const result = await run(
			"speak",
			{
				text: "Narrate this",
				model: "fal/minimax/speech-2.6-hd",
				voice: "Wise_Woman",
				speed: 1.2,
				pitch: 2.7,
				volume: 1.5,
				emotion: "Happy",
				language: "English",
				format: "mp3",
				sampleRate: 44100,
				bitRate: 128,
				outputPath: "mm.mp3",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			prompt: "Narrate this",
			output_format: "url",
			language_boost: "English",
			voice_setting: {
				vol: 1.5,
				pitch: 3,
				speed: 1.2,
				voice_id: "Wise_Woman",
				english_normalization: false,
				emotion: "happy",
			},
			audio_setting: { format: "mp3", bitrate: 128000, channel: 1, sample_rate: 44100 },
		});
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("pitch rounded"))).toBe(true);
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("emotion 'Happy' -> 'happy'"))).toBe(
			true,
		);

		const wav = await run(
			"speak",
			{ text: "Narrate", model: "fal/minimax/preview/speech-2.5-hd", format: "wav" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(wav.error).toBeUndefined();
		expect(mock.jobs[1]!.input).toMatchObject({ text: "Narrate", output_format: "url" });
		expect((mock.jobs[1]!.input.audio_setting as Record<string, unknown>).format).toBe("mp3");
		expect(wav.outcome?.details?.adjustments?.some(note => note.includes("format 'wav' not supported"))).toBe(true);
	});

	test("voice-design models map instructions to prompt and refuse a missing description", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		const described = await run(
			"speak",
			{ text: "Preview line", model: "fal/minimax/voice-design", instructions: "Warm narrator" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(described.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({ preview_text: "Preview line", prompt: "Warm narrator" });

		const voiceDescription = await run(
			"speak",
			{ text: "Preview line", model: "fal/minimax/voice-design", voice: "A gravelly baritone" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(voiceDescription.error).toBeUndefined();
		expect(mock.jobs[1]!.input).toMatchObject({ preview_text: "Preview line", prompt: "A gravelly baritone" });
		expect(
			voiceDescription.outcome?.details?.adjustments?.some(note => note.includes("used as the voice description")),
		).toBe(true);

		const missing = await run(
			"speak",
			{ text: "Preview line", model: "fal/minimax/voice-design" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(missing.error).toContain("instructions");

		const qwen = await run(
			"speak",
			{ text: "Speak", model: "fal/qwen-3-tts/voice-design/1.7b", instructions: "Calm", language: "English" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(qwen.error).toBeUndefined();
		expect(mock.jobs[2]!.input).toMatchObject({ text: "Speak", prompt: "Calm", language: "English" });
	});

	test("qwen-3-tts maps style prompt/referenceText and refuses non-safetensors referenceAudio", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		const result = await run(
			"speak",
			{
				text: "Hello",
				model: "fal/qwen-3-tts/text-to-speech/1.7b",
				voice: "vivian",
				language: "Chinese",
				instructions: "cheerful",
				referenceText: "ref text",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			text: "Hello",
			voice: "Vivian",
			prompt: "cheerful",
			language: "Chinese",
			reference_text: "ref text",
		});

		writeAudio("voice.wav");
		const badReference = await run(
			"speak",
			{ text: "Hello", model: "fal/qwen-3-tts/text-to-speech/1.7b", referenceAudio: "voice.wav" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(badReference.error).toContain("clone-voice");
		expect(badReference.error).toContain("chatterbox");

		writeAudio("speaker.safetensors");
		const goodReference = await run(
			"speak",
			{ text: "Hello", model: "fal/qwen-3-tts/text-to-speech/1.7b", referenceAudio: "speaker.safetensors" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(goodReference.error).toBeUndefined();
		expect(mock.jobs[1]!.input.speaker_voice_embedding_file_url).toBe("https://files.test/uploaded/audio-1.wav");

		const droppedLanguage = await run(
			"speak",
			{ text: "Hello", model: "fal/qwen-3-tts/text-to-speech/1.7b", language: "Swahili" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(droppedLanguage.error).toBeUndefined();
		expect(droppedLanguage.outcome?.details?.adjustments?.some(note => note.includes("language 'Swahili'"))).toBe(
			true,
		);
	});

	test("hosted zero-shot chatterbox uploads referenceAudio and voice artifacts are refused with media.job guidance", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		writeAudio("sample.wav");
		const result = await run(
			"speak",
			{ text: "Hi", model: "fal/chatterbox/text-to-speech", referenceAudio: "sample.wav" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			text: "Hi",
			audio_url: "https://files.test/uploaded/audio-1.wav",
		});

		for (const artifact of ["fal/qwen-3-tts/clone-voice/1.7b", "fal/kling-video/create-voice"]) {
			const refused = await run("speak", { text: "Hi", model: artifact }, HOSTED, settings, mock.fetch);
			expect(refused.error).toContain("media.job.run");
		}
	});

	test("hosted chatterbox multilingual overloads voice for language or reference audio", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		writeAudio("ref.wav");
		const withRef = await run(
			"speak",
			{
				text: "Bonjour",
				model: "fal/chatterbox/text-to-speech/multilingual",
				referenceAudio: "ref.wav",
				language: "French",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(withRef.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			text: "Bonjour",
			voice: "https://files.test/uploaded/audio-1.wav",
			custom_audio_language: "french",
		});

		const languageOnly = await run(
			"speak",
			{ text: "Hola", model: "fal/chatterbox/text-to-speech/multilingual", language: "Spanish" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(languageOnly.error).toBeUndefined();
		expect(mock.jobs[1]!.input).toMatchObject({ text: "Hola", voice: "spanish" });
	});

	test("hosted vibevoice single-speaker speak defaults the required speaker preset", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		const result = await run("speak", { text: "Solo", model: "fal/vibevoice" }, HOSTED, settings, mock.fetch);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			script: "Solo",
			speakers: [{ preset: "Alice [EN]" }],
		});
	});

	test("speak enforces text caps and resolves unknown models with guidance", async () => {
		const settings = Settings.isolated();
		const local = await run("speak", { text: "a".repeat(15_001) }, LOCAL, settings, createFetch().fetch);
		expect(local.error).toContain("15000");

		const f5 = await run(
			"speak",
			{ text: "a".repeat(5_001), model: "fal/f5-tts" },
			HOSTED,
			settings,
			createFetch().fetch,
		);
		expect(f5.error).toContain("5000");

		const unknown = await run("speak", { text: "Hi", model: "nope/voice" }, LOCAL, settings, createFetch().fetch);
		expect(unknown.error).toContain("Unknown speech model");
		expect(unknown.error).toContain("media.job.models");

		await withCredential("xai");
		const xaiFetch = createFetch({
			cloud: url =>
				url.href === "https://api.x.ai/v1/tts" ? new Response(AUDIO_BYTES, { status: 200 }) : undefined,
		}).fetch;
		const longXai = await run(
			"speak",
			{ text: "x".repeat(20_000), model: "xai/grok-tts", outputPath: "long.mp3" },
			LOCAL,
			settings,
			xaiFetch,
		);
		expect(longXai.error).toBeUndefined();
		expect(longXai.outcome?.details?.files?.[0]?.path).toBe(path.join(tempDir, "long.mp3"));
	});
});

describe("transcribe", () => {
	test("MOSS speaks with the selected voice and transcribes the saved file with speaker labels and keyterms", async () => {
		await withCredential("moss");
		const settings = Settings.isolated();
		const wav = encodeWav(new Float32Array(2400).fill(0.1), 24_000);
		const { fetch } = createFetch({
			cloud: async (url, init) => {
				if (url.href === "https://api.moss.cn/v1/audio/speech") {
					expect(JSON.parse(String(init?.body))).toMatchObject({ voice_id: "custom-voice", language: "Chinese" });
					return new Response(wav, { headers: { "Content-Type": "audio/wav" } });
				}
				expect(url.href).toBe("https://api.moss.cn/v1/audio/transcriptions");
				const form = init?.body;
				if (!(form instanceof FormData)) throw new Error("Expected an audio upload");
				const file = form.get("file");
				if (!(file instanceof File)) throw new Error("Missing synthesized audio");
				expect(wav).toEqual(await file.bytes());
				expect(form.get("keyterms")).toBe('["你好","MOSS"]');
				expect(form.get("diarize")).toBe("true");
				return Response.json({
					text: "你好",
					recording_language: { code: "zh" },
					segments: [
						{ speaker: "S01", text: "你好", start: 0, end: 0.1, words: [{ text: "你好", start: 0, end: 0.1 }] },
					],
				});
			},
		});
		const speech = await run(
			"speak",
			{
				model: "moss/moss-tts-2.0-pro-preview",
				text: "你好",
				voice: "custom-voice",
				language: "Mandarin",
				speed: 1.2,
				outputPath: "voice.wav",
			},
			LOCAL,
			settings,
			fetch,
		);
		expect(speech.error).toBeUndefined();
		expect(speech.outcome?.details?.adjustments?.some(note => note.includes("speed"))).toBe(true);
		const transcript = await run(
			"transcribe",
			{
				model: "moss/moss-transcribe-diarize-pro",
				audio: speech.outcome?.details?.files[0].path,
				language: "en",
				keyterms: ["你好", "MOSS"],
				diarize: true,
				timestamps: "word",
			},
			LOCAL,
			settings,
			fetch,
		);
		expect(transcript.error).toBeUndefined();
		expect(transcript.outcome?.details?.language).toBe("zh");
		expect(transcript.outcome?.details?.adjustments?.some(note => note.includes("language"))).toBe(true);
		expect(transcript.outcome?.details?.words).toMatchObject([{ word: "你好", speaker: "S01" }]);
	});

	test("openai-transcriptions sends multipart fields and writes SRT", async () => {
		await withCredential("openai");
		writeWav("clip.wav");
		let form: FormData | undefined;
		const fetch = createFetch({
			cloud: (url, init) => {
				if (url.href === "https://api.openai.com/v1/audio/transcriptions") {
					form = init?.body as FormData;
					return Response.json({
						text: "Hello world",
						language: "en",
						duration: 2.5,
						segments: [
							{ id: 0, start: 0, end: 1.5, text: "Hello" },
							{ id: 1, start: 1.6, end: 2.5, text: "world" },
						],
						words: [{ word: "Hello", start: 0, end: 1.5 }],
					});
				}
				return undefined;
			},
		}).fetch;
		const result = await run(
			"transcribe",
			{
				model: "openai/gpt-transcribe",
				audio: "clip.wav",
				language: "English",
				timestamps: "word",
				keyterms: ["Stencil", "Phonon"],
				prompt: "Context",
				temperature: 2,
				diarize: true,
				outputPath: "captions.srt",
			},
			LOCAL,
			Settings.isolated(),
			fetch,
		);
		expect(result.error).toBeUndefined();
		expect(form?.get("model")).toBe("gpt-transcribe");
		expect(form?.get("language")).toBe("en");
		expect(form?.get("response_format")).toBe("verbose_json");
		expect(form?.getAll("timestamp_granularities[]")).toEqual(["word"]);
		expect(form?.get("prompt")).toBe("Context");
		expect(form?.get("temperature")).toBe("1");
		expect(result.outcome?.details?.text).toBe("Hello world");
		expect(result.outcome?.details?.segments).toHaveLength(2);
		expect(result.outcome?.details?.files?.[0]?.path).toBe(path.join(tempDir, "captions.srt"));
		expect(result.outcome?.details?.files?.[0]?.contentType).toBe("application/x-subrip");
		const srt = fs.readFileSync(path.join(tempDir, "captions.srt"), "utf8");
		expect(srt).toContain("1\n00:00:00,000 --> 00:00:01,500\nHello");
		expect(srt).toContain("2\n00:00:01,600 --> 00:00:02,500\nworld");
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("temperature clamped"))).toBe(true);
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("diarize"))).toBe(true);
	});

	test("xAI transcription heals unsupported prompt/temperature/segment timestamps and keeps file last", async () => {
		await withCredential("xai-oauth");
		writeWav("clip.wav");
		let form: FormData | undefined;
		const fetch = createFetch({
			cloud: (url, init) => {
				if (url.href === "https://api.x.ai/v1/stt") {
					form = init?.body as FormData;
					return Response.json({
						text: "Bonjour",
						language: "fr",
						duration: 1.2,
						words: [{ text: "Bonjour", start: 0, end: 1.2, speaker: 0 }],
					});
				}
				return undefined;
			},
		}).fetch;
		const result = await run(
			"transcribe",
			{
				model: "xai-oauth/grok-voice-transcribe-2.0",
				audio: "clip.wav",
				language: "fr",
				prompt: "hint",
				temperature: 0.2,
				timestamps: true,
				outputPath: "transcript.txt",
			},
			LOCAL,
			Settings.isolated(),
			fetch,
		);
		expect(result.error).toBeUndefined();
		const keys = [...form!.keys()];
		expect(keys[keys.length - 1]).toBe("file");
		expect(form!.get("model")).toBe("grok-voice-transcribe-2.0");
		expect(form!.get("language")).toBe("fr");
		expect(form!.has("prompt")).toBe(false);
		expect(form!.has("temperature")).toBe(false);
		const words = (result.outcome?.details as { words?: Record<string, unknown>[] } | undefined)?.words;
		expect(words?.[0]).toMatchObject({ word: "Bonjour", start: 0, end: 1.2, speaker: 0 });
		expect(result.outcome?.details?.files?.[0]?.contentType).toBe("text/plain");
		expect(fs.readFileSync(path.join(tempDir, "transcript.txt"), "utf8")).toBe("Bonjour\n");
		const adjustments = result.outcome?.details?.adjustments ?? [];
		expect(adjustments.some(note => note.includes("prompt not supported"))).toBe(true);
		expect(adjustments.some(note => note.includes("temperature not supported"))).toBe(true);
		expect(adjustments.some(note => note.includes("segment timestamps dropped"))).toBe(true);
	});

	test.each([true, false])("routes unpinned diarization with MOSS and Scribe (tagAudioEvents: %s)", async tags => {
		await withCredential("moss");
		writeWav("clip.wav");
		const scribe = "fal/elevenlabs/speech-to-text/scribe-v2";
		const mock = createFetch({
			cloud: () => Response.json({ text: "Hello." }),
			jobResults: { [scribe]: { text: "[laughter] Hello." } },
		});
		const result = await run(
			"transcribe",
			{ audio: "clip.wav", diarize: true, tagAudioEvents: tags },
			{ ...HOSTED, speechStt: ["moss-stt"] },
			Settings.isolated(),
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(result.outcome?.details?.text).toBe(tags ? "[laughter] Hello." : "Hello.");
		if (tags) {
			expect(mock.jobs).toMatchObject([{ model: scribe, input: { diarize: true, tag_audio_events: true } }]);
		} else {
			expect(mock.jobs).toHaveLength(0);
		}
	});

	test("scribe-v2 diarizes words into speaker segments, splits prompt into keyterms and writes SRT/JSON", async () => {
		writeWav("clip.wav");
		const mock = createFetch({
			jobResults: {
				"fal/elevenlabs/speech-to-text/scribe-v2": {
					text: "Hello there. Hi.",
					language_code: "en",
					words: [
						{ text: "Hello", start: 0, end: 0.4, type: "word", speaker_id: "A" },
						{ text: "there.", start: 0.45, end: 0.8, type: "word", speaker_id: "A" },
						{ text: "Hi.", start: 0.9, end: 1.1, type: "word", speaker_id: "B" },
					],
				},
			},
		});
		const settings = Settings.isolated();
		const srt = await run(
			"transcribe",
			{
				model: "fal/elevenlabs/speech-to-text/scribe-v2",
				audio: "clip.wav",
				language: "English",
				diarize: true,
				prompt: "Alpha, Beta",
				tagAudioEvents: false,
				outputPath: "captions.srt",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(srt.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			audio_url: "https://files.test/uploaded/audio-1.wav",
			language_code: "en",
			diarize: true,
			tag_audio_events: false,
			keyterms: ["Alpha", "Beta"],
		});
		expect(srt.outcome?.details?.jobId).toBe("job_1");
		expect(srt.outcome?.details?.segments).toEqual([
			{ start: 0, end: 0.8, text: "Hello there.", speaker: "A" },
			{ start: 0.9, end: 1.1, text: "Hi.", speaker: "B" },
		]);
		expect(srt.outcome?.details?.words).toHaveLength(3);
		const srtText = fs.readFileSync(path.join(tempDir, "captions.srt"), "utf8");
		expect(srtText).toContain("00:00:00,000 --> 00:00:00,800\nHello there.");
		expect(srtText).toContain("00:00:00,900 --> 00:00:01,100\nHi.");

		const json = await run(
			"transcribe",
			{
				model: "fal/elevenlabs/speech-to-text/scribe-v2",
				audio: "clip.wav",
				outputPath: "captions.json",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(json.error).toBeUndefined();
		const parsed = JSON.parse(fs.readFileSync(path.join(tempDir, "captions.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(parsed.text).toBe("Hello there. Hi.");
		expect(parsed.model).toBe("fal/elevenlabs/speech-to-text/scribe-v2");
		expect(parsed.provider).toBe("fal");
		expect(parsed.jobId).toBe("job_2");
		expect(Array.isArray(parsed.segments)).toBe(true);
	});

	test("wizper translate sets nullable auto language and writes WebVTT", async () => {
		writeWav("clip.wav");
		const mock = createFetch({
			jobResults: {
				"fal/wizper": {
					text: "Bonjour tout le monde",
					chunks: [
						{ text: "Bonjour", timestamp: [0, 0.8] },
						{ text: "tout le monde", timestamp: [0.9, 1.8] },
					],
				},
			},
		});
		const result = await run(
			"transcribe",
			{
				model: "fal/wizper",
				audio: "clip.wav",
				task: "translate",
				language: "auto",
				timestamps: true,
				punctuation: true,
				diarize: true,
				outputPath: "captions.vtt",
			},
			HOSTED,
			Settings.isolated(),
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			audio_url: "https://files.test/uploaded/audio-1.wav",
			task: "translate",
			language: null,
			chunk_level: "segment",
		});
		expect(result.outcome?.details?.segments).toEqual([
			{ start: 0, end: 0.8, text: "Bonjour" },
			{ start: 0.9, end: 1.8, text: "tout le monde" },
		]);
		expect(result.outcome?.details?.duration).toBe(1.8);
		expect(result.outcome?.details?.files?.[0]?.contentType).toBe("text/vtt");
		const vtt = fs.readFileSync(path.join(tempDir, "captions.vtt"), "utf8");
		expect(vtt.startsWith("WEBVTT\n\n")).toBe(true);
		expect(vtt).toContain("00:00:00.000 --> 00:00:00.800\nBonjour");
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("punctuation"))).toBe(true);
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("diarize"))).toBe(true);
	});

	test("local on-device transcription decodes WAV, resamples to 16 kHz and drops English-only language", async () => {
		writeWav("clip.wav", 2400, 24_000);
		const transcribe = spyOn(sttClient, "transcribe").mockResolvedValue("hello world");
		const settings = Settings.isolated();
		const fetch = createFetch().fetch;
		const result = await run(
			"transcribe",
			{
				model: "local/fluid-speech-pro",
				audio: "clip.wav",
				language: "English",
				diarize: true,
				timestamps: true,
				outputPath: "out.txt",
			},
			LOCAL,
			settings,
			fetch,
		);
		expect(result.error).toBeUndefined();
		const [modelKey, pcm, options] = transcribe.mock.calls[0]!;
		expect(modelKey).toBe("fluid-speech-pro");
		expect(pcm).toBeInstanceOf(Float32Array);
		expect(pcm.length).toBe(1600);
		expect(options).toEqual({ language: "en", signal: undefined });
		expect(result.outcome?.details?.text).toBe("hello world");
		expect(result.outcome?.details?.duration).toBeCloseTo(0.1, 5);
		expect(result.outcome?.details?.files?.[0]?.path).toBe(path.join(tempDir, "out.txt"));
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("diarize"))).toBe(true);

		const englishOnly = await run(
			"transcribe",
			{ model: "local/parakeet-tdt-0.6b-v2", audio: "clip.wav", language: "French" },
			LOCAL,
			settings,
			fetch,
		);
		expect(englishOnly.error).toBeUndefined();
		expect(transcribe.mock.calls[1]![2]).toEqual({ signal: undefined });
		expect(englishOnly.outcome?.details?.adjustments?.some(note => note.includes("English-only"))).toBe(true);
	});

	test("transcribe needs audio and rejects unknown models", async () => {
		const settings = Settings.isolated();
		const fetch = createFetch().fetch;
		expect((await run("transcribe", {}, LOCAL, settings, fetch)).error).toContain("needs audio");
		expect((await run("transcribe", { audio: "missing.wav" }, LOCAL, settings, fetch)).error).toContain(
			"Input file not found",
		);
		const unknown = await run("transcribe", { audio: "missing.wav", model: "nope/stt" }, LOCAL, settings, fetch);
		expect(unknown.error).toContain("Unknown transcription model");
	});
});

describe("dialogue", () => {
	test("elevenlabs dialogue parses a script string and speakers map", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		const result = await run(
			"dialogue",
			{
				model: "fal/elevenlabs/text-to-dialogue/eleven-v3",
				turns: "Alice: Hi there\nBob: Hello back",
				speakers: { Alice: "Rachel", Bob: "Adam" },
				language: "English",
				seed: "42",
				outputPath: "scene.mp3",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			inputs: [
				{ text: "Hi there", voice: "Rachel" },
				{ text: "Hello back", voice: "Adam" },
			],
			language_code: "en",
			seed: 42,
		});
		expect(result.outcome?.details?.files?.[0]?.path).toBe(path.join(tempDir, "scene.mp3"));

		const arrayTurns = await run(
			"dialogue",
			{
				model: "fal/elevenlabs/text-to-dialogue/eleven-v3",
				turns: [{ text: "One" }, { text: "Two" }, { text: "Three" }],
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(arrayTurns.error).toBeUndefined();
		expect(mock.jobs[1]!.input.inputs).toEqual([
			{ text: "One", voice: "Rachel" },
			{ text: "Two", voice: "Adam" },
			{ text: "Three", voice: "Antoni" },
		]);
	});

	test("selected vibevoice/7b builds per-speaker reference audio and presets", async () => {
		writeAudio("host.wav");
		const mock = createFetch();
		const settings = Settings.isolated();
		const result = await run(
			"dialogue",
			{
				turns: [
					{ speaker: "Host", text: "Welcome", referenceAudio: "host.wav" },
					{ speaker: "Guest", voice: "carter", text: "Thanks" },
				],
				outputPath: "pod.mp3",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.model).toBe("fal/vibevoice/7b");
		expect(mock.jobs[0]!.input).toMatchObject({
			script: "Host: Welcome\nGuest: Thanks",
			speakers: [{ audio_url: "https://files.test/uploaded/audio-1.wav" }, { preset: "Carter [EN]" }],
		});
		expect(result.outcome?.details?.adjustments?.some(note => note.includes("voice 'carter' -> 'Carter [EN]'"))).toBe(
			true,
		);
	});

	test("gemini dialogue maps speakers, instructions and output format", async () => {
		const mock = createFetch();
		const settings = Settings.isolated();
		const result = await run(
			"dialogue",
			{
				model: "fal/gemini-tts",
				turns: [
					{ speaker: "Host", voice: "kore", text: "Ready?" },
					{ speaker: "Guest", voice: "puck", text: "Let's go." },
				],
				instructions: "cheerful",
				format: "wav",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.input).toMatchObject({
			prompt: "Host: Ready?\nGuest: Let's go.",
			speakers: [
				{ speaker_id: "Host", voice: "Kore" },
				{ speaker_id: "Guest", voice: "Puck" },
			],
			style_instructions: "cheerful",
			output_format: "wav",
		});
	});

	test("dialogue and convert require hosted access", async () => {
		const settings = Settings.isolated();
		const fetch = createFetch().fetch;
		const noLogin: MediaAvailability = { ...LOCAL, kinds: [] };
		expect((await run("dialogue", { turns: [{ text: "Hi" }] }, noLogin, settings, fetch)).error).toContain(
			"Stencil login",
		);
		expect(
			(
				await run(
					"dialogue",
					{ model: "fal/kokoro/american-english", turns: [{ text: "Hi" }] },
					HOSTED,
					settings,
					fetch,
				)
			).error,
		).toContain("not a multi-speaker dialogue model");
	});
});

describe("convert", () => {
	test("elevenlabs voice-changer maps mode, noise removal and compound output format", async () => {
		writeAudio("take.wav");
		const mock = createFetch({
			jobOutputs: {
				"fal/elevenlabs/voice-changer": [
					{
						url: "https://files.test/out.wav",
						content_type: "audio/wav",
						file_name: "out.wav",
						field: "audio_file",
					},
				],
			},
		});
		const settings = Settings.isolated();
		const result = await run(
			"convert",
			{
				model: "fal/elevenlabs/voice-changer",
				audio: "take.wav",
				voice: "Rachel",
				mode: "singing",
				removeNoise: true,
				format: "wav",
				sampleRate: 24000,
				seed: "7",
				outputPath: "converted.wav",
			},
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.model).toBe("fal/elevenlabs/voice-changer");
		expect(mock.jobs[0]!.input).toMatchObject({
			audio_url: "https://files.test/uploaded/audio-1.wav",
			voice: "Rachel",
			voice_changer_mode: "singing",
			model_id: "eleven_voice_changer_v2",
			remove_background_noise: true,
			output_format: "wav_24000",
			seed: 7,
		});
	});

	test("referenceAudio routes convert to chatterbox speech-to-speech and uploads both files", async () => {
		writeAudio("source.wav");
		writeAudio("target.wav");
		const mock = createFetch({
			jobOutputs: {
				"fal/chatterbox/speech-to-speech": [
					{
						url: "https://files.test/out.wav",
						content_type: "audio/wav",
						file_name: "out.wav",
						field: "audio_file",
					},
				],
			},
		});
		const settings = Settings.isolated();
		const result = await run(
			"convert",
			{ audio: "source.wav", referenceAudio: "target.wav", outputPath: "converted.wav" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(result.error).toBeUndefined();
		expect(mock.jobs[0]!.model).toBe("fal/chatterbox/speech-to-speech");
		expect(mock.jobs[0]!.input).toEqual({
			source_audio_url: "https://files.test/uploaded/audio-1.wav",
			target_voice_audio_url: "https://files.test/uploaded/audio-2.wav",
		});
		expect(result.outcome?.details?.files?.[0]?.path).toBe(path.join(tempDir, "converted.wav"));

		const missing = await run(
			"convert",
			{ model: "fal/chatterbox/speech-to-speech", audio: "source.wav" },
			HOSTED,
			settings,
			mock.fetch,
		);
		expect(missing.error).toContain("needs referenceAudio");

		const noLogin = await run("convert", { audio: "source.wav" }, LOCAL, settings, mock.fetch);
		expect(noLogin.error).toContain("Stencil login");
	});
});

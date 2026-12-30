import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { prompt } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sttClient } from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import { runMediaSpeechAction } from "@oh-my-pi/pi-coding-agent/tools/media/speech";
import type { MediaActionOutcome, MediaAvailability, MediaFile } from "@oh-my-pi/pi-coding-agent/tools/media/types";
import {
	MAX_SPEECH_CHARS,
	resolveSpeechCandidates,
	speechAvailability,
} from "@oh-my-pi/pi-coding-agent/tools/media-speech";
import { ttsClient } from "@oh-my-pi/pi-coding-agent/tts/tts-client";
import { encodeWav } from "@oh-my-pi/pi-coding-agent/tts/wav";
import mediaSpeechDocumentation from "../../src/prompts/tools/media-speech.md" with { type: "text" };

function requireModel(provider: GeneratedProvider, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Missing bundled test model: ${provider}/${id}`);
	return model;
}

const local = requireModel("local", "phonon-31m");
const xai = requireModel("xai", "grok-tts");
const deepInfra = requireModel("deepinfra", "hexgrad/Kokoro-82M");
const AUDIO_OK = () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });

let authStorage: AuthStorage;
let tempDir: string;

beforeEach(async () => {
	authStorage = await AuthStorage.create(":memory:");
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-media-speech-"));
});

afterEach(() => {
	vi.restoreAllMocks();
	authStorage.close();
	fs.rmSync(tempDir, { recursive: true, force: true });
});

const exists = (name: string) => fs.existsSync(path.join(tempDir, name));
/** Settings pinning the speech role to `role` with the given fallback chain. */
const pinned = (role: string, chain: string[] = []) =>
	Settings.isolated({ modelRoles: { speech: role }, "retry.fallbackChains": { speech: chain } });

function registry(settings: Settings, modelsPath = path.join(tempDir, "models.yml")): ModelRegistry {
	return new ModelRegistry(authStorage, modelsPath, { settings });
}

const availabilityFor = (
	speechTts: MediaAvailability["speechTts"] = [],
	kinds: MediaAvailability["kinds"] = [],
): MediaAvailability => ({
	image: undefined,
	speechTts,
	speechStt: [],
	openrouterVideo: false,
	kinds,
});

interface SpeakOptions {
	available?: MediaAvailability;
	fetch?: FetchImpl;
	sessionModel?: Model;
	speechTts?: MediaAvailability["speechTts"];
	kinds?: MediaAvailability["kinds"];
}

interface SpeakResult {
	error?: string;
	outcome?: MediaActionOutcome;
	text?: string;
	model?: string;
	file?: MediaFile;
	adjustments?: string[];
	bodies: Record<string, unknown>[];
	urls: string[];
}

/** Run a speech request; `bodies` collects each JSON request body sent through `respond`. */
async function speak(
	settings: Settings,
	params: Record<string, unknown>,
	respond: (body: Record<string, unknown>, url: string) => Response = AUDIO_OK,
	models?: ModelRegistry,
	options: SpeakOptions = {},
): Promise<SpeakResult> {
	const modelRegistry = models ?? registry(settings);
	const bodies: Record<string, unknown>[] = [];
	const urls: string[] = [];
	const fetchImpl =
		options.fetch ??
		(async (input, init) => {
			if (typeof init?.body !== "string") throw new Error("Expected JSON request body");
			const body = JSON.parse(init.body) as Record<string, unknown>;
			bodies.push(body);
			urls.push(String(input));
			return respond(body, String(input));
		});
	const ctx = {
		sessionManager: SessionManager.create(tempDir, tempDir),
		modelRegistry,
		model: options.sessionModel,
		settings,
		fetch: fetchImpl,
	};
	const available =
		options.available ??
		availabilityFor(
			options.speechTts ?? speechAvailability(settings, modelRegistry, options.sessionModel),
			options.kinds,
		);
	const callId = `call-${path.basename(tempDir)}`;
	try {
		const outcome = await runMediaSpeechAction("speak", params, available, callId, ctx, undefined);
		const details = outcome.details;
		const text = outcome.content[0]?.type === "text" ? outcome.content[0].text : "";
		return {
			outcome,
			text,
			model: details?.model,
			file: details?.files?.[0],
			adjustments: details?.adjustments,
			bodies,
			urls,
		};
	} catch (cause) {
		return { error: cause instanceof Error ? cause.message : String(cause), bodies, urls };
	}
}

const mockLocalSynthesis = () =>
	spyOn(ttsClient, "synthesize").mockResolvedValue({ pcm: new Float32Array([0, 0.25, -0.25]), sampleRate: 24_000 });

describe("speech role candidate ordering", () => {
	test("hoists available default cloud candidates ahead of local for MP3 only", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const settings = Settings.isolated();
		const models = (mp3: boolean) => resolveSpeechCandidates(settings, registry(settings), mp3).map(c => c.model);
		expect(models(false)).toEqual([local, xai]);
		expect(models(true)).toEqual([xai, local]);
	});

	test("keeps an explicitly configured local candidate ahead of paid MP3 candidates", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const settings = Settings.isolated({ modelRoles: { speech: "local/phonon-31m" } });
		const candidates = resolveSpeechCandidates(settings, registry(settings), true);
		expect(candidates.map(c => [c.model, c.explicit])).toEqual([
			[local, true],
			[xai, false],
		]);
	});
});

describe("speech availability", () => {
	test("reports role defaults and explicit-only backends, and follows offline mode", async () => {
		const available = (settings: Settings, sessionModel?: Model) =>
			speechAvailability(settings, registry(settings), sessionModel);
		expect(available(Settings.isolated())).toEqual(["local-inference"]);
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		expect(available(Settings.isolated())).toEqual(["local-inference", "xai-tts"]);
		// An explicitly pinned backend is reported alongside the default local backend.
		expect(available(pinned("xai/grok-tts"))).toEqual(["local-inference", "xai-tts"]);
		// A backend only reachable by an explicit model selector is reported too.
		await authStorage.credentials.set("deepinfra", [{ type: "api_key", key: "deepinfra-test-key" }]);
		expect(available(Settings.isolated())).toEqual(["local-inference", "openai-speech", "xai-tts"]);
		const offline = Settings.isolated({ "models.offline": true });
		expect(available(offline)).toEqual([]);
		expect(available(offline, local)).toEqual(["local-inference"]);
		expect(available(offline, xai)).toEqual(["xai-tts"]);
	});
});

describe("speech requests", () => {
	test("without a file name, speaks on-device ahead of a paid model, into a temporary directory", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		mockLocalSynthesis();
		const { file, bodies } = await speak(Settings.isolated(), { text: "Anywhere" });
		expect(bodies).toEqual([]);
		expect(file?.path).toEndWith(path.join("omp-media", `call-${path.basename(tempDir)}`, "speech.wav"));
		expect(fs.statSync(file!.path).size).toBe(file!.size);
		fs.rmSync(path.dirname(file!.path), { recursive: true });
	});

	test("refuses blank and over-long text before asking any model", async () => {
		const synthesis = mockLocalSynthesis();
		expect((await speak(Settings.isolated(), { text: "  " })).error).toContain("needs text");
		const long = await speak(Settings.isolated(), { text: "a".repeat(MAX_SPEECH_CHARS + 1) });
		expect(long.error).toContain(String(MAX_SPEECH_CHARS));
		expect(synthesis).not.toHaveBeenCalled();
	});

	test("a failed on-device synthesis does not start a paid model", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		spyOn(ttsClient, "synthesize").mockResolvedValue(null);
		const { error, bodies } = await speak(Settings.isolated(), { text: "Hello", output_path: "voice.wav" });
		expect(error).toContain("On-device speech failed");
		expect(bodies).toEqual([]);
	});

	test("uses the default local model for WAV output at the configured speed", async () => {
		const synthesis = mockLocalSynthesis();
		const { text, model, file, bodies } = await speak(Settings.isolated({ "tts.localSpeed": 1.2 }), {
			text: "Hello locally",
			language: "en",
			output_path: "voice.wav",
		});
		expect(bodies).toEqual([]);
		expect(model).toBe("local/phonon-31m");
		expect(text).toContain("voice harper");
		expect(file).toMatchObject({ path: path.join(tempDir, "voice.wav"), contentType: "audio/wav" });
		expect(synthesis).toHaveBeenCalledWith("phonon-31m", "Hello locally", {
			voice: "harper",
			speed: 1.2,
			signal: undefined,
		});
		expect(exists("voice.wav")).toBe(true);
	});

	test("uses the selected openai-speech endpoint and model id", async () => {
		await authStorage.credentials.set("deepinfra", [{ type: "api_key", key: "deepinfra-test-key" }]);
		const { file, bodies, urls } = await speak(pinned(`${deepInfra.provider}/${deepInfra.id}`), {
			text: "Hello cloud",
			voice: "sky",
			language: "en",
			output_path: "voice.mp3",
		});
		expect(urls).toEqual([`${deepInfra.baseUrl}/audio/speech`]);
		expect(bodies).toEqual([{ model: deepInfra.id, input: "Hello cloud", response_format: "mp3", voice: "sky" }]);
		expect(file).toMatchObject({ path: path.join(tempDir, "voice.mp3"), size: 3, contentType: "audio/mpeg" });
	});

	test("an explicit model selector overrides the configured speech role", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const synthesis = mockLocalSynthesis();
		const { model, bodies } = await speak(pinned("local/phonon-31m"), {
			text: "Override",
			model: "xai/grok-tts",
			voice: "ara",
			language: "en",
			output_path: "override.mp3",
		});
		expect(model).toBe("xai/grok-tts");
		expect(bodies).toEqual([{ text: "Override", voice_id: "ara", language: "en" }]);
		expect(synthesis).not.toHaveBeenCalled();
	});

	test("sends the requested language to xAI, which rejects payloads without one", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const { model, bodies } = await speak(pinned(`${xai.provider}/${xai.id}`), {
			text: "Bonjour",
			voice: "ara",
			language: "fr",
			output_path: "voice.mp3",
		});
		expect(bodies).toEqual([{ text: "Bonjour", voice_id: "ara", language: "fr" }]);
		expect(model).toBe("xai/grok-tts");
	});

	test("does not fall back when the explicit speech fallback chain is empty", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const synthesis = mockLocalSynthesis();
		const { error } = await speak(
			pinned(`${xai.provider}/${xai.id}`),
			{ text: "No fallback", language: "en", output_path: "voice.mp3" },
			() => new Response("temporarily unavailable", { status: 503 }),
		);
		expect(error).toContain("xai/grok-tts");
		expect(synthesis).not.toHaveBeenCalled();
	});

	test("advances from a cloud HTTP error to the next local candidate", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const synthesis = mockLocalSynthesis();
		const { model, text } = await speak(
			Settings.isolated(),
			{ text: "Fall back locally", language: "en", output_path: "voice.mp3" },
			() => new Response("rate limited", { status: 429 }),
		);
		expect(model).toBe("local/phonon-31m");
		expect(text).toContain("only returns WAV");
		expect(synthesis).toHaveBeenCalledWith("phonon-31m", "Fall back locally", {
			voice: "harper",
			speed: 1,
			signal: undefined,
		});
		expect([exists("voice.wav"), exists("voice.mp3")]).toEqual([true, false]);
	});

	test("offline speech stays on the session provider and rejects other providers", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const synthesis = mockLocalSynthesis();
		const settings = Settings.isolated({ "models.offline": true });
		const offline = await speak(
			settings,
			{ text: "Offline voice", language: "en", output_path: "offline.mp3" },
			AUDIO_OK,
			undefined,
			{ sessionModel: xai },
		);
		expect(offline.error).toBeUndefined();
		expect(offline.model).toBe("xai/grok-tts");
		expect(offline.bodies).toEqual([{ text: "Offline voice", voice_id: "eve", language: "en" }]);
		expect(synthesis).not.toHaveBeenCalled();

		const noSession = await speak(settings, { text: "Offline" });
		expect(noSession.error).toContain("No speech model");

		const wrongProvider = await speak(
			settings,
			{ text: "Offline local", model: "local/phonon-31m" },
			AUDIO_OK,
			undefined,
			{ sessionModel: xai },
		);
		expect(wrongProvider.error).toContain("offline");
		expect(synthesis).not.toHaveBeenCalled();

		const hostedOffline = await speak(
			settings,
			{ text: "Offline hosted", model: "fal/gemini-tts" },
			AUDIO_OK,
			undefined,
			{ sessionModel: xai, kinds: ["tts", "audio"] },
		);
		expect(hostedOffline.error).toContain("offline");
		expect(synthesis).not.toHaveBeenCalled();
	});
});

describe("omp pass speech models", () => {
	const id = "fal/gemini-tts";
	const geminiSchema = {
		type: "object",
		required: ["prompt"],
		properties: { prompt: { type: "string" } },
	};

	/** A registry whose Stencil Cloud lists one chat model and one fal speech model. */
	async function pass(settings: Settings): Promise<ModelRegistry> {
		await authStorage.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
		const models = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
			settings,
			fetch: async input => {
				const url = new URL(String(input));
				if (url.pathname === "/v1/models") {
					return Response.json({ data: [{ id: "google/gemini-4-neon", capabilities: ["streaming"] }] });
				}
				const speech = url.pathname === "/v1/media/models" && url.searchParams.get("kind") === "tts";
				return Response.json({ data: speech ? [{ id, name: "Gemini TTS", kind: "tts" }] : [], next_cursor: null });
			},
		});
		await models.refreshProvider("stencil", "online");
		return models;
	}

	test("a discovered fal speech model runs through media jobs, never the OpenAI speech endpoint", async () => {
		const settings = pinned(`stencil/${id}`);
		const models = await pass(settings);
		const synthesis = mockLocalSynthesis();
		const wav = new Uint8Array(Buffer.from("RIFF\0\0\0\0WAVEfmt "));
		const jobBodies: Record<string, unknown>[] = [];
		const requests: string[] = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			const url = new URL(String(input));
			requests.push(`${init?.method ?? "GET"} ${url.hostname}${url.pathname}`);
			if (url.hostname === "cloud.stencil.so" && url.pathname.startsWith("/v1/media/models/")) {
				return Response.json({ id, input_schema: geminiSchema });
			}
			if (url.hostname === "cloud.stencil.so" && url.pathname === "/v1/media/jobs" && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { input: Record<string, unknown> };
				jobBodies.push(body);
				return Response.json({
					id: "job_pass_1",
					model: id,
					status: "succeeded",
					outputs: [
						{
							url: "https://files.test/out.wav",
							content_type: "audio/wav",
							file_name: "out.wav",
							field: "audio_file",
						},
					],
				});
			}
			if (url.hostname === "files.test") {
				return new Response(wav, { status: 200, headers: { "content-type": "audio/wav" } });
			}
			throw new Error(`Unexpected request: ${url.href}`);
		};
		const result = await speak(settings, { text: "Hello pass", output_path: "voice.mp3" }, AUDIO_OK, models, {
			fetch: fetchImpl,
			kinds: ["tts", "audio"],
		});
		expect(result.error).toBeUndefined();
		expect(result.model).toBe(id);
		expect(jobBodies).toHaveLength(1);
		expect(jobBodies[0]).toMatchObject({ model: id, input: { prompt: "Hello pass" } });
		expect(requests.some(request => request.includes("/v1/media/jobs"))).toBe(true);
		expect(requests.some(request => request.includes("/audio/speech"))).toBe(false);
		expect(synthesis).not.toHaveBeenCalled();
		// The model answered WAV, so the file is saved as one.
		expect(result.file?.contentType).toBe("audio/wav");
		expect([exists("voice.wav"), exists("voice.mp3")]).toEqual([true, false]);

		const unset = Settings.isolated();
		expect(resolveSpeechCandidates(unset, models, true).map(({ model }) => model.id)).not.toContain(id);
		expect(models.getAvailable().map(model => model.id)).not.toContain(id);
	});

	test("does not pay another model for a hosted job whose outcome is uncertain", async () => {
		const settings = pinned(`stencil/${id}`, ["local/phonon-31m"]);
		const models = await pass(settings);
		const synthesis = mockLocalSynthesis();
		const requests: string[] = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			const url = new URL(String(input));
			requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
			if (url.pathname.startsWith("/v1/media/models/")) {
				return Response.json({ id, input_schema: geminiSchema });
			}
			if (url.pathname === "/v1/media/jobs" && init?.method === "POST") {
				return Response.json(
					{ error: { type: "job_running", message: "running", jobId: "job_9" } },
					{ status: 504 },
				);
			}
			throw new Error(`Unexpected request: ${url.href}`);
		};
		const { error } = await speak(settings, { text: "Slow", output_path: "voice.wav" }, AUDIO_OK, models, {
			fetch: fetchImpl,
			kinds: ["tts", "audio"],
		});
		expect(error).toContain("job_9");
		expect(requests.filter(request => request.includes("/v1/media/jobs"))).toHaveLength(1);
		expect(synthesis).not.toHaveBeenCalled();
	});
});

describe("configured gateway speech models", () => {
	function gateway(settings: Settings): ModelRegistry {
		const modelsPath = path.join(tempDir, "models.yml");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					gw: {
						baseUrl: "https://gateway.example/v1",
						api: "openai-completions",
						apiKey: "gw-test-key",
						models: [
							{ id: "gemini/flash-tts", api: "openai-speech", voice: "kore", speechFormats: ["wav"] },
							{ id: "openai/tts-1", api: "openai-speech" },
						],
					},
				},
			}),
		);
		return registry(settings, modelsPath);
	}

	test("sends the model's default voice and requests WAV from a WAV-only model asked for MP3", async () => {
		const settings = pinned("gw/gemini/flash-tts");
		const { text, bodies } = await speak(
			settings,
			{ text: "Hello gateway", output_path: "voice.mp3" },
			AUDIO_OK,
			gateway(settings),
		);
		expect(bodies).toEqual([
			{ model: "gemini/flash-tts", input: "Hello gateway", response_format: "wav", voice: "kore" },
		]);
		expect(text).toContain("voice kore");
		expect([exists("voice.wav"), exists("voice.mp3")]).toEqual([true, false]);
	});

	test("an explicit voice outranks the model default, and a model without one sends no voice", async () => {
		const settings = pinned("gw/gemini/flash-tts", ["gw/openai/tts-1"]);
		const models = gateway(settings);
		const respond = (body: Record<string, unknown>) =>
			body.model === "gemini/flash-tts" ? new Response("upstream down", { status: 500 }) : AUDIO_OK();

		const explicit = await speak(settings, { text: "One", voice: "puck", output_path: "one.wav" }, respond, models);
		expect(explicit.text).toContain("voice puck");
		expect(explicit.bodies.map(body => [body.model, body.voice])).toEqual([
			["gemini/flash-tts", "puck"],
			["openai/tts-1", "puck"],
		]);

		const implicit = await speak(settings, { text: "Two", output_path: "two.wav" }, respond, models);
		expect(implicit.bodies[1]).not.toHaveProperty("voice");
	});

	test("reports a 2xx JSON error body as a failure instead of writing it as audio", async () => {
		const settings = pinned("gw/gemini/flash-tts");
		const { error } = await speak(
			settings,
			{ text: "Hello gateway", output_path: "voice.wav" },
			() => Response.json({ error: { message: "voice is required", code: 400 } }),
			gateway(settings),
		);
		expect(error).toContain("voice is required");
		expect(exists("voice.wav")).toBe(false);
	});
});

describe("transcription routing", () => {
	test("offline transcription stays on the session provider and rejects other providers", async () => {
		await authStorage.credentials.set("xai-oauth", [{ type: "api_key", key: "xai-test-key" }]);
		const wavPath = path.join(tempDir, "clip.wav");
		fs.writeFileSync(wavPath, encodeWav(new Float32Array(1600).fill(0.1), 16_000));
		const localTranscribe = spyOn(sttClient, "transcribe").mockResolvedValue("local transcript");
		const settings = Settings.isolated({ "models.offline": true });
		const sessionModel = requireModel("xai-oauth", "grok-voice-transcribe-2.0");
		const models = registry(settings);
		let xaiCalls = 0;
		const fetchImpl: FetchImpl = async input => {
			const url = new URL(String(input));
			if (url.href === "https://api.x.ai/v1/stt") {
				xaiCalls++;
				return Response.json({
					text: "bonjour",
					language: "fr",
					duration: 1,
					words: [{ text: "bonjour", start: 0, end: 1 }],
				});
			}
			throw new Error(`Unexpected request: ${url.href}`);
		};
		const ctx = {
			sessionManager: SessionManager.create(tempDir, tempDir),
			modelRegistry: models,
			model: sessionModel,
			settings,
			fetch: fetchImpl,
		};
		const available = availabilityFor(speechAvailability(settings, models, sessionModel));
		const outcome = await runMediaSpeechAction(
			"transcribe",
			{ audio: wavPath },
			available,
			"call-stt",
			ctx,
			undefined,
		);
		expect(outcome.details?.model).toBe("xai-oauth/grok-voice-transcribe-2.0");
		expect(outcome.details?.text).toBe("bonjour");
		expect(xaiCalls).toBe(1);
		expect(localTranscribe).not.toHaveBeenCalled();

		const error = await runMediaSpeechAction(
			"transcribe",
			{ audio: wavPath, model: "local/fluid-speech-pro" },
			available,
			"call-stt",
			ctx,
			undefined,
		).then(
			() => undefined,
			(cause: Error) => cause.message,
		);
		expect(error).toContain("offline");
		expect(localTranscribe).not.toHaveBeenCalled();
	});
});

describe("media-speech help", () => {
	test("local-only docs stay provider-agnostic and hide hosted actions", () => {
		const localOnly = prompt.render(mediaSpeechDocumentation, {
			tts: true,
			stt: true,
			hosted_tts: false,
			hosted_stt: false,
			hosted_audio: false,
			speech_local: true,
			stt_local: true,
		});
		expect(localOnly).toContain("media.speech.speak");
		expect(localOnly).toContain("media.speech.transcribe");
		expect(localOnly).not.toContain("media.speech.dialogue");
		expect(localOnly).not.toContain("media.speech.convert");
		expect(localOnly).not.toMatch(/xai|grok|elevenlabs|fal\//i);
	});

	test("hosted docs mention hosted actions and transcription models only when available", () => {
		const hosted = prompt.render(mediaSpeechDocumentation, {
			tts: false,
			stt: true,
			hosted_tts: false,
			hosted_stt: true,
			hosted_audio: true,
			speech_local: false,
			stt_local: false,
		});
		expect(hosted).toContain("media.speech.dialogue");
		expect(hosted).toContain("media.speech.convert");
		expect(hosted).toContain("fal/elevenlabs/speech-to-text/scribe-v2");
		expect(hosted).toContain("media.speech.transcribe");
		expect(hosted).not.toContain("media.speech.speak");
	});
});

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
import { resolveSpeechCandidates, ttsTool } from "@oh-my-pi/pi-coding-agent/tools/tts";
import { ttsClient } from "@oh-my-pi/pi-coding-agent/tts/tts-client";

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
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tts-chain-"));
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

/** Run the tts tool; `bodies` collects each JSON request body sent through `respond`. */
async function speak(
	settings: Settings,
	params: { text: string; output_path: string; voice_id?: string; language?: string },
	respond: (body: Record<string, unknown>, url: string) => Response = AUDIO_OK,
	models?: ModelRegistry,
) {
	const bodies: Record<string, unknown>[] = [];
	const urls: string[] = [];
	const fetchImpl: FetchImpl = async (input, init) => {
		if (typeof init?.body !== "string") throw new Error("Expected JSON request body");
		const body = JSON.parse(init.body) as Record<string, unknown>;
		bodies.push(body);
		urls.push(String(input));
		return respond(body, String(input));
	};
	const result = await ttsTool.execute("tts", params, undefined, {
		sessionManager: SessionManager.create(tempDir, tempDir),
		modelRegistry: models ?? registry(settings),
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort() {},
		settings,
		fetch: fetchImpl,
	});
	return { result, bodies, urls };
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

describe("tts speech chain execution", () => {
	test("uses the default local model for WAV output at the configured speed", async () => {
		const synthesis = mockLocalSynthesis();
		const { result, bodies } = await speak(Settings.isolated({ "tts.localSpeed": 1.2 }), {
			text: "Hello locally",
			language: "en",
			output_path: "voice.wav",
		});
		expect(bodies).toEqual([]);
		expect(result.details).toMatchObject({ backend: "local-inference", voiceId: "phonon-31m/harper", codec: "wav" });
		expect(synthesis).toHaveBeenCalledWith("phonon-31m", "Hello locally", {
			voice: "harper",
			speed: 1.2,
			signal: undefined,
		});
		expect(exists("voice.wav")).toBe(true);
	});

	test("uses the selected openai-speech endpoint and model id", async () => {
		await authStorage.credentials.set("deepinfra", [{ type: "api_key", key: "deepinfra-test-key" }]);
		const { result, bodies, urls } = await speak(pinned(`${deepInfra.provider}/${deepInfra.id}`), {
			text: "Hello cloud",
			voice_id: "sky",
			language: "en",
			output_path: "voice.mp3",
		});
		expect(result.isError).not.toBe(true);
		expect(urls).toEqual([`${deepInfra.baseUrl}/audio/speech`]);
		expect(bodies).toEqual([{ model: deepInfra.id, input: "Hello cloud", response_format: "mp3", voice: "sky" }]);
		expect(result.details).toMatchObject({ backend: "openai-speech", codec: "mp3" });
	});

	test("sends the requested language to xAI, which rejects payloads without one", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const { result, bodies } = await speak(pinned(`${xai.provider}/${xai.id}`), {
			text: "Bonjour",
			voice_id: "ara",
			language: "fr",
			output_path: "voice.mp3",
		});
		expect(bodies).toEqual([{ text: "Bonjour", voice_id: "ara", language: "fr" }]);
		expect(result.details).toMatchObject({ backend: "xai-tts", codec: "mp3" });
	});

	test("does not fall back when the explicit speech fallback chain is empty", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const synthesis = mockLocalSynthesis();
		const { result } = await speak(
			pinned(`${xai.provider}/${xai.id}`),
			{ text: "No fallback", language: "en", output_path: "voice.mp3" },
			() => new Response("temporarily unavailable", { status: 503 }),
		);
		expect(result.isError).toBe(true);
		expect(synthesis).not.toHaveBeenCalled();
	});

	test("advances from a cloud HTTP error to the next local candidate", async () => {
		await authStorage.credentials.set("xai", [{ type: "api_key", key: "xai-test-key" }]);
		const synthesis = mockLocalSynthesis();
		const { result } = await speak(
			Settings.isolated(),
			{ text: "Fall back locally", language: "en", output_path: "voice.mp3" },
			() => new Response("rate limited", { status: 429 }),
		);
		expect(result.details).toMatchObject({ backend: "local-inference", codec: "wav" });
		expect(synthesis).toHaveBeenCalledWith("phonon-31m", "Fall back locally", {
			voice: "harper",
			speed: 1,
			signal: undefined,
		});
		expect([exists("voice.wav"), exists("voice.mp3")]).toEqual([true, false]);
	});
});

describe("omp pass speech models", () => {
	const id = "fal/fal-ai/gemini-tts";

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

	test("the speech role runs a discovered fal model, which no default or chat list picks up", async () => {
		const settings = pinned(`stencil/${id}`);
		const models = await pass(settings);
		const wav = new Uint8Array(Buffer.from("RIFF\0\0\0\0WAVEfmt "));
		const { result, bodies, urls } = await speak(
			settings,
			{ text: "Hello pass", output_path: "voice.mp3" },
			() => new Response(wav),
			models,
		);
		expect(urls).toEqual(["https://cloud.stencil.so/v1/audio/speech"]);
		expect(bodies).toEqual([{ model: id, input: "Hello pass", response_format: "mp3" }]);
		// The model answered WAV, so the file is saved as one.
		expect(result.details).toMatchObject({ codec: "wav", backend: "openai-speech" });
		expect([exists("voice.wav"), exists("voice.mp3")]).toEqual([true, false]);

		const unset = Settings.isolated();
		expect(resolveSpeechCandidates(unset, models, true).map(({ model }) => model.id)).not.toContain(id);
		expect(models.getAvailable().map(model => model.id)).not.toContain(id);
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
		const { result, bodies } = await speak(
			settings,
			{ text: "Hello gateway", output_path: "voice.mp3" },
			AUDIO_OK,
			gateway(settings),
		);
		expect(bodies).toEqual([
			{ model: "gemini/flash-tts", input: "Hello gateway", response_format: "wav", voice: "kore" },
		]);
		expect(result.details).toMatchObject({ voiceId: "kore", codec: "wav", backend: "openai-speech" });
		expect([exists("voice.wav"), exists("voice.mp3")]).toEqual([true, false]);
	});

	test("an explicit voice_id outranks the model default, and a model without one sends no voice", async () => {
		const settings = pinned("gw/gemini/flash-tts", ["gw/openai/tts-1"]);
		const models = gateway(settings);
		const respond = (body: Record<string, unknown>) =>
			body.model === "gemini/flash-tts" ? new Response("upstream down", { status: 500 }) : AUDIO_OK();

		const explicit = await speak(
			settings,
			{ text: "One", voice_id: "puck", output_path: "one.wav" },
			respond,
			models,
		);
		expect(explicit.result.details).toMatchObject({ voiceId: "puck" });
		expect(explicit.bodies.map(body => [body.model, body.voice])).toEqual([
			["gemini/flash-tts", "puck"],
			["openai/tts-1", "puck"],
		]);

		const implicit = await speak(settings, { text: "Two", output_path: "two.wav" }, respond, models);
		expect(implicit.bodies[1]).not.toHaveProperty("voice");
	});

	test("reports a 2xx JSON error body as a failure instead of writing it as audio", async () => {
		const settings = pinned("gw/gemini/flash-tts");
		const { result } = await speak(
			settings,
			{ text: "Hello gateway", output_path: "voice.wav" },
			() => Response.json({ error: { message: "voice is required", code: 400 } }),
			gateway(settings),
		);
		expect(result.isError).toBe(true);
		expect(exists("voice.wav")).toBe(false);
	});
});

/** Which backend `media.speech.speak` and `transcribe` pick from `model` and the speech/dictation roles: no real requests. */
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaKind } from "@oh-my-pi/pi-coding-agent/stencil/media-roster";
import { sttClient } from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import { mediaAvailability } from "@oh-my-pi/pi-coding-agent/tools/media/availability";
import type { MediaJobsDefinition, SpeechDefinition } from "@oh-my-pi/pi-coding-agent/tools/media/extension-definition";
import { runMediaSpeechAction } from "@oh-my-pi/pi-coding-agent/tools/media/speech";
import { ttsClient } from "@oh-my-pi/pi-coding-agent/tts/tts-client";
import { encodeWav } from "@oh-my-pi/pi-coding-agent/tts/wav";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

type Submitted = { model: string; input: Record<string, unknown> };

let dir: TempDir;
let auth: AuthStorage;
let registry: ModelRegistry;
let submitted: Submitted[];
let requests: string[];

beforeEach(() => {
	dir = TempDir.createSync("@omp-media-speech-roles-");
	auth = createInMemoryAuthStorage();
	registry = new ModelRegistry(auth);
	submitted = [];
	requests = [];
});

afterEach(() => {
	vi.restoreAllMocks();
	registry.clearSourceRegistrations("ext-acme");
	auth.close();
	dir.removeSync();
});

const register = (config: ProviderConfigInput, name = "acme") => registry.registerProvider(name, config, "ext-acme");

/** One `tts`, one `stt` and one `video` job model, finished on submission. */
function jobs(overrides: Partial<MediaJobsDefinition> = {}): MediaJobsDefinition {
	return {
		models: [
			{
				id: "say",
				name: "Say",
				kind: "tts",
				inputSchema: {
					type: "object",
					required: ["text"],
					properties: { text: { type: "string" }, ref_audio_url: { type: "string" } },
				},
			},
			{
				id: "hear",
				name: "Hear",
				kind: "stt",
				inputSchema: { type: "object", required: ["audio"], properties: { audio: { type: "string" } } },
			},
			{ id: "clip", name: "Clip", kind: "video", inputSchema: { type: "object", properties: {} } },
		],
		submit: async ({ model, input }) => {
			submitted.push({ model, input });
			return model === "hear"
				? { id: "1", model, status: "succeeded", result: { text: "heard by acme" } }
				: {
						id: "1",
						model,
						status: "succeeded",
						outputs: [{ data: new Uint8Array([1, 2, 3]), contentType: "audio/mpeg", field: "audio" }],
					};
		},
		get: async id => ({ id, model: "say", status: "succeeded" }),
		upload: async ({ path: file }) => `https://acme.invalid/${path.basename(file)}`,
		...overrides,
	};
}

/** A provider with one catalog speech model spoken by its own `speech` hook. */
function voice(synthesize: SpeechDefinition["synthesize"]): ProviderConfigInput {
	return {
		baseUrl: "https://acme.invalid/v1",
		apiKey: "sk-acme",
		api: "acme-voice-api",
		speech: { capabilities: { formats: ["wav"] }, synthesize },
		models: [
			{
				id: "voice",
				name: "Acme Voice",
				kind: "tts",
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 0,
			},
		],
	};
}

const refuseRequests: FetchImpl = async input => {
	requests.push(String(input));
	return new Response("refused", { status: 400 });
};

function roles(modelRoles: Record<string, string>, chains?: Record<string, string[]>): Settings {
	return Settings.isolated({ modelRoles, ...(chains && { "retry.fallbackChains": chains }) });
}

async function run(
	action: "speak" | "transcribe",
	params: Record<string, unknown>,
	settings = Settings.isolated(),
	hostedKinds: readonly MediaKind[] = [],
) {
	const { details } = await runMediaSpeechAction(
		action,
		{ outputPath: action === "speak" ? "out/" : undefined, ...params },
		mediaAvailability(settings, registry, undefined, hostedKinds),
		"call",
		{
			sessionManager: SessionManager.inMemory(dir.path()),
			modelRegistry: registry,
			model: undefined,
			settings,
			fetch: refuseRequests,
		},
	);
	return { model: details?.model, provider: details?.provider, text: details?.text };
}

const mockLocalSpeech = () =>
	spyOn(ttsClient, "synthesize").mockResolvedValue({ pcm: new Float32Array([0, 0.25]), sampleRate: 24_000 });

async function writeClip(): Promise<string> {
	const file = path.join(dir.path(), "clip.wav");
	await Bun.write(file, encodeWav(new Float32Array(1600).fill(0.1), 16_000));
	return file;
}

describe("speech role", () => {
	it("runs an extension's job model named by the role, and by an explicit model over the role", async () => {
		const local = mockLocalSpeech();
		register({ apiKey: "sk-acme", mediaJobs: jobs() });
		const byRole = await run("speak", { text: "Hi" }, roles({ speech: "acme/say" }));
		expect(byRole).toMatchObject({ model: "acme/say", provider: "acme" });
		const explicit = await run("speak", { text: "Hi", model: "acme/say" }, roles({ speech: "local/phonon-31m" }));
		expect(explicit).toMatchObject({ model: "acme/say", provider: "acme" });
		expect(submitted).toEqual([
			{ model: "say", input: { text: "Hi" } },
			{ model: "say", input: { text: "Hi" } },
		]);
		expect(local).not.toHaveBeenCalled();
	});

	it.each(["local/phonon-31m", "acme/plain"])(
		"clones on Stencil Cloud when the role %s cannot clone",
		async speech => {
			const local = mockLocalSpeech();
			await auth.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
			const inputSchema = { type: "object", required: ["text"], properties: { text: { type: "string" } } };
			register({
				apiKey: "sk-acme",
				mediaJobs: jobs({ models: [{ id: "plain", name: "Plain", kind: "tts", inputSchema }] }),
			});
			const params = { text: "Hi", referenceAudio: await writeClip() };
			// The test server refuses every request, so only its address shows where the sample's job went.
			await expect(run("speak", params, roles({ speech }), ["tts"])).rejects.toThrow();
			expect(decodeURIComponent(requests[0] ?? "")).toContain("fal/chatterbox/text-to-speech");
			requests = [];
			await expect(run("speak", { ...params, model: speech }, roles({ speech }), ["tts"])).rejects.toThrow(
				/not (support|accept) referenceAudio/,
			);
			expect(requests).toEqual([]);
			expect(submitted).toEqual([]);
			expect(local).not.toHaveBeenCalled();
		},
	);

	it("lets an explicit catalog model override an extension role", async () => {
		mockLocalSpeech();
		register({ apiKey: "sk-acme", mediaJobs: jobs() });
		const spoken = await run("speak", { text: "Hi", model: "local/phonon-31m" }, roles({ speech: "acme/say" }));
		expect(spoken.model).toBe("local/phonon-31m");
		expect(submitted).toEqual([]);
	});

	it("clones a voice on the extension the role names", async () => {
		register({ apiKey: "sk-acme", mediaJobs: jobs() });
		const referenceAudio = await writeClip();
		await run("speak", { text: "Hi", referenceAudio }, roles({ speech: "acme/say" }));
		expect(submitted).toEqual([
			{ model: "say", input: { text: "Hi", ref_audio_url: "https://acme.invalid/clip.wav" } },
		]);
	});

	it("speaks on this device, with no other vendor, when the role cannot run", async () => {
		mockLocalSpeech();
		await auth.credentials.set("xai", [{ type: "api_key", key: "sk-xai" }]);
		await auth.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
		const settings = roles({ speech: "acme/say" });
		const local = "local/phonon-31m";
		// Not registered at all, then registered without a credential.
		expect((await run("speak", { text: "Hi" }, settings)).model).toBe(local);
		register({ mediaJobs: jobs() });
		expect((await run("speak", { text: "Hi" }, settings)).model).toBe(local);
		expect(submitted).toEqual([]);
		expect(requests).toEqual([]);
	});

	it("names why the role cannot run when nothing may stand in for it", async () => {
		register({ mediaJobs: jobs() });
		await auth.credentials.set("xai", [{ type: "api_key", key: "sk-xai" }]);
		const settings = roles({ speech: "acme/say" }, { speech: [] });
		await expect(run("speak", { text: "Hi" }, settings)).rejects.toThrow(/no credential/);
		expect(requests).toEqual([]);
	});

	it("falls back to the default model of the role's own provider only", async () => {
		const local = mockLocalSpeech();
		await auth.credentials.set("xai", [{ type: "api_key", key: "sk-xai" }]);
		await auth.credentials.set("xai-oauth", [{ type: "api_key", key: "sk-oauth" }]);
		registry = new ModelRegistry(auth);
		local.mockRejectedValue(new Error("no local voice"));
		// mp3 orders omp's cloud defaults before the on-device one.
		const speak = run("speak", { text: "Hi", format: "mp3" }, roles({ speech: "xai/retired-tts" }));
		await expect(speak).rejects.toThrow();
		expect(requests).toHaveLength(1);
	});

	it("does not run a second model after a job was sent, even a configured one", async () => {
		const local = mockLocalSpeech();
		let attempts = 0;
		register({
			apiKey: "sk-acme",
			mediaJobs: jobs({
				submit: async () => {
					attempts++;
					throw Object.assign(new Error("overloaded"), { status: 503 });
				},
			}),
		});
		const settings = roles({ speech: "acme/say" }, { speech: ["local/phonon-31m"] });
		await expect(run("speak", { text: "Hi" }, settings)).rejects.toThrow(/may still run and be billed/);
		expect(attempts).toBe(1);
		expect(local).not.toHaveBeenCalled();
	});

	it("skips an unavailable extension for the next model the user configured", async () => {
		mockLocalSpeech();
		register({ mediaJobs: jobs() });
		const settings = roles({ speech: "acme/say" }, { speech: ["local/phonon-31m"] });
		expect((await run("speak", { text: "Hi" }, settings)).model).toBe("local/phonon-31m");
		expect(submitted).toEqual([]);
	});

	it("goes from a failing speech hook to a configured fallback, or on-device without one", async () => {
		mockLocalSpeech();
		register(
			voice(async () => {
				throw Object.assign(new Error("overloaded"), { status: 503 });
			}),
		);
		expect((await run("speak", { text: "Hi" }, roles({ speech: "acme/voice" }))).model).toBe("local/phonon-31m");
		const only = roles({ speech: "acme/voice" }, { speech: [] });
		await expect(run("speak", { text: "Hi" }, only)).rejects.toThrow(/acme\/voice/);
		const chained = roles({ speech: "acme/voice" }, { speech: ["local/phonon-31m"] });
		expect((await run("speak", { text: "Hi" }, chained)).model).toBe("local/phonon-31m");
	});

	it("speaks with the speech hook of a provider that also registers media jobs", async () => {
		register({
			...voice(async () => ({ audio: new Uint8Array([1]), format: "wav" })),
			mediaJobs: jobs(),
		});
		for (const spoken of [
			await run("speak", { text: "Hi" }, roles({ speech: "acme/voice" })),
			await run("speak", { text: "Hi", model: "acme/voice" }),
		]) {
			expect(spoken).toMatchObject({ model: "acme/voice", provider: "acme" });
		}
		expect(submitted).toEqual([]);
	});

	it("keeps the on-device default when no role is set", async () => {
		mockLocalSpeech();
		register({ apiKey: "sk-acme", mediaJobs: jobs() });
		expect((await run("speak", { text: "Hi" })).model).toBe("local/phonon-31m");
		expect(submitted).toEqual([]);
	});
});

describe("dictation role", () => {
	it("uploads a local file to the extension the role names, into its own audio field", async () => {
		const local = spyOn(sttClient, "transcribe").mockResolvedValue("heard locally");
		register({ apiKey: "sk-acme", mediaJobs: jobs() });
		const heard = await run("transcribe", { audio: await writeClip() }, roles({ dictation: "acme/hear" }));
		expect(heard).toMatchObject({ model: "acme/hear", provider: "acme", text: "heard by acme" });
		expect(submitted).toEqual([{ model: "hear", input: { audio: "https://acme.invalid/clip.wav" } }]);
		expect(local).not.toHaveBeenCalled();
	});

	it("transcribes on-device when the role or an explicit model says so", async () => {
		spyOn(sttClient, "transcribe").mockResolvedValue("heard locally");
		register({ apiKey: "sk-acme", mediaJobs: jobs() });
		const audio = await writeClip();
		const model = "local/fluid-speech-pro";
		expect((await run("transcribe", { audio }, roles({ dictation: model }))).model).toBe(model);
		expect((await run("transcribe", { audio, model }, roles({ dictation: "acme/hear" }))).model).toBe(model);
		expect(submitted).toEqual([]);
	});

	it("transcribes on this device, with no other vendor, when the role cannot run or its request fails", async () => {
		spyOn(sttClient, "transcribe").mockResolvedValue("heard locally");
		const audio = await writeClip();
		const local = "local/fluid-speech-pro";
		expect((await run("transcribe", { audio }, roles({ dictation: "acme/hear" }))).model).toBe(local);
		expect(requests).toEqual([]);

		await auth.credentials.set("openai", [{ type: "api_key", key: "sk-openai" }]);
		await auth.credentials.set("xai-oauth", [{ type: "api_key", key: "sk-xai" }]);
		registry = new ModelRegistry(auth);
		const openai = registry
			.getAvailable("all")
			.find(model => model.provider === "openai" && model.api === "openai-transcriptions");
		if (!openai) throw new Error("no bundled OpenAI transcription model");
		const role = `${openai.provider}/${openai.id}`;
		expect((await run("transcribe", { audio }, roles({ dictation: role }))).model).toBe(local);
		await expect(run("transcribe", { audio }, roles({ dictation: role }, { dictation: [] }))).rejects.toThrow(role);
		expect(new Set(requests.map(url => new URL(url).hostname))).toEqual(new Set([new URL(openai.baseUrl).hostname]));
	});
});

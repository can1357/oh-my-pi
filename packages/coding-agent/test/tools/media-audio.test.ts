import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type MediaAudioAction, runMediaAudioAction } from "@oh-my-pi/pi-coding-agent/tools/media/audio";
import type { MediaActionOutcome, MediaAvailability, MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media/types";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const TOKEN = "sk-omp-test";
const AVAILABLE: MediaAvailability = {
	image: undefined,
	speechTts: [],
	speechStt: [],
	openrouterVideo: false,
	kinds: ["audio"],
};

const CONTAINER_FORMATS = ["mp3", "wav", "flac", "ogg", "opus", "m4a", "aac"];
const ELEVEN_FORMATS = [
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
];
const NULLABLE_STRING = { anyOf: [{ type: "string" }, { type: "null" }] };
const NULLABLE_INTEGER = { anyOf: [{ type: "integer" }, { type: "null" }] };

const MINIMAX_SETTING = (formats: string[], rates: number[]) => ({
	type: "object",
	properties: {
		format: { type: "string", enum: formats, default: formats[0] },
		bitrate: { type: "integer", enum: [32000, 64000, 128000, 256000], default: 256000 },
		sample_rate: { type: "integer", enum: rates, default: 44100 },
	},
});

const SCHEMAS: Record<string, Record<string, unknown>> = {
	"fal/elevenlabs/sound-effects/v2": {
		type: "object",
		required: ["text"],
		properties: {
			text: { type: "string" },
			loop: { type: "boolean", default: false },
			output_format: { type: "string", enum: ELEVEN_FORMATS, default: "mp3_44100_128" },
			duration_seconds: { anyOf: [{ type: "number", minimum: 0.5, maximum: 22 }, { type: "null" }] },
			prompt_influence: { type: "number", minimum: 0, maximum: 1, default: 0.3 },
			enable_safety_checker: { type: "boolean", default: true },
		},
	},
	"fal/stable-audio-3/small/sfx/text-to-audio": {
		type: "object",
		required: ["prompt"],
		properties: {
			prompt: { type: "string" },
			duration: { type: "number", minimum: 1, maximum: 120, default: 30 },
			output_format: { type: "string", enum: CONTAINER_FORMATS, default: "mp3" },
			bitrate: { type: "string", default: "192k" },
			negative_prompt: { type: "string", default: "" },
			guidance_scale: { type: "number", minimum: 0, maximum: 25, default: 1 },
			num_inference_steps: { type: "integer", minimum: 1, maximum: 100, default: 8 },
			seed: NULLABLE_INTEGER,
			enable_prompt_expansion: { type: "boolean", default: false },
			enable_safety_checker: { type: "boolean", default: true },
			sync_mode: { type: "boolean", default: false },
		},
	},
	"fal/ltx-2.3-quality/text-to-audio": {
		type: "object",
		required: ["prompt"],
		properties: {
			prompt: { type: "string" },
			num_frames: { type: "integer", minimum: 9, maximum: 481, default: 121 },
			frames_per_second: { type: "number", minimum: 1, maximum: 60, default: 24 },
			guidance_scale: { type: "number", minimum: 1, maximum: 20, default: 1 },
			negative_prompt: { type: "string", default: "" },
			num_inference_steps: { type: "integer", minimum: 8, maximum: 30, default: 15 },
			seed: NULLABLE_INTEGER,
			enable_prompt_expansion: { type: "boolean", default: false },
			sync_mode: { type: "boolean", default: false },
		},
	},
	"fal/ltx-2.3-quality/text-to-audio/lora": {
		type: "object",
		required: ["loras", "prompt"],
		properties: {
			prompt: { type: "string" },
			loras: {
				type: "array",
				items: {
					type: "object",
					required: ["path"],
					properties: { path: { type: "string" }, scale: { type: "number" } },
				},
			},
			num_frames: { type: "integer", minimum: 9, maximum: 481, default: 121 },
			frames_per_second: { type: "number", minimum: 1, maximum: 60, default: 24 },
		},
	},
	"fal/elevenlabs/music": {
		type: "object",
		properties: {
			prompt: NULLABLE_STRING,
			output_format: { type: "string", enum: ELEVEN_FORMATS, default: "mp3_44100_128" },
			music_length_ms: {
				anyOf: [{ type: "integer", minimum: 3000, maximum: 600000 }, { type: "null" }],
			},
			force_instrumental: { type: "boolean", default: false },
			composition_plan: { anyOf: [{ type: "object" }, { type: "null" }] },
			respect_sections_durations: { type: "boolean", default: true },
			enable_safety_checker: { type: "boolean", default: true },
		},
	},
	"fal/minimax-music/v2.6": {
		type: "object",
		required: ["prompt"],
		properties: {
			prompt: { type: "string" },
			lyrics: { type: "string", default: "" },
			is_instrumental: { type: "boolean", default: false },
			lyrics_optimizer: { type: "boolean", default: false },
			audio_setting: MINIMAX_SETTING(["mp3", "wav", "pcm"], [16000, 24000, 32000, 44100]),
			enable_safety_checker: { type: "boolean", default: true },
		},
	},
	"fal/minimax-music/v2": {
		type: "object",
		required: ["prompt", "lyrics_prompt"],
		properties: {
			prompt: { type: "string" },
			lyrics_prompt: { type: "string" },
			audio_setting: MINIMAX_SETTING(["mp3", "pcm", "flac"], [8000, 16000, 22050, 24000, 32000, 44100]),
			enable_safety_checker: { type: "boolean", default: true },
		},
	},
	"fal/minimax-music": {
		type: "object",
		required: ["prompt", "reference_audio_url"],
		properties: {
			prompt: { type: "string" },
			reference_audio_url: { type: "string" },
			enable_safety_checker: { type: "boolean", default: true },
		},
	},
	"fal/lyria3": {
		type: "object",
		required: ["prompt"],
		properties: {
			prompt: { type: "string" },
			image_url: NULLABLE_STRING,
			negative_prompt: { type: "string", default: "" },
			enable_safety_checker: { type: "boolean", default: true },
		},
	},
	"fal/ace-step": {
		type: "object",
		required: ["tags"],
		properties: {
			tags: { type: "string" },
			lyrics: { type: "string", default: "" },
			duration: { type: "number", minimum: 5, maximum: 240, default: 60 },
			guidance_scale: { type: "number", minimum: 0, maximum: 200, default: 15 },
			number_of_steps: { type: "integer", minimum: 3, maximum: 60, default: 27 },
			seed: NULLABLE_INTEGER,
		},
	},
	"fal/ace-step/prompt-to-audio": {
		type: "object",
		required: ["prompt"],
		properties: {
			prompt: { type: "string" },
			instrumental: { type: "boolean", default: false },
			duration: { type: "number", minimum: 5, maximum: 240, default: 60 },
			guidance_scale: { type: "number", minimum: 0, maximum: 200, default: 15 },
			number_of_steps: { type: "integer", minimum: 3, maximum: 60, default: 27 },
			seed: NULLABLE_INTEGER,
		},
	},
	"fal/demucs": {
		type: "object",
		required: ["audio_url"],
		properties: {
			audio_url: { type: "string" },
			model: {
				type: "string",
				enum: ["htdemucs", "htdemucs_ft", "htdemucs_6s", "hdemucs_mmi", "mdx", "mdx_extra", "mdx_q", "mdx_extra_q"],
				default: "htdemucs",
			},
			stems: {
				anyOf: [
					{
						type: "array",
						items: { type: "string", enum: ["vocals", "drums", "bass", "other", "guitar", "piano"] },
					},
					{ type: "null" },
				],
			},
			output_format: { type: "string", enum: ["wav", "mp3"], default: "mp3" },
			sync_mode: { type: "boolean", default: false },
		},
	},
	"fal/sam-audio/separate": {
		type: "object",
		required: ["audio_url", "prompt"],
		properties: {
			audio_url: { type: "string" },
			prompt: { type: "string" },
			acceleration: { type: "string", enum: ["fast", "balanced", "quality"], default: "balanced" },
			output_format: { type: "string", enum: ["wav", "mp3"], default: "wav" },
		},
	},
	"fal/sam-audio/span-separate": {
		type: "object",
		required: ["audio_url", "spans"],
		properties: {
			audio_url: { type: "string" },
			prompt: NULLABLE_STRING,
			spans: {
				type: "array",
				items: {
					type: "object",
					required: ["start", "end"],
					properties: {
						start: { type: "number", minimum: 0 },
						end: { type: "number", minimum: 0 },
						include: { type: "boolean" },
					},
				},
			},
			acceleration: { type: "string", enum: ["fast", "balanced", "quality"], default: "balanced" },
			output_format: { type: "string", enum: ["wav", "mp3"], default: "wav" },
		},
	},
	"fal/sam-audio/visual-separate": {
		type: "object",
		required: ["video_url"],
		properties: {
			video_url: { type: "string" },
			prompt: { type: "string", default: "" },
			mask_video_url: NULLABLE_STRING,
			acceleration: { type: "string", enum: ["fast", "balanced", "quality"], default: "balanced" },
			output_format: { type: "string", enum: ["wav", "mp3"], default: "wav" },
		},
	},
	"fal/elevenlabs/audio-isolation": {
		type: "object",
		properties: {
			audio_url: NULLABLE_STRING,
			video_url: NULLABLE_STRING,
		},
	},
	"fal/deepfilternet3": {
		type: "object",
		required: ["audio_url"],
		properties: {
			audio_url: { type: "string" },
			bitrate: { type: "string", default: "192k" },
			audio_format: { type: "string", enum: ["mp3", "aac", "m4a", "ogg", "opus", "flac", "wav"], default: "mp3" },
			sync_mode: { type: "boolean", default: false },
		},
	},
	"fal/kling-video/video-to-audio": {
		type: "object",
		required: ["video_url"],
		properties: {
			video_url: { type: "string" },
			sound_effect_prompt: {
				anyOf: [{ type: "string" }, { type: "null" }],
				default: "Car tires screech as they accelerate in a drag race",
			},
			background_music_prompt: { anyOf: [{ type: "string" }, { type: "null" }], default: "intense car race" },
			asmr_mode: { type: "boolean", default: false },
			enable_safety_checker: { type: "boolean", default: true },
		},
	},
	"fal/mmaudio-v2": {
		type: "object",
		required: ["video_url", "prompt"],
		properties: {
			video_url: { type: "string" },
			prompt: { type: "string" },
			duration: { type: "number", minimum: 1, maximum: 30, default: 8 },
			num_steps: { type: "integer", minimum: 4, maximum: 50, default: 25 },
			cfg_strength: { type: "number", minimum: 0, maximum: 20, default: 4.5 },
			seed: { anyOf: [{ type: "integer", minimum: 0, maximum: 65535 }, { type: "null" }] },
			negative_prompt: { type: "string", default: "" },
		},
	},
	"fal/stable-audio-3/small/music/audio-to-audio": {
		type: "object",
		required: ["prompt", "audio_url"],
		properties: {
			prompt: { type: "string" },
			audio_url: { type: "string" },
			duration: { type: "number", minimum: 1, maximum: 120, default: 30 },
			output_format: { type: "string", enum: CONTAINER_FORMATS, default: "mp3" },
			bitrate: { type: "string", default: "192k" },
			negative_prompt: { type: "string", default: "" },
			init_noise_level: { type: "number", minimum: 0, maximum: 1, default: 0.9 },
			guidance_scale: { type: "number", minimum: 0, maximum: 25, default: 1 },
			num_inference_steps: { type: "integer", minimum: 1, maximum: 100, default: 8 },
			seed: NULLABLE_INTEGER,
			enable_prompt_expansion: { type: "boolean", default: false },
			sync_mode: { type: "boolean", default: false },
		},
	},
	"fal/stable-audio-3/small/music/audio-inpainting": {
		type: "object",
		required: ["prompt", "audio_url", "mask_start_seconds", "mask_end_seconds"],
		properties: {
			prompt: { type: "string" },
			audio_url: { type: "string" },
			mask_start_seconds: { type: "number", minimum: 0, maximum: 120 },
			mask_end_seconds: { type: "number", minimum: 0, maximum: 120 },
			output_format: { type: "string", enum: CONTAINER_FORMATS, default: "mp3" },
			bitrate: { type: "string", default: "192k" },
			negative_prompt: { type: "string", default: "" },
			guidance_scale: { type: "number", minimum: 0, maximum: 25, default: 1 },
			num_inference_steps: { type: "integer", minimum: 1, maximum: 100, default: 8 },
			seed: NULLABLE_INTEGER,
			enable_prompt_expansion: { type: "boolean", default: false },
		},
	},
	"fal/stable-audio-3/small/music/audio-outpainting": {
		type: "object",
		required: ["prompt", "audio_url"],
		properties: {
			prompt: { type: "string" },
			audio_url: { type: "string" },
			extend_seconds_before: { type: "number", minimum: 0, maximum: 120, default: 0 },
			extend_seconds_after: { type: "number", minimum: 0, maximum: 120, default: 0 },
			output_format: { type: "string", enum: CONTAINER_FORMATS, default: "mp3" },
			bitrate: { type: "string", default: "192k" },
			negative_prompt: { type: "string", default: "" },
			guidance_scale: { type: "number", minimum: 0, maximum: 25, default: 1 },
			num_inference_steps: { type: "integer", minimum: 1, maximum: 100, default: 8 },
			seed: NULLABLE_INTEGER,
			enable_prompt_expansion: { type: "boolean", default: false },
		},
	},
	"fal/stable-audio-25/audio-to-audio": {
		type: "object",
		required: ["prompt", "audio_url"],
		properties: {
			prompt: { type: "string" },
			audio_url: { type: "string" },
			strength: { type: "number", minimum: 0.01, maximum: 1, default: 0.8 },
			total_seconds: { anyOf: [{ type: "integer", minimum: 1, maximum: 190 }, { type: "null" }] },
			guidance_scale: { type: "number", minimum: 1, maximum: 25, default: 1 },
			num_inference_steps: { type: "integer", minimum: 4, maximum: 8, default: 8 },
			seed: NULLABLE_INTEGER,
		},
	},
	"fal/stable-audio-25/inpaint": {
		type: "object",
		required: ["prompt", "audio_url"],
		properties: {
			prompt: { type: "string" },
			audio_url: { type: "string" },
			mask_start: { type: "integer", minimum: 0, maximum: 190, default: 30 },
			mask_end: { type: "integer", minimum: 0, maximum: 190, default: 190 },
			seconds_total: { anyOf: [{ type: "integer", minimum: 1, maximum: 190 }, { type: "null" }], default: 190 },
			guidance_scale: { type: "number", minimum: 1, maximum: 25, default: 1 },
		},
	},
	"fal/ace-step/audio-to-audio": {
		type: "object",
		required: ["tags", "audio_url", "original_tags"],
		properties: {
			audio_url: { type: "string" },
			tags: { type: "string" },
			lyrics: { type: "string", default: "" },
			original_tags: { type: "string" },
			original_lyrics: { type: "string", default: "" },
			edit_mode: { type: "string", enum: ["lyrics", "remix"], default: "remix" },
			guidance_scale: { type: "number", minimum: 0, maximum: 200, default: 15 },
			number_of_steps: { type: "integer", minimum: 3, maximum: 60, default: 27 },
			seed: NULLABLE_INTEGER,
		},
	},
	"fal/ace-step/audio-inpaint": {
		type: "object",
		required: ["tags", "audio_url"],
		properties: {
			audio_url: { type: "string" },
			tags: { type: "string" },
			lyrics: { type: "string", default: "" },
			start_time: { type: "number", minimum: 0, maximum: 240, default: 0 },
			end_time: { type: "number", minimum: 0, maximum: 240, default: 30 },
			variance: { type: "number", minimum: 0, maximum: 1, default: 0.5 },
			guidance_scale: { type: "number", minimum: 0, maximum: 200, default: 15 },
			number_of_steps: { type: "integer", minimum: 3, maximum: 60, default: 27 },
			seed: NULLABLE_INTEGER,
		},
	},
	"fal/ace-step/audio-outpaint": {
		type: "object",
		required: ["tags", "audio_url"],
		properties: {
			audio_url: { type: "string" },
			tags: { type: "string" },
			lyrics: { type: "string", default: "" },
			extend_after_duration: { type: "number", minimum: 0, maximum: 107, default: 30 },
			extend_before_duration: { type: "number", minimum: 0, maximum: 107, default: 0 },
			guidance_scale: { type: "number", minimum: 0, maximum: 200, default: 15 },
			number_of_steps: { type: "integer", minimum: 3, maximum: 60, default: 27 },
			seed: NULLABLE_INTEGER,
		},
	},
};

interface OutputSpec {
	field?: string;
	fileName?: string;
	contentType?: string;
}

const savedOrigin = Bun.env.STENCIL_CLOUD_URL;

let dir: TempDir;
let server: Bun.Server<undefined>;
let origin: string;
let jobs: Array<{ model: string; input: Record<string, unknown> }>;
let uploads: string[];
let modelRequests: string[];
let outputs: (model: string, input: Record<string, unknown>) => OutputSpec[];

const CONTAINER_SET: Record<string, true> = {
	mp3: true,
	wav: true,
	flac: true,
	ogg: true,
	opus: true,
	m4a: true,
	aac: true,
	pcm: true,
};

function defaultOutputs(model: string, input: Record<string, unknown>): OutputSpec[] {
	if (model === "fal/demucs") {
		const stems = Array.isArray(input.stems) ? input.stems : ["vocals", "drums"];
		return stems.map(stem => ({ field: String(stem), fileName: `${String(stem)}.mp3` }));
	}
	if (model.startsWith("fal/sam-audio/")) {
		return [
			{ field: "target", fileName: "target.wav" },
			{ field: "residual", fileName: "residual.wav" },
		];
	}
	const setting = isRecord(input.audio_setting) ? input.audio_setting.format : undefined;
	const requested = [input.output_format, input.audio_format, setting].find(
		value => typeof value === "string" && value !== "",
	);
	let extension = "mp3";
	if (typeof requested === "string") {
		const lower = requested.toLowerCase();
		if (CONTAINER_SET[lower]) extension = lower;
		else if (lower.startsWith("mp3")) extension = "mp3";
		else if (lower.startsWith("opus")) extension = "opus";
		else if (lower.startsWith("pcm")) extension = "pcm";
		else if (lower.startsWith("ulaw") || lower.startsWith("alaw")) extension = "wav";
	}
	return [{ field: "audio", fileName: `out.${extension}` }];
}

beforeEach(() => {
	dir = TempDir.createSync("@omp-media-audio-");
	jobs = [];
	uploads = [];
	modelRequests = [];
	outputs = defaultOutputs;
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const route = `${request.method} ${url.pathname}`;
			const bytes = await request.bytes();
			if (url.pathname.startsWith("/v1/media/models/")) {
				const id = url.pathname.slice("/v1/media/models/".length);
				modelRequests.push(id);
				const schema = SCHEMAS[id];
				if (!schema) {
					return Response.json({ error: { type: "model_not_found", message: `no model ${id}` } }, { status: 404 });
				}
				return Response.json({
					id,
					name: id,
					kind: "audio",
					category: "text-to-audio",
					description: "test audio model",
					input_schema: schema,
				});
			}
			if (route === "POST /v1/media/uploads") {
				const index = uploads.length + 1;
				const uploaded = `${origin}/files/uploaded-${index}.wav`;
				uploads.push(uploaded);
				return Response.json({ upload_url: `${origin}/upload/${index}`, headers: {}, url: uploaded });
			}
			if (request.method === "PUT" && url.pathname.startsWith("/upload/")) {
				return new Response(null, { status: 200 });
			}
			if (route === "POST /v1/media/jobs") {
				const body = JSON.parse(new TextDecoder().decode(bytes)) as {
					model: string;
					input: Record<string, unknown>;
				};
				jobs.push(body);
				const specs = outputs(body.model, body.input);
				const jobOutputs = specs.map((spec, index) => ({
					url: `${origin}/files/${spec.fileName ?? `out-${index}.mp3`}`,
					content_type: spec.contentType ?? "audio/mpeg",
					file_name: spec.fileName ?? null,
					field: spec.field ?? "audio",
				}));
				return Response.json({
					id: `job_${jobs.length}`,
					model: body.model,
					status: "succeeded",
					outputs: jobOutputs,
					error: null,
					result: null,
				});
			}
			if (url.pathname.startsWith("/files/")) {
				return new Response("audio-bytes", { status: 200, headers: { "content-type": "audio/mpeg" } });
			}
			return Response.json({ error: { type: "not_found", message: route } }, { status: 404 });
		},
	});
	origin = `http://127.0.0.1:${server.port}`;
	Bun.env.STENCIL_CLOUD_URL = origin;
});

afterEach(async () => {
	if (savedOrigin === undefined) delete Bun.env.STENCIL_CLOUD_URL;
	else Bun.env.STENCIL_CLOUD_URL = savedOrigin;
	await server.stop(true);
	dir.removeSync();
});

async function callAudio(action: MediaAudioAction, params: Record<string, unknown>, available = AVAILABLE) {
	const auth = createInMemoryAuthStorage();
	await auth.credentials.set("stencil", [{ type: "api_key" as const, key: TOKEN }]);
	const ctx: MediaContext = {
		sessionManager: SessionManager.inMemory(dir.path()),
		modelRegistry: new ModelRegistry(auth),
		model: undefined,
		settings: Settings.isolated(),
	};
	const outcome: MediaActionOutcome = await runMediaAudioAction(action, params, available, "call_audio", ctx);
	const text = outcome.content[0]?.type === "text" ? outcome.content[0].text : "";
	return { outcome, details: outcome.details, text };
}

function lastJob() {
	const job = jobs.at(-1);
	if (!job) throw new Error("no media job was submitted");
	return job;
}

describe("media.audio availability and validation", () => {
	it("refuses to run without the audio kind", async () => {
		const unavailable: MediaAvailability = { ...AVAILABLE, kinds: [] };
		await expect(callAudio("sfx", { prompt: "rain" }, unavailable)).rejects.toThrow("not available");
		expect(jobs).toHaveLength(0);
	});

	it("requires primary inputs before calling the model", async () => {
		await expect(callAudio("sfx", {})).rejects.toThrow("needs a prompt");
		await expect(callAudio("music", {})).rejects.toThrow("needs a prompt");
		await expect(callAudio("separate", {})).rejects.toThrow("needs an input");
		await expect(callAudio("isolate", {})).rejects.toThrow("needs an input");
		await expect(callAudio("fromVideo", {})).rejects.toThrow("needs a video");
		await expect(callAudio("edit", { prompt: "x" })).rejects.toThrow("needs an audio");
		await expect(callAudio("edit", { audio: "https://example.com/a.mp3" })).rejects.toThrow("needs a prompt");
		await expect(callAudio("extend", { audio: "https://example.com/a.mp3" })).rejects.toThrow("needs a prompt");
		expect(jobs).toHaveLength(0);
	});

	it("reports invalid durations and Demucs stems with actionable guidance", async () => {
		await expect(callAudio("sfx", { prompt: "rain", duration: "forever" })).rejects.toThrow(
			'Invalid duration "forever"',
		);
		await expect(callAudio("separate", { input: "https://example.com/a.mp3", stems: "saxophone" })).rejects.toThrow(
			/Accepted stems: vocals, drums, bass, other, guitar, piano.*media\.audio\.separate\(audio, \{ prompt: "saxophone" \}\)/,
		);
		expect(jobs).toHaveLength(0);
	});
});

describe("media.audio.sfx", () => {
	it("maps canonical options onto ElevenLabs sound effects and infers format", async () => {
		const { details, text } = await callAudio("sfx", {
			prompt: "steady rain on a cabin roof",
			duration: "8s",
			loop: true,
			promptInfluence: 0.6,
			outputPath: "rain.mp3",
		});
		expect(details.model).toBe("fal/elevenlabs/sound-effects/v2");
		expect(details.provider).toBe("fal");
		expect(details.adjustments).toBeUndefined();
		expect(details.files).toHaveLength(1);
		expect(details.files[0]?.path).toBe(path.join(dir.path(), "rain.mp3"));
		expect(await fs.readFile(path.join(dir.path(), "rain.mp3"), "utf8")).toBe("audio-bytes");
		expect(text).toContain("Model: fal/elevenlabs/sound-effects/v2");
		expect(lastJob().input).toEqual({
			text: "steady rain on a cabin roof",
			duration_seconds: 8,
			loop: true,
			prompt_influence: 0.6,
			output_format: "mp3_44100_128",
		});
	});

	it("auto-routes longer effects to Stable Audio 3 and parses clock durations", async () => {
		const { details } = await callAudio("sfx", { prompt: "thunderstorm", duration: "1:30" });
		expect(details.model).toBe("fal/stable-audio-3/small/sfx/text-to-audio");
		expect(lastJob().input).toMatchObject({ prompt: "thunderstorm", duration: 90 });
		expect(
			details.adjustments?.some(note => note.includes("routed to fal/stable-audio-3/small/sfx/text-to-audio")),
		).toBe(true);
		expect(details.adjustments?.some(note => note.includes('parsed duration "1:30" as 90s'))).toBe(true);
	});

	it("clamps durations and parses millisecond strings", async () => {
		const short = await callAudio("sfx", { prompt: "blip", duration: "500ms" });
		expect(lastJob().input.duration_seconds).toBe(0.5);
		expect(short.details.adjustments?.some(note => note.includes('parsed duration "500ms" as 0.5s'))).toBe(true);

		const clamped = await callAudio("sfx", {
			prompt: "long rumble",
			duration: 30,
			model: "fal/elevenlabs/sound-effects/v2",
		});
		expect(lastJob().input.duration_seconds).toBe(22);
		expect(clamped.details.adjustments?.some(note => note.includes("clamped duration 30s to 22s"))).toBe(true);
	});

	it("heals ElevenLabs compound output formats from format, bitrate and sampleRate", async () => {
		const withBitrate = await callAudio("sfx", { prompt: "wind", format: "mp3", bitrate: "192k" });
		expect(lastJob().input.output_format).toBe("mp3_44100_192");
		expect(withBitrate.details.adjustments?.some(note => note.includes("mp3_44100_192"))).toBe(true);

		const wav = await callAudio("sfx", {
			prompt: "wind",
			format: "wav",
			model: "fal/elevenlabs/sound-effects/v2",
		});
		expect(lastJob().input.output_format).toBe("mp3_44100_192");
		expect(wav.details.adjustments?.some(note => note.includes("not wav container; used 'mp3_44100_192'"))).toBe(
			true,
		);

		await callAudio("sfx", { prompt: "wind", format: "opus", bitrate: 64 });
		expect(lastJob().input.output_format).toBe("opus_48000_64");

		await callAudio("sfx", { prompt: "wind", format: "pcm", sampleRate: 24000 });
		expect(lastJob().input.output_format).toBe("pcm_24000");

		const plainMp3 = await callAudio("sfx", {
			prompt: "wind",
			format: "mp3",
			model: "fal/elevenlabs/sound-effects/v2",
		});
		expect(lastJob().input.output_format).toBe("mp3_44100_128");
		expect(plainMp3.details.adjustments?.some(note => note.includes("mapped format 'mp3' to 'mp3_44100_128'"))).toBe(
			true,
		);
	});

	it("maps frame-based duration for LTX and requires LoRAs on the LoRA model", async () => {
		await callAudio("sfx", {
			prompt: "engine rev",
			model: "fal/ltx-2.3-quality/text-to-audio",
			duration: 5,
			fps: 24,
		});
		expect(lastJob().input).toMatchObject({ prompt: "engine rev", frames_per_second: 24, num_frames: 121 });

		await expect(
			callAudio("sfx", { prompt: "engine", model: "fal/ltx-2.3-quality/text-to-audio/lora" }),
		).rejects.toThrow("needs loras");

		await callAudio("sfx", {
			prompt: "engine rev",
			model: "fal/ltx-2.3-quality/text-to-audio/lora",
			loras: { path: "https://example.com/engine.safetensors", scale: "0.8" },
			duration: 2,
		});
		expect(lastJob().input).toMatchObject({
			loras: [{ path: "https://example.com/engine.safetensors", scale: 0.8 }],
			num_frames: 49,
		});
	});

	it("heals Stable Audio 3 bounds, formats and bitrates", async () => {
		const { details } = await callAudio("sfx", {
			prompt: "rain",
			model: "fal/stable-audio-3/small/sfx/text-to-audio",
			duration: 200,
			negativePrompt: "speech",
			expandPrompt: true,
			guidance: 99,
			steps: 500,
			format: "flac",
			bitrate: 192,
			outputPath: "rain.flac",
		});
		expect(lastJob().input).toMatchObject({
			prompt: "rain",
			duration: 120,
			negative_prompt: "speech",
			enable_prompt_expansion: true,
			guidance_scale: 25,
			num_inference_steps: 100,
			output_format: "flac",
			bitrate: "192k",
		});
		expect(details.adjustments?.some(note => note.includes("clamped duration 200s to 120s"))).toBe(true);
		expect(details.adjustments?.some(note => note.includes("clamped 'guidance_scale'"))).toBe(true);
		expect(details.adjustments?.some(note => note.includes("normalized bitrate"))).toBe(true);
	});

	it("drops unsupported knobs with adjustment notes instead of sending them", async () => {
		const { details } = await callAudio("sfx", {
			prompt: "rain",
			negativePrompt: "speech",
			seed: 7,
			guidance: 3,
			steps: 10,
			loras: [{ path: "https://example.com/x.safetensors" }],
		});
		const input = lastJob().input;
		expect(input.negative_prompt).toBeUndefined();
		expect(input.seed).toBeUndefined();
		expect(input.guidance_scale).toBeUndefined();
		expect(input.loras).toBeUndefined();
		expect(details.adjustments?.length).toBeGreaterThanOrEqual(4);
	});

	it("honors option aliases and lets extra override mapped fields", async () => {
		const aliased = await callAudio("sfx", {
			prompt: "rain",
			model: "fal/stable-audio-3/small/sfx/text-to-audio",
			secs: "5s",
			neg: "speech",
			cfg: 3,
			numSteps: 10,
			fmt: "wav",
			out: "alias.wav",
		});
		expect(lastJob().input).toMatchObject({
			duration: 5,
			negative_prompt: "speech",
			guidance_scale: 3,
			num_inference_steps: 10,
			output_format: "wav",
		});
		expect(aliased.details.files[0]?.path).toBe(path.join(dir.path(), "alias.wav"));

		const extra = await callAudio("sfx", {
			prompt: "rain",
			promptInfluence: 0.2,
			extra: { prompt_influence: 0.9, enable_safety_checker: false, bogus_knob: 1 },
		});
		expect(lastJob().input).toMatchObject({ prompt_influence: 0.9, enable_safety_checker: false });
		expect(lastJob().input.bogus_knob).toBeUndefined();
		expect(extra.details.adjustments?.some(note => note.includes("bogus_knob"))).toBe(true);
	});
});

describe("media.audio.music", () => {
	it("maps ElevenLabs music duration, instrumental and format", async () => {
		const { details } = await callAudio("music", {
			prompt: "warm analog synthwave, 110 bpm",
			duration: "1:00",
			instrumental: true,
			outputPath: "score.mp3",
		});
		expect(details.model).toBe("fal/elevenlabs/music");
		expect(lastJob().input).toMatchObject({
			prompt: "warm analog synthwave, 110 bpm",
			music_length_ms: 60000,
			force_instrumental: true,
			output_format: "mp3_44100_128",
		});
		expect(details.adjustments?.some(note => note.includes("converted duration 60s to music_length_ms 60000"))).toBe(
			true,
		);
	});

	it("folds lyrics into the ElevenLabs prompt and honors composition_plan exclusivity", async () => {
		const folded = await callAudio("music", {
			prompt: "warm ballad",
			lyrics: "line one\nline two",
			model: "fal/elevenlabs/music",
		});
		expect(lastJob().input.prompt).toBe("warm ballad\n\nLyrics:\nline one\nline two");
		expect(folded.details.adjustments?.some(note => note.includes("appended lyrics to prompt"))).toBe(true);

		const plan = await callAudio("music", {
			prompt: "score",
			duration: 30,
			instrumental: true,
			model: "fal/elevenlabs/music",
			extra: {
				composition_plan: { positive_global_styles: ["ambient"], negative_global_styles: [], sections: [] },
				respect_sections_durations: false,
			},
		});
		const input = lastJob().input;
		expect(input.prompt).toBeUndefined();
		expect(input.music_length_ms).toBeUndefined();
		expect(input.force_instrumental).toBeUndefined();
		expect(input.composition_plan).toEqual({
			positive_global_styles: ["ambient"],
			negative_global_styles: [],
			sections: [],
		});
		expect(input.respect_sections_durations).toBe(false);
		expect(plan.details.adjustments?.some(note => note.includes("composition_plan is set"))).toBe(true);
	});

	it("routes lyrics to MiniMax v2.6 and sends lyrics instead of the optimizer", async () => {
		const { details } = await callAudio("music", {
			prompt: "indie folk acoustic ballad",
			lyrics: "[Verse]\nMorning fog across the bay\n[Chorus]\nCarry me home again",
			outputPath: "ballad.mp3",
		});
		expect(details.model).toBe("fal/minimax-music/v2.6");
		const input = lastJob().input;
		expect(input.prompt).toBe("indie folk acoustic ballad");
		expect(input.lyrics).toBe("[Verse]\nMorning fog across the bay\n[Chorus]\nCarry me home again");
		expect(input.lyrics_optimizer).toBeUndefined();
		expect(input.is_instrumental).toBeUndefined();
		expect(details.adjustments?.some(note => note.includes("routed to fal/minimax-music/v2.6"))).toBe(true);
	});

	it("auto-heals MiniMax v2.6 lyric optimizer and instrumental traps", async () => {
		const optimizer = await callAudio("music", {
			prompt: "calm piano ballad",
			model: "fal/minimax-music/v2.6",
		});
		expect(lastJob().input.lyrics_optimizer).toBe(true);
		expect(optimizer.details.adjustments?.some(note => note.includes("lyrics_optimizer: true"))).toBe(true);

		await callAudio("music", {
			prompt: "calm piano ballad",
			model: "fal/minimax-music/v2.6",
			instrumental: true,
		});
		expect(lastJob().input.is_instrumental).toBe(true);
		expect(lastJob().input.lyrics_optimizer).toBeUndefined();
	});

	it("heals MiniMax v2 required lyrics_prompt and validates its length", async () => {
		const instrumental = await callAudio("music", {
			prompt: "upbeat synth track",
			model: "fal/minimax-music/v2",
		});
		expect(lastJob().input.lyrics_prompt).toBe("[Instrumental]");
		expect(instrumental.details.adjustments?.some(note => note.includes('lyrics_prompt to "[Instrumental]"'))).toBe(
			true,
		);

		await callAudio("music", {
			prompt: "upbeat synth track",
			lyrics: "hello world this is a song",
			model: "fal/minimax-music/v2",
		});
		expect(lastJob().input.lyrics_prompt).toBe("hello world this is a song");

		await expect(
			callAudio("music", { prompt: "jazz", lyrics: "la la la", model: "fal/minimax-music/v2.6" }),
		).rejects.toThrow("prompt must be at least 10 characters for fal/minimax-music/v2.6");
	});

	it("routes reference audio to MiniMax v1 and requires it there", async () => {
		const { details } = await callAudio("music", {
			prompt: "indie ballad",
			referenceAudio: "https://example.com/reference.mp3",
		});
		expect(details.model).toBe("fal/minimax-music");
		expect(lastJob().input).toMatchObject({
			prompt: "indie ballad",
			reference_audio_url: "https://example.com/reference.mp3",
		});
		await expect(callAudio("music", { prompt: "indie ballad", model: "fal/minimax-music" })).rejects.toThrow(
			"needs referenceAudio",
		);
	});

	it("routes image to Lyria 3 and drops unsupported negative prompts and durations", async () => {
		const { details } = await callAudio("music", {
			prompt: "warm afternoon",
			image: "https://example.com/cover.png",
			negativePrompt: "harsh noise",
			duration: 30,
		});
		expect(details.model).toBe("fal/lyria3");
		const input = lastJob().input;
		expect(input).toMatchObject({ prompt: "warm afternoon", image_url: "https://example.com/cover.png" });
		expect(input.negative_prompt).toBeUndefined();
		expect(input.duration).toBeUndefined();
		expect(details.adjustments?.some(note => note.includes("does not support negative prompting"))).toBe(true);
		expect(details.adjustments?.some(note => note.includes("determines length automatically"))).toBe(true);
	});

	it("maps ACE-Step tags, instrumental lyrics and prompt-to-audio", async () => {
		const tagged = await callAudio("music", {
			prompt: "lofi hip hop",
			model: "fal/ace-step",
			tags: ["lofi", "jazz"],
			instrumental: true,
			duration: 180,
		});
		expect(lastJob().input).toMatchObject({
			tags: "lofi, jazz",
			lyrics: "[instrumental]",
			duration: 180,
		});
		expect(tagged.details.adjustments?.some(note => note.includes('set lyrics to "[instrumental]"'))).toBe(true);

		await callAudio("music", { prompt: "lofi hip hop", model: "fal/ace-step" });
		expect(lastJob().input.tags).toBe("lofi hip hop");

		await callAudio("music", {
			prompt: "lofi hip hop",
			model: "fal/ace-step/prompt-to-audio",
			instrumental: true,
			duration: 120,
		});
		expect(lastJob().input).toMatchObject({
			prompt: "lofi hip hop",
			instrumental: true,
			duration: 120,
		});
	});

	it("heals MiniMax audio_setting format, bitrate and sampleRate enums", async () => {
		const { details } = await callAudio("music", {
			prompt: "ambient synth",
			model: "fal/minimax-music/v2.6",
			lyrics: "la la la la",
			format: "wav",
			bitrate: 192,
			sampleRate: 48000,
		});
		expect(lastJob().input.audio_setting).toMatchObject({ format: "wav", bitrate: 256000, sample_rate: 44100 });
		expect(details.adjustments?.some(note => note.includes("snapped bitrate 192k to 256000"))).toBe(true);
		expect(details.adjustments?.some(note => note.includes("snapped sampleRate 48000 to 44100"))).toBe(true);
	});
});

describe("media.audio.separate", () => {
	it("defaults to Demucs, saves stems by field, and returns a stems map", async () => {
		const { details } = await callAudio("separate", {
			input: "https://example.com/mix.mp3",
			stems: ["vocals", "drums"],
			outputPath: "stems/",
		});
		expect(details.model).toBe("fal/demucs");
		expect(lastJob().input).toEqual({ audio_url: "https://example.com/mix.mp3", stems: ["vocals", "drums"] });
		expect(details.files).toHaveLength(2);
		expect(details.stems?.vocals?.path).toBe(path.join(dir.path(), "stems", "vocals.mp3"));
		expect(details.stems?.drums?.path).toBe(path.join(dir.path(), "stems", "drums.mp3"));
		expect(await fs.readFile(path.join(dir.path(), "stems", "vocals.mp3"), "utf8")).toBe("audio-bytes");
	});

	it("upgrades Demucs to htdemucs_6s for guitar/piano stems", async () => {
		const { details } = await callAudio("separate", {
			input: "https://example.com/mix.mp3",
			stems: "vocals,guitar",
			variant: "htdemucs_ft",
		});
		expect(lastJob().input).toMatchObject({ stems: ["vocals", "guitar"], model: "htdemucs_6s" });
		expect(details.adjustments?.some(note => note.includes("htdemucs_6s"))).toBe(true);
	});

	it("routes prompt, spans, video and maskVideo to the SAM Audio models", async () => {
		const prompted = await callAudio("separate", {
			input: "https://example.com/street.wav",
			prompt: "ambulance siren",
			quality: "fast",
		});
		expect(prompted.details.model).toBe("fal/sam-audio/separate");
		expect(lastJob().input).toMatchObject({
			audio_url: "https://example.com/street.wav",
			prompt: "ambulance siren",
			acceleration: "fast",
		});
		expect(prompted.details.stems?.target?.field).toBe("target");
		expect(prompted.details.stems?.residual?.field).toBe("residual");

		const spanned = await callAudio("separate", {
			input: "https://example.com/mix.wav",
			spans: { start: "2", end: 4.5 },
		});
		expect(spanned.details.model).toBe("fal/sam-audio/span-separate");
		expect(lastJob().input.spans).toEqual([{ start: 2, end: 4.5 }]);

		const video = await callAudio("separate", { input: "https://example.com/clip.mp4" });
		expect(video.details.model).toBe("fal/sam-audio/visual-separate");
		expect(lastJob().input.video_url).toBe("https://example.com/clip.mp4");

		await callAudio("separate", {
			input: "https://example.com/clip.mp4",
			maskVideo: "https://example.com/mask.mp4",
		});
		expect(lastJob().input).toMatchObject({
			video_url: "https://example.com/clip.mp4",
			mask_video_url: "https://example.com/mask.mp4",
		});
	});

	it("falls back container formats and rejects incomplete explicit SAM models", async () => {
		const fallback = await callAudio("separate", {
			input: "https://example.com/mix.mp3",
			format: "flac",
		});
		expect(lastJob().input.output_format).toBe("wav");
		expect(fallback.details.adjustments?.some(note => note.includes("format 'flac' is not supported"))).toBe(true);

		await expect(
			callAudio("separate", { input: "https://example.com/mix.wav", model: "fal/sam-audio/span-separate" }),
		).rejects.toThrow("needs spans");
		await expect(
			callAudio("separate", { input: "https://example.com/mix.wav", model: "fal/sam-audio/separate" }),
		).rejects.toThrow("needs prompt");
	});

	it("uploads local inputs and replaces them with the returned URL", async () => {
		const local = path.join(dir.path(), "mix.wav");
		await fs.writeFile(local, "RIFF0000WAVEfmt ");
		const { details } = await callAudio("separate", { input: local, stems: "vocals", outputPath: "stems/" });
		expect(uploads).toHaveLength(1);
		expect(lastJob().input.audio_url).toBe(uploads[0]);
		expect(details.stems?.vocals).toBeDefined();
	});
});

describe("media.audio.isolate", () => {
	it("routes audio and video inputs to the matching ElevenLabs field", async () => {
		const audio = await callAudio("isolate", { input: "https://example.com/interview.wav" });
		expect(audio.details.model).toBe("fal/elevenlabs/audio-isolation");
		expect(lastJob().input).toEqual({ audio_url: "https://example.com/interview.wav" });

		const video = await callAudio("isolate", { input: "https://example.com/interview.mp4" });
		expect(lastJob().input).toEqual({ video_url: "https://example.com/interview.mp4" });
		expect(video.details.model).toBe("fal/elevenlabs/audio-isolation");

		const mov = await callAudio("isolate", { input: { path: "https://example.com/interview.mov" } });
		expect(lastJob().input).toEqual({ video_url: "https://example.com/interview.mov" });
		expect(mov.details.files).toHaveLength(1);
	});

	it("supports DeepFilterNet3 format inference, bitrate normalization and fallbacks", async () => {
		const { details } = await callAudio("isolate", {
			input: "https://example.com/voice.wav",
			model: "fal/deepfilternet3",
			format: "flac",
			bitrate: 192,
			outputPath: "clean.flac",
		});
		expect(lastJob().input).toMatchObject({
			audio_url: "https://example.com/voice.wav",
			audio_format: "flac",
			bitrate: "192k",
		});
		expect(details.adjustments?.some(note => note.includes("normalized bitrate"))).toBe(true);

		const inferred = await callAudio("isolate", {
			input: "https://example.com/voice.wav",
			model: "fal/deepfilternet3",
			outputPath: "clean.wav",
		});
		expect(lastJob().input.audio_format).toBe("wav");
		expect(inferred.details.adjustments).toBeUndefined();

		const fallback = await callAudio("isolate", {
			input: "https://example.com/voice.wav",
			model: "fal/deepfilternet3",
			format: "pcm",
		});
		expect(lastJob().input.audio_format).toBe("wav");
		expect(fallback.details.adjustments?.some(note => note.includes("using 'wav'"))).toBe(true);
	});

	it("drops format options on ElevenLabs audio-isolation", async () => {
		const { details } = await callAudio("isolate", {
			input: "https://example.com/voice.wav",
			format: "mp3",
			bitrate: "192k",
		});
		expect(lastJob().input).toEqual({ audio_url: "https://example.com/voice.wav" });
		expect(details.adjustments?.some(note => note.includes("dropped format"))).toBe(true);
		expect(details.adjustments?.some(note => note.includes("dropped bitrate"))).toBe(true);
	});
});

describe("media.audio.fromVideo", () => {
	it("nulls omitted Kling prompts and maps explicit prompts and ASMR", async () => {
		const bare = await callAudio("fromVideo", { video: "https://example.com/forest.mp4" });
		expect(bare.details.model).toBe("fal/kling-video/video-to-audio");
		expect(lastJob().input.sound_effect_prompt).toBeNull();
		expect(lastJob().input.background_music_prompt).toBeNull();
		expect("sound_effect_prompt" in lastJob().input).toBe(true);
		expect("background_music_prompt" in lastJob().input).toBe(true);

		await callAudio("fromVideo", {
			video: "https://example.com/forest.mp4",
			sfxPrompt: "footsteps on dry leaves",
			asmr: true,
		});
		expect(lastJob().input).toMatchObject({
			video_url: "https://example.com/forest.mp4",
			sound_effect_prompt: "footsteps on dry leaves",
			background_music_prompt: null,
			asmr_mode: true,
		});

		await callAudio("fromVideo", {
			video: "https://example.com/forest.mp4",
			prompt: "birds chirping",
		});
		expect(lastJob().input.sound_effect_prompt).toBe("birds chirping");
		expect(lastJob().input.background_music_prompt).toBeNull();

		await callAudio("fromVideo", {
			video: "https://example.com/forest.mp4",
			musicPrompt: "gentle piano",
		});
		expect(lastJob().input.sound_effect_prompt).toBeNull();
		expect(lastJob().input.background_music_prompt).toBe("gentle piano");
	});

	it("truncates prompts over 200 characters and drops unsupported knobs", async () => {
		const long = "a".repeat(250);
		const { details } = await callAudio("fromVideo", {
			video: "https://example.com/forest.mp4",
			sfxPrompt: long,
			musicPrompt: `b${"c".repeat(249)}`,
			duration: 10,
		});
		expect(lastJob().input.sound_effect_prompt).toBe("a".repeat(200));
		expect(lastJob().input.background_music_prompt).toBe(`b${"c".repeat(199)}`);
		expect(lastJob().input.duration).toBeUndefined();
		expect(details.adjustments?.filter(note => note.includes("truncated")).length).toBe(2);
		expect(details.adjustments?.some(note => note.includes("dropped duration"))).toBe(true);
	});

	it("adapts fal/mmaudio-v2 prompts, duration and tuning", async () => {
		const { details } = await callAudio("fromVideo", {
			video: "https://example.com/clip.mp4",
			model: "fal/mmaudio-v2",
			prompt: "ocean waves and gulls",
			duration: 12,
			negativePrompt: "music",
			seed: 42,
			guidance: 6.5,
			steps: 30,
		});
		expect(details.model).toBe("fal/mmaudio-v2");
		expect(lastJob().input).toMatchObject({
			video_url: "https://example.com/clip.mp4",
			prompt: "ocean waves and gulls",
			duration: 12,
			negative_prompt: "music",
			seed: 42,
			cfg_strength: 6.5,
			num_steps: 30,
		});

		const sfx = await callAudio("fromVideo", {
			video: "https://example.com/clip.mp4",
			model: "fal/mmaudio-v2",
			sfxPrompt: "steam whistle",
		});
		expect(lastJob().input.prompt).toBe("steam whistle");
		expect(sfx.details.adjustments?.some(note => note.includes("mapped sfxPrompt to prompt"))).toBe(true);

		await expect(
			callAudio("fromVideo", { video: "https://example.com/clip.mp4", model: "fal/mmaudio-v2" }),
		).rejects.toThrow("needs a prompt");
	});
});

describe("media.audio.edit", () => {
	it("defaults to Stable Audio 3 remix with strength and duration", async () => {
		const { details } = await callAudio("edit", {
			audio: "https://example.com/song.mp3",
			prompt: "make it jazz",
			strength: 0.6,
			duration: 45,
			seed: 7,
			outputPath: "out.mp3",
		});
		expect(details.model).toBe("fal/stable-audio-3/small/music/audio-to-audio");
		expect(lastJob().input).toMatchObject({
			audio_url: "https://example.com/song.mp3",
			prompt: "make it jazz",
			init_noise_level: 0.6,
			duration: 45,
			seed: 7,
			output_format: "mp3",
		});
		expect(details.adjustments).toBeUndefined();
	});

	it("routes start/end windows to inpainting, swapping reversed windows and rejecting equal ones", async () => {
		const { details } = await callAudio("edit", {
			audio: "https://example.com/song.mp3",
			prompt: "acoustic guitar solo",
			start: 10,
			end: 22,
			outputPath: "fixed.mp3",
		});
		expect(details.model).toBe("fal/stable-audio-3/small/music/audio-inpainting");
		expect(lastJob().input).toMatchObject({
			audio_url: "https://example.com/song.mp3",
			prompt: "acoustic guitar solo",
			mask_start_seconds: 10,
			mask_end_seconds: 22,
			output_format: "mp3",
		});

		const swapped = await callAudio("edit", {
			audio: "https://example.com/song.mp3",
			prompt: "solo",
			start: "0:22",
			end: "0:10",
		});
		expect(lastJob().input).toMatchObject({ mask_start_seconds: 10, mask_end_seconds: 22 });
		expect(swapped.details.adjustments?.some(note => note.includes("swapped start and end"))).toBe(true);
		expect(swapped.details.adjustments?.some(note => note.includes('parsed start "0:22" as 22s'))).toBe(true);

		await expect(
			callAudio("edit", { audio: "https://example.com/song.mp3", prompt: "solo", start: 10, end: 10 }),
		).rejects.toThrow("must differ");

		await expect(
			callAudio("edit", {
				audio: "https://example.com/song.mp3",
				prompt: "solo",
				model: "fal/stable-audio-3/small/music/audio-inpainting",
			}),
		).rejects.toThrow("pass start and end");
	});

	it("routes lyrics and lyric mode to ACE-Step remix and inpaint", async () => {
		const remix = await callAudio("edit", {
			audio: "https://example.com/song.mp3",
			prompt: "add a bridge",
			lyrics: "[Bridge]\nnew words here",
		});
		expect(remix.details.model).toBe("fal/ace-step/audio-to-audio");
		expect(lastJob().input).toMatchObject({
			audio_url: "https://example.com/song.mp3",
			tags: "add a bridge",
			original_tags: "add a bridge",
			lyrics: "[Bridge]\nnew words here",
		});
		expect(remix.details.adjustments?.some(note => note.includes("mapped prompt to tags"))).toBe(true);
		expect(remix.details.adjustments?.some(note => note.includes("set original_tags"))).toBe(true);

		const mode = await callAudio("edit", {
			audio: "https://example.com/song.mp3",
			prompt: "retell the song",
			mode: "lyrics",
		});
		expect(mode.details.model).toBe("fal/ace-step/audio-to-audio");
		expect(lastJob().input.edit_mode).toBe("lyrics");

		const inpaint = await callAudio("edit", {
			audio: "https://example.com/song.mp3",
			prompt: "new chorus",
			lyrics: "chorus words",
			start: "0:05",
			end: "0:12",
		});
		expect(inpaint.details.model).toBe("fal/ace-step/audio-inpaint");
		expect(lastJob().input).toMatchObject({
			audio_url: "https://example.com/song.mp3",
			tags: "new chorus",
			lyrics: "chorus words",
			start_time: 5,
			end_time: 12,
		});
	});

	it("heals extendAfter/extendBefore passed to edit into outpainting", async () => {
		const { details } = await callAudio("edit", {
			audio: "https://example.com/song.mp3",
			prompt: "gentle acoustic outro fade",
			extendAfter: 20,
			extendBefore: 5,
		});
		expect(details.model).toBe("fal/stable-audio-3/small/music/audio-outpainting");
		expect(lastJob().input).toMatchObject({
			audio_url: "https://example.com/song.mp3",
			prompt: "gentle acoustic outro fade",
			extend_seconds_after: 20,
			extend_seconds_before: 5,
		});
		expect(details.adjustments?.some(note => note.includes("outpainting"))).toBe(true);
	});

	it("clamps strength and maps Stable Audio 2.5 fields", async () => {
		const clamped = await callAudio("edit", {
			audio: "https://example.com/song.mp3",
			prompt: "loud remix",
			strength: 2,
		});
		expect(lastJob().input.init_noise_level).toBe(1);
		expect(clamped.details.adjustments?.some(note => note.includes("clamped 'init_noise_level'"))).toBe(true);

		await callAudio("edit", {
			audio: "https://example.com/song.mp3",
			prompt: "ambient wash",
			model: "fal/stable-audio-25/audio-to-audio",
			strength: 0.5,
			duration: 90,
		});
		expect(lastJob().input).toMatchObject({ strength: 0.5, total_seconds: 90 });

		const inpaint = await callAudio("edit", {
			audio: "https://example.com/song.mp3",
			prompt: "fix the solo",
			model: "fal/stable-audio-25/inpaint",
			start: 10.4,
			end: 21.6,
		});
		expect(lastJob().input).toMatchObject({ mask_start: 10, mask_end: 22 });
		expect(inpaint.details.adjustments?.some(note => note.includes("rounded start"))).toBe(true);
	});
});

describe("media.audio.extend", () => {
	it("defaults after to 15s and maps after/before seconds", async () => {
		const defaulted = await callAudio("extend", {
			audio: "https://example.com/song.mp3",
			prompt: "gentle acoustic outro fade",
		});
		expect(defaulted.details.model).toBe("fal/stable-audio-3/small/music/audio-outpainting");
		expect(lastJob().input).toMatchObject({
			audio_url: "https://example.com/song.mp3",
			prompt: "gentle acoustic outro fade",
			extend_seconds_after: 15,
		});
		expect(lastJob().input.extend_seconds_before).toBeUndefined();
		expect(defaulted.details.adjustments?.some(note => note.includes("defaulted after to 15s"))).toBe(true);

		const explicit = await callAudio("extend", {
			audio: "https://example.com/song.mp3",
			prompt: "gentle acoustic outro fade",
			after: "20s",
			before: 5,
			outputPath: "final.mp3",
		});
		expect(lastJob().input).toMatchObject({
			extend_seconds_after: 20,
			extend_seconds_before: 5,
			output_format: "mp3",
		});
		expect(explicit.details.adjustments).toBeUndefined();
	});

	it("maps duration to after, clamps extension lengths and routes lyrics to ACE-Step", async () => {
		const mapped = await callAudio("extend", {
			audio: "https://example.com/song.mp3",
			prompt: "continue the groove",
			duration: 12,
		});
		expect(lastJob().input.extend_seconds_after).toBe(12);
		expect(mapped.details.adjustments?.some(note => note.includes("mapped duration to after"))).toBe(true);

		const clamped = await callAudio("extend", {
			audio: "https://example.com/song.mp3",
			prompt: "continue the groove",
			after: 200,
		});
		expect(lastJob().input.extend_seconds_after).toBe(120);
		expect(clamped.details.adjustments?.some(note => note.includes("clamped after 200s to 120s"))).toBe(true);

		const lyrics = await callAudio("extend", {
			audio: "https://example.com/song.mp3",
			prompt: "add a finale",
			lyrics: "[Outro]\nfinale",
			after: 20,
		});
		expect(lyrics.details.model).toBe("fal/ace-step/audio-outpaint");
		expect(lastJob().input).toMatchObject({
			tags: "add a finale",
			lyrics: "[Outro]\nfinale",
			extend_after_duration: 20,
		});

		const aceClamped = await callAudio("extend", {
			audio: "https://example.com/song.mp3",
			prompt: "add a finale",
			model: "fal/ace-step/audio-outpaint",
			after: 200,
		});
		expect(lastJob().input.extend_after_duration).toBe(107);
		expect(aceClamped.details.adjustments?.some(note => note.includes("clamped after 200s to 107s"))).toBe(true);
	});
});

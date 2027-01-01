import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { Api, AuthStorage, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { prompt, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { JobAccountGoneError } from "@oh-my-pi/pi-coding-agent/stencil/media-client";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import type { MediaJobsDefinition } from "@oh-my-pi/pi-coding-agent/tools/media/extension-definition";
import type {
	MediaActionDetails,
	MediaActionOutcome,
	MediaAvailability,
} from "@oh-my-pi/pi-coding-agent/tools/media/types";
import {
	MEDIA_VIDEO_ACTIONS,
	openrouterVideoAvailable,
	runMediaVideoAction,
	type MediaVideoAction,
} from "@oh-my-pi/pi-coding-agent/tools/media/video";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import mediaVideoDocumentation from "../../src/prompts/tools/media-video.md" with { type: "text" };
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

// ---------------------------------------------------------------------------
// Minimal video schemas covering every default and target model used by the tests
// ---------------------------------------------------------------------------

const str = { type: "string" };
const nullableStr = { anyOf: [{ type: "string" }, { type: "null" }] };
const nullableInt = { anyOf: [{ type: "integer" }, { type: "null" }] };
const nullableNum = { anyOf: [{ type: "number" }, { type: "null" }] };
const strArray = { type: "array", items: { type: "string" } };
const nullableStrArray = { anyOf: [strArray, { type: "null" }] };
const bool = (fallback?: boolean) => ({ type: "boolean", ...(fallback !== undefined && { default: fallback }) });
const oneOf = (values: readonly unknown[], fallback?: unknown) => ({
	enum: values,
	...(fallback !== undefined && { default: fallback }),
});

const SCHEMAS: Record<string, Record<string, unknown>> = {
	"fal/veo3.1/fast": {
		type: "object",
		required: ["prompt"],
		properties: {
			prompt: str,
			duration: oneOf(["4s", "6s", "8s"], "8s"),
			resolution: oneOf(["720p", "1080p", "4k"], "720p"),
			aspect_ratio: oneOf(["16:9", "9:16"], "16:9"),
			generate_audio: bool(true),
			negative_prompt: nullableStr,
			seed: nullableInt,
			enable_prompt_expansion: bool(false),
		},
	},
	"fal/veo3.1/fast/image-to-video": {
		type: "object",
		required: ["prompt", "image_url"],
		properties: {
			prompt: str,
			image_url: str,
			duration: oneOf(["4s", "6s", "8s"], "8s"),
			resolution: oneOf(["720p", "1080p", "4k"], "720p"),
			aspect_ratio: oneOf(["auto", "16:9", "9:16"], "auto"),
			generate_audio: bool(true),
		},
	},
	"fal/veo3.1/fast/first-last-frame-to-video": {
		type: "object",
		required: ["prompt", "first_frame_url", "last_frame_url"],
		properties: {
			prompt: str,
			first_frame_url: str,
			last_frame_url: str,
			duration: oneOf(["4s", "6s", "8s"], "8s"),
			resolution: oneOf(["720p", "1080p", "4k"], "720p"),
		},
	},
	"fal/veo3.1/fast/reference-to-video": {
		type: "object",
		required: ["prompt", "image_urls"],
		properties: {
			prompt: str,
			image_urls: strArray,
			duration: oneOf(["8s"], "8s"),
			resolution: oneOf(["720p", "1080p", "4k"], "720p"),
		},
	},
	"fal/wan/v2.7/reference-to-video": {
		type: "object",
		required: ["prompt"],
		properties: {
			prompt: str,
			duration: { type: "integer", enum: [2, 3, 4, 5, 6, 7, 8, 9, 10], default: 5 },
			resolution: oneOf(["720p", "1080p"], "1080p"),
			aspect_ratio: oneOf(["16:9", "9:16", "1:1", "4:3", "3:4"], "16:9"),
			reference_image_urls: nullableStrArray,
			reference_video_urls: nullableStrArray,
		},
	},
	"fal/ltx-2.3/audio-to-video": {
		type: "object",
		required: ["audio_url"],
		properties: {
			prompt: nullableStr,
			audio_url: str,
			image_url: nullableStr,
			aspect_ratio: oneOf(["auto", "16:9", "9:16"], "auto"),
		},
	},
	"fal/ltx-2.3-22b/audio-to-video": {
		type: "object",
		required: ["audio_url", "prompt"],
		properties: {
			prompt: str,
			audio_url: str,
			num_frames: { type: "integer", minimum: 9, maximum: 481, default: 121 },
			fps: { type: "number", minimum: 1, maximum: 60, default: 24 },
			video_size: {
				anyOf: [
					{
						type: "object",
						properties: {
							width: { type: "integer", minimum: 64 },
							height: { type: "integer", minimum: 64 },
						},
					},
					{
						type: "string",
						enum: [
							"auto",
							"square_hd",
							"square",
							"portrait_4_3",
							"portrait_16_9",
							"landscape_4_3",
							"landscape_16_9",
						],
					},
				],
			},
		},
	},
	"fal/wan/v2.7/image-to-video": {
		type: "object",
		properties: {
			prompt: nullableStr,
			duration: { type: "integer", enum: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], default: 5 },
			audio_url: nullableStr,
			image_url: nullableStr,
			end_image_url: nullableStr,
			resolution: oneOf(["720p", "1080p"], "1080p"),
		},
	},
	"fal/wan/v2.7/edit-video": {
		type: "object",
		required: ["prompt", "video_url"],
		properties: {
			prompt: str,
			video_url: str,
			duration: { type: "integer", enum: [0, 2, 3, 4, 5, 6, 7, 8, 9, 10], default: 0 },
			resolution: oneOf(["720p", "1080p"], "1080p"),
			aspect_ratio: nullableStr,
			audio_setting: oneOf(["auto", "origin"], "auto"),
			reference_image_url: nullableStr,
			seed: nullableInt,
		},
	},
	"fal/pixverse/swap": {
		type: "object",
		required: ["video_url", "image_url"],
		properties: {
			video_url: str,
			image_url: str,
			resolution: oneOf(["360p", "540p", "720p"], "720p"),
			mode: oneOf(["person", "object", "background"], "person"),
			original_sound_switch: bool(),
		},
	},
	"fal/kling-video/v3/pro/motion-control": {
		type: "object",
		required: ["image_url", "video_url", "character_orientation"],
		properties: {
			prompt: nullableStr,
			image_url: str,
			video_url: str,
			keep_original_sound: bool(),
			character_orientation: oneOf(["image", "video"]),
		},
	},
	"fal/void-video-inpainting": {
		type: "object",
		required: ["video_url", "prompt"],
		properties: {
			prompt: str,
			strength: { type: "number", minimum: 0, maximum: 1, default: 1 },
			video_url: str,
			num_frames: { type: "integer", minimum: 1, maximum: 197, default: 85 },
			mask_prompt: nullableStr,
			quad_mask_video_url: str,
		},
	},
	"fal/ltx-2.3-quality/inpaint": {
		type: "object",
		required: ["prompt", "video_url", "mask_video_url"],
		properties: {
			prompt: str,
			video_url: str,
			mask_video_url: str,
			num_frames: { type: "integer", minimum: 9, maximum: 481, default: 121 },
			frames_per_second: { type: "number", minimum: 1, maximum: 60, default: 24 },
			generate_audio: bool(true),
			video_strength: { type: "number", minimum: 0, maximum: 1, default: 1 },
			resolution: {
				anyOf: [
					{
						type: "object",
						required: ["width", "height"],
						properties: { width: { type: "integer" }, height: { type: "integer" } },
					},
					{
						type: "string",
						enum: ["square_hd", "square", "portrait_4_3", "portrait_16_9", "landscape_4_3", "landscape_16_9"],
					},
				],
			},
			seed: nullableInt,
		},
	},
	"fal/ltx-2.3/retake-video": {
		type: "object",
		required: ["video_url", "prompt"],
		properties: {
			prompt: str,
			duration: { type: "number", minimum: 2, maximum: 20, default: 5 },
			video_url: str,
			start_time: { type: "number", minimum: 0, maximum: 20, default: 0 },
		},
	},
	"fal/ltx-2.3/reframe": {
		type: "object",
		required: ["video_url"],
		properties: {
			video_url: str,
			resolution: oneOf(["720p", "1080p"], "1080p"),
			aspect_ratio: oneOf(["1:1", "4:5", "5:4", "9:16", "16:9"], "16:9"),
		},
	},
	"fal/kling-video/o3/pro/video-to-video/edit": {
		type: "object",
		required: ["prompt", "video_url"],
		properties: {
			prompt: str,
			video_url: str,
			image_urls: nullableStrArray,
			keep_audio: bool(),
		},
	},
	"fal/veo3.1/fast/extend-video": {
		type: "object",
		required: ["prompt", "video_url"],
		properties: {
			prompt: str,
			video_url: str,
			duration: oneOf(["7s"], "7s"),
			resolution: oneOf(["720p"], "720p"),
			aspect_ratio: oneOf(["auto", "16:9", "9:16"], "auto"),
			generate_audio: bool(true),
			negative_prompt: nullableStr,
			seed: nullableInt,
		},
	},
	"fal/ltx-2.3/extend-video": {
		type: "object",
		required: ["video_url"],
		properties: {
			video_url: str,
			mode: oneOf(["start", "end"], "end"),
			prompt: nullableStr,
			duration: { type: "number", minimum: 2, maximum: 20, default: 5 },
		},
	},
	"fal/ltx-video-13b-distilled/extend": {
		type: "object",
		required: ["prompt", "video"],
		properties: {
			prompt: str,
			video: {
				type: "object",
				required: ["video_url"],
				properties: { video_url: str, strength: { type: "number" } },
			},
			resolution: oneOf(["480p", "720p"], "720p"),
			aspect_ratio: nullableStr,
			frame_rate: { type: "integer", minimum: 1, maximum: 60, default: 24 },
			num_frames: { type: "integer", minimum: 9, maximum: 1441, default: 121 },
		},
	},
	"fal/seedvr/upscale/video": {
		type: "object",
		required: ["video_url"],
		properties: {
			video_url: str,
			upscale_mode: oneOf(["target", "factor"], "factor"),
			upscale_factor: { type: "number", minimum: 1, maximum: 10, default: 2 },
			target_resolution: oneOf(["720p", "1080p", "1440p", "2160p"], "1080p"),
			output_format: oneOf(["X264 (.mp4)", "VP9 (.webm)", "PRORES4444 (.mov)", "GIF (.gif)"], "X264 (.mp4)"),
			seed: nullableInt,
		},
	},
	"fal/bytedance-upscaler/upscale/video": {
		type: "object",
		required: ["video_url"],
		properties: {
			video_url: str,
			scale_ratio: nullableNum,
			target_resolution: oneOf(["1080p", "2k", "4k", "6k", "8k"], "1080p"),
			target_fps: { type: "number", minimum: 24, maximum: 120, default: 30 },
		},
	},
	"fal/video-upscaler": {
		type: "object",
		required: ["video_url"],
		properties: {
			video_url: str,
			scale: { type: "number", minimum: 1, maximum: 8, default: 2 },
		},
	},
	"fal/sync-lipsync/v2": {
		type: "object",
		required: ["video_url", "audio_url"],
		properties: {
			video_url: str,
			audio_url: str,
			sync_mode: oneOf(["cut_off", "loop", "bounce", "silence", "remap"], "cut_off"),
			model: oneOf(["lipsync-2", "lipsync-2-pro"], "lipsync-2"),
		},
	},
	"fal/sync-lipsync/v3": {
		type: "object",
		required: ["video_url", "audio_url"],
		properties: {
			video_url: str,
			audio_url: str,
			sync_mode: oneOf(["cut_off", "loop", "bounce", "silence", "remap"], "cut_off"),
			options: {
				anyOf: [
					{
						type: "object",
						properties: {
							sync_mode: oneOf(["cut_off", "loop", "bounce", "silence", "remap"]),
							prompt: str,
							temperature: { type: "number" },
						},
					},
					{ type: "null" },
				],
			},
		},
	},
	"fal/sync-lipsync/v3/image-to-video": {
		type: "object",
		required: ["image_url", "audio_url"],
		properties: {
			image_url: str,
			audio_url: str,
			enable_safety_checker: bool(true),
		},
	},
	"fal/bytedance/omnihuman/v1.5": {
		type: "object",
		required: ["image_url", "audio_url"],
		properties: {
			prompt: nullableStr,
			audio_url: str,
			image_url: str,
			resolution: oneOf(["720p", "1080p"], "1080p"),
		},
	},
	"fal/sync-lipsync/react-1": {
		type: "object",
		required: ["video_url", "audio_url", "emotion"],
		properties: {
			emotion: oneOf(["happy", "sad", "angry", "disgusted", "surprised", "neutral"]),
			audio_url: str,
			video_url: str,
			lipsync_mode: oneOf(["cut_off", "loop", "bounce", "silence", "remap"], "bounce"),
		},
	},
	"fal/latentsync": {
		type: "object",
		required: ["video_url", "audio_url"],
		properties: {
			video_url: str,
			audio_url: str,
			loop_mode: {
				anyOf: [{ type: "string", enum: ["pingpong", "loop"] }, { type: "null" }],
			},
		},
	},
	"fal/pixverse/lipsync": {
		type: "object",
		required: ["video_url"],
		properties: {
			text: nullableStr,
			voice_id: oneOf(["Emily", "James", "Auto"], "Auto"),
			audio_url: nullableStr,
			video_url: str,
		},
	},
	"fal/rife/video": {
		type: "object",
		required: ["video_url"],
		properties: {
			video_url: str,
			fps: { type: "integer", minimum: 1, maximum: 60, default: 8 },
			loop: bool(false),
			num_frames: { type: "integer", minimum: 1, maximum: 4, default: 1 },
			use_calculated_fps: bool(true),
		},
	},
	"fal/film/video": {
		type: "object",
		required: ["video_url"],
		properties: {
			video_url: str,
			fps: { type: "integer", minimum: 1, maximum: 60, default: 8 },
			loop: bool(false),
			num_frames: { type: "integer", minimum: 1, maximum: 4, default: 1 },
			use_calculated_fps: bool(true),
			use_scene_detection: bool(false),
			sync_mode: bool(false),
		},
	},
	"fal/rife/exr": {
		type: "object",
		required: ["frame_urls"],
		properties: {
			frame_urls: strArray,
			num_frames: nullableInt,
			loop: bool(false),
			color_space: oneOf(["auto", "aces2065-1", "acescg"], "auto"),
		},
	},
	"fal/ovi": {
		type: "object",
		required: ["prompt"],
		properties: {
			prompt: str,
			resolution: oneOf(["512x992", "992x512", "960x512", "512x960", "720x720", "448x1120", "1120x448"]),
		},
	},
	"fal/veo3.1/fast/lora": {
		type: "object",
		required: ["prompt", "loras"],
		properties: {
			prompt: str,
			loras: {
				type: "array",
				items: {
					type: "object",
					required: ["path"],
					properties: { path: str, scale: { type: "number" } },
				},
			},
		},
	},
};

// ---------------------------------------------------------------------------
// Test environment: fake Stencil Cloud + fake OpenRouter transport
// ---------------------------------------------------------------------------

const TOKEN = "sk-omp-test";
const PNG_BYTES = encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3);
const STENCIL_ONLY: MediaAvailability = {
	image: undefined,
	speechTts: [],
	speechStt: [],
	openrouterVideo: false,
	kinds: ["video"],
};
const OPENROUTER_ONLY: MediaAvailability = {
	image: undefined,
	speechTts: [],
	speechStt: [],
	openrouterVideo: true,
	kinds: [],
};
const BOTH: MediaAvailability = {
	image: undefined,
	speechTts: [],
	speechStt: [],
	openrouterVideo: true,
	kinds: ["video"],
};
const NO_VIDEO: MediaAvailability = {
	image: undefined,
	speechTts: [],
	speechStt: [],
	openrouterVideo: false,
	kinds: [],
};

interface SubmittedJob {
	model: string;
	input: Record<string, unknown>;
}

interface CloudEnv {
	dir: TempDir;
	origin: string;
	submitted: SubmittedJob[];
	uploads: Record<string, unknown>[];
	run: (
		action: MediaVideoAction,
		params: Record<string, unknown>,
		options?: {
			available?: MediaAvailability;
			models?: Model<Api>[];
			settings?: Settings;
			credentials?: Record<string, string | string[] | undefined>;
			fetch?: FetchImpl;
			mediaJobs?: MediaJobsDefinition;
			extensionKey?: string;
			auth?: AuthStorage;
		},
	) => Promise<MediaActionOutcome & { details: MediaActionDetails }>;
}

function catalogModel(provider: string, id: string, api: Api, kind: "chat" | "image" | "video" = "video"): Model<Api> {
	return buildModel({
		id,
		name: `${provider}/${id}`,
		api,
		provider,
		baseUrl: `https://${provider}.example/v1`,
		kind,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

async function makeContext(
	dir: TempDir,
	options: {
		models?: Model<Api>[];
		settings?: Settings;
		/** A key that overrides the stored logins of a provider, or the keys of several stored logins. */
		credentials?: Record<string, string | string[] | undefined>;
		fetch?: FetchImpl;
		mediaJobs?: MediaJobsDefinition;
		extensionKey?: string;
		auth?: AuthStorage;
	} = {},
): Promise<MediaContext> {
	const auth = options.auth ?? createInMemoryAuthStorage();
	await auth.credentials.set("stencil", [{ type: "api_key" as const, key: TOKEN }]);
	const models = options.models ?? [];
	for (const model of models) {
		if (options.credentials && Object.hasOwn(options.credentials, model.provider)) {
			const credential = options.credentials[model.provider];
			if (Array.isArray(credential)) {
				await auth.credentials.set(
					model.provider,
					credential.map(key => ({ type: "api_key" as const, key })),
				);
			} else if (credential !== undefined) auth.keys.setRuntime(model.provider, credential);
		} else {
			auth.keys.setRuntime(model.provider, `key-${model.provider}`);
		}
	}
	const registry = new ModelRegistry(auth);
	if (options.mediaJobs) {
		registry.registerProvider("acme", { apiKey: options.extensionKey, mediaJobs: options.mediaJobs });
	}
	registry.getAvailable = (kind = "chat") =>
		kind === "all" ? [...models] : models.filter(model => modelKind(model) === kind);
	registry.getAll = () => [...models];
	return {
		sessionManager: SessionManager.inMemory(dir.path()),
		modelRegistry: registry,
		model: undefined,
		settings: options.settings ?? Settings.isolated(),
		fetch: options.fetch,
	};
}

describe("media.video", () => {
	let env: CloudEnv;
	let server: Bun.Server<undefined>;
	let savedOrigin: string | undefined;

	beforeEach(() => {
		const dir = TempDir.createSync("@omp-media-video-");
		const submitted: SubmittedJob[] = [];
		const uploads: Record<string, unknown>[] = [];
		let origin = "";
		const decoder = new TextDecoder();
		server = Bun.serve({
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				const route = `${request.method} ${url.pathname}`;
				if (request.method === "GET" && url.pathname.startsWith("/v1/media/models/")) {
					const id = decodeURIComponent(url.pathname.slice("/v1/media/models/".length));
					const schema = SCHEMAS[id];
					if (!schema) {
						return Response.json(
							{ error: { type: "not_found", message: `unknown model ${id}` } },
							{ status: 404 },
						);
					}
					return Response.json({
						id,
						name: id,
						kind: "video",
						category: "video",
						description: "",
						input_schema: schema,
					});
				}
				const bytes = await request.bytes();
				if (route === "POST /v1/media/uploads") {
					const body = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>;
					uploads.push(body);
					const n = uploads.length;
					return Response.json(
						{
							upload_url: `${origin}/bucket/${n}?signature=x`,
							headers: { "Content-Type": String(body.content_type) },
							url: `https://cdn.example/upload-${n}`,
						},
						{ status: 201 },
					);
				}
				if (request.method === "PUT" && url.pathname.startsWith("/bucket/")) {
					return new Response(null, { status: 200 });
				}
				if (route === "POST /v1/media/jobs") {
					const body = JSON.parse(decoder.decode(bytes)) as SubmittedJob;
					submitted.push(body);
					return Response.json(
						{
							id: "job_1",
							object: "media.job",
							model: body.model,
							kind: "video",
							status: "succeeded",
							outputs: [
								{
									url: `${origin}/files/out.mp4`,
									content_type: "video/mp4",
									file_name: null,
									field: "video",
								},
							],
							error: null,
						},
						{ status: 201 },
					);
				}
				if (route === "GET /files/out.mp4") {
					return new Response("video-bytes", { headers: { "content-type": "video/mp4" } });
				}
				return Response.json({ error: { type: "not_found", message: route } }, { status: 404 });
			},
		});
		origin = `http://127.0.0.1:${server.port}`;
		savedOrigin = Bun.env.STENCIL_CLOUD_URL;
		Bun.env.STENCIL_CLOUD_URL = origin;

		env = {
			dir,
			origin,
			submitted,
			uploads,
			run: async (action, params, options = {}) => {
				const ctx = await makeContext(dir, options);
				const available = options.available ?? STENCIL_ONLY;
				const withOutput =
					"outputPath" in params || "output_path" in params ? params : { ...params, outputPath: "out/" };
				const outcome = await runMediaVideoAction(action, withOutput, available, "call_test", ctx);
				if (!outcome.details) throw new Error("media.video returned no details");
				return { ...outcome, details: outcome.details };
			},
		};
	});

	afterEach(async () => {
		if (savedOrigin === undefined) delete Bun.env.STENCIL_CLOUD_URL;
		else Bun.env.STENCIL_CLOUD_URL = savedOrigin;
		await server.stop(true);
		vi.restoreAllMocks();
		env.dir.removeSync();
	});

	it("declares all six actions", () => {
		expect(MEDIA_VIDEO_ACTIONS).toEqual(["gen", "edit", "extend", "upscale", "lipsync", "interpolate"]);
	});

	describe("gen", () => {
		it("auto-routes text, heals duration/resolution/aspect, and unpacks object-first input", async () => {
			const outcome = await env.run("gen", {
				prompt: {
					prompt: "drone over misty fjords",
					duration: 5,
					resolution: 2160,
					aspectRatio: "16x9",
					generateAudio: "false",
				},
			});
			expect(env.submitted).toHaveLength(1);
			expect(env.submitted[0]?.model).toBe("fal/veo3.1/fast");
			expect(env.submitted[0]?.input).toEqual({
				prompt: "drone over misty fjords",
				duration: "6s",
				resolution: "4k",
				aspect_ratio: "16:9",
				generate_audio: false,
			});
			expect(outcome.details.provider).toBe("fal");
			expect(outcome.details.model).toBe("fal/veo3.1/fast");
			expect(outcome.details.files).toHaveLength(1);
			expect(outcome.details.files[0]?.contentType).toBe("video/mp4");
			expect(await Bun.file(outcome.details.files[0]!.path).text()).toBe("video-bytes");
			expect(outcome.details.adjustments?.some(note => /duration/.test(note))).toBe(true);
			expect(outcome.details.adjustments?.some(note => /aspect_ratio/.test(note))).toBe(true);
			const text = outcome.content[0]?.type === "text" ? outcome.content[0].text : "";
			expect(text).toContain("Model: fal/veo3.1/fast");
			expect(text).toContain("Adjusted:");
		});

		it("routes every anchor combination to its matching fal model", async () => {
			const start = "https://example.com/start.png";
			const end = "https://example.com/end.png";
			const cases: Array<{
				name: string;
				params: Record<string, unknown>;
				model: string;
				input: Record<string, unknown>;
			}> = [
				{
					name: "image",
					params: { prompt: "steam rises", image: start },
					model: "fal/veo3.1/fast/image-to-video",
					input: { prompt: "steam rises", image_url: start },
				},
				{
					name: "first + last frame",
					params: { prompt: "day to sunset", firstFrame: start, lastFrame: end },
					model: "fal/veo3.1/fast/first-last-frame-to-video",
					input: { prompt: "day to sunset", first_frame_url: start, last_frame_url: end },
				},
				{
					name: "reference images",
					params: { prompt: "hero walks", references: [start, end] },
					model: "fal/veo3.1/fast/reference-to-video",
					input: { prompt: "hero walks", image_urls: [start, end] },
				},
				{
					name: "single reference scalar",
					params: { prompt: "hero walks", refs: start },
					model: "fal/veo3.1/fast/reference-to-video",
					input: { prompt: "hero walks", image_urls: [start] },
				},
				{
					name: "reference videos",
					params: { prompt: "same world", referenceVideos: "https://example.com/ref.mp4" },
					model: "fal/wan/v2.7/reference-to-video",
					input: { prompt: "same world", reference_video_urls: ["https://example.com/ref.mp4"] },
				},
				{
					name: "driving audio",
					params: { prompt: "pulse to the beat", audio: "https://example.com/beat.mp3" },
					model: "fal/ltx-2.3/audio-to-video",
					input: { prompt: "pulse to the beat", audio_url: "https://example.com/beat.mp3" },
				},
				{
					name: "image + driving audio + prompt",
					params: {
						prompt: "sing along",
						image: start,
						audio: "https://example.com/voice.wav",
					},
					model: "fal/wan/v2.7/image-to-video",
					input: {
						prompt: "sing along",
						image_url: start,
						audio_url: "https://example.com/voice.wav",
					},
				},
				{
					name: "last frame only",
					params: { prompt: "arrive at the end", lastFrame: end },
					model: "fal/wan/v2.7/image-to-video",
					input: { prompt: "arrive at the end", end_image_url: end },
				},
				{
					name: "audio boolean is generate_audio",
					params: { prompt: "silent reel", audio: false },
					model: "fal/veo3.1/fast",
					input: { prompt: "silent reel", generate_audio: false },
				},
			];

			for (const item of cases) {
				env.submitted.length = 0;
				const outcome = await env.run("gen", item.params);
				expect(env.submitted, item.name).toHaveLength(1);
				expect(env.submitted[0]?.model, item.name).toBe(item.model);
				expect(env.submitted[0]?.input, item.name).toMatchObject(item.input);
				expect(outcome.details.model, item.name).toBe(item.model);
			}
		});

		it("heals resolution + aspect ratio onto video_size and duration to the LTX frame grid", async () => {
			await env.run("gen", {
				model: "fal/ltx-2.3-22b/audio-to-video",
				prompt: "a slow pan",
				audio: "https://example.com/music.wav",
				duration: 5,
				resolution: "1080p",
				aspectRatio: "9:16",
			});
			expect(env.submitted[0]?.model).toBe("fal/ltx-2.3-22b/audio-to-video");
			expect(env.submitted[0]?.input).toMatchObject({
				prompt: "a slow pan",
				audio_url: "https://example.com/music.wav",
				num_frames: 121,
				video_size: { width: 1080, height: 1920 },
			});
		});

		it("uploads local image inputs for Stencil Cloud", async () => {
			await Bun.write(env.dir.join("still.png"), PNG_BYTES);
			const outcome = await env.run("gen", {
				prompt: "gentle steam",
				image: { path: "still.png" },
				duration: "6s",
				outputPath: "clip.mp4",
			});
			expect(env.uploads).toHaveLength(1);
			expect(env.uploads[0]?.content_type).toBe("image/png");
			expect(env.submitted[0]?.model).toBe("fal/veo3.1/fast/image-to-video");
			expect(env.submitted[0]?.input).toMatchObject({
				prompt: "gentle steam",
				image_url: "https://cdn.example/upload-1",
				duration: "6s",
			});
			expect(outcome.details.files[0]?.path).toBe(env.dir.join("clip.mp4"));
		});

		it("fails clearly when an explicit model lacks the supplied anchor capability", async () => {
			await expect(
				env.run("gen", {
					model: "fal/veo3.1/fast",
					prompt: "steam",
					image: "https://example.com/start.png",
				}),
			).rejects.toThrow(/start image/i);
			expect(env.submitted).toHaveLength(0);
		});

		it("requires a prompt or media anchor", async () => {
			await expect(env.run("gen", { duration: 5 })).rejects.toThrow(/needs a prompt or a media input/);
			expect(env.submitted).toHaveLength(0);
		});

		it("heals aspect-ratio words, nearest enum ratios, auto mode, and WxH resolution enums", async () => {
			const first = await env.run("gen", { prompt: "a", aspectRatio: "4:3" });
			expect(env.submitted[0]?.input).toMatchObject({ aspect_ratio: "16:9" });
			expect(first.details.adjustments?.some(note => /aspectRatio "4:3" → "16:9"/.test(note))).toBe(true);

			await env.run("gen", { prompt: "b", aspectRatio: "landscape" });
			expect(env.submitted[1]?.input).toMatchObject({ aspect_ratio: "16:9" });

			await env.run("gen", { prompt: "c", aspectRatio: "portrait" });
			expect(env.submitted[2]?.input).toMatchObject({ aspect_ratio: "9:16" });

			const auto = await env.run("gen", { prompt: "d", aspectRatio: "auto" });
			expect(env.submitted[3]?.input).not.toHaveProperty("aspect_ratio");
			expect(auto.details.adjustments?.some(note => /aspectRatio "auto"/.test(note))).toBe(true);

			await env.run("gen", { prompt: "e", image: "https://example.com/s.png", aspectRatio: "auto" });
			expect(env.submitted[4]?.input).toMatchObject({ aspect_ratio: "auto" });

			const ovi = await env.run("gen", { model: "fal/ovi", prompt: "f", resolution: "1080p" });
			expect(env.submitted[5]?.input).toMatchObject({ resolution: "960x512" });
			expect(ovi.details.adjustments?.some(note => /snapped 'resolution'/.test(note))).toBe(true);
		});

		it("normalizes stencil/ and fal-ai/ hosted model ids", async () => {
			await env.run("gen", { model: "stencil/fal/veo3.1/fast", prompt: "prefixed" });
			expect(env.submitted[0]?.model).toBe("fal/veo3.1/fast");
			await env.run("gen", { model: "fal-ai/veo3.1/fast", prompt: "legacy prefix" });
			expect(env.submitted[1]?.model).toBe("fal/veo3.1/fast");
		});

		it("errors on explicit /lora models without extra.loras and heals extra.loras when given", async () => {
			await expect(env.run("gen", { model: "fal/veo3.1/fast/lora", prompt: "styled clip" })).rejects.toThrow(
				/requires LoRA weights/,
			);
			expect(env.submitted).toHaveLength(0);

			await env.run("gen", {
				model: "fal/veo3.1/fast/lora",
				prompt: "styled clip",
				extra: { loras: [{ path: "https://example.com/style.safetensors", scale: "0.8" }] },
			});
			expect(env.submitted[0]?.input).toMatchObject({
				prompt: "styled clip",
				loras: [{ path: "https://example.com/style.safetensors", scale: 0.8 }],
			});
		});
	});

	describe("edit", () => {
		it("defaults to wan edit and heals audio/keepAudio/duration/resolution/seed", async () => {
			const outcome = await env.run("edit", {
				video: "https://example.com/clip.mp4",
				prompt: "make the glaze cobalt blue",
				keepAudio: "true",
				duration: "5s",
				resolution: 1080,
				seed: "7",
				outputPath: "clip.mp4",
			});
			expect(env.submitted[0]?.model).toBe("fal/wan/v2.7/edit-video");
			expect(env.submitted[0]?.input).toEqual({
				prompt: "make the glaze cobalt blue",
				video_url: "https://example.com/clip.mp4",
				audio_setting: "origin",
				duration: 5,
				resolution: "1080p",
				seed: 7,
			});
			expect(outcome.details.files[0]?.path).toBe(env.dir.join("clip.mp4"));

			await env.run("edit", {
				video: "https://example.com/clip.mp4",
				prompt: "mute it",
				keepAudio: false,
			});
			expect(env.submitted[1]?.input).toMatchObject({ audio_setting: "auto" });
		});

		it("auto-routes subject image, mask, startTime, promptless aspect ratio, and multi-reference edits", async () => {
			const clip = "https://example.com/clip.mp4";
			const portrait = "https://example.com/portrait.png";
			const explicitCases: Array<{
				params: Record<string, unknown>;
				model: string;
				input: Record<string, unknown>;
			}> = [
				{
					params: { video: clip, image: portrait },
					model: "fal/pixverse/swap",
					input: { video_url: clip, image_url: portrait },
				},
				{
					params: { video: clip, image: portrait, orientation: "image" },
					model: "fal/kling-video/v3/pro/motion-control",
					input: { video_url: clip, image_url: portrait, character_orientation: "image" },
				},
				{
					params: { video: clip, image: portrait, orientation: "video", prompt: "dance" },
					model: "fal/kling-video/v3/pro/motion-control",
					input: {
						video_url: clip,
						image_url: portrait,
						character_orientation: "video",
						prompt: "dance",
					},
				},
				{
					params: { video: clip, prompt: "add a red hat", mask: "a red hat", strength: 1.5 },
					model: "fal/void-video-inpainting",
					input: { video_url: clip, prompt: "add a red hat", mask_prompt: "a red hat", strength: 1 },
				},
				{
					params: {
						video: clip,
						prompt: "continue the take",
						mask: "https://example.com/mask.mp4",
						duration: 5,
					},
					model: "fal/ltx-2.3-quality/inpaint",
					input: { video_url: clip, prompt: "continue the take", mask_video_url: "https://example.com/mask.mp4" },
				},
				{
					params: { video: clip, prompt: "retake the middle", startTime: "2s", duration: 3 },
					model: "fal/ltx-2.3/retake-video",
					input: { video_url: clip, prompt: "retake the middle", start_time: 2, duration: 3 },
				},
				{
					params: { video: clip, aspectRatio: "16:9" },
					model: "fal/ltx-2.3/reframe",
					input: { video_url: clip, aspect_ratio: "16:9" },
				},
				{
					params: {
						video: clip,
						prompt: "combine both references",
						references: ["https://example.com/a.png", "https://example.com/b.png"],
					},
					model: "fal/kling-video/o3/pro/video-to-video/edit",
					input: {
						video_url: clip,
						prompt: "combine both references",
						image_urls: ["https://example.com/a.png", "https://example.com/b.png"],
					},
				},
			];
			for (const item of explicitCases) {
				env.submitted.length = 0;
				await env.run("edit", item.params);
				expect(env.submitted[0]?.model).toBe(item.model);
				expect(env.submitted[0]?.input).toMatchObject(item.input);
			}

			// LTX inpaint: duration lands on the LTX num_frames grid (round(5*24/8)*8+1 = 121).
			env.submitted.length = 0;
			await env.run("edit", {
				video: clip,
				prompt: "continue",
				mask: "https://example.com/mask.mp4",
				duration: 5,
			});
			expect(env.submitted[0]?.model).toBe("fal/ltx-2.3-quality/inpaint");
			expect(env.submitted[0]?.input.num_frames).toBe(121);
		});

		it("defaults orientation to video on motion-control and takes first ref on single-reference models", async () => {
			const clip = "https://example.com/clip.mp4";
			await env.run("edit", {
				model: "fal/kling-video/v3/pro/motion-control",
				video: clip,
				image: "https://example.com/portrait.png",
			});
			expect(env.submitted[0]?.input).toMatchObject({ character_orientation: "video" });
			const outcome = await env.run("edit", {
				model: "fal/wan/v2.7/edit-video",
				video: clip,
				prompt: "combine",
				references: ["https://example.com/a.png", "https://example.com/b.png"],
			});
			expect(env.submitted[1]?.input).toMatchObject({ reference_image_url: "https://example.com/a.png" });
			expect(outcome.details.adjustments?.some(note => /used first of 2 references/.test(note))).toBe(true);
		});

		it("supports object-first edit calls and snake_case aliases", async () => {
			await env.run("edit", {
				video: {
					video: "https://example.com/clip.mp4",
					prompt: "swap palette",
					keep_audio: true,
				},
			});
			expect(env.submitted[0]?.model).toBe("fal/wan/v2.7/edit-video");
			expect(env.submitted[0]?.input).toMatchObject({
				video_url: "https://example.com/clip.mp4",
				prompt: "swap palette",
				audio_setting: "origin",
			});
		});

		it("requires a video input", async () => {
			await expect(env.run("edit", { prompt: "no video" })).rejects.toThrow(/needs a video input/);
			expect(env.submitted).toHaveLength(0);
		});
	});

	describe("extend", () => {
		it("defaults to veo extend with prompt/duration/resolution healing", async () => {
			const outcome = await env.run("extend", {
				video: "https://example.com/clip.mp4",
				duration: 5,
				resolution: "1080p",
				audio: true,
				outputPath: "longer.mp4",
			});
			expect(env.submitted[0]?.model).toBe("fal/veo3.1/fast/extend-video");
			expect(env.submitted[0]?.input).toEqual({
				video_url: "https://example.com/clip.mp4",
				prompt: "Continue the video smoothly and naturally",
				duration: "7s",
				resolution: "720p",
				generate_audio: true,
			});
			expect(outcome.details.adjustments?.some(note => /prompt defaulted/.test(note))).toBe(true);
			expect(outcome.details.adjustments?.some(note => /duration/.test(note))).toBe(true);
			expect(outcome.details.adjustments?.some(note => /resolution/.test(note))).toBe(true);
		});

		it("wraps video objects and honors frame_rate for LTX extend frame counts", async () => {
			await env.run("extend", {
				model: "fal/ltx-video-13b-distilled/extend",
				video: "https://example.com/clip.mp4",
				prompt: "keep the camera moving",
				fps: 16,
				duration: 2,
				resolution: "1080p",
			});
			expect(env.submitted[0]?.model).toBe("fal/ltx-video-13b-distilled/extend");
			expect(env.submitted[0]?.input).toEqual({
				prompt: "keep the camera moving",
				video: { video_url: "https://example.com/clip.mp4" },
				frame_rate: 16,
				num_frames: 33,
				resolution: "720p",
			});
		});

		it("routes backward extension to ltx extend and maps direction to mode", async () => {
			await env.run("extend", {
				video: "https://example.com/clip.mp4",
				direction: "backward",
				duration: "4s",
				prompt: "before the opening shot",
			});
			expect(env.submitted[0]?.model).toBe("fal/ltx-2.3/extend-video");
			expect(env.submitted[0]?.input).toEqual({
				video_url: "https://example.com/clip.mp4",
				mode: "start",
				duration: 4,
				prompt: "before the opening shot",
			});
		});

		it("requires a video input", async () => {
			await expect(env.run("extend", { prompt: "x" })).rejects.toThrow(/needs a video input/);
		});
	});

	describe("upscale", () => {
		it("sets seedvr upscale_mode=target for resolution and heals output format", async () => {
			const outcome = await env.run("upscale", {
				video: "https://example.com/clip.mp4",
				resolution: "4K",
				format: "mp4",
				outputPath: "hd.mp4",
			});
			expect(env.submitted[0]?.model).toBe("fal/seedvr/upscale/video");
			expect(env.submitted[0]?.input).toEqual({
				video_url: "https://example.com/clip.mp4",
				target_resolution: "2160p",
				upscale_mode: "target",
				output_format: "X264 (.mp4)",
			});
			expect(outcome.details.adjustments?.some(note => /upscale_mode/.test(note))).toBe(true);
			expect(outcome.details.adjustments?.some(note => /format/.test(note))).toBe(true);
		});

		it("sets seedvr upscale_mode=factor for scale and prefers resolution when both are passed", async () => {
			await env.run("upscale", { video: "https://example.com/clip.mp4", factor: 2 });
			expect(env.submitted[0]?.input).toEqual({
				video_url: "https://example.com/clip.mp4",
				upscale_factor: 2,
				upscale_mode: "factor",
			});

			const outcome = await env.run("upscale", {
				video: "https://example.com/clip.mp4",
				scale: 2,
				resolution: "4K",
			});
			expect(env.submitted[1]?.input).toEqual({
				video_url: "https://example.com/clip.mp4",
				target_resolution: "2160p",
				upscale_mode: "target",
			});
			expect(outcome.details.adjustments?.some(note => /both scale and resolution/.test(note))).toBe(true);
		});

		it("routes 6K/8K or high FPS upscales to bytedance-upscaler", async () => {
			await env.run("upscale", { video: "https://example.com/clip.mp4", resolution: "6K" });
			expect(env.submitted[0]?.model).toBe("fal/bytedance-upscaler/upscale/video");
			expect(env.submitted[0]?.input).toMatchObject({ target_resolution: "6k" });

			await env.run("upscale", {
				video: "https://example.com/clip.mp4",
				resolution: "1080p",
				fps: 120,
			});
			expect(env.submitted[1]?.model).toBe("fal/bytedance-upscaler/upscale/video");
			expect(env.submitted[1]?.input).toMatchObject({ target_resolution: "1080p", target_fps: 120 });
		});

		it("binds explicit video-upscaler scale", async () => {
			await env.run("upscale", { model: "fal/video-upscaler", video: "https://example.com/clip.mp4", scale: 4 });
			expect(env.submitted[0]?.input).toEqual({
				video_url: "https://example.com/clip.mp4",
				scale: 4,
			});
		});

		it("requires a video input", async () => {
			await expect(env.run("upscale", { scale: 2 })).rejects.toThrow(/needs a video input/);
		});
	});

	describe("lipsync", () => {
		it("defaults video+audio to sync-lipsync/v2 and preserves enum sync_mode", async () => {
			const outcome = await env.run("lipsync", {
				target: "https://example.com/actor.mp4",
				audio: "https://example.com/line.wav",
				syncMode: "bounce",
				outputPath: "synced.mp4",
			});
			expect(env.submitted[0]?.model).toBe("fal/sync-lipsync/v2");
			expect(env.submitted[0]?.input).toEqual({
				video_url: "https://example.com/actor.mp4",
				audio_url: "https://example.com/line.wav",
				sync_mode: "bounce",
			});
			expect(typeof env.submitted[0]?.input.sync_mode).toBe("string");
			expect(outcome.details.adjustments?.some(note => /sync_mode/.test(note))).toBe(true);
		});

		it("routes portrait images, prompt/resolution portraits, TTS text, and emotion video", async () => {
			const clip = "https://example.com/actor.mp4";
			const audio = "https://example.com/line.wav";
			const portrait = "https://example.com/portrait.png";

			await env.run("lipsync", { target: portrait, audio });
			expect(env.submitted[0]?.model).toBe("fal/sync-lipsync/v3/image-to-video");
			expect(env.submitted[0]?.input).toMatchObject({ image_url: portrait, audio_url: audio });

			await env.run("lipsync", {
				target: portrait,
				audio,
				prompt: "gentle smile",
				resolution: 720,
			});
			expect(env.submitted[1]?.model).toBe("fal/bytedance/omnihuman/v1.5");
			expect(env.submitted[1]?.input).toMatchObject({
				image_url: portrait,
				audio_url: audio,
				prompt: "gentle smile",
				resolution: "720p",
			});

			await env.run("lipsync", { target: clip, text: "Hello world", voice: "Emily" });
			expect(env.submitted[2]?.model).toBe("fal/pixverse/lipsync");
			expect(env.submitted[2]?.input).toMatchObject({
				video_url: clip,
				text: "Hello world",
				voice_id: "Emily",
			});

			await env.run("lipsync", { target: clip, audio, emotion: "happy" });
			expect(env.submitted[3]?.model).toBe("fal/sync-lipsync/react-1");
			expect(env.submitted[3]?.input).toMatchObject({
				video_url: clip,
				audio_url: audio,
				emotion: "happy",
			});
		});

		it("mirrors sync_mode into options.sync_mode for sync-lipsync/v3", async () => {
			const outcome = await env.run("lipsync", {
				model: "fal/sync-lipsync/v3",
				video: "https://example.com/actor.mp4",
				audio: "https://example.com/line.wav",
				sync_mode: "loop",
			});
			expect(env.submitted[0]?.input).toEqual({
				video_url: "https://example.com/actor.mp4",
				audio_url: "https://example.com/line.wav",
				sync_mode: "loop",
				options: { sync_mode: "loop" },
			});
			expect(outcome.details.adjustments?.some(note => /mirrored sync_mode/.test(note))).toBe(true);
		});

		it("maps syncMode onto latentsync loop_mode and defaults react-1 emotion to neutral", async () => {
			const video = "https://example.com/actor.mp4";
			const audio = "https://example.com/line.wav";
			await env.run("lipsync", { model: "fal/latentsync", video, audio, syncMode: "bounce" });
			expect(env.submitted[0]?.input).toMatchObject({ loop_mode: "pingpong" });

			await env.run("lipsync", { model: "fal/latentsync", video, audio, syncMode: "cut_off" });
			expect(env.submitted[1]?.input).toMatchObject({ loop_mode: "loop" });

			const outcome = await env.run("lipsync", { model: "fal/sync-lipsync/react-1", video, audio });
			expect(env.submitted[2]?.input).toMatchObject({ emotion: "neutral" });
			expect(outcome.details.adjustments?.some(note => /emotion defaulted/.test(note))).toBe(true);
		});

		it("validates target and speech inputs", async () => {
			await expect(env.run("lipsync", { video: "https://example.com/actor.mp4" })).rejects.toThrow(
				/needs audio or text/,
			);
			await expect(
				env.run("lipsync", {
					target: "https://example.com/portrait.png",
					text: "hi",
				}),
			).rejects.toThrow(/Image lip-sync needs an audio file/);
			await expect(env.run("lipsync", { audio: "https://example.com/line.wav" })).rejects.toThrow(/target/);
		});
	});

	describe("interpolate", () => {
		it("maps factor to num_frames safely (factor 2 -> 1, factor 5 -> 4, factor 6 clamped)", async () => {
			const video = "https://example.com/clip.mp4";
			const first = await env.run("interpolate", { video, factor: 2, outputPath: "smooth.mp4" });
			expect(env.submitted[0]?.model).toBe("fal/rife/video");
			expect(env.submitted[0]?.input).toEqual({ video_url: video, num_frames: 1 });
			expect(first.details.adjustments).toContain("factor 2 → num_frames=1");

			await env.run("interpolate", { video, factor: 5 });
			expect(env.submitted[1]?.input).toMatchObject({ num_frames: 4 });

			const clamped = await env.run("interpolate", { video, factor: 6 });
			expect(env.submitted[2]?.input).toMatchObject({ num_frames: 4 });
			expect(clamped.details.adjustments?.some(note => /clamped to 2\.\.5/.test(note))).toBe(true);
		});

		it("prefers insertedFrames and clamps it to 1..4", async () => {
			const video = "https://example.com/clip.mp4";
			await env.run("interpolate", { video, insertedFrames: 10 });
			expect(env.submitted[0]?.input).toMatchObject({ num_frames: 4 });

			await env.run("interpolate", { video, factor: 4, insertedFrames: 2 });
			expect(env.submitted[1]?.input).toMatchObject({ num_frames: 2 });
			expect(env.submitted[1]?.input).not.toHaveProperty("fps");
		});

		it("sets use_calculated_fps=false when fps is given and binds loop/sceneDetection", async () => {
			const video = "https://example.com/clip.mp4";
			await env.run("interpolate", { video, fps: 30, loop: true });
			expect(env.submitted[0]?.input).toEqual({
				video_url: video,
				fps: 30,
				use_calculated_fps: false,
				loop: true,
			});

			await env.run("interpolate", {
				model: "fal/film/video",
				video,
				factor: 3,
				sceneDetection: true,
				loop: "true",
			});
			expect(env.submitted[1]?.input).toEqual({
				video_url: video,
				num_frames: 2,
				use_scene_detection: true,
				loop: true,
			});

			const rife = await env.run("interpolate", { video, sceneDetection: true });
			expect(rife.details.adjustments?.some(note => /sceneDetection/.test(note))).toBe(true);
		});

		it("routes frame arrays to rife/exr and rejects frame arrays on single-video models", async () => {
			const frames = ["https://example.com/f1.exr", "https://example.com/f2.exr"];
			await env.run("interpolate", { video: frames, factor: 2 });
			expect(env.submitted[0]?.model).toBe("fal/rife/exr");
			expect(env.submitted[0]?.input).toEqual({ frame_urls: frames, num_frames: 1 });

			await expect(env.run("interpolate", { model: "fal/rife/video", video: frames })).rejects.toThrow(
				/frame array/,
			);
		});

		it("requires a video input", async () => {
			await expect(env.run("interpolate", { factor: 2 })).rejects.toThrow(/needs a video file or frame array/);
		});
	});

	describe("OpenRouter gen", () => {
		const veo = catalogModel("openrouter", "google/veo-3.1", "openrouter-video");
		const wan = catalogModel("openrouter", "alibaba/wan-2.7", "openrouter-video");

		interface OpenRouterCall {
			method: string;
			path: string;
			authorization: string | null;
			body: Record<string, unknown> | undefined;
		}

		function openRouterFetch(options: {
			calls: OpenRouterCall[];
			submit: Record<string, unknown> | ((body: Record<string, unknown>) => Response);
			polls?: Array<Record<string, unknown>>;
		}): FetchImpl {
			let pollIndex = 0;
			return async (input, init) => {
				const url = new URL(String(input));
				const method = init?.method ?? "GET";
				const text = init?.body === undefined ? undefined : String(init.body);
				const body = text === undefined ? undefined : (JSON.parse(text) as Record<string, unknown>);
				options.calls.push({
					method,
					path: url.pathname,
					authorization: new Headers(init?.headers).get("authorization"),
					body,
				});
				if (method === "POST" && url.pathname === "/v1/videos") {
					if (typeof options.submit === "function") return options.submit(body ?? {});
					return Response.json(options.submit);
				}
				if (method === "GET" && url.pathname.startsWith("/v1/videos/") && url.pathname.endsWith("/content")) {
					return new Response("video-bytes", {
						status: 200,
						headers: { "content-type": "video/mp4" },
					});
				}
				if (method === "GET" && url.pathname.startsWith("/v1/videos/")) {
					const polls = options.polls ?? [{ id: "vid_1", status: "completed" }];
					const poll = polls[Math.min(pollIndex++, polls.length - 1)]!;
					return Response.json(poll);
				}
				return new Response("not found", { status: 404 });
			};
		}

		it("inlines local files as data URIs, heals options, polls to completion and saves output", async () => {
			await Bun.write(env.dir.join("still.png"), PNG_BYTES);
			const calls: OpenRouterCall[] = [];
			const fetchImpl = openRouterFetch({
				calls,
				submit: { id: "vid_1", status: "processing" },
				polls: [{ id: "vid_1", status: "completed" }],
			});
			const outcome = await env.run(
				"gen",
				{
					prompt: "drift over fjords",
					image: { path: "still.png" },
					lastFrame: "https://example.com/end.png",
					references: "https://example.com/ref.png",
					audio: "https://example.com/narr.mp3",
					generateAudio: true,
					duration: "6s",
					resolution: 2160,
					aspectRatio: "16x9",
					seed: "42",
					extra: { creativity: "0.7", custom_knob: "x" },
					outputPath: "clip.mp4",
				},
				{
					available: OPENROUTER_ONLY,
					models: [veo, wan],
					credentials: { openrouter: "sk-or-test" },
					fetch: fetchImpl,
				},
			);

			expect(calls.map(call => `${call.method} ${call.path}`)).toEqual([
				"POST /v1/videos",
				"GET /v1/videos/vid_1",
				"GET /v1/videos/vid_1/content",
			]);
			expect(calls.every(call => call.authorization === "Bearer sk-or-test")).toBe(true);
			const body = calls[0]?.body ?? {};
			const frameImages = body.frame_images as Array<Record<string, unknown>>;
			expect(frameImages).toHaveLength(2);
			const first = frameImages[0]!.image_url as { url: string };
			expect(first.url.startsWith("data:image/png;base64,")).toBe(true);
			expect(Buffer.from(first.url.split(",")[1]!, "base64")).toEqual(Buffer.from(PNG_BYTES));
			expect(frameImages[1]).toEqual({
				type: "image_url",
				image_url: { url: "https://example.com/end.png" },
				frame_type: "last_frame",
			});
			expect(body).toMatchObject({
				model: "google/veo-3.1",
				prompt: "drift over fjords",
				duration: 6,
				resolution: "4K",
				aspect_ratio: "16:9",
				input_references: [
					{ type: "image_url", image_url: { url: "https://example.com/ref.png" } },
					{ type: "audio_url", audio_url: { url: "https://example.com/narr.mp3" } },
				],
				generate_audio: true,
				seed: 42,
				creativity: 0.7,
				provider: { options: { custom_knob: "x" } },
			});
			expect(outcome.details.provider).toBe("openrouter");
			expect(outcome.details.model).toBe("google/veo-3.1");
			expect(outcome.details.jobId).toBe("vid_1");
			expect(outcome.details.status).toBe("succeeded");
			expect(outcome.details.files[0]?.path).toBe(env.dir.join("clip.mp4"));
			expect(await Bun.file(env.dir.join("clip.mp4")).text()).toBe("video-bytes");
			expect(outcome.details.adjustments?.some(note => /resolution 2160 → "4K"/.test(note))).toBe(true);
			expect(outcome.details.adjustments?.some(note => /aspectRatio "16x9" → "16:9"/.test(note))).toBe(true);
			const text = outcome.content[0]?.type === "text" ? outcome.content[0].text : "";
			expect(text).toContain("(OpenRouter)");
			expect(text).toContain("vid_1");
		});

		it("supports audio:false, explicit OpenRouter model ids, and reports failed jobs", async () => {
			const calls: OpenRouterCall[] = [];
			const fastFetch = openRouterFetch({
				calls,
				submit: { id: "vid_1", status: "completed" },
			});
			const outcome = await env.run(
				"gen",
				{
					model: "alibaba/wan-2.7",
					prompt: "waves at dusk",
					audio: false,
					duration: 4,
					resolution: "720p",
					aspectRatio: "auto",
					seed: 7,
					outputPath: "wave.mp4",
				},
				{
					available: OPENROUTER_ONLY,
					models: [veo, wan],
					credentials: { openrouter: "sk-or-test" },
					fetch: fastFetch,
				},
			);
			expect(calls.map(call => `${call.method} ${call.path}`)).toEqual([
				"POST /v1/videos",
				"GET /v1/videos/vid_1/content",
			]);
			expect(calls[0]?.body).toMatchObject({
				model: "alibaba/wan-2.7",
				prompt: "waves at dusk",
				duration: 4,
				resolution: "720p",
				generate_audio: false,
				seed: 7,
			});
			expect(calls[0]?.body).not.toHaveProperty("aspect_ratio");
			expect(calls[0]?.body).not.toHaveProperty("input_references");
			expect(outcome.details.model).toBe("alibaba/wan-2.7");
			expect(await Bun.file(env.dir.join("wave.mp4")).text()).toBe("video-bytes");

			const failedCalls: OpenRouterCall[] = [];
			const failedFetch = openRouterFetch({
				calls: failedCalls,
				submit: { id: "vid_fail", status: "failed", error: "content policy" },
			});
			await expect(
				env.run(
					"gen",
					{ prompt: "nope" },
					{
						available: OPENROUTER_ONLY,
						models: [veo],
						credentials: { openrouter: "sk-or-test" },
						fetch: failedFetch,
					},
				),
			).rejects.toThrow(/vid_fail failed.*content policy/);
		});

		describe("with two logins", () => {
			/** Shows a job only to the login that started it. A response fails the first request of its step, a function all. */
			async function generate(
				refusals: Partial<Record<"submit" | "poll" | "download", Response | (() => Response | Promise<Response>)>>,
				auth?: AuthStorage,
			) {
				vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
				const calls: string[] = [];
				let owner: string | undefined;
				const fetchImpl: FetchImpl = async (input, init) => {
					const { pathname } = new URL(String(input));
					const key = new Headers(init?.headers).get("authorization")!;
					const step = init?.method === "POST" ? "submit" : pathname.endsWith("/content") ? "download" : "poll";
					calls.push(`${step} ${key}`);
					const refusal = refusals[step];
					if (typeof refusal === "function") return refusal();
					delete refusals[step];
					if (refusal) return refusal;
					if (step === "submit") {
						owner = key;
						return Response.json({ id: "vid_1", status: "processing" });
					}
					if (key !== owner) return Response.json({ error: { message: "job not found" } }, { status: 404 });
					return step === "poll"
						? Response.json({ id: "vid_1", status: "completed" })
						: new Response("video-bytes", { headers: { "content-type": "video/mp4" } });
				};
				const { details } = await env.run(
					"gen",
					{ prompt: "waves" },
					{
						available: BOTH,
						models: [veo],
						credentials: { openrouter: ["sk-one", "sk-two"] },
						settings: Settings.isolated({ modelRoles: { video: "openrouter/google/veo-3.1" } }),
						fetch: fetchImpl,
						...(auth && { auth }),
					},
				);
				expect(await Bun.file(details.files![0]!.path).text()).toBe("video-bytes");
				return { calls, owner };
			}

			it.each([
				[401, "invalid key"],
				[403, "forbidden"],
				[429, "You have exceeded your current quota"],
			])("polls and downloads with the login that submitted after a %d", async (status, message) => {
				const refusal = () => Response.json({ error: { message } }, { status });
				const { calls, owner } = await generate({ poll: refusal(), download: refusal() });
				expect(calls).toEqual(["submit", "poll", "poll", "download", "download"].map(step => `${step} ${owner}`));
			});

			it("follows the job with the second login when the first could not submit", async () => {
				const refusal = Response.json({ error: { message: "forbidden" } }, { status: 403 });
				const { calls, owner } = await generate({ submit: refusal });
				expect(calls[0]).not.toBe(`submit ${owner}`);
				expect(calls.slice(1)).toEqual(["submit", "poll", "download"].map(step => `${step} ${owner}`));
			});

			it.each(["poll", "download"] as const)("says that the login is gone at the %s, with the job", async step => {
				const auth = createInMemoryAuthStorage();
				const logOut = async () => {
					await auth.credentials.remove("openrouter");
					return new Response("busy", { status: 503 });
				};
				const error = await generate({ [step]: logOut }, auth).then(
					() => undefined,
					(reason: unknown) => reason,
				);
				expect(error).toBeInstanceOf(JobAccountGoneError);
				expect(String(error)).toContain("vid_1");
			});

			it("names the job when its video cannot be downloaded", async () => {
				const refusal = () => Response.json({ error: { message: "no such video" } }, { status: 410 });
				await expect(generate({ download: refusal })).rejects.toThrow(
					/Could not download OpenRouter video job vid_1, which finished and may be billed: .*no such video/,
				);
			});

			it("names the job when it cannot be followed any more", async () => {
				const refusal = Response.json({ error: { message: "gone" } }, { status: 410 });
				await expect(generate({ poll: refusal })).rejects.toThrow(
					/Lost track of OpenRouter video job vid_1, which may still run and be billed: .*gone/,
				);
			});
		});

		it("reports unknown OpenRouter models with available ids", async () => {
			const calls: OpenRouterCall[] = [];
			const fetchImpl = openRouterFetch({ calls, submit: { id: "vid_1", status: "completed" } });
			await expect(
				env.run(
					"gen",
					{ model: "fake/missing", prompt: "x" },
					{
						available: OPENROUTER_ONLY,
						models: [veo, wan],
						credentials: { openrouter: "sk-or-test" },
						fetch: fetchImpl,
					},
				),
			).rejects.toThrow(/Unknown video model "fake\/missing".*openrouter\/google\/veo-3\.1/);
			expect(calls).toHaveLength(0);
		});

		it("prefers Stencil defaults when both providers are available but routes explicit OpenRouter ids to OpenRouter", async () => {
			await env.run(
				"gen",
				{ prompt: "stencil clip" },
				{ available: BOTH, models: [veo], credentials: { openrouter: "sk-or-test" } },
			);
			expect(env.submitted[0]?.model).toBe("fal/veo3.1/fast");

			const calls: OpenRouterCall[] = [];
			const fetchImpl = openRouterFetch({ calls, submit: { id: "vid_1", status: "completed" } });
			await env.run(
				"gen",
				{ model: "google/veo-3.1", prompt: "openrouter clip", outputPath: "or.mp4" },
				{
					available: BOTH,
					models: [veo],
					credentials: { openrouter: "sk-or-test" },
					fetch: fetchImpl,
				},
			);
			expect(calls[0]?.body).toMatchObject({ model: "google/veo-3.1", prompt: "openrouter clip" });
		});

		describe("video role", () => {
			const acme = catalogModel("acme", "google/veo-3.1", "openrouter-video");
			const role = (video: string) => Settings.isolated({ modelRoles: { video } });
			const completed = { id: "vid_1", status: "completed" };

			it("runs the configured model instead of the Stencil default and names its provider", async () => {
				const calls: OpenRouterCall[] = [];
				const outcome = await env.run(
					"gen",
					{ prompt: "waves" },
					{
						available: BOTH,
						models: [veo, acme],
						settings: role("acme/google/veo-3.1"),
						fetch: openRouterFetch({ calls, submit: completed }),
					},
				);
				expect(env.submitted).toHaveLength(0);
				expect(calls[0]?.authorization).toBe("Bearer key-acme");
				expect(outcome.details.provider).toBe("acme");
				const text = outcome.content[0]?.type === "text" ? outcome.content[0].text : "";
				expect(text).toContain("(acme)");
				expect(text).not.toContain("OpenRouter");
			});

			it("lets an explicit model win over the role", async () => {
				await env.run(
					"gen",
					{ model: "fal/veo3.1/fast", prompt: "waves" },
					{ available: BOTH, models: [veo], settings: role("google/veo-3.1") },
				);
				expect(env.submitted.map(job => job.model)).toEqual(["fal/veo3.1/fast"]);
			});

			it("skips entries that cannot run, down to a hosted one", async () => {
				await env.run(
					"gen",
					{ prompt: "a talking bird" },
					{
						available: BOTH,
						models: [veo, acme],
						credentials: { acme: undefined },
						settings: role("acme/google/veo-3.1, stencil/fal-ai/ovi, google/veo-3.1"),
					},
				);
				expect(env.submitted.map(job => job.model)).toEqual(["fal/ovi"]);
			});

			it("refuses instead of using the Stencil default when no entry can run, and leaves other actions alone", async () => {
				const options = {
					available: BOTH,
					models: [veo, acme],
					credentials: { acme: undefined },
					settings: role("acme/google/veo-3.1"),
				};
				await expect(env.run("gen", { prompt: "waves" }, options)).rejects.toThrow(/modelRoles\.video/);
				expect(env.submitted).toHaveLength(0);
				await env.run("upscale", { video: "https://example.com/a.mp4" }, options);
				expect(env.submitted.map(job => job.model)).toEqual(["fal/seedvr/upscale/video"]);
			});

			it.each([
				["OpenRouter only", OPENROUTER_ONLY],
				["Stencil too", BOTH],
			])(
				"refuses an unknown model instead of billing another one of its provider (%s)",
				async (_name, available) => {
					const calls: OpenRouterCall[] = [];
					const options = {
						available,
						models: [acme, veo],
						fetch: openRouterFetch({ calls, submit: completed }),
					};
					await expect(
						env.run("gen", { prompt: "waves" }, { ...options, settings: role("openrouter/google/retired") }),
					).rejects.toThrow(/modelRoles\.video/);
					const chain = Settings.isolated({ "retry.fallbackChains": { video: ["openrouter/google/retired"] } });
					await expect(env.run("gen", { prompt: "waves" }, { ...options, settings: chain })).rejects.toThrow(
						/retry\.fallbackChains\.video/,
					);
					expect(calls).toHaveLength(0);
					expect(env.submitted).toHaveLength(0);
				},
			);

			it("passes over an unknown provider only for another listed model", async () => {
				const calls: OpenRouterCall[] = [];
				const options = {
					available: BOTH,
					models: [veo],
					fetch: openRouterFetch({ calls, submit: completed }),
				};
				const outcome = await env.run(
					"gen",
					{ prompt: "waves" },
					{ ...options, settings: role("gone/x, openrouter/google/veo-3.1") },
				);
				expect(outcome.details.provider).toBe("openrouter");
				expect(env.submitted).toHaveLength(0);
				await expect(
					env.run("gen", { prompt: "waves" }, { available: BOTH, models: [veo], settings: role("gone/x") }),
				).rejects.toThrow(/modelRoles\.video/);
				expect(env.submitted).toHaveLength(0);
			});

			it("ignores a chat model, but not an unknown model listed after it", async () => {
				const talk = catalogModel("openrouter", "vendor/talk", "openai-completions", "chat");
				const options = { available: BOTH, models: [veo, talk] };
				const fetchImpl = openRouterFetch({ calls: [], submit: completed });
				const broken = { ...options, fetch: fetchImpl, settings: role("openrouter/vendor/talk, gone/x") };
				await expect(env.run("gen", { prompt: "waves" }, broken)).rejects.toThrow(/modelRoles\.video/);
				expect(env.submitted).toHaveLength(0);
				await env.run("gen", { prompt: "waves" }, { ...options, settings: role("openrouter/vendor/talk") });
				expect(env.submitted.map(job => job.model)).toEqual(["fal/veo3.1/fast"]);
			});

			it("matches a role's provider in any case, as for other roles", async () => {
				const talk = catalogModel("openrouter", "vendor/talk", "openai-completions", "chat");
				const calls: OpenRouterCall[] = [];
				const options = { available: BOTH, models: [veo, acme, talk] };
				const fetchImpl = openRouterFetch({ calls, submit: completed });
				const settings = role("OpenRouter/google/veo-3.1");
				const outcome = await env.run("gen", { prompt: "waves" }, { ...options, settings, fetch: fetchImpl });
				expect(outcome.details).toMatchObject({ provider: "openrouter", model: "google/veo-3.1" });
				expect(calls.filter(call => call.authorization !== "Bearer key-openrouter")).toEqual([]);
				expect(env.submitted).toHaveLength(0);
				// A chat model is still other work, and a hosted model still hosted.
				await env.run("gen", { prompt: "waves" }, { ...options, settings: role("OpenRouter/vendor/talk") });
				await env.run("gen", { prompt: "a talking bird" }, { ...options, settings: role("Stencil/fal-ai/ovi") });
				expect(env.submitted.map(job => job.model)).toEqual(["fal/veo3.1/fast", "fal/ovi"]);
			});

			it.each(["alibaba/wan", "Alibaba/Wan:high", "wan-2.7"])(
				"runs the model a part of its id names: %s",
				async value => {
					const calls: OpenRouterCall[] = [];
					const wanModel = catalogModel("openrouter", "alibaba/wan-2.7", "openrouter-video");
					await env.run(
						"gen",
						{ prompt: "waves" },
						{
							available: OPENROUTER_ONLY,
							models: [veo, wanModel],
							settings: role(value),
							fetch: openRouterFetch({ calls, submit: completed }),
						},
					);
					expect(calls[0]?.body).toMatchObject({ model: "alibaba/wan-2.7" });
				},
			);

			it("follows a chat role only to a video model", async () => {
				const calls: OpenRouterCall[] = [];
				const wanModel = catalogModel("openrouter", "alibaba/wan-2.7", "openrouter-video");
				const options = { available: BOTH, models: [veo, wanModel] };
				const settings = (smol: string) => Settings.isolated({ modelRoles: { video: "@smol", smol } });
				const fetchImpl = openRouterFetch({ calls, submit: completed });
				await env.run(
					"gen",
					{ prompt: "waves" },
					{ ...options, settings: settings("alibaba/wan-2.7"), fetch: fetchImpl },
				);
				expect(calls[0]?.body).toMatchObject({ model: "alibaba/wan-2.7" });
				await env.run("gen", { prompt: "waves" }, { ...options, settings: settings("absent/talk") });
				expect(env.submitted.map(job => job.model)).toEqual(["fal/veo3.1/fast"]);
			});

			it("ignores a chat role whose chain moves it to another provider", async () => {
				const talk = catalogModel("openrouter", "vendor/talk", "openai-completions", "chat");
				const settings = Settings.isolated({
					modelRoles: { video: "openrouter/vendor/talk" },
					"retry.fallbackChains": { video: ["google-vertex/*"] },
				});
				await env.run("gen", { prompt: "waves" }, { available: BOTH, models: [veo, talk], settings });
				expect(env.submitted.map(job => job.model)).toEqual(["fal/veo3.1/fast"]);
			});

			it("runs provider/id on that provider when an earlier one lists the same id", async () => {
				const calls: OpenRouterCall[] = [];
				const options = {
					available: OPENROUTER_ONLY,
					models: [acme, veo],
					fetch: openRouterFetch({ calls, submit: completed }),
				};
				const model = "openrouter/google/veo-3.1";
				const explicit = await env.run("gen", { model, prompt: "waves" }, options);
				const configured = await env.run("gen", { prompt: "waves" }, { ...options, settings: role(model) });
				expect([explicit.details.provider, configured.details.provider]).toEqual(["openrouter", "openrouter"]);
				expect(calls.length).toBeGreaterThan(0);
				expect(calls.filter(call => call.authorization !== "Bearer key-openrouter")).toEqual([]);
			});

			it("names the custom provider when its job fails", async () => {
				await expect(
					env.run(
						"gen",
						{ model: "acme/google/veo-3.1", prompt: "waves" },
						{
							available: BOTH,
							models: [veo, acme],
							fetch: openRouterFetch({
								calls: [],
								submit: { id: "vid_1", status: "failed", error: "quota" },
							}),
						},
					),
				).rejects.toThrow(/^acme video job vid_1 failed.*quota/);
			});
		});

		it("rejects non-gen actions when only OpenRouter video is available", async () => {
			await expect(
				env.run(
					"edit",
					{ video: "https://example.com/clip.mp4", prompt: "x" },
					{
						available: OPENROUTER_ONLY,
						models: [veo],
						credentials: { openrouter: "sk-or-test" },
					},
				),
			).rejects.toThrow(/Stencil Cloud login.*gen only/i);
		});
	});

	describe("extension providers", () => {
		const EXTENSION_ONLY: MediaAvailability = { ...NO_VIDEO, extensionJobs: ["video"] };
		const role = (video: string) => Settings.isolated({ modelRoles: { video } });

		/** Jobs of the model `clip` that finish at once; `jobs` records what the provider was sent. */
		function clipJobs(inputSchema: Record<string, unknown>) {
			const jobs: SubmittedJob[] = [];
			const mediaJobs: MediaJobsDefinition = {
				models: [{ id: "clip", name: "Clip", kind: "video", inputSchema }],
				submit: async ({ model, input }) => {
					jobs.push({ model, input });
					return {
						id: "7",
						model,
						status: "succeeded",
						outputs: [{ data: new TextEncoder().encode("acme-bytes"), contentType: "video/mp4", field: "video" }],
					};
				},
				get: async () => {
					throw new Error("the job had already finished");
				},
			};
			return { jobs, options: { mediaJobs, extensionKey: "sk-acme" } };
		}

		it("runs the role's model without a Stencil login, healed against its own schema", async () => {
			const { jobs, options } = clipJobs(SCHEMAS["fal/veo3.1/fast"]!);
			const outcome = await env.run(
				"gen",
				{ prompt: "waves", duration: 5, resolution: 2160 },
				{ ...options, available: EXTENSION_ONLY, settings: role("acme/clip") },
			);
			expect(jobs).toEqual([{ model: "clip", input: { prompt: "waves", duration: "6s", resolution: "4k" } }]);
			expect(env.submitted).toHaveLength(0);
			expect(outcome.details).toMatchObject({ provider: "acme", model: "acme/clip", jobId: "acme/7" });
			expect(await Bun.file(outcome.details.files[0]!.path).text()).toBe("acme-bytes");
		});

		describe("videoEdit role", () => {
			const veo = catalogModel("openrouter", "google/veo-3.1", "openrouter-video");
			const EDIT_SCHEMA = {
				type: "object",
				properties: { video_url: { type: "string" }, prompt: { type: "string" } },
				required: ["video_url", "prompt"],
			};
			const video = "https://example.com/clip.mp4";

			it("edits with its own model, past a listed model that only generates", async () => {
				const { jobs, options } = clipJobs(EDIT_SCHEMA);
				await env.run(
					"edit",
					{ video, prompt: "blue glaze" },
					{
						...options,
						available: { ...BOTH, extensionJobs: ["video"] },
						models: [veo],
						credentials: { openrouter: "sk-or-test" },
						settings: Settings.isolated({
							modelRoles: { video: "fal/ovi", videoEdit: [`${veo.provider}/${veo.id}`, "acme/clip"] },
						}),
					},
				);
				expect(jobs).toEqual([{ model: "clip", input: { video_url: video, prompt: "blue glaze" } }]);
				expect(env.submitted).toHaveLength(0);
			});

			it("leaves an edit on the input-based default when only the video role is set", async () => {
				const { jobs, options } = clipJobs(EDIT_SCHEMA);
				await env.run("edit", { video, prompt: "blue glaze" }, { ...options, settings: role("acme/clip") });
				expect(jobs).toHaveLength(0);
				expect(env.submitted.map(job => job.model)).toEqual(["fal/wan/v2.7/edit-video"]);
			});

			it("fails before submitting when the configured edit model cannot run", async () => {
				await expect(
					env.run(
						"edit",
						{ video, prompt: "blue glaze" },
						{ settings: Settings.isolated({ modelRoles: { videoEdit: "gone/x" } }) },
					),
				).rejects.toThrow(/modelRoles\.videoEdit/);
				expect(env.submitted).toHaveLength(0);
			});
		});

		it("lets an explicit model win over the role in both directions", async () => {
			const { jobs, options } = clipJobs(SCHEMAS["fal/veo3.1/fast"]!);
			await env.run(
				"gen",
				{ model: "fal/veo3.1/fast", prompt: "waves" },
				{ ...options, settings: role("acme/clip") },
			);
			expect(env.submitted.map(job => job.model)).toEqual(["fal/veo3.1/fast"]);
			expect(jobs).toHaveLength(0);

			await env.run("gen", { model: "acme/clip", prompt: "waves" }, { ...options, settings: role("fal/ovi") });
			expect(jobs).toHaveLength(1);
			expect(env.submitted).toHaveLength(1);
		});

		it("runs other actions on an explicit extension model only", async () => {
			const { jobs, options } = clipJobs(SCHEMAS["fal/seedvr/upscale/video"]!);
			const video = "https://example.com/a.mp4";
			const settings = role("acme/clip");
			await env.run("upscale", { video }, { ...options, settings });
			expect(env.submitted.map(job => job.model)).toEqual(["fal/seedvr/upscale/video"]);
			expect(jobs).toHaveLength(0);

			await env.run("upscale", { video, model: "acme/clip" }, { ...options, available: EXTENSION_ONLY, settings });
			expect(jobs[0]?.input).toMatchObject({ video_url: video });
			await expect(
				env.run("upscale", { video }, { ...options, available: EXTENSION_ONLY, settings }),
			).rejects.toThrow(/pass `model`/);
			expect(jobs).toHaveLength(1);
		});

		it("sends sync_mode only where the extension's schema has it", async () => {
			const { jobs, options } = clipJobs(SCHEMAS["fal/sync-lipsync/v3"]!);
			await env.run(
				"lipsync",
				{
					model: "acme/clip",
					video: "https://example.com/actor.mp4",
					audio: "https://example.com/line.wav",
					sync_mode: "loop",
				},
				{ ...options, available: EXTENSION_ONLY },
			);
			expect(jobs[0]?.input).toEqual({
				video_url: "https://example.com/actor.mp4",
				audio_url: "https://example.com/line.wav",
				sync_mode: "loop",
			});
		});

		it("does not use Stencil when the role's provider has no credential", async () => {
			const { jobs, options } = clipJobs(SCHEMAS["fal/veo3.1/fast"]!);
			await expect(
				env.run(
					"gen",
					{ prompt: "waves" },
					{ mediaJobs: options.mediaJobs, available: STENCIL_ONLY, settings: role("acme/clip") },
				),
			).rejects.toThrow(/acme has no credential/);
			expect(jobs).toHaveLength(0);
			expect(env.submitted).toHaveLength(0);
		});

		it("does not try the role's next model once a job was sent", async () => {
			let attempts = 0;
			const { options } = clipJobs(SCHEMAS["fal/veo3.1/fast"]!);
			const mediaJobs: MediaJobsDefinition = {
				...options.mediaJobs,
				submit: async () => {
					attempts++;
					throw Object.assign(new Error("bad gateway"), { status: 502 });
				},
			};
			await expect(
				env.run(
					"gen",
					{ prompt: "waves" },
					{ ...options, mediaJobs, available: STENCIL_ONLY, settings: role("acme/clip, fal/ovi") },
				),
			).rejects.toThrow(/acme did not confirm the job/);
			expect(attempts).toBe(1);
			expect(env.submitted).toHaveLength(0);
		});
	});

	describe("availability gating", () => {
		const veo = catalogModel("openrouter", "google/veo-3.1", "openrouter-video");

		it("detects authenticated OpenRouter video models and honors offline mode", () => {
			const authedAuth = createInMemoryAuthStorage();
			authedAuth.keys.setRuntime("openrouter", "sk-or-test");
			const authed = new ModelRegistry(authedAuth);
			authed.getAvailable = () => [veo];
			expect(openrouterVideoAvailable(Settings.isolated(), authed, undefined)).toBe(true);

			const offline = Settings.isolated({ "models.offline": true });
			expect(openrouterVideoAvailable(offline, authed, undefined)).toBe(false);
			const stencilSession = catalogModel(STENCIL_PROVIDER, "stencil/session", "openai-responses", "chat");
			expect(openrouterVideoAvailable(offline, authed, stencilSession)).toBe(false);
			expect(openrouterVideoAvailable(offline, authed, veo)).toBe(true);
			authed.getAvailable = () => [catalogModel(STENCIL_PROVIDER, "fal/veo3.1", "openrouter-video")];
			authedAuth.keys.setRuntime(STENCIL_PROVIDER, "test-key");
			expect(openrouterVideoAvailable(Settings.isolated(), authed, undefined)).toBe(false);

			const unauthedModel = catalogModel("openrouter-unauthed", "google/veo-3.1", "openrouter-video");
			const unauthed = new ModelRegistry(createInMemoryAuthStorage());
			unauthed.getAvailable = () => [unauthedModel];
			expect(openrouterVideoAvailable(Settings.isolated(), unauthed, undefined)).toBe(false);

			const empty = new ModelRegistry(authedAuth);
			empty.getAvailable = () => [];
			expect(openrouterVideoAvailable(Settings.isolated(), empty, undefined)).toBe(false);
		});

		it("refuses video requests when nothing can run or the route is gated", async () => {
			await expect(env.run("gen", { prompt: "x" }, { available: NO_VIDEO })).rejects.toThrow(
				/No video model can run/,
			);
			await expect(
				env.run("gen", { model: "fal/veo3.1/fast", prompt: "x" }, { available: OPENROUTER_ONLY }),
			).rejects.toThrow(/Stencil Cloud video models are not available/);
			await expect(
				env.run(
					"edit",
					{ model: "google/veo-3.1", video: "https://example.com/clip.mp4", prompt: "x" },
					{ available: BOTH },
				),
			).rejects.toThrow(/OpenRouter video models only support media\.video\.gen/);
			await expect(
				env.run("edit", { video: "https://example.com/clip.mp4", prompt: "x" }, { available: OPENROUTER_ONLY }),
			).rejects.toThrow(/Stencil Cloud login/);
			expect(env.submitted).toHaveLength(0);
		});
	});

	describe("help template", () => {
		it("shows all six actions for hosted video and only gen for OpenRouter-only sessions", () => {
			const hosted = prompt.render(mediaVideoDocumentation, {
				hosted_video: true,
				extension_video: false,
				openrouter_video: false,
			});
			for (const method of ["gen", "edit", "extend", "upscale", "lipsync", "interpolate"]) {
				expect(hosted).toContain(`media.video.${method}(`);
			}
			const openrouter = prompt.render(mediaVideoDocumentation, {
				hosted_video: false,
				extension_video: false,
				openrouter_video: true,
			});
			expect(openrouter).toContain("media.video.gen(");
			for (const method of ["edit", "extend", "upscale", "lipsync", "interpolate"]) {
				expect(openrouter).not.toContain(`media.video.${method}(`);
			}
		});
	});
});

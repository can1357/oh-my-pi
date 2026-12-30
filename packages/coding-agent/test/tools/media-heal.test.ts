import { describe, expect, it } from "bun:test";
import type { MediaModelDetail } from "@oh-my-pi/pi-coding-agent/stencil/media-client";
import {
	clampNumber,
	damerauLevenshtein,
	extractRootSchema,
	healAgainstSchema,
	healValue,
	normalizeAudioFormat,
	parseAspectRatio,
	parseDimensionPair,
	parseDurationSeconds,
	parseResolution,
	type RootSchema,
	type SchemaNode,
	snapToNumericEnum,
} from "@oh-my-pi/pi-coding-agent/tools/media/heal";
import {
	bindAudioFormat,
	bindDuration,
	bindForm,
	bindMediaFiles,
	bindShape,
	type FieldBinding,
	FormBinder,
} from "@oh-my-pi/pi-coding-agent/tools/media/schema-fit";
import { summarizeSchema } from "@oh-my-pi/pi-coding-agent/tools/media/schema-cache";
import {
	formatAdjustmentsLine,
	mediaOutputOption,
	normalizeHostedModelId,
	offersMedia,
	unwrapFileInputList,
} from "@oh-my-pi/pi-coding-agent/tools/media/types";

const syncLipsyncSchema = {
	type: "object",
	required: ["video_url", "audio_url"],
	properties: {
		video_url: { type: "string", description: "URL of the input video" },
		audio_url: { type: "string", description: "URL of the input audio" },
		sync_mode: {
			type: "string",
			enum: ["cut_off", "loop", "bounce", "silence", "remap"],
			default: "cut_off",
		},
		options: {
			anyOf: [
				{
					type: "object",
					properties: {
						prompt: { anyOf: [{ type: "string", enum: ["happy", "sad"] }, { type: "null" }] },
						sync_mode: {
							type: "string",
							enum: ["cut_off", "loop", "bounce", "silence", "remap"],
							default: "cut_off",
						},
					},
				},
				{ type: "null" },
			],
		},
	},
};

const booguSchema = {
	type: "object",
	required: ["prompt"],
	properties: {
		seed: { anyOf: [{ type: "integer" }, { type: "null" }] },
		prompt: { type: "string" },
		sync_mode: { type: "boolean", default: false },
		image_size: {
			anyOf: [
				{
					type: "object",
					properties: {
						width: { type: "integer", default: 512, minimum: 1, maximum: 14142 },
						height: { type: "integer", default: 512, minimum: 1, maximum: 14142 },
					},
				},
				{
					type: "string",
					enum: ["square_hd", "square", "portrait_4_3", "portrait_16_9", "landscape_4_3", "landscape_16_9"],
				},
			],
		},
		num_images: { type: "integer", default: 1, minimum: 1, maximum: 4 },
		num_inference_steps: { type: "integer", default: 30, minimum: 20, maximum: 50 },
	},
};

const minimaxSchema = {
	type: "object",
	required: ["text"],
	properties: {
		text: { type: "string" },
		voice_setting: {
			type: "object",
			default: { vol: 1, pitch: 0, speed: 1, voice_id: "Wise_Woman", english_normalization: false },
			properties: {
				vol: { type: "number", default: 1, minimum: 0.01, maximum: 10 },
				pitch: { type: "number" },
				speed: { type: "number" },
				voice_id: { type: "string" },
				english_normalization: { type: "boolean" },
			},
		},
	},
};

const veoSchema = {
	type: "object",
	required: ["prompt"],
	properties: {
		prompt: { type: "string" },
		image_url: { type: "string" },
		duration: { type: "string", enum: ["4s", "6s", "8s"], default: "8s" },
		aspect_ratio: { type: "string", enum: ["auto", "16:9", "9:16"], default: "auto" },
		resolution: { type: "string", enum: ["720p", "1080p", "4k"], default: "720p" },
		generate_audio: { type: "boolean", default: true },
		negative_prompt: { anyOf: [{ type: "string" }, { type: "null" }] },
	},
};

const seedreamSchema = {
	type: "object",
	required: ["prompt"],
	properties: {
		prompt: { type: "string" },
		image_urls: { type: "array", items: { type: "string" } },
		image_size: {
			type: "object",
			default: { width: 2048, height: 2048 },
			properties: { width: { type: "integer" }, height: { type: "integer" } },
		},
	},
};

const geminiEditSchema = {
	type: "object",
	required: ["prompt"],
	anyOf: [
		{ required: ["image_urls"], properties: { image_urls: {} } },
		{ required: ["history"], properties: { history: {} } },
		{ required: ["context"], properties: { context: {} } },
	],
	properties: {
		prompt: { type: "string" },
		image_urls: { type: "array", items: { type: "string" } },
		history: {
			type: "array",
			items: {
				type: "object",
				required: ["role", "parts"],
				properties: {
					role: { type: "string", enum: ["user", "model"] },
					parts: { type: "array", items: { type: "string" } },
				},
			},
		},
		context: {
			type: "array",
			items: {
				oneOf: [
					{
						type: "object",
						required: ["type", "text"],
						properties: {
							type: { type: "string", enum: ["text"] },
							text: { type: "string" },
						},
					},
					{
						type: "object",
						required: ["type", "image_url"],
						properties: {
							type: { type: "string", enum: ["image"] },
							image_url: { type: "string" },
						},
					},
				],
			},
		},
		resolution: { type: "string", enum: ["0.5K", "1K", "2K", "4K"], default: "1K" },
		sync_mode: { type: "boolean", default: false },
	},
};

const fluxGeneralSchema = {
	type: "object",
	required: ["prompt"],
	properties: {
		prompt: { type: "string" },
		sync_mode: { type: "boolean", default: false },
		loras: {
			anyOf: [
				{
					type: "array",
					items: {
						type: "object",
						required: ["path"],
						properties: {
							path: { type: "string", description: "URL or the path to the LoRA weights." },
							scale: {
								anyOf: [{ type: "number" }, { type: "object", properties: {} }],
							},
						},
					},
				},
				{ type: "null" },
			],
		},
		fill_image: {
			anyOf: [
				{
					type: "object",
					properties: {
						fill_image_url: {
							anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
							default: [],
							description: "URLs of images to be filled for redux prompting",
						},
					},
				},
				{ type: "null" },
			],
		},
	},
};

const fluxProSchema = {
	type: "object",
	required: ["prompt"],
	properties: {
		prompt: { type: "string" },
		aspect_ratio: {
			anyOf: [
				{
					type: "string",
					enum: ["21:9", "16:9", "4:3", "3:2", "1:1", "2:3", "3:4", "9:16", "9:21"],
				},
				{ type: "string" },
			],
			default: "16:9",
		},
		safety_tolerance: { type: "string", enum: ["1", "2", "3", "4", "5", "6"], default: "2" },
	},
};

const kandinskySchema = {
	type: "object",
	required: ["prompt"],
	properties: {
		prompt: { type: "string" },
		image_url: { type: "string" },
		sync_mode: { type: "boolean", default: false },
		upscale_factor: {
			enum: [2, 2.25, 4, null],
			anyOf: [{ type: "number" }, { type: "null" }],
		},
		aspect_ratio: {
			anyOf: [
				{ type: "string", enum: ["16:9", "9:16", "1:1", "4:3", "3:4"] },
				{ type: "string", enum: ["auto"] },
			],
			default: "auto",
		},
	},
};

const moondreamSchema = {
	type: "object",
	required: ["image_url", "object"],
	properties: {
		image_url: { type: "string" },
		object: { type: "string" },
		spatial_references: {
			anyOf: [
				{
					type: "array",
					items: {
						anyOf: [
							{
								type: "object",
								required: ["x", "y"],
								properties: { x: { type: "number" }, y: { type: "number" } },
							},
							{ type: "array", items: { type: "number" } },
						],
					},
				},
				{ type: "null" },
			],
		},
	},
};

const heygenSchema = {
	type: "object",
	required: ["image_url"],
	properties: {
		image_url: { type: "string" },
		background: {
			type: "object",
			properties: {
				type: { type: "string", enum: ["color", "image", "video"], default: "color" },
				value: {
					type: "string",
					default: "#FFFFFF",
					description: "Background value - hex color for 'color' type, URL for 'image' or 'video' type",
				},
			},
		},
	},
};

describe("heal parsers and helpers", () => {
	it("parses durations, ratios, dimensions and resolutions", () => {
		expect(parseDurationSeconds("30s")).toBe(30);
		expect(parseDurationSeconds("5000ms")).toBe(5);
		expect(parseDurationSeconds("1m")).toBe(60);
		expect(parseDurationSeconds(7)).toBe(7);
		expect(parseDurationSeconds("nope")).toBeUndefined();
		expect(parseAspectRatio("16x9")).toEqual({ width: 16, height: 9 });
		expect(parseAspectRatio("16/9")).toEqual({ width: 16, height: 9 });
		expect(parseAspectRatio("portrait_16_9")).toEqual({ width: 9, height: 16 });
		expect(parseDimensionPair("1024x1536")).toEqual({ width: 1024, height: 1536 });
		expect(parseDimensionPair({ width: "512", height: 768 })).toEqual({ width: 512, height: 768 });
		expect(parseResolution("4k")).toEqual({ width: 3840, height: 2160 });
		expect(parseResolution("2160p")).toEqual({ width: 3840, height: 2160 });
		expect(parseResolution("2K")).toEqual({ width: 2560, height: 1440 });
		expect(parseResolution("1440p")).toEqual({ width: 2560, height: 1440 });
		expect(parseResolution("fhd")?.height).toBe(1080);
	});

	it("handles audio formats, numeric snapping and edit distance", () => {
		expect(normalizeAudioFormat("MPEG")).toBe("mp3");
		expect(normalizeAudioFormat("wave")).toBe("wav");
		expect(normalizeAudioFormat("ogg_opus")).toBe("opus");
		expect(normalizeAudioFormat("pcm_44100")).toBe("pcm");
		expect(normalizeAudioFormat("unknown")).toBeUndefined();
		expect(clampNumber(999, 20, 50)).toBe(50);
		expect(clampNumber(5, 20, 50)).toBe(20);
		expect(snapToNumericEnum(7, [4, 6, 8])).toBe(8);
		expect(snapToNumericEnum(3, [4, 2])).toBe(4);
		expect(damerauLevenshtein("promt", "prompt")).toBe(1);
		expect(damerauLevenshtein("gudiance", "guidance")).toBe(1);
	});

	it("normalizes model ids and small option helpers", () => {
		expect(normalizeHostedModelId("stencil/fal-ai/sync-lipsync/v3")).toBe("fal/sync-lipsync/v3");
		expect(normalizeHostedModelId("stencil/fal/veo3")).toBe("fal/veo3");
		expect(unwrapFileInputList(["a.png", { path: "b.png" }, { url: "https://x/c.png" }])).toEqual([
			"a.png",
			"b.png",
			"https://x/c.png",
		]);
		expect(mediaOutputOption({ save_to: "out.mp4" })).toBe("out.mp4");
		expect(formatAdjustmentsLine(["a", "b"])).toBe("Adjusted: a; b");
		expect(formatAdjustmentsLine([])).toBeUndefined();
		expect(
			offersMedia({ image: undefined, speechTts: [], speechStt: ["whisper"], openrouterVideo: false, kinds: [] }),
		).toBe(true);
		expect(offersMedia({ image: undefined, speechTts: [], speechStt: [], openrouterVideo: false, kinds: [] })).toBe(
			false,
		);
	});
});

describe("healAgainstSchema on real schema shapes", () => {
	it("never strips enum sync_mode (root or nested), while stripping boolean sync_mode", () => {
		const sync = healAgainstSchema(extractRootSchema(syncLipsyncSchema), {
			videoUrl: "clip.mp4",
			audioUrl: "vo.wav",
			syncMode: "cut-off",
			options: { syncMode: "loop" },
		});
		expect(sync.input.video_url).toBe("clip.mp4");
		expect(sync.input.audio_url).toBe("vo.wav");
		expect(sync.input.sync_mode).toBe("cut_off");
		expect(sync.input.options).toEqual({ sync_mode: "loop" });
		expect(sync.fileFields.get("video_url")).toBe("strict");
		expect(sync.fileFields.get("audio_url")).toBe("strict");

		const boogu = healAgainstSchema(extractRootSchema(booguSchema), {
			promt: "a cat",
			sync_mode: true,
			imageSize: "1024x1536",
			numImages: "2",
			steps: "999",
			bogus: 123,
		});
		expect(boogu.input).toEqual({
			prompt: "a cat",
			image_size: { width: 1024, height: 1536 },
			num_images: 2,
			num_inference_steps: 50,
		});
		expect(boogu.adjustments).toContain("stripped boolean 'sync_mode'");
		expect(boogu.adjustments.some(note => note.includes("dropped unsupported field 'bogus'"))).toBe(true);
		expect(boogu.adjustments.some(note => note.includes("renamed") && note.includes("prompt"))).toBe(true);
		expect(boogu.adjustments.some(note => note.includes("clamped") && note.includes("num_inference_steps"))).toBe(
			true,
		);
	});

	it("forces boolean sync_mode false when a schema default is true", () => {
		const schema = extractRootSchema({
			type: "object",
			required: ["prompt"],
			properties: {
				prompt: { type: "string" },
				sync_mode: { type: "boolean", default: true },
			},
		});
		const healed = healAgainstSchema(schema, { prompt: "hi" });
		expect(healed.input.sync_mode).toBe(false);
		expect(healed.adjustments.some(note => note.includes("sync_mode"))).toBe(true);
	});

	it("maps named image_size enums and merges nested object defaults", () => {
		const boogu = healAgainstSchema(extractRootSchema(booguSchema), {
			prompt: "waves",
			image_size: "16:9",
		});
		expect(boogu.input.image_size).toBe("landscape_16_9");

		const minimax = healAgainstSchema(extractRootSchema(minimaxSchema), {
			text: "hello world",
			voiceSetting: { speed: "1.2" },
		});
		expect(minimax.input.voice_setting).toEqual({
			vol: 1,
			pitch: 0,
			speed: 1.2,
			voice_id: "Wise_Woman",
			english_normalization: false,
		});
		expect(minimax.adjustments.some(note => note.includes("merged defaults for 'voice_setting'"))).toBe(true);

		const seedream = healAgainstSchema(extractRootSchema(seedreamSchema), {
			prompt: "make it blue",
			image_url: "photo.jpg",
			image_size: { width: 1536 },
		});
		expect(seedream.input.image_urls).toEqual(["photo.jpg"]);
		expect(seedream.input.image_size).toEqual({ width: 1536, height: 2048 });
		expect(seedream.fileFields.get("image_urls")).toBe("strict");
		expect(seedream.fileFields.get("image_urls[0]")).toBe("strict");
	});

	it("heals veo-style aliases, units, enums and { path } wrappers", () => {
		const healed = healAgainstSchema(extractRootSchema(veoSchema), {
			prompt: "steam",
			image: { path: "tea.png" },
			secs: 7,
			aspect: "16x9",
			res: "4K",
			withAudio: "true",
		});
		expect(healed.input).toEqual({
			prompt: "steam",
			image_url: "tea.png",
			duration: "8s",
			aspect_ratio: "16:9",
			resolution: "4k",
			generate_audio: true,
		});
		expect(healed.fileFields.get("image_url")).toBe("strict");
	});

	it("validates root anyOf required alternatives and heals oneOf multimodal context parts", () => {
		const schema = extractRootSchema(geminiEditSchema);
		expect(schema.required).toEqual(["prompt"]);
		expect(schema.requiredAlternatives).toEqual([["image_urls"], ["history"], ["context"]]);
		expect(schema.fields.image_urls?.type).toBe("array");

		const healed = healAgainstSchema(schema, {
			prompt: "recolor",
			image: "a.png",
			resolution: "2160p",
		});
		expect(healed.input.image_urls).toEqual(["a.png"]);
		expect(healed.input.resolution).toBe("4K");
		expect(healed.fileFields.get("image_urls")).toBe("strict");

		expect(() => healAgainstSchema(schema, { prompt: "recolor" })).toThrow(
			"Requires one of: image_urls | history | context",
		);

		const multimodal = healAgainstSchema(schema, {
			prompt: "continue",
			context: [
				{ type: "text", text: "prior turn" },
				{ type: "image", imageUrl: "prev.png" },
			],
		});
		expect(multimodal.input.context).toEqual([
			{ type: "text", text: "prior turn" },
			{ type: "image", image_url: "prev.png" },
		]);
		expect(multimodal.fileFields.get("context[1].image_url")).toBe("strict");
	});

	it("handles loras arrays, nested fill_image, enum-vs-string tie breaking and description URL hints", () => {
		const flux = healAgainstSchema(extractRootSchema(fluxGeneralSchema), {
			prompt: "cyberpunk",
			sync_mode: "true",
			loras: { path: "my.safetensors", scale: "0.8" },
			fill_image: { fill_image_url: "ref.png" },
		});
		expect(flux.input.sync_mode).toBeUndefined();
		expect(flux.input.loras).toEqual([{ path: "my.safetensors", scale: 0.8 }]);
		expect(flux.input.fill_image).toEqual({ fill_image_url: "ref.png" });
		expect(flux.fileFields.get("loras[0].path")).toBe("opportunistic");
		expect(flux.fileFields.get("fill_image.fill_image_url")).toBe("strict");

		const fluxPro = healAgainstSchema(extractRootSchema(fluxProSchema), {
			prompt: "mountain",
			aspect_ratio: "16x9",
			safety_tolerance: 4,
		});
		expect(fluxPro.input.aspect_ratio).toBe("16:9");
		expect(fluxPro.input.safety_tolerance).toBe("4");

		const custom = healAgainstSchema(extractRootSchema(fluxProSchema), {
			prompt: "mountain",
			aspect_ratio: "5:4",
		});
		expect(custom.input.aspect_ratio).toBe("5:4");

		const heygen = healAgainstSchema(extractRootSchema(heygenSchema), {
			image_url: "face.png",
			background: { type: "image", value: "bg.png" },
		});
		expect(heygen.fileFields.get("image_url")).toBe("strict");
		expect(heygen.fileFields.get("background.value")).toBe("opportunistic");
	});

	it("heals mixed enums, flattened unions and heterogeneous array unions", () => {
		const kandinsky = healAgainstSchema(extractRootSchema(kandinskySchema), {
			prompt: "waves",
			image_url: ["sea.png"],
			upscale_factor: "2.25",
			aspectRatio: "16/9",
		});
		expect(kandinsky.input.image_url).toBe("sea.png");
		expect(kandinsky.input.upscale_factor).toBe(2.25);
		expect(kandinsky.input.aspect_ratio).toBe("16:9");

		const moondream = healAgainstSchema(extractRootSchema(moondreamSchema), {
			imageUrl: "scene.jpg",
			object: "cat",
			spatial_references: [{ x: "0.5", y: 0.5 }, ["0.1", "0.2", "0.8", "0.9"]],
		});
		expect(moondream.input.spatial_references).toEqual([{ x: 0.5, y: 0.5 }, [0.1, 0.2, 0.8, 0.9]]);
	});

	it("scales seconds aliases into millisecond fields and validates missing required fields", () => {
		const musicSchema = extractRootSchema({
			type: "object",
			properties: {
				prompt: { anyOf: [{ type: "string" }, { type: "null" }] },
				music_length_ms: { anyOf: [{ type: "integer", minimum: 3000, maximum: 600000 }, { type: "null" }] },
			},
		});
		const healed = healAgainstSchema(musicSchema, { prompt: "upbeat jazz", duration: "30s" });
		expect(healed.input.music_length_ms).toBe(30000);

		const explicit = healAgainstSchema(musicSchema, { prompt: "jazz", duration: "5000ms" });
		expect(explicit.input.music_length_ms).toBe(5000);

		expect(() => healAgainstSchema(extractRootSchema(veoSchema), { image_url: "x.png" })).toThrow(
			"Missing required field: prompt",
		);
	});

	it("omits null for non-nullable fields and accepts null for nullable fields", () => {
		const healed = healAgainstSchema(extractRootSchema(veoSchema), {
			prompt: "waves",
			negative_prompt: null,
			image_url: null,
		});
		expect(healed.input.negative_prompt).toBeNull();
		expect(healed.input.image_url).toBeUndefined();
		expect(healed.adjustments.some(note => note.includes("omitted null"))).toBe(true);
	});

	it("heals single values through healValue", () => {
		const node: SchemaNode = { anyOf: [{ type: "string", enum: ["16:9", "9:16"] }, { type: "string" }] };
		const healed = healValue(node, "16x9", "aspect_ratio");
		expect(healed?.value).toBe("16:9");
		expect(healed?.tier).toBe(1);
		expect(healValue({ type: "integer", minimum: 1, maximum: 10 }, "99", "steps")?.value).toBe(10);
	});
});

describe("bindForm and domain binders", () => {
	const videoSchema = extractRootSchema({
		type: "object",
		required: ["prompt", "image_url"],
		properties: {
			prompt: { type: "string" },
			image_url: { type: "string" },
			image_urls: { type: "array", items: { type: "string" } },
			duration: { type: "string", enum: ["4s", "6s", "8s"], default: "8s" },
			aspect_ratio: { type: "string", enum: ["auto", "16:9", "9:16"], default: "auto" },
			resolution: { type: "string", enum: ["720p", "1080p", "4k"], default: "720p" },
			width: { type: "integer", minimum: 64, maximum: 8192 },
			height: { type: "integer", minimum: 64, maximum: 8192 },
			sync_mode: { type: "boolean", default: false },
			seed: { anyOf: [{ type: "integer" }, { type: "null" }] },
			camera_control: { type: "string", enum: ["none", "pan"] },
		},
	});

	interface VideoParams extends Record<string, unknown> {
		prompt?: string;
		image?: string;
		duration?: string | number;
		aspectRatio?: string;
		resolution?: string;
		extra?: Record<string, unknown>;
	}

	it("binds declarative fields, extra overrides, shape and files together", () => {
		const params: VideoParams = {
			prompt: "waves",
			image: "frame.png",
			duration: "6s",
			aspectRatio: "16x9",
			resolution: "1080p",
			extra: { cameraControl: "pan", seed: "42", sync_mode: true, duration: 8 },
		};
		const bindings: FieldBinding<VideoParams>[] = [
			{ param: "prompt", paths: ["prompt", "text_prompt"], required: true },
			{
				param: "image",
				paths: [],
				bind: (value, binder) => bindMediaFiles(binder, value, ["image_url", "image_urls"]),
			},
			{ param: "duration", paths: [], bind: (value, binder) => bindDuration(binder, value) },
			{
				param: "aspectRatio",
				paths: [],
				bind: (_value, binder) => bindShape(binder, params.aspectRatio, params.resolution, undefined, "video"),
			},
		];
		const result = bindForm(videoSchema, params, bindings, params.extra);
		expect(result.input).toEqual({
			prompt: "waves",
			image_url: "frame.png",
			duration: "8s",
			aspect_ratio: "16:9",
			resolution: "1080p",
			width: 1920,
			height: 1080,
			camera_control: "pan",
			seed: 42,
		});
		expect(result.input.sync_mode).toBeUndefined();
		expect(result.fileFields.get("image_url")).toBe("strict");
		expect(result.adjustments.some(note => note.includes("stripped boolean 'sync_mode'"))).toBe(true);
	});

	it("enforces required bindings and schema required fields", () => {
		const params: VideoParams = { image: "frame.png" };
		const bindings: FieldBinding<VideoParams>[] = [
			{ param: "prompt", paths: ["prompt"], required: true },
			{ param: "image", paths: [], bind: (value, binder) => bindMediaFiles(binder, value, ["image_url"]) },
		];
		expect(() => bindForm(videoSchema, params, bindings)).toThrow("Missing required field: prompt");

		expect(() =>
			bindForm(videoSchema, { prompt: "waves", image: "frame.png", foo: "bar" } as VideoParams, [
				{ param: "prompt", paths: ["prompt"], required: true },
				{ param: "image", paths: [], bind: (value, binder) => bindMediaFiles(binder, value, ["image_url"]) },
				{ param: "foo" as keyof VideoParams, paths: ["not_a_field"], required: true, label: "foo" },
			]),
		).toThrow("no field for foo");
	});

	it("binds shape into enum or dimensions fields and handles auto passthrough", () => {
		const imageSchema = extractRootSchema({
			type: "object",
			properties: {
				image_size: {
					anyOf: [
						{
							type: "object",
							default: { width: 2048, height: 2048 },
							properties: { width: { type: "integer" }, height: { type: "integer" } },
						},
						{
							type: "string",
							enum: ["square_hd", "portrait_4_3", "landscape_4_3", "landscape_16_9"],
						},
					],
				},
				aspect_ratio: { type: "string", enum: ["16:9", "9:16"] },
			},
		});
		const binder = new FormBinder(imageSchema);
		expect(bindShape(binder, "16:9", "4K", undefined, "image")).toBe(true);
		expect(binder.out.image_size).toEqual({ width: 3840, height: 2160 });
		expect(binder.isSet("image_size")).toBe(true);

		const namedBinder = new FormBinder(
			extractRootSchema({
				type: "object",
				properties: { image_size: { type: "string", enum: ["landscape_16_9", "portrait_16_9"] } },
			}),
		);
		expect(bindShape(namedBinder, "16:9", undefined, undefined, "image")).toBe(true);
		expect(namedBinder.out.image_size).toBe("landscape_16_9");

		const autoBinder = new FormBinder(imageSchema);
		expect(bindShape(autoBinder, "auto", undefined, undefined, "image")).toBe(false);
		expect(autoBinder.isSet("aspect_ratio")).toBe(false);
		expect(autoBinder.adjustments.some(note => note.includes("ignored aspect ratio"))).toBe(true);
	});

	it("binds durations across seconds, millisecond, enum and frame fields", () => {
		const msSchema = extractRootSchema({
			type: "object",
			properties: {
				music_length_ms: { anyOf: [{ type: "integer", minimum: 3000, maximum: 600000 }, { type: "null" }] },
			},
		});
		const msBinder = new FormBinder(msSchema);
		expect(bindDuration(msBinder, "30s")).toBe(true);
		expect(msBinder.out.music_length_ms).toBe(30000);
		expect(msBinder.adjustments.some(note => note.includes("milliseconds"))).toBe(true);

		const enumBinder = new FormBinder(
			extractRootSchema({ type: "object", properties: { duration: { type: "string", enum: ["4s", "6s", "8s"] } } }),
		);
		expect(bindDuration(enumBinder, 7)).toBe(true);
		expect(enumBinder.out.duration).toBe("8s");

		const framesSchema = extractRootSchema({
			type: "object",
			properties: {
				num_frames: { type: "integer", minimum: 1, maximum: 240 },
				fps: { type: "integer", default: 24 },
			},
		});
		const framesBinder = new FormBinder(framesSchema);
		expect(bindDuration(framesBinder, 2, 30)).toBe(true);
		expect(framesBinder.out.num_frames).toBe(60);
		expect(framesBinder.out.fps).toBe(30);

		const secondsBinder = new FormBinder(
			extractRootSchema({ type: "object", properties: { duration: { type: "number", minimum: 1, maximum: 10 } } }),
		);
		expect(bindDuration(secondsBinder, "5s")).toBe(true);
		expect(secondsBinder.out.duration).toBe(5);
	});

	it("binds audio formats to model spellings and fails on unsupported choices", () => {
		const musicSchema = extractRootSchema({
			type: "object",
			properties: {
				output_format: {
					type: "string",
					enum: ["mp3_22050_32", "mp3_44100_128", "opus_48000_128"],
					default: "mp3_44100_128",
				},
			},
		});
		const musicBinder = new FormBinder(musicSchema);
		expect(bindAudioFormat(musicBinder, "mp3")).toBe(true);
		expect(musicBinder.out.output_format).toBe("mp3_44100_128");

		const oggBinder = new FormBinder(
			extractRootSchema({
				type: "object",
				properties: { output_format: { type: "string", enum: ["ogg_opus", "wav"] } },
			}),
		);
		expect(bindAudioFormat(oggBinder, "ogg")).toBe(true);
		expect(oggBinder.out.output_format).toBe("ogg_opus");

		const opusBinder = new FormBinder(
			extractRootSchema({
				type: "object",
				properties: { output_format: { type: "string", enum: ["ogg_opus", "wav"] } },
			}),
		);
		expect(bindAudioFormat(opusBinder, "opus")).toBe(true);
		expect(opusBinder.out.output_format).toBe("ogg_opus");

		const nestedBinder = new FormBinder(
			extractRootSchema({
				type: "object",
				properties: {
					audio_setting: {
						type: "object",
						properties: { format: { type: "string", enum: ["mp3", "pcm", "flac"] } },
					},
				},
			}),
		);
		expect(bindAudioFormat(nestedBinder, "pcm")).toBe(true);
		expect(nestedBinder.out.audio_setting).toEqual({ format: "pcm" });

		const unsupportedBinder = new FormBinder(
			extractRootSchema({
				type: "object",
				properties: {
					audio_setting: { type: "object", properties: { format: { type: "string", enum: ["mp3", "pcm"] } } },
				},
			}),
		);
		expect(() => bindAudioFormat(unsupportedBinder, "flac")).toThrow("Unsupported audio format");
	});

	it("binds single and multiple media files and fails on single-file models", () => {
		const singleSchema = extractRootSchema({
			type: "object",
			properties: {
				image_url: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
				image_urls: { type: "array", items: { type: "string" } },
			},
		});
		const singleBinder = new FormBinder(singleSchema);
		expect(bindMediaFiles(singleBinder, "a.png", ["image_url", "image_urls"])).toBe(true);
		expect(singleBinder.out.image_url).toBe("a.png");
		expect(singleBinder.fileFields.get("image_url")).toBe("strict");

		const multiBinder = new FormBinder(singleSchema);
		expect(bindMediaFiles(multiBinder, ["a.png", "b.png"], ["image_url", "image_urls"])).toBe(true);
		expect(multiBinder.out.image_urls).toEqual(["a.png", "b.png"]);
		expect(multiBinder.fileFields.get("image_urls")).toBe("strict");
		expect(multiBinder.fileFields.get("image_urls[0]")).toBe("strict");
		expect(multiBinder.fileFields.get("image_urls[1]")).toBe("strict");

		const onlySingle = new FormBinder(
			extractRootSchema({ type: "object", properties: { image_url: { type: "string" } } }),
		);
		expect(() => bindMediaFiles(onlySingle, ["a.png", "b.png"], ["image_url"])).toThrow("accepts a single file");
	});
});

describe("summarizeSchema", () => {
	it("renders a compact capped field table with nested fields and alternatives", () => {
		const rawSchema = {
			type: "object",
			required: ["prompt"],
			anyOf: [
				{ required: ["image_urls"], properties: { image_urls: {} } },
				{ required: ["history"], properties: { history: {} } },
			],
			properties: {
				prompt: { type: "string", description: "What to make." },
				voice: {
					type: "string",
					enum: Array.from({ length: 20 }, (_value, index) => `voice_${index}`),
					description: "Voice to use.",
				},
				image_size: {
					anyOf: [
						{ type: "object", properties: { width: { type: "integer" }, height: { type: "integer" } } },
						{ type: "string", enum: ["square_hd", "landscape_16_9"] },
					],
				},
				voice_setting: {
					type: "object",
					required: ["voice_id"],
					properties: {
						voice_id: { type: "string", description: "Voice id." },
						speed: { type: "number", default: 1 },
					},
				},
			},
		};
		const parsed: RootSchema = extractRootSchema(rawSchema);
		const detail: MediaModelDetail = {
			id: "fal/demo",
			name: "Demo",
			kind: "tts",
			category: "text-to-speech",
			description: "Demo model",
			inputSchema: rawSchema,
		};
		const summary = summarizeSchema(detail, parsed);
		expect(summary).toContain("fal/demo: Demo (tts, text-to-speech)");
		expect(summary).toContain("- prompt*: string");
		expect(summary).toContain("+8 more");
		expect(summary).toContain("voice_setting.voice_id*");
		expect(summary).toContain("voice_setting.speed: number");
		expect(summary).toContain("image_size: object{width, height} | string");
		expect(summary).toContain("Requires one of: image_urls | history");
		expect(summary.length).toBeLessThan(1500);
	});
});

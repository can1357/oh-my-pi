import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type MediaMeshAction, runMediaMeshAction } from "@oh-my-pi/pi-coding-agent/tools/media/mesh";
import type { MediaAvailability, MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media/types";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const PNG = encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3);
const TOKEN = "sk-omp-mesh-test";

const str = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: "string", ...extra });
const int = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: "integer", ...extra });
const num = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: "number", ...extra });
const bool = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: "boolean", ...extra });
const nullable = (node: Record<string, unknown>): Record<string, unknown> => ({
	anyOf: [node, { type: "null" }],
});
const arrayOf = (items: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
	type: "array",
	items,
	...extra,
});
const schema = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
	type: "object",
	properties,
	required,
});

const RODIN_FORMATS = ["glb", "usdz", "fbx", "obj", "stl"];
const RODIN_V25_TIERS = [
	"Gen-2.5-Minimum",
	"Gen-2.5-Extreme-Low",
	"Gen-2.5-Low",
	"Gen-2.5-Medium",
	"Gen-2.5-High",
	"Gen-2.5-Extreme-High",
	"Gen-2.5-Max",
];
const RODIN_V25_QUALITY = [
	"Auto",
	"4K Quad",
	"8K Quad",
	"18K Quad",
	"50K Quad",
	"100K Quad",
	"200K Quad",
	"2K Triangle",
	"20K Triangle",
	"50K Triangle",
	"150K Triangle",
	"500K Triangle",
	"1M Triangle",
	"2M Triangle",
];
const RODIN_FAST_TIERS = ["Gen-2.5-Minimum", "Gen-2.5-Extreme-Low", "Gen-2.5-Low"];
const RODIN_FAST_QUALITY = [
	"Auto",
	"1K Quad",
	"4K Quad",
	"8K Quad",
	"18K Quad",
	"20K Quad",
	"2K Triangle",
	"4K Triangle",
	"8K Triangle",
	"10K Triangle",
	"20K Triangle",
];

function rodinV25Schema(textOnly: boolean, fast = false): Record<string, unknown> {
	const properties: Record<string, unknown> = {
		seed: nullable(int()),
		tier: str({
			enum: fast ? RODIN_FAST_TIERS : RODIN_V25_TIERS,
			default: fast ? "Gen-2.5-Extreme-Low" : "Gen-2.5-High",
		}),
		TAPose: bool(),
		is_micro: bool(),
		hd_texture: bool(),
		texture_mode: nullable(str({ enum: ["legacy", "extreme-low", "low", "medium", "high"] })),
		bbox_condition: {
			anyOf: [
				{
					type: "object",
					properties: {
						width: int({ minimum: 1, maximum: 2048 }),
						height: int({ minimum: 1, maximum: 2048 }),
						length: int({ minimum: 1, maximum: 2048 }),
					},
				},
				{ type: "null" },
			],
		},
		texture_delight: bool(),
		quality_mesh_option: str({ enum: fast ? RODIN_FAST_QUALITY : RODIN_V25_QUALITY, default: "Auto" }),
		enable_creative_mode: bool(),
		geometry_file_format: str({ enum: RODIN_FORMATS, default: "glb" }),
		enable_safety_checker: bool(),
		material: str({ enum: ["PBR", "Shaded", "All", "None"], default: fast ? "Shaded" : "All" }),
		prompt: textOnly ? str() : str(),
	};
	if (fast) {
		// The fast endpoints have no HighPack addon object.
	} else {
		properties.addons = {
			anyOf: [{ type: "object", properties: { high_pack: bool({ default: false }) } }, { type: "null" }],
		};
	}
	if (!textOnly) {
		properties.image_urls = arrayOf(str());
		properties.preview_render = bool();
		properties.use_original_alpha = bool();
	}
	return schema(properties, textOnly ? ["prompt"] : []);
}

const SCHEMAS: Record<string, Record<string, unknown>> = {
	"fal/trellis": schema(
		{
			image_url: str(),
			seed: nullable(int()),
			texture_size: int({ enum: [512, 1024, 2048], default: 1024 }),
			mesh_simplify: num({ minimum: 0.9, maximum: 0.98, default: 0.95 }),
			ss_sampling_steps: int({ minimum: 1, maximum: 50 }),
			slat_sampling_steps: int({ minimum: 1, maximum: 50 }),
			ss_guidance_strength: num({ minimum: 0, maximum: 10 }),
			slat_guidance_strength: num({ minimum: 0, maximum: 10 }),
			enable_safety_checker: bool(),
		},
		["image_url"],
	),
	"fal/trellis-2": schema(
		{
			image_url: str(),
			seed: nullable(int()),
			remesh: bool({ default: true }),
			resolution: int({ enum: [512, 1024, 1536], default: 1024 }),
			texture_size: int({ enum: [1024, 2048, 4096], default: 2048 }),
			decimation_target: int({ minimum: 5000, maximum: 2_000_000, default: 500_000 }),
			ss_sampling_steps: int({ minimum: 1, maximum: 50 }),
			tex_slat_sampling_steps: int({ minimum: 1, maximum: 50 }),
			shape_slat_sampling_steps: int({ minimum: 1, maximum: 50 }),
			ss_guidance_strength: num({ minimum: 0, maximum: 10 }),
			tex_slat_guidance_strength: num({ minimum: 0, maximum: 10 }),
			shape_slat_guidance_strength: num({ minimum: 0, maximum: 10 }),
			ss_guidance_interval_start: num({ minimum: 0, maximum: 1 }),
			ss_guidance_interval_end: num({ minimum: 0, maximum: 1 }),
			tex_slat_guidance_interval_start: num({ minimum: 0, maximum: 1 }),
			tex_slat_guidance_interval_end: num({ minimum: 0, maximum: 1 }),
			shape_slat_guidance_interval_start: num({ minimum: 0, maximum: 1 }),
			shape_slat_guidance_interval_end: num({ minimum: 0, maximum: 1 }),
			remesh_band: num({ minimum: 0, maximum: 4 }),
			remesh_project: num({ minimum: 0, maximum: 1 }),
		},
		["image_url"],
	),
	"fal/trellis/multi": schema(
		{
			image_urls: arrayOf(str()),
			seed: nullable(int()),
			texture_size: int({ enum: [512, 1024, 2048], default: 1024 }),
			mesh_simplify: num({ minimum: 0.9, maximum: 0.98, default: 0.95 }),
			multiimage_algo: str({ enum: ["stochastic", "multidiffusion"], default: "stochastic" }),
			ss_sampling_steps: int({ minimum: 1, maximum: 50 }),
			slat_sampling_steps: int({ minimum: 1, maximum: 50 }),
			ss_guidance_strength: num({ minimum: 0, maximum: 10 }),
			slat_guidance_strength: num({ minimum: 0, maximum: 10 }),
			enable_safety_checker: bool(),
		},
		["image_urls"],
	),
	"fal/meshy/v6/image-to-3d": schema(
		{
			image_url: str(),
			topology: str({ enum: ["quad", "triangle"], default: "triangle" }),
			pose_mode: str({ enum: ["a-pose", "t-pose", ""], default: "" }),
			enable_pbr: bool({ default: false }),
			model_type: str({ enum: ["standard"], default: "standard" }),
			is_a_t_pose: bool({ default: false }),
			should_remesh: bool({ default: true }),
			symmetry_mode: str({ enum: ["off", "auto", "on"], default: "auto" }),
			texture_model: nullable(str()),
			enable_rigging: bool({ default: false }),
			should_texture: bool({ default: true }),
			texture_prompt: nullable(str()),
			include_fingers: bool({ default: false }),
			enable_animation: bool({ default: false }),
			target_polycount: int({ minimum: 100, maximum: 300_000, default: 30_000 }),
			skeleton_template: nullable(str()),
			texture_image_url: nullable(str()),
			animation_action_id: int({ default: 92 }),
			enable_safety_checker: bool(),
			rigging_height_meters: num({ default: 1.7 }),
		},
		["image_url"],
	),
	"fal/meshy/v6/text-to-3d": schema(
		{
			prompt: str(),
			mode: str({ enum: ["preview", "full"], default: "full" }),
			seed: nullable(int()),
			topology: str({ enum: ["quad", "triangle"], default: "triangle" }),
			pose_mode: str({ enum: ["a-pose", "t-pose", ""], default: "" }),
			enable_pbr: bool({ default: false }),
			model_type: str({ enum: ["standard"], default: "standard" }),
			is_a_t_pose: bool({ default: false }),
			should_remesh: bool({ default: true }),
			symmetry_mode: str({ enum: ["off", "auto", "on"], default: "auto" }),
			texture_model: nullable(str()),
			enable_rigging: bool({ default: false }),
			texture_prompt: nullable(str()),
			include_fingers: bool({ default: false }),
			enable_animation: bool({ default: false }),
			target_polycount: int({ minimum: 100, maximum: 300_000, default: 30_000 }),
			skeleton_template: nullable(str()),
			texture_image_url: nullable(str()),
			animation_action_id: int({ default: 92 }),
			enable_safety_checker: bool(),
			rigging_height_meters: num({ default: 1.7 }),
			enable_prompt_expansion: bool(),
		},
		["prompt"],
	),
	"fal/hyper3d/rodin/v2.5": rodinV25Schema(false),
	"fal/hyper3d/rodin/v2.5/fast": rodinV25Schema(false, true),
	"fal/hyper3d/rodin/v2.5/text-to-3d": rodinV25Schema(true),
	"fal/hyper3d/rodin/v2.5/text-to-3d/fast": rodinV25Schema(true, true),
	"fal/hyper3d/rodin/v2": schema({
		seed: nullable(int()),
		TAPose: bool(),
		addons: nullable(str({ enum: ["HighPack"] })),
		prompt: str(),
		material: str({ enum: ["PBR", "Shaded", "All"], default: "All" }),
		bbox_condition: nullable(arrayOf(int())),
		preview_render: bool(),
		input_image_urls: arrayOf(str()),
		use_original_alpha: bool(),
		quality_mesh_option: str({
			enum: [
				"4K Quad",
				"8K Quad",
				"18K Quad",
				"50K Quad",
				"2K Triangle",
				"20K Triangle",
				"150K Triangle",
				"500K Triangle",
			],
			default: "500K Triangle",
		}),
		geometry_file_format: str({ enum: RODIN_FORMATS, default: "glb" }),
		enable_safety_checker: bool(),
	}),
	"fal/hunyuan3d/v2/multi-view/turbo": schema(
		{
			front_image_url: str(),
			back_image_url: str(),
			left_image_url: str(),
			seed: nullable(int()),
			textured_mesh: bool({ default: false }),
			guidance_scale: num({ minimum: 0, maximum: 20 }),
			octree_resolution: int({ minimum: 1, maximum: 1024 }),
			num_inference_steps: int({ minimum: 1, maximum: 50 }),
			enable_safety_checker: bool(),
		},
		["front_image_url", "back_image_url", "left_image_url"],
	),
	"fal/hunyuan3d/v2": schema(
		{
			input_image_url: str(),
			seed: nullable(int()),
			textured_mesh: bool({ default: false }),
			guidance_scale: num({ minimum: 0, maximum: 20 }),
			octree_resolution: int({ minimum: 1, maximum: 1024 }),
			num_inference_steps: int({ minimum: 1, maximum: 50 }),
			enable_safety_checker: bool(),
		},
		["input_image_url"],
	),
	"fal/trellis-2/retexture": schema(
		{
			mesh_url: str(),
			image_url: str(),
			seed: nullable(int()),
			resolution: int({ enum: [512, 1024], default: 1024 }),
			texture_size: int({ enum: [1024, 2048, 4096], default: 2048 }),
			tex_slat_rescale_t: num({ minimum: 1, maximum: 6 }),
			tex_slat_sampling_steps: int({ minimum: 1, maximum: 50 }),
			tex_slat_guidance_rescale: num({ minimum: 0, maximum: 1 }),
			tex_slat_guidance_strength: num({ minimum: 0, maximum: 10 }),
			tex_slat_guidance_interval_end: num({ minimum: 0, maximum: 1 }),
			tex_slat_guidance_interval_start: num({ minimum: 0, maximum: 1 }),
		},
		["image_url", "mesh_url"],
	),
	"fal/meshy/rigging": schema(
		{
			model_url: str(),
			height_meters: num({ default: 1.7 }),
			include_fingers: bool({ default: false }),
			enable_animation: bool({ default: false }),
			skeleton_template: nullable(str()),
			animation_action_id: int({ default: 92 }),
			enable_safety_checker: bool(),
		},
		["model_url"],
	),
	"fal/meshy/rigging/multi-animation": schema(
		{
			model_url: str(),
			height_meters: num({ default: 1.7 }),
			include_fingers: bool({ default: false }),
			skeleton_template: nullable(str()),
			animation_action_ids: arrayOf(int()),
			enable_safety_checker: bool(),
		},
		["model_url", "animation_action_ids"],
	),
	"fal/hunyuan-motion": schema(
		{
			seed: nullable(int()),
			prompt: str(),
			duration: num({ minimum: 0.5, maximum: 12, default: 5 }),
			output_format: str({ enum: ["fbx", "dict"], default: "fbx" }),
			guidance_scale: num({ minimum: 1, maximum: 10, default: 5 }),
		},
		["prompt"],
	),
	"fal/hunyuan-motion/fast": schema(
		{
			seed: nullable(int()),
			prompt: str(),
			duration: num({ minimum: 0.5, maximum: 12, default: 5 }),
			output_format: str({ enum: ["fbx", "dict"], default: "fbx" }),
			guidance_scale: num({ minimum: 1, maximum: 10, default: 5 }),
		},
		["prompt"],
	),
	"fal/sam-3/3d-objects": schema(
		{
			seed: nullable(int()),
			prompt: nullable(str({ default: "car" })),
			image_url: str(),
			mask_urls: arrayOf(str()),
			box_prompts: arrayOf({ type: "object" }),
			pointmap_url: nullable(str()),
			point_prompts: arrayOf({ type: "object" }),
			detection_threshold: nullable(num()),
			export_textured_glb: bool({ default: false }),
			enable_safety_checker: bool(),
		},
		["image_url"],
	),
	"fal/sam-3/3d-body": schema(
		{
			image_url: str(),
			mask_url: nullable(str()),
			export_meshes: bool({ default: true }),
			include_mhr_params: bool({ default: true }),
			include_3d_keypoints: bool({ default: true }),
		},
		["image_url"],
	),
};

interface Seen {
	route: string;
	headers: Headers;
	bytes: Uint8Array;
}

interface SubmittedJob {
	model: string;
	input: Record<string, unknown>;
}

interface UploadTicket {
	content_type: string;
	size: number;
}

const AVAILABLE: MediaAvailability = {
	image: undefined,
	speechTts: [],
	speechStt: [],
	openrouterVideo: false,
	kinds: ["3d"],
};

function decodeJson<T>(bytes: Uint8Array): T {
	return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

describe("media.mesh", () => {
	let dir: TempDir;
	let seen: Seen[];
	let jobs: SubmittedJob[];
	let uploads: UploadTicket[];
	let motionResult: Record<string, unknown>;
	let server: Bun.Server<undefined>;
	let origin: string;
	const savedOrigin = Bun.env.STENCIL_CLOUD_URL;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-media-mesh-");
		seen = [];
		jobs = [];
		uploads = [];
		motionResult = { motion: [{ joints: [0.1, 0.2, 0.3], frame: 0 }], frame_rate: 30 };
		let uploadId = 0;
		let jobId = 0;
		server = Bun.serve({
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				const route = `${request.method} ${url.pathname}`;
				const bytes = await request.bytes();
				seen.push({ route, headers: request.headers, bytes });
				if (request.method === "POST" && url.pathname === "/v1/media/uploads") {
					const ticket = decodeJson<UploadTicket>(bytes);
					uploads.push(ticket);
					const id = ++uploadId;
					return Response.json(
						{
							upload_url: `${origin}/bucket/${id}?signature=x`,
							headers: {},
							url: `https://bucket.example/read/${id}`,
							expires_at: 1,
						},
						{ status: 201 },
					);
				}
				if (url.pathname.startsWith("/bucket/")) return new Response(null);
				if (url.pathname.startsWith("/files/")) {
					return new Response(url.pathname.endsWith(".fbx") ? "fbx-bytes" : "glb-bytes");
				}
				if (request.method === "GET" && url.pathname.startsWith("/v1/media/models/")) {
					const id = decodeURIComponent(url.pathname.slice("/v1/media/models/".length));
					const inputSchema = SCHEMAS[id];
					if (!inputSchema) {
						return Response.json(
							{ error: { type: "model_not_found", message: `No model ${id}.` } },
							{ status: 404 },
						);
					}
					return Response.json({
						id,
						name: id,
						kind: "3d",
						category: id.includes("motion") ? "text-to-3d" : "image-to-3d",
						description: "test model",
						input_schema: inputSchema,
					});
				}
				if (request.method === "POST" && url.pathname === "/v1/media/jobs") {
					const body = decodeJson<SubmittedJob>(bytes);
					jobs.push(body);
					const id = `job_${++jobId}`;
					const dict = body.model.includes("hunyuan-motion") && body.input.output_format === "dict";
					if (dict) {
						return Response.json({
							id,
							object: "media.job",
							model: body.model,
							kind: "3d",
							status: "succeeded",
							outputs: [],
							result: motionResult,
							error: null,
						});
					}
					const motion = body.model.includes("hunyuan-motion");
					const extension = motion ? ".fbx" : ".glb";
					return Response.json({
						id,
						object: "media.job",
						model: body.model,
						kind: "3d",
						status: "succeeded",
						outputs: [
							{
								url: `${origin}/files/${id}${extension}`,
								content_type: motion ? "application/octet-stream" : "model/gltf-binary",
								file_name: null,
								field: motion ? "motion" : "model_mesh",
							},
						],
						error: null,
					});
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

	const lastJob = (): SubmittedJob => {
		const job = jobs.at(-1);
		if (!job) throw new Error("expected a submitted job");
		return job;
	};

	async function call(
		action: MediaMeshAction,
		params: Record<string, unknown>,
		available: MediaAvailability = AVAILABLE,
		signal?: AbortSignal,
	) {
		const auth = createInMemoryAuthStorage();
		await auth.credentials.set("stencil", [{ type: "api_key" as const, key: TOKEN }]);
		const ctx: MediaContext = {
			sessionManager: SessionManager.inMemory(dir.path()),
			modelRegistry: new ModelRegistry(auth),
			model: undefined,
			settings: Settings.isolated(),
		};
		const result = await runMediaMeshAction(action, params, available, "call", ctx, signal);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		const details = result.details;
		if (!details) throw new Error("media.mesh returned no details");
		return { result, text, details };
	}

	async function setupFiles(): Promise<{
		kettle: string;
		front: string;
		back: string;
		left: string;
		sculpt: string;
		texture: string;
		hero: string;
	}> {
		const kettle = dir.join("kettle.png");
		const front = dir.join("front.png");
		const back = dir.join("back.png");
		const left = dir.join("left.png");
		const sculpt = dir.join("sculpt.obj");
		const texture = dir.join("copper.png");
		const hero = dir.join("hero.glb");
		await Promise.all([
			Bun.write(kettle, PNG),
			Bun.write(front, PNG),
			Bun.write(back, PNG),
			Bun.write(left, PNG),
			Bun.write(sculpt, "v 0 0 0\n"),
			Bun.write(texture, PNG),
			Bun.write(hero, "glb-bytes"),
		]);
		return { kettle, front, back, left, sculpt, texture, hero };
	}

	it("refuses when 3D models are not available, without making a request", async () => {
		await expect(call("gen", { prompt: "a teapot" }, { ...AVAILABLE, kinds: [] })).rejects.toThrow(
			"3D model generation needs a Stencil login",
		);
		expect(seen).toEqual([]);
	});

	describe("gen: input classification & routing", () => {
		it("routes a text prompt to Rodin v2.5 text-to-3d", async () => {
			const { details } = await call("gen", { input: "red ceramic teapot" });
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5/text-to-3d");
			expect(lastJob().input).toEqual({ prompt: "red ceramic teapot" });
			expect(details.adjustments).toBeUndefined();
		});

		it("routes an existing image path to fal/trellis and uploads it", async () => {
			const { kettle } = await setupFiles();
			const { details } = await call("gen", { input: "kettle.png" });
			expect(details.model).toBe("fal/trellis");
			expect(lastJob().input.image_url).toMatch(/^https:\/\/bucket\.example\/read\/\d+$/);
			expect(uploads).toEqual([{ content_type: "image/png", size: PNG.length }]);
			expect(await Bun.file(kettle).exists()).toBe(true);
		});

		it("treats a missing image-filename prompt as an image and reports the missing file", async () => {
			await expect(call("gen", { input: "missing-kettle.png" })).rejects.toThrow("Input file not found");
			expect(jobs).toEqual([]);
		});

		it("classifies a FileRef object (including metadata keys) as an image", async () => {
			await setupFiles();
			const { details } = await call("gen", {
				input: { path: "kettle.png", size: PNG.length, contentType: "image/png", width: 3, height: 2 },
			});
			expect(details.model).toBe("fal/trellis");
			expect(lastJob().input.image_url).toMatch(/^https:\/\/bucket\.example\/read\/\d+$/);
		});

		it("routes an image array to fal/trellis/multi", async () => {
			const { front, back, left } = await setupFiles();
			const { details } = await call("gen", {
				input: ["front.png", "back.png", "left.png"],
			});
			expect(details.model).toBe("fal/trellis/multi");
			const urls = lastJob().input.image_urls;
			expect(Array.isArray(urls)).toBe(true);
			expect((urls as string[]).length).toBe(3);
			for (const file of [front, back, left]) expect(await Bun.file(file).exists()).toBe(true);
		});

		it("routes exact named { front, back, left } views to Hunyuan3D multi-view turbo", async () => {
			await setupFiles();
			const { details } = await call("gen", {
				views: { front: "front.png", back: "back.png", left: "left.png" },
			});
			expect(details.model).toBe("fal/hunyuan3d/v2/multi-view/turbo");
			const input = lastJob().input;
			expect(input.front_image_url).toMatch(/^https:\/\/bucket\.example\/read\//);
			expect(input.back_image_url).toMatch(/^https:\/\/bucket\.example\/read\//);
			expect(input.left_image_url).toMatch(/^https:\/\/bucket\.example\/read\//);
			expect(input.image_urls).toBeUndefined();
		});

		it("routes an image plus prompt to Rodin v2.5", async () => {
			await setupFiles();
			const { details } = await call("gen", {
				image: "kettle.png",
				prompt: "enamel finish",
			});
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5");
			expect(lastJob().input.prompt).toBe("enamel finish");
			expect(Array.isArray(lastJob().input.image_urls)).toBe(true);
			expect(details.adjustments?.some(note => note.includes("image + prompt"))).toBe(true);
		});

		it("accepts a single options object as input and aliases text/img/output_path", async () => {
			await setupFiles();
			const { details } = await call("gen", {
				image: "kettle.png",
				text: "glazed clay",
				out: "kettle.fbx",
			});
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5");
			expect(lastJob().input.prompt).toBe("glazed clay");
			expect(lastJob().input.geometry_file_format).toBe("fbx");
		});

		it("accepts a single options object passed as the positional input", async () => {
			await setupFiles();
			const { details } = await call("gen", {
				input: { image: "kettle.png", prompt: "glazed clay", outputPath: "kettle.fbx" },
			});
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5");
			expect(lastJob().input.prompt).toBe("glazed clay");
			expect(lastJob().input.geometry_file_format).toBe("fbx");
		});

		it("maps [front, back, left] image arrays onto pinned Hunyuan3D multi-view with an adjustment", async () => {
			const urls = ["https://example.com/front.png", "https://example.com/back.png", "https://example.com/left.png"];
			const { details } = await call("gen", {
				images: urls,
				model: "fal/hunyuan3d/v2/multi-view/turbo",
			});
			expect(lastJob().input).toMatchObject({
				front_image_url: urls[0],
				back_image_url: urls[1],
				left_image_url: urls[2],
			});
			expect(details.adjustments?.some(note => note.includes("Mapped images"))).toBe(true);
		});

		it("refuses gen with no prompt, image, images, or views", async () => {
			await expect(call("gen", {})).rejects.toThrow("needs a prompt, an image");
			expect(seen).toEqual([]);
		});
	});

	describe("gen: capability auto-routing", () => {
		it("upgrades single image to trellis-2 for resolution, remesh, polycount, and 4K textures", async () => {
			await setupFiles();
			for (const [option, expected] of [
				[{ resolution: 512 }, { resolution: 512 }],
				[{ remesh: true }, { remesh: true }],
				[{ polycount: "50k" }, { decimation_target: 50_000 }],
				[{ textureSize: "4K" }, { texture_size: 4096 }],
			] as const) {
				const { details } = await call("gen", { image: "kettle.png", ...option });
				expect(details.model).toBe("fal/trellis-2");
				expect(lastJob().input).toMatchObject(expected);
			}
		});

		it("upgrades single image to Meshy v6 for quad, pose, pbr, texturePrompt, and rig", async () => {
			await setupFiles();
			for (const option of [
				{ topology: "quad" },
				{ pose: "t-pose" },
				{ pbr: true },
				{ texturePrompt: "weathered wood" },
				{ rig: true },
			] as const) {
				const { details } = await call("gen", { image: "kettle.png", ...option });
				expect(details.model).toBe("fal/meshy/v6/image-to-3d");
			}
			expect(lastJob().input.enable_rigging).toBe(true);
		});

		it("upgrades single image to Rodin v2.5 for non-GLB output, bbox, tier, and image+prompt", async () => {
			await setupFiles();
			let { details } = await call("gen", { image: "kettle.png", outputPath: "kettle.usdz" });
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5");
			expect(lastJob().input.geometry_file_format).toBe("usdz");

			({ details } = await call("gen", { image: "kettle.png", bbox: [10, 20, 30] }));
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5");
			expect(lastJob().input.bbox_condition).toEqual({ width: 10, height: 20, length: 30 });

			({ details } = await call("gen", { image: "kettle.png", tier: "fast" }));
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5/fast");
			expect(lastJob().input.tier).toBe("Gen-2.5-Extreme-Low");

			({ details } = await call("gen", { image: "kettle.png", prompt: "in copper" }));
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5");
		});

		it("upgrades multi-view for non-GLB formats and capability options, sampling excess images evenly", async () => {
			const urls = Array.from({ length: 6 }, (_, index) => `https://example.com/${index}.png`);
			let { details } = await call("gen", { images: urls, topology: "quad" });
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5");
			const input = lastJob().input;
			expect((input.image_urls as string[]).length).toBe(5);
			expect(input.image_urls).toEqual([urls[0], urls[1], urls[3], urls[4], urls[5]]);
			expect(input.quality_mesh_option).toBe("50K Quad");

			({ details } = await call("gen", { images: urls.slice(0, 3), format: "fbx" }));
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5");
			expect(lastJob().input.geometry_file_format).toBe("fbx");

			({ details } = await call("gen", { images: urls.slice(0, 3) }));
			expect(details.model).toBe("fal/trellis/multi");
		});

		it("routes text prompts to Meshy for rigging/texturePrompt and Rodin fast for tier fast", async () => {
			let { details } = await call("gen", { input: "stylized knight", rig: true });
			expect(details.model).toBe("fal/meshy/v6/text-to-3d");
			expect(lastJob().input.enable_rigging).toBe(true);

			({ details } = await call("gen", { input: "stylized knight", texturePrompt: "marble" }));
			expect(details.model).toBe("fal/meshy/v6/text-to-3d");
			expect(lastJob().input.texture_prompt).toBe("marble");

			({ details } = await call("gen", { input: "stylized knight", tier: "fast" }));
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5/text-to-3d/fast");
			expect(lastJob().input.prompt).toBe("stylized knight");
		});

		it("never silently enables Rodin HighPack for 4K textures or hdTexture", async () => {
			const urls = ["https://example.com/a.png"];
			const { details } = await call("gen", {
				image: urls[0],
				model: "fal/hyper3d/rodin/v2.5",
				hdTexture: true,
				textureSize: "4K",
				outputPath: "out.glb",
			});
			expect(details.model).toBe("fal/hyper3d/rodin/v2.5");
			const input = lastJob().input;
			expect(input.hd_texture).toBe(true);
			expect(input.addons).toBeUndefined();
			expect(details.adjustments?.some(note => note.includes("textureSize"))).toBe(true);
		});

		it("never silently enables Hunyuan3D textured_mesh, but honors explicit textured: true", async () => {
			await setupFiles();
			await call("gen", {
				image: "kettle.png",
				model: "fal/hunyuan3d/v2",
				textureSize: "4K",
				pbr: true,
			});
			expect(lastJob().input.textured_mesh).toBeUndefined();
			expect(lastJob().input.pbr).toBeUndefined();

			await call("gen", {
				image: "kettle.png",
				model: "fal/hunyuan3d/v2",
				textured: true,
			});
			expect(lastJob().input.textured_mesh).toBe(true);
		});
	});

	describe("gen: refusal boundaries", () => {
		it("refuses multiple images on pinned single-image models", async () => {
			await expect(
				call("gen", { images: ["https://example.com/a.png", "https://example.com/b.png"], model: "fal/trellis" }),
			).rejects.toThrow("fal/trellis/multi");
			expect(seen).toEqual([]);
		});

		it("refuses images on pinned text-only models and missing prompts", async () => {
			await expect(
				call("gen", { image: "https://example.com/a.png", model: "fal/meshy/v6/text-to-3d" }),
			).rejects.toThrow("text-only");
			await expect(call("gen", { model: "fal/meshy/v6/text-to-3d" })).rejects.toThrow("needs a prompt");
			expect(seen).toEqual([]);
		});

		it("refuses fewer than three views on pinned Hunyuan3D multi-view", async () => {
			await expect(
				call("gen", {
					images: ["https://example.com/a.png", "https://example.com/b.png"],
					model: "fal/hunyuan3d/v2/multi-view/turbo",
				}),
			).rejects.toThrow("front, back, and left");
			expect(seen).toEqual([]);
		});

		it("refuses inline rigging on pinned non-Meshy models", async () => {
			await expect(
				call("gen", { image: "https://example.com/a.png", model: "fal/hyper3d/rodin/v2.5", rig: true }),
			).rejects.toThrow("Inline rigging");
			expect(seen).toEqual([]);
		});

		it("refuses non-GLB output paths on pinned GLB-only models", async () => {
			await expect(
				call("gen", { image: "https://example.com/a.png", model: "fal/trellis", outputPath: "a.usdz" }),
			).rejects.toThrow("outputs GLB only");
			expect(seen).toEqual([]);
		});

		it("refuses unrecognized format, topology, pose, and skeleton strings", async () => {
			await expect(call("gen", { image: "https://example.com/a.png", format: "x3d" })).rejects.toThrow(
				"Unrecognized format",
			);
			await expect(call("gen", { image: "https://example.com/a.png", topology: "hex" })).rejects.toThrow(
				"Unrecognized topology",
			);
			await expect(call("gen", { image: "https://example.com/a.png", pose: "crouch" })).rejects.toThrow(
				"Unrecognized pose",
			);
			await expect(call("rig", { mesh: "https://example.com/a.glb", skeleton: "bogus" })).rejects.toThrow(
				"Unrecognized skeleton",
			);
			expect(seen).toEqual([]);
		});
	});

	describe("gen: healing, units, aliases, seeds & model quirks", () => {
		it("parses counts, sizes, percentages and clamps to schema bounds", async () => {
			await setupFiles();
			await call("gen", { image: "kettle.png", simplify: "95%" });
			expect(lastJob().model).toBe("fal/trellis");
			expect(lastJob().input.mesh_simplify).toBe(0.95);

			await call("gen", { image: "kettle.png", simplify: 50 });
			expect(lastJob().input.mesh_simplify).toBe(0.9);
			expect(lastJob().input).toMatchObject({ mesh_simplify: 0.9 });

			await call("gen", { image: "kettle.png", textureSize: "2K", model: "fal/trellis" });
			expect(lastJob().input.texture_size).toBe(2048);

			await call("gen", { image: "kettle.png", model: "fal/trellis", extra: { texture_size: 1024 } });
			expect(lastJob().input.texture_size).toBe(1024);

			await call("gen", {
				image: "kettle.png",
				topology: "quad",
				polycount: "50k",
				model: "fal/meshy/v6/image-to-3d",
			});
			expect(lastJob().input).toMatchObject({ topology: "quad", target_polycount: 50_000 });

			await call("gen", { image: "kettle.png", model: "fal/meshy/v6/image-to-3d", polycount: "20,000" });
			expect(lastJob().input.target_polycount).toBe(20_000);
		});

		it("clamps Meshy polycount and trims prompts with adjustments", async () => {
			await call("gen", {
				image: "https://example.com/a.png",
				model: "fal/meshy/v6/image-to-3d",
				polycount: "1.5M",
			});
			expect(lastJob().input.target_polycount).toBe(300_000);

			const longPrompt = "a".repeat(650);
			const { details } = await call("gen", {
				input: longPrompt,
				model: "fal/meshy/v6/text-to-3d",
			});
			expect((lastJob().input.prompt as string).length).toBe(600);
			expect(details.adjustments?.some(note => note.includes("Truncated prompt"))).toBe(true);
		});

		it("heals Rodin bbox arrays and objects both ways and clamps v2.5 bounds", async () => {
			await call("gen", {
				image: "https://example.com/a.png",
				model: "fal/hyper3d/rodin/v2.5",
				bbox: [10, 20, 30],
			});
			expect(lastJob().input.bbox_condition).toEqual({ width: 10, height: 20, length: 30 });

			await call("gen", {
				model: "fal/hyper3d/rodin/v2",
				prompt: "a box",
				bbox: { width: 10, height: 20, length: 30 },
			});
			expect(lastJob().input.bbox_condition).toEqual([10, 20, 30]);

			const { details } = await call("gen", {
				image: "https://example.com/a.png",
				model: "fal/hyper3d/rodin/v2.5",
				bbox: [0, 3000, 10.6],
			});
			expect(lastJob().input.bbox_condition).toEqual({ width: 1, height: 2048, length: 11 });
			expect(details.adjustments?.some(note => note.includes("Clamped bbox_condition"))).toBe(true);
		});

		it("heals Rodin addons strings and objects without enabling them silently", async () => {
			await call("gen", {
				image: "https://example.com/a.png",
				model: "fal/hyper3d/rodin/v2.5",
				extra: { addons: "HighPack" },
			});
			expect(lastJob().input.addons).toEqual({ high_pack: true });

			await call("gen", {
				model: "fal/hyper3d/rodin/v2",
				prompt: "a cube",
				extra: { addons: { high_pack: true } },
			});
			expect(lastJob().input.addons).toBe("HighPack");

			await call("gen", {
				image: "https://example.com/a.png",
				model: "fal/hyper3d/rodin/v2.5",
				hdTexture: true,
			});
			expect(lastJob().input.addons).toBeUndefined();
		});

		it("wraps Rodin seeds modulo 65536", async () => {
			await call("gen", {
				image: "https://example.com/a.png",
				model: "fal/hyper3d/rodin/v2.5",
				seed: 70_000,
			});
			expect(lastJob().input.seed).toBe(4464);

			const { details } = await call("gen", {
				image: "https://example.com/a.png",
				model: "fal/hyper3d/rodin/v2.5",
				seed: -1,
			});
			expect(lastJob().input.seed).toBe(65_535);
			expect(details.adjustments?.some(note => note.includes("Wrapped seed"))).toBe(true);
		});

		it("snaps Rodin quality_mesh_option to enum values allowed by model and tier", async () => {
			let { details } = await call("gen", {
				input: "a knight",
				model: "fal/hyper3d/rodin/v2.5/text-to-3d",
				topology: "triangle",
				polycount: "2M",
				tier: "low",
			});
			expect(lastJob().input.quality_mesh_option).toBe("1M Triangle");
			expect(lastJob().input.tier).toBe("Gen-2.5-Low");
			expect(details.adjustments?.some(note => note.includes("Snapped quality_mesh_option"))).toBe(true);

			({ details } = await call("gen", {
				input: "a knight",
				model: "fal/hyper3d/rodin/v2.5/text-to-3d",
				topology: "triangle",
				polycount: "2K",
			}));
			expect(lastJob().input.quality_mesh_option).toBe("20K Triangle");

			await call("gen", {
				input: "a knight",
				model: "fal/hyper3d/rodin/v2.5/text-to-3d/fast",
				topology: "triangle",
				polycount: "500k",
			});
			expect(lastJob().input.quality_mesh_option).toBe("20K Triangle");

			await call("gen", {
				input: "a knight",
				model: "fal/hyper3d/rodin/v2.5/text-to-3d",
				extra: { quality_mesh_option: "2K Triangle" },
			});
			expect(lastJob().input.quality_mesh_option).toBe("20K Triangle");

			const capped = await call("gen", {
				input: "a knight",
				model: "fal/hyper3d/rodin/v2.5/text-to-3d/fast",
				tier: "high",
			});
			expect(lastJob().input.tier).toBe("Gen-2.5-Low");
			expect(capped.details.adjustments?.some(note => note.includes("Capped tier"))).toBe(true);
		});

		it("sets tier for Rodin is_micro and maps quality aliases", async () => {
			const { details } = await call("gen", {
				input: "a tiny sculpture",
				model: "fal/hyper3d/rodin/v2.5/text-to-3d",
				extra: { is_micro: true },
			});
			expect(lastJob().input.tier).toBe("Gen-2.5-Extreme-High");
			expect(details.adjustments?.some(note => note.includes("is_micro"))).toBe(true);
		});

		it("overrides SAM-3 3d-objects prompt default 'car' with null when unprompted", async () => {
			let { details } = await call("gen", {
				image: "https://example.com/photo.png",
				model: "fal/sam-3/3d-objects",
			});
			expect(lastJob().input.prompt).toBeNull();
			expect(details.adjustments?.some(note => note.includes('"car"'))).toBe(true);

			({ details } = await call("gen", {
				image: "https://example.com/photo.png",
				model: "fal/sam-3/3d-objects",
				prompt: "lamp",
			}));
			expect(lastJob().input.prompt).toBe("lamp");
			expect(details.adjustments?.some(note => note.includes('"car"'))).toBeUndefined();
		});

		it("binds Meshy texturePrompt/textureImage conflicts, prompt truncation, and pbr conflicts", async () => {
			await setupFiles();
			let { details } = await call("gen", {
				image: "kettle.png",
				model: "fal/meshy/v6/image-to-3d",
				texturePrompt: "worn copper",
				textureImage: "copper.png",
				pbr: true,
				textured: false,
			});
			let input = lastJob().input;
			expect(input.texture_prompt).toBe("worn copper");
			expect(input.texture_image_url).toBeUndefined();
			expect(input.should_texture).toBe(false);
			expect(input.enable_pbr).toBe(false);
			expect(details.adjustments?.some(note => note.includes("texture_image_url"))).toBe(true);
			expect(details.adjustments?.some(note => note.includes("pbr=true"))).toBe(true);

			({ details } = await call("gen", {
				image: "kettle.png",
				model: "fal/meshy/v6/image-to-3d",
				texturePrompt: "worn copper",
				pbr: true,
				extra: { texture_model: "meshy-n1" },
			}));
			input = lastJob().input;
			expect(input.texture_prompt).toBeUndefined();
			expect(input.enable_pbr).toBe(false);

			await call("gen", {
				image: "kettle.png",
				model: "fal/meshy/v6/image-to-3d",
				topology: "quad",
				extra: { texture_model: "meshy-n1" },
			});
			expect(lastJob().input.should_remesh).toBe(false);
		});

		it("drops deprecated Meshy seed, symmetry_mode and is_a_t_pose with adjustments", async () => {
			const { details } = await call("gen", {
				input: "a castle",
				model: "fal/meshy/v6/text-to-3d",
				seed: 42,
				extra: { symmetry_mode: "on", is_a_t_pose: true },
			});
			const input = lastJob().input;
			expect(input.seed).toBeUndefined();
			expect(input.symmetry_mode).toBeUndefined();
			expect(input.is_a_t_pose).toBeUndefined();
			expect(details.adjustments).toContain("Ignored seed: deprecated on fal/meshy/v6/text-to-3d");
		});

		it("heals poses and inline rig options on Meshy", async () => {
			await setupFiles();
			const { details } = await call("gen", {
				image: "kettle.png",
				model: "fal/meshy/v6/image-to-3d",
				topology: "quads",
				pose: "t",
				rig: { height: "180cm", skeleton: "ue5", fingers: "yes", animation: 0 },
			});
			expect(lastJob().input).toMatchObject({
				topology: "quad",
				pose_mode: "t-pose",
				enable_rigging: true,
				rigging_height_meters: 1.8,
				skeleton_template: "ue5_mannequin",
				include_fingers: true,
				enable_animation: true,
				animation_action_id: 0,
			});
			expect(details.model).toBe("fal/meshy/v6/image-to-3d");
		});

		it("swaps inverted Trellis-2 guidance intervals", async () => {
			const { details } = await call("gen", {
				image: "https://example.com/a.png",
				model: "fal/trellis-2",
				extra: { ss_guidance_interval_start: 0.9, ss_guidance_interval_end: 0.2 },
			});
			expect(lastJob().input).toMatchObject({
				ss_guidance_interval_start: 0.2,
				ss_guidance_interval_end: 0.9,
			});
			expect(details.adjustments?.some(note => note.includes("Swapped"))).toBe(true);
		});

		it("accepts format aliases and rejects unknown formats", async () => {
			await call("gen", {
				image: "https://example.com/a.png",
				model: "fal/hyper3d/rodin/v2.5",
				format: "wavefront",
			});
			expect(lastJob().input.geometry_file_format).toBe("obj");

			await call("gen", {
				image: "https://example.com/a.png",
				model: "fal/hyper3d/rodin/v2.5",
				format: ".usd",
			});
			expect(lastJob().input.geometry_file_format).toBe("usdz");
		});
	});

	describe("retexture", () => {
		it("uploads mesh and image, heals sizes and controls, and saves GLB output", async () => {
			const { sculpt, texture } = await setupFiles();
			const { details } = await call("retexture", {
				mesh: "sculpt.obj",
				image: "copper.png",
				textureSize: "4K",
				resolution: "1K",
				steps: 99,
				guidanceScale: 20,
				outputPath: "sculpt-tex.glb",
			});
			expect(details.model).toBe("fal/trellis-2/retexture");
			const input = lastJob().input;
			expect(input.mesh_url).toMatch(/^https:\/\/bucket\.example\/read\//);
			expect(input.image_url).toMatch(/^https:\/\/bucket\.example\/read\//);
			expect(input.texture_size).toBe(4096);
			expect(input.resolution).toBe(1024);
			expect(input.tex_slat_sampling_steps).toBe(50);
			expect(input.tex_slat_guidance_strength).toBe(10);
			expect(details.adjustments?.some(note => note.includes("Clamped steps"))).toBe(true);
			expect(details.adjustments?.some(note => note.includes("Clamped guidanceScale"))).toBe(true);
			expect(await Bun.file(dir.join("sculpt-tex.glb")).text()).toBe("glb-bytes");
			expect(await Bun.file(sculpt).exists()).toBe(true);
			expect(await Bun.file(texture).exists()).toBe(true);
		});

		it("accepts a single options object", async () => {
			await setupFiles();
			const { details } = await call("retexture", {
				mesh: "sculpt.obj",
				image: "copper.png",
				textureSize: "2K",
			});
			expect(details.model).toBe("fal/trellis-2/retexture");
			expect(lastJob().input.texture_size).toBe(2048);
		});

		it("accepts the single options object as the positional first argument", async () => {
			await setupFiles();
			const { details } = await call("retexture", {
				input: { mesh: "sculpt.obj", image: "copper.png", textureSize: "4K" },
			});
			expect(details.model).toBe("fal/trellis-2/retexture");
			expect(lastJob().input.texture_size).toBe(4096);
		});

		it("uploads local PLY meshes before retexturing", async () => {
			const mesh = "ply\nformat ascii 1.0\nelement vertex 0\nend_header\n";
			await Bun.write(dir.join("scan.ply"), mesh);
			await Bun.write(dir.join("copper.png"), PNG);
			await call("retexture", { mesh: "scan.ply", image: "copper.png" });
			expect(uploads).toContainEqual({ content_type: "model/ply", size: mesh.length });
			expect(lastJob().input.mesh_url).toMatch(/^https:\/\/bucket\.example\/read\/\d+$/);
		});

		it("snaps textureSize to nearest enum value and reports the adjustment", async () => {
			await setupFiles();
			const { details } = await call("retexture", {
				mesh: "https://example.com/scan.glb",
				image: "copper.png",
				textureSize: "3K",
			});
			expect(lastJob().input.texture_size).toBe(4096);
			expect(details.adjustments?.some(note => note.includes("Snapped textureSize"))).toBe(true);
		});
	});

	describe("rig", () => {
		it("auto-rigs with healed height and skeleton aliases", async () => {
			await setupFiles();
			const { details } = await call("rig", {
				mesh: "hero.glb",
				height: "180cm",
				skeleton: "ue5",
				fingers: true,
			});
			expect(details.model).toBe("fal/meshy/rigging");
			const input = lastJob().input;
			expect(input.model_url).toMatch(/^https:\/\/bucket\.example\/read\//);
			expect(input.height_meters).toBe(1.8);
			expect(input.skeleton_template).toBe("ue5_mannequin");
			expect(input.include_fingers).toBe(true);
			expect(input.enable_animation).toBeUndefined();
			expect(input.animation_action_id).toBeUndefined();
		});

		it("validates animation ID zero and preserves single-animation IDs", async () => {
			const { details } = await call("rig", {
				mesh: "https://example.com/hero.glb",
				model: "fal/meshy/rigging",
				animation: 0,
				height: "1750mm",
				skeleton: "blender",
			});
			expect(details.model).toBe("fal/meshy/rigging");
			expect(lastJob().input).toMatchObject({
				enable_animation: true,
				animation_action_id: 0,
				height_meters: 1.75,
				skeleton_template: "blender_rigify_basic_human",
			});
		});

		it("routes to multi-animation for multiple IDs, deduplicating in order", async () => {
			const { details } = await call("rig", {
				mesh: "https://example.com/hero.glb",
				skeleton: "unity",
				animations: [0, 92, 105, 92],
			});
			expect(details.model).toBe("fal/meshy/rigging/multi-animation");
			expect(lastJob().input.animation_action_ids).toEqual([0, 92, 105]);
			expect(details.adjustments?.some(note => note.includes("Deduplicated animation IDs"))).toBe(true);
			expect(details.adjustments?.some(note => note.includes("Selected fal/meshy/rigging/multi-animation"))).toBe(
				true,
			);
		});

		it("caps more than ten animations at ten", async () => {
			const ids = Array.from({ length: 12 }, (_, index) => index);
			const { details } = await call("rig", {
				mesh: "https://example.com/hero.glb",
				animations: ids,
			});
			expect((lastJob().input.animation_action_ids as number[]).length).toBe(10);
			expect(details.adjustments?.some(note => note.includes("Capped animation IDs to 10"))).toBe(true);
		});

		it("rejects animation IDs outside 0..696 without clamping", async () => {
			await expect(call("rig", { mesh: "https://example.com/hero.glb", animation: 697 })).rejects.toThrow(
				"outside the supported range 0–696",
			);
			await expect(call("rig", { mesh: "https://example.com/hero.glb", animations: [0, 999] })).rejects.toThrow(
				"outside the supported range 0–696",
			);
			expect(seen).toEqual([]);
		});

		it("rejects multiple animations on a pinned single-animation model", async () => {
			await expect(
				call("rig", {
					mesh: "https://example.com/hero.glb",
					model: "fal/meshy/rigging",
					animations: [0, 92],
				}),
			).rejects.toThrow("supports one animation ID");
			await expect(
				call("rig", {
					mesh: "https://example.com/hero.glb",
					model: "fal/meshy/rigging/multi-animation",
				}),
			).rejects.toThrow("at least one animation ID");
			expect(seen).toEqual([]);
		});

		it("rejects non-GLB local meshes for rigging", async () => {
			await expect(call("rig", { mesh: "sculpt.obj" })).rejects.toThrow("requires a GLB mesh");
			expect(seen).toEqual([]);
		});
	});

	describe("motion", () => {
		it("generates FBX motion, parsing duration units and inferring format from outputPath", async () => {
			const { details } = await call("motion", {
				prompt: "person walking then waving",
				duration: "4.5s",
				outputPath: "wave.fbx",
			});
			expect(details.model).toBe("fal/hunyuan-motion");
			expect(lastJob().input).toMatchObject({
				prompt: "person walking then waving",
				duration: 4.5,
				output_format: "fbx",
			});
			expect(await Bun.file(dir.join("wave.fbx")).text()).toBe("fbx-bytes");
			expect(details.files[0]?.field).toBe("motion");
		});

		it("selects fal/hunyuan-motion/fast for fast or tier fast", async () => {
			let { details } = await call("motion", { prompt: "backflip", fast: true });
			expect(details.model).toBe("fal/hunyuan-motion/fast");
			expect(details.adjustments?.some(note => note.includes("fast=true"))).toBe(true);
			expect(lastJob().input.output_format).toBeUndefined();

			({ details } = await call("motion", { prompt: "backflip", tier: "fast" }));
			expect(details.model).toBe("fal/hunyuan-motion/fast");
			expect(details.adjustments?.some(note => note.includes("tier='fast'"))).toBe(true);
		});

		it("heals milliseconds and clamps long durations", async () => {
			let { details } = await call("motion", { prompt: "spin", duration: "6500ms" });
			expect(lastJob().input.duration).toBe(6.5);

			({ details } = await call("motion", { prompt: "spin", duration: "0.5min" }));
			expect(lastJob().input.duration).toBe(12);
			expect(details.adjustments?.some(note => note.includes("Clamped duration"))).toBe(true);
		});

		it("infers dict output from .json outputPath, writes JSON, and keeps raw", async () => {
			const { details, text } = await call("motion", {
				prompt: "walk",
				outputPath: "walk.json",
			});
			expect(lastJob().input.output_format).toBe("dict");
			expect(details.raw).toEqual(motionResult);
			expect(details.files.length).toBe(1);
			expect(details.files[0]?.contentType).toBe("application/json");
			expect(details.files[0]?.path).toBe(dir.join("walk.json"));
			expect(await Bun.file(dir.join("walk.json")).json()).toEqual(motionResult);
			expect(text).toContain("Saved motion JSON");
		});

		it("returns dict motion in raw with no files when outputPath is omitted", async () => {
			const { details } = await call("motion", { prompt: "walk", format: "dict" });
			expect(lastJob().input.output_format).toBe("dict");
			expect(details.files).toEqual([]);
			expect(details.raw).toEqual(motionResult);
		});

		it("rejects missing prompts and unsupported output formats without a request", async () => {
			await expect(call("motion", { prompt: "  " })).rejects.toThrow("needs a text prompt");
			await expect(call("motion", { prompt: "walk", format: "glb" })).rejects.toThrow("Unrecognized motion format");
			expect(seen).toEqual([]);
		});
	});
});

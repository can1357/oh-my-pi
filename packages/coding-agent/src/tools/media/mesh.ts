/** 3D mesh generation, retexturing, rigging and skeletal motion through Stencil Cloud's fal models. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { MediaClient } from "../../stencil/media-client";
import { mediaDestination } from "../media-files";
import { formatPathRelativeToCwd, resolveToCwd } from "../path-utils";
import { ToolError } from "../tool-errors";
import {
	adaptSeconds,
	assertHostedModel,
	type ExtensionOption,
	fitExtensionInput,
	locateFields,
} from "./extension-form";
import { type HealResult, type RootSchema, type SchemaNode, healAgainstSchema, isArrayNode, leaves } from "./heal";
import { runBoundHostedJob } from "./job-runner";
import { type MediaRoute, resolveMediaRoute } from "./role-routing";
import type { ModelSchemaEntry } from "./schema-cache";
import {
	type MediaActionDetails,
	type MediaActionOutcome,
	type MediaAvailability,
	type MediaContext,
	mediaOutputOption,
	normalizeHostedModelId,
	unwrapFileInput,
	unwrapFileInputList,
} from "./types";

/** Actions available on `media.mesh`. */
export const MEDIA_MESH_ACTIONS = ["gen", "retexture", "rig", "motion"] as const;

/** One `media.mesh` action. */
export type MediaMeshAction = (typeof MEDIA_MESH_ACTIONS)[number];

const TRELLIS = "fal/trellis";
const TRELLIS_2 = "fal/trellis-2";
const TRELLIS_MULTI = "fal/trellis/multi";
const MESHY_IMAGE = "fal/meshy/v6/image-to-3d";
const MESHY_TEXT = "fal/meshy/v6/text-to-3d";
const RODIN_V1 = "fal/hyper3d/rodin";
const RODIN_V2 = "fal/hyper3d/rodin/v2";
const RODIN_V25 = "fal/hyper3d/rodin/v2.5";
const RODIN_V25_FAST = "fal/hyper3d/rodin/v2.5/fast";
const RODIN_V25_TEXT = "fal/hyper3d/rodin/v2.5/text-to-3d";
const RODIN_V25_TEXT_FAST = "fal/hyper3d/rodin/v2.5/text-to-3d/fast";
const HUNYUAN_MULTI = "fal/hunyuan3d/v2/multi-view/turbo";
const RETEXTURE = "fal/trellis-2/retexture";
const RIGGING = "fal/meshy/rigging";
const RIGGING_MULTI = "fal/meshy/rigging/multi-animation";
const MOTION = "fal/hunyuan-motion";
const MOTION_FAST = "fal/hunyuan-motion/fast";
const SAM_3D_ALIGN = "fal/sam-3/3d-align";
const SAM_3D_BODY = "fal/sam-3/3d-body";
const SAM_3D_OBJECTS = "fal/sam-3/3d-objects";

const DEFAULT_ANIMATION_ID = 92;
const MIN_ANIMATION_ID = 0;
const MAX_ANIMATION_ID = 696;
const MAX_ANIMATIONS = 10;
const RODIN_SEED_MODULUS = 65_536;
const HUNYUAN_MULTI_MODEL = "fal/hunyuan3d/v2/multi-view";

const TEXT_ONLY_GEN_MODELS: Readonly<Record<string, true>> = {
	[MESHY_TEXT]: true,
	[RODIN_V25_TEXT]: true,
	[RODIN_V25_TEXT_FAST]: true,
};
const SINGLE_IMAGE_GEN_MODELS: Readonly<Record<string, true>> = {
	[TRELLIS]: true,
	[TRELLIS_2]: true,
	[MESHY_IMAGE]: true,
	"fal/hunyuan3d/v2": true,
	"fal/hunyuan3d/v2/turbo": true,
	"fal/hunyuan3d/v2/mini": true,
	"fal/hunyuan3d/v2/mini/turbo": true,
	[SAM_3D_OBJECTS]: true,
	[SAM_3D_BODY]: true,
};
const HUNYUAN_MULTI_MODELS: Readonly<Record<string, true>> = {
	[HUNYUAN_MULTI]: true,
	[HUNYUAN_MULTI_MODEL]: true,
};
const GLB_ONLY_GEN_MODELS: Readonly<Record<string, true>> = {
	[TRELLIS]: true,
	[TRELLIS_2]: true,
	[TRELLIS_MULTI]: true,
	[MESHY_IMAGE]: true,
	[MESHY_TEXT]: true,
	"fal/hunyuan3d/v2": true,
	"fal/hunyuan3d/v2/turbo": true,
	"fal/hunyuan3d/v2/mini": true,
	"fal/hunyuan3d/v2/mini/turbo": true,
	[HUNYUAN_MULTI_MODEL]: true,
	[HUNYUAN_MULTI]: true,
	[SAM_3D_OBJECTS]: true,
	[SAM_3D_BODY]: true,
};

const RODIN_TIERS = [
	"Gen-2.5-Minimum",
	"Gen-2.5-Extreme-Low",
	"Gen-2.5-Low",
	"Gen-2.5-Medium",
	"Gen-2.5-High",
	"Gen-2.5-Extreme-High",
	"Gen-2.5-Max",
] as const;
const FAST_RODIN_TIERS: Readonly<Record<string, true>> = {
	"Gen-2.5-Minimum": true,
	"Gen-2.5-Extreme-Low": true,
	"Gen-2.5-Low": true,
};

const SKELETON_TEMPLATES = [
	"mixamo",
	"ue5_mannequin",
	"unity_humanoid",
	"maya_human_ik",
	"blender_rigify_basic_human",
	"max_biped",
	"cc5_hd_neutral_base",
	"daz_genesis9",
	"meshyrig",
] as const;

const SKELETON_ALIASES: Readonly<Record<string, string>> = {
	mixamo: "mixamo",
	ue5: "ue5_mannequin",
	unreal: "ue5_mannequin",
	unrealengine: "ue5_mannequin",
	ue5mannequin: "ue5_mannequin",
	unity: "unity_humanoid",
	unityhumanoid: "unity_humanoid",
	maya: "maya_human_ik",
	mayahumanik: "maya_human_ik",
	blender: "blender_rigify_basic_human",
	rigify: "blender_rigify_basic_human",
	blenderrigifybasichuman: "blender_rigify_basic_human",
	blenderrigify: "blender_rigify_basic_human",
	max: "max_biped",
	"3dsmax": "max_biped",
	maxbiped: "max_biped",
	biped: "max_biped",
	cc5: "cc5_hd_neutral_base",
	cc5hdneutralbase: "cc5_hd_neutral_base",
	daz: "daz_genesis9",
	genesis9: "daz_genesis9",
	dazgenesis9: "daz_genesis9",
	meshy: "meshyrig",
	meshyrig: "meshyrig",
};

/** Normalized-key alias table: camelCase, snake_case and short aliases all map to one option name. */
const KEY_TO_OPTION: Readonly<Record<string, string>> = {
	prompt: "prompt",
	text: "prompt",
	image: "image",
	img: "image",
	images: "images",
	imgs: "images",
	views: "views",
	model: "model",
	outputpath: "outputPath",
	out: "outputPath",
	output: "outputPath",
	saveto: "outputPath",
	format: "format",
	textured: "textured",
	pbr: "pbr",
	material: "material",
	texturesize: "textureSize",
	texture: "textureSize",
	hdtexture: "hdTexture",
	textureprompt: "texturePrompt",
	textureimage: "textureImage",
	topology: "topology",
	polycount: "polycount",
	targetpolycount: "polycount",
	decimationtarget: "polycount",
	resolution: "resolution",
	remesh: "remesh",
	simplify: "simplify",
	meshsimplify: "simplify",
	pose: "pose",
	posemode: "pose",
	rig: "rig",
	tier: "tier",
	quality: "quality",
	conditionmode: "conditionMode",
	bbox: "bbox",
	bboxcondition: "bbox",
	steps: "steps",
	guidancescale: "guidanceScale",
	cfg: "guidanceScale",
	guidance: "guidanceScale",
	seed: "seed",
	safetychecker: "safetyChecker",
	enablesafetychecker: "safetyChecker",
	mesh: "mesh",
	height: "height",
	heightmeters: "height",
	riggingheightmeters: "height",
	fingers: "fingers",
	includefingers: "fingers",
	skeleton: "skeleton",
	skeletontemplate: "skeleton",
	animation: "animation",
	actionid: "animation",
	animationactionid: "animation",
	animations: "animations",
	actionids: "animations",
	animationactionids: "animations",
	fast: "fast",
	duration: "duration",
};

const FILE_REF_KEYS: Readonly<Record<string, true>> = {
	path: true,
	url: true,
	size: true,
	contentType: true,
	content_type: true,
	field: true,
	width: true,
	height: true,
	mimeType: true,
	mime_type: true,
};

type MeshFormat = "glb" | "obj" | "fbx" | "usdz" | "stl";
type MotionFormat = "fbx" | "dict";
type Topology = "triangle" | "quad";
type Pose = "" | "t-pose" | "a-pose";
type QualityLevel = "extra-low" | "low" | "medium" | "high";
type RodinMaterial = "pbr" | "shaded" | "all" | "none";

interface Bbox {
	width: number;
	height: number;
	length: number;
}

interface GenResolved {
	prompt?: string;
	images: string[];
	views?: Record<string, string>;
	namedViewsExact: boolean;
	explicitModel: boolean;
	outputPath?: string;
	format?: MeshFormat;
	textureSize?: number;
	topology?: Topology;
	pose?: Pose;
	pbr?: boolean;
	textured?: boolean;
	rig: unknown;
	rigTruthy: boolean;
	texturePrompt?: string;
	textureImage?: string;
	hdTexture?: boolean;
	material?: RodinMaterial;
	quality?: QualityLevel;
	texturePromptRaw?: unknown;
	resolution?: number;
	polycount?: number;
	simplify?: number;
	remesh?: boolean;
	bbox?: Bbox;
	steps?: number;
	guidanceScale?: number;
	seedRaw?: unknown;
	safetyChecker?: boolean;
	conditionMode?: unknown;
	tierRaw?: string;
	tierDefined: boolean;
	tierFast: boolean;
	extra: Record<string, unknown>;
	adjustments: string[];
}

interface RetextureResolved {
	mesh: string;
	image: string;
	explicitModel: boolean;
	outputPath?: string;
	textureSize?: number;
	resolution?: number;
	quality?: QualityLevel;
	steps?: number;
	guidanceScale?: number;
	seedRaw?: unknown;
	safetyChecker?: boolean;
	extra: Record<string, unknown>;
	adjustments: string[];
}

interface RigResolved {
	mesh: string;
	explicitModel: boolean;
	outputPath?: string;
	height?: number;
	fingers?: boolean;
	skeleton?: string;
	animationIds: number[];
	animationExplicitFalse: boolean;
	safetyChecker?: boolean;
	extra: Record<string, unknown>;
	adjustments: string[];
}

interface MotionResolved {
	prompt: string;
	explicitModel: boolean;
	outputPath?: string;
	format?: MotionFormat;
	durationSeconds?: number;
	guidanceScale?: number;
	seedRaw?: unknown;
	safetyChecker?: boolean;
	tierRaw?: string;
	tierConsumed: boolean;
	extra: Record<string, unknown>;
	adjustments: string[];
}

/** Run one `media.mesh` action on the model the call or its role names, else on the hosted default for its inputs. */
export async function runMediaMeshAction(
	action: MediaMeshAction,
	params: Record<string, unknown>,
	available: MediaAvailability,
	_callId: string,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	if (!MEDIA_MESH_ACTIONS.includes(action)) {
		throw new ToolError(`Unknown media.mesh action ${JSON.stringify(action)}.`);
	}
	const cwd = ctx.sessionManager.getCwd();
	const requested = readModelOption(requestedModel(params));
	const route = resolveMediaRoute(`mesh.${action}`, { ...params, model: requested }, available, ctx);
	if (route?.kind === "extension") return runExtensionMesh(action, params, route, cwd, signal);
	assertHostedModel(route?.model ?? requested);
	if (!available.kinds.includes("3d")) {
		const hint = available.extensionJobs?.includes("3d")
			? ' Or pass a model from media.job.models({ kind: "3d" }).'
			: "";
		throw new ToolError(`3D model generation needs a Stencil login with 3D models enabled (/login).${hint}`);
	}
	const hostedParams = route ? { ...params, model: route.model } : params;
	const client = new MediaClient({
		authStorage: ctx.modelRegistry.authStorage,
		sessionId: ctx.sessionManager.getSessionId(),
		fetch: ctx.fetch,
	});
	switch (action) {
		case "gen":
			return runGen(hostedParams, client, cwd, signal);
		case "retexture":
			return runRetexture(hostedParams, client, cwd, signal);
		case "rig":
			return runRig(hostedParams, client, cwd, signal);
		case "motion":
			return runMotion(hostedParams, client, cwd, signal);
	}
}

/** The call's `model`, which may also sit in an options object passed as input. */
function requestedModel(params: Record<string, unknown>): unknown {
	const args: unknown[] = Array.isArray(params.args) ? params.args : [];
	for (const source of [params, params.input, ...args]) {
		if (!isRecord(source)) continue;
		for (const key in source) {
			const value = source[key];
			if (KEY_TO_OPTION[keyOf(key)] === "model" && value !== undefined && value !== null) return value;
		}
	}
	return undefined;
}

/* ------------------------------------------------------------------------------------------------
 * Models of extension providers
 * ---------------------------------------------------------------------------------------------- */

interface ExtensionOptionSpec extends Pick<ExtensionOption, "fields" | "file" | "adapt"> {
	parse?(value: unknown, label: string): unknown;
}

const PROMPT_FIELDS = ["prompt", "text_prompt", "text", "description"] as const;
const FORMAT_FIELDS = ["output_format", "geometry_file_format", "file_format", "mesh_format", "format"] as const;
const IMAGE_FIELDS = [
	"image_url",
	"image_urls",
	"image",
	"images",
	"input_image_url",
	"input_image_urls",
	"input_image",
	"reference_image_url",
	"reference_image_urls",
	"reference_image",
] as const;
const MESH_FIELDS = [
	"mesh_url",
	"model_url",
	"mesh",
	"input_mesh_url",
	"input_mesh",
	"input_model_url",
	"glb_url",
	"model_file",
	"file_url",
	"file",
] as const;

/** Pixels, or a named size as the model spells it. */
function parseSizeOrName(value: unknown, label: string): unknown {
	return typeof value === "string" && !/^\s*[+-]?\d/.test(value) ? value : parsePixelSizeOption(value, label);
}

function adaptBbox(value: unknown, _field: string, node: SchemaNode): unknown {
	return isRecord(value) && isArrayNode(node) ? [value.width, value.height, value.length] : value;
}

/** Where the options that are neither prompt, format, mesh nor source image go in an extension's schema. */
const EXTENSION_OPTIONS: Readonly<Record<string, ExtensionOptionSpec>> = {
	textured: { fields: ["textured", "should_texture", "enable_texture", "textured_mesh"], parse: parseBoolOption },
	pbr: { fields: ["enable_pbr", "pbr"], parse: parseBoolOption },
	material: { fields: ["material"] },
	textureSize: { fields: ["texture_size", "texture_resolution"], parse: parseSizeOrName },
	hdTexture: { fields: ["hd_texture"], parse: parseBoolOption },
	texturePrompt: { fields: ["texture_prompt"] },
	textureImage: { fields: ["texture_image_url", "texture_image"], file: true },
	topology: { fields: ["topology"] },
	polycount: {
		fields: ["target_polycount", "polycount", "target_face_count", "face_count", "face_limit", "max_faces"],
		parse: parseCountOption,
	},
	resolution: { fields: ["resolution", "octree_resolution"], parse: parseSizeOrName },
	remesh: { fields: ["remesh", "should_remesh", "enable_remesh"], parse: parseBoolOption },
	simplify: { fields: ["mesh_simplify", "simplify"], parse: parseSimplifyOption },
	pose: { fields: ["pose_mode", "pose"] },
	rig: { fields: ["enable_rigging", "rig"] },
	tier: { fields: ["tier"] },
	quality: { fields: ["quality"] },
	conditionMode: { fields: ["condition_mode", "multiimage_algo"] },
	bbox: { fields: ["bbox_condition", "bbox"], parse: parseBboxOption, adapt: adaptBbox },
	steps: { fields: ["num_inference_steps", "inference_steps", "num_steps", "steps"], parse: parseNumberOption },
	guidanceScale: { fields: ["guidance_scale", "cfg_scale", "guidance"], parse: parseNumberOption },
	seed: { fields: ["seed"] },
	safetyChecker: { fields: ["enable_safety_checker", "safety_checker"], parse: parseBoolOption },
	height: { fields: ["height_meters", "rigging_height_meters", "height"], parse: parseHeightOption },
	fingers: { fields: ["include_fingers", "fingers"], parse: parseBoolOption },
	skeleton: { fields: ["skeleton_template", "skeleton"] },
	animation: { fields: ["animation_action_id", "animation_id", "animation"] },
	animations: { fields: ["animation_action_ids", "animation_ids", "animations"] },
	fast: { fields: ["fast"], parse: parseBoolOption },
	duration: {
		fields: ["duration", "duration_seconds", "seconds", "duration_ms"],
		parse: parseDurationOption,
		adapt: adaptSeconds,
	},
};

/**
 * Runs an action on an extension's model, by its schema alone: the hosted builders know the fields, limits and quirks
 * of fal's models.
 */
async function runExtensionMesh(
	action: MediaMeshAction,
	params: Record<string, unknown>,
	{ model, client }: Extract<MediaRoute, { kind: "extension" }>,
	cwd: string,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	const raw: Record<string, unknown> = { ...params };
	let positional: readonly unknown[] = [];
	if (raw.input !== undefined) {
		positional = action === "retexture" && Array.isArray(raw.input) ? raw.input : [raw.input];
	} else if (Array.isArray(raw.args)) {
		positional = raw.args;
	}
	let positionalPrompt: string | undefined;
	let positionalMesh: string | undefined;
	const positionalImages: string[] = [];
	for (const [index, value] of positional.entries()) {
		if (value === undefined || value === null) continue;
		if (isRecord(value) && !Array.isArray(value) && !isFileRefLike(value)) {
			for (const key in value) if (raw[key] === undefined) raw[key] = value[key];
		} else if (action === "motion" || (action === "gen" && (await classifyGenPositional(value, cwd)) === "prompt")) {
			positionalPrompt ??= readTextOption(value, "prompt");
		} else if (action === "gen" || index > 0) {
			positionalImages.push(...unwrapFileInputList(value));
		} else {
			positionalMesh = unwrapFileInput(value);
		}
	}
	const { options, loose } = canonicalizeRecord(raw);
	const extra = collectExtra(raw.extra, loose);
	const outputPath =
		mediaOutputOption(raw) ??
		(typeof options.outputPath === "string" && options.outputPath !== "" ? options.outputPath : undefined);

	const promptOption = readTextOption(options.prompt, "prompt");
	const prompt = promptOption?.trim() ? promptOption : positionalPrompt?.trim() ? positionalPrompt : undefined;
	const mesh = unwrapFileInput(options.mesh) ?? positionalMesh;
	const namedImages = [...unwrapFileInputList(options.image), ...unwrapFileInputList(options.images)];
	const images =
		action === "retexture" && namedImages.length > 0 ? namedImages : [...positionalImages, ...namedImages];
	const views: Record<string, string> = {};
	if (action === "gen" && options.views !== undefined && options.views !== null) {
		if (!isRecord(options.views)) throw new ToolError("views must be an object like { front, back, left }.");
		for (const key in options.views) {
			const value = options.views[key];
			if (value === undefined || value === null) continue;
			const file = unwrapFileInput(value);
			if (file === undefined) throw new ToolError(`views.${key} must be an image path, URL, or { path } file.`);
			views[key.trim().toLowerCase()] = file;
		}
	}
	const viewNames = Object.keys(views);
	const pictured = images.length > 0 || viewNames.length > 0;
	if (action === "gen" && !prompt && !pictured) {
		throw new ToolError("media.mesh.gen needs a prompt, an image, an image list, or views { front, back, left }.");
	}
	if (action === "motion" && !prompt) {
		throw new ToolError("media.mesh.motion needs a text prompt describing the motion.");
	}
	if ((action === "retexture" || action === "rig") && !mesh) {
		throw new ToolError(`media.mesh.${action} needs an existing mesh (mesh).`);
	}
	if (action === "retexture" && !pictured) {
		throw new ToolError("media.mesh.retexture needs a reference image (image).");
	}

	const bound: ExtensionOption[] = [];
	if (prompt) {
		const required = action === "motion" || (action === "gen" && !pictured);
		bound.push({ name: "prompt", value: prompt, fields: PROMPT_FIELDS, required });
	}
	if (mesh) bound.push({ name: "mesh", value: mesh, fields: MESH_FIELDS, file: true, required: true });
	const format = readTextOption(options.format, "format")?.trim().replace(/^\./, "");
	if (format) {
		// A model without a choice of format most likely returns GLB.
		const required = action === "gen" && !/^gl(?:b|tf)$/i.test(format);
		bound.push({ name: "format", value: format, fields: FORMAT_FIELDS, required });
	}
	for (const name in options) {
		const value = options[name];
		if (!Object.hasOwn(EXTENSION_OPTIONS, name) || value === undefined || value === null || value === "") continue;
		const { parse, ...spec } = EXTENSION_OPTIONS[name]!;
		const required = name === "rig" && isRigRequested(value);
		bound.push({ name, value: parse ? parse(value, name) : value, required, ...spec });
	}
	const extension = outputPath && !/[\\/]$/.test(outputPath) ? path.extname(outputPath).slice(1).toLowerCase() : "";

	const build = (entry: ModelSchemaEntry): HealResult => {
		const schema = entry.parsed;
		const viewFields = (name: string): string[] => [`${name}_image_url`, `${name}_image`, `${name}_view`, name];
		const separateViews = viewNames.every(name => locateFields(schema, viewFields(name)).length > 0);
		const sources = separateViews ? images : [...flattenViews(views), ...images];
		const pictures: ExtensionOption[] = separateViews
			? viewNames.map(name => ({
					name: `views.${name}`,
					value: views[name],
					fields: viewFields(name),
					file: true,
					required: true,
				}))
			: [];
		if (sources.length > 0) {
			const required = action === "gen" || action === "retexture";
			pictures.push({ name: "image", value: sources, fields: IMAGE_FIELDS, file: true, required });
		}
		if (!format && extension && locateFields(schema, FORMAT_FIELDS).length > 0) {
			pictures.push({ name: "outputPath format", value: extension, fields: FORMAT_FIELDS, lenient: true });
		}
		return fitExtensionInput(entry, [...bound, ...pictures], extra);
	};
	const outcome = await runBoundHostedJob(client, model, build, { outputPath, cwd, signal });
	const json = extension === "json" || (format !== undefined && /^(?:dict|json)$/i.test(format));
	return action === "motion" && json ? writeMotionJson(outcome, outputPath, cwd) : outcome;
}

/* ------------------------------------------------------------------------------------------------
 * Shared parsing, normalization & schema helpers
 * ---------------------------------------------------------------------------------------------- */

/** Lowercased alphanumeric key for alias and enum comparison. */
function keyOf(value: string): string {
	return value.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function parseBoolOption(value: unknown, label: string): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "number" && (value === 0 || value === 1)) return value === 1;
	if (typeof value === "string") {
		const key = value.trim().toLowerCase();
		if (key === "true" || key === "1" || key === "yes" || key === "on") return true;
		if (key === "false" || key === "0" || key === "no" || key === "off") return false;
	}
	throw new ToolError(`Invalid ${label} ${JSON.stringify(value)}: pass true or false.`);
}

function isFalseLike(value: unknown): boolean {
	if (value === false || value === 0) return true;
	if (typeof value === "string") {
		const key = value.trim().toLowerCase();
		return key === "false" || key === "0" || key === "no" || key === "off";
	}
	return false;
}

function parseNumberOption(value: unknown, label: string): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const text = value.trim().replace(/,/g, "");
		if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) return Number(text);
	}
	throw new ToolError(`Invalid ${label} ${JSON.stringify(value)}: pass a number.`);
}

function parseCountOption(value: unknown, label: string): number {
	if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
	if (typeof value === "string") {
		const text = value.trim().replace(/[,_\s]/g, "");
		const match = /^([+-]?\d+(?:\.\d+)?)(k|m|thousand|million)?$/i.exec(text);
		if (match) {
			const unit = (match[2] ?? "").toLowerCase();
			const factor = unit === "m" || unit === "million" ? 1_000_000 : unit === "k" || unit === "thousand" ? 1000 : 1;
			return Math.round(Number(match[1]) * factor);
		}
	}
	throw new ToolError(`Invalid ${label} ${JSON.stringify(value)}: pass a count like 50000 or "50k".`);
}

function parsePixelSizeOption(value: unknown, label: string): number {
	if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
	if (typeof value === "string") {
		const match = /^([+-]?\d+(?:\.\d+)?)\s*(px|k)?$/i.exec(value.trim());
		if (match) {
			const num = Number(match[1]);
			const unit = (match[2] ?? "").toLowerCase();
			return unit === "k" ? Math.round(num * 1024) : Math.round(num);
		}
	}
	throw new ToolError(
		`Invalid ${label} ${JSON.stringify(value)}: pass pixels (1024) or a size like "1K", "2K" or "512px".`,
	);
}

function parseSimplifyOption(value: unknown): number {
	let number: number;
	if (typeof value === "number" && Number.isFinite(value)) {
		number = value;
	} else if (typeof value === "string") {
		const text = value.trim();
		const percent = /^([+-]?\d+(?:\.\d+)?)\s*%$/.exec(text);
		if (percent) number = Number(percent[1]) / 100;
		else if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) number = Number(text);
		else throw new ToolError(`Invalid simplify ${JSON.stringify(value)}: pass 0.95 or "95%".`);
	} else {
		throw new ToolError(`Invalid simplify ${JSON.stringify(value)}: pass 0.95 or "95%".`);
	}
	return number > 1 ? number / 100 : number;
}

function parseDurationOption(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const match = /^([+-]?\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?$/i.exec(
			value.trim(),
		);
		if (match) {
			const num = Number(match[1]);
			const unit = (match[2] ?? "s").toLowerCase();
			if (unit === "ms" || unit.startsWith("milli")) return num / 1000;
			if (unit === "m" || unit.startsWith("min")) return num * 60;
			return num;
		}
	}
	throw new ToolError(
		`Invalid duration ${JSON.stringify(value)}: pass seconds or a string like "4.5s", "6500ms" or "0.5min".`,
	);
}

function parseHeightOption(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
	if (typeof value === "string") {
		const match = /^([+-]?\d+(?:\.\d+)?)\s*(cm|mm|m|centimeters?|millimeters?|meters?|metres?)?$/i.exec(value.trim());
		if (match) {
			const num = Number(match[1]);
			const unit = (match[2] ?? "m").toLowerCase();
			let meters = num;
			if (unit === "cm" || unit.startsWith("centimeter")) meters = num / 100;
			else if (unit === "mm" || unit.startsWith("millimeter")) meters = num / 1000;
			if (meters > 0) return meters;
		}
	}
	throw new ToolError(
		`Invalid height ${JSON.stringify(value)}: pass meters (1.75) or a string like "180cm", "1.75m" or "1750mm".`,
	);
}

function parseSeedOption(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
	if (typeof value === "string") {
		const text = value.trim();
		if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text));
	}
	return undefined;
}

function normalizeMeshFormat(value: unknown): MeshFormat {
	if (typeof value === "string" && value.trim() !== "") {
		const key = keyOf(value.trim().replace(/^\./, ""));
		if (key === "glb" || key === "gltf" || key === "gltfjson" || key === "gltfbinary" || key === "binary") {
			return "glb";
		}
		if (key === "obj" || key === "wavefront" || key === "wavefrontobj") return "obj";
		if (key === "fbx") return "fbx";
		if (key === "usdz" || key === "usd") return "usdz";
		if (key === "stl") return "stl";
	}
	throw new ToolError(`Unrecognized format ${JSON.stringify(value)}; accepted: glb, obj, fbx, usdz, stl.`);
}

function formatFromOutputPath(outputPath: string | undefined): MeshFormat | undefined {
	if (!outputPath || /[\\/]$/.test(outputPath)) return undefined;
	switch (path.extname(outputPath).toLowerCase()) {
		case ".glb":
		case ".gltf":
			return "glb";
		case ".obj":
			return "obj";
		case ".fbx":
			return "fbx";
		case ".usdz":
			return "usdz";
		case ".stl":
			return "stl";
		default:
			return undefined;
	}
}

function normalizeMotionFormat(value: unknown): MotionFormat {
	if (typeof value === "string" && value.trim() !== "") {
		const key = keyOf(value.trim().replace(/^\./, ""));
		if (key === "fbx" || key === "filmbox") return "fbx";
		if (key === "dict" || key === "json") return "dict";
	}
	throw new ToolError(`Unrecognized motion format ${JSON.stringify(value)}; accepted: fbx, dict.`);
}

function motionFormatFromOutputPath(outputPath: string | undefined): MotionFormat | undefined {
	if (!outputPath || /[\\/]$/.test(outputPath)) return undefined;
	const ext = path.extname(outputPath).toLowerCase();
	if (ext === ".json") return "dict";
	if (ext === ".fbx") return "fbx";
	return undefined;
}

function normalizeTopology(value: unknown): Topology {
	if (typeof value === "string") {
		const key = keyOf(value);
		if (key === "triangle" || key === "triangles" || key === "tri" || key === "tris" || key === "raw") {
			return "triangle";
		}
		if (key === "quad" || key === "quads" || key === "quadrilateral") return "quad";
	}
	throw new ToolError(`Unrecognized topology ${JSON.stringify(value)}; accepted: triangle, quad.`);
}

function normalizePose(value: unknown): Pose {
	if (typeof value === "boolean") return value ? "t-pose" : "";
	if (typeof value === "string") {
		const key = keyOf(value);
		if (key === "" || key === "none" || key === "neutral" || key === "no") return "";
		if (key === "tpose" || key === "t" || key === "tp") return "t-pose";
		if (key === "apose" || key === "a" || key === "ap") return "a-pose";
	}
	throw new ToolError(`Unrecognized pose ${JSON.stringify(value)}; accepted: t-pose, a-pose, none (or true/false).`);
}

function normalizeQualityLevel(value: unknown): QualityLevel | undefined {
	if (typeof value !== "string") return undefined;
	const key = keyOf(value);
	if (key === "extralow" || key === "xlow" || key === "lowest" || key === "min" || key === "minimum")
		return "extra-low";
	if (key === "low") return "low";
	if (key === "medium" || key === "med" || key === "normal") return "medium";
	if (key === "high" || key === "ultra") return "high";
	return undefined;
}

function normalizeMaterial(value: unknown): RodinMaterial | undefined {
	if (typeof value !== "string") return undefined;
	const key = keyOf(value);
	if (key === "pbr" || key === "physicallybased") return "pbr";
	if (key === "shaded" || key === "shade") return "shaded";
	if (key === "all" || key === "both") return "all";
	if (key === "none" || key === "untextured" || key === "clay") return "none";
	return undefined;
}

function normalizeSkeleton(value: unknown): string {
	if (typeof value === "string") {
		const resolved = SKELETON_ALIASES[keyOf(value)];
		if (resolved) return resolved;
	}
	throw new ToolError(
		`Unrecognized skeleton ${JSON.stringify(value)}; accepted: ${SKELETON_TEMPLATES.join(", ")} (or aliases like "ue5", "unity", "blender", "maya", "max", "cc5", "daz", "meshy").`,
	);
}

function rodinTierAliasTable(): Record<string, string> {
	const table: Record<string, string> = {
		minimum: "Gen-2.5-Minimum",
		min: "Gen-2.5-Minimum",
		lowest: "Gen-2.5-Minimum",
		extremelow: "Gen-2.5-Extreme-Low",
		xlow: "Gen-2.5-Extreme-Low",
		xl: "Gen-2.5-Extreme-Low",
		low: "Gen-2.5-Low",
		medium: "Gen-2.5-Medium",
		med: "Gen-2.5-Medium",
		high: "Gen-2.5-High",
		extremehigh: "Gen-2.5-Extreme-High",
		xhigh: "Gen-2.5-Extreme-High",
		xh: "Gen-2.5-Extreme-High",
		max: "Gen-2.5-Max",
		maximum: "Gen-2.5-Max",
		highest: "Gen-2.5-Max",
		fast: "Gen-2.5-Extreme-Low",
	};
	for (const tier of RODIN_TIERS) table[keyOf(tier)] = tier;
	return table;
}

const RODIN_TIER_ALIASES = rodinTierAliasTable();

function normalizeRodinTier(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return RODIN_TIER_ALIASES[keyOf(value)];
}

function normalizeRodinV1Tier(value: unknown): "Regular" | "Sketch" | undefined {
	if (typeof value !== "string") return undefined;
	const key = keyOf(value);
	if (key === "sketch" || key === "rodinsketch") return "Sketch";
	if (
		key === "regular" ||
		key === "rodinregular" ||
		key === "high" ||
		key === "medium" ||
		key === "low" ||
		key === "min" ||
		key === "max" ||
		key === "fast"
	) {
		return "Regular";
	}
	return undefined;
}

function normalizeConditionMode(value: unknown, kind: "rodin" | "trellis"): string | undefined {
	if (typeof value !== "string") return undefined;
	const key = keyOf(value);
	if (kind === "rodin") {
		if (key === "fuse" || key === "fusion") return "fuse";
		if (key === "concat" || key === "concatenate") return "concat";
		return undefined;
	}
	if (key === "stochastic") return "stochastic";
	if (key === "multidiffusion" || key === "multidiff") return "multidiffusion";
	return undefined;
}

function parseBboxOption(value: unknown): Bbox {
	let raw: unknown[];
	if (Array.isArray(value)) {
		if (value.length !== 3) throw new ToolError("bbox must contain exactly 3 numbers [width, height, length].");
		raw = [...value];
	} else if (isRecord(value)) {
		const width = value.width ?? value.w;
		const height = value.height ?? value.h;
		const length = value.length ?? value.l ?? value.depth;
		if (width === undefined || height === undefined || length === undefined) {
			throw new ToolError("bbox object needs width, height, and length.");
		}
		raw = [width, height, length];
	} else {
		throw new ToolError("bbox must be [width, height, length] or { width, height, length }.");
	}
	const width = parseNumberOption(raw[0], "bbox width");
	const height = parseNumberOption(raw[1], "bbox height");
	const length = parseNumberOption(raw[2], "bbox length");
	return { width, height, length };
}

function snapNearest(value: number, allowed: readonly number[], prefer: "up" | "down" = "down"): number {
	const first = allowed[0];
	if (first === undefined) return value;
	let best = first;
	let bestDiff = Math.abs(value - best);
	for (let index = 1; index < allowed.length; index++) {
		const candidate = allowed[index];
		if (candidate === undefined) continue;
		const diff = Math.abs(value - candidate);
		if (
			diff < bestDiff ||
			(diff === bestDiff && ((prefer === "up" && candidate > best) || (prefer === "down" && candidate < best)))
		) {
			best = candidate;
			bestDiff = diff;
		}
	}
	return best;
}

function sampleEvenly<T>(items: readonly T[], max: number): T[] {
	if (items.length <= max) return [...items];
	const out: T[] = [];
	for (let index = 0; index < max; index++) {
		const position = Math.round((index * (items.length - 1)) / (max - 1));
		const item = items[position];
		if (item !== undefined) out.push(item);
	}
	return out;
}

function fieldLeaves(schema: RootSchema, name: string): readonly SchemaNode[] {
	const node = schema.fields[name];
	return node ? leaves(node) : [];
}

function schemaAcceptsType(schema: RootSchema, name: string, type: string): boolean {
	return fieldLeaves(schema, name).some(
		leaf => leaf.type === type || (Array.isArray(leaf.type) && leaf.type.includes(type)),
	);
}

function numericEnumOf(schema: RootSchema, name: string): number[] {
	const values: number[] = [];
	for (const leaf of fieldLeaves(schema, name)) {
		if (!Array.isArray(leaf.enum)) continue;
		for (const entry of leaf.enum) {
			if (typeof entry === "number" && Number.isFinite(entry) && !values.includes(entry)) values.push(entry);
		}
	}
	return values;
}

function boundsOf(schema: RootSchema, name: string, fallbackMin: number, fallbackMax: number): [number, number] {
	let min = fallbackMin;
	let max = fallbackMax;
	for (const leaf of fieldLeaves(schema, name)) {
		if (leaf.type === "null") continue;
		if (typeof leaf.minimum === "number") min = Math.max(min, leaf.minimum);
		if (typeof leaf.maximum === "number") max = Math.min(max, leaf.maximum);
	}
	if (min > max) return [fallbackMin, fallbackMax];
	return [min, max];
}

/* ------------------------------------------------------------------------------------------------
 * Option canonicalization and positional argument helpers
 * ---------------------------------------------------------------------------------------------- */

function isFileRefLike(value: unknown): value is Record<string, unknown> & ({ path: string } | { url: string }) {
	if (!isRecord(value)) return false;
	let count = 0;
	let hasLocation = false;
	for (const key in value) {
		if (!FILE_REF_KEYS[key]) return false;
		count++;
		const entry = value[key];
		if ((key === "path" || key === "url") && typeof entry === "string" && entry.trim() !== "") {
			hasLocation = true;
		}
	}
	return count > 0 && hasLocation;
}

function canonicalizeRecord(raw: Record<string, unknown>): {
	options: Record<string, unknown>;
	loose: Record<string, unknown>;
} {
	const options: Record<string, unknown> = {};
	const loose: Record<string, unknown> = {};
	for (const key in raw) {
		const value = raw[key];
		if (value === undefined) continue;
		if (
			key === "input" ||
			key === "args" ||
			key === "extra" ||
			key === "silent" ||
			key === "op" ||
			key === "action"
		) {
			continue;
		}
		const canonical = KEY_TO_OPTION[keyOf(key)];
		if (canonical === undefined) {
			loose[key] = value;
			continue;
		}
		const existing = options[canonical];
		if (existing === undefined || keyOf(key) === keyOf(canonical) || keyOf(key) === key) {
			options[canonical] = value;
		}
	}
	return { options, loose };
}

function collectExtra(extraValue: unknown, loose: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...loose };
	if (extraValue !== undefined && extraValue !== null) {
		if (!isRecord(extraValue)) throw new ToolError("`extra` must be an object of model-specific fields.");
		for (const key in extraValue) {
			const value = extraValue[key];
			if (value !== undefined) out[key] = value;
		}
	}
	return out;
}

function readTextOption(value: unknown, label: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	throw new ToolError(`${label} must be a string.`);
}

function readModelOption(value: unknown): string | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string") throw new ToolError('model must be a string like "fal/trellis".');
	return normalizeHostedModelId(value);
}

function isRemoteUrl(value: string): boolean {
	return /^https?:\/\//i.test(value);
}

async function localFileExists(value: string, cwd: string): Promise<boolean> {
	if (/^(?:https?:\/\/|data:)/i.test(value)) return false;
	try {
		const resolved = resolveToCwd(value, cwd);
		const stat = await fs.stat(resolved);
		return stat.isFile();
	} catch {
		return false;
	}
}

function looksLikeImageFilename(text: string): boolean {
	return (
		!/[\r\n]/.test(text) &&
		/\.(?:png|jpe?g|webp|gif|avif)$/i.test(text) &&
		!/[,;!?]/.test(text) &&
		text.split(/\s+/).filter(Boolean).length <= 3
	);
}

type GenPositionalKind = "options" | "images" | "image" | "prompt";

async function classifyGenPositional(value: unknown, cwd: string): Promise<GenPositionalKind> {
	if (Array.isArray(value)) return "images";
	if (isRecord(value)) return isFileRefLike(value) ? "image" : "options";
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (/^(?:https?:\/\/|data:image\/)/i.test(trimmed)) return "image";
		if (await localFileExists(trimmed, cwd)) return "image";
		if (looksLikeImageFilename(trimmed)) return "image";
		return "prompt";
	}
	return "prompt";
}

function flattenViews(views: Record<string, string>): string[] {
	const order = ["front", "back", "left", "right"];
	const out: string[] = [];
	for (const key of order) {
		const value = views[key];
		if (value) out.push(value);
	}
	for (const key in views) {
		if (order.includes(key)) continue;
		const value = views[key];
		if (value) out.push(value);
	}
	return out;
}

function assertMeshInput(value: string, kind: "retexture" | "rig"): void {
	if (isRemoteUrl(value) || /^data:/i.test(value)) return;
	const ext = path.extname(value).toLowerCase();
	if (kind === "retexture") {
		if (ext !== ".glb" && ext !== ".obj" && ext !== ".stl" && ext !== ".ply") {
			throw new ToolError(
				`Cannot send ${JSON.stringify(value)}: use a .glb, .obj, .ply or .stl mesh or an https:// URL.`,
			);
		}
		return;
	}
	if (ext !== ".glb") {
		throw new ToolError(
			`fal/meshy/rigging requires a GLB mesh; got ${JSON.stringify(value)}. Convert it to .glb or pass an https:// URL.`,
		);
	}
}

function isRigRequested(value: unknown): boolean {
	if (value === undefined || value === null) return false;
	if (typeof value === "boolean") return value;
	if (typeof value === "string") return !isFalseLike(value) && value.trim() !== "";
	return true;
}

/* ------------------------------------------------------------------------------------------------
 * gen
 * ---------------------------------------------------------------------------------------------- */

async function resolveGen(
	params: Record<string, unknown>,
	cwd: string,
): Promise<{
	model: string;
	resolved: GenResolved;
}> {
	const raw: Record<string, unknown> = { ...params };
	let positional: unknown;
	let hasPositional = false;
	if (raw.input !== undefined) {
		positional = raw.input;
		hasPositional = true;
		delete raw.input;
	} else if (Array.isArray(raw.args) && raw.args.length > 0) {
		positional = raw.args[0];
		hasPositional = true;
	}
	delete raw.args;
	const outputPath = mediaOutputOption(params);

	const adjustments: string[] = [];
	let positionalPrompt: string | undefined;
	let positionalImages: string[] = [];
	if (hasPositional && positional !== undefined && positional !== null) {
		const kind = await classifyGenPositional(positional, cwd);
		if (kind === "options") {
			if (!isRecord(positional)) throw new ToolError("media.mesh.gen options must be an object.");
			for (const key in positional) {
				if (raw[key] === undefined) raw[key] = positional[key];
			}
		} else if (kind === "images") {
			positionalImages = unwrapFileInputList(positional);
		} else if (kind === "image") {
			const unwrapped = unwrapFileInput(positional);
			if (unwrapped === undefined) throw new ToolError("media.mesh.gen received an invalid image input.");
			positionalImages = [unwrapped];
		} else if (typeof positional === "string") {
			positionalPrompt = positional;
		} else {
			throw new ToolError("media.mesh.gen input must be a prompt, image path, image list, or options object.");
		}
	}

	const { options, loose } = canonicalizeRecord(raw);
	const extra = collectExtra(params.extra, loose);
	const resolvedOutputPath =
		outputPath ??
		(typeof options.outputPath === "string" && options.outputPath !== "" ? options.outputPath : undefined);

	const promptOption = readTextOption(options.prompt, "prompt");
	const prompt = promptOption !== undefined && promptOption.trim() !== "" ? promptOption : positionalPrompt;

	const explicitImageList = unwrapFileInputList(options.image);
	const explicitImages = unwrapFileInputList(options.images);
	const images = [...positionalImages, ...explicitImageList, ...explicitImages];

	let views: Record<string, string> | undefined;
	let namedViewsExact = false;
	if (options.views !== undefined && options.views !== null) {
		if (!isRecord(options.views)) {
			throw new ToolError("views must be an object like { front, back, left }.");
		}
		const parsed: Record<string, string> = {};
		for (const rawKey in options.views) {
			const value = options.views[rawKey];
			if (value === undefined || value === null) continue;
			const unwrapped = unwrapFileInput(value);
			if (unwrapped === undefined) {
				throw new ToolError(`views.${rawKey} must be an image path, URL, or { path } file.`);
			}
			parsed[rawKey.trim().toLowerCase()] = unwrapped;
		}
		if (Object.keys(parsed).length > 0) {
			views = parsed;
			const keys = Object.keys(parsed);
			namedViewsExact = keys.length === 3 && Boolean(parsed.front && parsed.back && parsed.left);
		}
	}

	if (!prompt && images.length === 0 && !views) {
		throw new ToolError("media.mesh.gen needs a prompt, an image, an image list, or views { front, back, left }.");
	}

	const explicitModel = readModelOption(options.model);
	const formatExplicit =
		options.format !== undefined && options.format !== null && options.format !== ""
			? normalizeMeshFormat(options.format)
			: undefined;
	const format = formatExplicit ?? formatFromOutputPath(resolvedOutputPath);
	const effectiveFormat = format ?? "glb";
	const textureSize =
		options.textureSize !== undefined && options.textureSize !== null && options.textureSize !== ""
			? parsePixelSizeOption(options.textureSize, "textureSize")
			: undefined;
	const resolution =
		options.resolution !== undefined && options.resolution !== null && options.resolution !== ""
			? parsePixelSizeOption(options.resolution, "resolution")
			: undefined;
	const polycount =
		options.polycount !== undefined && options.polycount !== null && options.polycount !== ""
			? parseCountOption(options.polycount, "polycount")
			: undefined;
	const simplify =
		options.simplify !== undefined && options.simplify !== null && options.simplify !== ""
			? parseSimplifyOption(options.simplify)
			: undefined;
	const topology =
		options.topology !== undefined && options.topology !== null ? normalizeTopology(options.topology) : undefined;
	const pose = options.pose !== undefined && options.pose !== null ? normalizePose(options.pose) : undefined;
	const pbr =
		options.pbr !== undefined && options.pbr !== null && options.pbr !== ""
			? parseBoolOption(options.pbr, "pbr")
			: undefined;
	const textured =
		options.textured !== undefined && options.textured !== null && options.textured !== ""
			? parseBoolOption(options.textured, "textured")
			: undefined;
	const hdTexture =
		options.hdTexture !== undefined && options.hdTexture !== null && options.hdTexture !== ""
			? parseBoolOption(options.hdTexture, "hdTexture")
			: undefined;
	const remesh =
		options.remesh !== undefined && options.remesh !== null && options.remesh !== ""
			? parseBoolOption(options.remesh, "remesh")
			: undefined;
	const safetyChecker =
		options.safetyChecker !== undefined && options.safetyChecker !== null && options.safetyChecker !== ""
			? parseBoolOption(options.safetyChecker, "safetyChecker")
			: undefined;
	const steps =
		options.steps !== undefined && options.steps !== null && options.steps !== ""
			? parseNumberOption(options.steps, "steps")
			: undefined;
	const guidanceScale =
		options.guidanceScale !== undefined && options.guidanceScale !== null && options.guidanceScale !== ""
			? parseNumberOption(options.guidanceScale, "guidanceScale")
			: undefined;

	let texturePrompt: string | undefined;
	if (options.texturePrompt !== undefined && options.texturePrompt !== null) {
		texturePrompt = readTextOption(options.texturePrompt, "texturePrompt");
		if (texturePrompt !== undefined && texturePrompt.trim() === "") texturePrompt = undefined;
	}
	let textureImage: string | undefined;
	if (options.textureImage !== undefined && options.textureImage !== null) {
		textureImage = unwrapFileInput(options.textureImage);
		if (textureImage === undefined) {
			throw new ToolError("textureImage must be an image path, URL, or { path } file.");
		}
	}

	let bbox: Bbox | undefined;
	if (options.bbox !== undefined && options.bbox !== null) {
		bbox = parseBboxOption(options.bbox);
	}

	let material: RodinMaterial | undefined;
	if (options.material !== undefined && options.material !== null) {
		material = normalizeMaterial(options.material);
		if (material === undefined) {
			adjustments.push(`Ignored material=${JSON.stringify(options.material)}: accepted: pbr, shaded, all, none`);
		}
	}
	let quality: QualityLevel | undefined;
	if (options.quality !== undefined && options.quality !== null && options.quality !== "") {
		quality = normalizeQualityLevel(options.quality);
		if (quality === undefined) {
			adjustments.push(`Ignored quality=${JSON.stringify(options.quality)}: accepted: extra-low, low, medium, high`);
		}
	}

	const tierRaw =
		options.tier !== undefined && options.tier !== null && options.tier !== ""
			? typeof options.tier === "string"
				? options.tier
				: String(options.tier)
			: undefined;
	const tierDefined = tierRaw !== undefined;
	const tierFast = tierRaw !== undefined && keyOf(tierRaw) === "fast";
	const rig = options.rig;
	const rigTruthy = isRigRequested(rig);

	const viewList = views ? flattenViews(views) : [];
	const allImages = [...viewList, ...images];

	let model: string;
	if (explicitModel) {
		model = explicitModel;
	} else if (views && namedViewsExact && effectiveFormat === "glb" && !rigTruthy) {
		model = HUNYUAN_MULTI;
	} else {
		const kind = allImages.length > 1 ? "multi" : allImages.length === 1 ? "single" : "text";
		const routed = routeGenModel({
			kind,
			format: effectiveFormat,
			topology,
			pose,
			pbrTrue: pbr === true,
			prompt: prompt,
			rigTruthy,
			texturePrompt,
			textureImage,
			resolution,
			polycount,
			remesh,
			textureSize,
			bbox,
			tierDefined,
			tierFast,
			tierRaw,
		});
		model = routed.model;
		if (routed.adjustment) adjustments.push(routed.adjustment);
	}

	// Refusal boundaries: fail before any schema fetch or job submission.
	if (model === SAM_3D_ALIGN) {
		throw new ToolError("fal/sam-3/3d-align is a specialized scene-alignment pipeline; run it with media.job.run.");
	}
	if (model === MOTION || model === MOTION_FAST) {
		throw new ToolError(`Use media.mesh.motion for ${model}, which generates skeletal motion rather than a mesh.`);
	}
	if (TEXT_ONLY_GEN_MODELS[model]) {
		if (allImages.length > 0) {
			throw new ToolError(
				`${model} is text-only and takes a prompt, not images. Omit model to auto-route images, or use fal/hyper3d/rodin/v2.5.`,
			);
		}
		if (!prompt || prompt.trim() === "") {
			throw new ToolError(`${model} needs a text prompt.`);
		}
	}
	if (SINGLE_IMAGE_GEN_MODELS[model]) {
		if (allImages.length > 1) {
			throw new ToolError(
				`${model} accepts one image, got ${allImages.length}. Use fal/trellis/multi or fal/hyper3d/rodin/v2.5 for multiple images, or omit model.`,
			);
		}
		if (allImages.length === 0) {
			throw new ToolError(
				`${model} needs an image; omit model to auto-route a text prompt to fal/hyper3d/rodin/v2.5/text-to-3d.`,
			);
		}
	}
	if (HUNYUAN_MULTI_MODELS[model]) {
		const named = views && views.front && views.back && views.left;
		if (!named && allImages.length < 3) {
			throw new ToolError(
				`${model} requires front, back, and left views. Pass views: { front, back, left } or three images [front, back, left], or omit model.`,
			);
		}
	}
	if (explicitModel && isRigRequested(rig) && !model.startsWith("fal/meshy/")) {
		throw new ToolError(
			`Inline rigging (rig: ...) is only available on fal/meshy/v6 models, not ${model}. Omit model to auto-route, or generate the mesh and call media.mesh.rig(mesh).`,
		);
	}
	if (explicitModel && effectiveFormat !== "glb" && GLB_ONLY_GEN_MODELS[model]) {
		throw new ToolError(
			`${model} outputs GLB only; omit model to auto-route to fal/hyper3d/rodin/v2.5 for ${effectiveFormat.toUpperCase()}.`,
		);
	}

	const resolved: GenResolved = {
		prompt,
		images,
		views,
		namedViewsExact,
		explicitModel: Boolean(explicitModel),
		outputPath: resolvedOutputPath,
		format,
		textureSize,
		topology,
		pose,
		pbr,
		textured,
		rig,
		rigTruthy,
		texturePrompt,
		textureImage,
		hdTexture,
		material,
		quality,
		resolution,
		polycount,
		simplify,
		remesh,
		bbox,
		steps,
		guidanceScale,
		seedRaw: options.seed,
		safetyChecker,
		conditionMode: options.conditionMode,
		tierRaw,
		tierDefined,
		tierFast,
		extra,
		adjustments,
	};
	return { model, resolved };
}

interface GenRouteFlags {
	kind: "single" | "multi" | "text";
	format: MeshFormat;
	topology?: Topology;
	pose?: Pose;
	pbrTrue: boolean;
	prompt?: string;
	rigTruthy: boolean;
	texturePrompt?: string;
	textureImage?: string;
	resolution?: number;
	polycount?: number;
	remesh?: boolean;
	textureSize?: number;
	bbox?: Bbox;
	tierDefined: boolean;
	tierFast: boolean;
	tierRaw?: string;
}

function routeGenModel(flags: GenRouteFlags): { model: string; adjustment?: string } {
	const prompt = flags.prompt?.trim() ? flags.prompt : undefined;
	const hasPose = flags.pose !== undefined && flags.pose !== "";
	const hasPrompt = prompt !== undefined;
	const hasTexturePrompt = flags.texturePrompt !== undefined;
	const hasTextureImage = flags.textureImage !== undefined;
	const hasResolution = flags.resolution !== undefined;
	const hasPolycount = flags.polycount !== undefined;
	const hasRemesh = flags.remesh !== undefined;
	const textureSizeTooLarge = flags.textureSize !== undefined && flags.textureSize > 2048;
	const tierLabel = flags.tierRaw ?? "";

	if (flags.kind === "multi") {
		const reasons: string[] = [];
		if (flags.format !== "glb") reasons.push(`format='${flags.format}'`);
		if (flags.topology === "quad") reasons.push("topology='quad'");
		if (hasPose) reasons.push(`pose='${flags.pose}'`);
		if (flags.pbrTrue) reasons.push("pbr=true");
		if (hasPrompt) reasons.push("image + prompt");
		if (flags.bbox) reasons.push("bbox");
		if (flags.tierDefined) reasons.push(`tier='${tierLabel}'`);
		if (reasons.length > 0) {
			const model = flags.tierFast ? RODIN_V25_FAST : RODIN_V25;
			return {
				model,
				adjustment: `Selected ${model} for multi-image input with ${reasons.join(", ")}`,
			};
		}
		return { model: TRELLIS_MULTI };
	}
	if (flags.kind === "single") {
		if (flags.rigTruthy || hasTexturePrompt || hasTextureImage) {
			const reasons: string[] = [];
			if (flags.rigTruthy) reasons.push("rig");
			if (hasTexturePrompt) reasons.push("texturePrompt");
			if (hasTextureImage) reasons.push("textureImage");
			return {
				model: MESHY_IMAGE,
				adjustment: `Selected ${MESHY_IMAGE} for single image with ${reasons.join(", ")}`,
			};
		}
		const rodinReasons: string[] = [];
		if (flags.format !== "glb") rodinReasons.push(`format='${flags.format}'`);
		if (flags.bbox) rodinReasons.push("bbox");
		if (hasPrompt) rodinReasons.push("image + prompt");
		if (flags.tierDefined) rodinReasons.push(`tier='${tierLabel}'`);
		if (rodinReasons.length > 0) {
			const model = flags.tierFast ? RODIN_V25_FAST : RODIN_V25;
			return {
				model,
				adjustment: `Selected ${model} for single image with ${rodinReasons.join(", ")}`,
			};
		}
		const meshyReasons: string[] = [];
		if (flags.topology === "quad") meshyReasons.push("topology='quad'");
		if (hasPose) meshyReasons.push(`pose='${flags.pose}'`);
		if (flags.pbrTrue) meshyReasons.push("pbr=true");
		if (meshyReasons.length > 0) {
			return {
				model: MESHY_IMAGE,
				adjustment: `Selected ${MESHY_IMAGE} for single image with ${meshyReasons.join(", ")}`,
			};
		}
		const trellisReasons: string[] = [];
		if (hasResolution) trellisReasons.push("resolution");
		if (hasRemesh) trellisReasons.push("remesh");
		if (hasPolycount) trellisReasons.push("polycount");
		if (textureSizeTooLarge) trellisReasons.push("4K textureSize");
		if (trellisReasons.length > 0) {
			return {
				model: TRELLIS_2,
				adjustment: `Selected ${TRELLIS_2} for single image with ${trellisReasons.join(", ")}`,
			};
		}
		return { model: TRELLIS };
	}

	// text-only
	if (flags.rigTruthy || hasTexturePrompt || hasTextureImage) {
		const reasons: string[] = [];
		if (flags.rigTruthy) reasons.push("rig");
		if (hasTexturePrompt) reasons.push("texturePrompt");
		if (hasTextureImage) reasons.push("textureImage");
		return {
			model: MESHY_TEXT,
			adjustment: `Selected ${MESHY_TEXT} for text prompt with ${reasons.join(", ")}`,
		};
	}
	if (flags.tierFast) {
		return {
			model: RODIN_V25_TEXT_FAST,
			adjustment: `Selected ${RODIN_V25_TEXT_FAST} for text prompt with tier='fast'`,
		};
	}
	return { model: RODIN_V25_TEXT };
}

function copyExtraInto(input: Record<string, unknown>, extra: Record<string, unknown>): void {
	for (const key in extra) {
		const value = extra[key];
		if (value !== undefined) input[key] = value;
	}
}

function removeKeysMatching(input: Record<string, unknown>, predicate: (normalized: string) => boolean): boolean {
	let removed = false;
	for (const key in input) {
		if (!predicate(keyOf(key))) continue;
		delete input[key];
		removed = true;
	}
	return removed;
}

function convertAddons(input: Record<string, unknown>, schema: RootSchema, model: string, adjustments: string[]): void {
	let present = false;
	let value: unknown;
	for (const key in input) {
		if (keyOf(key) !== "addons") continue;
		if (!present && input[key] !== undefined) {
			present = true;
			value = input[key];
		}
		delete input[key];
	}
	if (!present) return;
	if (value === null) {
		input.addons = null;
		return;
	}
	const expectsObject = schemaAcceptsType(schema, "addons", "object");
	const itemIsHighPack = (item: unknown): boolean => typeof item === "string" && keyOf(item) === "highpack";
	let highPack = false;
	let fromObjectFalse = false;
	if (typeof value === "string") highPack = itemIsHighPack(value);
	else if (Array.isArray(value)) highPack = value.some(itemIsHighPack);
	else if (isRecord(value)) {
		for (const key in value) {
			if (keyOf(key) === "highpack") highPack = value[key] === true || keyOf(String(value[key])) === "true";
			if (keyOf(key) === "highpack" && value[key] === false) fromObjectFalse = true;
		}
	}
	if (expectsObject) {
		if (highPack) {
			input.addons = { high_pack: true };
			if (typeof value !== "object" || Array.isArray(value)) {
				adjustments.push(`Converted addons=${JSON.stringify(value)} to { high_pack: true } for ${model}`);
			}
		} else if (!fromObjectFalse && value !== undefined && !(isRecord(value) && Object.keys(value).length === 0)) {
			adjustments.push(`Ignored addons=${JSON.stringify(value)}: ${model} accepts "HighPack" only`);
		}
		return;
	}
	if (highPack) {
		input.addons = "HighPack";
		if (value !== "HighPack") {
			adjustments.push(`Converted addons=${JSON.stringify(value)} to "HighPack" for ${model}`);
		}
	} else if (!fromObjectFalse && !(isRecord(value) && Object.keys(value).length === 0)) {
		adjustments.push(`Ignored addons=${JSON.stringify(value)}: ${model} accepts "HighPack" only`);
	}
}

function clampBboxForModel(bbox: Bbox): { value: Bbox; clamped: boolean } {
	const width = clamp(Math.round(bbox.width), 1, 2048);
	const height = clamp(Math.round(bbox.height), 1, 2048);
	const length = clamp(Math.round(bbox.length), 1, 2048);
	return {
		value: { width, height, length },
		clamped: width !== bbox.width || height !== bbox.height || length !== bbox.length,
	};
}

function convertBbox(input: Record<string, unknown>, schema: RootSchema, model: string, adjustments: string[]): void {
	let present = false;
	let value: unknown;
	for (const key in input) {
		if (keyOf(key) !== "bboxcondition") continue;
		if (!present && input[key] !== undefined) {
			present = true;
			value = input[key];
		}
		delete input[key];
	}
	if (!present) return;
	if (value === null) {
		input.bbox_condition = null;
		return;
	}
	const expectsObject =
		schemaAcceptsType(schema, "bbox_condition", "object") && !schemaAcceptsType(schema, "bbox_condition", "array");
	let parsed: Bbox;
	try {
		parsed = parseBboxOption(value);
	} catch {
		adjustments.push(
			`Ignored invalid bbox=${JSON.stringify(value)}: pass [width, height, length] or { width, height, length }`,
		);
		return;
	}
	if (expectsObject) {
		const { value: clamped, clamped: changed } = clampBboxForModel(parsed);
		input.bbox_condition = clamped;
		if (changed) {
			adjustments.push(
				`Clamped bbox_condition to width=${clamped.width}, height=${clamped.height}, length=${clamped.length} (allowed 1..2048) for ${model}`,
			);
		}
		if (Array.isArray(value)) {
			adjustments.push(`Converted bbox from array to { width, height, length } for ${model}`);
		}
		return;
	}
	const list = [Math.round(parsed.width), Math.round(parsed.height), Math.round(parsed.length)];
	input.bbox_condition = list;
	if (isRecord(value)) {
		adjustments.push(`Converted bbox object to [width, height, length] for ${model}`);
	}
}

function truncateText(text: string, max: number, label: string, note: (message: string) => void): string {
	if (text.length <= max) return text;
	note(`Truncated ${label} to ${max} characters`);
	return text.slice(0, max);
}

function qualityCandidates(model: string, tier: string | undefined, topology: Topology): number[] {
	if (model === RODIN_V2) {
		return topology === "quad" ? [4000, 8000, 18000, 50000] : [2000, 20000, 150000, 500000];
	}
	if (model.startsWith("fal/hyper3d/rodin/v2.5") && model.endsWith("/fast")) {
		return topology === "quad" ? [1000, 4000, 8000, 18000, 20000] : [2000, 4000, 8000, 10000, 20000];
	}
	if (topology === "quad") return [4000, 8000, 18000, 50000, 100000, 200000];
	const highTier = tier === "Gen-2.5-High" || tier === "Gen-2.5-Extreme-High" || tier === "Gen-2.5-Max";
	return highTier ? [20000, 50000, 150000, 500000, 1000000, 2000000] : [2000, 20000, 50000, 150000, 500000, 1000000];
}

function formatQualityOption(faces: number, topology: Topology): string {
	const rounded = Math.max(1, Math.round(faces));
	let label: string;
	if (rounded >= 1_000_000 && rounded % 1_000_000 === 0) label = `${rounded / 1_000_000}M`;
	else if (rounded % 1000 === 0) label = `${rounded / 1000}K`;
	else label = String(rounded);
	return `${label} ${topology === "quad" ? "Quad" : "Triangle"}`;
}

function parseQualityMeshOption(value: string): { topology: Topology; faces: number } | "auto" | undefined {
	const trimmed = value.trim();
	if (keyOf(trimmed) === "auto") return "auto";
	const match = /^([+-]?\d+(?:\.\d+)?)\s*(k|m)?\s*(quad|triangle)$/i.exec(trimmed);
	if (!match) return undefined;
	const num = Number(match[1]);
	const unit = (match[2] ?? "").toLowerCase();
	const topology: Topology = match[3]?.toLowerCase() === "quad" ? "quad" : "triangle";
	const faces = Math.round(num * (unit === "m" ? 1_000_000 : unit === "k" ? 1000 : 1));
	return { topology, faces };
}

function snapQualityOption(model: string, tier: string | undefined, topology: Topology, faces: number): string {
	const candidates = qualityCandidates(model, tier, topology);
	const snapped = snapNearest(faces, candidates, "down");
	return formatQualityOption(snapped, topology);
}

function defaultQualityFaces(model: string, tier: string | undefined, topology: Topology): number {
	if (model === RODIN_V2) return topology === "quad" ? 50_000 : 500_000;
	const fast = model.endsWith("/fast");
	if (fast) return 20_000;
	if (topology === "quad") return 50_000;
	if (tier === "Gen-2.5-Minimum" || tier === "Gen-2.5-Extreme-Low" || tier === "Gen-2.5-Low") return 50_000;
	if (tier === "Gen-2.5-Extreme-High" || tier === "Gen-2.5-Max") return 1_000_000;
	return 500_000;
}

function effectiveRodinTier(model: string, resolved: GenResolved): string | undefined {
	if (!model.startsWith("fal/hyper3d/rodin/v2.5")) return undefined;
	const fast = model.endsWith("/fast");
	let tier = resolved.tierRaw !== undefined ? normalizeRodinTier(resolved.tierRaw) : undefined;
	if (!tier && resolved.quality !== undefined) {
		const quality = resolved.quality;
		tier =
			quality === "extra-low"
				? "Gen-2.5-Extreme-Low"
				: quality === "low"
					? "Gen-2.5-Low"
					: quality === "medium"
						? "Gen-2.5-Medium"
						: "Gen-2.5-High";
	}
	if (!tier) tier = fast ? "Gen-2.5-Extreme-Low" : "Gen-2.5-High";
	if (fast && !FAST_RODIN_TIERS[tier]) tier = "Gen-2.5-Low";
	return tier;
}

function bindRodinQuality(
	input: Record<string, unknown>,
	model: string,
	resolved: GenResolved,
	note: (message: string) => void,
): boolean {
	if (resolved.topology === undefined && resolved.polycount === undefined) return false;
	const tier = effectiveRodinTier(model, resolved);
	const topology = resolved.topology ?? "triangle";
	if (resolved.polycount === undefined) {
		const faces = defaultQualityFaces(model, tier, topology);
		const label = snapQualityOption(model, tier, topology, faces);
		input.quality_mesh_option = label;
		note(`Mapped topology='${topology}' to quality_mesh_option='${label}' for ${model}`);
		return true;
	}
	const faces = resolved.polycount;
	const label = snapQualityOption(model, tier, topology, faces);
	input.quality_mesh_option = label;
	const requested = formatQualityOption(faces, topology);
	if (label !== requested) {
		note(`Snapped quality_mesh_option to '${label}' for polycount=${faces} on ${model}`);
	}
	return true;
}

function buildGenInput(entry: ModelSchemaEntry, model: string, resolved: GenResolved): HealResult {
	const schema = entry.parsed;
	const adjustments = [...resolved.adjustments];
	const note = (message: string): void => {
		if (!adjustments.includes(message)) adjustments.push(message);
	};
	const has = (name: string): boolean => Object.hasOwn(schema.fields, name);
	const input: Record<string, unknown> = {};

	const rodin = model.startsWith("fal/hyper3d/rodin");
	const rodinV1 = model === RODIN_V1;
	const rodinV2 = model === RODIN_V2;
	const rodinV25 = model.startsWith("fal/hyper3d/rodin/v2.5");
	const rodinFast = rodinV25 && model.endsWith("/fast");
	const meshy = model.startsWith("fal/meshy/");
	const meshyImage = model === MESHY_IMAGE;
	const meshyText = model === MESHY_TEXT;
	const samObjects = model === SAM_3D_OBJECTS;

	// ---- Inputs: views, images, prompt ----
	const viewList = resolved.views ? flattenViews(resolved.views) : [];
	const allImages = [...viewList, ...resolved.images];

	if (has("front_image_url") || has("back_image_url") || has("left_image_url")) {
		let front = resolved.views?.front ?? allImages[0];
		let back = resolved.views?.back ?? allImages[1];
		let left = resolved.views?.left ?? allImages[2];
		if (!front || !back || !left) {
			throw new ToolError(
				`${model} requires front, back, and left views; pass views: { front, back, left } or three images [front, back, left].`,
			);
		}
		if (!resolved.views && allImages.length >= 3) {
			note(`Mapped images [front, back, left] to front_image_url/back_image_url/left_image_url for ${model}`);
		}
		if (
			allImages.length > 3 &&
			!(resolved.views && resolved.views.front && resolved.views.back && resolved.views.left)
		) {
			note(`Used the first 3 of ${allImages.length} images as front/back/left views for ${model}`);
		}
		if (resolved.views) {
			const extras = Object.keys(resolved.views).filter(key => key !== "front" && key !== "back" && key !== "left");
			if (extras.length > 0)
				note(`Ignored extra views (${extras.join(", ")}): ${model} takes front, back, and left only`);
		}
		front = front.trim();
		back = back.trim();
		left = left.trim();
		input.front_image_url = front;
		input.back_image_url = back;
		input.left_image_url = left;
	} else if (has("image_urls")) {
		if (allImages.length > 0) {
			const max = rodin ? 5 : 8;
			const kept = sampleEvenly(allImages, max);
			if (kept.length < allImages.length) {
				note(`Sampled ${allImages.length} images down to ${kept.length} for ${model} (max ${max})`);
			}
			input.image_urls = kept;
		}
	} else if (has("input_image_urls")) {
		if (allImages.length > 0) {
			const kept = sampleEvenly(allImages, 5);
			if (kept.length < allImages.length) {
				note(`Sampled ${allImages.length} images down to ${kept.length} for ${model} (max 5)`);
			}
			input.input_image_urls = kept;
		}
	} else if (has("image_url") || has("input_image_url")) {
		const key = has("image_url") ? "image_url" : "input_image_url";
		if (allImages.length > 1) {
			throw new ToolError(
				`${model} accepts one image, got ${allImages.length}. Use fal/trellis/multi or fal/hyper3d/rodin/v2.5 for multiple images.`,
			);
		}
		if (allImages.length === 1) input[key] = allImages[0];
	} else if (allImages.length > 0) {
		throw new ToolError(`${model} takes text, not images.`);
	}

	// Prompt
	const prompt = resolved.prompt;
	if (meshyImage) {
		if (prompt && prompt.trim() !== "") {
			if (resolved.texturePrompt === undefined) {
				input.texture_prompt = truncateText(prompt, 800, "prompt", note);
				note(`Mapped prompt to texture_prompt for ${model}`);
			} else {
				note(`Ignored prompt: ${model} takes texturePrompt for text guidance`);
			}
		}
	} else if (has("prompt")) {
		if (prompt && prompt.trim() !== "") {
			if (meshyText) {
				input.prompt = truncateText(prompt, 600, "prompt", note);
			} else if (samObjects) {
				input.prompt = prompt;
			} else {
				input.prompt = prompt;
			}
		} else if (!has("image_url") && !has("input_image_url") && !has("image_urls") && !has("input_image_urls")) {
			throw new ToolError(`${model} needs a text prompt.`);
		}
	} else if (prompt && prompt.trim() !== "") {
		note(`Ignored prompt: ${model} generates geometry from images only`);
	}

	// ---- Format ----
	if (resolved.format !== undefined) {
		if (has("geometry_file_format")) {
			input.geometry_file_format = resolved.format;
		} else if (resolved.format !== "glb") {
			throw new ToolError(
				`${model} outputs GLB only; omit model to auto-route to fal/hyper3d/rodin/v2.5 for ${resolved.format.toUpperCase()}.`,
			);
		}
	}

	// ---- Texturing, PBR, material ----
	const hasTexturePromptField = has("texture_prompt");
	const hasTextureImageField = has("texture_image_url");
	if (hasTexturePromptField || hasTextureImageField) {
		if (resolved.texturePrompt !== undefined && hasTexturePromptField) {
			input.texture_prompt = truncateText(resolved.texturePrompt, 800, "texturePrompt", note);
		} else if (resolved.texturePrompt !== undefined) {
			note(`Ignored texturePrompt: ${model} has no texture_prompt field`);
		}
		if (resolved.textureImage !== undefined && hasTextureImageField) {
			input.texture_image_url = resolved.textureImage;
		} else if (resolved.textureImage !== undefined) {
			note(`Ignored textureImage: ${model} has no texture_image_url field`);
		}
	} else {
		if (resolved.texturePrompt !== undefined) {
			note(`Ignored texturePrompt: ${model} does not support texture guidance`);
		}
		if (resolved.textureImage !== undefined) {
			note(`Ignored textureImage: ${model} does not support texture guidance`);
		}
	}

	const material = resolved.material;
	const pbr = resolved.pbr;
	const textured = resolved.textured;
	if (has("should_texture") && has("enable_pbr")) {
		// Meshy image-to-3d
		let shouldTexture = textured;
		let enablePbr = pbr;
		if (material === "pbr") enablePbr = enablePbr ?? true;
		else if (material === "shaded") enablePbr = enablePbr ?? false;
		else if (material === "none") {
			if (textured === true) note(`Ignored material='none': textured=true was also requested on ${model}`);
			else {
				shouldTexture = false;
				enablePbr = enablePbr ?? false;
			}
		} else if (material === "all") {
			note(`Ignored material='all': ${model} supports pbr, shaded, or none`);
		}
		if (shouldTexture === false && enablePbr === true) {
			note(`Ignored pbr=true because textured=false on ${model}`);
			enablePbr = false;
		}
		if (shouldTexture !== undefined) input.should_texture = shouldTexture;
		if (enablePbr !== undefined) input.enable_pbr = enablePbr;
	} else if (has("should_texture") && has("mode")) {
		// Meshy text-to-3d (archive variant)
		let mode = textured !== undefined ? (textured ? "full" : "preview") : undefined;
		let enablePbr = pbr;
		if (material === "pbr") enablePbr = enablePbr ?? true;
		else if (material === "shaded") enablePbr = enablePbr ?? false;
		else if (material === "none") {
			if (textured === true) note(`Ignored material='none': textured=true was also requested on ${model}`);
			else {
				mode = "preview";
				enablePbr = enablePbr ?? false;
			}
		} else if (material === "all") {
			note(`Ignored material='all': ${model} supports pbr, shaded, or none`);
		}
		if (mode === "preview" && enablePbr === true) {
			note(`Ignored pbr=true because the mesh is untextured on ${model}`);
			enablePbr = false;
		}
		if (mode !== undefined) input.mode = mode;
		if (enablePbr !== undefined) input.enable_pbr = enablePbr;
	} else if (has("textured_mesh")) {
		// Hunyuan3D: textured_mesh is a 3x cost multiplier and is only ever set on explicit request.
		if (textured !== undefined) input.textured_mesh = textured;
		if (pbr !== undefined) note(`Ignored pbr: ${model} has no PBR control`);
		if (material !== undefined) note(`Ignored material: ${model} has no material control`);
	} else if (has("material")) {
		// Rodin models
		let selected: RodinMaterial | undefined;
		if (material !== undefined) selected = material;
		else if (pbr !== undefined) selected = pbr ? "pbr" : "shaded";
		if (textured === false) {
			if (rodinV25) {
				if (selected !== undefined && selected !== "none") {
					note(`Ignored material='${selected}' because textured=false on ${model}`);
				}
				selected = "none";
			} else if (pbr === true) {
				note(`Ignored pbr=true because textured=false on ${model}`);
				selected = pbr !== undefined && material === undefined ? "shaded" : selected;
			} else if (material === undefined && pbr === undefined) {
				note(`Ignored textured=false: ${model} cannot produce untextured material`);
			}
		}
		if (selected === "all" && rodinV1) {
			note(`Snapped material='all' to 'PBR' for ${model}`);
			selected = "pbr";
		}
		if (selected === "none" && !rodinV25) {
			note(`Snapped material='none' to 'Shaded' for ${model}`);
			selected = "shaded";
		}
		if (selected !== undefined) {
			input.material =
				selected === "pbr" ? "PBR" : selected === "shaded" ? "Shaded" : selected === "all" ? "All" : "None";
		}
	} else if (has("export_textured_glb")) {
		if (textured !== undefined) input.export_textured_glb = textured;
		if (pbr !== undefined) note(`Ignored pbr: ${model} has no PBR control`);
		if (material !== undefined) note(`Ignored material: ${model} has no material control`);
	} else {
		if (textured !== undefined) note(`Ignored textured=${textured}: ${model} has no texture control`);
		if (pbr !== undefined) note(`Ignored pbr=${pbr}: ${model} has no PBR control`);
		if (material !== undefined) note(`Ignored material='${material}': ${model} has no material control`);
	}

	// ---- Texture size / HD texture ----
	if (has("texture_size")) {
		const allowed = numericEnumOf(schema, "texture_size");
		const values = allowed.length > 0 ? allowed : [1024, 2048, 4096];
		let chosen = resolved.textureSize;
		if (chosen !== undefined) {
			const snapped = snapNearest(chosen, values, "up");
			if (snapped !== chosen) note(`Snapped textureSize=${chosen} to ${snapped} for ${model}`);
			input.texture_size = snapped;
			chosen = snapped;
		}
		if (resolved.hdTexture === true && chosen === undefined) {
			const max = Math.max(...values);
			input.texture_size = max;
			note(`Set texture_size=${max} for hdTexture on ${model}`);
		}
	} else if (has("hd_texture")) {
		if (resolved.hdTexture !== undefined) input.hd_texture = resolved.hdTexture;
		if (resolved.textureSize !== undefined) note(`Ignored textureSize: ${model} has no texture_size control`);
	} else {
		if (resolved.textureSize !== undefined) note(`Ignored textureSize: ${model} has no texture_size control`);
		if (resolved.hdTexture !== undefined) note(`Ignored hdTexture: ${model} has no HD texture control`);
	}

	// ---- Topology & polygon count ----
	let qualityUsed = false;
	let polycountMapped = false;
	if (has("topology")) {
		if (resolved.topology !== undefined) input.topology = resolved.topology;
	} else if (!has("quality_mesh_option") && resolved.topology === "quad") {
		note(`Ignored topology='quad': ${model} outputs triangle meshes only`);
	}

	if (has("mesh_simplify")) {
		const simplify = resolved.simplify;
		if (simplify !== undefined) {
			const clamped = clamp(simplify, 0.9, 0.98);
			if (clamped !== simplify) note(`Clamped simplify=${simplify} to ${clamped} for ${model}`);
			input.mesh_simplify = clamped;
		} else if (resolved.polycount !== undefined) {
			const mapped =
				resolved.polycount <= 20_000
					? 0.98
					: resolved.polycount <= 50_000
						? 0.96
						: resolved.polycount <= 150_000
							? 0.94
							: 0.9;
			input.mesh_simplify = mapped;
			note(`Mapped polycount=${resolved.polycount} to mesh_simplify=${mapped} for ${model}`);
			polycountMapped = true;
		}
	} else if (resolved.simplify !== undefined) {
		note(`Ignored simplify=${resolved.simplify}: ${model} has no simplification control`);
	}

	if (has("target_polycount") && resolved.polycount !== undefined) {
		const clamped = clamp(resolved.polycount, 100, 300_000);
		if (clamped !== resolved.polycount) note(`Clamped polycount=${resolved.polycount} to ${clamped} for ${model}`);
		input.target_polycount = clamped;
		polycountMapped = true;
	}
	if (has("decimation_target") && resolved.polycount !== undefined) {
		const clamped = clamp(resolved.polycount, 5000, 2_000_000);
		if (clamped !== resolved.polycount) note(`Clamped polycount=${resolved.polycount} to ${clamped} for ${model}`);
		input.decimation_target = clamped;
		polycountMapped = true;
	}
	if (has("quality") && rodinV1) {
		if (resolved.quality !== undefined) {
			input.quality = resolved.quality;
			qualityUsed = true;
		} else if (resolved.polycount !== undefined) {
			const mapped: QualityLevel =
				resolved.polycount <= 10_000
					? "extra-low"
					: resolved.polycount <= 50_000
						? "low"
						: resolved.polycount <= 200_000
							? "medium"
							: "high";
			input.quality = mapped;
			note(`Mapped polycount=${resolved.polycount} to quality='${mapped}' for ${model}`);
			polycountMapped = true;
		}
	}
	if (has("quality_mesh_option")) {
		if (bindRodinQuality(input, model, resolved, note)) polycountMapped = true;
	}
	if (resolved.polycount !== undefined && !polycountMapped) {
		note(`Ignored polycount=${resolved.polycount}: ${model} has no polygon count control`);
	}

	// ---- Resolution / octree ----
	if (has("resolution")) {
		const allowed = numericEnumOf(schema, "resolution");
		const values = allowed.length > 0 ? allowed : [512, 1024];
		let chosen = resolved.resolution;
		if (chosen === undefined && resolved.quality !== undefined && !qualityUsed) {
			qualityUsed = true;
			const max = Math.max(...values);
			const mapped =
				resolved.quality === "extra-low" || resolved.quality === "low"
					? snapNearest(512, values, "down")
					: resolved.quality === "medium"
						? snapNearest(1024, values, "down")
						: max;
			chosen = mapped;
			note(`Mapped quality='${resolved.quality}' to resolution=${chosen} for ${model}`);
		} else if (resolved.resolution !== undefined && resolved.quality !== undefined) {
			qualityUsed = true;
		}
		if (chosen !== undefined) {
			const snapped = snapNearest(chosen, values, "up");
			if (snapped !== chosen) note(`Snapped resolution=${chosen} to ${snapped} for ${model}`);
			input.resolution = snapped;
		}
	} else if (has("octree_resolution")) {
		let chosen = resolved.resolution;
		if (chosen === undefined && resolved.quality !== undefined && !qualityUsed) {
			qualityUsed = true;
			const mapped =
				resolved.quality === "extra-low"
					? 128
					: resolved.quality === "low"
						? 256
						: resolved.quality === "medium"
							? 512
							: 1024;
			chosen = mapped;
			note(`Mapped quality='${resolved.quality}' to octree_resolution=${chosen} for ${model}`);
		} else if (resolved.resolution !== undefined && resolved.quality !== undefined) {
			qualityUsed = true;
		}
		if (chosen !== undefined) {
			const [min, max] = boundsOf(schema, "octree_resolution", 1, 1024);
			const clamped = clamp(Math.round(chosen), min, max);
			if (clamped !== chosen) note(`Clamped resolution=${chosen} to ${clamped} for ${model}`);
			input.octree_resolution = clamped;
		}
	} else if (resolved.resolution !== undefined) {
		note(`Ignored resolution=${resolved.resolution}: ${model} has no resolution control`);
	}

	// ---- Tier / quality (remaining models) ----
	if (rodinV25) {
		let tier: string | undefined;
		if (resolved.tierRaw !== undefined) {
			tier = normalizeRodinTier(resolved.tierRaw);
			if (tier === undefined) note(`Ignored unrecognized tier=${JSON.stringify(resolved.tierRaw)} for ${model}`);
			else if (resolved.quality !== undefined) qualityUsed = true;
		}
		if (tier === undefined && resolved.quality !== undefined && !qualityUsed) {
			qualityUsed = true;
			tier =
				resolved.quality === "extra-low"
					? "Gen-2.5-Extreme-Low"
					: resolved.quality === "low"
						? "Gen-2.5-Low"
						: resolved.quality === "medium"
							? "Gen-2.5-Medium"
							: "Gen-2.5-High";
			note(`Mapped quality='${resolved.quality}' to tier='${tier}' for ${model}`);
		}
		if (tier !== undefined) {
			if (rodinFast && !FAST_RODIN_TIERS[tier]) {
				const capped = "Gen-2.5-Low";
				note(`Capped tier='${tier}' to '${capped}' for ${model}`);
				tier = capped;
			}
			input.tier = tier;
		}
	} else if (rodinV1) {
		if (resolved.tierRaw !== undefined) {
			const tier = normalizeRodinV1Tier(resolved.tierRaw);
			if (tier === undefined) note(`Ignored unrecognized tier=${JSON.stringify(resolved.tierRaw)} for ${model}`);
			else input.tier = tier;
		}
	} else if (rodinV2) {
		if (resolved.tierRaw !== undefined) {
			note(`Ignored tier=${JSON.stringify(resolved.tierRaw)}: ${model} has no tier control`);
		}
	} else if (resolved.tierRaw !== undefined) {
		note(`Ignored tier=${JSON.stringify(resolved.tierRaw)}: ${model} has no tier control`);
	}
	if (resolved.quality !== undefined && !qualityUsed && !rodinV1) {
		// Rodin v1 sets its own quality field above; all others that did not map it drop it cleanly.
		note(`Ignored quality='${resolved.quality}': ${model} does not use quality`);
	}

	// ---- Remesh, steps, guidance, pose, condition mode, bbox, seed, safety ----
	if (resolved.remesh !== undefined) {
		if (has("remesh")) input.remesh = resolved.remesh;
		else if (has("should_remesh")) input.should_remesh = resolved.remesh;
		else note(`Ignored remesh=${resolved.remesh}: ${model} has no remesh control`);
	}

	if (resolved.steps !== undefined) {
		let handled = false;
		if (has("num_inference_steps")) {
			const [min, max] = boundsOf(schema, "num_inference_steps", 1, 50);
			const clamped = clamp(Math.round(resolved.steps), min, max);
			if (clamped !== resolved.steps) note(`Clamped steps=${resolved.steps} to ${clamped} for ${model}`);
			input.num_inference_steps = clamped;
			handled = true;
		} else {
			for (const key in schema.fields) {
				if (!key.endsWith("_sampling_steps")) continue;
				const [min, max] = boundsOf(schema, key, 1, 50);
				const clamped = clamp(Math.round(resolved.steps), min, max);
				if (clamped !== resolved.steps) note(`Clamped steps=${resolved.steps} to ${clamped} for ${model}`);
				input[key] = clamped;
				handled = true;
			}
		}
		if (!handled) note(`Ignored steps=${resolved.steps}: ${model} has no sampling steps control`);
	}

	if (resolved.guidanceScale !== undefined) {
		let handled = false;
		if (has("guidance_scale")) {
			const [min, max] = boundsOf(schema, "guidance_scale", 0, 10);
			const clamped = clamp(resolved.guidanceScale, min, max);
			if (clamped !== resolved.guidanceScale) {
				note(`Clamped guidanceScale=${resolved.guidanceScale} to ${clamped} for ${model}`);
			}
			input.guidance_scale = clamped;
			handled = true;
		} else {
			for (const key of ["ss_guidance_strength", "tex_slat_guidance_strength"]) {
				if (!has(key)) continue;
				const [min, max] = boundsOf(schema, key, 0, 10);
				const clamped = clamp(resolved.guidanceScale, min, max);
				if (clamped !== resolved.guidanceScale) {
					note(`Clamped guidanceScale=${resolved.guidanceScale} to ${clamped} for ${model}`);
				}
				input[key] = clamped;
				handled = true;
			}
		}
		if (!handled) note(`Ignored guidanceScale=${resolved.guidanceScale}: ${model} has no guidance control`);
	}

	if (resolved.pose !== undefined) {
		if (has("pose_mode")) input.pose_mode = resolved.pose;
		else if (has("TAPose")) input.TAPose = resolved.pose !== "";
		else if (resolved.pose !== "") note(`Ignored pose='${resolved.pose}': ${model} has no pose control`);
	}

	if (resolved.conditionMode !== undefined) {
		if (has("condition_mode")) {
			const mode = normalizeConditionMode(resolved.conditionMode, "rodin");
			if (mode) input.condition_mode = mode;
			else note(`Ignored conditionMode=${JSON.stringify(resolved.conditionMode)}: ${model} accepts fuse or concat`);
		} else if (has("multiimage_algo")) {
			const algo = normalizeConditionMode(resolved.conditionMode, "trellis");
			if (algo) input.multiimage_algo = algo;
			else
				note(
					`Ignored conditionMode=${JSON.stringify(resolved.conditionMode)}: ${model} accepts stochastic or multidiffusion`,
				);
		} else {
			note(`Ignored conditionMode=${JSON.stringify(resolved.conditionMode)}: ${model} does not support it`);
		}
	}

	if (resolved.bbox !== undefined) {
		if (has("bbox_condition")) {
			input.bbox_condition = { ...resolved.bbox };
		} else {
			note(`Ignored bbox: ${model} has no bounding box control`);
		}
	}

	if (resolved.seedRaw !== undefined) {
		if (meshyText) {
			note(`Ignored seed: deprecated on ${model}`);
		} else if (has("seed")) {
			const seed = parseSeedOption(resolved.seedRaw);
			if (seed === undefined) note(`Ignored invalid seed=${JSON.stringify(resolved.seedRaw)} for ${model}`);
			else input.seed = seed;
		} else {
			note(`Ignored seed: ${model} has no seed control`);
		}
	}

	if (resolved.safetyChecker !== undefined) {
		if (has("enable_safety_checker")) input.enable_safety_checker = resolved.safetyChecker;
		else note(`Ignored safetyChecker: ${model} has no safety checker control`);
	}

	// ---- Inline rigging (Meshy v6 only) ----
	if (isRigRequested(resolved.rig)) {
		if (!has("enable_rigging")) {
			if (resolved.explicitModel) {
				throw new ToolError(
					`Inline rigging (rig: ...) is only available on fal/meshy/v6 models, not ${model}. Omit model to auto-route, or generate the mesh and call media.mesh.rig(mesh).`,
				);
			}
			note(
				`Ignored rig: ${model} does not support inline rigging; generate the mesh then call media.mesh.rig(mesh)`,
			);
		} else {
			bindInlineRig(input, schema, model, resolved.rig, note);
		}
	} else if (resolved.rig === false && has("enable_rigging")) {
		input.enable_rigging = false;
	}

	// ---- Merge extra / loose pass-through, normalize model quirks, then heal ----
	copyExtraInto(input, resolved.extra);

	// Deprecated fields must never reach the wire, even when the schema still lists them.
	if (removeKeysMatching(input, key => key === "symmetrymode" || key === "symmetry")) {
		note("Ignored symmetry: deprecated on Meshy models and unsupported elsewhere");
	}
	if (removeKeysMatching(input, key => key === "isatpose")) {
		note("Ignored is_a_t_pose: deprecated; use pose instead");
	}
	if (meshyText && removeKeysMatching(input, key => key === "seed")) {
		note(`Ignored seed: deprecated on ${model}`);
	}

	if (has("addons")) convertAddons(input, schema, model, adjustments);
	if (has("bbox_condition")) convertBbox(input, schema, model, adjustments);

	const healed = healAgainstSchema(schema, input);
	for (const adjustment of healed.adjustments) {
		if (!adjustments.includes(adjustment)) adjustments.push(adjustment);
	}
	const out: Record<string, unknown> = { ...healed.input };

	// ---- Post-heal model-specific invariants ----
	if (
		meshy &&
		out.texture_prompt !== undefined &&
		out.texture_prompt !== null &&
		out.texture_image_url !== undefined
	) {
		delete out.texture_image_url;
		note("Kept texture_prompt and dropped texture_image_url (mutually exclusive on Meshy)");
	}
	if (meshy && typeof out.texture_model === "string" && keyOf(out.texture_model) === "meshyn1") {
		if (out.texture_prompt !== undefined && out.texture_prompt !== null) {
			delete out.texture_prompt;
			note("Dropped texture_prompt: incompatible with texture_model='meshy-n1'");
		}
		if (out.enable_pbr === true) {
			out.enable_pbr = false;
			note("Disabled enable_pbr: incompatible with texture_model='meshy-n1'");
		}
		const untextured = meshyImage ? out.should_texture === false : meshyText && out.mode === "preview";
		if (out.topology === "quad" && (out.should_remesh === true || (out.should_remesh === undefined && !untextured))) {
			out.should_remesh = false;
			note("Disabled should_remesh: texture_model='meshy-n1' does not support quad topology");
		}
	}
	if (meshyImage && out.enable_pbr === true && out.should_texture === false) {
		out.enable_pbr = false;
		note(`Ignored pbr=true because textured=false on ${model}`);
	}
	if (meshyText && out.enable_pbr === true && out.mode === "preview") {
		out.enable_pbr = false;
		note(`Ignored pbr=true because the mesh is untextured on ${model}`);
	}
	if (meshyText && out.seed !== undefined) {
		delete out.seed;
		note(`Ignored seed: deprecated on ${model}`);
	}
	if (out.animation_action_id !== undefined && out.animation_action_id !== null) {
		const id = out.animation_action_id;
		if (typeof id !== "number" || !Number.isInteger(id) || id < MIN_ANIMATION_ID || id > MAX_ANIMATION_ID) {
			throw new ToolError(`Animation action ID ${JSON.stringify(id)} is outside the supported range 0–696.`);
		}
	}

	if (samObjects && out.prompt === undefined) {
		out.prompt = null;
		note(`Set prompt=null so SAM-3D segments the whole image instead of using fal's "car" default`);
	}

	if (rodin) {
		if (typeof out.seed === "number" && Number.isFinite(out.seed)) {
			const original = out.seed;
			if (original < 0 || original > RODIN_SEED_MODULUS - 1) {
				const wrapped = ((Math.trunc(original) % RODIN_SEED_MODULUS) + RODIN_SEED_MODULUS) % RODIN_SEED_MODULUS;
				out.seed = wrapped;
				note(`Wrapped seed ${original} mod 65536 to ${wrapped} for ${model}`);
			}
		}
	}

	if (rodinV25) {
		if (out.is_micro === true && out.tier === undefined) {
			out.tier = "Gen-2.5-Extreme-High";
			note(`Selected tier='Gen-2.5-Extreme-High' for is_micro=true on ${model}`);
		}
		if (rodinFast && typeof out.tier === "string" && !FAST_RODIN_TIERS[out.tier]) {
			const capped = "Gen-2.5-Low";
			note(`Capped tier='${out.tier}' to '${capped}' for ${model}`);
			out.tier = capped;
		}
		if (typeof out.quality_mesh_option === "string") {
			const parsed = parseQualityMeshOption(out.quality_mesh_option);
			if (parsed && parsed !== "auto") {
				const tier =
					typeof out.tier === "string"
						? out.tier
						: (effectiveRodinTier(model, resolved) ?? (rodinFast ? "Gen-2.5-Extreme-Low" : "Gen-2.5-High"));
				const label = snapQualityOption(model, tier, parsed.topology, parsed.faces);
				if (label !== out.quality_mesh_option) {
					note(
						`Snapped quality_mesh_option '${out.quality_mesh_option}' to '${label}' for tier=${tier} on ${model}`,
					);
					out.quality_mesh_option = label;
				}
			}
		}
	}

	// Trellis-2 guidance intervals must satisfy end >= start.
	for (const key in out) {
		if (!key.endsWith("_guidance_interval_start")) continue;
		const endKey = `${key.slice(0, -"_start".length)}_end`;
		const startValue = out[key];
		const endValue = out[endKey];
		if (typeof startValue === "number" && typeof endValue === "number" && startValue > endValue) {
			out[key] = endValue;
			out[endKey] = startValue;
			note(`Swapped ${key} and ${endKey} so end >= start`);
		}
	}

	return { input: out, adjustments, fileFields: healed.fileFields };
}

async function runGen(
	params: Record<string, unknown>,
	client: MediaClient,
	cwd: string,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	const { model, resolved } = await resolveGen(params, cwd);
	return runBoundHostedJob(client, model, entry => buildGenInput(entry, model, resolved), {
		outputPath: resolved.outputPath,
		cwd,
		signal,
	});
}

function bindInlineRig(
	input: Record<string, unknown>,
	schema: RootSchema,
	model: string,
	rig: unknown,
	note: (message: string) => void,
): void {
	let config: Record<string, unknown> = {};
	if (rig === true) {
		config = {};
	} else if (typeof rig === "string") {
		config = {};
	} else if (isRecord(rig)) {
		config = rig;
	} else {
		throw new ToolError(
			"rig must be true, false, or an object of rig options { height, fingers, skeleton, animation }.",
		);
	}
	input.enable_rigging = true;

	const heightValue = config.height ?? config.heightMeters ?? config.height_meters ?? config.riggingHeightMeters;
	if (heightValue !== undefined && heightValue !== null) {
		input.rigging_height_meters = parseHeightOption(heightValue);
	}
	const fingersValue = config.fingers ?? config.includeFingers ?? config.include_fingers;
	if (fingersValue !== undefined && fingersValue !== null) {
		input.include_fingers = parseBoolOption(fingersValue, "rig.fingers");
	}
	const skeletonValue = config.skeleton ?? config.skeletonTemplate ?? config.skeleton_template;
	if (skeletonValue !== undefined && skeletonValue !== null) {
		input.skeleton_template = normalizeSkeleton(skeletonValue);
	}

	const rawAnimation = config.animation ?? config.actionId ?? config.animationActionId;
	const rawAnimations = config.animations ?? config.actionIds ?? config.animationActionIds;
	if (rawAnimations !== undefined && rawAnimations !== null) {
		const list = parseAnimationList(rawAnimations);
		if (list.length > 1) {
			throw new ToolError(
				`Inline rigging on ${model} takes one animation ID; call media.mesh.rig(mesh, { animations: [${list.join(", ")}] }) after generating the mesh.`,
			);
		}
	}
	let animationId: number | undefined;
	let animationRequested = false;
	let animationFalse = false;
	if (rawAnimation === true) {
		animationId = DEFAULT_ANIMATION_ID;
		animationRequested = true;
		note(`Mapped rig.animation=true to default action ID ${DEFAULT_ANIMATION_ID}`);
	} else if (rawAnimation === false) {
		animationFalse = true;
	} else if (rawAnimation !== undefined && rawAnimation !== null) {
		animationId = parseAnimationId(rawAnimation, "rig.animation");
		animationRequested = true;
	}
	if (animationId === undefined && rawAnimations !== undefined && rawAnimations !== null) {
		const list = parseAnimationList(rawAnimations);
		const first = list[0];
		if (first !== undefined) {
			animationId = first;
			animationRequested = true;
		}
	}
	if (animationRequested && animationId !== undefined) {
		input.enable_animation = true;
		input.animation_action_id = animationId;
	} else if (animationFalse && Object.hasOwn(schema.fields, "enable_animation")) {
		input.enable_animation = false;
	}
}

/* ------------------------------------------------------------------------------------------------
 * retexture
 * ---------------------------------------------------------------------------------------------- */

async function resolveRetexture(params: Record<string, unknown>): Promise<{
	model: string;
	resolved: RetextureResolved;
}> {
	const raw: Record<string, unknown> = { ...params };
	let meshPos: unknown;
	let imagePos: unknown;
	if (Array.isArray(raw.args)) {
		meshPos = raw.args[0];
		imagePos = raw.args[1];
	}
	if (raw.input !== undefined) {
		const positional = raw.input;
		if (Array.isArray(positional)) {
			meshPos ??= positional[0];
			imagePos ??= positional[1];
		} else if (isFileRefLike(positional) || typeof positional === "string") {
			meshPos ??= positional;
		} else if (isRecord(positional)) {
			for (const key in positional) {
				if (raw[key] === undefined) raw[key] = positional[key];
			}
		}
		delete raw.input;
	}
	delete raw.args;
	const outputPath = mediaOutputOption(params);
	const { options, loose } = canonicalizeRecord(raw);
	const extra = collectExtra(params.extra, loose);
	const adjustments: string[] = [];

	let mesh = unwrapFileInput(options.mesh ?? meshPos);
	if (mesh === undefined) {
		throw new ToolError("media.mesh.retexture needs an existing mesh (mesh) and a reference image (image).");
	}
	let image = unwrapFileInput(options.image ?? imagePos);
	if (image === undefined) {
		throw new ToolError("media.mesh.retexture needs a reference image (image).");
	}
	// If both were passed positionally as a tuple but image came through options.image, it is already read above.
	mesh = mesh.trim();
	image = image.trim();
	if (mesh === "" || image === "") {
		throw new ToolError("media.mesh.retexture needs an existing mesh (mesh) and a reference image (image).");
	}
	assertMeshInput(mesh, "retexture");

	const explicitModel = readModelOption(options.model);
	const model = explicitModel ?? RETEXTURE;

	const textureSize =
		options.textureSize !== undefined && options.textureSize !== null && options.textureSize !== ""
			? parsePixelSizeOption(options.textureSize, "textureSize")
			: undefined;
	const resolution =
		options.resolution !== undefined && options.resolution !== null && options.resolution !== ""
			? parsePixelSizeOption(options.resolution, "resolution")
			: undefined;
	const steps =
		options.steps !== undefined && options.steps !== null && options.steps !== ""
			? parseNumberOption(options.steps, "steps")
			: undefined;
	const guidanceScale =
		options.guidanceScale !== undefined && options.guidanceScale !== null && options.guidanceScale !== ""
			? parseNumberOption(options.guidanceScale, "guidanceScale")
			: undefined;
	const safetyChecker =
		options.safetyChecker !== undefined && options.safetyChecker !== null && options.safetyChecker !== ""
			? parseBoolOption(options.safetyChecker, "safetyChecker")
			: undefined;
	let quality: QualityLevel | undefined;
	if (options.quality !== undefined && options.quality !== null && options.quality !== "") {
		quality = normalizeQualityLevel(options.quality);
		if (quality === undefined) {
			adjustments.push(`Ignored quality=${JSON.stringify(options.quality)}: accepted: extra-low, low, medium, high`);
		}
	}

	const resolved: RetextureResolved = {
		mesh,
		image,
		explicitModel: Boolean(explicitModel),
		outputPath: outputPath ?? (typeof options.outputPath === "string" ? options.outputPath : undefined),
		textureSize,
		resolution,
		quality,
		steps,
		guidanceScale,
		seedRaw: options.seed,
		safetyChecker,
		extra,
		adjustments,
	};
	return { model, resolved };
}

function buildRetextureInput(entry: ModelSchemaEntry, model: string, resolved: RetextureResolved): HealResult {
	const schema = entry.parsed;
	const adjustments = [...resolved.adjustments];
	const note = (message: string): void => {
		if (!adjustments.includes(message)) adjustments.push(message);
	};
	const has = (name: string): boolean => Object.hasOwn(schema.fields, name);
	const input: Record<string, unknown> = {};

	if (!has("mesh_url") && !has("model_url")) {
		throw new ToolError(`${model} is not a retexture model; use media.mesh.retexture with ${RETEXTURE}.`);
	}
	if (has("mesh_url")) input.mesh_url = resolved.mesh;
	else input.model_url = resolved.mesh;
	if (has("image_url")) input.image_url = resolved.image;
	else throw new ToolError(`${model} does not take a reference image for retexturing.`);

	if (has("texture_size") && resolved.textureSize !== undefined) {
		const allowed = numericEnumOf(schema, "texture_size");
		const values = allowed.length > 0 ? allowed : [1024, 2048, 4096];
		const snapped = snapNearest(resolved.textureSize, values, "up");
		if (snapped !== resolved.textureSize) {
			note(`Snapped textureSize=${resolved.textureSize} to ${snapped} for ${model}`);
		}
		input.texture_size = snapped;
	}

	let qualityUsed = false;
	if (has("resolution")) {
		const allowed = numericEnumOf(schema, "resolution");
		const values = allowed.length > 0 ? allowed : [512, 1024];
		let chosen = resolved.resolution;
		if (chosen === undefined && resolved.quality !== undefined) {
			qualityUsed = true;
			const mapped = resolved.quality === "extra-low" || resolved.quality === "low" ? 512 : 1024;
			chosen = snapNearest(mapped, values, "down");
			note(`Mapped quality='${resolved.quality}' to resolution=${chosen} for ${model}`);
		}
		if (chosen !== undefined) {
			const snapped = snapNearest(chosen, values, "up");
			if (snapped !== chosen) note(`Snapped resolution=${chosen} to ${snapped} for ${model}`);
			input.resolution = snapped;
		}
	}
	if (resolved.quality !== undefined && !qualityUsed) {
		note(`Ignored quality='${resolved.quality}': ${model} does not use quality`);
	}

	if (resolved.steps !== undefined) {
		let handled = false;
		for (const key in schema.fields) {
			if (!key.endsWith("_sampling_steps")) continue;
			const [min, max] = boundsOf(schema, key, 1, 50);
			const clamped = clamp(Math.round(resolved.steps), min, max);
			if (clamped !== resolved.steps) note(`Clamped steps=${resolved.steps} to ${clamped} for ${model}`);
			input[key] = clamped;
			handled = true;
		}
		if (!handled) note(`Ignored steps=${resolved.steps}: ${model} has no sampling steps control`);
	}

	if (resolved.guidanceScale !== undefined) {
		let handled = false;
		for (const key of ["tex_slat_guidance_strength", "ss_guidance_strength"]) {
			if (!has(key)) continue;
			const [min, max] = boundsOf(schema, key, 0, 10);
			const clamped = clamp(resolved.guidanceScale, min, max);
			if (clamped !== resolved.guidanceScale) {
				note(`Clamped guidanceScale=${resolved.guidanceScale} to ${clamped} for ${model}`);
			}
			input[key] = clamped;
			handled = true;
			break;
		}
		if (!handled) note(`Ignored guidanceScale=${resolved.guidanceScale}: ${model} has no guidance control`);
	}

	if (resolved.seedRaw !== undefined) {
		if (has("seed")) {
			const seed = parseSeedOption(resolved.seedRaw);
			if (seed === undefined) note(`Ignored invalid seed=${JSON.stringify(resolved.seedRaw)} for ${model}`);
			else input.seed = seed;
		} else {
			note(`Ignored seed: ${model} has no seed control`);
		}
	}
	if (resolved.safetyChecker !== undefined) {
		if (has("enable_safety_checker")) input.enable_safety_checker = resolved.safetyChecker;
		else note(`Ignored safetyChecker: ${model} has no safety checker control`);
	}

	copyExtraInto(input, resolved.extra);
	if (removeKeysMatching(input, key => key === "symmetrymode" || key === "symmetry")) {
		note("Ignored symmetry: deprecated and unsupported");
	}
	if (removeKeysMatching(input, key => key === "isatpose")) {
		note("Ignored is_a_t_pose: deprecated; use pose instead");
	}

	const healed = healAgainstSchema(schema, input);
	for (const adjustment of healed.adjustments) {
		if (!adjustments.includes(adjustment)) adjustments.push(adjustment);
	}
	const out: Record<string, unknown> = { ...healed.input };
	for (const key in out) {
		if (!key.endsWith("_guidance_interval_start")) continue;
		const endKey = `${key.slice(0, -"_start".length)}_end`;
		const startValue = out[key];
		const endValue = out[endKey];
		if (typeof startValue === "number" && typeof endValue === "number" && startValue > endValue) {
			out[key] = endValue;
			out[endKey] = startValue;
			note(`Swapped ${key} and ${endKey} so end >= start`);
		}
	}
	return { input: out, adjustments, fileFields: healed.fileFields };
}

async function runRetexture(
	params: Record<string, unknown>,
	client: MediaClient,
	cwd: string,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	const { model, resolved } = await resolveRetexture(params);
	return runBoundHostedJob(client, model, entry => buildRetextureInput(entry, model, resolved), {
		outputPath: resolved.outputPath,
		cwd,
		signal,
	});
}

/* ------------------------------------------------------------------------------------------------
 * rig
 * ---------------------------------------------------------------------------------------------- */

function parseAnimationId(value: unknown, label: string): number {
	let number: number;
	if (typeof value === "number" && Number.isFinite(value)) {
		number = value;
	} else if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
		number = Number(value.trim());
	} else if (typeof value === "boolean") {
		throw new ToolError(`${label} must be an animation ID between 0 and 696.`);
	} else {
		throw new ToolError(`${label} must be an animation ID between 0 and 696 (got ${JSON.stringify(value)}).`);
	}
	if (!Number.isInteger(number) || number < MIN_ANIMATION_ID || number > MAX_ANIMATION_ID) {
		throw new ToolError(
			`Animation action ID ${JSON.stringify(value)} is outside the supported range 0–696. Pass a valid Meshy animation preset ID.`,
		);
	}
	return number;
}

function parseAnimationList(value: unknown): number[] {
	if (Array.isArray(value)) {
		return value.map(item => parseAnimationId(item, "animations"));
	}
	if (typeof value === "string" && value.includes(",")) {
		return value
			.split(",")
			.map(part => part.trim())
			.filter(part => part !== "")
			.map(part => parseAnimationId(part, "animations"));
	}
	if (typeof value === "number" || typeof value === "string") {
		return [parseAnimationId(value, "animations")];
	}
	throw new ToolError("animations must be an array of Meshy animation IDs (0–696).");
}

async function resolveRig(params: Record<string, unknown>): Promise<{
	model: string;
	resolved: RigResolved;
}> {
	const raw: Record<string, unknown> = { ...params };
	let meshPos: unknown;
	if (Array.isArray(raw.args)) meshPos = raw.args[0];
	if (raw.input !== undefined) {
		const positional = raw.input;
		if (isFileRefLike(positional) || typeof positional === "string") {
			meshPos ??= positional;
		} else if (isRecord(positional)) {
			for (const key in positional) {
				if (raw[key] === undefined) raw[key] = positional[key];
			}
		}
		delete raw.input;
	}
	delete raw.args;
	const outputPath = mediaOutputOption(params);
	const { options, loose } = canonicalizeRecord(raw);
	const extra = collectExtra(params.extra, loose);
	const adjustments: string[] = [];

	const mesh = unwrapFileInput(options.mesh ?? meshPos)?.trim();
	if (!mesh) {
		throw new ToolError("media.mesh.rig needs a humanoid GLB mesh (mesh).");
	}
	assertMeshInput(mesh, "rig");

	const explicitModel = readModelOption(options.model);
	const height =
		options.height !== undefined && options.height !== null && options.height !== ""
			? parseHeightOption(options.height)
			: undefined;
	const fingers =
		options.fingers !== undefined && options.fingers !== null && options.fingers !== ""
			? parseBoolOption(options.fingers, "fingers")
			: undefined;
	const skeleton =
		options.skeleton !== undefined && options.skeleton !== null && options.skeleton !== ""
			? normalizeSkeleton(options.skeleton)
			: undefined;
	const safetyChecker =
		options.safetyChecker !== undefined && options.safetyChecker !== null && options.safetyChecker !== ""
			? parseBoolOption(options.safetyChecker, "safetyChecker")
			: undefined;

	const rawIds: number[] = [];
	let animationExplicitFalse = false;
	const animation = options.animation;
	if (animation !== undefined && animation !== null && animation !== "") {
		if (animation === true) {
			rawIds.push(DEFAULT_ANIMATION_ID);
			adjustments.push(`Mapped animation=true to default action ID ${DEFAULT_ANIMATION_ID}`);
		} else if (animation === false || (typeof animation === "string" && isFalseLike(animation))) {
			animationExplicitFalse = true;
		} else if (Array.isArray(animation)) {
			for (const item of animation) rawIds.push(parseAnimationId(item, "animation"));
		} else {
			rawIds.push(parseAnimationId(animation, "animation"));
		}
	}
	const animations = options.animations;
	if (animations !== undefined && animations !== null && animations !== "") {
		if (Array.isArray(animations) && animations.length === 0) {
			// Explicit empty list: no animations.
		} else {
			for (const id of parseAnimationList(animations)) rawIds.push(id);
		}
	}
	if (
		options.animation !== undefined &&
		options.animations !== undefined &&
		options.animation !== false &&
		!(typeof options.animation === "string" && isFalseLike(options.animation))
	) {
		adjustments.push("Combined animation and animations");
	}
	const uniqueIds: number[] = [];
	for (const id of rawIds) if (!uniqueIds.includes(id)) uniqueIds.push(id);
	if (uniqueIds.length < rawIds.length) {
		adjustments.push(`Deduplicated animation IDs: [${rawIds.join(", ")}] → [${uniqueIds.join(", ")}]`);
	}
	let animationIds = uniqueIds;
	if (animationIds.length > MAX_ANIMATIONS) {
		const kept = animationIds.slice(0, MAX_ANIMATIONS);
		adjustments.push(`Capped animation IDs to ${MAX_ANIMATIONS} (kept ${kept.join(", ")})`);
		animationIds = kept;
	}

	let explicit = false;
	let model: string;
	if (explicitModel) {
		explicit = true;
		model = explicitModel;
	} else if (animationIds.length >= 2) {
		model = RIGGING_MULTI;
		adjustments.push(`Selected ${RIGGING_MULTI} for ${animationIds.length} animations`);
	} else {
		model = RIGGING;
	}
	if (explicit && model === RIGGING && animationIds.length > 1) {
		throw new ToolError(
			`${RIGGING} supports one animation ID; omit model to auto-select ${RIGGING_MULTI} for ${animationIds.length} animations, or pass a single animation.`,
		);
	}
	if (explicit && model === RIGGING_MULTI && animationIds.length === 0) {
		throw new ToolError(`${RIGGING_MULTI} needs at least one animation ID (0–696).`);
	}

	const resolved: RigResolved = {
		mesh,
		explicitModel: explicit,
		outputPath: outputPath ?? (typeof options.outputPath === "string" ? options.outputPath : undefined),
		height,
		fingers,
		skeleton,
		animationIds,
		animationExplicitFalse,
		safetyChecker,
		extra,
		adjustments,
	};
	return { model, resolved };
}

function buildRigInput(entry: ModelSchemaEntry, model: string, resolved: RigResolved): HealResult {
	const schema = entry.parsed;
	const adjustments = [...resolved.adjustments];
	const note = (message: string): void => {
		if (!adjustments.includes(message)) adjustments.push(message);
	};
	const has = (name: string): boolean => Object.hasOwn(schema.fields, name);
	const input: Record<string, unknown> = {};

	if (!has("model_url")) {
		throw new ToolError(`${model} is not a rigging model; use media.mesh.rig with ${RIGGING} or ${RIGGING_MULTI}.`);
	}
	input.model_url = resolved.mesh;
	if (resolved.height !== undefined) {
		if (has("height_meters")) input.height_meters = resolved.height;
		else note(`Ignored height: ${model} has no height_meters control`);
	}
	if (resolved.fingers !== undefined) {
		if (has("include_fingers")) input.include_fingers = resolved.fingers;
		else note(`Ignored fingers: ${model} has no include_fingers control`);
	}
	if (resolved.skeleton !== undefined) {
		if (has("skeleton_template")) input.skeleton_template = resolved.skeleton;
		else note(`Ignored skeleton: ${model} has no skeleton_template control`);
	}
	if (resolved.safetyChecker !== undefined) {
		if (has("enable_safety_checker")) input.enable_safety_checker = resolved.safetyChecker;
		else note(`Ignored safetyChecker: ${model} has no safety checker control`);
	}

	const ids = resolved.animationIds;
	if (has("animation_action_ids")) {
		if (ids.length === 0) {
			throw new ToolError(`${model} needs at least one animation ID (0–696).`);
		}
		input.animation_action_ids = [...ids];
	} else if (has("animation_action_id")) {
		if (ids.length === 1) {
			if (has("enable_animation")) input.enable_animation = true;
			input.animation_action_id = ids[0];
		} else if (ids.length > 1) {
			throw new ToolError(`${model} supports one animation ID; use ${RIGGING_MULTI} for multiple animations.`);
		} else if (resolved.animationExplicitFalse && has("enable_animation")) {
			input.enable_animation = false;
		}
	} else if (ids.length > 0) {
		note(`Ignored animation: ${model} has no animation control`);
	}

	copyExtraInto(input, resolved.extra);
	if (removeKeysMatching(input, key => key === "symmetrymode" || key === "symmetry")) {
		note("Ignored symmetry: deprecated and unsupported");
	}

	const healed = healAgainstSchema(schema, input);
	for (const adjustment of healed.adjustments) {
		if (!adjustments.includes(adjustment)) adjustments.push(adjustment);
	}
	const out: Record<string, unknown> = { ...healed.input };

	if (out.animation_action_id !== undefined && out.animation_action_id !== null) {
		const id = out.animation_action_id;
		if (typeof id !== "number" || !Number.isInteger(id) || id < MIN_ANIMATION_ID || id > MAX_ANIMATION_ID) {
			throw new ToolError(
				`Animation action ID ${JSON.stringify(id)} is outside the supported range 0–696. Pass a valid Meshy animation preset ID.`,
			);
		}
	}
	if (Array.isArray(out.animation_action_ids)) {
		let idsOut = out.animation_action_ids;
		for (const id of idsOut) {
			if (typeof id !== "number" || !Number.isInteger(id) || id < MIN_ANIMATION_ID || id > MAX_ANIMATION_ID) {
				throw new ToolError(
					`Animation action ID ${JSON.stringify(id)} is outside the supported range 0–696. Pass valid Meshy animation preset IDs.`,
				);
			}
		}
		if (idsOut.length === 0) {
			throw new ToolError(`${model} needs at least one animation ID (0–696).`);
		}
		if (idsOut.length > MAX_ANIMATIONS) {
			idsOut = idsOut.slice(0, MAX_ANIMATIONS);
			note(`Capped animation IDs to ${MAX_ANIMATIONS}`);
			out.animation_action_ids = idsOut;
		}
	}
	return { input: out, adjustments, fileFields: healed.fileFields };
}

async function runRig(
	params: Record<string, unknown>,
	client: MediaClient,
	cwd: string,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	const { model, resolved } = await resolveRig(params);
	return runBoundHostedJob(client, model, entry => buildRigInput(entry, model, resolved), {
		outputPath: resolved.outputPath,
		cwd,
		signal,
	});
}

/* ------------------------------------------------------------------------------------------------
 * motion
 * ---------------------------------------------------------------------------------------------- */

async function resolveMotion(params: Record<string, unknown>): Promise<{
	model: string;
	resolved: MotionResolved;
}> {
	const raw: Record<string, unknown> = { ...params };
	let promptPos: string | undefined;
	if (Array.isArray(raw.args) && raw.args.length > 0 && typeof raw.args[0] === "string") {
		promptPos = raw.args[0];
	}
	if (raw.input !== undefined) {
		const positional = raw.input;
		if (typeof positional === "string") {
			promptPos ??= positional;
		} else if (typeof positional === "number" || typeof positional === "boolean") {
			promptPos ??= String(positional);
		} else if (isRecord(positional)) {
			for (const key in positional) {
				if (raw[key] === undefined) raw[key] = positional[key];
			}
		}
		delete raw.input;
	}
	delete raw.args;
	const outputPath = mediaOutputOption(params);
	const { options, loose } = canonicalizeRecord(raw);
	const extra = collectExtra(params.extra, loose);
	const adjustments: string[] = [];
	const resolvedOutputPath =
		outputPath ??
		(typeof options.outputPath === "string" && options.outputPath !== "" ? options.outputPath : undefined);

	const promptOption = readTextOption(options.prompt, "prompt");
	const prompt = promptOption !== undefined && promptOption.trim() !== "" ? promptOption : promptPos;
	if (!prompt || prompt.trim() === "") {
		throw new ToolError("media.mesh.motion needs a text prompt describing the motion.");
	}

	const explicitModel = readModelOption(options.model);
	const fastOption =
		options.fast !== undefined && options.fast !== null && options.fast !== ""
			? parseBoolOption(options.fast, "fast")
			: undefined;
	const tierRaw =
		options.tier !== undefined && options.tier !== null && options.tier !== ""
			? typeof options.tier === "string"
				? options.tier
				: String(options.tier)
			: undefined;
	const tierFast = tierRaw !== undefined && keyOf(tierRaw) === "fast";
	const fast = fastOption === true || tierFast;

	let model: string;
	if (explicitModel) {
		model = explicitModel;
	} else if (fast) {
		model = MOTION_FAST;
		adjustments.push(`Selected ${MOTION_FAST} for ${fastOption === true ? "fast=true" : "tier='fast'"}`);
	} else {
		model = MOTION;
	}

	let format: MotionFormat | undefined;
	if (options.format !== undefined && options.format !== null && options.format !== "") {
		format = normalizeMotionFormat(options.format);
	}
	if (format === undefined) format = motionFormatFromOutputPath(resolvedOutputPath);

	let durationSeconds: number | undefined;
	if (options.duration !== undefined && options.duration !== null && options.duration !== "") {
		const rawDuration = parseDurationOption(options.duration);
		const clamped = clamp(rawDuration, 0.5, 12);
		if (clamped !== rawDuration) {
			adjustments.push(`Clamped duration=${rawDuration}s to ${clamped}s for ${model}`);
		}
		durationSeconds = clamped;
	}
	const guidanceScale =
		options.guidanceScale !== undefined && options.guidanceScale !== null && options.guidanceScale !== ""
			? parseNumberOption(options.guidanceScale, "guidanceScale")
			: undefined;
	const safetyChecker =
		options.safetyChecker !== undefined && options.safetyChecker !== null && options.safetyChecker !== ""
			? parseBoolOption(options.safetyChecker, "safetyChecker")
			: undefined;

	const resolved: MotionResolved = {
		prompt,
		explicitModel: Boolean(explicitModel),
		outputPath: resolvedOutputPath,
		format,
		durationSeconds,
		guidanceScale,
		seedRaw: options.seed,
		safetyChecker,
		tierRaw,
		tierConsumed: tierFast,
		extra,
		adjustments,
	};
	return { model, resolved };
}

function buildMotionInput(entry: ModelSchemaEntry, model: string, resolved: MotionResolved): HealResult {
	const schema = entry.parsed;
	const adjustments = [...resolved.adjustments];
	const note = (message: string): void => {
		if (!adjustments.includes(message)) adjustments.push(message);
	};
	const has = (name: string): boolean => Object.hasOwn(schema.fields, name);
	const input: Record<string, unknown> = {};

	if (!has("prompt")) {
		throw new ToolError(`${model} is not a motion model; use media.mesh.motion with ${MOTION} or ${MOTION_FAST}.`);
	}
	input.prompt = resolved.prompt;

	if (resolved.format !== undefined) {
		if (has("output_format")) input.output_format = resolved.format;
		else note(`Ignored format='${resolved.format}': ${model} has no output_format control`);
	}
	if (resolved.durationSeconds !== undefined) {
		if (has("duration")) input.duration = resolved.durationSeconds;
		else note(`Ignored duration: ${model} has no duration control`);
	}
	if (resolved.guidanceScale !== undefined) {
		if (has("guidance_scale")) {
			const [min, max] = boundsOf(schema, "guidance_scale", 1, 10);
			const clamped = clamp(resolved.guidanceScale, min, max);
			if (clamped !== resolved.guidanceScale) {
				note(`Clamped guidanceScale=${resolved.guidanceScale} to ${clamped} for ${model}`);
			}
			input.guidance_scale = clamped;
		} else {
			note(`Ignored guidanceScale: ${model} has no guidance control`);
		}
	}
	if (resolved.seedRaw !== undefined) {
		if (has("seed")) {
			const seed = parseSeedOption(resolved.seedRaw);
			if (seed === undefined) note(`Ignored invalid seed=${JSON.stringify(resolved.seedRaw)} for ${model}`);
			else input.seed = seed;
		} else {
			note(`Ignored seed: ${model} has no seed control`);
		}
	}
	if (resolved.safetyChecker !== undefined) {
		if (has("enable_safety_checker")) input.enable_safety_checker = resolved.safetyChecker;
		else note(`Ignored safetyChecker: ${model} has no safety checker control`);
	}
	if (resolved.tierRaw !== undefined && !resolved.tierConsumed) {
		note(`Ignored tier=${JSON.stringify(resolved.tierRaw)}: ${model} has no tier control`);
	}

	copyExtraInto(input, resolved.extra);

	const healed = healAgainstSchema(schema, input);
	for (const adjustment of healed.adjustments) {
		if (!adjustments.includes(adjustment)) adjustments.push(adjustment);
	}
	return { input: { ...healed.input }, adjustments, fileFields: healed.fileFields };
}

async function writeMotionJson(
	outcome: MediaActionOutcome,
	outputPath: string | undefined,
	cwd: string,
): Promise<MediaActionOutcome> {
	const details = outcome.details;
	if (!details) return outcome;
	const fallback = details.result;
	const raw = details.raw !== undefined ? details.raw : fallback;
	if (raw === undefined) {
		return outcome;
	}
	const nextDetails: MediaActionDetails = { ...details, raw, files: [...details.files] };
	if (outputPath === undefined) {
		return { ...outcome, details: nextDetails };
	}
	const existingJson = nextDetails.files.find(file => path.extname(file.path).toLowerCase() === ".json");
	if (existingJson) {
		return { ...outcome, details: nextDetails };
	}
	const destination = await mediaDestination(outputPath, cwd, "motion");
	const filePath = await destination("motion", 0, ".json");
	const text = JSON.stringify(raw, null, 2);
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, text, "utf8");
	nextDetails.files.push({
		path: filePath,
		size: Buffer.byteLength(text),
		contentType: "application/json",
		field: "motion",
	});
	const displayPath = formatPathRelativeToCwd(filePath, cwd);
	const content = [...outcome.content];
	const first = content[0];
	const line = `Saved motion JSON: ${displayPath}`;
	if (first && first.type === "text") {
		content[0] = { ...first, text: `${first.text}\n${line}` };
	} else {
		content.unshift({ type: "text", text: line });
	}
	return { ...outcome, content, details: nextDetails };
}

async function runMotion(
	params: Record<string, unknown>,
	client: MediaClient,
	cwd: string,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	const { model, resolved } = await resolveMotion(params);
	const outcome = await runBoundHostedJob(client, model, entry => buildMotionInput(entry, model, resolved), {
		outputPath: resolved.outputPath,
		cwd,
		signal,
	});
	if (resolved.format === "dict") {
		return writeMotionJson(outcome, resolved.outputPath, cwd);
	}
	return outcome;
}

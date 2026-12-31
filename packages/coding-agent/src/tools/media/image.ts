/**
 * `media.image`: generate, edit, and transform images through pi's role-based image providers or any
 * hosted fal image model, healing canonical options onto each model's JSON Schema.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { isRecord, parseImageMetadata, readImageMetadata } from "@oh-my-pi/pi-utils";
import { MediaClient, type MediaJobClient } from "../../stencil/media-client";
import { inlineImages } from "../media-files";
import { assemblePrompt, generateImageMedia, type ImageInput, type ImageParams } from "../media-image";
import { resolveReadPath } from "../path-utils";
import { throwIfAborted, ToolError } from "../tool-errors";
import { type HealResult, leaves, type RootSchema, type SchemaNode } from "./heal";
import { runBoundHostedJob } from "./job-runner";
import { resolveMediaRoute, roleProviders, roleRoutes } from "./role-routing";
import { getModelSchema, type ModelSchemaEntry } from "./schema-cache";
import { bindForm, type FieldBinding, type FormBinder } from "./schema-fit";
import {
	formatAdjustmentsLine,
	mediaOutputOption,
	normalizeHostedModelId,
	type MediaActionDetails,
	type MediaActionOutcome,
	type MediaAvailability,
	type MediaContext,
	type MediaFile,
	type MediaInput,
} from "./types";

/** Every `media.image` action, in help order. */
export const MEDIA_IMAGE_ACTIONS = [
	"gen",
	"edit",
	"removeBg",
	"upscale",
	"inpaint",
	"erase",
	"outpaint",
	"vectorize",
] as const;

/** One `media.image` action name. */
export type MediaImageAction = (typeof MEDIA_IMAGE_ACTIONS)[number];

const DEFAULT_GEN_MODEL = "fal/flux-2-pro";
const DEFAULT_EDIT_MODEL = "fal/flux-2-pro/edit";
const DEFAULT_REMOVEBG_MODEL = "fal/bria/background/remove";
const DEFAULT_REMOVEBG_MASK_MODEL = "fal/birefnet/v2";
const DEFAULT_UPSCALE_CRISP_MODEL = "fal/recraft/upscale/crisp";
const DEFAULT_UPSCALE_CREATIVE_MODEL = "fal/recraft/upscale/creative";
const DEFAULT_UPSCALE_CLARITY_MODEL = "fal/clarity-upscaler";
const DEFAULT_UPSCALE_SEEDVR_MODEL = "fal/seedvr/upscale/image";
const DEFAULT_UPSCALE_SEEDVR_SEAMLESS_MODEL = "fal/seedvr/upscale/image/seamless";
const DEFAULT_INPAINT_MODEL = "fal/flux-pro/v1/fill";
const DEFAULT_ERASE_MASK_MODEL = "fal/bria/eraser";
const DEFAULT_ERASE_MASK_DILATE_MODEL = "fal/flux-pro/v1/erase";
const DEFAULT_ERASE_PROMPT_MODEL = "fal/object-removal";
const DEFAULT_ERASE_BOXES_MODEL = "fal/object-removal/bbox";
const DEFAULT_OUTPAINT_EXPAND_MODEL = "fal/flux-2-pro/outpaint";
const DEFAULT_OUTPAINT_ZOOM_MODEL = "fal/image-apps-v2/outpaint";
const DEFAULT_OUTPAINT_REFRAME_MODEL = "fal/ideogram/v3/reframe";
const DEFAULT_OUTPAINT_PROMPT_MODEL = "fal/bria/expand";
const DEFAULT_VECTORIZE_MODEL = "fal/recraft/vectorize";

const MAX_ROLE_IMAGE_BYTES = 35 * 1024 * 1024;
const MIME_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/jpg": ".jpg",
	"image/webp": ".webp",
	"image/gif": ".gif",
};

const PROMPT_PATHS = [
	"prompt",
	"scene_description",
	"instruction",
	"text_prompt",
	"text_input",
	"additional_prompt",
] as const;
const ERASE_PROMPT_PATHS = ["object_to_remove", "prompt", "object"] as const;
const SINGLE_IMAGE_FIELDS = ["image_url", "input_image_url", "reference_image_url", "ref_image_url"] as const;
const LIST_IMAGE_FIELDS = ["image_urls", "input_image_urls", "reference_image_urls"] as const;
const MASK_FIELDS = ["mask_url", "mask_image_url"] as const;
const FORMAT_FIELDS = ["output_format", "format", "image_format"] as const;
const COUNT_FIELDS = ["num_images", "num_samples", "num_results", "num_images_per_size", "max_images"] as const;

type RawParams = Record<string, unknown>;
type ImageRef = MediaInput | { data: string; mimeType: string };
type Note = (message: string) => void;

interface ExpandSpec {
	top?: number;
	right?: number;
	bottom?: number;
	left?: number;
}

interface ImageRequest {
	action: MediaImageAction;
	prompt?: string;
	negativePrompt?: string;
	images: ImageRef[];
	references: ImageRef[];
	mask?: ImageRef;
	boxes?: Array<Record<string, unknown>>;
	aspectRatio?: string;
	resolution?: string;
	size?: string;
	count?: number;
	outputFormat?: string;
	seed?: number;
	guidanceScale?: number;
	steps?: number;
	strength?: number;
	scale?: number;
	targetResolution?: string;
	mode?: "crisp" | "creative";
	seamless?: boolean;
	creativity?: number;
	resemblance?: number;
	detail?: number;
	face?: boolean;
	outputMask?: boolean;
	refineForeground?: boolean;
	cropToBbox?: boolean;
	maskExpansion?: number;
	preserveAlpha?: boolean;
	expand?: ExpandSpec;
	zoomOut?: number;
	legacyAction?: string;
	scene?: string;
	composition?: string;
	lighting?: string;
	inImageText?: string;
	changes?: string[];
	style?: string;
	model?: string;
	outputPath?: string;
	silent: boolean;
	extra?: RawParams;
	adjustments: string[];
}

interface ImageDims {
	width: number;
	height: number;
}

interface ImageSlot {
	name: string;
	kind: "single" | "list";
	required: boolean;
}

interface ImageSlotPlan {
	primary?: ImageSlot;
	secondary?: ImageSlot;
}

interface MaterializedRequest {
	request: ImageRequest;
	cleanup: () => Promise<void>;
}

const KNOWN_OPTION_KEYS = new Set([
	"action",
	"prompt",
	"subject",
	"instruction",
	"scene_description",
	"text_prompt",
	"text_input",
	"additional_prompt",
	"text",
	"object_to_remove",
	"object",
	"negativePrompt",
	"negative_prompt",
	"neg",
	"negative",
	"image",
	"images",
	"img",
	"imgs",
	"input",
	"inputImage",
	"input_image",
	"inputImages",
	"input_images",
	"image_url",
	"image_urls",
	"input_image_url",
	"input_image_urls",
	"references",
	"refs",
	"referenceImages",
	"reference_images",
	"reference_image_urls",
	"reference_image_url",
	"ref_image_url",
	"mask",
	"mask_image",
	"maskImage",
	"mask_url",
	"boxes",
	"box_prompts",
	"boxPrompts",
	"aspectRatio",
	"aspect_ratio",
	"aspect",
	"ratio",
	"ar",
	"resolution",
	"res",
	"qualityTier",
	"quality_tier",
	"size",
	"imageSize",
	"image_size",
	"dimensions",
	"dims",
	"count",
	"n",
	"numImages",
	"num_images",
	"samples",
	"outputFormat",
	"output_format",
	"format",
	"mime",
	"seed",
	"guidanceScale",
	"guidance_scale",
	"cfg",
	"guidance",
	"steps",
	"numInferenceSteps",
	"num_inference_steps",
	"inferenceSteps",
	"inference_steps",
	"strength",
	"noise_strength",
	"scale",
	"factor",
	"upscaleFactor",
	"upscale_factor",
	"targetResolution",
	"target_resolution",
	"mode",
	"seamless",
	"creativity",
	"noise_scale",
	"resemblance",
	"detail",
	"face",
	"outputMask",
	"output_mask",
	"refineForeground",
	"refine_foreground",
	"cropToBbox",
	"crop_to_bbox",
	"maskExpansion",
	"mask_expansion",
	"dilate",
	"dilatePixels",
	"dilate_pixels",
	"preserveAlpha",
	"preserve_alpha",
	"expand",
	"top",
	"right",
	"bottom",
	"left",
	"zoomOut",
	"zoom_out",
	"zoom_out_percentage",
	"zoomOutPercentage",
	"style",
	"scene",
	"composition",
	"lighting",
	"changes",
	"model",
	"outputPath",
	"output_path",
	"out",
	"output",
	"saveTo",
	"save_to",
	"path",
	"silent",
	"extra",
]);

function firstDefined(...values: unknown[]): unknown {
	for (const value of values) {
		if (value !== undefined && value !== null) return value;
	}
	return undefined;
}

function stringOption(value: unknown, label: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	throw new ToolError(`${label} must be a string.`);
}

function numberOption(
	value: unknown,
	label: string,
	note: Note,
	opts: { scaleSuffix?: boolean } = {},
): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const cleaned = (opts.scaleSuffix ? value.replace(/\s*[xX]$/, "") : value).trim();
		if (cleaned !== "") {
			const parsed = Number(cleaned);
			if (Number.isFinite(parsed)) return parsed;
		}
	}
	note(`ignored ${label}: invalid number ${JSON.stringify(value)}`);
	return undefined;
}

function booleanOption(value: unknown, label: string, note: Note): boolean | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const lower = value.trim().toLowerCase();
		if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") return true;
		if (lower === "false" || lower === "0" || lower === "no" || lower === "off") return false;
	}
	if (value === 1) return true;
	if (value === 0) return false;
	note(`ignored ${label}: invalid boolean ${JSON.stringify(value)}`);
	return undefined;
}

function aspectRatioOption(value: unknown, note: Note): string | undefined {
	const raw = stringOption(value, "aspectRatio");
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (trimmed === "") return undefined;
	if (/^auto$/i.test(trimmed)) return trimmed.toLowerCase() === "auto" ? "auto" : trimmed;
	const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*[:x/×]\s*(\d+(?:\.\d+)?)$/i);
	if (!match) return trimmed;
	const normalized = `${Number(match[1])}:${Number(match[2])}`;
	if (normalized !== trimmed)
		note(`aspectRatio: normalized ${JSON.stringify(trimmed)} -> ${JSON.stringify(normalized)}`);
	return normalized;
}

function resolutionOption(value: unknown, label: string, mode: "image" | "upscale", note: Note): string | undefined {
	const raw = stringOption(value, label);
	if (raw === undefined) return undefined;
	const compact = raw.trim().toLowerCase().replace(/\s+/g, "");
	if (compact === "") return undefined;
	let normalized: string;
	if (mode === "upscale") {
		if (compact === "hd" || compact === "720p") normalized = "720p";
		else if (compact === "fhd" || compact === "1k" || compact === "1080p") normalized = "1080p";
		else if (compact === "2k" || compact === "1440p") normalized = "1440p";
		else if (compact === "4k" || compact === "uhd" || compact === "2160p") normalized = "2160p";
		else normalized = raw.trim();
	} else if (compact === "0.5k" || compact === "512p" || compact === "512") normalized = "0.5K";
	else if (compact === "1k" || compact === "720p" || compact === "1080p" || compact === "fhd") normalized = "1K";
	else if (compact === "2k" || compact === "1440p" || compact === "qhd") normalized = "2K";
	else if (compact === "4k" || compact === "2160p" || compact === "uhd") normalized = "4K";
	else normalized = raw.trim();
	if (normalized !== raw.trim()) note(`${label}: normalized ${JSON.stringify(raw)} -> ${JSON.stringify(normalized)}`);
	return normalized;
}

function sizeOption(value: unknown, note: Note): string | undefined {
	const raw = stringOption(value, "size");
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (trimmed === "") return undefined;
	const match = trimmed.match(/^(\d+)\s*[xX×*]\s*(\d+)$/);
	if (!match) return trimmed;
	const normalized = `${Number(match[1])}x${Number(match[2])}`;
	if (normalized !== trimmed) note(`size: normalized ${JSON.stringify(trimmed)} -> ${JSON.stringify(normalized)}`);
	return normalized;
}

function outputFormatOption(value: unknown, note: Note): string | undefined {
	const raw = stringOption(value, "outputFormat");
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (trimmed === "") return undefined;
	const cleaned = trimmed
		.toLowerCase()
		.replace(/^image\//, "")
		.replace(/^\./, "");
	if (cleaned !== trimmed) note(`outputFormat: normalized ${JSON.stringify(trimmed)} -> ${JSON.stringify(cleaned)}`);
	return cleaned;
}

function toImageRef(value: unknown): ImageRef {
	if (typeof value === "string") {
		if (value.trim() === "") throw new ToolError("Image input must not be empty.");
		return value;
	}
	if (!isRecord(value)) {
		throw new ToolError("Image input must be a path, URL, data URI, or { path } / { url } object.");
	}
	if (typeof value.path === "string" && value.path.trim() !== "") return { path: value.path };
	if (typeof value.url === "string" && value.url.trim() !== "") return { url: value.url };
	if (typeof value.data === "string" && value.data.trim() !== "") {
		const mimeType =
			typeof value.mimeType === "string"
				? value.mimeType
				: typeof value.mime_type === "string"
					? value.mime_type
					: undefined;
		if (!mimeType && !value.data.trim().startsWith("data:")) {
			throw new ToolError("Base64 image input needs a mimeType.");
		}
		return { data: value.data, mimeType: mimeType ?? "image/png" };
	}
	throw new ToolError("Image input must be a path, URL, data URI, or { path } / { url } object.");
}

function toImageRefs(value: unknown): ImageRef[] {
	if (value === undefined || value === null) return [];
	if (Array.isArray(value)) {
		const out: ImageRef[] = [];
		const visit = (item: unknown): void => {
			if (Array.isArray(item)) {
				for (const child of item) visit(child);
				return;
			}
			if (item !== undefined && item !== null) out.push(toImageRef(item));
		};
		visit(value);
		return out;
	}
	return [toImageRef(value)];
}

function readExpand(raw: RawParams, note: Note): ExpandSpec | undefined {
	const source = raw.expand;
	if (source !== undefined && source !== null && !isRecord(source)) {
		throw new ToolError("expand must be an object with top, right, bottom, and left values.");
	}
	const expandRecord = isRecord(source) ? source : undefined;
	const sides: Array<keyof ExpandSpec> = ["top", "right", "bottom", "left"];
	const out: ExpandSpec = {};
	let any = false;
	for (const side of sides) {
		const value = numberOption(firstDefined(expandRecord?.[side], raw[side]), `expand.${side}`, note);
		if (value !== undefined) {
			out[side] = value;
			any = true;
		}
	}
	return any ? out : undefined;
}

function readBoxes(raw: RawParams): Array<Record<string, unknown>> | undefined {
	const value = firstDefined(raw.boxes, raw.box_prompts, raw.boxPrompts);
	if (value === undefined) return undefined;
	const items = Array.isArray(value) ? value : [value];
	const boxes: Array<Record<string, unknown>> = [];
	for (const item of items) {
		if (!isRecord(item)) {
			throw new ToolError("boxes must be an array of { x_min, y_min, x_max, y_max } objects.");
		}
		boxes.push(item);
	}
	return boxes;
}

function readRequest(action: MediaImageAction, params: RawParams): ImageRequest {
	const adjustments: string[] = [];
	const note: Note = message => adjustments.push(message);
	const raw = params;

	// Read canonical options; accept both camelCase and snake_case spellings plus design aliases.
	let prompt: string | undefined;
	if (action === "erase") {
		prompt = stringOption(firstDefined(raw.object_to_remove, raw.prompt, raw.object, raw.subject), "prompt");
	} else if (action !== "vectorize") {
		prompt = stringOption(
			firstDefined(
				raw.prompt,
				raw.subject,
				raw.instruction,
				raw.text_prompt,
				raw.text_input,
				raw.additional_prompt,
				raw.scene_description,
			),
			"prompt",
		);
		if (prompt === undefined && typeof raw.text === "string") prompt = raw.text;
	}

	const explicitPromptSource = firstDefined(
		raw.prompt,
		raw.subject,
		raw.instruction,
		raw.text_prompt,
		raw.text_input,
		raw.additional_prompt,
		raw.scene_description,
	);
	const inImageText = typeof raw.text === "string" && explicitPromptSource !== undefined ? raw.text : undefined;

	let legacyAction: string | undefined;
	if (typeof raw.action === "string" && raw.action !== action && raw.action !== `image.${action}`) {
		legacyAction = raw.action;
	}

	const negativePrompt = stringOption(
		firstDefined(raw.negativePrompt, raw.negative_prompt, raw.neg, raw.negative),
		"negativePrompt",
	);
	const style = stringOption(raw.style, "style");
	const scene = stringOption(raw.scene, "scene");
	const composition = stringOption(raw.composition, "composition");
	const lighting = stringOption(raw.lighting, "lighting");

	let changes: string[] | undefined;
	const rawChanges = raw.changes;
	if (typeof rawChanges === "string") changes = [rawChanges];
	else if (Array.isArray(rawChanges)) {
		changes = [];
		for (const item of rawChanges) {
			const change = stringOption(item, "changes");
			if (change !== undefined) changes.push(change);
		}
	}

	const imageSource = firstDefined(
		raw.images,
		raw.imgs,
		raw.inputImages,
		raw.input_images,
		raw.image,
		raw.img,
		raw.input,
		raw.inputImage,
		raw.input_image,
		raw.image_urls,
		raw.image_url,
		raw.input_image_urls,
		raw.input_image_url,
	);
	const referenceSource = firstDefined(
		raw.references,
		raw.refs,
		raw.referenceImages,
		raw.reference_images,
		raw.reference_image_urls,
		raw.reference_image_url,
		raw.ref_image_url,
	);
	const maskSource = firstDefined(raw.mask, raw.mask_image, raw.maskImage, raw.mask_url);

	let images: ImageRef[] = [];
	if (action === "gen") {
		if (imageSource !== undefined) note("ignored images: gen is text-to-image; use edit for image inputs");
	} else {
		images = toImageRefs(imageSource);
		if (action !== "edit" && action !== "inpaint" && images.length > 1) {
			note(`images: model accepts 1 image; used first of ${images.length}`);
			images = [images[0]!];
		}
	}

	let references: ImageRef[] = [];
	if (action === "edit" || action === "inpaint") {
		references = toImageRefs(referenceSource);
	} else if (referenceSource !== undefined) {
		note("ignored references: not supported by this action");
	}

	let mask: ImageRef | undefined;
	if (action === "edit" || action === "inpaint" || action === "erase") {
		if (maskSource !== undefined) mask = toImageRef(maskSource);
	} else if (maskSource !== undefined) {
		note(`ignored mask: not supported by ${action}`);
	}

	let boxes: Array<Record<string, unknown>> | undefined;
	if (action === "erase") {
		boxes = readBoxes(raw);
	} else if (firstDefined(raw.boxes, raw.box_prompts, raw.boxPrompts) !== undefined) {
		note(`ignored boxes: not supported by ${action}`);
	}

	const aspectRatio = aspectRatioOption(
		firstDefined(raw.aspectRatio, raw.aspect_ratio, raw.aspect, raw.ratio, raw.ar),
		note,
	);
	const size = sizeOption(firstDefined(raw.size, raw.imageSize, raw.image_size, raw.dimensions, raw.dims), note);

	let resolution: string | undefined;
	let targetResolution: string | undefined;
	if (action === "upscale") {
		const rawTarget = firstDefined(raw.targetResolution, raw.target_resolution);
		const rawResolution = firstDefined(raw.resolution, raw.res, raw.qualityTier, raw.quality_tier);
		if (rawTarget !== undefined) {
			targetResolution = resolutionOption(rawTarget, "targetResolution", "upscale", note);
		} else if (rawResolution !== undefined) {
			targetResolution = resolutionOption(rawResolution, "targetResolution", "upscale", note);
			note("resolution: mapped to targetResolution for upscale");
		}
	} else {
		resolution = resolutionOption(
			firstDefined(raw.resolution, raw.res, raw.qualityTier, raw.quality_tier),
			"resolution",
			"image",
			note,
		);
		const rawTarget = firstDefined(raw.targetResolution, raw.target_resolution);
		if (rawTarget !== undefined) targetResolution = stringOption(rawTarget, "targetResolution");
	}

	let count = numberOption(firstDefined(raw.count, raw.n, raw.numImages, raw.num_images, raw.samples), "count", note);
	if (count !== undefined) {
		const rounded = Math.round(count);
		if (rounded < 1) {
			note(`count: clamped ${count} -> 1`);
			count = 1;
		} else {
			if (rounded !== count) note(`count: rounded ${count} -> ${rounded}`);
			count = rounded;
		}
	}

	const outputFormat = outputFormatOption(
		firstDefined(raw.outputFormat, raw.output_format, raw.format, raw.mime),
		note,
	);
	const seed = numberOption(raw.seed, "seed", note);
	const guidanceScale = numberOption(
		firstDefined(raw.guidanceScale, raw.guidance_scale, raw.cfg, raw.guidance),
		"guidanceScale",
		note,
	);
	const steps = numberOption(
		firstDefined(raw.steps, raw.numInferenceSteps, raw.num_inference_steps, raw.inferenceSteps, raw.inference_steps),
		"steps",
		note,
	);
	const strength = numberOption(firstDefined(raw.strength, raw.noise_strength), "strength", note);
	const scale = numberOption(
		firstDefined(raw.scale, raw.factor, raw.upscaleFactor, raw.upscale_factor),
		"scale",
		note,
		{ scaleSuffix: true },
	);

	let mode: "crisp" | "creative" | undefined;
	if (raw.mode !== undefined && raw.mode !== null) {
		const rawMode = stringOption(raw.mode, "mode")?.trim().toLowerCase();
		if (rawMode === "crisp" || rawMode === "creative") mode = rawMode;
		else if (action === "upscale") note(`ignored mode: expected crisp or creative, got ${JSON.stringify(raw.mode)}`);
	}
	const seamless = booleanOption(raw.seamless, "seamless", note);
	const creativity = numberOption(
		action === "upscale" ? firstDefined(raw.creativity, raw.noise_scale) : raw.creativity,
		"creativity",
		note,
	);
	const resemblance = numberOption(raw.resemblance, "resemblance", note);
	const detail = numberOption(raw.detail, "detail", note);
	const face = booleanOption(raw.face, "face", note);
	const outputMask = booleanOption(firstDefined(raw.outputMask, raw.output_mask), "outputMask", note);
	const refineForeground = booleanOption(
		firstDefined(raw.refineForeground, raw.refine_foreground),
		"refineForeground",
		note,
	);
	const cropToBbox = booleanOption(firstDefined(raw.cropToBbox, raw.crop_to_bbox), "cropToBbox", note);
	const maskExpansion = numberOption(
		firstDefined(raw.maskExpansion, raw.mask_expansion, raw.dilate, raw.dilatePixels, raw.dilate_pixels),
		"maskExpansion",
		note,
	);
	const preserveAlpha = booleanOption(firstDefined(raw.preserveAlpha, raw.preserve_alpha), "preserveAlpha", note);
	const expand = readExpand(raw, note);
	const zoomOut = numberOption(
		firstDefined(raw.zoomOut, raw.zoom_out, raw.zoom_out_percentage, raw.zoomOutPercentage),
		"zoomOut",
		note,
	);

	const modelRaw = stringOption(raw.model, "model");
	const model = modelRaw?.trim() === "" ? undefined : modelRaw?.trim();
	const outputPath = (
		mediaOutputOption(raw) ?? (typeof raw.path === "string" && raw.path.trim() !== "" ? raw.path : undefined)
	)?.trim();
	const silent = booleanOption(raw.silent, "silent", note) ?? false;

	let extra: RawParams | undefined;
	if (raw.extra !== undefined && raw.extra !== null) {
		if (!isRecord(raw.extra)) throw new ToolError("extra must be an object of model-specific fields.");
		extra = { ...raw.extra };
	}

	for (const key in raw) {
		const value = raw[key];
		if (value === undefined) continue;
		if (KNOWN_OPTION_KEYS.has(key)) continue;
		note(`ignored ${key}: unknown option`);
	}

	return {
		action,
		prompt,
		negativePrompt,
		images,
		references,
		mask,
		boxes,
		aspectRatio,
		resolution,
		size,
		count,
		outputFormat,
		seed,
		guidanceScale,
		steps,
		strength,
		scale,
		targetResolution,
		mode,
		seamless,
		creativity,
		resemblance,
		detail,
		face,
		outputMask,
		refineForeground,
		cropToBbox,
		maskExpansion,
		preserveAlpha,
		expand,
		zoomOut,
		legacyAction,
		scene,
		composition,
		lighting,
		inImageText,
		changes,
		style,
		model,
		outputPath: outputPath === "" ? undefined : outputPath,
		silent,
		extra,
		adjustments,
	};
}

function hasExpandSides(expand: ExpandSpec | undefined): boolean {
	if (!expand) return false;
	return (
		expand.top !== undefined || expand.right !== undefined || expand.bottom !== undefined || expand.left !== undefined
	);
}

function validateCoreInputs(action: MediaImageAction, request: ImageRequest): void {
	switch (action) {
		case "gen":
			if (!request.prompt || request.prompt.trim() === "") {
				throw new ToolError("media.image.gen requires a non-empty prompt.");
			}
			return;
		case "edit":
			if (request.images.length === 0) throw new ToolError("media.image.edit requires an input image.");
			return;
		case "removeBg":
		case "upscale":
		case "vectorize":
			if (request.images.length === 0) throw new ToolError(`media.image.${action} requires an input image.`);
			return;
		case "inpaint":
			if (request.images.length === 0) throw new ToolError("media.image.inpaint requires an input image.");
			if (!request.mask) throw new ToolError("media.image.inpaint requires a mask image.");
			return;
		case "erase":
			if (request.images.length === 0) throw new ToolError("media.image.erase requires an input image.");
			if (!request.mask && !request.boxes && (!request.prompt || request.prompt.trim() === "")) {
				throw new ToolError("media.image.erase requires one of mask, prompt, or boxes.");
			}
			return;
		case "outpaint": {
			if (request.images.length === 0) throw new ToolError("media.image.outpaint requires an input image.");
			const hasAspect = request.aspectRatio !== undefined && request.aspectRatio !== "auto";
			if (
				!hasExpandSides(request.expand) &&
				request.zoomOut === undefined &&
				request.size === undefined &&
				!hasAspect
			) {
				throw new ToolError(
					"media.image.outpaint requires expand (top/right/bottom/left), aspectRatio/size, or zoomOut.",
				);
			}
			return;
		}
	}
}

function routeEditWithMask(request: ImageRequest): ImageRequest {
	if (request.images.length === 0) throw new ToolError("media.image.edit with a mask requires an input image.");
	const references = request.references.length > 0 ? request.references : request.images.slice(1);
	return {
		...request,
		action: "inpaint",
		images: [request.images[0]!],
		references,
		adjustments: ["routed edit with mask -> inpaint", ...request.adjustments],
	};
}

function pickDefaultModel(request: ImageRequest, action: MediaImageAction): string {
	switch (action) {
		case "gen":
			return DEFAULT_GEN_MODEL;
		case "edit":
			return DEFAULT_EDIT_MODEL;
		case "removeBg":
			return request.outputMask === true || request.refineForeground === true
				? DEFAULT_REMOVEBG_MASK_MODEL
				: DEFAULT_REMOVEBG_MODEL;
		case "upscale": {
			if (request.seamless === true) return DEFAULT_UPSCALE_SEEDVR_SEAMLESS_MODEL;
			if (request.scale !== undefined || request.targetResolution !== undefined) return DEFAULT_UPSCALE_SEEDVR_MODEL;
			if (request.mode === "creative") {
				return (request.prompt !== undefined && request.prompt.trim() !== "") || request.creativity !== undefined
					? DEFAULT_UPSCALE_CLARITY_MODEL
					: DEFAULT_UPSCALE_CREATIVE_MODEL;
			}
			return DEFAULT_UPSCALE_CRISP_MODEL;
		}
		case "inpaint":
			return DEFAULT_INPAINT_MODEL;
		case "erase":
			if (request.mask !== undefined) {
				return request.maskExpansion !== undefined || request.outputFormat !== undefined
					? DEFAULT_ERASE_MASK_DILATE_MODEL
					: DEFAULT_ERASE_MASK_MODEL;
			}
			if (request.boxes !== undefined) return DEFAULT_ERASE_BOXES_MODEL;
			return DEFAULT_ERASE_PROMPT_MODEL;
		case "outpaint":
			if (request.zoomOut !== undefined) return DEFAULT_OUTPAINT_ZOOM_MODEL;
			if (hasExpandSides(request.expand)) return DEFAULT_OUTPAINT_EXPAND_MODEL;
			if (request.prompt !== undefined && request.prompt.trim() !== "") return DEFAULT_OUTPAINT_PROMPT_MODEL;
			return DEFAULT_OUTPAINT_REFRAME_MODEL;
		case "vectorize":
			return DEFAULT_VECTORIZE_MODEL;
	}
}

// ---------------------------------------------------------------------------
// Schema helpers
// ---------------------------------------------------------------------------

function findField(schema: RootSchema, names: readonly string[]): { name: string; node: SchemaNode } | undefined {
	for (const name of names) {
		const node = schema.fields[name];
		if (node !== undefined) return { name, node };
	}
	return undefined;
}

function stringEnums(node: SchemaNode | undefined): string[] {
	if (!node) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const leaf of leaves(node)) {
		if (Array.isArray(leaf.enum)) {
			for (const value of leaf.enum) {
				if (typeof value === "string" && !seen.has(value)) {
					seen.add(value);
					out.push(value);
				}
			}
		}
		if (typeof leaf.const === "string" && !seen.has(leaf.const)) {
			seen.add(leaf.const);
			out.push(leaf.const);
		}
	}
	return out;
}

function fieldDefault(node: SchemaNode | undefined): unknown {
	if (!node) return undefined;
	if (node.default !== undefined) return node.default;
	for (const leaf of leaves(node)) {
		if (leaf.default !== undefined) return leaf.default;
	}
	return undefined;
}

function numericBounds(node: SchemaNode | undefined): { min?: number; max?: number } {
	const bounds: { min?: number; max?: number } = {};
	if (!node) return bounds;
	for (const leaf of leaves(node)) {
		if (typeof leaf.minimum === "number")
			bounds.min = bounds.min === undefined ? leaf.minimum : Math.max(bounds.min, leaf.minimum);
		if (typeof leaf.maximum === "number")
			bounds.max = bounds.max === undefined ? leaf.maximum : Math.min(bounds.max, leaf.maximum);
	}
	return bounds;
}

function parseWxH(value: string | undefined): ImageDims | undefined {
	if (!value) return undefined;
	const match = value.trim().match(/^(\d+)\s*[x×*]\s*(\d+)$/i);
	if (!match) return undefined;
	const width = Number(match[1]);
	const height = Number(match[2]);
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined;
	return { width, height };
}

function ratioNumber(ratio: string | undefined): number | undefined {
	if (!ratio) return undefined;
	const match = ratio.trim().match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/);
	if (!match) return undefined;
	const width = Number(match[1]);
	const height = Number(match[2]);
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined;
	return width / height;
}

function round16(value: number): number {
	return Math.max(16, Math.round(value / 16) * 16);
}

function resolutionTier(resolution: string | undefined): number | undefined {
	if (!resolution) return undefined;
	const match = resolution.trim().match(/^(\d+(?:\.\d+)?)\s*K$/i);
	if (!match) return undefined;
	const tier = Number(match[1]);
	return Number.isFinite(tier) && tier > 0 ? tier : undefined;
}

function matchResolutionEnum(node: SchemaNode, wanted: string, note: Note): string | undefined {
	const enums = stringEnums(node);
	if (enums.length === 0) return wanted;
	const exact = enums.find(candidate => candidate.toLowerCase() === wanted.toLowerCase());
	if (exact) return exact;
	const tier = resolutionTier(wanted) ?? 1;
	let best: string | undefined;
	let bestDistance = Infinity;
	for (const candidate of enums) {
		const candidateTier = resolutionTier(candidate);
		if (candidateTier === undefined) continue;
		const distance = Math.abs(candidateTier - tier);
		if (distance < bestDistance) {
			bestDistance = distance;
			best = candidate;
		}
	}
	if (best !== undefined) {
		note(`resolution: snapped ${wanted} -> ${best}`);
		return best;
	}
	note(`ignored resolution: ${wanted} is not supported by this model`);
	return undefined;
}

function nearestRatioEnum(ratio: string, enums: readonly string[]): string | undefined {
	const target = ratioNumber(ratio);
	if (target === undefined) return undefined;
	let best: string | undefined;
	let bestDistance = Infinity;
	for (const candidate of enums) {
		const value = ratioNumber(candidate);
		if (value === undefined) continue;
		const distance = Math.abs(Math.log(value / target));
		if (distance < bestDistance) {
			bestDistance = distance;
			best = candidate;
		}
	}
	return best;
}

function snapAspectRatio(
	value: string,
	enums: readonly string[],
	note: Note,
	label = "aspectRatio",
	display = value,
): string | undefined {
	if (enums.length === 0) return value;
	const exact = enums.find(candidate => candidate.toLowerCase() === value.toLowerCase());
	if (exact) return exact;
	if (value === "auto") return undefined;
	const snapped = nearestRatioEnum(value, enums);
	if (snapped !== undefined) {
		note(`${label}: snapped ${display} -> ${snapped}`);
		return snapped;
	}
	return undefined;
}

function aspectFieldValue(
	node: SchemaNode,
	ratio: string,
	note: Note,
	label = "aspectRatio",
	display = ratio,
): unknown {
	const ratioObject = leaves(node).find(
		leaf => leaf.type === "object" && leaf.properties !== undefined && leaf.properties.ratio !== undefined,
	);
	if (ratioObject?.properties?.ratio) {
		const enums = stringEnums(ratioObject.properties.ratio);
		const matched = snapAspectRatio(ratio, enums, note, label, display);
		if (matched === undefined) {
			note(`ignored aspectRatio: ${ratio} is not supported by this model`);
			return undefined;
		}
		if (enums.length === 0) return { ratio };
		return { ratio: matched };
	}
	const enums = stringEnums(node);
	if (enums.length === 0) return ratio;
	const matched = snapAspectRatio(ratio, enums, note, label, display);
	if (matched === undefined) {
		note(`ignored aspectRatio: ${ratio} is not supported by this model`);
		return undefined;
	}
	return matched;
}

function matchImagePreset(presets: readonly string[], ratio: string): string | undefined {
	const value = ratioNumber(ratio);
	if (value === undefined) return undefined;
	const candidates: Array<[number, string[]]> = [
		[1, ["square_hd", "square"]],
		[4 / 3, ["landscape_4_3"]],
		[3 / 4, ["portrait_4_3"]],
		[16 / 9, ["landscape_16_9"]],
		[9 / 16, ["portrait_16_9"]],
		[3 / 2, ["landscape_3_2"]],
		[2 / 3, ["portrait_3_2"]],
	];
	for (const [candidate, names] of candidates) {
		if (Math.abs(Math.log(value / candidate)) > 0.03) continue;
		for (const name of names) {
			if (presets.includes(name)) return name;
		}
	}
	return undefined;
}

function ratioDimensions(ratio: string, tier: number): ImageDims | undefined {
	const value = ratioNumber(ratio);
	if (value === undefined) return undefined;
	const side = tier * 1024;
	return {
		width: round16(side * Math.sqrt(value)),
		height: round16(side / Math.sqrt(value)),
	};
}

function expandRatioDimensions(source: ImageDims, ratio: string): ImageDims | undefined {
	const value = ratioNumber(ratio);
	if (value === undefined) return undefined;
	const sourceRatio = source.width / source.height;
	if (value >= sourceRatio) {
		return { width: Math.max(source.width, Math.round(source.height * value)), height: source.height };
	}
	return { width: source.width, height: Math.max(source.height, Math.round(source.width / value)) };
}

function resampleRatioDimensions(ratio: string, resolution: string | undefined): ImageDims | undefined {
	const tier = resolutionTier(resolution) ?? 1;
	return ratioDimensions(ratio, tier);
}

function computeShapeFields(schema: RootSchema, request: ImageRequest, note: Note): RawParams {
	const fields: RawParams = {};
	const { aspectRatio, resolution, size } = request;
	if (aspectRatio === undefined && resolution === undefined && size === undefined) return fields;

	const imageSizeField = findField(schema, ["image_size"]);
	if (imageSizeField) {
		const value = computeImageSizeField(imageSizeField.node, aspectRatio, resolution, size, note);
		if (value !== undefined) fields[imageSizeField.name] = value;
		return fields;
	}

	const resolutionModeField = findField(schema, ["resolution_mode"]);
	if (resolutionModeField && !schema.fields.aspect_ratio && !schema.fields.resolution) {
		const enums = stringEnums(resolutionModeField.node);
		let target: string | undefined;
		if (aspectRatio !== undefined) {
			if (aspectRatio === "auto") {
				if (enums.length === 0 || enums.includes("auto")) target = "auto";
				else note("ignored aspectRatio: auto is not supported by this model");
			} else {
				const matched = enums.length === 0 ? aspectRatio : snapAspectRatio(aspectRatio, enums, note);
				if (matched === undefined) note(`ignored aspectRatio: ${aspectRatio} is not supported by this model`);
				else target = matched;
			}
		} else if (size !== undefined) {
			const dims = parseWxH(size);
			if (dims) {
				const ratio = `${dims.width}:${dims.height}`;
				const matched = enums.length === 0 ? ratio : snapAspectRatio(ratio, enums, note, "size");
				if (matched !== undefined) target = matched;
			}
		}
		if (resolution !== undefined && resolution !== "1K") {
			note("ignored resolution: not supported by this model");
		}
		if (target !== undefined) fields[resolutionModeField.name] = target;
		return fields;
	}

	const aspectField = findField(schema, ["aspect_ratio"]);
	const resolutionField = findField(schema, ["resolution"]);
	if (aspectField || resolutionField) {
		const sizeDims = parseWxH(size);
		let ratio: string | undefined;
		if (aspectRatio !== undefined && aspectRatio !== "auto") ratio = aspectRatio;
		else if (sizeDims) ratio = `${sizeDims.width}:${sizeDims.height}`;
		if (aspectField) {
			if (ratio !== undefined) {
				const value = aspectFieldValue(
					aspectField.node,
					ratio,
					note,
					aspectRatio !== undefined ? "aspectRatio" : "size",
					aspectRatio !== undefined ? aspectRatio : (size ?? ratio),
				);
				if (value !== undefined) fields[aspectField.name] = value;
			} else if (aspectRatio === "auto") {
				const enums = stringEnums(aspectField.node);
				if (enums.includes("auto")) fields[aspectField.name] = "auto";
				else note("ignored aspectRatio: auto is not supported by this model");
			}
		} else if (ratio !== undefined && aspectRatio !== undefined) {
			note("ignored aspectRatio: not supported by this model");
		}
		if (resolutionField) {
			let wanted = resolution;
			if (wanted === undefined && sizeDims) {
				const tier = Math.max(1, Math.round(Math.sqrt(sizeDims.width * sizeDims.height) / 1024));
				wanted = `${tier}K`;
			}
			if (wanted !== undefined) {
				const matched = matchResolutionEnum(resolutionField.node, wanted, note);
				if (matched !== undefined) fields[resolutionField.name] = matched;
			}
		} else if (resolution !== undefined && resolution !== "1K") {
			note("ignored resolution: not supported by this model");
		}
		if (size !== undefined && !sizeDims && !aspectField) {
			note(`ignored size: ${size} is not supported by this model`);
		}
		return fields;
	}

	if (aspectRatio !== undefined) note("ignored aspectRatio: not supported by this model");
	if (size !== undefined) note("ignored size: not supported by this model");
	if (resolution !== undefined && resolution !== "1K") note("ignored resolution: not supported by this model");
	return fields;
}

function computeImageSizeField(
	node: SchemaNode,
	aspectRatio: string | undefined,
	resolution: string | undefined,
	size: string | undefined,
	note: Note,
): unknown {
	const presets = stringEnums(node);
	const sizeDims = parseWxH(size);
	if (size !== undefined) {
		if (sizeDims) return { width: sizeDims.width, height: sizeDims.height };
		if (presets.includes(size)) return size;
		if (aspectRatio === undefined && resolution === undefined) {
			note(`ignored size: ${size} is not supported by this model`);
			return undefined;
		}
	}

	const ratio = aspectRatio !== undefined && aspectRatio !== "auto" ? aspectRatio : undefined;
	const tier = resolutionTier(resolution);

	if (ratio === undefined) {
		if (aspectRatio === "auto") {
			if ((resolution === "2K" || resolution === "4K") && presets.includes(`auto_${resolution}`)) {
				return `auto_${resolution}`;
			}
			if (resolution === undefined || resolution === "1K") {
				if (presets.includes("auto")) return "auto";
				note("ignored aspectRatio: auto is not supported by this model");
				return undefined;
			}
			if (tier !== undefined) return ratioDimensions("1:1", tier);
		}
		if (resolution !== undefined) {
			if (resolution === "1K") return undefined;
			if ((resolution === "2K" || resolution === "4K") && presets.includes(`auto_${resolution}`)) {
				return `auto_${resolution}`;
			}
			const dims = ratioDimensions("1:1", tier ?? 1)!;
			return dims;
		}
		return undefined;
	}

	const preset = matchImagePreset(presets, ratio);
	const isDefaultTier = resolution === undefined || resolution === "1K";
	if (preset !== undefined && isDefaultTier) return preset;
	const dims = ratioDimensions(ratio, tier ?? 1);
	if (!dims) {
		note(`ignored aspectRatio: ${ratio} is not supported by this model`);
		return undefined;
	}
	return dims;
}

// ---------------------------------------------------------------------------
// Image slots & special fields
// ---------------------------------------------------------------------------

function planImageSlots(schema: RootSchema): ImageSlotPlan {
	const required = new Set(schema.required);
	const singles = SINGLE_IMAGE_FIELDS.filter(name => schema.fields[name] !== undefined);
	const lists = LIST_IMAGE_FIELDS.filter(name => schema.fields[name] !== undefined);
	const slot = (name: string): ImageSlot => ({
		name,
		kind: (SINGLE_IMAGE_FIELDS as readonly string[]).includes(name) ? "single" : "list",
		required: required.has(name),
	});
	const requiredSingle = singles.find(name => required.has(name));
	const requiredList = lists.find(name => required.has(name));
	if (requiredSingle) {
		const others = [...lists, ...singles].filter(name => name !== requiredSingle);
		const secondary =
			others.find(name => required.has(name)) ?? others.find(name => schema.fields[name] !== undefined);
		return { primary: slot(requiredSingle), secondary: secondary ? slot(secondary) : undefined };
	}
	if (requiredList) {
		const others = [...singles, ...lists].filter(name => name !== requiredList && schema.fields[name] !== undefined);
		return { primary: slot(requiredList), secondary: others[0] ? slot(others[0]) : undefined };
	}
	if (singles.length > 0) {
		const secondary = singles.slice(1)[0] ?? lists[0];
		return { primary: slot(singles[0]!), secondary: secondary ? slot(secondary) : undefined };
	}
	if (lists.length > 0) {
		const secondary = lists.slice(1)[0];
		return { primary: slot(lists[0]!), secondary: secondary ? slot(secondary) : undefined };
	}
	return {};
}

function toSchemaFileValue(ref: ImageRef): string {
	if (typeof ref === "string") {
		if (ref.startsWith("data:")) {
			const match = ref.match(/^data:[^;]+;base64,(.+)$/);
			if (match) return ref;
		}
		return ref;
	}
	if ("path" in ref) return ref.path;
	if ("url" in ref) return ref.url;
	if (ref.data.startsWith("data:")) return ref.data;
	return `data:${ref.mimeType};base64,${ref.data}`;
}

function applyImageSlots(
	plan: ImageSlotPlan,
	images: readonly ImageRef[],
	references: readonly ImageRef[],
	note: Note,
): RawParams {
	const fields: RawParams = {};
	const primary = plan.primary;
	if (!primary) return fields;
	let secondaryValues: ImageRef[] = [];
	if (primary.kind === "single") {
		fields[primary.name] = toSchemaFileValue(images[0]!);
		secondaryValues = references.length > 0 ? [...references] : images.slice(1);
	} else {
		const list = images.map(toSchemaFileValue);
		if (references.length > 0 && !plan.secondary) list.push(...references.map(toSchemaFileValue));
		fields[primary.name] = list;
		if (references.length > 0 && plan.secondary) secondaryValues = [...references];
	}
	const secondary = plan.secondary;
	if (secondary) {
		if (secondaryValues.length > 0) {
			if (secondary.kind === "single") {
				fields[secondary.name] = toSchemaFileValue(secondaryValues[0]!);
				if (secondaryValues.length > 1) {
					note(`references: model accepts 1 image in ${secondary.name}; used first of ${secondaryValues.length}`);
				}
			} else {
				fields[secondary.name] = secondaryValues.map(toSchemaFileValue);
			}
		} else if (secondary.required && primary.kind === "single" && images.length === 1 && references.length === 0) {
			fields[secondary.name] =
				secondary.kind === "single" ? toSchemaFileValue(images[0]!) : [toSchemaFileValue(images[0]!)];
			note(`${secondary.name}: reused primary image (model requires ${secondary.name})`);
		}
	}
	if (primary.kind === "single" && images.length > 1 && !secondary) {
		note(`images: model accepts 1 image; used first of ${images.length}`);
	}
	if (primary.kind === "single" && references.length > 0 && !secondary && images.length === 1) {
		note("ignored references: not supported by this model");
	}
	return fields;
}

function styleAccepts(node: SchemaNode, value: string): boolean {
	const enums = stringEnums(node);
	if (enums.length > 0) {
		if (enums.some(candidate => candidate.toLowerCase() === value.toLowerCase())) return true;
		return leaves(node).some(leaf => leaf.type === "string" && leaf.enum === undefined);
	}
	return leaves(node).some(
		leaf => leaf.type === "string" || (Array.isArray(leaf.type) && leaf.type.includes("string")),
	);
}

function composeHostedPrompt(request: ImageRequest, foldedStyle: string | undefined): string | undefined {
	const hasLegacy =
		request.legacyAction !== undefined ||
		request.scene !== undefined ||
		request.composition !== undefined ||
		request.lighting !== undefined ||
		request.inImageText !== undefined ||
		(request.changes !== undefined && request.changes.length > 0);
	if (!hasLegacy && foldedStyle === undefined) return request.prompt;
	if (
		request.prompt === undefined &&
		foldedStyle !== undefined &&
		request.legacyAction === undefined &&
		request.scene === undefined &&
		request.composition === undefined &&
		request.lighting === undefined &&
		request.inImageText === undefined &&
		(request.changes === undefined || request.changes.length === 0)
	) {
		return undefined;
	}
	const params: ImageParams = {
		subject: request.prompt ?? "",
		action: request.legacyAction,
		scene: request.scene,
		composition: request.composition,
		lighting: request.lighting,
		style: foldedStyle,
		text: request.inImageText,
		changes: request.changes,
	};
	return assemblePrompt(params);
}

function hasPromptField(schema: RootSchema, action: MediaImageAction): boolean {
	const paths = action === "erase" ? ERASE_PROMPT_PATHS : PROMPT_PATHS;
	return findField(schema, paths) !== undefined;
}

function promptFieldRequired(schema: RootSchema, action: MediaImageAction): boolean {
	const paths = action === "erase" ? ERASE_PROMPT_PATHS : PROMPT_PATHS;
	for (const name of paths) {
		if (schema.fields[name] !== undefined && schema.required.includes(name)) return true;
	}
	return false;
}

function hasOutpaintGeometryField(schema: RootSchema, model: string): boolean {
	const f = schema.fields;
	if (
		f.expand_top !== undefined ||
		f.expand_left !== undefined ||
		f.expand_right !== undefined ||
		f.expand_bottom !== undefined ||
		f.canvas_size !== undefined ||
		f.image_size !== undefined ||
		f.target_sizes !== undefined
	) {
		return true;
	}
	return f.aspect_ratio !== undefined && /(reframe|expand|outpaint|resize)/i.test(model);
}

function validateHostedCapability(
	action: MediaImageAction,
	request: ImageRequest,
	schema: RootSchema,
	model: string,
): void {
	const imageSlot = planImageSlots(schema).primary;
	const promptRequired = promptFieldRequired(schema, action);
	switch (action) {
		case "gen":
			if (!hasPromptField(schema, action)) throw new ToolError(`Model ${model} has no prompt input field for gen.`);
			if (!request.prompt || request.prompt.trim() === "") {
				throw new ToolError("media.image.gen requires a non-empty prompt.");
			}
			return;
		case "edit":
			if (!imageSlot) throw new ToolError(`Model ${model} cannot run edit: its schema has no image input field.`);
			if (request.images.length === 0) throw new ToolError("media.image.edit requires an input image.");
			if (!request.prompt && promptRequired) throw new ToolError(`Model ${model} requires a prompt for edit.`);
			return;
		case "inpaint":
			if (!imageSlot) throw new ToolError(`Model ${model} cannot run inpaint: its schema has no image input field.`);
			if (!findField(schema, MASK_FIELDS)) {
				throw new ToolError(
					`Model ${model} cannot run inpaint: its schema has no mask field; use ${DEFAULT_INPAINT_MODEL}.`,
				);
			}
			if (request.images.length === 0) throw new ToolError("media.image.inpaint requires an input image.");
			if (!request.mask) throw new ToolError("media.image.inpaint requires a mask image.");
			if (!request.prompt && promptRequired) throw new ToolError(`Model ${model} requires a prompt for inpaint.`);
			return;
		case "erase": {
			if (!imageSlot) throw new ToolError(`Model ${model} cannot run erase: its schema has no image input field.`);
			if (request.images.length === 0) throw new ToolError("media.image.erase requires an input image.");
			const maskField = findField(schema, MASK_FIELDS);
			if (request.mask !== undefined && !maskField) {
				throw new ToolError(
					`Model ${model} does not accept a mask for erase; use ${DEFAULT_ERASE_MASK_MODEL} or ${DEFAULT_ERASE_MASK_DILATE_MODEL}.`,
				);
			}
			if (request.boxes !== undefined && schema.fields.box_prompts === undefined) {
				throw new ToolError(`Model ${model} does not accept boxes for erase; use ${DEFAULT_ERASE_BOXES_MODEL}.`);
			}
			if (promptRequired && (!request.prompt || request.prompt.trim() === "")) {
				throw new ToolError(`Model ${model} requires a prompt for erase.`);
			}
			const maskRequired =
				maskField !== undefined &&
				schema.required.includes(maskField.name) &&
				request.mask === undefined &&
				!schema.fields.box_prompts &&
				!promptRequired;
			if (
				request.mask === undefined &&
				request.boxes === undefined &&
				request.prompt !== undefined &&
				!hasPromptField(schema, action) &&
				maskRequired
			) {
				throw new ToolError(
					`Model ${model} requires a mask for erase; pass mask or use ${DEFAULT_ERASE_PROMPT_MODEL}.`,
				);
			}
			return;
		}
		case "removeBg":
		case "upscale":
		case "vectorize":
			if (!imageSlot)
				throw new ToolError(`Model ${model} cannot run ${action}: its schema has no image input field.`);
			if (request.images.length === 0) throw new ToolError(`media.image.${action} requires an input image.`);
			return;
		case "outpaint":
			if (!imageSlot)
				throw new ToolError(`Model ${model} cannot run outpaint: its schema has no image input field.`);
			if (request.images.length === 0) throw new ToolError("media.image.outpaint requires an input image.");
			if (!hasOutpaintGeometryField(schema, model)) {
				throw new ToolError(`Model ${model} cannot outpaint: its schema has no expansion or target-size fields.`);
			}
			return;
	}
}

function needsOutpaintDimensions(schema: RootSchema, request: ImageRequest): boolean {
	const expand = hasExpandSides(request.expand);
	const zoom = request.zoomOut !== undefined;
	const aspect = request.aspectRatio !== undefined && request.aspectRatio !== "auto";
	const size = request.size !== undefined;
	const f = schema.fields;
	if (
		f.expand_top !== undefined ||
		f.expand_left !== undefined ||
		f.expand_right !== undefined ||
		f.expand_bottom !== undefined
	) {
		if (expand) return false;
		if (zoom) return f.zoom_out_percentage === undefined;
		return aspect || size;
	}
	if (f.canvas_size !== undefined) {
		if (expand || aspect) return true;
		if (zoom) return true;
		return false;
	}
	if (f.image_size !== undefined) return expand || zoom;
	if (f.target_sizes !== undefined) return expand || zoom;
	if (f.aspect_ratio !== undefined) return expand;
	return false;
}

function targetDimensionsForRatio(
	source: ImageDims | undefined,
	ratio: string,
	resolution?: string,
): ImageDims | undefined {
	if (source && (resolution === undefined || resolution === "1K")) {
		return expandRatioDimensions(source, ratio);
	}
	if (source) {
		const value = ratioNumber(ratio);
		const target = ratioDimensions(ratio, resolutionTier(resolution) ?? 1);
		if (value !== undefined && target) return target;
		return expandRatioDimensions(source, ratio);
	}
	return resampleRatioDimensions(ratio, resolution);
}

function splitExpansion(source: ImageDims, target: ImageDims, note: Note): Required<ExpandSpec> {
	let extraW = target.width - source.width;
	let extraH = target.height - source.height;
	if (extraW < 0 || extraH < 0) {
		note(
			`size: target ${target.width}x${target.height} smaller than source ${source.width}x${source.height}; clamped`,
		);
		extraW = Math.max(0, extraW);
		extraH = Math.max(0, extraH);
	}
	const left = Math.floor(extraW / 2);
	const bottom = Math.floor(extraH / 2);
	return {
		left,
		right: extraW - left,
		top: bottom,
		bottom: extraH - bottom,
	};
}

function computeOutpaintFields(
	schema: RootSchema,
	request: ImageRequest,
	dims: ImageDims | undefined,
	note: Note,
): RawParams {
	const fields: RawParams = {};
	const expand = request.expand;
	const hasExpand = hasExpandSides(expand);
	const sides = {
		top: Math.round(Math.max(0, expand?.top ?? 0)),
		right: Math.round(Math.max(0, expand?.right ?? 0)),
		bottom: Math.round(Math.max(0, expand?.bottom ?? 0)),
		left: Math.round(Math.max(0, expand?.left ?? 0)),
	};
	for (const side of ["top", "right", "bottom", "left"] as const) {
		const rawSide = expand?.[side];
		if (rawSide !== undefined && rawSide < 0) note(`expand.${side}: clamped ${rawSide} -> 0`);
	}
	const aspect = request.aspectRatio !== undefined && request.aspectRatio !== "auto" ? request.aspectRatio : undefined;
	const sizeDims = parseWxH(request.size);
	const zoomOut = request.zoomOut;
	const resolution = request.resolution;

	const directionalModel =
		schema.fields.expand_top !== undefined ||
		schema.fields.expand_left !== undefined ||
		schema.fields.expand_right !== undefined ||
		schema.fields.expand_bottom !== undefined;

	if (directionalModel) {
		let targetExpand: { top: number; right: number; bottom: number; left: number } | undefined;
		if (hasExpand) {
			targetExpand = sides;
		} else if (sizeDims || aspect) {
			let target: ImageDims | undefined;
			if (sizeDims) target = sizeDims;
			else if (aspect) target = targetDimensionsForRatio(dims, aspect, resolution);
			if (target && dims) {
				targetExpand = splitExpansion(dims, target, note);
			} else if (target && !dims) {
				throw new ToolError("media.image.outpaint could not determine the source image dimensions.");
			}
		}
		if (!targetExpand && zoomOut !== undefined && schema.fields.zoom_out_percentage === undefined) {
			if (!dims) throw new ToolError("media.image.outpaint could not determine the source image dimensions.");
			const extraW = Math.max(0, Math.round((dims.width * zoomOut) / 100));
			const extraH = Math.max(0, Math.round((dims.height * zoomOut) / 100));
			const left = Math.floor(extraW / 2);
			const top = Math.floor(extraH / 2);
			targetExpand = { left, right: extraW - left, top, bottom: extraH - top };
			note(`zoomOut: converted ${zoomOut}% to expand (model has no zoom_out_percentage)`);
		}
		if (targetExpand) {
			if (schema.fields.expand_top !== undefined) fields.expand_top = targetExpand.top;
			if (schema.fields.expand_right !== undefined) fields.expand_right = targetExpand.right;
			if (schema.fields.expand_bottom !== undefined) fields.expand_bottom = targetExpand.bottom;
			if (schema.fields.expand_left !== undefined) fields.expand_left = targetExpand.left;
		}
		if (zoomOut !== undefined && schema.fields.zoom_out_percentage !== undefined) {
			fields.zoom_out_percentage = zoomOut;
		}
		if (resolution !== undefined && resolution !== "1K" && schema.fields.resolution === undefined) {
			note("ignored resolution: not supported by this model");
		}
		return fields;
	}

	if (schema.fields.canvas_size !== undefined) {
		let canvas: [number, number] | undefined;
		let location: [number, number] | undefined;
		const original: [number, number] | undefined = dims ? [dims.width, dims.height] : undefined;
		if (sizeDims) {
			canvas = [sizeDims.width, sizeDims.height];
			if (dims) {
				location = [
					Math.max(0, Math.round((sizeDims.width - dims.width) / 2)),
					Math.max(0, Math.round((sizeDims.height - dims.height) / 2)),
				];
			}
		} else if (hasExpand) {
			if (!dims) throw new ToolError("media.image.outpaint needs the source image dimensions.");
			canvas = [dims.width + sides.left + sides.right, dims.height + sides.top + sides.bottom];
			location = [sides.left, sides.top];
		} else if (aspect) {
			if (!dims) throw new ToolError("media.image.outpaint needs the source image dimensions.");
			const target = expandRatioDimensions(dims, aspect);
			if (!target) {
				note(`ignored aspectRatio: ${aspect} is not supported by this model`);
			} else {
				canvas = [target.width, target.height];
				location = [
					Math.max(0, Math.round((target.width - dims.width) / 2)),
					Math.max(0, Math.round((target.height - dims.height) / 2)),
				];
			}
		} else if (zoomOut !== undefined) {
			if (!dims) throw new ToolError("media.image.outpaint needs the source image dimensions.");
			const extraW = Math.max(0, Math.round((dims.width * zoomOut) / 100));
			const extraH = Math.max(0, Math.round((dims.height * zoomOut) / 100));
			canvas = [dims.width + extraW, dims.height + extraH];
			location = [Math.floor(extraW / 2), Math.floor(extraH / 2)];
		}
		if (!canvas) {
			throw new ToolError("media.image.outpaint could not compute a canvas size from the requested geometry.");
		}
		fields.canvas_size = canvas;
		if (original && schema.fields.original_image_size !== undefined) fields.original_image_size = original;
		if (location && schema.fields.original_image_location !== undefined) fields.original_image_location = location;
		if (aspect && schema.fields.aspect_ratio !== undefined) {
			const value = aspectFieldValue(schema.fields.aspect_ratio, aspect, note);
			if (value !== undefined) fields.aspect_ratio = value;
		}
		return fields;
	}

	if (schema.fields.image_size !== undefined) {
		const node = schema.fields.image_size;
		const presets = stringEnums(node);
		if (request.size !== undefined && !sizeDims && presets.includes(request.size)) {
			fields.image_size = request.size;
			return fields;
		}
		let imageSize: unknown;
		if (sizeDims) {
			imageSize = { width: sizeDims.width, height: sizeDims.height };
		} else if (hasExpand) {
			if (!dims) throw new ToolError("media.image.outpaint needs the source image dimensions.");
			imageSize = { width: dims.width + sides.left + sides.right, height: dims.height + sides.top + sides.bottom };
		} else if (zoomOut !== undefined) {
			if (!dims) throw new ToolError("media.image.outpaint needs the source image dimensions.");
			imageSize = {
				width: Math.round(dims.width * (1 + zoomOut / 100)),
				height: Math.round(dims.height * (1 + zoomOut / 100)),
			};
		} else if (aspect) {
			const preset = matchImagePreset(presets, aspect);
			const defaultTier = resolution === undefined || resolution === "1K";
			if (preset !== undefined && defaultTier) {
				imageSize = preset;
			} else {
				const target = targetDimensionsForRatio(dims, aspect, resolution);
				if (!target) {
					note(`ignored aspectRatio: ${aspect} is not supported by this model`);
				} else {
					imageSize = { width: target.width, height: target.height };
				}
			}
		} else if (request.aspectRatio === "auto") {
			if (dims) imageSize = { width: dims.width, height: dims.height };
			else if (presets.includes("square_hd")) imageSize = "square_hd";
			else imageSize = { width: 1024, height: 1024 };
		} else if (resolution !== undefined) {
			const dimsAtTier = ratioDimensions("1:1", resolutionTier(resolution) ?? 1);
			if (dimsAtTier) imageSize = { width: dimsAtTier.width, height: dimsAtTier.height };
		}
		if (imageSize !== undefined) fields.image_size = imageSize;
		return fields;
	}

	if (schema.fields.target_sizes !== undefined) {
		let target: ImageDims | undefined;
		if (sizeDims) {
			target = sizeDims;
		} else if (hasExpand) {
			if (!dims) throw new ToolError("media.image.outpaint needs the source image dimensions.");
			target = { width: dims.width + sides.left + sides.right, height: dims.height + sides.top + sides.bottom };
		} else if (zoomOut !== undefined) {
			if (!dims) throw new ToolError("media.image.outpaint needs the source image dimensions.");
			target = {
				width: Math.round(dims.width * (1 + zoomOut / 100)),
				height: Math.round(dims.height * (1 + zoomOut / 100)),
			};
		} else if (aspect) {
			target = targetDimensionsForRatio(dims, aspect, resolution);
		}
		if (target) fields.target_sizes = [`${target.width}x${target.height}`];
		const resolutionField = findField(schema, ["resolution"]);
		if (resolutionField && resolution !== undefined) {
			const matched = matchResolutionEnum(resolutionField.node, resolution, note);
			if (matched !== undefined) fields[resolutionField.name] = matched;
		} else if (resolution !== undefined && resolution !== "1K") {
			note("ignored resolution: not supported by this model");
		}
		return fields;
	}

	if (schema.fields.aspect_ratio !== undefined) {
		let ratio: string | undefined;
		let label = "aspectRatio";
		if (aspect) ratio = aspect;
		else if (sizeDims) {
			ratio = `${sizeDims.width}:${sizeDims.height}`;
			label = "size";
		} else if (hasExpand) {
			if (!dims) throw new ToolError("media.image.outpaint needs the source image dimensions.");
			ratio = `${dims.width + sides.left + sides.right}:${dims.height + sides.top + sides.bottom}`;
			label = "expand";
		}
		if (ratio !== undefined) {
			const value = aspectFieldValue(schema.fields.aspect_ratio, ratio, note, label);
			if (value !== undefined) fields.aspect_ratio = value;
		} else if (request.aspectRatio === "auto") {
			const enums = stringEnums(schema.fields.aspect_ratio);
			if (enums.includes("auto")) fields.aspect_ratio = "auto";
			else note("ignored aspectRatio: auto is not supported by this model");
		}
		if (zoomOut !== undefined && schema.fields.zoom_out_percentage === undefined) {
			note("ignored zoomOut: not supported by this model");
		}
		if (resolution !== undefined && resolution !== "1K" && schema.fields.resolution === undefined) {
			note("ignored resolution: not supported by this model");
		}
		return fields;
	}

	if (resolution !== undefined && resolution !== "1K") note("ignored resolution: not supported by this model");
	return fields;
}

// ---------------------------------------------------------------------------
// Hosted input construction
// ---------------------------------------------------------------------------

function outputPathRasterFormat(outputPath: string | undefined): string | undefined {
	if (!outputPath || /[\\/]$/.test(outputPath)) return undefined;
	const name = outputPath.split(/[\\/]/).pop() ?? "";
	const extension = name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
	if (extension === "jpg" || extension === "jpeg" || extension === "png" || extension === "webp") return extension;
	return undefined;
}

function resolveOutputFormat(schema: RootSchema, value: string, note: Note, silent = false): string | undefined {
	const field = findField(schema, FORMAT_FIELDS);
	if (!field) return value;
	const enums = stringEnums(field.node);
	if (enums.length === 0) return value;
	const exact = enums.find(candidate => candidate.toLowerCase() === value.toLowerCase());
	if (exact) return exact;
	const jpegAlias = (text: string): boolean => text === "jpg" || text === "jpeg";
	if (jpegAlias(value)) {
		const alias = enums.find(candidate => jpegAlias(candidate.toLowerCase()));
		if (alias !== undefined) return alias;
	}
	if (!silent) note(`outputFormat: dropped ${value} (accepted: ${enums.join(", ")})`);
	return undefined;
}

function computeImageFields(
	action: MediaImageAction,
	schema: RootSchema,
	request: ImageRequest,
	model: string,
	note: Note,
): RawParams {
	const fields: RawParams = {};
	if (action === "gen") return fields;
	const plan = planImageSlots(schema);
	if (!plan.primary) {
		throw new ToolError(`Model ${model} cannot run ${action}: its schema has no image input field.`);
	}
	const routed = applyImageSlots(plan, request.images, request.references, note);
	for (const key in routed) fields[key] = routed[key];

	if (request.mask !== undefined) {
		const maskField = findField(schema, MASK_FIELDS);
		if (!maskField) {
			throw new ToolError(`Model ${model} does not accept a mask for ${action}.`);
		}
		fields[maskField.name] = toSchemaFileValue(request.mask);
	} else if (action === "inpaint") {
		throw new ToolError("media.image.inpaint requires a mask image.");
	}

	if (request.boxes !== undefined) {
		if (action !== "erase" || schema.fields.box_prompts === undefined) {
			throw new ToolError(`Model ${model} does not accept boxes for ${action}.`);
		}
		fields.box_prompts = request.boxes;
	}
	return fields;
}

function buildHostedInput(
	action: MediaImageAction,
	request: ImageRequest,
	entry: ModelSchemaEntry,
	dims: ImageDims | undefined,
): HealResult {
	const schema = entry.parsed;
	const canonicalAdjustments = [...request.adjustments];
	const params: RawParams = {};
	const bindings: FieldBinding<RawParams>[] = [];
	const handled = new Set<string>(["model", "outputPath", "silent", "extra"]);

	// Prompt, legacy structured fields, and style folding.
	let foldedStyle: string | undefined;
	if (request.style !== undefined) {
		handled.add("style");
		const styling = action === "gen" || action === "edit" || action === "inpaint";
		if (!styling) {
			canonicalAdjustments.push("ignored style: not supported by this model");
		} else {
			const styleField = schema.fields.style;
			if (styleField && styleAccepts(styleField, request.style)) {
				params.style = request.style;
				bindings.push({ param: "style", paths: ["style"], label: "style" });
			} else {
				foldedStyle = request.style;
				canonicalAdjustments.push(
					styleField
						? "style: folded into prompt (not in model style enum)"
						: "style: folded into prompt (model has no style field)",
				);
			}
		}
	}

	const promptValue =
		action === "erase" || action === "vectorize" ? undefined : composeHostedPrompt(request, foldedStyle);
	if (action === "erase") {
		if (request.prompt !== undefined) {
			params.prompt = request.prompt;
			bindings.push({ param: "prompt", paths: ERASE_PROMPT_PATHS, label: "prompt" });
			handled.add("prompt");
		}
	} else if (action === "vectorize") {
		if (request.prompt !== undefined) {
			canonicalAdjustments.push("ignored prompt: vectorize does not take a prompt");
			handled.add("prompt");
		}
	} else if (promptValue !== undefined && promptValue !== "") {
		params.prompt = promptValue;
		bindings.push({
			param: "prompt",
			paths: action === "inpaint" ? ["prompt"] : PROMPT_PATHS,
			required: action === "gen",
			label: "prompt",
		});
		handled.add("prompt");
	} else if (action === "gen") {
		throw new ToolError("media.image.gen requires a non-empty prompt.");
	}
	if (action === "gen" || action === "edit" || action === "inpaint") {
		for (const key of ["legacyAction", "scene", "composition", "lighting", "inImageText", "changes"]) {
			handled.add(key);
		}
	}

	// Common optional knobs map onto whatever fields the schema declares; others are reported dropped.
	if (action !== "vectorize") {
		const common: Array<[string, unknown, readonly string[]]> = [
			["negativePrompt", request.negativePrompt, ["negative_prompt"]],
			["seed", request.seed, ["seed"]],
			["guidanceScale", request.guidanceScale, ["guidance_scale", "cfg", "real_cfg_scale"]],
			["steps", request.steps, ["num_inference_steps"]],
			["strength", request.strength, ["strength", "noise_strength", "image_prompt_strength", "reference_strength"]],
		];
		for (const [param, value, paths] of common) {
			if (value === undefined) continue;
			params[param] = value;
			bindings.push({ param, paths, label: param });
			handled.add(param);
		}
	}

	// Billing guard and count binding.
	if (request.count !== undefined) {
		handled.add("count");
		if (action !== "vectorize") {
			params.count = request.count;
			bindings.push({ param: "count", paths: COUNT_FIELDS, label: "count" });
		} else {
			canonicalAdjustments.push("ignored count: not supported by this model");
		}
	} else if (action !== "vectorize") {
		const countField = findField(schema, COUNT_FIELDS);
		const countDefault = fieldDefault(countField?.node);
		if (countField && typeof countDefault === "number" && countDefault > 1) {
			params.count = 1;
			bindings.push({ param: "count", paths: [countField.name], label: "count" });
			handled.add("count");
			canonicalAdjustments.push(`${countField.name}: defaulted to 1 (model default is ${countDefault})`);
		}
	}

	// Output format heals jpg <-> jpeg, names accepted formats when unsupported, and follows outputPath extensions.
	if (request.outputFormat !== undefined) {
		handled.add("outputFormat");
		if (action === "vectorize") {
			if (request.outputFormat !== "svg") {
				canonicalAdjustments.push(`outputFormat: dropped ${request.outputFormat} (vectorize always produces SVG)`);
			}
		} else {
			const formatValue = resolveOutputFormat(schema, request.outputFormat, message =>
				canonicalAdjustments.push(message),
			);
			if (formatValue !== undefined) {
				params.outputFormat = formatValue;
				bindings.push({ param: "outputFormat", paths: FORMAT_FIELDS, label: "outputFormat" });
			}
		}
	} else if (action !== "vectorize") {
		const inferredFormat = outputPathRasterFormat(request.outputPath);
		if (inferredFormat !== undefined) {
			handled.add("outputFormat");
			if (findField(schema, FORMAT_FIELDS)) {
				const formatValue = resolveOutputFormat(schema, inferredFormat, () => {}, true);
				if (formatValue !== undefined) {
					params.outputFormat = formatValue;
					bindings.push({ param: "outputFormat", paths: FORMAT_FIELDS, label: "outputFormat" });
				}
			}
		}
	}

	// Action-specific declarative bindings.
	const addBinding = (param: string, paths: readonly string[], label: string, value: unknown): void => {
		if (value === undefined || handled.has(param)) return;
		params[param] = value;
		bindings.push({ param, paths, label });
		handled.add(param);
	};

	switch (action) {
		case "removeBg":
			addBinding("outputMask", ["output_mask"], "outputMask", request.outputMask);
			addBinding("refineForeground", ["refine_foreground"], "refineForeground", request.refineForeground);
			addBinding("cropToBbox", ["crop_to_bbox"], "cropToBbox", request.cropToBbox);
			break;
		case "upscale": {
			if (request.resemblance !== undefined) {
				let value = request.resemblance;
				const bounds = numericBounds(findField(schema, ["resemblance"])?.node);
				if (bounds.max !== undefined && bounds.max > 1 && value > 0 && value <= 1) {
					const scaled = Math.round(value * 100);
					canonicalAdjustments.push(`resemblance: scaled ${value} -> ${scaled}`);
					value = scaled;
				}
				params.resemblance = value;
				bindings.push({ param: "resemblance", paths: ["resemblance"], label: "resemblance" });
				handled.add("resemblance");
			}
			addBinding("scale", ["upscale_factor", "scale"], "scale", request.scale);
			addBinding("targetResolution", ["target_resolution"], "targetResolution", request.targetResolution);
			addBinding("creativity", ["creativity", "noise_scale"], "creativity", request.creativity);
			addBinding("detail", ["detail"], "detail", request.detail);
			addBinding("face", ["face"], "face", request.face);
			handled.add("mode");
			handled.add("seamless");
			break;
		}
		case "erase":
			addBinding("maskExpansion", ["mask_expansion", "dilate_pixels"], "maskExpansion", request.maskExpansion);
			addBinding("preserveAlpha", ["preserve_alpha"], "preserveAlpha", request.preserveAlpha);
			break;
		default:
			break;
	}

	// Geometry and images need schema inspection, recorded through FormBinder during binding.
	const needsStructured =
		action !== "gen" ||
		request.aspectRatio !== undefined ||
		request.resolution !== undefined ||
		request.size !== undefined;
	if (needsStructured) {
		const structuredParam = "__structured";
		params[structuredParam] = true;
		bindings.push({
			param: structuredParam,
			paths: [],
			bind: (_value, binder: FormBinder) => {
				const note: Note = message => binder.note(message);
				if (action !== "gen") {
					const imageFields = computeImageFields(action, schema, request, entry.id, note);
					for (const key in imageFields) {
						if (imageFields[key] === undefined) continue;
						binder.setHealed(key, imageFields[key], key);
					}
				}
				if (action === "gen" || action === "edit" || action === "inpaint" || action === "erase") {
					const shapeFields = computeShapeFields(schema, request, note);
					for (const key in shapeFields) {
						if (shapeFields[key] === undefined) continue;
						binder.setHealed(key, shapeFields[key], key);
					}
				}
				if (action === "outpaint") {
					const geoFields = computeOutpaintFields(schema, request, dims, note);
					for (const key in geoFields) {
						if (geoFields[key] === undefined) continue;
						binder.setHealed(key, geoFields[key], key);
					}
				}
				if (action === "upscale" && schema.fields.upscale_mode !== undefined) {
					const enums = stringEnums(schema.fields.upscale_mode);
					if (request.targetResolution !== undefined && enums.includes("target")) {
						binder.setHealed("upscale_mode", "target", "upscaleMode");
					} else if (request.scale !== undefined && enums.includes("factor")) {
						binder.setHealed("upscale_mode", "factor", "upscaleMode");
					}
				}
				return true;
			},
		});
	}

	if (action !== "gen") {
		for (const key of ["images", "references", "mask", "boxes"]) handled.add(key);
	}
	if (action === "outpaint") {
		handled.add("expand");
		handled.add("zoomOut");
	}

	// Any canonical optional knob not handled by this action is reported dropped without failing.
	const shapeActions =
		action === "gen" || action === "edit" || action === "inpaint" || action === "erase" || action === "outpaint";
	const leftovers: Array<[string, unknown, string]> = [
		["negativePrompt", request.negativePrompt, "negativePrompt"],
		["seed", request.seed, "seed"],
		["guidanceScale", request.guidanceScale, "guidanceScale"],
		["steps", request.steps, "steps"],
		["strength", request.strength, "strength"],
		["count", request.count, "count"],
		["aspectRatio", request.aspectRatio, "aspectRatio"],
		["resolution", request.resolution, "resolution"],
		["size", request.size, "size"],
		["scale", request.scale, "scale"],
		["targetResolution", request.targetResolution, "targetResolution"],
		["creativity", request.creativity, "creativity"],
		["resemblance", request.resemblance, "resemblance"],
		["detail", request.detail, "detail"],
		["face", request.face, "face"],
		["outputMask", request.outputMask, "outputMask"],
		["refineForeground", request.refineForeground, "refineForeground"],
		["cropToBbox", request.cropToBbox, "cropToBbox"],
		["maskExpansion", request.maskExpansion, "maskExpansion"],
		["preserveAlpha", request.preserveAlpha, "preserveAlpha"],
		["style", request.style, "style"],
		["mode", request.mode, "mode"],
		["seamless", request.seamless, "seamless"],
		["expand", request.expand, "expand"],
		["zoomOut", request.zoomOut, "zoomOut"],
		["references", request.references, "references"],
		["mask", request.mask, "mask"],
		["boxes", request.boxes, "boxes"],
		["changes", request.changes, "changes"],
		["scene", request.scene, "scene"],
		["composition", request.composition, "composition"],
		["lighting", request.lighting, "lighting"],
		["legacyAction", request.legacyAction, "action"],
		["inImageText", request.inImageText, "text"],
		["images", action === "gen" ? undefined : request.images, "images"],
	];
	for (const [key, value, label] of leftovers) {
		if (handled.has(key) || value === undefined) continue;
		if (Array.isArray(value) && value.length === 0) continue;
		if (key === "resolution" && value === "1K") continue;
		if (shapeActions && (key === "aspectRatio" || key === "size" || key === "resolution")) continue;
		canonicalAdjustments.push(`ignored ${label}: not supported by this model`);
	}

	const bound = bindForm(schema, params, bindings, request.extra);
	const combined: string[] = [];
	const seen = new Set<string>();
	for (const message of [...canonicalAdjustments, ...bound.adjustments]) {
		if (seen.has(message)) continue;
		seen.add(message);
		combined.push(message);
	}
	return { ...bound, adjustments: combined };
}

// ---------------------------------------------------------------------------
// Role-based provider path
// ---------------------------------------------------------------------------

function toRoleImageInput(ref: ImageRef): ImageInput {
	if (typeof ref === "string") {
		if (ref.startsWith("data:")) return { data: ref };
		return { path: ref };
	}
	if ("path" in ref) return { path: ref.path };
	if ("url" in ref) return { url: ref.url };
	return { data: ref.data, mime_type: ref.mimeType };
}

async function runRoleBasedImage(
	action: MediaImageAction,
	request: ImageRequest,
	ctx: MediaContext,
	callId: string,
	signal: AbortSignal | undefined,
): Promise<MediaActionOutcome> {
	const adjustments = [...request.adjustments];

	if (action === "edit" && (!request.prompt || request.prompt.trim() === "")) {
		throw new ToolError("media.image.edit requires a prompt when using a role-based image model.");
	}

	const unsupported: Array<[unknown, string]> = [
		[request.negativePrompt, "negativePrompt"],
		[request.seed, "seed"],
		[request.guidanceScale, "guidanceScale"],
		[request.steps, "steps"],
		[request.strength, "strength"],
		[request.resolution, "resolution"],
		[request.scale, "scale"],
		[request.targetResolution, "targetResolution"],
		[request.mode, "mode"],
		[request.seamless, "seamless"],
		[request.creativity, "creativity"],
		[request.resemblance, "resemblance"],
		[request.detail, "detail"],
		[request.face, "face"],
		[request.outputMask, "outputMask"],
		[request.refineForeground, "refineForeground"],
		[request.cropToBbox, "cropToBbox"],
		[request.maskExpansion, "maskExpansion"],
		[request.preserveAlpha, "preserveAlpha"],
		[request.expand, "expand"],
		[request.zoomOut, "zoomOut"],
		[request.boxes, "boxes"],
		[request.mask, "mask"],
	];
	for (const [value, label] of unsupported) {
		if (value !== undefined) adjustments.push(`ignored ${label}: not supported by role-based image models`);
	}

	let aspectRatio: string | undefined;
	if (request.aspectRatio !== undefined) {
		if (request.aspectRatio === "auto") {
			adjustments.push("ignored aspectRatio: auto is not supported by role-based image models");
		} else {
			aspectRatio = request.aspectRatio;
		}
	}

	let imageSize: string | undefined;
	if (request.size !== undefined) {
		const dims = parseWxH(request.size);
		if (dims) imageSize = `${dims.width}x${dims.height}`;
		else adjustments.push(`ignored size: ${request.size} is not supported by role-based image models`);
	}

	const roleImages: ImageInput[] = [];
	if (action === "edit") {
		for (const ref of request.images) roleImages.push(toRoleImageInput(ref));
		for (const ref of request.references) roleImages.push(toRoleImageInput(ref));
	}

	const params: ImageParams = {
		subject: request.prompt ?? "",
		action: request.legacyAction,
		scene: request.scene,
		composition: request.composition,
		lighting: request.lighting,
		style: request.style,
		text: request.inImageText,
		changes: request.changes,
		...(aspectRatio !== undefined && { aspect_ratio: aspectRatio }),
		...(imageSize !== undefined && { image_size: imageSize }),
		...(roleImages.length > 0 && { images: roleImages }),
		...(request.model !== undefined && { model: request.model }),
		...(request.outputPath !== undefined && { output_path: request.outputPath }),
		...(request.count !== undefined && { count: request.count }),
		...(request.outputFormat !== undefined && { output_format: request.outputFormat }),
		call_id: callId,
	};

	const outcome = await generateImageMedia(params, ctx, signal);
	const details = outcome.details;
	const files: MediaFile[] = [];
	for (const [index, filePath] of details.imagePaths.entries()) {
		let size = 0;
		try {
			size = (await fs.stat(filePath)).size;
		} catch {
			// The file is already reported by path; a vanished temp file still surfaces in imagePaths.
		}
		const meta = await readImageMetadata(filePath).catch(() => null);
		files.push({
			path: filePath,
			size,
			...(meta?.mimeType !== undefined && { contentType: meta.mimeType }),
			field: `images[${index}]`,
			...(meta?.width !== undefined && { width: meta.width }),
			...(meta?.height !== undefined && { height: meta.height }),
		});
	}

	const combined: string[] = [];
	const seen = new Set<string>();
	for (const message of [...adjustments, ...(details.adjustments ?? [])]) {
		if (seen.has(message)) continue;
		seen.add(message);
		combined.push(message);
	}
	const rawText = outcome.content.find((item): item is { type: "text"; text: string } => item.type === "text")?.text;
	let text = rawText ?? `Model: ${details.model}`;
	const adjustmentsLine = formatAdjustmentsLine(combined);
	if (adjustmentsLine && !text.includes("Adjusted:")) text = `${text}\n${adjustmentsLine}`;

	const resultDetails: MediaActionDetails = {
		files,
		model: details.model,
		provider: details.provider,
		...(details.responseText !== undefined && { text: details.responseText }),
		...(combined.length > 0 && { adjustments: combined }),
		...(details.usage !== undefined && { usage: details.usage }),
	};
	return {
		content: [{ type: "text", text }, ...(await inlineImages(files))],
		details: resultDetails,
	};
}

// ---------------------------------------------------------------------------
// Hosted fal path
// ---------------------------------------------------------------------------

function dataRefParts(ref: ImageRef): { mimeType: string; base64: string } | undefined {
	const parseDataUrl = (value: string): { mimeType: string; base64: string } | undefined => {
		const match = value.match(/^data:([^;]+);base64,(.+)$/);
		if (!match) return undefined;
		return { mimeType: match[1] ?? "image/png", base64: match[2] ?? "" };
	};
	if (typeof ref === "string") return ref.startsWith("data:") ? parseDataUrl(ref) : undefined;
	if ("data" in ref) {
		if (ref.data.startsWith("data:")) return parseDataUrl(ref.data);
		return { mimeType: ref.mimeType, base64: ref.data };
	}
	return undefined;
}

async function materializeDataRefs(request: ImageRequest, callId: string): Promise<MaterializedRequest> {
	const hasData = (ref: ImageRef | undefined): boolean => ref !== undefined && dataRefParts(ref) !== undefined;
	const needs =
		request.images.some(hasData) ||
		request.references.some(hasData) ||
		(request.mask !== undefined && hasData(request.mask));
	if (!needs) return { request, cleanup: async () => {} };

	const dir = path.join(os.tmpdir(), "omp-media", `inputs-${callId.replace(/[^\w-]/g, "_")}`);
	await fs.mkdir(dir, { recursive: true });
	let index = 0;
	const write = async (ref: ImageRef): Promise<ImageRef> => {
		const parts = dataRefParts(ref);
		if (!parts) return ref;
		const bytes = Buffer.from(parts.base64, "base64");
		if (bytes.length === 0) throw new ToolError("Image data is empty.");
		const extension = MIME_EXTENSIONS[parts.mimeType.toLowerCase()] ?? ".bin";
		const file = path.join(dir, `input-${index++}${extension}`);
		await fs.writeFile(file, bytes);
		return { path: file };
	};
	try {
		const images: ImageRef[] = [];
		for (const ref of request.images) images.push(await write(ref));
		const references: ImageRef[] = [];
		for (const ref of request.references) references.push(await write(ref));
		const mask = request.mask !== undefined ? await write(request.mask) : undefined;
		return {
			request: { ...request, images, references, mask },
			cleanup: async () => {
				await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
			},
		};
	} catch (error) {
		await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
		throw error;
	}
}

async function inspectImageDimensions(
	ref: ImageRef | undefined,
	cwd: string,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<ImageDims | undefined> {
	if (!ref) return undefined;
	const fromBytes = (bytes: Uint8Array): ImageDims | undefined => {
		const meta = parseImageMetadata(bytes);
		return meta?.width !== undefined && meta.height !== undefined
			? { width: meta.width, height: meta.height }
			: undefined;
	};
	const local = async (filePath: string): Promise<ImageDims | undefined> => {
		const resolved = await resolveReadPath(filePath, cwd);
		const meta = await readImageMetadata(resolved);
		return meta?.width !== undefined && meta.height !== undefined
			? { width: meta.width, height: meta.height }
			: undefined;
	};
	const remote = async (url: string): Promise<ImageDims | undefined> => {
		const response = await fetchImpl(url, { signal });
		if (!response.ok) return undefined;
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.length > MAX_ROLE_IMAGE_BYTES) return undefined;
		return fromBytes(buffer);
	};
	if (typeof ref === "string") {
		const data = dataRefParts(ref);
		if (data) return fromBytes(Buffer.from(data.base64, "base64"));
		if (/^https?:\/\//i.test(ref)) return remote(ref);
		return local(ref);
	}
	if ("path" in ref) {
		if (/^https?:\/\//i.test(ref.path)) return remote(ref.path);
		return local(ref.path);
	}
	if ("url" in ref) return remote(ref.url);
	const data = dataRefParts(ref);
	return data ? fromBytes(Buffer.from(data.base64, "base64")) : undefined;
}

function validateCustomWeights(model: string, request: ImageRequest): void {
	const extra = request.extra ?? {};
	if (model === "fal/lora/inpaint") {
		if (extra.model_name === undefined && extra.modelName === undefined) {
			throw new ToolError("fal/lora/inpaint requires extra.model_name (the base model to inpaint with).");
		}
	}
	if (model === "fal/flux-pro/v1/fill-finetuned") {
		const missing: string[] = [];
		if (extra.finetune_id === undefined && extra.finetuneId === undefined) missing.push("finetune_id");
		if (extra.finetune_strength === undefined && extra.finetuneStrength === undefined) {
			missing.push("finetune_strength");
		}
		if (missing.length > 0) {
			throw new ToolError(`fal/flux-pro/v1/fill-finetuned requires extra.${missing.join(" and extra.")}.`);
		}
	}
}

async function runHostedImage(
	action: MediaImageAction,
	request: ImageRequest,
	model: string,
	callId: string,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
	client: MediaJobClient = new MediaClient({
		authStorage: ctx.modelRegistry.authStorage,
		sessionId: ctx.sessionManager.getSessionId(),
		fetch: ctx.fetch,
	}),
): Promise<MediaActionOutcome> {
	throwIfAborted(signal);
	const cwd = ctx.sessionManager.getCwd();
	const entry = await getModelSchema(client, model, signal);
	validateHostedCapability(action, request, entry.parsed, model);
	validateCustomWeights(model, request);

	let dims: ImageDims | undefined;
	if (action === "outpaint" && needsOutpaintDimensions(entry.parsed, request)) {
		dims = await inspectImageDimensions(request.images[0], cwd, ctx.fetch ?? fetch, signal);
		if (!dims) {
			throw new ToolError(
				`media.image.outpaint on ${model} needs the source image dimensions; pass a local file or size=WIDTHxHEIGHT.`,
			);
		}
	}

	const materialized = await materializeDataRefs(request, callId);
	let capturedAdjustments: string[] = [];
	try {
		const outcome = await runBoundHostedJob(
			client,
			model,
			boundEntry => {
				const healed = buildHostedInput(action, materialized.request, boundEntry, dims);
				capturedAdjustments = healed.adjustments;
				return healed;
			},
			{ outputPath: request.outputPath, cwd, signal },
		);
		return await finalizeHostedOutcome(outcome, model, capturedAdjustments);
	} finally {
		await materialized.cleanup();
	}
}

async function finalizeHostedOutcome(
	outcome: MediaActionOutcome,
	model: string,
	capturedAdjustments: string[],
): Promise<MediaActionOutcome> {
	const details: MediaActionDetails = outcome.details ?? { files: [], model };
	const files: MediaFile[] = [];
	for (const file of details.files ?? []) {
		const meta = await readImageMetadata(file.path).catch(() => null);
		files.push({
			...file,
			...(file.contentType === undefined && meta?.mimeType !== undefined && { contentType: meta.mimeType }),
			...(file.width === undefined && meta?.width !== undefined && { width: meta.width }),
			...(file.height === undefined && meta?.height !== undefined && { height: meta.height }),
		});
	}
	const combined: string[] = [];
	const seen = new Set<string>();
	for (const message of [...(details.adjustments ?? []), ...capturedAdjustments]) {
		if (seen.has(message)) continue;
		seen.add(message);
		combined.push(message);
	}
	const nextDetails: MediaActionDetails = {
		...details,
		files,
		model: details.model || model,
		...(combined.length > 0 && { adjustments: combined }),
	};
	const adjustmentsLine = formatAdjustmentsLine(combined);
	if (adjustmentsLine) {
		const textItem = outcome.content.find((item): item is { type: "text"; text: string } => item.type === "text");
		if (textItem && !textItem.text.includes("Adjusted:")) {
			const content = outcome.content.map(item =>
				item === textItem ? { type: "text" as const, text: `${textItem.text}\n${adjustmentsLine}` } : item,
			);
			return { ...outcome, content, details: nextDetails };
		}
	}
	return { ...outcome, details: nextDetails };
}

/**
 * Run one `media.image` action: canonical options are healed against the chosen model's schema, then
 * dispatched to a role-based provider, a hosted fal model or an extension's provider.
 */
export async function runMediaImageAction(
	action: MediaImageAction,
	params: Record<string, unknown>,
	available: MediaAvailability,
	callId: string,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	const request = readRequest(action, params);
	let activeAction: MediaImageAction = action;
	let activeRequest = request;
	if (action === "edit" && request.mask !== undefined) {
		activeAction = "inpaint";
		activeRequest = routeEditWithMask(request);
	}
	validateCoreInputs(activeAction, activeRequest);

	// By the routed action: the image role names a generation model, so an edit with a mask does not use it.
	const route = resolveMediaRoute(`image.${activeAction}`, { model: activeRequest.model }, available, ctx);
	if (route?.kind === "extension") {
		return runHostedImage(activeAction, activeRequest, route.model, callId, ctx, signal, route.client);
	}
	if (route?.kind === "catalog" && activeRequest.model === undefined) {
		// The role lists job models too, which the catalog's own chain does not know.
		const failures: AggregateError[] = [];
		for (const entry of roleRoutes(`image.${activeAction}`, available, ctx).routes) {
			if (entry.kind !== "catalog") {
				const client = entry.kind === "extension" ? entry.client : undefined;
				return runHostedImage(activeAction, activeRequest, entry.model, callId, ctx, signal, client);
			}
			try {
				return await runRoleBasedImage(activeAction, { ...activeRequest, model: entry.model }, ctx, callId, signal);
			} catch (error) {
				if (!(error instanceof AggregateError)) throw error;
				failures.push(error);
			}
		}
		throw new AggregateError(
			failures.flatMap(({ errors }) => errors),
			failures.map(({ message }) => message).join("\n"),
		);
	}
	if (route) activeRequest = { ...activeRequest, model: route.model };

	const hostedImage = available.kinds.includes("image");
	const specialized = activeAction !== "gen" && activeAction !== "edit";
	const explicitModel = activeRequest.model;
	const normalizedModel = explicitModel !== undefined ? normalizeHostedModelId(explicitModel) : undefined;
	const hostedModel = normalizedModel?.startsWith("fal/") ? normalizedModel : undefined;

	if (specialized) {
		if (explicitModel !== undefined && !hostedModel) {
			throw new ToolError(
				`media.image.${activeAction} requires a hosted fal model (fal/<slug>); got ${JSON.stringify(explicitModel)}.`,
			);
		}
		if (!hostedImage) {
			throw new ToolError(
				`media.image.${activeAction} needs hosted image models; log in to Stencil Cloud (/login).`,
			);
		}
		const model = hostedModel ?? pickDefaultModel(activeRequest, activeAction);
		return runHostedImage(activeAction, activeRequest, model, callId, ctx, signal);
	}

	if (hostedModel) {
		if (!hostedImage) {
			throw new ToolError(`Model ${explicitModel} runs on hosted Stencil Cloud; log in to Stencil Cloud (/login).`);
		}
		return runHostedImage(activeAction, activeRequest, hostedModel, callId, ctx, signal);
	}

	if (explicitModel !== undefined) {
		if (available.image === undefined) {
			throw new ToolError("No image model can run; log in to a provider that has one.");
		}
		return runRoleBasedImage(activeAction, activeRequest, ctx, callId, signal);
	}

	if (available.image === "default") {
		return runRoleBasedImage(activeAction, activeRequest, ctx, callId, signal);
	}
	// The user chose a model: a hosted default would bill another company, unless the role names Stencil Cloud too.
	if (
		ctx.settings?.getModelRole("image")?.trim() &&
		!(hostedImage && roleProviders("image", ctx.settings).has(STENCIL_PROVIDER))
	) {
		throw new ToolError("No model of modelRoles.image can run now; log in to its provider or pass `model`.");
	}
	if (hostedImage) {
		const model = pickDefaultModel(activeRequest, activeAction);
		return runHostedImage(activeAction, activeRequest, model, callId, ctx, signal);
	}
	if (available.image === "explicit" || available.extensionJobs?.includes("image")) {
		throw new ToolError("No default image model is configured; pass `model`.");
	}
	throw new ToolError("No image model can run; log in to a provider that has one.");
}

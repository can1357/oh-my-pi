/**
 * The video side of media generation: `media.video.{gen,edit,extend,upscale,lipsync,interpolate}`.
 *
 * Stencil Cloud fal models run through the shared schema-guided binder (`bindForm` + `runBoundHostedJob`),
 * while OpenRouter `openrouter-video` models serve `gen` through `@oh-my-pi/pi-ai/video` with local files
 * inlined as MIME-sniffed data URIs. Every action heals its arguments to the resolved model schema, routes
 * an omitted model by anchors, and records concise adjustment notes for anything snapped or dropped.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { Model } from "@oh-my-pi/pi-ai";
import { MissingApiKeyError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import {
	downloadVideo,
	pollVideo,
	submitVideo,
	type VideoAspectRatio,
	type VideoFrameImage,
	type VideoGenerationRequest,
	type VideoInputReference,
	type VideoJob,
	type VideoOptions,
	type VideoResolution,
} from "@oh-my-pi/pi-ai/video";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { formatBytes, isRecord } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import type { ModelRegistry } from "../../config/model-registry";
import { resolveModelRoleValue } from "../../config/model-resolver";
import { settings as globalSettings, type Settings } from "../../config/settings";
import {
	JobAccountGoneError,
	MediaClient,
	type MediaJob,
	type MediaJobClient,
	POLL_FAILURES_MAX,
} from "../../stencil/media-client";
import { generatedMediaExtension, MEDIA_SNIFF_BYTES, mediaInputMime } from "../../utils/media-mime";
import { mediaDestination } from "../media-files";
import { formatPathRelativeToCwd, resolveReadPath } from "../path-utils";
import { renderError, throwIfAborted, ToolError } from "../tool-errors";
import {
	clampNumber,
	healValue,
	isArrayNode,
	isBooleanOnly,
	isDimensionsNode,
	isNumericNode,
	isTextualNode,
	leaves,
	nonNullLeaves,
	parseAspectRatio,
	parseDimensionPair,
	parseDurationSeconds,
	parseResolution,
	type HealResult,
	type RootSchema,
	type SchemaNode,
} from "./heal";
import { accountResolver, trackAccount } from "./job-account";
import { runBoundHostedJob } from "./job-runner";
import { resolveMediaRoute } from "./role-routing";
import type { ModelSchemaEntry } from "./schema-cache";
import { bindForm, bindMediaFiles, type FieldBinding, type FormBinder } from "./schema-fit";
import {
	type MediaActionDetails,
	type MediaActionOutcome,
	type MediaAvailability,
	type MediaContext,
	type MediaFile,
	normalizeHostedModelId,
	unwrapFileInput,
	unwrapFileInputList,
} from "./types";

/** Actions offered by `media.video`. */
export const MEDIA_VIDEO_ACTIONS = ["gen", "edit", "extend", "upscale", "lipsync", "interpolate"] as const;
/** One `media.video` action name. */
export type MediaVideoAction = (typeof MEDIA_VIDEO_ACTIONS)[number];

type Params = Record<string, unknown>;

const DEFAULT_OPENROUTER_VIDEO_MODEL = "google/veo-3.1";
const MAX_OPENROUTER_INLINE_BYTES = 20 * 1024 * 1024;
const OPENROUTER_POLL_START_MS = 1_000;
const OPENROUTER_POLL_MAX_MS = 5_000;
const OPENROUTER_POLL_GROWTH = 1.5;
const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_RETRY_MS = 1_000;
const EXTEND_DEFAULT_PROMPT = "Continue the video smoothly and naturally";

// Default models (normalized fal/<slug> ids).
const GEN_TEXT_MODEL = "fal/veo3.1/fast";
const GEN_IMAGE_MODEL = "fal/veo3.1/fast/image-to-video";
const GEN_FIRST_LAST_MODEL = "fal/veo3.1/fast/first-last-frame-to-video";
const GEN_REFERENCE_MODEL = "fal/veo3.1/fast/reference-to-video";
const GEN_REFERENCE_VIDEO_MODEL = "fal/wan/v2.7/reference-to-video";
const GEN_AUDIO_MODEL = "fal/ltx-2.3/audio-to-video";
const GEN_IMAGE_AUDIO_MODEL = "fal/wan/v2.7/image-to-video";

const EDIT_DEFAULT_MODEL = "fal/wan/v2.7/edit-video";
const EDIT_SWAP_MODEL = "fal/pixverse/swap";
const EDIT_MOTION_MODEL = "fal/kling-video/v3/pro/motion-control";
const EDIT_INPAINT_MODEL = "fal/void-video-inpainting";
const EDIT_MASK_VIDEO_MODEL = "fal/ltx-2.3-quality/inpaint";
const EDIT_RETAKE_MODEL = "fal/ltx-2.3/retake-video";
const EDIT_REFRAME_MODEL = "fal/ltx-2.3/reframe";
const EDIT_MULTI_REF_MODEL = "fal/kling-video/o3/pro/video-to-video/edit";

const EXTEND_DEFAULT_MODEL = "fal/veo3.1/fast/extend-video";
const EXTEND_BACKWARD_MODEL = "fal/ltx-2.3/extend-video";

const UPSCALE_DEFAULT_MODEL = "fal/seedvr/upscale/video";
const UPSCALE_LARGE_MODEL = "fal/bytedance-upscaler/upscale/video";

const LIPSYNC_VIDEO_MODEL = "fal/sync-lipsync/v2";
const LIPSYNC_IMAGE_MODEL = "fal/sync-lipsync/v3/image-to-video";
const LIPSYNC_PORTRAIT_PROMPT_MODEL = "fal/bytedance/omnihuman/v1.5";
const LIPSYNC_TEXT_MODEL = "fal/pixverse/lipsync";
const LIPSYNC_REACT_MODEL = "fal/sync-lipsync/react-1";

const INTERPOLATE_DEFAULT_MODEL = "fal/rife/video";
const INTERPOLATE_FRAMES_MODEL = "fal/rife/exr";

const IMAGE_EXTENSIONS: Readonly<Record<string, true>> = {
	".png": true,
	".jpg": true,
	".jpeg": true,
	".webp": true,
	".avif": true,
	".bmp": true,
	".gif": true,
	".tiff": true,
	".tif": true,
};

const VIDEO_EXTENSIONS: Readonly<Record<string, true>> = {
	".mp4": true,
	".mov": true,
	".webm": true,
	".mkv": true,
	".avi": true,
	".m4v": true,
	".mpeg": true,
	".mpg": true,
};

const OTHER_MEDIA_EXTENSIONS: Readonly<Record<string, true>> = {
	".exr": true,
	".wav": true,
	".mp3": true,
	".m4a": true,
	".flac": true,
	".ogg": true,
};

const TERMINAL_JOB_STATUSES: Readonly<Record<string, true>> = {
	completed: true,
	failed: true,
	cancelled: true,
	expired: true,
};

// ---------------------------------------------------------------------------
// Small value helpers
// ---------------------------------------------------------------------------

function snakeToCamel(key: string): string {
	if (!key.includes("_")) return key;
	return key.replace(/_+([a-zA-Z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

function hasText(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function booleanOf(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim().toLowerCase();
	if (["true", "yes", "on", "1"].includes(trimmed)) return true;
	if (["false", "no", "off", "0"].includes(trimmed)) return false;
	return undefined;
}

function numericOf(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed === "") return undefined;
	const num = Number(trimmed);
	return Number.isFinite(num) ? num : undefined;
}

function enumNorm(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
}

/** Normalize aspect-ratio aliases (`wide`, `portrait`, `square`, `adaptive`) to ratio tokens. */
function normalizeAspectRatioValue(value: unknown): { value: unknown; note?: string } {
	if (typeof value !== "string") return { value };
	const trimmed = value.trim();
	const lower = trimmed.toLowerCase();
	let mapped: string | undefined;
	if (["wide", "widescreen", "landscape", "horizontal"].includes(lower)) mapped = "16:9";
	else if (["portrait", "vertical", "tall"].includes(lower)) mapped = "9:16";
	else if (lower === "square") mapped = "1:1";
	else if (["auto", "adaptive", "match", "match_input", "original"].includes(lower)) mapped = "auto";
	if (mapped === undefined) return { value };
	return {
		value: mapped,
		...(trimmed.toLowerCase() !== mapped.toLowerCase() && { note: `aspectRatio "${trimmed}" → "${mapped}"` }),
	};
}

/** Options-object form is any plain object that is not a `{ path }` / `{ url }` file reference. */
function isOptionsRecord(value: unknown): value is Record<string, unknown> {
	if (!isRecord(value)) return false;
	if (typeof value.path === "string" || typeof value.url === "string") return false;
	return true;
}

/** Path extension of a media reference, ignoring URL query/hash and data-URI payloads. */
function mediaExtensionOf(value: string): string {
	const trimmed = value.trim();
	if (/^data:/i.test(trimmed)) return "";
	let candidate = trimmed;
	if (/^https?:\/\//i.test(trimmed)) {
		try {
			candidate = new URL(trimmed).pathname;
		} catch {
			candidate = trimmed.split("?")[0]?.split("#")[0] ?? trimmed;
		}
	} else {
		candidate = trimmed.split("?")[0]?.split("#")[0] ?? trimmed;
	}
	return path.extname(candidate).toLowerCase();
}

function looksLikeMediaRef(value: unknown): boolean {
	if (isRecord(value) && (typeof value.path === "string" || typeof value.url === "string")) return true;
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	if (trimmed === "") return false;
	if (/^(https?:\/\/|data:)/i.test(trimmed)) return true;
	const ext = mediaExtensionOf(trimmed);
	return (
		ext !== "" &&
		(Object.hasOwn(IMAGE_EXTENSIONS, ext) ||
			Object.hasOwn(VIDEO_EXTENSIONS, ext) ||
			Object.hasOwn(OTHER_MEDIA_EXTENSIONS, ext))
	);
}

function isVideoFileRef(value: unknown): boolean {
	let ref: string;
	if (isRecord(value) && (typeof value.path === "string" || typeof value.url === "string")) {
		ref = typeof value.path === "string" ? value.path : String(value.url);
	} else if (typeof value === "string") {
		ref = value;
	} else {
		return false;
	}
	const ext = mediaExtensionOf(ref);
	if (Object.hasOwn(VIDEO_EXTENSIONS, ext)) return true;
	if (Object.hasOwn(IMAGE_EXTENSIONS, ext)) return false;
	if (/^data:video\//i.test(ref.trim())) return true;
	if (/^https?:\/\//i.test(ref.trim())) return true;
	return ext === "" && !/\s/.test(ref.trim());
}

function firstDefined(...values: unknown[]): unknown {
	for (const value of values) if (value !== undefined && value !== null) return value;
	return undefined;
}

// ---------------------------------------------------------------------------
// Parameter normalization (snake_case, aliases, object-first invocation)
// ---------------------------------------------------------------------------

const POSITIONAL_KEYS: Record<MediaVideoAction, readonly string[]> = {
	gen: ["prompt"],
	edit: ["video", "prompt"],
	extend: ["video", "prompt"],
	upscale: ["video"],
	lipsync: ["target", "audio"],
	interpolate: ["video"],
};

const COMMON_ALIASES: Readonly<Record<string, string>> = {
	out: "outputPath",
	output: "outputPath",
	saveTo: "outputPath",
	path: "outputPath",
	neg: "negativePrompt",
	negative: "negativePrompt",
	frameRate: "fps",
	framesPerSecond: "fps",
	res: "resolution",
	targetResolution: "resolution",
	aspect: "aspectRatio",
	ratio: "aspectRatio",
	secs: "duration",
	seconds: "duration",
	length: "duration",
};

const FRAME_ALIASES: Readonly<Record<string, string>> = {
	img: "image",
	startFrame: "firstFrame",
	startImage: "firstFrame",
	firstImage: "firstFrame",
	inputImage: "image",
	endFrame: "lastFrame",
	endImage: "lastFrame",
	lastImage: "lastFrame",
	tailImage: "lastFrame",
	tailFrame: "lastFrame",
};

const ACTION_ALIASES: Record<MediaVideoAction, Readonly<Record<string, string>>> = {
	gen: {
		...COMMON_ALIASES,
		...FRAME_ALIASES,
		refs: "references",
		refImages: "references",
		referenceImages: "references",
		images: "references",
		withAudio: "generateAudio",
		sound: "generateAudio",
		enableAudio: "generateAudio",
	},
	edit: {
		...COMMON_ALIASES,
		...FRAME_ALIASES,
		refs: "references",
		refImages: "references",
		referenceImages: "references",
		images: "references",
		vid: "video",
		source: "video",
		inputVideo: "video",
		withAudio: "generateAudio",
		sound: "generateAudio",
		enableAudio: "generateAudio",
		preserveAudio: "keepAudio",
		keepOriginalSound: "keepAudio",
	},
	extend: {
		...COMMON_ALIASES,
		vid: "video",
		source: "video",
		inputVideo: "video",
		endFrame: "lastFrame",
		endImage: "lastFrame",
		lastImage: "lastFrame",
		tailImage: "lastFrame",
		tailFrame: "lastFrame",
		withAudio: "audio",
		sound: "audio",
		enableAudio: "audio",
	},
	upscale: {
		...COMMON_ALIASES,
		factor: "scale",
		scaleFactor: "scale",
		scaleRatio: "scale",
		upscaleFactor: "scale",
		vid: "video",
		source: "video",
		inputVideo: "video",
	},
	lipsync: {
		...COMMON_ALIASES,
		vid: "video",
		source: "video",
		inputVideo: "video",
		img: "image",
		portrait: "image",
		lipsyncMode: "syncMode",
		loopMode: "syncMode",
	},
	interpolate: {
		...COMMON_ALIASES,
		vid: "video",
		source: "video",
		inputVideo: "video",
		scale: "factor",
		scaleFactor: "factor",
		scaleRatio: "factor",
		upscaleFactor: "factor",
		numFrames: "insertedFrames",
	},
};

function normalizeParamKeys(input: Record<string, unknown>): Params {
	const out: Params = {};
	for (const key in input) {
		if (!Object.hasOwn(input, key)) continue;
		const value = input[key];
		if (value === undefined) continue;
		if (key === "extra") {
			if (isRecord(value)) out.extra = value;
			else if (value !== null) throw new ToolError("extra must be an object of model-specific fields.");
			continue;
		}
		out[snakeToCamel(key)] = value;
	}
	return out;
}

function normalizeVideoParams(action: MediaVideoAction, raw: Record<string, unknown>): Params {
	let params = normalizeParamKeys(raw);

	// Object-first invocation: gen({ prompt, image }), edit({ video, prompt }), upscale({ video, scale }), ...
	for (const key of POSITIONAL_KEYS[action]) {
		const value = params[key];
		if (!isOptionsRecord(value)) continue;
		const { [key]: _unpacked, ...rest } = params;
		params = { ...normalizeParamKeys(value), ...rest };
		break;
	}

	const aliases = ACTION_ALIASES[action];
	for (const alias in aliases) {
		if (!Object.hasOwn(params, alias)) continue;
		const canonical = aliases[alias];
		if (canonical === undefined) continue;
		if (params[canonical] === undefined) params[canonical] = params[alias];
		delete params[alias];
	}

	if (action === "gen" || action === "edit" || action === "extend") {
		if (params.prompt !== undefined && params.prompt !== null && typeof params.prompt !== "string") {
			throw new ToolError("prompt must be a string.");
		}
	}
	if (action === "gen" && params.image === undefined && params.firstFrame !== undefined) {
		params.image = params.firstFrame;
	}
	return params;
}

/** Split `gen`'s `audio` option into generated-audio boolean and driving-audio file input. */
function genAudioParts(params: Params): { audioFile: unknown; generateAudio: boolean | undefined } {
	const generateAudio = params.generateAudio !== undefined ? booleanOf(params.generateAudio) : undefined;
	if (params.generateAudio !== undefined && generateAudio === undefined) {
		throw new ToolError(`generateAudio must be boolean-like, got ${JSON.stringify(params.generateAudio)}.`);
	}
	const raw = params.audio;
	if (raw === undefined || raw === null) return { audioFile: undefined, generateAudio };
	const asBool = booleanOf(raw);
	if (asBool !== undefined) return { audioFile: undefined, generateAudio: generateAudio ?? asBool };
	if (unwrapFileInput(raw) !== undefined) return { audioFile: raw, generateAudio };
	throw new ToolError(
		"audio must be a boolean or an audio file path/URL (use generateAudio for the boolean alongside a driving audio file).",
	);
}

// ---------------------------------------------------------------------------
// Anchor routing (omitted `model`, Stencil Cloud)
// ---------------------------------------------------------------------------

function routeGenModel(params: Params): string {
	const { audioFile } = genAudioParts(params);
	const image = firstDefined(params.image, params.firstFrame);
	const lastFrame = params.lastFrame;
	const references = unwrapFileInputList(params.references);
	const referenceVideos = unwrapFileInputList(params.referenceVideos);
	const prompt = hasText(params.prompt) ? params.prompt : undefined;
	if (lastFrame !== undefined && image !== undefined) return GEN_FIRST_LAST_MODEL;
	if (referenceVideos.length > 0) return GEN_REFERENCE_VIDEO_MODEL;
	if (references.length > 0) return GEN_REFERENCE_MODEL;
	if (audioFile !== undefined) {
		if (image !== undefined && (prompt !== undefined || lastFrame !== undefined)) return GEN_IMAGE_AUDIO_MODEL;
		return GEN_AUDIO_MODEL;
	}
	if (lastFrame !== undefined) return GEN_IMAGE_AUDIO_MODEL;
	if (image !== undefined) return GEN_IMAGE_MODEL;
	return GEN_TEXT_MODEL;
}

function routeEditModel(params: Params): string {
	const hasPrompt = hasText(params.prompt);
	if (params.image !== undefined && (params.orientation !== undefined || !hasPrompt)) {
		return params.orientation !== undefined ? EDIT_MOTION_MODEL : EDIT_SWAP_MODEL;
	}
	if (params.mask !== undefined) {
		return isVideoFileRef(params.mask) ? EDIT_MASK_VIDEO_MODEL : EDIT_INPAINT_MODEL;
	}
	if (params.startTime !== undefined) return EDIT_RETAKE_MODEL;
	if (params.aspectRatio !== undefined && !hasPrompt) return EDIT_REFRAME_MODEL;
	if (unwrapFileInputList(params.references).length > 1) return EDIT_MULTI_REF_MODEL;
	return EDIT_DEFAULT_MODEL;
}

function routeExtendModel(params: Params): string {
	const direction = typeof params.direction === "string" ? params.direction.trim().toLowerCase() : "";
	if (["backward", "back", "before", "start", "prepend", "reverse"].includes(direction)) {
		return EXTEND_BACKWARD_MODEL;
	}
	return EXTEND_DEFAULT_MODEL;
}

function routeUpscaleModel(params: Params): string {
	const parsedResolution = parseResolution(params.resolution);
	if (parsedResolution && parsedResolution.height >= 3240) return UPSCALE_LARGE_MODEL;
	const fps = numericOf(params.fps);
	if (fps !== undefined && fps > 60) return UPSCALE_LARGE_MODEL;
	return UPSCALE_DEFAULT_MODEL;
}

function routeLipsyncModel(params: Params, isImage: boolean): string {
	if (hasText(params.text) && params.audio === undefined) return LIPSYNC_TEXT_MODEL;
	if (isImage) {
		if (hasText(params.prompt) || params.resolution !== undefined) return LIPSYNC_PORTRAIT_PROMPT_MODEL;
		return LIPSYNC_IMAGE_MODEL;
	}
	if (params.emotion !== undefined) return LIPSYNC_REACT_MODEL;
	return LIPSYNC_VIDEO_MODEL;
}

function routeInterpolateModel(params: Params): string {
	return Array.isArray(params.video) ? INTERPOLATE_FRAMES_MODEL : INTERPOLATE_DEFAULT_MODEL;
}

function routeStencilModel(action: MediaVideoAction, params: Params, lipsyncIsImage: boolean): string {
	switch (action) {
		case "gen":
			return routeGenModel(params);
		case "edit":
			return routeEditModel(params);
		case "extend":
			return routeExtendModel(params);
		case "upscale":
			return routeUpscaleModel(params);
		case "lipsync":
			return routeLipsyncModel(params, lipsyncIsImage);
		case "interpolate":
			return routeInterpolateModel(params);
	}
}

// ---------------------------------------------------------------------------
// Target classification (lipsync)
// ---------------------------------------------------------------------------

async function fileSniffKind(filePath: string): Promise<"image" | "video" | undefined> {
	try {
		const handle = await fs.open(filePath, "r");
		try {
			const buffer = Buffer.alloc(MEDIA_SNIFF_BYTES);
			const { bytesRead } = await handle.read(buffer, 0, MEDIA_SNIFF_BYTES, 0);
			const mime = mediaInputMime(buffer.subarray(0, bytesRead), path.extname(filePath));
			if (!mime) return undefined;
			if (mime.startsWith("image/")) return "image";
			if (mime.startsWith("video/")) return "video";
			return undefined;
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

async function classifyLipsyncTarget(target: unknown, cwd: string): Promise<"image" | "video"> {
	const raw = unwrapFileInput(target);
	if (raw === undefined) throw new ToolError("media.video.lipsync target must be a video or portrait image path/URL.");
	const trimmed = raw.trim();
	if (/^data:image\//i.test(trimmed)) return "image";
	if (/^data:video\//i.test(trimmed)) return "video";
	const ext = mediaExtensionOf(trimmed);
	if (ext !== "" && Object.hasOwn(IMAGE_EXTENSIONS, ext)) return "image";
	if (ext !== "" && Object.hasOwn(VIDEO_EXTENSIONS, ext)) return "video";
	if (!/^(https?:\/\/|data:)/i.test(trimmed)) {
		let resolved: string | undefined;
		try {
			resolved = await resolveReadPath(trimmed, cwd);
		} catch {
			resolved = undefined;
		}
		if (resolved) {
			const kind = await fileSniffKind(resolved);
			if (kind) return kind;
		}
	}
	return "video";
}

// ---------------------------------------------------------------------------
// Availability and OpenRouter model lookup
// ---------------------------------------------------------------------------

function openRouterVideoPool(registry: ModelRegistry): Model[] {
	// Stencil also speaks this wire, but its fal models use the job route and the hosted roster gate.
	return registry
		.getAvailable("all")
		.filter(model => model.api === "openrouter-video" && model.provider !== STENCIL_PROVIDER);
}

/** Whether an authenticated OpenRouter `openrouter-video` model is reachable in this session. */
export function openrouterVideoAvailable(
	settingsInstance: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): boolean {
	const offline = cfgOffline.get(settingsInstance);
	return openRouterVideoPool(registry).some(
		model => (!offline || model.provider === sessionModel?.provider) && registry.hasConfiguredAuth(model),
	);
}

/** Name of the provider that runs a model; other providers than OpenRouter speak its video wire too. */
function providerLabel(provider: string): string {
	return getProviderDefinition(provider)?.name ?? provider;
}

/** Models on OpenRouter's video wire this session may use. */
function usableVideoModels(ctx: MediaContext, settingsInstance: Settings): Model[] {
	const pool = openRouterVideoPool(ctx.modelRegistry);
	return cfgOffline.get(settingsInstance) ? pool.filter(model => model.provider === ctx.model?.provider) : pool;
}

/** The model `selector` names: `provider/id` before a bare id, which another provider may list too. */
function findVideoModel(selector: string, pool: Model[], settingsInstance: Settings): Model | undefined {
	return (
		pool.find(entry => `${entry.provider}/${entry.id}` === selector) ??
		pool.find(entry => entry.id === selector) ??
		resolveModelRoleValue(selector, pool, { settings: settingsInstance }).model
	);
}

function resolveOpenRouterVideoModel(
	requested: string | undefined,
	ctx: MediaContext,
	settingsInstance: Settings,
): Model {
	const registry = ctx.modelRegistry;
	const pool = usableVideoModels(ctx, settingsInstance);
	if (pool.length === 0) {
		throw new ToolError(
			"OpenRouter has no available video models in this session; log in to OpenRouter (/login openrouter) or pass a fal/* model on Stencil Cloud.",
		);
	}
	let model: Model | undefined;
	if (requested !== undefined) {
		model = findVideoModel(requested.trim(), pool, settingsInstance);
		if (!model) {
			throw new ToolError(
				`Unknown video model "${requested}". Available: ${pool.map(entry => `${entry.provider}/${entry.id}`).join(", ")}.`,
			);
		}
	} else {
		model =
			pool.find(entry => entry.id === DEFAULT_OPENROUTER_VIDEO_MODEL) ??
			pool.find(entry => registry.hasConfiguredAuth(entry)) ??
			pool[0]!;
	}
	if (!registry.hasConfiguredAuth(model)) {
		throw new ToolError(
			`No credentials are configured for ${model.provider}/${model.id}; log in to ${providerLabel(model.provider)} (/login ${model.provider}) or set its API key.`,
		);
	}
	return model;
}

// ---------------------------------------------------------------------------
// OpenRouter input encoding and request building
// ---------------------------------------------------------------------------

async function encodeOpenRouterMedia(value: unknown, cwd: string, label: string): Promise<string> {
	const raw = unwrapFileInput(value);
	if (raw === undefined) throw new ToolError(`Expected a file path or URL for ${label}.`);
	const trimmed = raw.trim();
	if (/^(https?:\/\/|data:)/i.test(trimmed)) return trimmed;
	let resolved: string;
	try {
		resolved = await resolveReadPath(trimmed, cwd);
	} catch (error) {
		throw new ToolError(
			`Cannot read ${label} "${trimmed}": ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const stat = await fs.stat(resolved).catch(() => undefined);
	if (!stat || !stat.isFile()) throw new ToolError(`${label} "${trimmed}" is not a readable file.`);
	if (stat.size > MAX_OPENROUTER_INLINE_BYTES) {
		throw new ToolError(
			`${label} "${trimmed}" is ${formatBytes(stat.size)}; inline inputs are capped at ${formatBytes(MAX_OPENROUTER_INLINE_BYTES)}.`,
		);
	}
	const bytes = await fs.readFile(resolved);
	const mime = mediaInputMime(bytes.subarray(0, MEDIA_SNIFF_BYTES), path.extname(resolved));
	if (!mime) {
		throw new ToolError(
			`Cannot determine the media type of ${label} "${trimmed}"; expected an image, audio or video file.`,
		);
	}
	return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

const OPENROUTER_RESOLUTIONS: readonly { label: VideoResolution; height: number }[] = [
	{ label: "360p", height: 360 },
	{ label: "480p", height: 480 },
	{ label: "720p", height: 720 },
	{ label: "768p", height: 768 },
	{ label: "1080p", height: 1080 },
	{ label: "2K", height: 1440 },
	{ label: "4K", height: 2160 },
];

const OPENROUTER_ASPECT_RATIOS: readonly VideoAspectRatio[] = [
	"16:9",
	"9:16",
	"1:1",
	"4:3",
	"3:4",
	"3:2",
	"2:3",
	"21:9",
	"9:21",
];

function snapOpenRouterResolution(value: unknown): { value: VideoResolution; note?: string } | undefined {
	let height: number | undefined;
	if (typeof value === "number") {
		height = parseResolution(value)?.height;
	} else if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed === "") return undefined;
		if (/^1k$/i.test(trimmed)) return { value: "1K" };
		const exact = OPENROUTER_RESOLUTIONS.find(tier => tier.label.toLowerCase() === trimmed.toLowerCase());
		if (exact) return { value: exact.label };
		height = parseResolution(trimmed)?.height;
	}
	if (height === undefined) return undefined;
	let best = OPENROUTER_RESOLUTIONS[0]!;
	let bestDist = Number.POSITIVE_INFINITY;
	for (const tier of OPENROUTER_RESOLUTIONS) {
		const dist = Math.abs(Math.log(height / tier.height));
		if (dist < bestDist || (dist === bestDist && tier.height < best.height)) {
			best = tier;
			bestDist = dist;
		}
	}
	return { value: best.label, note: `resolution ${JSON.stringify(value)} → "${best.label}"` };
}

function snapOpenRouterAspectRatio(value: unknown): { value?: VideoAspectRatio; note?: string } {
	const normalized = normalizeAspectRatioValue(value);
	if (typeof normalized.value !== "string") {
		return { note: normalized.note ?? `ignored aspectRatio ${JSON.stringify(value)}: expected a ratio like "16:9"` };
	}
	const trimmed = normalized.value.trim();
	if (/^(auto|adaptive|match|match_input|original)$/i.test(trimmed)) {
		return normalized.note ? { note: normalized.note } : {};
	}
	const parsed = parseAspectRatio(trimmed);
	if (!parsed) {
		return { note: `ignored aspectRatio ${JSON.stringify(value)}: expected a ratio like "16:9"` };
	}
	const targetRatio = parsed.width / parsed.height;
	for (const label of OPENROUTER_ASPECT_RATIOS) {
		const candidate = parseAspectRatio(label);
		if (!candidate) continue;
		const candidateRatio = candidate.width / candidate.height;
		if (Math.abs(targetRatio - candidateRatio) <= 1e-6 * Math.max(1, targetRatio, candidateRatio)) {
			const note = normalized.note ?? (trimmed !== label ? `aspectRatio "${trimmed}" → "${label}"` : undefined);
			return { value: label, ...(note !== undefined && { note }) };
		}
	}
	let best: VideoAspectRatio = OPENROUTER_ASPECT_RATIOS[0]!;
	let bestDist = Number.POSITIVE_INFINITY;
	for (const label of OPENROUTER_ASPECT_RATIOS) {
		const candidate = parseAspectRatio(label);
		if (!candidate) continue;
		const dist = Math.abs(Math.log(targetRatio / (candidate.width / candidate.height)));
		if (dist < bestDist) {
			best = label;
			bestDist = dist;
		}
	}
	return { value: best, note: `aspectRatio "${trimmed}" → "${best}" (nearest supported ratio)` };
}

function applyOpenRouterExtra(
	extra: Record<string, unknown>,
	request: VideoGenerationRequest,
	adjustments: string[],
): void {
	let providerOptions: Record<string, unknown> | undefined;
	for (const rawKey in extra) {
		if (!Object.hasOwn(extra, rawKey)) continue;
		const value = extra[rawKey];
		if (value === undefined) continue;
		const key = snakeToCamel(rawKey);
		switch (key) {
			case "prompt":
				if (typeof value === "string") request.prompt = value;
				else adjustments.push("ignored extra.prompt: expected a string");
				break;
			case "size":
				if (typeof value === "string") request.size = value;
				else adjustments.push("ignored extra.size: expected a string");
				break;
			case "callbackUrl":
				if (typeof value === "string") request.callbackUrl = value;
				break;
			case "previousJobId":
				if (typeof value === "string") request.previousJobId = value;
				break;
			case "trace":
				if (isRecord(value)) request.trace = value;
				break;
			case "user":
				if (typeof value === "string") request.user = value;
				break;
			case "creativity": {
				const num = numericOf(value);
				if (num !== undefined) request.creativity = num;
				else adjustments.push("ignored extra.creativity: expected a number");
				break;
			}
			case "upscaleFactor": {
				const num = numericOf(value);
				if (num !== undefined) request.upscaleFactor = num;
				else adjustments.push("ignored extra.upscaleFactor: expected a number");
				break;
			}
			case "seed": {
				const num = numericOf(value);
				if (num !== undefined) request.seed = Math.round(num);
				else adjustments.push("ignored extra.seed: expected a number");
				break;
			}
			case "duration": {
				const seconds = parseDurationSeconds(value);
				if (seconds !== undefined && seconds > 0) request.duration = seconds;
				else adjustments.push(`ignored extra.duration ${JSON.stringify(value)}: expected seconds`);
				break;
			}
			case "resolution": {
				const snapped = snapOpenRouterResolution(value);
				if (snapped) {
					request.resolution = snapped.value;
					if (snapped.note) adjustments.push(snapped.note);
				} else {
					adjustments.push(`ignored extra.resolution ${JSON.stringify(value)}: not a recognized tier`);
				}
				break;
			}
			case "aspectRatio": {
				const snapped = snapOpenRouterAspectRatio(value);
				if (snapped.value) request.aspectRatio = snapped.value;
				if (snapped.note) adjustments.push(snapped.note);
				break;
			}
			case "generateAudio": {
				const bool = booleanOf(value);
				if (bool !== undefined) request.generateAudio = bool;
				else adjustments.push("ignored extra.generateAudio: expected a boolean");
				break;
			}
			default:
				providerOptions ??= {};
				providerOptions[rawKey] = value;
				break;
		}
	}
	if (providerOptions) request.provider = { options: providerOptions };
}

async function buildOpenRouterRequest(
	params: Params,
	cwd: string,
	sessionId: string | undefined,
): Promise<{ request: VideoGenerationRequest; adjustments: string[] }> {
	const adjustments: string[] = [];
	const request: VideoGenerationRequest = {};

	if (hasText(params.prompt)) request.prompt = params.prompt;

	const { audioFile, generateAudio } = genAudioParts(params);
	const frameImages: VideoFrameImage[] = [];
	const imageRef = firstDefined(params.image, params.firstFrame);
	if (imageRef !== undefined) {
		const url = await encodeOpenRouterMedia(imageRef, cwd, "image");
		frameImages.push({ type: "image_url", imageUrl: { url }, frameType: "first_frame" });
	}
	if (params.lastFrame !== undefined) {
		const url = await encodeOpenRouterMedia(params.lastFrame, cwd, "lastFrame");
		frameImages.push({ type: "image_url", imageUrl: { url }, frameType: "last_frame" });
	}
	if (frameImages.length > 0) request.frameImages = frameImages;

	const inputReferences: VideoInputReference[] = [];
	for (const reference of unwrapFileInputList(params.references)) {
		const url = await encodeOpenRouterMedia(reference, cwd, "reference");
		inputReferences.push({ type: "image_url", imageUrl: { url } });
	}
	for (const reference of unwrapFileInputList(params.referenceVideos)) {
		const url = await encodeOpenRouterMedia(reference, cwd, "referenceVideo");
		inputReferences.push({ type: "video_url", videoUrl: { url } });
	}
	if (audioFile !== undefined) {
		const url = await encodeOpenRouterMedia(audioFile, cwd, "audio");
		inputReferences.push({ type: "audio_url", audioUrl: { url } });
	}
	if (inputReferences.length > 0) request.inputReferences = inputReferences;

	if (generateAudio !== undefined) request.generateAudio = generateAudio;

	if (params.duration !== undefined) {
		const seconds = parseDurationSeconds(params.duration);
		if (seconds !== undefined && seconds > 0) request.duration = seconds;
		else adjustments.push(`ignored duration ${JSON.stringify(params.duration)}: expected positive seconds`);
	}

	if (params.resolution !== undefined) {
		const snapped = snapOpenRouterResolution(params.resolution);
		if (snapped) {
			request.resolution = snapped.value;
			if (snapped.note) adjustments.push(snapped.note);
		} else {
			adjustments.push(`ignored resolution ${JSON.stringify(params.resolution)}: not a recognized resolution tier`);
		}
	}

	if (params.aspectRatio !== undefined) {
		const snapped = snapOpenRouterAspectRatio(params.aspectRatio);
		if (snapped.value) request.aspectRatio = snapped.value;
		if (snapped.note) adjustments.push(snapped.note);
	}

	if (params.seed !== undefined) {
		const seed = numericOf(params.seed);
		if (seed !== undefined) request.seed = Math.round(seed);
		else adjustments.push(`ignored seed ${JSON.stringify(params.seed)}: expected a number`);
	}

	if (isRecord(params.extra)) applyOpenRouterExtra(params.extra, request, adjustments);
	if (sessionId !== undefined) request.sessionId = sessionId;
	return { request, adjustments };
}

// ---------------------------------------------------------------------------
// OpenRouter execution (submit -> poll -> download -> save)
// ---------------------------------------------------------------------------

async function streamToFile(body: ReadableStream<Uint8Array>, file: string): Promise<number> {
	assertNotHeldOpen(file);
	await fs.mkdir(path.dirname(file), { recursive: true });
	const part = `${file}.${crypto.randomUUID().slice(0, 8)}.part`;
	try {
		let size = 0;
		const handle = await fs.open(part, "wx");
		try {
			for await (const chunk of body) {
				await handle.appendFile(chunk);
				size += chunk.length;
			}
		} finally {
			await handle.close();
		}
		await fs.rename(part, file);
		return size;
	} catch (error) {
		await fs.rm(part, { force: true });
		throw error;
	}
}

/** Whether asking again cannot help. The login did start the job, so a refusal of it can pass. */
function isPermanentPollError(error: unknown): boolean {
	if (!(error instanceof ProviderHttpError)) return false;
	const { status } = error;
	return status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429;
}

async function waitForOpenRouterVideo(model: Model, initial: VideoJob, options: VideoOptions): Promise<VideoJob> {
	let failures = 0;
	let job = initial;
	let delay = OPENROUTER_POLL_START_MS;
	while (!Object.hasOwn(TERMINAL_JOB_STATUSES, job.status)) {
		throwIfAborted(options.signal);
		await scheduler.wait(delay, { signal: options.signal });
		delay = Math.min(OPENROUTER_POLL_MAX_MS, Math.round(delay * OPENROUTER_POLL_GROWTH));
		try {
			job = await pollVideo(model, job.id, options);
			failures = 0;
		} catch (error) {
			if (options.signal?.aborted || error instanceof MissingApiKeyError) throw error;
			if (isPermanentPollError(error) || ++failures === POLL_FAILURES_MAX) {
				throw new ToolError(
					`Lost track of ${providerLabel(model.provider)} video job ${job.id}, which may still run and be billed: ${renderError(error)}`,
				);
			}
		}
	}
	if (job.status !== "completed") {
		const reason = job.error ?? (job.status === "cancelled" ? "it was cancelled" : "no reason given");
		throw new ToolError(
			`${providerLabel(model.provider)} video job ${job.id} ${job.status} (${model.id}): ${reason}`,
		);
	}
	return job;
}

async function downloadOpenRouterVideoFile(
	model: Model,
	job: VideoJob,
	options: VideoOptions,
	outputPath: string | undefined,
	cwd: string,
	callId: string,
	signal: AbortSignal | undefined,
): Promise<MediaFile> {
	for (let attempt = 1; ; attempt++) {
		try {
			const content = await downloadVideo(model, job.id, options);
			const extension = generatedMediaExtension(content.contentType) ?? ".mp4";
			const destination = await mediaDestination(outputPath, cwd, `video-${callId || job.id}`);
			const file = await destination("video", 0, extension);
			const size = await streamToFile(content.body, file);
			return {
				path: file,
				size,
				...(content.contentType && { contentType: content.contentType }),
				field: "video",
			};
		} catch (error) {
			if (signal?.aborted || error instanceof MissingApiKeyError) throw error;
			if (attempt >= DOWNLOAD_ATTEMPTS) {
				throw new ToolError(
					`Could not download ${providerLabel(model.provider)} video job ${job.id}, which finished and may be billed: ${renderError(error)}`,
				);
			}
			await scheduler.wait(DOWNLOAD_RETRY_MS, { signal });
		}
	}
}

async function runOpenRouterGen(
	params: Params,
	model: Model,
	outputPath: string | undefined,
	callId: string,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
): Promise<MediaActionOutcome> {
	const cwd = ctx.sessionManager.getCwd();
	const sessionId = ctx.sessionManager.getSessionId();
	const { request, adjustments } = await buildOpenRouterRequest(params, cwd, sessionId);
	const modelForRequest: Model = {
		...model,
		resolveHeaders: (requestSignal?: AbortSignal) => ctx.modelRegistry.resolveModelHeaders(model, requestSignal),
	};
	const submitter = trackAccount(ctx.modelRegistry, model.provider, ctx.modelRegistry.resolver(model, sessionId));
	const submitOptions: VideoOptions = {
		apiKey: submitter.key,
		fetch: ctx.fetch ?? fetch,
		sessionId,
		...(signal !== undefined && { signal }),
	};
	const submitted = await submitVideo(modelForRequest, request, submitOptions);
	// Another login cannot see the job.
	const options: VideoOptions = {
		...submitOptions,
		apiKey: accountResolver(ctx.modelRegistry, model.provider, submitter.account!),
	};
	let job: VideoJob;
	let file: MediaFile;
	try {
		job = await waitForOpenRouterVideo(modelForRequest, submitted, options);
		file = await downloadOpenRouterVideoFile(modelForRequest, job, options, outputPath, cwd, callId, signal);
	} catch (error) {
		if (!(error instanceof MissingApiKeyError)) throw error;
		throw new JobAccountGoneError(providerLabel(model.provider), submitted.id, "account", "");
	}

	const facts = [file.contentType, formatBytes(file.size), file.field].filter(Boolean).join(", ");
	const lines = [
		`Model: ${model.id} (${providerLabel(model.provider)})`,
		`Job: ${job.id}`,
		"Saved 1 file(s):",
		`  ${formatPathRelativeToCwd(file.path, cwd)} (${facts})`,
		...(adjustments.length > 0 ? [`Adjusted: ${adjustments.join("; ")}`] : []),
	];
	const text = lines.join("\n");
	const raw: Record<string, unknown> = {};
	let hasRaw = false;
	if (job.usage !== undefined) {
		raw.usage = job.usage;
		hasRaw = true;
	}
	if (job.contentUrls !== undefined) {
		raw.contentUrls = job.contentUrls;
		hasRaw = true;
	}
	if (job.generationId !== undefined) {
		raw.generationId = job.generationId;
		hasRaw = true;
	}
	if (job.pollingUrl !== undefined) {
		raw.pollingUrl = job.pollingUrl;
		hasRaw = true;
	}
	raw.status = job.status;
	hasRaw = true;
	const details: MediaActionDetails = {
		files: [file],
		model: model.id,
		provider: model.provider,
		jobId: job.id,
		status: mediaJobStatusOf(job.status),
		text,
		...(adjustments.length > 0 && { adjustments }),
		...(hasRaw && { raw }),
	};
	return { content: [{ type: "text", text }], details };
}

// ---------------------------------------------------------------------------
// Schema helpers for the Stencil Cloud binder
// ---------------------------------------------------------------------------

function mediaJobStatusOf(status: VideoJob["status"]): MediaJob["status"] {
	switch (status) {
		case "completed":
			return "succeeded";
		case "queued":
			return "queued";
		case "processing":
		case "pending":
		case "in_progress":
			return "running";
		case "failed":
		case "expired":
			return "failed";
		case "cancelled":
			return "cancelled";
	}
}

function lookupSchemaPath(schema: RootSchema, dotted: string): SchemaNode | undefined {
	const parts = dotted.split(".");
	let node: SchemaNode | undefined = schema.fields[parts[0] ?? ""];
	for (let index = 1; index < parts.length && node; index++) {
		const name = parts[index] ?? "";
		const current: SchemaNode = node;
		node = undefined;
		for (const leaf of leaves(current)) {
			if (leaf.properties && Object.hasOwn(leaf.properties, name)) {
				node = leaf.properties[name];
				break;
			}
		}
	}
	return node;
}

function hasEnumLeaf(node: SchemaNode | undefined): boolean {
	return node !== undefined && leaves(node).some(leaf => leaf.enum !== undefined || leaf.const !== undefined);
}

function collectEnumStrings(node: SchemaNode | undefined): string[] {
	const out: string[] = [];
	if (!node) return out;
	for (const leaf of leaves(node)) {
		if (typeof leaf.const === "string") out.push(leaf.const);
		if (Array.isArray(leaf.enum)) {
			for (const choice of leaf.enum) if (typeof choice === "string") out.push(choice);
		}
	}
	return out;
}

function numericBoundsOf(node: SchemaNode | undefined): { min?: number; max?: number } {
	const bounds: { min?: number; max?: number } = {};
	if (!node) return bounds;
	for (const leaf of nonNullLeaves(node)) {
		if (typeof leaf.minimum === "number" && (bounds.min === undefined || leaf.minimum > bounds.min)) {
			bounds.min = leaf.minimum;
		}
		if (typeof leaf.maximum === "number" && (bounds.max === undefined || leaf.maximum < bounds.max)) {
			bounds.max = leaf.maximum;
		}
	}
	return bounds;
}

function tierEnumChoices(node: SchemaNode): string[] | undefined {
	const values: string[] = [];
	for (const leaf of nonNullLeaves(node)) {
		if (!Array.isArray(leaf.enum) || leaf.enum.length === 0) return undefined;
		for (const choice of leaf.enum) {
			if (typeof choice !== "string" || !/^\d+(?:\.\d+)?\s*[pk]$/i.test(choice.trim())) return undefined;
			values.push(choice);
		}
	}
	return values.length > 0 ? values : undefined;
}

function wxhEnumChoices(node: SchemaNode): string[] | undefined {
	const values: string[] = [];
	for (const leaf of nonNullLeaves(node)) {
		if (!Array.isArray(leaf.enum) || leaf.enum.length === 0) return undefined;
		for (const choice of leaf.enum) {
			if (typeof choice !== "string" || !/^\d+x\d+$/i.test(choice.trim())) return undefined;
			values.push(choice);
		}
	}
	return values.length > 0 ? values : undefined;
}

function computeVideoDims(
	resolution: unknown,
	size: unknown,
	aspectRatio: unknown,
): { width: number; height: number } | undefined {
	const snap = (value: number): number => Math.max(8, Math.round(value / 8) * 8);
	const ratio = parseAspectRatio(normalizeAspectRatioValue(aspectRatio).value);
	const sizePair = parseDimensionPair(size);
	const resolutionPair = parseResolution(resolution) ?? (sizePair ? undefined : parseResolution(size));
	const source = sizePair ?? resolutionPair;
	if (!source) return undefined;
	let width = source.width;
	let height = source.height;
	if (ratio) {
		const target = ratio.width / ratio.height;
		const short = Math.min(source.width, source.height);
		if (target >= 1) {
			height = short;
			width = short * target;
		} else {
			width = short;
			height = short / target;
		}
	}
	return { width: snap(width), height: snap(height) };
}

function bindResolutionToken(binder: FormBinder, fieldPath: string, token: unknown): boolean {
	const node = binder.lookup(fieldPath);
	if (!node) return false;
	const wxhChoices = wxhEnumChoices(node);
	if (wxhChoices) {
		const requestedText = typeof token === "string" ? token.trim() : String(token);
		const exact = wxhChoices.find(choice => enumNorm(choice) === enumNorm(requestedText));
		if (exact !== undefined) {
			binder.set(fieldPath, exact);
			return true;
		}
		const resolved = parseResolution(token);
		const aspect = resolved ? undefined : parseAspectRatio(token);
		const requestedRatio = resolved
			? resolved.width / resolved.height
			: aspect
				? aspect.width / aspect.height
				: undefined;
		if (requestedRatio !== undefined) {
			let best: string | undefined;
			let bestRatioDist = Number.POSITIVE_INFINITY;
			let bestShortDist = Number.POSITIVE_INFINITY;
			for (const choice of wxhChoices) {
				const dims = parseResolution(choice);
				if (!dims) continue;
				const ratioDist = Math.abs(Math.log(requestedRatio / (dims.width / dims.height)));
				const shortDist = resolved ? Math.abs(Math.min(dims.width, dims.height) - resolved.height) : 0;
				if (
					ratioDist < bestRatioDist - 1e-9 ||
					(Math.abs(ratioDist - bestRatioDist) <= 1e-9 && shortDist < bestShortDist)
				) {
					best = choice;
					bestRatioDist = ratioDist;
					bestShortDist = shortDist;
				}
			}
			if (best !== undefined) {
				if (enumNorm(requestedText) !== enumNorm(best)) {
					binder.adjustments.push(`snapped '${fieldPath}' from "${requestedText}" to "${best}"`);
				}
				binder.set(fieldPath, best);
				return true;
			}
		}
		return false;
	}
	const choices = tierEnumChoices(node);
	if (choices) {
		const healed = healValue(node, token, fieldPath);
		if (healed && healed.tier <= 1) {
			for (const note of healed.adjustments) binder.adjustments.push(note);
			binder.set(fieldPath, healed.value);
			return true;
		}
		const requested = parseResolution(token);
		if (requested) {
			let best: string | undefined;
			let bestDist = Number.POSITIVE_INFINITY;
			let bestHeight = Number.POSITIVE_INFINITY;
			for (const choice of choices) {
				const height = parseResolution(choice)?.height;
				if (height === undefined) continue;
				const dist = Math.abs(height - requested.height);
				if (dist < bestDist || (dist === bestDist && height < bestHeight)) {
					best = choice;
					bestDist = dist;
					bestHeight = height;
				}
			}
			if (best !== undefined) {
				if (enumNorm(String(token)) !== enumNorm(best)) {
					binder.adjustments.push(`snapped '${fieldPath}' from "${String(token)}" to "${best}"`);
				}
				binder.set(fieldPath, best);
				return true;
			}
		}
		return false;
	}
	const healed = healValue(node, token, fieldPath);
	if (!healed) return false;
	for (const note of healed.adjustments) binder.adjustments.push(note);
	binder.set(fieldPath, healed.value);
	return true;
}

function bindAspectRatio(binder: FormBinder, rawAspect: unknown): boolean {
	const node = binder.lookup("aspect_ratio");
	if (!node) return false;
	const normalized = normalizeAspectRatioValue(rawAspect);
	if (normalized.note) binder.note(normalized.note);
	const value = normalized.value;
	const isAuto = typeof value === "string" && /^(auto|adaptive|match|match_input|original)$/i.test(value.trim());
	const choices = collectEnumStrings(node);
	if (choices.length > 0) {
		if (isAuto) {
			const autoChoice = choices.find(choice => /^(auto|adaptive)$/i.test(choice.trim()));
			if (autoChoice !== undefined) {
				binder.set("aspect_ratio", autoChoice);
				return true;
			}
			binder.note(`ignored aspectRatio "${String(rawAspect)}": model has no auto aspect ratio`);
			return true;
		}
		const healed = healValue(node, value, "aspect_ratio");
		if (healed && healed.tier <= 1) {
			for (const note of healed.adjustments) binder.adjustments.push(note);
			binder.set("aspect_ratio", healed.value);
			return true;
		}
		const requested = parseAspectRatio(value);
		if (requested) {
			const target = requested.width / requested.height;
			let best: string | undefined;
			let bestDist = Number.POSITIVE_INFINITY;
			for (const choice of choices) {
				const ratio = parseAspectRatio(choice);
				if (!ratio) continue;
				const dist = Math.abs(Math.log(target / (ratio.width / ratio.height)));
				if (dist < bestDist) {
					best = choice;
					bestDist = dist;
				}
			}
			if (best !== undefined) {
				binder.adjustments.push(`aspectRatio "${String(value)}" → "${best}" (nearest of ${choices.join(", ")})`);
				binder.set("aspect_ratio", best);
				return true;
			}
		}
		binder.note(`ignored aspectRatio "${String(rawAspect)}": not accepted by this model`);
		return true;
	}
	const ratio = isAuto ? undefined : parseAspectRatio(value);
	const token = isAuto ? "auto" : ratio ? `${ratio.width}:${ratio.height}` : value;
	if (healValue(node, token, "aspect_ratio")) {
		if (token !== value && token !== rawAspect) {
			binder.note(`aspectRatio "${String(value)}" → "${String(token)}"`);
		}
		binder.setHealed("aspect_ratio", token, "aspectRatio");
		return true;
	}
	binder.note(`ignored aspectRatio "${String(rawAspect)}": not accepted by this model`);
	return true;
}

/**
 * Bind video shape controls: aspect ratio, resolution tiers/dimensions, `video_size` presets and
 * width/height pairs. Prefers `target_resolution` / `output_resolution` over `resolution`.
 */
function bindVideoShape(binder: FormBinder, aspectRatio: unknown, resolution: unknown, size: unknown): boolean {
	const hasAspect = aspectRatio !== undefined && aspectRatio !== null && aspectRatio !== "";
	const hasResolution = resolution !== undefined && resolution !== null && resolution !== "";
	const hasSize = size !== undefined && size !== null && size !== "";
	if (!hasAspect && !hasResolution && !hasSize) return false;
	let changed = false;

	const resolutionToken =
		typeof resolution === "number"
			? `${Math.round(resolution)}p`
			: typeof resolution === "string"
				? resolution.trim()
				: resolution;

	let resolutionHandled = false;

	if (hasResolution) {
		for (const candidate of ["target_resolution", "output_resolution"]) {
			if (!binder.lookup(candidate)) continue;
			if (!bindResolutionToken(binder, candidate, resolutionToken)) continue;
			resolutionHandled = true;
			changed = true;
			break;
		}
		if (!resolutionHandled) {
			const node = binder.lookup("resolution");
			if (node) {
				if (bindResolutionToken(binder, "resolution", resolutionToken)) {
					resolutionHandled = true;
					changed = true;
				} else if (isDimensionsNode(node)) {
					const dims = computeVideoDims(resolution, size, aspectRatio);
					if (dims && healValue(node, dims, "resolution")) {
						binder.setHealed("resolution", dims, "resolution");
						resolutionHandled = true;
						changed = true;
					}
				}
			}
		}
	}

	let aspectHandled = false;
	if (hasAspect && binder.lookup("aspect_ratio")) {
		aspectHandled = bindAspectRatio(binder, aspectRatio);
		changed = changed || aspectHandled;
	}

	const aspectToken = normalizeAspectRatioValue(aspectRatio).value;
	const dims = computeVideoDims(resolution, size, aspectRatio);
	if (hasSize || hasAspect || hasResolution) {
		for (const candidate of ["video_size", "size", "image_size"]) {
			if (resolutionHandled && aspectHandled) break;
			const node = binder.lookup(candidate);
			if (!node) continue;
			let bound = false;
			if (hasSize && healValue(node, size, candidate)) {
				binder.setHealed(candidate, size, "size");
				bound = true;
			}
			if (!bound && dims && healValue(node, dims, candidate)) {
				binder.setHealed(candidate, dims, "resolution");
				bound = true;
				if (hasResolution) resolutionHandled = true;
				if (hasAspect) aspectHandled = true;
			}
			if (!bound && hasResolution && healValue(node, resolutionToken, candidate)) {
				binder.setHealed(candidate, resolutionToken, "resolution");
				bound = true;
				resolutionHandled = true;
			}
			if (!bound && hasAspect && healValue(node, aspectToken, candidate)) {
				binder.setHealed(candidate, aspectToken, "aspectRatio");
				bound = true;
				aspectHandled = true;
			}
			if (bound) {
				changed = true;
				break;
			}
		}
	}

	if (dims) {
		const widthPath = binder.find(isNumericNode, ["width"]);
		const heightPath = binder.find(isNumericNode, ["height"]);
		if (widthPath && heightPath) {
			binder.setHealed(widthPath, dims.width, "width");
			binder.setHealed(heightPath, dims.height, "height");
			changed = true;
			if (hasResolution) resolutionHandled = true;
			if (hasAspect) aspectHandled = true;
		}
	}

	if (hasResolution && !resolutionHandled) {
		binder.note(`ignored resolution "${String(resolution)}": not supported by this model`);
	}
	if (hasAspect && !aspectHandled) {
		binder.note(`ignored aspectRatio "${String(aspectRatio)}": not supported by this model`);
	}
	return changed;
}

const DURATION_PATHS = ["duration", "duration_seconds", "seconds_total", "total_seconds", "length_seconds"] as const;

function bindVideoDuration(binder: FormBinder, duration: unknown, fpsUser: unknown, action: MediaVideoAction): boolean {
	if (duration === undefined || duration === null) return false;
	const seconds = parseDurationSeconds(duration);
	if (seconds === undefined) {
		binder.fail(`Invalid duration ${JSON.stringify(duration)}: expected seconds or a value like "5s".`);
	}

	const durationPath = binder.find(node => isNumericNode(node) || hasEnumLeaf(node), DURATION_PATHS);
	if (durationPath) {
		const isMs = durationPath.endsWith("_ms");
		const value = isMs ? Math.round(seconds * 1000) : seconds;
		if (isMs) binder.note(`converted duration to milliseconds for '${durationPath}'`);
		binder.setHealed(durationPath, value, "duration");
		return true;
	}

	const framesPath = binder.find(isNumericNode, ["num_frames"]);
	if (action !== "interpolate" && framesPath) {
		const framesNode = binder.lookup(framesPath);
		const bounds = numericBoundsOf(framesNode);
		if (bounds.max === undefined || bounds.max > 4) {
			const fpsNum = numericOf(fpsUser);
			const fpsPath = binder.find(isNumericNode, ["fps", "frames_per_second", "frame_rate", "output_fps"]);
			const fpsNode = fpsPath ? binder.lookup(fpsPath) : undefined;
			const defaultFps =
				typeof fpsNode?.default === "number" && fpsNode.default > 0 ? fpsNode.default : bounds.min === 30 ? 30 : 24;
			const rate = fpsNum !== undefined && fpsNum > 0 ? fpsNum : defaultFps;
			let frames: number;
			if (bounds.min === 9 && (bounds.max === 481 || bounds.max === 1441)) {
				frames = Math.round((seconds * rate) / 8) * 8 + 1;
			} else {
				frames = Math.round(seconds * rate) + (bounds.min !== undefined && bounds.min % 8 === 1 ? 1 : 0);
			}
			frames = Math.round(clampNumber(frames, bounds.min, bounds.max));
			binder.setHealed(framesPath, frames, "num_frames");
			binder.note(`duration ${seconds}s → num_frames=${frames} (at ${rate} fps)`);
			if (fpsNum !== undefined && fpsNum > 0 && fpsPath && !binder.isSet(fpsPath)) {
				binder.setHealed(fpsPath, fpsNum, "fps");
			}
			return true;
		}
	}

	binder.note("duration ignored (model has no duration/num_frames setting)");
	return true;
}

function bindVideoFps(binder: FormBinder, value: unknown): boolean {
	const fps = numericOf(value);
	if (fps === undefined) binder.fail(`Invalid fps ${JSON.stringify(value)}: expected a number.`);
	const fieldPath = binder.find(isNumericNode, ["fps", "frames_per_second", "frame_rate", "target_fps", "output_fps"]);
	if (!fieldPath) {
		binder.note("ignored fps: not supported by this model");
		return true;
	}
	if (binder.isSet(fieldPath)) return true;
	binder.setHealed(fieldPath, fps, "fps");
	return true;
}

function bindSingleFile(
	binder: FormBinder,
	value: unknown,
	paths: readonly string[],
	required: boolean,
	label: string,
): boolean {
	const url = unwrapFileInput(value);
	if (url === undefined) binder.fail(`Expected a file path or URL for ${label}.`);
	for (const candidate of paths) {
		if (!binder.lookup(candidate)) continue;
		binder.setHealed(candidate, url, label);
		binder.fileFields.set(candidate, "strict");
		return true;
	}
	if (required) {
		binder.fail(`This model has no field for ${label}. Omit model to auto-route to a matching variant.`);
	}
	binder.note(`ignored ${label}: not supported by this model`);
	return false;
}

function bindVideoFile(binder: FormBinder, value: unknown, required = true, label = "video"): boolean {
	const url = unwrapFileInput(value);
	if (url === undefined) {
		if (required) binder.fail(`Expected a file path or URL for ${label}.`);
		return false;
	}
	if (binder.lookup("video_url")) {
		binder.setHealed("video_url", url, label);
		binder.fileFields.set("video_url", "strict");
		return true;
	}
	if (binder.lookup("video_urls")) {
		binder.setHealed("video_urls", [url], label);
		binder.fileFields.set("video_urls[0]", "strict");
		return true;
	}
	const videoNode = binder.lookup("video");
	if (videoNode) {
		if (binder.lookup("video.video_url")) {
			binder.setHealed("video", { video_url: url }, label);
			binder.fileFields.set("video.video_url", "strict");
			return true;
		}
		if (isTextualNode(videoNode)) {
			binder.setHealed("video", url, label);
			binder.fileFields.set("video", "strict");
			return true;
		}
	}
	if (required) {
		binder.fail("This model has no video input field; choose a video model or omit model for auto-routing.");
	}
	binder.note(`ignored ${label}: not supported by this model`);
	return false;
}

function bindReferences(binder: FormBinder, files: unknown, required: boolean): boolean {
	const urls = unwrapFileInputList(files);
	if (urls.length === 0) return false;

	for (const candidate of ["reference_image_urls", "image_urls", "input_image_urls"]) {
		const node = binder.lookup(candidate);
		if (!node) continue;
		if (isArrayNode(node)) {
			binder.setHealed(candidate, urls, "references");
			for (let index = 0; index < urls.length; index++) {
				binder.fileFields.set(`${candidate}[${index}]`, "strict");
			}
			return true;
		}
		if (urls.length === 1) {
			binder.setHealed(candidate, urls[0], "references");
			binder.fileFields.set(candidate, "strict");
			return true;
		}
	}

	if (binder.lookup("image_references")) {
		const wrapped = urls.map((url, index) => ({
			type: "subject",
			ref_name: `ref_${index + 1}`,
			image_url: url,
		}));
		binder.setHealed("image_references", wrapped, "references");
		for (let index = 0; index < wrapped.length; index++) {
			binder.fileFields.set(`image_references[${index}].image_url`, "strict");
		}
		return true;
	}

	if (binder.lookup("elements")) {
		const first = urls[0] ?? "";
		const elements = [
			{
				frontal_image_url: first,
				...(urls.length > 1 && { reference_image_urls: urls.slice(1) }),
			},
		];
		binder.setHealed("elements", elements, "references");
		binder.fileFields.set("elements[0].frontal_image_url", "strict");
		for (let index = 1; index < urls.length; index++) {
			binder.fileFields.set(`elements[0].reference_image_urls[${index - 1}]`, "strict");
		}
		return true;
	}

	for (const candidate of ["reference_image_url", "subject_reference_image_url"]) {
		if (!binder.lookup(candidate)) continue;
		binder.setHealed(candidate, urls[0], "references");
		binder.fileFields.set(candidate, "strict");
		if (urls.length > 1) binder.note(`used first of ${urls.length} references (this model accepts 1)`);
		return true;
	}

	if (required) {
		binder.fail("This model has no field for reference images. Omit model to auto-route to a matching variant.");
	}
	binder.note("ignored references: not supported by this model");
	return false;
}

function bindReferenceVideos(binder: FormBinder, files: unknown, required: boolean): boolean {
	const urls = unwrapFileInputList(files);
	if (urls.length === 0) return false;
	if (bindMediaFiles(binder, urls, ["reference_video_urls"])) return true;
	if (required) {
		binder.fail(
			"This model has no field for reference videos. Omit model to auto-route to fal/wan/v2.7/reference-to-video.",
		);
	}
	binder.note("ignored referenceVideos: not supported by this model");
	return false;
}

function bindMask(binder: FormBinder, value: unknown): boolean {
	const raw = unwrapFileInput(value);
	if (raw === undefined) {
		binder.note("ignored mask: expected a file path, URL, or text mask prompt");
		return true;
	}
	if (isRecord(value) || looksLikeMediaRef(value)) {
		for (const candidate of ["mask_video_url", "quad_mask_video_url", "mask_url"]) {
			if (!binder.lookup(candidate)) continue;
			binder.setHealed(candidate, raw, "mask");
			binder.fileFields.set(candidate, "strict");
			return true;
		}
		binder.fail(
			"This model has no mask-file field. Omit model to auto-route (fal/ltx-2.3-quality/inpaint for a mask video, fal/void-video-inpainting for a text mask prompt).",
		);
	}
	if (binder.lookup("mask_prompt")) {
		binder.setHealed("mask_prompt", raw, "mask prompt");
		return true;
	}
	binder.fail(
		"This model takes a mask file, not a text mask prompt. Pass a mask video/image file or omit model to use fal/void-video-inpainting.",
	);
}

function bindKeepAudio(binder: FormBinder, value: unknown): boolean {
	const bool = booleanOf(value);
	if (bool === undefined) {
		binder.note(`ignored keepAudio ${JSON.stringify(value)}: expected true or false`);
		return true;
	}
	const boolPath = binder.find(isBooleanOnly, ["keep_audio", "keep_original_sound", "original_sound_switch"]);
	if (boolPath) {
		binder.set(boolPath, bool);
		return true;
	}
	const audioSetting = binder.lookup("audio_setting");
	if (audioSetting && hasEnumLeaf(audioSetting)) {
		const wanted = bool ? "origin" : "auto";
		if (healValue(audioSetting, wanted, "audio_setting")) {
			binder.setHealed("audio_setting", wanted, "keepAudio");
			return true;
		}
	}
	binder.note("ignored keepAudio: not supported by this model");
	return true;
}

function bindGenerateAudio(binder: FormBinder, value: unknown): boolean {
	const bool = booleanOf(value);
	if (bool === undefined) {
		binder.note(`ignored generateAudio ${JSON.stringify(value)}: expected true or false`);
		return true;
	}
	const fieldPath = binder.find(isBooleanOnly, ["generate_audio", "generate_audio_switch", "audio"]);
	if (!fieldPath) {
		binder.note("ignored generateAudio: not supported by this model");
		return true;
	}
	binder.set(fieldPath, bool);
	return true;
}

function bindDirection(binder: FormBinder, value: unknown): boolean {
	const text = typeof value === "string" ? value.trim().toLowerCase() : "";
	let direction: "forward" | "backward";
	if (["backward", "back", "before", "start", "prepend", "reverse"].includes(text)) direction = "backward";
	else if (["forward", "forwards", "after", "end", "append", "continue"].includes(text)) direction = "forward";
	else binder.fail(`Invalid direction ${JSON.stringify(value)}: expected "forward" or "backward".`);
	if (binder.lookup("extend_direction")) {
		binder.setHealed("extend_direction", direction, "direction");
		return true;
	}
	const modeNode = binder.lookup("mode");
	const modeChoices = collectEnumStrings(modeNode);
	if (modeNode && modeChoices.includes("start") && modeChoices.includes("end")) {
		const mapped = direction === "backward" ? "start" : "end";
		binder.note(`direction "${direction}" → mode "${mapped}"`);
		binder.set("mode", mapped);
		return true;
	}
	binder.note("ignored direction: not supported by this model");
	return true;
}

function bindStartTime(binder: FormBinder, value: unknown): boolean {
	const seconds = parseDurationSeconds(value);
	if (seconds === undefined) {
		binder.fail(`Invalid startTime ${JSON.stringify(value)}: expected seconds or a value like "2s".`);
	}
	if (!binder.lookup("start_time")) {
		binder.note("ignored startTime: not supported by this model");
		return true;
	}
	binder.setHealed("start_time", seconds, "startTime");
	return true;
}

function bindVideoFormat(binder: FormBinder, value: unknown): boolean {
	const raw = typeof value === "string" ? value.trim().replace(/^\./, "").toLowerCase() : "";
	if (raw === "") {
		binder.note(`ignored format ${JSON.stringify(value)}: expected "mp4", "webm", "mov" or "gif"`);
		return true;
	}
	const token = raw === "mpeg4" ? "mp4" : raw === "quicktime" ? "mov" : raw;
	const fieldPath = binder.find(
		node => isTextualNode(node) || hasEnumLeaf(node),
		["output_format", "format", "video_output_type"],
	);
	if (!fieldPath) {
		binder.note(`ignored format "${raw}": not supported by this model`);
		return true;
	}
	const node = binder.lookup(fieldPath);
	const choices = collectEnumStrings(node);
	if (choices.length > 0) {
		const match =
			choices.find(choice =>
				choice
					.toLowerCase()
					.split(/[^a-z0-9]+/)
					.includes(token),
			) ?? choices.find(choice => choice.toLowerCase().includes(token));
		if (match !== undefined) {
			if (match.toLowerCase() !== raw) binder.note(`format "${raw}" → "${match}"`);
			binder.set(fieldPath, match);
			return true;
		}
	}
	const healed = node ? healValue(node, token, fieldPath) : undefined;
	if (healed) {
		for (const note of healed.adjustments) binder.adjustments.push(note);
		binder.set(fieldPath, healed.value);
		return true;
	}
	binder.note(`ignored format "${raw}": not accepted by this model`);
	return true;
}

function bindSyncMode(binder: FormBinder, value: unknown): boolean {
	if (typeof value !== "string" || value.trim() === "") {
		binder.note(`ignored syncMode ${JSON.stringify(value)}: expected a mode string`);
		return true;
	}
	const canonical = value
		.trim()
		.toLowerCase()
		.replace(/[\s-]+/g, "_");
	const syncNode = binder.lookup("sync_mode");
	if (syncNode && !isBooleanOnly(syncNode)) {
		binder.setHealed("sync_mode", canonical, "syncMode");
		return true;
	}
	const lipsyncNode = binder.lookup("lipsync_mode");
	if (lipsyncNode && !isBooleanOnly(lipsyncNode)) {
		binder.setHealed("lipsync_mode", canonical, "syncMode");
		return true;
	}
	const loopNode = binder.lookup("loop_mode");
	if (loopNode && !isBooleanOnly(loopNode)) {
		const mapped = canonical === "bounce" || canonical === "pingpong" ? "pingpong" : "loop";
		if (mapped !== canonical) binder.note(`syncMode "${canonical}" → loop_mode "${mapped}"`);
		binder.setHealed("loop_mode", mapped, "syncMode");
		return true;
	}
	if (syncNode && isBooleanOnly(syncNode)) {
		binder.note("ignored syncMode: sync_mode is a boolean flag on this model");
		return true;
	}
	binder.note("ignored syncMode: not supported by this model");
	return true;
}

function bindInterpolateFrames(binder: FormBinder, value: unknown): boolean {
	const frames = unwrapFileInputList(value);
	if (frames.length === 0) binder.fail("Expected a non-empty array of frame files/URLs.");
	if (!binder.lookup("frame_urls")) {
		binder.fail("This model accepts one video file, not a frame array; pass one video or use fal/rife/exr.");
	}
	binder.setHealed("frame_urls", frames, "frames");
	for (let index = 0; index < frames.length; index++) {
		binder.fileFields.set(`frame_urls[${index}]`, "strict");
	}
	return true;
}

function bindInterpolateOptions(binder: FormBinder, params: Params): boolean {
	let frames: number | undefined;
	if (params.insertedFrames !== undefined) {
		const num = numericOf(params.insertedFrames);
		if (num === undefined)
			binder.fail(`Invalid insertedFrames ${JSON.stringify(params.insertedFrames)}: expected 1..4.`);
		const clamped = clampNumber(Math.round(num), 1, 4);
		if (clamped !== num) binder.note(`insertedFrames ${num} → ${clamped} (clamped to 1..4)`);
		if (params.factor !== undefined) binder.note("both factor and insertedFrames set; using insertedFrames");
		frames = clamped;
	} else if (params.factor !== undefined) {
		const factor = numericOf(params.factor);
		if (factor === undefined) binder.fail(`Invalid factor ${JSON.stringify(params.factor)}: expected a number 2..5.`);
		const rawFrames = Math.round(factor) - 1;
		const clamped = clampNumber(rawFrames, 1, 4);
		frames = clamped;
		binder.note(`factor ${factor} → num_frames=${clamped}`);
		if (clamped !== rawFrames || factor < 2 || factor > 5) {
			binder.note(`factor ${factor} clamped to 2..5 (num_frames 1..4)`);
		}
	}
	if (frames !== undefined) {
		const framesNode = binder.lookup("num_frames");
		if (!framesNode) {
			binder.note("ignored factor: this model has no num_frames setting");
		} else {
			const bounds = numericBoundsOf(framesNode);
			let value = frames;
			if (bounds.min !== undefined && value < bounds.min) value = bounds.min;
			if (bounds.max !== undefined && value > bounds.max) value = bounds.max;
			binder.set("num_frames", value);
		}
	}
	if (params.fps !== undefined) {
		const fps = numericOf(params.fps);
		if (fps === undefined) binder.fail(`Invalid fps ${JSON.stringify(params.fps)}: expected a number.`);
		const fpsPath = binder.find(isNumericNode, ["fps", "frames_per_second", "frame_rate", "output_fps"]);
		if (fpsPath) binder.setHealed(fpsPath, fps, "fps");
		else binder.note("ignored fps: not supported by this model");
		const calculated = binder.lookup("use_calculated_fps");
		if (calculated && isBooleanOnly(calculated) && calculated.default !== false) {
			binder.set("use_calculated_fps", false);
			binder.note("fps set → use_calculated_fps=false");
		}
	}
	if (params.sceneDetection !== undefined) {
		const bool = booleanOf(params.sceneDetection);
		if (bool === undefined)
			binder.note(`ignored sceneDetection ${JSON.stringify(params.sceneDetection)}: expected a boolean`);
		else if (binder.lookup("use_scene_detection")) binder.set("use_scene_detection", bool);
		else binder.note("ignored sceneDetection: not supported by this model");
	}
	if (params.loop !== undefined) {
		const bool = booleanOf(params.loop);
		if (bool === undefined) binder.note(`ignored loop ${JSON.stringify(params.loop)}: expected a boolean`);
		else if (binder.lookup("loop")) binder.set("loop", bool);
		else binder.note("ignored loop: not supported by this model");
	}
	return true;
}

function bindUpscaleOptions(binder: FormBinder, params: Params): boolean {
	const hasResolution = params.resolution !== undefined && params.resolution !== null && params.resolution !== "";
	const hasScale = params.scale !== undefined && params.scale !== null && params.scale !== "";
	const hasShape = hasResolution || params.aspectRatio !== undefined || params.size !== undefined;
	const modeNode = binder.lookup("upscale_mode");
	const modeChoices = collectEnumStrings(modeNode);
	const seedvrMode =
		modeChoices.includes("target") &&
		modeChoices.includes("factor") &&
		binder.lookup("upscale_factor") !== undefined &&
		binder.lookup("target_resolution") !== undefined;

	if (hasShape) bindVideoShape(binder, params.aspectRatio, params.resolution, params.size);

	if (hasScale) {
		if (seedvrMode && hasResolution) {
			binder.note(`both scale and resolution set; using resolution ${JSON.stringify(params.resolution)}`);
		} else {
			const scale = numericOf(params.scale);
			if (scale === undefined) binder.fail(`Invalid scale ${JSON.stringify(params.scale)}: expected a number.`);
			const scalePath = binder.find(isNumericNode, ["upscale_factor", "scale_ratio", "scale"]);
			if (scalePath) binder.setHealed(scalePath, scale, "scale");
			else binder.note("ignored scale: model has no scale factor (pass resolution instead)");
		}
	}

	if (seedvrMode) {
		if (hasResolution) {
			if (modeNode?.default !== "target") {
				binder.note('upscale_mode "factor" → "target" (resolution sets target resolution)');
			}
			binder.set("upscale_mode", "target");
		} else if (hasScale) {
			if (modeNode?.default !== "factor") binder.note('upscale_mode → "factor" (scale sets the factor)');
			binder.set("upscale_mode", "factor");
		}
	}
	return true;
}

// ---------------------------------------------------------------------------
// Stencil Cloud action binders
// ---------------------------------------------------------------------------

function assertLoraRequirement(entry: ModelSchemaEntry, extra: Record<string, unknown> | undefined): void {
	if (!entry.parsed.required.includes("loras")) return;
	if (extra && extra.loras !== undefined) return;
	throw new ToolError(
		`${entry.id} requires LoRA weights. Pass extra: { loras: [...] } or choose the base model without /lora.`,
	);
}

function applySyncModeBridge(entry: ModelSchemaEntry, result: HealResult): HealResult {
	const syncMode = result.input.sync_mode;
	// Only Stencil Cloud drops the root field; an extension's provider gets it as its schema declares it.
	if (typeof syncMode !== "string" || !entry.id.startsWith("fal/")) return result;
	if (lookupSchemaPath(entry.parsed, "options.sync_mode")) {
		const existing = isRecord(result.input.options) ? { ...result.input.options } : {};
		existing.sync_mode = syncMode;
		result.input.options = existing;
		result.adjustments.push(
			`mirrored sync_mode "${syncMode}" into options.sync_mode (Stencil Cloud strips root sync_mode)`,
		);
	} else if (/^fal\/sync-lipsync(\/v2(?:\/pro)?)?$/.test(entry.id) && syncMode !== "cut_off") {
		result.adjustments.push(
			`sync_mode "${syncMode}" kept at top level; Stencil Cloud may strip it on ${entry.id} (use fal/sync-lipsync/v3, which mirrors options.sync_mode)`,
		);
	}
	return result;
}

function buildGenInput(entry: ModelSchemaEntry, params: Params): HealResult {
	const extra = isRecord(params.extra) ? params.extra : undefined;
	assertLoraRequirement(entry, extra);
	const form: Params = {};
	const bindings: FieldBinding<Params>[] = [];
	const add = (param: string, binding: Omit<FieldBinding<Params>, "param">): void => {
		bindings.push({ param, ...binding });
	};

	if (hasText(params.prompt)) {
		form.prompt = params.prompt;
		add("prompt", { paths: ["prompt", "text_prompt", "text"], required: true, label: "prompt" });
	}
	const image = firstDefined(params.image, params.firstFrame);
	if (image !== undefined) {
		form.image = image;
		add("image", {
			paths: [],
			bind: (value, binder) =>
				bindSingleFile(
					binder,
					value,
					["first_frame_url", "first_image_url", "start_image_url", "image_url"],
					true,
					"start image",
				),
		});
	}
	if (params.lastFrame !== undefined) {
		form.lastFrame = params.lastFrame;
		add("lastFrame", {
			paths: [],
			bind: (value, binder) =>
				bindSingleFile(
					binder,
					value,
					["last_frame_url", "last_image_url", "end_image_url", "tail_image_url"],
					true,
					"last frame",
				),
		});
	}
	if (params.references !== undefined) {
		form.references = params.references;
		add("references", { paths: [], bind: (value, binder) => bindReferences(binder, value, true) });
	}
	if (params.referenceVideos !== undefined) {
		form.referenceVideos = params.referenceVideos;
		add("referenceVideos", { paths: [], bind: (value, binder) => bindReferenceVideos(binder, value, true) });
	}
	const { audioFile, generateAudio } = genAudioParts(params);
	if (audioFile !== undefined) {
		form.audio = audioFile;
		add("audio", {
			paths: [],
			bind: (value, binder) => bindSingleFile(binder, value, ["audio_url"], true, "driving audio"),
		});
	}
	if (generateAudio !== undefined) {
		form.generateAudio = generateAudio;
		add("generateAudio", { paths: [], bind: (value, binder) => bindGenerateAudio(binder, value) });
	}
	if (params.duration !== undefined) {
		form.duration = params.duration;
		add("duration", {
			paths: [],
			bind: (value, binder) => bindVideoDuration(binder, value, params.fps, "gen"),
		});
	}
	if (params.fps !== undefined) {
		form.fps = params.fps;
		add("fps", { paths: [], bind: (value, binder) => bindVideoFps(binder, value) });
	}
	if (params.aspectRatio !== undefined || params.resolution !== undefined || params.size !== undefined) {
		form.__shape = true;
		bindings.push({
			param: "__shape",
			paths: [],
			bind: (_value, binder) => {
				bindVideoShape(binder, params.aspectRatio, params.resolution, params.size);
				return true;
			},
		});
	}
	if (params.promptExpansion !== undefined) {
		form.promptExpansion = params.promptExpansion;
		add("promptExpansion", { paths: ["enable_prompt_expansion", "prompt_optimizer"], label: "promptExpansion" });
	}
	if (params.negativePrompt !== undefined) {
		form.negativePrompt = params.negativePrompt;
		add("negativePrompt", { paths: ["negative_prompt"], label: "negativePrompt" });
	}
	if (params.seed !== undefined) {
		form.seed = params.seed;
		add("seed", { paths: ["seed"], label: "seed" });
	}

	const result = bindForm(entry.parsed, form, bindings, extra);
	return applySyncModeBridge(entry, result);
}

function buildEditInput(entry: ModelSchemaEntry, params: Params): HealResult {
	const extra = isRecord(params.extra) ? params.extra : undefined;
	assertLoraRequirement(entry, extra);
	const form: Params = {};
	const bindings: FieldBinding<Params>[] = [];
	const add = (param: string, binding: Omit<FieldBinding<Params>, "param">): void => {
		bindings.push({ param, ...binding });
	};

	form.video = params.video;
	add("video", { paths: [], bind: (value, binder) => bindVideoFile(binder, value, true, "video") });

	if (hasText(params.prompt)) {
		form.prompt = params.prompt;
		add("prompt", { paths: ["prompt", "text_prompt"], label: "prompt" });
	}
	if (params.image !== undefined) {
		form.image = params.image;
		add("image", {
			paths: [],
			bind: (value, binder) => bindSingleFile(binder, value, ["image_url", "reference_image_url"], true, "image"),
		});
	}
	if (params.references !== undefined) {
		form.references = params.references;
		add("references", { paths: [], bind: (value, binder) => bindReferences(binder, value, true) });
	}
	if (params.mask !== undefined) {
		form.mask = params.mask;
		add("mask", { paths: [], bind: (value, binder) => bindMask(binder, value) });
	}
	if (params.keepAudio !== undefined) {
		form.keepAudio = params.keepAudio;
		add("keepAudio", { paths: [], bind: (value, binder) => bindKeepAudio(binder, value) });
	}
	if (params.generateAudio !== undefined) {
		form.generateAudio = params.generateAudio;
		add("generateAudio", { paths: [], bind: (value, binder) => bindGenerateAudio(binder, value) });
	}
	if (params.duration !== undefined) {
		form.duration = params.duration;
		add("duration", {
			paths: [],
			bind: (value, binder) => bindVideoDuration(binder, value, params.fps, "edit"),
		});
	}
	if (params.fps !== undefined) {
		form.fps = params.fps;
		add("fps", { paths: [], bind: (value, binder) => bindVideoFps(binder, value) });
	}
	if (params.aspectRatio !== undefined || params.resolution !== undefined || params.size !== undefined) {
		form.__shape = true;
		bindings.push({
			param: "__shape",
			paths: [],
			bind: (_value, binder) => {
				bindVideoShape(binder, params.aspectRatio, params.resolution, params.size);
				return true;
			},
		});
	}
	if (params.startTime !== undefined) {
		form.startTime = params.startTime;
		add("startTime", { paths: [], bind: (value, binder) => bindStartTime(binder, value) });
	}
	if (params.strength !== undefined) {
		form.strength = params.strength;
		add("strength", { paths: ["video_strength", "strength"], label: "strength" });
	}
	if (params.orientation !== undefined) {
		form.orientation = params.orientation;
		add("orientation", { paths: ["character_orientation"], label: "orientation" });
	}
	if (params.negativePrompt !== undefined) {
		form.negativePrompt = params.negativePrompt;
		add("negativePrompt", { paths: ["negative_prompt"], label: "negativePrompt" });
	}
	if (params.seed !== undefined) {
		form.seed = params.seed;
		add("seed", { paths: ["seed"], label: "seed" });
	}
	form.__defaults = true;
	bindings.push({
		param: "__defaults",
		paths: [],
		bind: (_value, binder) => {
			if (params.orientation === undefined && binder.schema.required.includes("character_orientation")) {
				binder.setHealed("character_orientation", "video", "orientation");
				binder.note('orientation defaulted to "video" (model requires character_orientation)');
			}
			return true;
		},
	});

	const result = bindForm(entry.parsed, form, bindings, extra);
	return applySyncModeBridge(entry, result);
}

function buildExtendInput(entry: ModelSchemaEntry, params: Params): HealResult {
	const extra = isRecord(params.extra) ? params.extra : undefined;
	assertLoraRequirement(entry, extra);
	const form: Params = {};
	const bindings: FieldBinding<Params>[] = [];
	const add = (param: string, binding: Omit<FieldBinding<Params>, "param">): void => {
		bindings.push({ param, ...binding });
	};

	form.video = params.video;
	add("video", { paths: [], bind: (value, binder) => bindVideoFile(binder, value, true, "video") });

	if (hasText(params.prompt)) {
		form.prompt = params.prompt;
		add("prompt", { paths: ["prompt", "text_prompt"], label: "prompt" });
	}
	if (params.duration !== undefined) {
		form.duration = params.duration;
		add("duration", {
			paths: [],
			bind: (value, binder) => bindVideoDuration(binder, value, params.fps, "extend"),
		});
	}
	if (params.fps !== undefined) {
		form.fps = params.fps;
		add("fps", { paths: [], bind: (value, binder) => bindVideoFps(binder, value) });
	}
	if (params.aspectRatio !== undefined || params.resolution !== undefined || params.size !== undefined) {
		form.__shape = true;
		bindings.push({
			param: "__shape",
			paths: [],
			bind: (_value, binder) => {
				bindVideoShape(binder, params.aspectRatio, params.resolution, params.size);
				return true;
			},
		});
	}
	if (params.direction !== undefined) {
		form.direction = params.direction;
		add("direction", { paths: [], bind: (value, binder) => bindDirection(binder, value) });
	}
	if (params.lastFrame !== undefined) {
		form.lastFrame = params.lastFrame;
		add("lastFrame", {
			paths: [],
			bind: (value, binder) =>
				bindSingleFile(
					binder,
					value,
					["last_frame_url", "last_image_url", "end_image_url", "tail_image_url"],
					true,
					"last frame",
				),
		});
	}
	if (params.audio !== undefined) {
		form.audio = params.audio;
		add("audio", { paths: [], bind: (value, binder) => bindGenerateAudio(binder, value) });
	}
	if (params.negativePrompt !== undefined) {
		form.negativePrompt = params.negativePrompt;
		add("negativePrompt", { paths: ["negative_prompt"], label: "negativePrompt" });
	}
	if (params.seed !== undefined) {
		form.seed = params.seed;
		add("seed", { paths: ["seed"], label: "seed" });
	}
	form.__defaults = true;
	bindings.push({
		param: "__defaults",
		paths: [],
		bind: (_value, binder) => {
			if (!hasText(params.prompt) && binder.schema.required.includes("prompt")) {
				binder.setHealed("prompt", EXTEND_DEFAULT_PROMPT, "prompt");
				binder.note("prompt defaulted to a continuation instruction (model requires prompt)");
			}
			return true;
		},
	});

	return bindForm(entry.parsed, form, bindings, extra);
}

function buildUpscaleInput(entry: ModelSchemaEntry, params: Params): HealResult {
	const extra = isRecord(params.extra) ? params.extra : undefined;
	assertLoraRequirement(entry, extra);
	const form: Params = {};
	const bindings: FieldBinding<Params>[] = [];
	const add = (param: string, binding: Omit<FieldBinding<Params>, "param">): void => {
		bindings.push({ param, ...binding });
	};

	form.video = params.video;
	add("video", { paths: [], bind: (value, binder) => bindVideoFile(binder, value, true, "video") });

	if (
		params.scale !== undefined ||
		params.resolution !== undefined ||
		params.aspectRatio !== undefined ||
		params.size !== undefined
	) {
		form.__upscale = true;
		bindings.push({
			param: "__upscale",
			paths: [],
			bind: (_value, binder) => bindUpscaleOptions(binder, params),
		});
	}
	if (params.fps !== undefined) {
		form.fps = params.fps;
		add("fps", { paths: [], bind: (value, binder) => bindVideoFps(binder, value) });
	}
	if (params.format !== undefined) {
		form.format = params.format;
		add("format", { paths: [], bind: (value, binder) => bindVideoFormat(binder, value) });
	}
	if (params.seed !== undefined) {
		form.seed = params.seed;
		add("seed", { paths: ["seed"], label: "seed" });
	}

	return bindForm(entry.parsed, form, bindings, extra);
}

function buildLipsyncInput(entry: ModelSchemaEntry, params: Params): HealResult {
	const extra = isRecord(params.extra) ? params.extra : undefined;
	assertLoraRequirement(entry, extra);
	const form: Params = {};
	const bindings: FieldBinding<Params>[] = [];
	const add = (param: string, binding: Omit<FieldBinding<Params>, "param">): void => {
		bindings.push({ param, ...binding });
	};

	if (params.video !== undefined) {
		form.video = params.video;
		add("video", { paths: [], bind: (value, binder) => bindVideoFile(binder, value, true, "video") });
	}
	if (params.image !== undefined) {
		form.image = params.image;
		add("image", {
			paths: [],
			bind: (value, binder) => bindSingleFile(binder, value, ["image_url"], true, "portrait image"),
		});
	}
	if (params.audio !== undefined) {
		form.audio = params.audio;
		add("audio", {
			paths: [],
			bind: (value, binder) => bindSingleFile(binder, value, ["audio_url"], true, "audio"),
		});
	}
	if (hasText(params.text)) {
		form.text = params.text;
		add("text", { paths: ["text"], required: true, label: "text" });
	}
	if (hasText(params.prompt)) {
		form.prompt = params.prompt;
		add("prompt", { paths: ["prompt", "text_prompt"], label: "prompt" });
	}
	if (params.voice !== undefined) {
		form.voice = params.voice;
		add("voice", { paths: ["voice_id"], label: "voice" });
	}
	if (params.syncMode !== undefined) {
		form.syncMode = params.syncMode;
		add("syncMode", { paths: [], bind: (value, binder) => bindSyncMode(binder, value) });
	}
	if (params.aspectRatio !== undefined || params.resolution !== undefined || params.size !== undefined) {
		form.__shape = true;
		bindings.push({
			param: "__shape",
			paths: [],
			bind: (_value, binder) => {
				bindVideoShape(binder, params.aspectRatio, params.resolution, params.size);
				return true;
			},
		});
	}
	if (params.emotion !== undefined) {
		form.emotion = params.emotion;
		add("emotion", { paths: ["emotion"], label: "emotion" });
	}
	if (params.seed !== undefined) {
		form.seed = params.seed;
		add("seed", { paths: ["seed"], label: "seed" });
	}
	form.__defaults = true;
	bindings.push({
		param: "__defaults",
		paths: [],
		bind: (_value, binder) => {
			if (params.emotion === undefined && binder.schema.required.includes("emotion")) {
				binder.setHealed("emotion", "neutral", "emotion");
				binder.note('emotion defaulted to "neutral" (model requires emotion)');
			}
			return true;
		},
	});

	const result = bindForm(entry.parsed, form, bindings, extra);
	return applySyncModeBridge(entry, result);
}

function buildInterpolateInput(entry: ModelSchemaEntry, params: Params): HealResult {
	const extra = isRecord(params.extra) ? params.extra : undefined;
	assertLoraRequirement(entry, extra);
	const form: Params = {};
	const bindings: FieldBinding<Params>[] = [];

	form.video = params.video;
	if (Array.isArray(params.video)) {
		bindings.push({
			param: "video",
			paths: [],
			bind: (value, binder) => bindInterpolateFrames(binder, value),
		});
	} else {
		bindings.push({
			param: "video",
			paths: [],
			bind: (value, binder) => bindVideoFile(binder, value, true, "video"),
		});
	}
	form.__interpolate = true;
	bindings.push({
		param: "__interpolate",
		paths: [],
		bind: (_value, binder) => bindInterpolateOptions(binder, params),
	});

	return bindForm(entry.parsed, form, bindings, extra);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Run one `media.video` action: normalize arguments, validate the core media inputs, take the model from `model`, the
 * action's role (`video` for `gen`, `videoEdit` for `edit`) or the anchors, then run it on its provider.
 */
export async function runMediaVideoAction(
	action: MediaVideoAction,
	rawParams: Record<string, unknown>,
	available: MediaAvailability,
	callId: string,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	if (!MEDIA_VIDEO_ACTIONS.includes(action)) {
		throw new ToolError(`Unknown media.video action ${JSON.stringify(action)}.`);
	}
	throwIfAborted(signal);
	const params = normalizeVideoParams(action, rawParams);
	const settingsInstance = ctx.settings ?? globalSettings;
	const cwd = ctx.sessionManager.getCwd();
	const outputPath = stringOrUndefined(params.outputPath);

	let lipsyncIsImage = false;
	if (action === "gen") {
		const { audioFile } = genAudioParts(params);
		const hasAnchor =
			firstDefined(params.image, params.firstFrame) !== undefined ||
			params.lastFrame !== undefined ||
			unwrapFileInputList(params.references).length > 0 ||
			unwrapFileInputList(params.referenceVideos).length > 0 ||
			audioFile !== undefined;
		if (!hasText(params.prompt) && !hasAnchor) {
			throw new ToolError(
				"media.video.gen needs a prompt or a media input (image, firstFrame, lastFrame, references, referenceVideos, or audio).",
			);
		}
	} else if (action === "edit") {
		if (unwrapFileInput(params.video) === undefined) throw new ToolError("media.video.edit needs a video input.");
	} else if (action === "extend") {
		if (unwrapFileInput(params.video) === undefined) throw new ToolError("media.video.extend needs a video input.");
	} else if (action === "upscale") {
		if (unwrapFileInput(params.video) === undefined) throw new ToolError("media.video.upscale needs a video input.");
	} else if (action === "lipsync") {
		if (params.video === undefined && params.image === undefined) {
			if (params.target === undefined) {
				throw new ToolError("media.video.lipsync needs a video or portrait image target.");
			}
			const kind = await classifyLipsyncTarget(params.target, cwd);
			if (kind === "image") params.image = params.target;
			else params.video = params.target;
			delete params.target;
		}
		lipsyncIsImage = params.image !== undefined && params.video === undefined;
		if (unwrapFileInput(params.video) === undefined && unwrapFileInput(params.image) === undefined) {
			throw new ToolError("media.video.lipsync needs a video or portrait image target.");
		}
		if (params.audio === undefined && !hasText(params.text)) {
			throw new ToolError("media.video.lipsync needs audio or text (with voice) to lip-sync.");
		}
		if (lipsyncIsImage && hasText(params.text) && params.audio === undefined) {
			throw new ToolError(
				"Image lip-sync needs an audio file; text + voice only works on an existing video target.",
			);
		}
	} else if (action === "interpolate") {
		const hasVideo = Array.isArray(params.video)
			? unwrapFileInputList(params.video).length > 0
			: unwrapFileInput(params.video) !== undefined;
		if (!hasVideo) throw new ToolError("media.video.interpolate needs a video file or frame array.");
	}

	const stencilAvailable = available.kinds.includes("video");
	const openrouterAvailable = available.openrouterVideo;
	const explicitModel = stringOrUndefined(params.model);
	if (params.model !== undefined && explicitModel === undefined) {
		throw new ToolError("model must be a non-empty string.");
	}

	const route = resolveMediaRoute(`video.${action}`, params, available, { ...ctx, settings: settingsInstance });

	let modelId: string;
	let client: MediaJobClient | undefined;
	const selected = route?.model ?? explicitModel;
	if (route?.kind === "extension") {
		modelId = route.model;
		client = route.client;
	} else if (selected !== undefined) {
		modelId = normalizeHostedModelId(selected);
		if (modelId.startsWith("fal/")) {
			if (!stencilAvailable) {
				throw new ToolError(
					"Stencil Cloud video models are not available in this session; log in to Stencil Cloud (/login) or omit model to use OpenRouter.",
				);
			}
		} else {
			if (action !== "gen") {
				throw new ToolError(
					`OpenRouter video models only support media.video.gen; media.video.${action} needs a fal/* model on Stencil Cloud.`,
				);
			}
			if (!openrouterAvailable) {
				throw new ToolError(
					"OpenRouter video is not available in this session; log in to OpenRouter (/login) or pass a fal/* model for Stencil Cloud.",
				);
			}
			const model = resolveOpenRouterVideoModel(selected, ctx, settingsInstance);
			return runOpenRouterGen(params, model, outputPath, callId, ctx, signal);
		}
	} else if (stencilAvailable) {
		modelId = routeStencilModel(action, params, lipsyncIsImage);
	} else if (openrouterAvailable) {
		if (action !== "gen") {
			throw new ToolError(
				`media.video.${action} needs a Stencil Cloud login (/login); OpenRouter video supports gen only.`,
			);
		}
		const model = resolveOpenRouterVideoModel(undefined, ctx, settingsInstance);
		return runOpenRouterGen(params, model, outputPath, callId, ctx, signal);
	} else {
		throw new ToolError(
			available.extensionJobs?.includes("video")
				? "No default video model is configured; pass `model`."
				: "No video model can run; log in to Stencil Cloud (/login) or OpenRouter.",
		);
	}

	client ??= new MediaClient({
		authStorage: ctx.modelRegistry.authStorage,
		sessionId: ctx.sessionManager.getSessionId(),
		fetch: ctx.fetch,
	});
	const builders: Record<MediaVideoAction, (entry: ModelSchemaEntry, input: Params) => HealResult> = {
		gen: buildGenInput,
		edit: buildEditInput,
		extend: buildExtendInput,
		upscale: buildUpscaleInput,
		lipsync: buildLipsyncInput,
		interpolate: buildInterpolateInput,
	};
	const build = builders[action];
	return runBoundHostedJob(client, modelId, entry => build(entry, params), { outputPath, cwd, signal });
}

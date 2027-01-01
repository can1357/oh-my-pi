/**
 * Hosted `media.audio` actions: SFX, music, stem/source separation, voice isolation, video-to-audio,
 * editing (remix/inpaint), and outpainting. Every action heals its inputs to the target model's schema
 * and delegates the hosted job to the shared job runner.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { MediaClient, type MediaJobClient } from "../../stencil/media-client";
import { ToolError } from "../tool-errors";
import {
	adaptSeconds,
	assertHostedModel,
	type ExtensionOption,
	fitExtensionInput,
	locateFields,
} from "./extension-form";
import {
	isArrayNode,
	type HealResult,
	isNullable,
	isNumericNode,
	leaves,
	nonNullLeaves,
	parseDurationSeconds,
	type RootSchema,
	type SchemaNode,
} from "./heal";
import { runBoundHostedJob } from "./job-runner";
import { resolveMediaRoute } from "./role-routing";
import type { ModelSchemaEntry } from "./schema-cache";
import { bindForm, type FieldBinding } from "./schema-fit";
import {
	type MediaActionOutcome,
	type MediaAvailability,
	type MediaContext,
	type MediaFile,
	mediaOutputOption,
	normalizeHostedModelId,
	unwrapFileInput,
} from "./types";

/** Actions offered by `media.audio`. */
export const MEDIA_AUDIO_ACTIONS = ["sfx", "music", "separate", "isolate", "fromVideo", "edit", "extend"] as const;
/** One `media.audio` action name. */
export type MediaAudioAction = (typeof MEDIA_AUDIO_ACTIONS)[number];

type Params = Record<string, unknown>;
type RawInput = Record<string, unknown>;

const DEFAULT_SFX_MODEL = "fal/elevenlabs/sound-effects/v2";
const LONG_SFX_MODEL = "fal/stable-audio-3/small/sfx/text-to-audio";
const SFX_MAX_SECONDS = 22;

const DEFAULT_MUSIC_MODEL = "fal/elevenlabs/music";
const LYRICS_MUSIC_MODEL = "fal/minimax-music/v2.6";
const IMAGE_MUSIC_MODEL = "fal/lyria3";
const REFERENCE_MUSIC_MODEL = "fal/minimax-music";

const DEFAULT_SEPARATE_MODEL = "fal/demucs";
const SAM_SEPARATE_MODEL = "fal/sam-audio/separate";
const SAM_SPAN_MODEL = "fal/sam-audio/span-separate";
const SAM_VISUAL_MODEL = "fal/sam-audio/visual-separate";

const DEFAULT_ISOLATE_MODEL = "fal/elevenlabs/audio-isolation";

const DEFAULT_FROM_VIDEO_MODEL = "fal/kling-video/video-to-audio";

const DEFAULT_EDIT_REMIX_MODEL = "fal/stable-audio-3/small/music/audio-to-audio";
const DEFAULT_EDIT_INPAINT_MODEL = "fal/stable-audio-3/small/music/audio-inpainting";
const LYRICS_EDIT_REMIX_MODEL = "fal/ace-step/audio-to-audio";
const LYRICS_EDIT_INPAINT_MODEL = "fal/ace-step/audio-inpaint";

const DEFAULT_EXTEND_MODEL = "fal/stable-audio-3/small/music/audio-outpainting";
const LYRICS_EXTEND_MODEL = "fal/ace-step/audio-outpaint";
const DEFAULT_EXTEND_SECONDS = 15;

const DEMUCS_STEMS = ["vocals", "drums", "bass", "other", "guitar", "piano"] as const;
const SIX_STEM_VARIANT = "htdemucs_6s";
const SIX_STEM_ONLY: Record<string, true> = { guitar: true, piano: true };
const KLING_PROMPT_LIMIT = 200;

const AUDIO_EXTENSIONS: Record<string, true> = {
	mp3: true,
	wav: true,
	flac: true,
	ogg: true,
	opus: true,
	m4a: true,
	aac: true,
	pcm: true,
};
const VIDEO_EXTENSIONS: Record<string, true> = {
	".mp4": true,
	".mov": true,
	".webm": true,
	".mkv": true,
	".avi": true,
	".m4v": true,
};

const OUTPUT_ALIASES = ["outputPath", "output_path", "out", "output", "saveTo", "save_to", "dest"] as const;
const PROMPT_ALIASES = ["prompt", "text"] as const;
const AUDIO_INPUT_ALIASES = [
	"audio",
	"input",
	"file",
	"src",
	"source",
	"path",
	"url",
	"audioUrl",
	"audio_url",
] as const;
const VIDEO_INPUT_ALIASES = [
	"video",
	"videoUrl",
	"video_url",
	"input",
	"file",
	"src",
	"source",
	"path",
	"url",
] as const;
const SEPARATE_INPUT_ALIASES = [
	"input",
	"audio",
	"audioUrl",
	"audio_url",
	"video",
	"videoUrl",
	"video_url",
	"file",
	"src",
	"source",
	"path",
	"url",
] as const;
const DURATION_ALIASES = ["duration", "secs", "seconds", "length", "len", "time"] as const;
const NEGATIVE_ALIASES = ["negativePrompt", "negative_prompt", "neg", "negative", "exclude"] as const;
const INSTRUMENTAL_ALIASES = ["instrumental", "inst", "noVocals", "no_vocals", "vocalFree", "vocal_free"] as const;
const FORMAT_ALIASES = [
	"format",
	"fmt",
	"codec",
	"ext",
	"outputFormat",
	"output_format",
	"audioFormat",
	"audio_format",
] as const;
const BITRATE_ALIASES = ["bitrate", "audio_bitrate", "audioBitrate"] as const;
const SAMPLE_RATE_ALIASES = ["sampleRate", "sample_rate"] as const;
const GUIDANCE_ALIASES = ["guidance", "cfg", "guidanceScale", "guidance_scale", "cfgStrength", "cfg_strength"] as const;
const STEPS_ALIASES = ["steps", "numSteps", "num_steps", "inferenceSteps", "inference_steps"] as const;
const STRENGTH_ALIASES = ["strength", "denoise", "noise", "variance", "initNoiseLevel", "init_noise_level"] as const;
const SEED_ALIASES = ["seed"] as const;
const EXPAND_ALIASES = ["expandPrompt", "expand_prompt"] as const;
const TAGS_ALIASES = ["tags"] as const;
const LYRICS_ALIASES = ["lyrics"] as const;
const MODE_ALIASES = ["mode", "edit_mode", "editMode"] as const;
const ORIGINAL_PROMPT_ALIASES = ["originalPrompt", "original_prompt", "originalTags", "original_tags"] as const;
const START_ALIASES = ["start", "maskStart", "mask_start", "from", "startTime", "start_time"] as const;
const END_ALIASES = ["end", "maskEnd", "mask_end", "to", "endTime", "end_time"] as const;
const BEFORE_ALIASES = ["before", "extendBefore", "extend_before", "prepend"] as const;
const AFTER_ALIASES = ["after", "extendAfter", "extend_after", "append"] as const;
const SFX_PROMPT_ALIASES = ["sfxPrompt", "sfx_prompt", "sfx", "soundEffectPrompt", "sound_effect_prompt"] as const;
const MUSIC_PROMPT_ALIASES = [
	"musicPrompt",
	"music_prompt",
	"bgm",
	"backgroundMusicPrompt",
	"background_music_prompt",
] as const;
const STEMS_ALIASES = ["stems", "stem", "tracks"] as const;
const VARIANT_ALIASES = ["variant", "demucsModel", "demucs_model", "checkpoint"] as const;
const QUALITY_ALIASES = ["quality", "acceleration", "speed"] as const;
const MASK_VIDEO_ALIASES = ["maskVideo", "mask_video", "maskVideoUrl", "mask_video_url"] as const;
const REFERENCE_ALIASES = [
	"referenceAudio",
	"reference_audio",
	"ref",
	"reference",
	"referenceUrl",
	"reference_url",
] as const;
const IMAGE_ALIASES = ["image", "img", "imageUrl", "image_url", "cover"] as const;
const LORAS_ALIASES = ["loras", "lora"] as const;
const FPS_ALIASES = ["fps", "framesPerSecond", "frames_per_second"] as const;
const LOOP_ALIASES = ["loop"] as const;
const PROMPT_INFLUENCE_ALIASES = ["promptInfluence", "prompt_influence"] as const;
const ASMR_ALIASES = ["asmr", "asmrMode", "asmr_mode"] as const;
const SPANS_ALIASES = ["spans", "span"] as const;

// ---------------------------------------------------------------------------
// Parameter reading
// ---------------------------------------------------------------------------

function normalizeKey(key: string): string {
	return key.replace(/[-_\s]/g, "").toLowerCase();
}

/** Read the first present alias of a canonical option, case/separator-insensitive. */
function readParam(params: Params, ...names: readonly string[]): unknown {
	for (const name of names) {
		const value = params[name];
		if (value !== undefined && value !== null) return value;
	}
	let normalized: Map<string, unknown> | undefined;
	for (const key in params) {
		const value = params[key];
		if (value === undefined || value === null) continue;
		normalized ??= new Map();
		normalized.set(normalizeKey(key), value);
	}
	if (!normalized) return undefined;
	for (const name of names) {
		const value = normalized.get(normalizeKey(name));
		if (value !== undefined) return value;
	}
	return undefined;
}

function readText(params: Params, names: readonly string[]): string | undefined {
	const value = readParam(params, ...names);
	if (typeof value === "string") return value.trim() === "" ? undefined : value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
}

function readBoolean(params: Params, names: readonly string[]): boolean | undefined {
	const value = readParam(params, ...names);
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
	if (typeof value === "string") {
		const text = value.trim().toLowerCase();
		if (text === "true" || text === "1" || text === "yes" || text === "on") return true;
		if (text === "false" || text === "0" || text === "no" || text === "off") return false;
	}
	return undefined;
}

function readModel(params: Params): string | undefined {
	const value = readParam(params, "model");
	if (typeof value !== "string" || value.trim() === "") return undefined;
	return normalizeHostedModelId(value);
}

function readOutputPath(params: Params): string | undefined {
	const shared = mediaOutputOption(params);
	if (typeof shared === "string" && shared !== "") return shared;
	const dest = readParam(params, ...OUTPUT_ALIASES, "filePath", "file_path");
	return typeof dest === "string" && dest.trim() !== "" ? dest : undefined;
}

function readExtra(params: Params): Record<string, unknown> {
	const value = readParam(params, "extra");
	return isRecord(value) ? { ...value } : {};
}

function readFileInput(params: Params, names: readonly string[]): { value: string; raw: unknown } | undefined {
	const raw = readParam(params, ...names);
	if (raw === undefined) return undefined;
	const value = unwrapFileInput(raw);
	if (typeof value === "string" && value.trim() !== "") return { value, raw };
	return undefined;
}

function extraValue(extra: Params, key: string): unknown {
	const normalized = normalizeKey(key);
	for (const name in extra) {
		if (normalizeKey(name) === normalized) return extra[name];
	}
	return undefined;
}

function extraHasKey(extra: Params, key: string): boolean {
	return extraValue(extra, key) !== undefined;
}

function toNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function formatNumber(value: number): string {
	return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

function formatSeconds(seconds: number): string {
	return `${formatNumber(seconds)}s`;
}

// ---------------------------------------------------------------------------
// Duration, format and bitrate parsing
// ---------------------------------------------------------------------------

interface ParsedSeconds {
	seconds: number;
	note?: string;
}

function durationParseNote(raw: unknown, seconds: number, label: string): string | undefined {
	if (typeof raw !== "string") return undefined;
	const text = raw.trim().toLowerCase();
	if (/^\d+(?:\.\d+)?$/.test(text)) return undefined;
	if (/^\d+(?:\.\d+)?\s*(?:s|sec|secs|second|seconds)$/.test(text)) return undefined;
	return `parsed ${label} ${JSON.stringify(raw)} as ${formatSeconds(seconds)}`;
}

function parseClockSeconds(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const match = /^\s*(\d+):([0-5]?\d(?:\.\d+)?)\s*$/.exec(value);
	if (!match) return undefined;
	const minutes = Number(match[1]);
	const rest = Number(match[2]);
	if (!Number.isFinite(minutes) || !Number.isFinite(rest)) return undefined;
	return minutes * 60 + rest;
}

function parseSecondsValue(value: unknown, label: string): ParsedSeconds {
	let seconds: number | undefined;
	if (typeof value === "number" && Number.isFinite(value)) {
		seconds = value;
	} else {
		const clock = parseClockSeconds(value);
		if (clock !== undefined) seconds = clock;
		else {
			let parsed: unknown;
			try {
				parsed = parseDurationSeconds(value);
			} catch {
				parsed = undefined;
			}
			if (typeof parsed === "number" && Number.isFinite(parsed)) seconds = parsed;
		}
	}
	if (seconds === undefined) {
		throw new ToolError(
			`Invalid ${label} ${JSON.stringify(value)}: use seconds (10), "10s", "500ms", "2m", or "1:30".`,
		);
	}
	return { seconds, note: durationParseNote(value, seconds, label) };
}

function parseOptionalSeconds(value: unknown, label: string): ParsedSeconds | undefined {
	if (value === undefined) return undefined;
	return parseSecondsValue(value, label);
}

function parseBitrate(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value <= 1000 ? Math.round(value * 1000) : Math.round(value);
	}
	if (typeof value === "string") {
		const match = /^\s*(\d+(?:\.\d+)?)\s*(k|kbps|kb|kb\/s)?\s*$/i.exec(value);
		if (!match) return undefined;
		const numeric = Number(match[1]);
		if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
		if (match[2]) return Math.round(numeric * 1000);
		return numeric <= 1000 ? Math.round(numeric * 1000) : Math.round(numeric);
	}
	return undefined;
}

function formatKbps(bps: number): string {
	return `${Math.round(bps / 1000)}k`;
}

function parseSampleRate(value: unknown): number | undefined {
	const numeric = toNumber(value);
	if (numeric === undefined || numeric <= 0) return undefined;
	return Math.round(numeric);
}

function inferFormatFromPath(outputPath: string | undefined): string | undefined {
	if (!outputPath || /[\\/]$/.test(outputPath)) return undefined;
	const base = outputPath.slice(Math.max(outputPath.lastIndexOf("/"), outputPath.lastIndexOf("\\")) + 1);
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return undefined;
	const ext = base.slice(dot + 1).toLowerCase();
	return AUDIO_EXTENSIONS[ext] ? ext : undefined;
}

function readFormatRequest(
	params: Params,
	outputPath: string | undefined,
): { value: string; inferred: boolean } | undefined {
	const raw = readParam(params, ...FORMAT_ALIASES);
	if (typeof raw === "string" && raw.trim() !== "") return { value: raw.trim(), inferred: false };
	if (typeof raw === "number" && Number.isFinite(raw)) return { value: String(raw), inferred: false };
	const inferred = inferFormatFromPath(outputPath);
	return inferred ? { value: inferred, inferred: true } : undefined;
}

function isVideoPath(value: string): boolean {
	let pathname = value;
	if (/^https?:\/\//i.test(value)) {
		try {
			pathname = new URL(value).pathname;
		} catch {
			pathname = value;
		}
	}
	const clean = pathname.split("?")[0]?.split("#")[0] ?? pathname;
	const base = clean.slice(clean.lastIndexOf("/") + 1);
	const dot = base.lastIndexOf(".");
	if (dot < 0) return false;
	return VIDEO_EXTENSIONS[base.slice(dot).toLowerCase()] === true;
}

// ---------------------------------------------------------------------------
// Schema helpers
// ---------------------------------------------------------------------------

function schemaProperties(node: SchemaNode): Readonly<Record<string, SchemaNode>> | undefined {
	if (node.properties) return node.properties;
	for (const leaf of leaves(node)) {
		if (leaf.properties) return leaf.properties;
	}
	return undefined;
}

function lookupSchemaPath(schema: RootSchema, dotted: string): SchemaNode | undefined {
	const parts = dotted.split(".");
	let node: SchemaNode | undefined = schema.fields[parts[0] ?? ""];
	for (let index = 1; index < parts.length && node; index++) {
		node = schemaProperties(node)?.[parts[index] ?? ""];
	}
	return node;
}

function findSchemaPath(schema: RootSchema, candidates: readonly string[]): string | undefined {
	for (const candidate of candidates) {
		if (lookupSchemaPath(schema, candidate)) return candidate;
	}
	return undefined;
}

function enumValuesOf(node: SchemaNode | undefined): readonly unknown[] | undefined {
	if (!node) return undefined;
	for (const leaf of leaves(node)) {
		if (Array.isArray(leaf.enum)) return leaf.enum;
		if (leaf.const !== undefined) return [leaf.const];
	}
	return undefined;
}

function numericEnumOf(node: SchemaNode | undefined): number[] | undefined {
	const values = enumValuesOf(node);
	if (!values) return undefined;
	const numbers: number[] = [];
	for (const value of values) if (typeof value === "number" && Number.isFinite(value)) numbers.push(value);
	return numbers.length > 0 ? numbers : undefined;
}

function stringEnumOf(node: SchemaNode | undefined): string[] | undefined {
	const values = enumValuesOf(node);
	if (!values) return undefined;
	const strings: string[] = [];
	for (const value of values) if (typeof value === "string") strings.push(value);
	return strings.length > 0 ? strings : undefined;
}

interface NumericRange {
	min?: number;
	max?: number;
	integer: boolean;
	defaultValue?: unknown;
}

function numericRangeOf(node: SchemaNode | undefined): NumericRange {
	const range: NumericRange = { integer: false };
	if (!node) return range;
	for (const leaf of nonNullLeaves(node)) {
		if (leaf.type === "integer" || leaf.type === "number") {
			if (leaf.type === "integer") range.integer = true;
			if (typeof leaf.minimum === "number") range.min = leaf.minimum;
			if (typeof leaf.maximum === "number") range.max = leaf.maximum;
			if (leaf.default !== undefined) range.defaultValue = leaf.default;
		}
	}
	return range;
}

function nearestNumber(target: number, values: readonly number[]): number {
	let best = values[0] ?? target;
	let bestDiff = Math.abs(target - best);
	for (const value of values) {
		const diff = Math.abs(target - value);
		if (diff < bestDiff || (diff === bestDiff && value > best)) {
			best = value;
			bestDiff = diff;
		}
	}
	return best;
}

function formatBounds(range: NumericRange, suffix: string): string {
	if (range.min !== undefined && range.max !== undefined) {
		return `${formatNumber(range.min)}${suffix}–${formatNumber(range.max)}${suffix}`;
	}
	if (range.min !== undefined) return `≥ ${formatNumber(range.min)}${suffix}`;
	if (range.max !== undefined) return `≤ ${formatNumber(range.max)}${suffix}`;
	return "unbounded";
}

function clampToRange(
	node: SchemaNode,
	value: number,
	label: string,
	model: string,
	notes: string[],
	suffix = "",
): number {
	const enumValues = numericEnumOf(node);
	if (enumValues && enumValues.length > 0) {
		const snapped = nearestNumber(value, enumValues);
		if (snapped !== value) {
			notes.push(`snapped ${label} ${formatNumber(value)}${suffix} to ${formatNumber(snapped)}${suffix} (${model})`);
		}
		return snapped;
	}
	const range = numericRangeOf(node);
	let result = value;
	if (range.integer) {
		const rounded = Math.round(result);
		if (rounded !== result) {
			notes.push(
				`rounded ${label} ${formatNumber(result)}${suffix} to ${formatNumber(rounded)}${suffix} (${model})`,
			);
			result = rounded;
		}
	}
	if (range.min !== undefined && result < range.min) {
		notes.push(
			`clamped ${label} ${formatNumber(result)}${suffix} to ${formatNumber(range.min)}${suffix} (${model} accepts ${formatBounds(range, suffix)})`,
		);
		result = range.min;
	}
	if (range.max !== undefined && result > range.max) {
		notes.push(
			`clamped ${label} ${formatNumber(result)}${suffix} to ${formatNumber(range.max)}${suffix} (${model} accepts ${formatBounds(range, suffix)})`,
		);
		result = range.max;
	}
	return result;
}

function setRawPath(target: RawInput, dotted: string, value: unknown): void {
	const parts = dotted.split(".");
	let current = target;
	for (let index = 0; index < parts.length - 1; index++) {
		const part = parts[index] ?? "";
		const existing = current[part];
		if (isRecord(existing)) {
			current = existing;
		} else {
			const created: RawInput = {};
			current[part] = created;
			current = created;
		}
	}
	current[parts[parts.length - 1] ?? dotted] = value;
}

// ---------------------------------------------------------------------------
// Option placement helpers
// ---------------------------------------------------------------------------

interface BuildState {
	schema: RootSchema;
	model: string;
	raw: RawInput;
	notes: string[];
}

function applyDurationAndFps(state: BuildState, duration: ParsedSeconds | undefined, fpsRaw: unknown): void {
	const { schema, raw, notes, model } = state;
	const fields = schema.fields;
	const fpsField = fields.frames_per_second ? "frames_per_second" : fields.fps ? "fps" : undefined;
	let fps: number | undefined;

	if (fpsRaw !== undefined) {
		const parsedFps = toNumber(fpsRaw);
		if (parsedFps === undefined || parsedFps <= 0) {
			throw new ToolError(`Invalid fps ${JSON.stringify(fpsRaw)}: expected a positive number such as 24.`);
		}
		if (fpsField && fields[fpsField]) {
			fps = clampToRange(fields[fpsField], parsedFps, "fps", model, notes);
			raw[fpsField] = fps;
		} else {
			notes.push(`dropped fps (${model} has no frame rate control)`);
		}
	}

	if (!duration) return;
	if (duration.note) notes.push(duration.note);
	const seconds = duration.seconds;

	if (fields.duration) {
		raw.duration = clampToRange(fields.duration, seconds, "duration", model, notes, "s");
		return;
	}
	if (fields.duration_seconds) {
		raw.duration_seconds = clampToRange(fields.duration_seconds, seconds, "duration", model, notes, "s");
		return;
	}
	if (fields.seconds_total) {
		raw.seconds_total = clampToRange(fields.seconds_total, seconds, "duration", model, notes, "s");
		return;
	}
	if (fields.total_seconds) {
		raw.total_seconds = clampToRange(fields.total_seconds, seconds, "duration", model, notes, "s");
		return;
	}
	if (fields.music_length_ms) {
		const range = numericRangeOf(fields.music_length_ms);
		const minSeconds = range.min !== undefined ? range.min / 1000 : undefined;
		const maxSeconds = range.max !== undefined ? range.max / 1000 : undefined;
		let clamped = seconds;
		if (minSeconds !== undefined && clamped < minSeconds) {
			notes.push(
				`clamped duration ${formatSeconds(seconds)} to ${formatSeconds(minSeconds)} (${model} accepts ${formatBounds({ min: minSeconds, max: maxSeconds, integer: false }, "s")})`,
			);
			clamped = minSeconds;
		}
		if (maxSeconds !== undefined && clamped > maxSeconds) {
			notes.push(
				`clamped duration ${formatSeconds(seconds)} to ${formatSeconds(maxSeconds)} (${model} accepts ${formatBounds({ min: minSeconds, max: maxSeconds, integer: false }, "s")})`,
			);
			clamped = maxSeconds;
		}
		const ms = Math.round(clamped * 1000);
		raw.music_length_ms = ms;
		notes.push(`converted duration ${formatSeconds(clamped)} to music_length_ms ${ms}`);
		return;
	}
	if (fields.num_frames) {
		let effectiveFps = fps;
		if (effectiveFps === undefined) {
			const fpsDefault = fpsField ? numericRangeOf(fields[fpsField]).defaultValue : undefined;
			effectiveFps = typeof fpsDefault === "number" && fpsDefault > 0 ? fpsDefault : 24;
		}
		const frames = Math.round(seconds * effectiveFps) + 1;
		const clampedFrames = clampToRange(fields.num_frames, frames, "num_frames", model, notes);
		raw.num_frames = clampedFrames;
		if (clampedFrames !== frames) {
			notes.push(
				`clamped duration ${formatSeconds(seconds)} to ${formatSeconds((clampedFrames - 1) / effectiveFps)} at ${formatNumber(effectiveFps)} fps (${model})`,
			);
		}
		notes.push(
			`converted duration ${formatSeconds(seconds)} at ${formatNumber(effectiveFps)} fps to num_frames ${clampedFrames}`,
		);
		return;
	}
	notes.push(`dropped duration (${model} determines length automatically)`);
}

function applyNegativePrompt(state: BuildState, value: string | undefined): void {
	if (value === undefined) return;
	if (state.schema.fields.negative_prompt) state.raw.negative_prompt = value;
	else state.notes.push(`dropped negativePrompt (${state.model} does not support negative prompting)`);
}

function applyExpandPrompt(state: BuildState, value: unknown): void {
	if (value === undefined) return;
	if (state.schema.fields.enable_prompt_expansion) state.raw.enable_prompt_expansion = value;
	else state.notes.push(`dropped expandPrompt (${state.model} has no prompt expansion)`);
}

function applySeed(state: BuildState, value: unknown): void {
	if (value === undefined) return;
	if (state.schema.fields.seed) state.raw.seed = value;
	else state.notes.push(`dropped seed (${state.model} is not seedable)`);
}

function applyGuidance(state: BuildState, value: unknown): void {
	if (value === undefined) return;
	const fields = state.schema.fields;
	const path = fields.guidance_scale ? "guidance_scale" : fields.cfg_strength ? "cfg_strength" : undefined;
	if (path) state.raw[path] = value;
	else state.notes.push(`dropped guidance (${state.model} has no guidance control)`);
}

function applySteps(state: BuildState, value: unknown): void {
	if (value === undefined) return;
	const path = findSchemaPath(state.schema, ["num_inference_steps", "number_of_steps", "num_steps", "steps"]);
	if (path) setRawPath(state.raw, path, value);
	else state.notes.push(`dropped steps (${state.model} has no step count)`);
}

// ---------------------------------------------------------------------------
// Format, bitrate and sample-rate healing
// ---------------------------------------------------------------------------

interface EncodingRequest {
	format: { value: string; inferred: boolean } | undefined;
	bitrateRaw: unknown;
	sampleRateRaw: unknown;
}

const FORMAT_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
	wav: ["wav", "flac", "pcm", "mp3", "ogg", "opus", "m4a", "aac"],
	flac: ["flac", "wav", "pcm", "mp3", "ogg", "opus", "m4a", "aac"],
	pcm: ["pcm", "wav", "flac", "mp3", "ogg", "opus", "m4a", "aac"],
	mp3: ["mp3", "ogg", "opus", "m4a", "aac", "flac", "wav", "pcm"],
	ogg: ["ogg", "opus", "mp3", "m4a", "aac", "flac", "wav", "pcm"],
	opus: ["opus", "ogg", "mp3", "m4a", "aac", "flac", "wav", "pcm"],
	m4a: ["m4a", "aac", "mp3", "ogg", "opus", "flac", "wav", "pcm"],
	aac: ["aac", "m4a", "mp3", "ogg", "opus", "flac", "wav", "pcm"],
};

function isElevenLabsFormatEnum(values: readonly string[]): boolean {
	let compound = 0;
	for (const value of values) {
		if (/^(mp3|pcm|ulaw|alaw|opus)_\d+/.test(value)) compound++;
	}
	return compound >= 3;
}

function compoundBitrates(values: readonly string[], prefix: string): number[] {
	const rates: number[] = [];
	for (const value of values) {
		const match = new RegExp(`^${prefix}_(\\d+)$`).exec(value.toLowerCase());
		if (match) rates.push(Number(match[1]));
	}
	return rates.sort((left, right) => left - right);
}

function pickCompound(
	values: readonly string[],
	prefix: string,
	bitrateBps: number | undefined,
	defaultKbps: number,
): string | undefined {
	const rates = compoundBitrates(values, prefix);
	if (rates.length === 0) return undefined;
	const kbps = bitrateBps !== undefined ? Math.round(bitrateBps / 1000) : defaultKbps;
	const picked = nearestNumber(kbps, rates);
	return `${prefix}_${picked}`;
}

interface ElevenLabsChoice {
	value?: string;
	bitrateUsed: boolean;
	sampleRateUsed: boolean;
}

function resolveElevenLabsFormat(
	state: BuildState,
	values: readonly string[],
	request: EncodingRequest,
	bitrateBps: number | undefined,
	sampleRate: number | undefined,
): ElevenLabsChoice {
	const { model, notes } = state;
	const lower = (text: string) => text.toLowerCase();
	const requested = request.format;

	const exact = requested ? values.find(value => lower(value) === lower(requested.value)) : undefined;
	if (exact) {
		if (bitrateBps !== undefined) {
			notes.push(`kept output_format '${exact}' (it already encodes quality; ignored bitrate)`);
		}
		const usesPcm = lower(exact).startsWith("pcm_");
		if (sampleRate !== undefined && !usesPcm) {
			notes.push(`kept output_format '${exact}'; sampleRate only applies to pcm outputs`);
		} else if (sampleRate !== undefined) {
			const encodedRate = Number(lower(exact).slice("pcm_".length));
			if (Number.isFinite(encodedRate) && encodedRate !== sampleRate) {
				notes.push(`kept output_format '${exact}'; ignored sampleRate ${sampleRate}Hz`);
			}
		}
		return { value: exact, bitrateUsed: bitrateBps !== undefined, sampleRateUsed: usesPcm };
	}

	const mp3Prefix = compoundBitrates(values, "mp3_44100").length > 0 ? "mp3_44100" : "mp3_22050";
	const bestMp3 = (): string | undefined => {
		const rates = compoundBitrates(values, mp3Prefix);
		if (rates.length === 0) return undefined;
		const highest = rates[rates.length - 1] ?? 192;
		const preferred = rates.includes(192) ? 192 : highest;
		return `${mp3Prefix}_${preferred}`;
	};
	if (!requested) {
		if (bitrateBps !== undefined) {
			const target = pickCompound(values, mp3Prefix, bitrateBps, 128);
			if (target) {
				notes.push(`set output_format '${target}' for bitrate ${formatKbps(bitrateBps)}`);
				return { value: target, bitrateUsed: true, sampleRateUsed: false };
			}
		}
		return { bitrateUsed: false, sampleRateUsed: false };
	}

	const format = requested.value.toLowerCase().replace(/^\./, "");
	if (format === "wav" || format === "flac") {
		const target = bestMp3();
		if (target) {
			if (requested.inferred) {
				notes.push(`outputPath extension '.${format}' is not offered by ${model}; using '${target}' (.mp3)`);
			} else {
				notes.push(`elevenlabs outputs mp3/opus/raw-pcm, not ${format} container; used '${target}'`);
			}
			return { value: target, bitrateUsed: true, sampleRateUsed: false };
		}
	}
	if (format === "pcm") {
		const rates = compoundBitrates(values, "pcm");
		if (rates.length > 0) {
			const wanted = sampleRate ?? 44100;
			const picked = nearestNumber(wanted, rates);
			const target = `pcm_${picked}`;
			if (requested.inferred) notes.push(`mapped outputPath format 'pcm' to '${target}'`);
			else {
				const detail = sampleRate !== undefined && picked !== sampleRate ? ` (nearest to ${sampleRate}Hz)` : "";
				notes.push(`mapped format 'pcm' to '${target}'${detail}`);
			}
			return { value: target, bitrateUsed: false, sampleRateUsed: sampleRate !== undefined };
		}
	}
	if (format === "ogg" || format === "opus") {
		const rates = compoundBitrates(values, "opus_48000");
		if (rates.length > 0) {
			const target = pickCompound(values, "opus_48000", bitrateBps, 128);
			if (target) {
				const detail = bitrateBps !== undefined ? ` (bitrate ${formatKbps(bitrateBps)})` : "";
				notes.push(`mapped format '${format}' to '${target}'${detail}`);
				return { value: target, bitrateUsed: true, sampleRateUsed: false };
			}
		}
	}
	if (format === "ulaw" || format === "alaw") {
		const target = values.find(value => lower(value).startsWith(`${format}_`));
		if (target) {
			notes.push(`mapped format '${format}' to '${target}'`);
			return { value: target, bitrateUsed: false, sampleRateUsed: false };
		}
	}
	if (format === "mp3") {
		const target = pickCompound(values, mp3Prefix, bitrateBps, 128);
		if (target) {
			if (requested.inferred && bitrateBps === undefined) {
				return { value: target, bitrateUsed: false, sampleRateUsed: false };
			}
			const detail = bitrateBps !== undefined ? ` for bitrate ${formatKbps(bitrateBps)}` : "";
			notes.push(`mapped format 'mp3' to '${target}'${detail}`);
			return { value: target, bitrateUsed: bitrateBps !== undefined, sampleRateUsed: false };
		}
	}

	const fallback = bestMp3();
	if (fallback) {
		notes.push(`format '${format}' is not offered by ${model}; used '${fallback}'`);
		return { value: fallback, bitrateUsed: true, sampleRateUsed: false };
	}
	return { bitrateUsed: false, sampleRateUsed: false };
}

function fallbackContainerFormat(requested: string, allowed: readonly string[]): string | undefined {
	const byLower = new Map<string, string>();
	for (const value of allowed) byLower.set(value.toLowerCase(), value);
	const chain = FORMAT_FALLBACKS[requested] ?? ["mp3", ...FORMAT_FALLBACKS.mp3];
	for (const candidate of chain) {
		const found = byLower.get(candidate);
		if (found) return found;
	}
	return allowed[0];
}

/** Schema paths of the encoding options, best first. */
interface EncodingPaths {
	format: readonly string[];
	bitrate: readonly string[];
	sampleRate: readonly string[];
}

const HOSTED_ENCODING_PATHS: EncodingPaths = {
	format: ["output_format", "audio_format", "audio_setting.format"],
	bitrate: ["bitrate", "output_bitrate", "audio_setting.bitrate"],
	sampleRate: ["sample_rate", "audio_setting.sample_rate"],
};

function applyEncoding(state: BuildState, request: EncodingRequest, paths = HOSTED_ENCODING_PATHS): void {
	const { schema, model, raw, notes } = state;
	const fmtPath = findSchemaPath(schema, paths.format);
	const brPath = findSchemaPath(schema, paths.bitrate);
	const srPath = findSchemaPath(schema, paths.sampleRate);

	const bitrateBps = request.bitrateRaw !== undefined ? parseBitrate(request.bitrateRaw) : undefined;
	if (request.bitrateRaw !== undefined && bitrateBps === undefined) {
		notes.push(`dropped bitrate ${JSON.stringify(request.bitrateRaw)}: expected e.g. "192k" or 192000`);
	}
	const sampleRate = request.sampleRateRaw !== undefined ? parseSampleRate(request.sampleRateRaw) : undefined;
	if (request.sampleRateRaw !== undefined && sampleRate === undefined) {
		notes.push(`dropped sampleRate ${JSON.stringify(request.sampleRateRaw)}: expected Hz, e.g. 44100`);
	}

	let bitrateUsed = false;
	let sampleRateUsed = false;

	const fmtNode = fmtPath ? lookupSchemaPath(schema, fmtPath) : undefined;
	const fmtValues = stringEnumOf(fmtNode);

	if (fmtPath) {
		if (fmtValues && isElevenLabsFormatEnum(fmtValues)) {
			const choice = resolveElevenLabsFormat(state, fmtValues, request, bitrateBps, sampleRate);
			bitrateUsed = choice.bitrateUsed;
			sampleRateUsed = choice.sampleRateUsed;
			if (choice.value) setRawPath(raw, fmtPath, choice.value);
		} else if (request.format) {
			const requested = request.format.value.toLowerCase().replace(/^\./, "");
			if (fmtValues) {
				const exact = fmtValues.find(value => value.toLowerCase() === requested);
				if (exact) {
					setRawPath(raw, fmtPath, exact);
				} else {
					const mapped = fallbackContainerFormat(requested, fmtValues);
					if (mapped) {
						const prefix = request.format.inferred ? "outputPath format" : "format";
						notes.push(`${prefix} '${requested}' is not supported by ${model}; using '${mapped}'`);
						setRawPath(raw, fmtPath, mapped);
					}
				}
			} else {
				setRawPath(raw, fmtPath, requested);
			}
		}
	} else if (request.format && !request.format.inferred) {
		notes.push(`dropped format '${request.format.value}' (${model} has a fixed output format)`);
	}

	if (bitrateBps !== undefined) {
		if (brPath && !bitrateUsed) {
			const node = lookupSchemaPath(schema, brPath);
			if (node) {
				const enumValues = numericEnumOf(node);
				const stringValues = stringEnumOf(node);
				if (enumValues && enumValues.length > 0) {
					// Choices this low are kilobits.
					const unit = Math.max(...enumValues) <= 1000 ? 1000 : 1;
					const snapped = nearestNumber(bitrateBps / unit, enumValues);
					setRawPath(raw, brPath, snapped);
					if (snapped * unit !== bitrateBps) {
						notes.push(`snapped bitrate ${formatKbps(bitrateBps)} to ${snapped} on ${model}`);
					}
				} else if (stringValues && stringValues.length > 0) {
					const pairs = stringValues.map(value => ({ value, bps: parseBitrate(value) }));
					const numeric = pairs.filter((pair): pair is { value: string; bps: number } => pair.bps !== undefined);
					if (numeric.length > 0) {
						const target = numeric.reduce((best, current) =>
							Math.abs(current.bps - bitrateBps) < Math.abs(best.bps - bitrateBps) ||
							(Math.abs(current.bps - bitrateBps) === Math.abs(best.bps - bitrateBps) && current.bps > best.bps)
								? current
								: best,
						);
						setRawPath(raw, brPath, target.value);
						if (target.bps !== bitrateBps) {
							notes.push(`snapped bitrate ${formatKbps(bitrateBps)} to '${target.value}' on ${model}`);
						}
					}
				} else if (isNumericNode(node)) {
					const unit = (numericRangeOf(node).max ?? Number.POSITIVE_INFINITY) <= 1000 ? 1000 : 1;
					setRawPath(raw, brPath, clampToRange(node, bitrateBps / unit, "bitrate", model, notes));
				} else {
					const formatted = formatKbps(bitrateBps);
					setRawPath(raw, brPath, formatted);
					if (request.bitrateRaw !== formatted) {
						notes.push(`normalized bitrate ${JSON.stringify(request.bitrateRaw)} to '${formatted}'`);
					}
				}
			}
		} else if (!brPath && !bitrateUsed) {
			notes.push(`dropped bitrate (${model} has no bitrate control)`);
		}
	}

	if (sampleRate !== undefined && !sampleRateUsed) {
		if (srPath) {
			const node = lookupSchemaPath(schema, srPath);
			if (node) {
				const snapped = clampToRange(node, sampleRate, "sampleRate", model, notes);
				setRawPath(raw, srPath, snapped);
			}
		} else {
			notes.push(`dropped sampleRate (${model} does not use sampleRate for this format)`);
		}
	}
}

// ---------------------------------------------------------------------------
// Shared input assembly
// ---------------------------------------------------------------------------

type Assembler = (state: BuildState) => void;

function finalizeInput(state: BuildState, userExtra: Params): HealResult {
	const params: Params = {};
	const bindings: FieldBinding<Params>[] = [];
	let index = 0;
	for (const path in state.raw) {
		const value = state.raw[path];
		if (value === undefined) continue;
		const param = `bound_${index++}`;
		params[param] = value;
		bindings.push({ param, paths: [path] });
	}
	const healed = bindForm(state.schema, params, bindings, userExtra);
	const input: RawInput = { ...healed.input };
	// Explicit nulls (e.g. Kling's omitted prompts) must survive to defeat schema defaults.
	for (const path in state.raw) {
		if (state.raw[path] !== null || path in input) continue;
		const node = state.schema.fields[path];
		if (node && isNullable(node)) input[path] = null;
	}
	return { ...healed, input, adjustments: [...state.notes, ...healed.adjustments] };
}

interface AudioPlan {
	model: string;
	build: (entry: ModelSchemaEntry) => HealResult;
}

function makeBuild(routing: readonly string[], userExtra: Params, assemble: Assembler): AudioPlan["build"] {
	return entry => {
		const state: BuildState = {
			schema: entry.parsed,
			model: entry.id,
			raw: {},
			notes: [...routing],
		};
		assemble(state);
		return finalizeInput(state, userExtra);
	};
}

function makePlan(model: string, routing: readonly string[], userExtra: Params, assemble: Assembler): AudioPlan {
	return { model, build: makeBuild(routing, userExtra, assemble) };
}

// ---------------------------------------------------------------------------
// SFX
// ---------------------------------------------------------------------------

interface SfxInputs {
	prompt: string;
	duration: ParsedSeconds | undefined;
	fpsRaw: unknown;
	loop: boolean | undefined;
	promptInfluence: unknown;
	negativePrompt: string | undefined;
	expandPrompt: unknown;
	seed: unknown;
	guidance: unknown;
	steps: unknown;
	loras: unknown;
	encoding: EncodingRequest;
}

function buildSfx(state: BuildState, inputs: SfxInputs): void {
	const { schema, raw, notes, model } = state;
	const fields = schema.fields;
	const promptPath = fields.prompt
		? "prompt"
		: fields.text
			? "text"
			: fields.sound_effect_prompt
				? "sound_effect_prompt"
				: undefined;
	if (!promptPath) throw new ToolError(`${model} does not accept a sound-effect prompt.`);
	raw[promptPath] = inputs.prompt;

	applyDurationAndFps(state, inputs.duration, inputs.fpsRaw);

	if (inputs.loop !== undefined) {
		if (fields.loop) raw.loop = inputs.loop;
		else notes.push(`dropped loop (${model} does not support looping)`);
	}
	if (inputs.promptInfluence !== undefined) {
		if (fields.prompt_influence) raw.prompt_influence = inputs.promptInfluence;
		else notes.push(`dropped promptInfluence (${model} has no prompt influence control)`);
	}
	applyNegativePrompt(state, inputs.negativePrompt);
	applyExpandPrompt(state, inputs.expandPrompt);
	applySeed(state, inputs.seed);
	applyGuidance(state, inputs.guidance);
	applySteps(state, inputs.steps);

	if (inputs.loras !== undefined) {
		if (fields.loras) raw.loras = inputs.loras;
		else notes.push(`dropped loras (${model} does not accept LoRAs)`);
	}

	applyEncoding(state, inputs.encoding);
}

function planSfx(
	params: Params,
	explicitModel: string | undefined,
	userExtra: Params,
	encoding: EncodingRequest,
): AudioPlan {
	const prompt = readText(params, PROMPT_ALIASES);
	if (!prompt) throw new ToolError("media.audio.sfx needs a prompt describing the sound.");
	const duration = parseOptionalSeconds(readParam(params, ...DURATION_ALIASES), "duration");
	const loras = normalizeLoras(readParam(params, ...LORAS_ALIASES));
	if (
		explicitModel === "fal/ltx-2.3-quality/text-to-audio/lora" &&
		loras === undefined &&
		!extraHasKey(userExtra, "loras")
	) {
		throw new ToolError("fal/ltx-2.3-quality/text-to-audio/lora needs loras: up to 3 { path, scale? } entries.");
	}

	const routing: string[] = [];
	let model = explicitModel;
	if (!model) {
		if (duration && duration.seconds > SFX_MAX_SECONDS) {
			model = LONG_SFX_MODEL;
			routing.push(
				`duration ${formatSeconds(duration.seconds)} exceeds ${SFX_MAX_SECONDS}s limit of ${DEFAULT_SFX_MODEL}; routed to ${model}`,
			);
		} else {
			model = DEFAULT_SFX_MODEL;
		}
	}

	const inputs: SfxInputs = {
		prompt,
		duration,
		fpsRaw: readParam(params, ...FPS_ALIASES),
		loop: readBoolean(params, LOOP_ALIASES),
		promptInfluence: readParam(params, ...PROMPT_INFLUENCE_ALIASES),
		negativePrompt: readText(params, NEGATIVE_ALIASES),
		expandPrompt: readParam(params, ...EXPAND_ALIASES),
		seed: readParam(params, ...SEED_ALIASES),
		guidance: readParam(params, ...GUIDANCE_ALIASES),
		steps: readParam(params, ...STEPS_ALIASES),
		loras,
		encoding,
	};

	return makePlan(model, routing, userExtra, state => buildSfx(state, inputs));
}

function normalizeLoras(value: unknown): unknown {
	if (value === undefined) return undefined;
	if (Array.isArray(value)) return value;
	if (typeof value === "string") return [{ path: value }];
	if (isRecord(value)) return [value];
	return value;
}

// ---------------------------------------------------------------------------
// Music
// ---------------------------------------------------------------------------

interface MusicInputs {
	prompt: string;
	lyrics: string | undefined;
	instrumental: boolean | undefined;
	image: string | undefined;
	referenceAudio: string | undefined;
	duration: ParsedSeconds | undefined;
	tags: string | undefined;
	negativePrompt: string | undefined;
	expandPrompt: unknown;
	seed: unknown;
	guidance: unknown;
	steps: unknown;
	encoding: EncodingRequest;
	userExtra: Params;
}

function normalizeTags(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() === "" ? undefined : value.trim();
	if (Array.isArray(value)) {
		const parts: string[] = [];
		for (const item of value) {
			if (typeof item === "string" && item.trim() !== "") parts.push(item.trim());
			else if (typeof item === "number" && Number.isFinite(item)) parts.push(String(item));
		}
		return parts.length > 0 ? parts.join(", ") : undefined;
	}
	return undefined;
}

function buildMusic(state: BuildState, inputs: MusicInputs): void {
	const { schema, raw, notes, model } = state;
	const fields = schema.fields;
	const { prompt, lyrics, instrumental, image, referenceAudio, duration, tags, negativePrompt } = inputs;
	let consumedLyrics = false;
	let consumedInstrumental = false;
	let consumedTags = false;
	let consumedImage = false;
	let consumedReference = false;
	let consumedNegative = false;

	if (model === "fal/elevenlabs/music") {
		consumedLyrics = true;
		consumedInstrumental = true;
		const compositionPlan = extraHasKey(inputs.userExtra, "composition_plan");
		const supplied: string[] = [];
		if (compositionPlan) {
			if (lyrics !== undefined || prompt !== undefined) supplied.push("prompt");
			if (instrumental !== undefined) supplied.push("instrumental");
			if (duration !== undefined) supplied.push("duration");
			notes.push(
				`composition_plan is set: omitted ${supplied.length > 0 ? supplied.join(", ") : "prompt, instrumental, duration"} on ${model}`,
			);
		} else {
			let promptText = prompt;
			if (lyrics !== undefined) {
				promptText = `${prompt}\n\nLyrics:\n${lyrics}`;
				notes.push(`appended lyrics to prompt (${model} has no lyrics field)`);
			}
			raw.prompt = promptText;
			if (instrumental !== undefined) raw.force_instrumental = instrumental;
			applyDurationAndFps(state, duration, undefined);
		}
	} else if (model === "fal/minimax-music/v2.5" || model === "fal/minimax-music/v2.6") {
		consumedLyrics = true;
		consumedInstrumental = true;
		raw.prompt = prompt;
		const extraInstrumental = extraValue(inputs.userExtra, "is_instrumental");
		const wantsInstrumental =
			instrumental === true || extraInstrumental === true || extraInstrumental === "true" || extraInstrumental === 1;
		if (wantsInstrumental) {
			if (instrumental === true) raw.is_instrumental = true;
			if (lyrics !== undefined) notes.push(`dropped lyrics because instrumental is true on ${model}`);
		} else if (lyrics !== undefined) {
			raw.lyrics = lyrics;
		} else if (!extraHasKey(inputs.userExtra, "lyrics") && !extraHasKey(inputs.userExtra, "lyrics_optimizer")) {
			raw.lyrics_optimizer = true;
			notes.push(
				`no lyrics or instrumental flag; set lyrics_optimizer: true so ${model} writes lyrics from the prompt`,
			);
		}
	} else if (model === "fal/minimax-music/v1.5" || model === "fal/minimax-music/v2") {
		consumedLyrics = true;
		consumedInstrumental = true;
		raw.prompt = prompt;
		const extraLyricsPrompt = extraHasKey(inputs.userExtra, "lyrics_prompt");
		if (instrumental === true) {
			if (!extraLyricsPrompt) {
				raw.lyrics_prompt = "[Instrumental]";
				notes.push(`instrumental: true set lyrics_prompt to "[Instrumental]" on ${model}`);
			}
			if (lyrics !== undefined) notes.push(`dropped lyrics because instrumental is true on ${model}`);
		} else if (lyrics !== undefined) {
			raw.lyrics_prompt = lyrics;
		} else if (!extraLyricsPrompt) {
			raw.lyrics_prompt = "[Instrumental]";
			notes.push(`no lyrics given; set lyrics_prompt to "[Instrumental]" on ${model}`);
		}
	} else if (model === "fal/minimax-music") {
		consumedLyrics = true;
		consumedInstrumental = true;
		consumedReference = true;
		if (referenceAudio === undefined && !extraHasKey(inputs.userExtra, "reference_audio_url")) {
			throw new ToolError(
				"fal/minimax-music needs referenceAudio (a .wav or .mp3 reference song longer than 15 seconds).",
			);
		}
		if (lyrics !== undefined) {
			raw.prompt = lyrics;
			if (prompt.trim() !== "") notes.push(`used lyrics as prompt on ${model}`);
		} else {
			raw.prompt = prompt;
		}
		if (referenceAudio !== undefined) raw.reference_audio_url = referenceAudio;
		if (instrumental === true) notes.push(`dropped instrumental: ${model} always sings its prompt lyrics`);
	} else if (model === "fal/lyria3" || model === "fal/lyria3/pro") {
		consumedNegative = true;
		raw.prompt = prompt;
		if (image !== undefined) {
			raw.image_url = image;
			consumedImage = true;
		}
		if (negativePrompt !== undefined) {
			notes.push(`dropped negativePrompt: ${model} does not support negative prompting`);
		}
	} else if (model.startsWith("fal/ace-step")) {
		consumedTags = true;
		if (fields.prompt && !fields.tags) {
			raw.prompt = prompt;
		} else if (fields.tags) {
			if (tags !== undefined) raw.tags = tags;
			else {
				raw.tags = prompt;
				notes.push(`mapped prompt to tags for ${model}`);
			}
		} else if (fields.prompt) {
			raw.prompt = prompt;
		} else {
			throw new ToolError(`${model} does not accept a music prompt.`);
		}
		if (fields.lyrics) {
			consumedLyrics = true;
			consumedInstrumental = true;
			if (instrumental === true) {
				raw.lyrics = "[instrumental]";
				notes.push(`instrumental: true set lyrics to "[instrumental]" on ${model}`);
			} else if (lyrics !== undefined) {
				raw.lyrics = lyrics;
			}
		} else if (fields.instrumental) {
			consumedInstrumental = true;
			if (instrumental !== undefined) raw.instrumental = instrumental;
			if (lyrics !== undefined) {
				consumedLyrics = true;
				notes.push(`dropped lyrics (${model} has no lyrics field)`);
			}
		} else if (lyrics !== undefined) {
			consumedLyrics = true;
			notes.push(`dropped lyrics (${model} has no lyrics field)`);
		}
	} else {
		const promptPath = fields.prompt ? "prompt" : fields.text ? "text" : undefined;
		if (!promptPath) throw new ToolError(`${model} does not accept a music prompt.`);
		raw[promptPath] = prompt;
		if (referenceAudio !== undefined && fields.reference_audio_url) {
			raw.reference_audio_url = referenceAudio;
			consumedReference = true;
		}
	}

	if (!consumedImage && image !== undefined) {
		if (fields.image_url) raw.image_url = image;
		else notes.push(`dropped image (${model} does not accept an image)`);
	}
	if (!consumedReference && referenceAudio !== undefined) {
		if (fields.reference_audio_url) raw.reference_audio_url = referenceAudio;
		else notes.push(`dropped referenceAudio (${model} does not accept reference audio)`);
	}
	if (!consumedTags && tags !== undefined) {
		if (fields.tags) raw.tags = tags;
		else notes.push(`dropped tags (${model} has no tags field)`);
	}
	if (!consumedLyrics && lyrics !== undefined) {
		if (fields.lyrics) raw.lyrics = lyrics;
		else notes.push(`dropped lyrics (${model} has no lyrics field)`);
	}
	if (!consumedInstrumental && instrumental !== undefined) {
		if (fields.force_instrumental) raw.force_instrumental = instrumental;
		else if (fields.is_instrumental) raw.is_instrumental = instrumental;
		else if (fields.instrumental) raw.instrumental = instrumental;
		else notes.push(`dropped instrumental (${model} has no instrumental control)`);
	}
	if (!consumedNegative) applyNegativePrompt(state, negativePrompt);
	if (model !== "fal/elevenlabs/music") applyDurationAndFps(state, duration, undefined);
	applyExpandPrompt(state, inputs.expandPrompt);
	applySeed(state, inputs.seed);
	applyGuidance(state, inputs.guidance);
	applySteps(state, inputs.steps);
	applyEncoding(state, inputs.encoding);
}

function planMusic(
	params: Params,
	explicitModel: string | undefined,
	userExtra: Params,
	encoding: EncodingRequest,
): AudioPlan {
	const prompt = readText(params, PROMPT_ALIASES);
	if (!prompt) throw new ToolError("media.audio.music needs a prompt describing the music.");
	const lyrics = readText(params, LYRICS_ALIASES);
	const image = readFileInput(params, IMAGE_ALIASES)?.value;
	const referenceAudio = readFileInput(params, REFERENCE_ALIASES)?.value;
	const duration = parseOptionalSeconds(readParam(params, ...DURATION_ALIASES), "duration");
	const instrumental = readBoolean(params, INSTRUMENTAL_ALIASES);

	const routing: string[] = [];
	let model = explicitModel;
	if (!model) {
		if (lyrics !== undefined) {
			model = LYRICS_MUSIC_MODEL;
			routing.push(`lyrics provided: routed to ${model}`);
		} else if (image !== undefined) {
			model = IMAGE_MUSIC_MODEL;
			routing.push(`image provided: routed to ${model}`);
		} else if (referenceAudio !== undefined) {
			model = REFERENCE_MUSIC_MODEL;
			routing.push(`referenceAudio provided: routed to ${model}`);
		} else {
			model = DEFAULT_MUSIC_MODEL;
		}
	}

	if (
		(model === "fal/minimax-music/v1.5" || model === "fal/minimax-music/v2" || model === "fal/minimax-music/v2.6") &&
		prompt.trim().length < 10
	) {
		throw new ToolError(`prompt must be at least 10 characters for ${model}; describe genre, mood, and instruments.`);
	}
	if (
		model === "fal/minimax-music" &&
		referenceAudio === undefined &&
		!extraHasKey(userExtra, "reference_audio_url")
	) {
		throw new ToolError(
			"fal/minimax-music needs referenceAudio (a .wav or .mp3 reference song longer than 15 seconds).",
		);
	}

	const inputs: MusicInputs = {
		prompt,
		lyrics,
		instrumental,
		image,
		referenceAudio,
		duration,
		tags: normalizeTags(readParam(params, ...TAGS_ALIASES)),
		negativePrompt: readText(params, NEGATIVE_ALIASES),
		expandPrompt: readParam(params, ...EXPAND_ALIASES),
		seed: readParam(params, ...SEED_ALIASES),
		guidance: readParam(params, ...GUIDANCE_ALIASES),
		steps: readParam(params, ...STEPS_ALIASES),
		encoding,
		userExtra,
	};

	return makePlan(model, routing, userExtra, state => buildMusic(state, inputs));
}

// ---------------------------------------------------------------------------
// Separate
// ---------------------------------------------------------------------------

interface SeparateInputs {
	input: string;
	prompt: string | undefined;
	spans: unknown;
	maskVideo: string | undefined;
	stems: string[] | undefined;
	variant: string | undefined;
	quality: string | undefined;
	encoding: EncodingRequest;
}

function normalizeStems(value: unknown): string[] | undefined {
	if (typeof value === "string") {
		return value
			.split(",")
			.map(item => item.trim().toLowerCase())
			.filter(Boolean);
	}
	if (Array.isArray(value)) {
		const out: string[] = [];
		for (const item of value) {
			if (typeof item !== "string") return undefined;
			const trimmed = item.trim().toLowerCase();
			if (trimmed !== "") out.push(trimmed);
		}
		return out;
	}
	return undefined;
}

function normalizeSpans(value: unknown): unknown {
	if (value === undefined) return undefined;
	if (Array.isArray(value)) return value;
	if (isRecord(value)) return [value];
	return value;
}

function buildSeparate(state: BuildState, inputs: SeparateInputs): void {
	const { schema, raw, notes, model } = state;
	const fields = schema.fields;

	if (fields.video_url && !fields.audio_url) {
		raw.video_url = inputs.input;
	} else if (fields.video_url && fields.audio_url && isVideoPath(inputs.input)) {
		raw.video_url = inputs.input;
	} else if (fields.audio_url) {
		raw.audio_url = inputs.input;
	} else {
		throw new ToolError(`${model} does not accept an audio or video input.`);
	}

	if (fields.prompt) {
		if (inputs.prompt !== undefined) raw.prompt = inputs.prompt;
		else if (model === SAM_SEPARATE_MODEL) {
			throw new ToolError(
				'fal/sam-audio/separate needs prompt describing the sound to extract (e.g. "ambulance siren").',
			);
		}
	} else if (inputs.prompt !== undefined) {
		notes.push(`dropped prompt (${model} separates fixed stems; omit model to extract a prompted sound)`);
	}

	if (inputs.spans !== undefined) {
		if (fields.spans) raw.spans = inputs.spans;
		else
			notes.push(
				`dropped spans (${model} does not support span separation; omit model to route to ${SAM_SPAN_MODEL})`,
			);
	} else if (model === SAM_SPAN_MODEL) {
		throw new ToolError("fal/sam-audio/span-separate needs spans: [{ start, end, include? }] in seconds.");
	}

	if (inputs.maskVideo !== undefined) {
		if (fields.mask_video_url) raw.mask_video_url = inputs.maskVideo;
		else {
			notes.push(
				`dropped maskVideo (${model} does not accept a mask video; omit model to route to ${SAM_VISUAL_MODEL})`,
			);
		}
	}

	if (inputs.stems !== undefined) {
		if (model === DEFAULT_SEPARATE_MODEL && fields.stems) raw.stems = inputs.stems;
		else notes.push(`dropped stems (${model} returns target and residual stems; use fal/demucs for musical stems)`);
	}

	if (inputs.variant !== undefined) {
		if (model === DEFAULT_SEPARATE_MODEL && fields.model) raw.model = inputs.variant;
		else notes.push(`dropped variant (${model} has no Demucs checkpoint option)`);
	}

	if (inputs.quality !== undefined) {
		if (fields.acceleration) raw.acceleration = inputs.quality;
		else notes.push(`dropped quality (${model} has no acceleration control)`);
	}

	applyEncoding(state, inputs.encoding);
}

function validateDemucsStems(stems: string[], model: string): void {
	const invalid: string[] = [];
	for (const stem of stems) {
		if (!(DEMUCS_STEMS as readonly string[]).includes(stem)) invalid.push(stem);
	}
	if (invalid.length === 0) return;
	const names = invalid.map(name => JSON.stringify(name)).join(", ");
	throw new ToolError(
		`Unsupported Demucs stem${invalid.length > 1 ? "s" : ""} ${names} on ${model}. Accepted stems: ${DEMUCS_STEMS.join(", ")}. ` +
			`To isolate an arbitrary sound, use media.audio.separate(audio, { prompt: ${JSON.stringify(invalid[0] ?? "sound")} }).`,
	);
}

function planSeparate(
	params: Params,
	explicitModel: string | undefined,
	userExtra: Params,
	encoding: EncodingRequest,
): AudioPlan {
	const file = (() => {
		const raw = readParam(params, ...SEPARATE_INPUT_ALIASES);
		if (raw === undefined) return undefined;
		const value = unwrapFileInput(raw);
		return typeof value === "string" && value.trim() !== "" ? value : undefined;
	})();
	if (!file) throw new ToolError("media.audio.separate needs an input audio or video file.");

	const prompt = readText(params, ["prompt"]);
	const spansRaw = readParam(params, ...SPANS_ALIASES);
	const spans = normalizeSpans(spansRaw);
	const maskVideoFile = readFileInput(params, MASK_VIDEO_ALIASES);
	const maskVideo = maskVideoFile?.value;
	const rawStems = readParam(params, ...STEMS_ALIASES);
	const stems = normalizeStems(rawStems);
	let variant = readText(params, VARIANT_ALIASES);
	const quality = readText(params, QUALITY_ALIASES);

	const routing: string[] = [];
	let model = explicitModel;
	if (!model) {
		const videoInput = isVideoPath(file) || maskVideo !== undefined;
		if (videoInput) {
			model = SAM_VISUAL_MODEL;
			routing.push(
				maskVideo !== undefined ? `maskVideo given: routed to ${model}` : `video input: routed to ${model}`,
			);
		} else if (spans !== undefined) {
			model = SAM_SPAN_MODEL;
			routing.push(`spans given: routed to ${model}`);
		} else if (prompt !== undefined) {
			model = SAM_SEPARATE_MODEL;
			routing.push(`prompt given: routed to ${model}`);
		} else {
			model = DEFAULT_SEPARATE_MODEL;
		}
	}

	if (model === DEFAULT_SEPARATE_MODEL) {
		if (rawStems !== undefined && stems === undefined) {
			throw new ToolError(
				`stems must be a stem name or list of stems on ${model}. Accepted stems: ${DEMUCS_STEMS.join(", ")}.`,
			);
		}
		if (stems !== undefined) {
			validateDemucsStems(stems, model);
			const needsSixStems = stems.some(stem => SIX_STEM_ONLY[stem] === true);
			if (needsSixStems && variant !== SIX_STEM_VARIANT) {
				const previous = variant;
				variant = SIX_STEM_VARIANT;
				routing.push(
					previous !== undefined
						? `guitar/piano stems require ${SIX_STEM_VARIANT}; upgraded Demucs variant from ${previous} to ${SIX_STEM_VARIANT}`
						: `guitar/piano stems require ${SIX_STEM_VARIANT}; set Demucs variant to ${SIX_STEM_VARIANT}`,
				);
			}
		}
	} else if (stems !== undefined) {
		// keep stems for the builder's drop note; no validation on non-demucs models
	}

	const inputs: SeparateInputs = {
		input: file,
		prompt,
		spans,
		maskVideo,
		stems,
		variant,
		quality,
		encoding,
	};

	return makePlan(model, routing, userExtra, state => buildSeparate(state, inputs));
}

// ---------------------------------------------------------------------------
// Isolate
// ---------------------------------------------------------------------------

interface IsolateInputs {
	input: string;
	encoding: EncodingRequest;
}

function buildIsolate(state: BuildState, inputs: IsolateInputs): void {
	const { schema, raw, model } = state;
	const fields = schema.fields;
	const video = isVideoPath(inputs.input);
	if (fields.audio_url && fields.video_url) {
		if (video) raw.video_url = inputs.input;
		else raw.audio_url = inputs.input;
	} else if (fields.video_url && !fields.audio_url) {
		raw.video_url = inputs.input;
	} else if (fields.audio_url) {
		raw.audio_url = inputs.input;
	} else {
		throw new ToolError(`${model} does not accept an audio or video input.`);
	}
	applyEncoding(state, inputs.encoding);
}

function planIsolate(
	params: Params,
	explicitModel: string | undefined,
	userExtra: Params,
	encoding: EncodingRequest,
): AudioPlan {
	const file = (() => {
		const raw = readParam(params, ...SEPARATE_INPUT_ALIASES);
		if (raw === undefined) return undefined;
		const value = unwrapFileInput(raw);
		return typeof value === "string" && value.trim() !== "" ? value : undefined;
	})();
	if (!file) throw new ToolError("media.audio.isolate needs an input audio or video file.");
	const model = explicitModel ?? DEFAULT_ISOLATE_MODEL;
	return makePlan(model, [], userExtra, state => buildIsolate(state, { input: file, encoding }));
}

// ---------------------------------------------------------------------------
// From video
// ---------------------------------------------------------------------------

interface FromVideoInputs {
	video: string;
	prompt: string | undefined;
	sfxPrompt: string | undefined;
	musicPrompt: string | undefined;
	asmr: boolean | undefined;
	duration: ParsedSeconds | undefined;
	negativePrompt: string | undefined;
	seed: unknown;
	guidance: unknown;
	steps: unknown;
	encoding: EncodingRequest;
}

function truncateKlingPrompt(
	value: string | undefined,
	label: string,
	model: string,
	notes: string[],
): string | undefined {
	if (value === undefined) return undefined;
	if (value.length <= KLING_PROMPT_LIMIT) return value;
	notes.push(`truncated ${label} to ${KLING_PROMPT_LIMIT} characters (${model} limit)`);
	return value.slice(0, KLING_PROMPT_LIMIT);
}

function buildFromVideo(state: BuildState, inputs: FromVideoInputs): void {
	const { schema, raw, notes, model } = state;
	const fields = schema.fields;
	if (fields.video_url) raw.video_url = inputs.video;
	else throw new ToolError(`${model} does not accept a video input.`);

	const kling = fields.sound_effect_prompt !== undefined || fields.background_music_prompt !== undefined;
	if (kling) {
		if (inputs.sfxPrompt !== undefined && inputs.prompt !== undefined) {
			notes.push(`used sfxPrompt over prompt for Kling sound effects on ${model}`);
		}
		const sfxSource = inputs.sfxPrompt ?? inputs.prompt;
		const sfx = truncateKlingPrompt(sfxSource, "sfxPrompt", model, notes);
		const music = truncateKlingPrompt(inputs.musicPrompt, "musicPrompt", model, notes);
		if (fields.sound_effect_prompt) raw.sound_effect_prompt = sfx ?? null;
		if (fields.background_music_prompt) raw.background_music_prompt = music ?? null;
		if (inputs.asmr !== undefined) {
			if (fields.asmr_mode) raw.asmr_mode = inputs.asmr;
			else notes.push(`dropped asmr (${model} has no ASMR mode)`);
		}
	} else {
		const promptText = inputs.prompt ?? inputs.sfxPrompt ?? inputs.musicPrompt;
		if (promptText === undefined) {
			if (schema.required.includes("prompt")) {
				throw new ToolError(`${model} needs a prompt describing the audio or sound effects.`);
			}
		} else if (fields.prompt) {
			raw.prompt = promptText;
			if (inputs.prompt === undefined) {
				const source = inputs.sfxPrompt !== undefined ? "sfxPrompt" : "musicPrompt";
				notes.push(`mapped ${source} to prompt on ${model}`);
			}
			if (inputs.prompt !== undefined && inputs.sfxPrompt !== undefined) {
				notes.push(`dropped sfxPrompt (${model} uses a single audio prompt)`);
			}
			if (inputs.prompt !== undefined && inputs.musicPrompt !== undefined) {
				notes.push(`dropped musicPrompt (${model} uses a single audio prompt)`);
			}
			if (inputs.prompt === undefined && inputs.sfxPrompt !== undefined && inputs.musicPrompt !== undefined) {
				notes.push(`dropped musicPrompt (${model} uses a single audio prompt)`);
			}
		} else if (fields.text) {
			raw.text = promptText;
		} else if (fields.sound_effect_prompt) {
			raw.sound_effect_prompt = promptText;
		} else {
			notes.push(`dropped prompt (${model} does not accept a prompt)`);
		}
		if (inputs.asmr !== undefined && !fields.asmr_mode) {
			notes.push(`dropped asmr (${model} has no ASMR mode)`);
		}
	}

	applyDurationAndFps(state, inputs.duration, undefined);
	applyNegativePrompt(state, inputs.negativePrompt);
	applySeed(state, inputs.seed);
	applyGuidance(state, inputs.guidance);
	applySteps(state, inputs.steps);
	applyEncoding(state, inputs.encoding);
}

function planFromVideo(
	params: Params,
	explicitModel: string | undefined,
	userExtra: Params,
	encoding: EncodingRequest,
): AudioPlan {
	const videoFile = readFileInput(params, VIDEO_INPUT_ALIASES);
	if (!videoFile) throw new ToolError("media.audio.fromVideo needs a video file.");
	const model = explicitModel ?? DEFAULT_FROM_VIDEO_MODEL;
	const inputs: FromVideoInputs = {
		video: videoFile.value,
		prompt: readText(params, PROMPT_ALIASES),
		sfxPrompt: readText(params, SFX_PROMPT_ALIASES),
		musicPrompt: readText(params, MUSIC_PROMPT_ALIASES),
		asmr: readBoolean(params, ASMR_ALIASES),
		duration: parseOptionalSeconds(readParam(params, ...DURATION_ALIASES), "duration"),
		negativePrompt: readText(params, NEGATIVE_ALIASES),
		seed: readParam(params, ...SEED_ALIASES),
		guidance: readParam(params, ...GUIDANCE_ALIASES),
		steps: readParam(params, ...STEPS_ALIASES),
		encoding,
	};
	return makePlan(model, [], userExtra, state => buildFromVideo(state, inputs));
}

// ---------------------------------------------------------------------------
// Edit & extend
// ---------------------------------------------------------------------------

const INPAINT_START_FIELDS = ["mask_start_seconds", "mask_start", "start_time", "seconds_start"] as const;
const INPAINT_END_FIELDS = ["mask_end_seconds", "mask_end", "end_time"] as const;
const EXTEND_AFTER_FIELDS = ["extend_seconds_after", "extend_after_duration"] as const;
const EXTEND_BEFORE_FIELDS = ["extend_seconds_before", "extend_before_duration"] as const;

function bindInpaintWindow(state: BuildState, start: ParsedSeconds | undefined, end: ParsedSeconds | undefined): void {
	const { schema, raw, notes, model } = state;
	const startPath = findSchemaPath(schema, INPAINT_START_FIELDS);
	const endPath = findSchemaPath(schema, INPAINT_END_FIELDS);
	const isInpaint = startPath !== undefined && endPath !== undefined;
	if (!isInpaint) {
		if (start !== undefined) notes.push(`dropped start (${model} is not an inpainting model)`);
		if (end !== undefined) notes.push(`dropped end (${model} is not an inpainting model)`);
		return;
	}
	if (start === undefined && end === undefined) {
		throw new ToolError(
			`${model} is an inpainting model: pass start and end (seconds), e.g. { start: 10, end: 22 }.`,
		);
	}
	const missingEnd = end === undefined && schema.required.includes(endPath);
	const missingStart = start === undefined && schema.required.includes(startPath);
	if (missingEnd || missingStart) {
		throw new ToolError(
			`${model} needs both start and end (seconds) to inpaint a segment, e.g. { start: 10, end: 22 }.`,
		);
	}
	if (start?.note) notes.push(start.note);
	if (end?.note) notes.push(end.note);

	let startSeconds = start?.seconds;
	let endSeconds = end?.seconds;
	if (startSeconds !== undefined && endSeconds !== undefined) {
		if (startSeconds === endSeconds) {
			throw new ToolError(
				`start and end must differ for inpainting (both ${formatSeconds(startSeconds)}); widen the window.`,
			);
		}
		if (startSeconds > endSeconds) {
			const swap = startSeconds;
			startSeconds = endSeconds;
			endSeconds = swap;
			notes.push(
				`swapped start and end so start < end (${formatSeconds(startSeconds)}–${formatSeconds(endSeconds)})`,
			);
		}
	}
	if (startSeconds !== undefined && startPath) {
		const node = lookupSchemaPath(schema, startPath);
		if (node) setRawPath(raw, startPath, clampToRange(node, startSeconds, "start", model, notes, "s"));
	}
	if (endSeconds !== undefined && endPath) {
		const node = lookupSchemaPath(schema, endPath);
		if (node) setRawPath(raw, endPath, clampToRange(node, endSeconds, "end", model, notes, "s"));
	}
}

interface EditInputs {
	audio: string;
	prompt: string;
	start: ParsedSeconds | undefined;
	end: ParsedSeconds | undefined;
	duration: ParsedSeconds | undefined;
	strength: unknown;
	lyrics: string | undefined;
	mode: string | undefined;
	originalPrompt: string | undefined;
	tags: string | undefined;
	negativePrompt: string | undefined;
	expandPrompt: unknown;
	seed: unknown;
	guidance: unknown;
	steps: unknown;
	encoding: EncodingRequest;
}

function buildEdit(state: BuildState, inputs: EditInputs): void {
	const { schema, raw, notes, model } = state;
	const fields = schema.fields;
	if (fields.audio_url) raw.audio_url = inputs.audio;
	else throw new ToolError(`${model} does not accept an audio input.`);

	if (fields.prompt) raw.prompt = inputs.prompt;
	else if (fields.tags) {
		if (inputs.tags !== undefined) raw.tags = inputs.tags;
		else {
			raw.tags = inputs.prompt;
			notes.push(`mapped prompt to tags for ${model}`);
		}
	} else {
		throw new ToolError(`${model} does not accept a prompt.`);
	}

	if (inputs.tags !== undefined) {
		if (fields.tags) raw.tags = inputs.tags;
		else notes.push(`dropped tags (${model} has no tags field)`);
	}
	if (inputs.lyrics !== undefined) {
		if (fields.lyrics) raw.lyrics = inputs.lyrics;
		else notes.push(`dropped lyrics (${model} has no lyrics field)`);
	}
	if (inputs.mode !== undefined) {
		if (fields.edit_mode) raw.edit_mode = inputs.mode;
		else notes.push(`dropped mode (${model} has no edit_mode)`);
	}

	if (fields.original_tags) {
		if (inputs.originalPrompt !== undefined) {
			raw.original_tags = inputs.originalPrompt;
		} else {
			const fallback = inputs.tags ?? inputs.prompt;
			raw.original_tags = fallback;
			notes.push(`set original_tags for ${model} from ${inputs.tags !== undefined ? "tags" : "prompt"}`);
		}
	} else if (inputs.originalPrompt !== undefined) {
		notes.push(`dropped originalPrompt (${model} has no original_tags field)`);
	}

	bindInpaintWindow(state, inputs.start, inputs.end);

	if (inputs.strength !== undefined) {
		const path = findSchemaPath(schema, ["init_noise_level", "strength", "variance"]);
		if (path) setRawPath(raw, path, inputs.strength);
		else notes.push(`dropped strength (${model} has no variation strength control)`);
	}

	applyDurationAndFps(state, inputs.duration, undefined);
	applyNegativePrompt(state, inputs.negativePrompt);
	applyExpandPrompt(state, inputs.expandPrompt);
	applySeed(state, inputs.seed);
	applyGuidance(state, inputs.guidance);
	applySteps(state, inputs.steps);
	applyEncoding(state, inputs.encoding);
}

interface ExtendInputs {
	audio: string;
	prompt: string;
	after: ParsedSeconds | undefined;
	before: ParsedSeconds | undefined;
	lyrics: string | undefined;
	tags: string | undefined;
	negativePrompt: string | undefined;
	expandPrompt: unknown;
	seed: unknown;
	guidance: unknown;
	steps: unknown;
	encoding: EncodingRequest;
}

function buildExtend(state: BuildState, inputs: ExtendInputs): void {
	const { schema, raw, notes, model } = state;
	const fields = schema.fields;
	if (fields.audio_url) raw.audio_url = inputs.audio;
	else throw new ToolError(`${model} does not accept an audio input.`);

	if (fields.prompt && !fields.tags) {
		raw.prompt = inputs.prompt;
	} else if (fields.tags) {
		if (inputs.tags !== undefined) raw.tags = inputs.tags;
		else {
			raw.tags = inputs.prompt;
			notes.push(`mapped prompt to tags for ${model}`);
		}
	} else if (fields.prompt) {
		raw.prompt = inputs.prompt;
	} else {
		throw new ToolError(`${model} does not accept a prompt.`);
	}

	if (inputs.tags !== undefined && fields.prompt) {
		if (fields.tags) raw.tags = inputs.tags;
		else notes.push(`dropped tags (${model} has no tags field)`);
	}
	if (inputs.lyrics !== undefined) {
		if (fields.lyrics) raw.lyrics = inputs.lyrics;
		else notes.push(`dropped lyrics (${model} has no lyrics field)`);
	}

	const afterPath = findSchemaPath(schema, EXTEND_AFTER_FIELDS);
	const beforePath = findSchemaPath(schema, EXTEND_BEFORE_FIELDS);
	if (inputs.after !== undefined) {
		if (inputs.after.note) notes.push(inputs.after.note);
		if (afterPath) {
			const node = lookupSchemaPath(schema, afterPath);
			if (node) setRawPath(raw, afterPath, clampToRange(node, inputs.after.seconds, "after", model, notes, "s"));
		} else {
			notes.push(`dropped after (${model} does not support outpainting after the clip)`);
		}
	}
	if (inputs.before !== undefined) {
		if (inputs.before.note) notes.push(inputs.before.note);
		if (beforePath) {
			const node = lookupSchemaPath(schema, beforePath);
			if (node) setRawPath(raw, beforePath, clampToRange(node, inputs.before.seconds, "before", model, notes, "s"));
		} else {
			notes.push(`dropped before (${model} does not support outpainting before the clip)`);
		}
	}

	applyNegativePrompt(state, inputs.negativePrompt);
	applyExpandPrompt(state, inputs.expandPrompt);
	applySeed(state, inputs.seed);
	applyGuidance(state, inputs.guidance);
	applySteps(state, inputs.steps);
	applyEncoding(state, inputs.encoding);
}

function planExtend(
	params: Params,
	explicitModel: string | undefined,
	userExtra: Params,
	encoding: EncodingRequest,
	audio: string,
	prompt: string,
	options: { routing?: string[]; after?: ParsedSeconds; before?: ParsedSeconds; fromEdit?: boolean } = {},
): AudioPlan {
	const routing = [...(options.routing ?? [])];
	const lyrics = readText(params, LYRICS_ALIASES);
	const mode = readText(params, MODE_ALIASES)?.toLowerCase();
	const afterRaw = readParam(params, ...AFTER_ALIASES);
	const beforeRaw = readParam(params, ...BEFORE_ALIASES);
	const duration = parseOptionalSeconds(readParam(params, ...DURATION_ALIASES), "duration");
	let after = options.after ?? parseOptionalSeconds(afterRaw, "after");
	const before = options.before ?? parseOptionalSeconds(beforeRaw, "before");

	let model = explicitModel;
	if (!model) {
		if (lyrics !== undefined || mode === "lyrics") {
			model = LYRICS_EXTEND_MODEL;
			routing.push(`lyrics provided: routed to ${model}`);
		} else {
			model = DEFAULT_EXTEND_MODEL;
		}
	}

	if (after === undefined && before === undefined) {
		if (duration !== undefined) {
			after = duration;
			routing.push("mapped duration to after (outpainting extends the end)");
		} else if (!options.fromEdit) {
			after = { seconds: DEFAULT_EXTEND_SECONDS };
			routing.push(`defaulted after to ${formatSeconds(DEFAULT_EXTEND_SECONDS)} (outpainting extends the end)`);
		}
	} else if (duration !== undefined) {
		routing.push("dropped duration (outpainting uses after/before)");
	}

	const inputs: ExtendInputs = {
		audio,
		prompt,
		after,
		before,
		lyrics,
		tags: normalizeTags(readParam(params, ...TAGS_ALIASES)),
		negativePrompt: readText(params, NEGATIVE_ALIASES),
		expandPrompt: readParam(params, ...EXPAND_ALIASES),
		seed: readParam(params, ...SEED_ALIASES),
		guidance: readParam(params, ...GUIDANCE_ALIASES),
		steps: readParam(params, ...STEPS_ALIASES),
		encoding,
	};

	return makePlan(model, routing, userExtra, state => buildExtend(state, inputs));
}

function planEdit(
	params: Params,
	explicitModel: string | undefined,
	userExtra: Params,
	encoding: EncodingRequest,
): AudioPlan {
	const audio = (() => {
		const raw = readParam(params, ...AUDIO_INPUT_ALIASES);
		if (raw === undefined) return undefined;
		const value = unwrapFileInput(raw);
		return typeof value === "string" && value.trim() !== "" ? value : undefined;
	})();
	if (!audio) throw new ToolError("media.audio.edit needs an audio file.");
	const prompt = readText(params, PROMPT_ALIASES);
	if (!prompt) throw new ToolError("media.audio.edit needs a prompt describing the change.");

	const afterRaw = readParam(params, ...AFTER_ALIASES);
	const beforeRaw = readParam(params, ...BEFORE_ALIASES);
	if (afterRaw !== undefined || beforeRaw !== undefined) {
		const routing = explicitModel === undefined ? ["before/after given to edit: routed to outpainting"] : [];
		return planExtend(params, explicitModel, userExtra, encoding, audio, prompt, {
			routing,
			after: parseOptionalSeconds(afterRaw, "after"),
			before: parseOptionalSeconds(beforeRaw, "before"),
			fromEdit: true,
		});
	}

	const startRaw = readParam(params, ...START_ALIASES);
	const endRaw = readParam(params, ...END_ALIASES);
	const start = parseOptionalSeconds(startRaw, "start");
	const end = parseOptionalSeconds(endRaw, "end");
	const lyrics = readText(params, LYRICS_ALIASES);
	const mode = readText(params, MODE_ALIASES)?.toLowerCase();
	const inpaint = start !== undefined || end !== undefined;

	const routing: string[] = [];
	let model = explicitModel;
	if (!model) {
		if (inpaint) {
			if (lyrics !== undefined || mode === "lyrics") {
				model = LYRICS_EDIT_INPAINT_MODEL;
				routing.push(`inpaint window + lyrics: routed to ${model}`);
			} else {
				model = DEFAULT_EDIT_INPAINT_MODEL;
				routing.push(`inpaint window given: routed to ${model}`);
			}
		} else if (lyrics !== undefined || mode === "lyrics") {
			model = LYRICS_EDIT_REMIX_MODEL;
			routing.push(`lyrics/mode requested: routed to ${model}`);
		} else {
			model = DEFAULT_EDIT_REMIX_MODEL;
		}
	}

	const inputs: EditInputs = {
		audio,
		prompt,
		start,
		end,
		duration: parseOptionalSeconds(readParam(params, ...DURATION_ALIASES), "duration"),
		strength: readParam(params, ...STRENGTH_ALIASES),
		lyrics,
		mode,
		originalPrompt: readText(params, ORIGINAL_PROMPT_ALIASES),
		tags: normalizeTags(readParam(params, ...TAGS_ALIASES)),
		negativePrompt: readText(params, NEGATIVE_ALIASES),
		expandPrompt: readParam(params, ...EXPAND_ALIASES),
		seed: readParam(params, ...SEED_ALIASES),
		guidance: readParam(params, ...GUIDANCE_ALIASES),
		steps: readParam(params, ...STEPS_ALIASES),
		encoding,
	};

	return makePlan(model, routing, userExtra, state => buildEdit(state, inputs));
}

function planExtendAction(
	params: Params,
	explicitModel: string | undefined,
	userExtra: Params,
	encoding: EncodingRequest,
): AudioPlan {
	const audio = (() => {
		const raw = readParam(params, ...AUDIO_INPUT_ALIASES);
		if (raw === undefined) return undefined;
		const value = unwrapFileInput(raw);
		return typeof value === "string" && value.trim() !== "" ? value : undefined;
	})();
	if (!audio) throw new ToolError("media.audio.extend needs an audio file.");
	const prompt = readText(params, PROMPT_ALIASES);
	if (!prompt) throw new ToolError("media.audio.extend needs a prompt describing the continuation.");
	return planExtend(params, explicitModel, userExtra, encoding, audio, prompt);
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function attachStems(outcome: MediaActionOutcome): MediaActionOutcome {
	const details = outcome.details;
	const stems: Record<string, MediaFile> = {};
	for (const file of details.files) {
		if (file.field) stems[file.field] = file;
	}
	return { ...outcome, details: { ...details, stems } };
}

// ---------------------------------------------------------------------------
// Models of extension providers
// ---------------------------------------------------------------------------

const PROMPT_FIELDS = ["prompt", "text_prompt", "text", "description"] as const;
const TAGS_FIELDS = ["tags", "style", "genre"] as const;
const LYRICS_FIELDS = ["lyrics", "lyrics_prompt"] as const;
const DURATION_FIELDS = [
	"duration",
	"duration_seconds",
	"seconds",
	"seconds_total",
	"total_seconds",
	"length_seconds",
	"duration_ms",
	"music_length_ms",
] as const;
const FILE_FIELDS = ["input_url", "input", "file_url", "file", "source_url", "source", "media_url", "media"] as const;
const AUDIO_FIELDS = ["audio_url", "audio", "input_audio_url", "input_audio", "audio_file", ...FILE_FIELDS] as const;
const VIDEO_FIELDS = ["video_url", "video", "input_video_url", "input_video", "video_file"] as const;
const FORMAT_FIELDS = ["output_format", "audio_format", "response_format", "format", "codec"] as const;
const AFTER_FIELDS = [...EXTEND_AFTER_FIELDS, "extend_after", "after", "extend_seconds"] as const;
const BEFORE_FIELDS = [...EXTEND_BEFORE_FIELDS, "extend_before", "before"] as const;

/** Whether a format field speaks of audio containers; `output_format: "url" | "hex"` does not. */
function takesAudioFormat(node: SchemaNode | undefined): boolean {
	const values = stringEnumOf(node);
	return (
		!values ||
		values.some(value =>
			value
				.toLowerCase()
				.split(/[^a-z0-9]+/)
				.some(token => AUDIO_EXTENSIONS[token] === true),
		)
	);
}

/** A list of stems in the shape of the model's field: a list, or one string. */
function adaptStems(value: unknown, _field: string, node: SchemaNode): unknown {
	return Array.isArray(value) && !isArrayNode(node) ? value.join(",") : value;
}

/**
 * Input for an extension's model, by its schema alone: the hosted builders know the fields, limits and quirks of fal's
 * models. The action's plan has already checked `params`.
 */
function buildExtensionInput(
	action: MediaAudioAction,
	params: Params,
	userExtra: Params,
	encoding: EncodingRequest,
	entry: ModelSchemaEntry,
): HealResult {
	const schema = entry.parsed;
	const notes: string[] = [];
	const options: ExtensionOption[] = [];
	const add = (
		name: string,
		value: unknown,
		fields: readonly string[],
		how?: Omit<ExtensionOption, "name" | "value" | "fields">,
	): void => {
		if (value !== undefined) options.push({ name, value, fields, ...how });
	};
	const seconds = (name: string, aliases: readonly string[]): number | undefined => {
		const parsed = parseOptionalSeconds(readParam(params, ...aliases), name);
		if (parsed?.note) notes.push(parsed.note);
		return parsed?.seconds;
	};
	const file = (name: string, aliases: readonly string[], fields: readonly string[], required = false): void =>
		add(name, readFileInput(params, aliases)?.value, fields, { file: true, required });

	const prompt = readText(params, action === "separate" || action === "isolate" ? ["prompt"] : PROMPT_ALIASES);
	const tags = normalizeTags(readParam(params, ...TAGS_ALIASES));
	const lyrics = readText(params, LYRICS_ALIASES);
	const duration = seconds("duration", DURATION_ALIASES);
	const adapt = adaptSeconds;
	switch (action) {
		case "sfx":
			add("prompt", prompt, [...PROMPT_FIELDS, "sound_effect_prompt"], { required: true });
			add("duration", duration, DURATION_FIELDS, { adapt });
			add("fps", readParam(params, ...FPS_ALIASES), ["fps", "frames_per_second"]);
			add("loop", readBoolean(params, LOOP_ALIASES), ["loop"]);
			add("promptInfluence", readParam(params, ...PROMPT_INFLUENCE_ALIASES), ["prompt_influence"]);
			add("loras", normalizeLoras(readParam(params, ...LORAS_ALIASES)), ["loras"]);
			break;
		case "music":
			add("prompt", prompt, [...PROMPT_FIELDS, ...TAGS_FIELDS], { required: true });
			add("tags", tags, TAGS_FIELDS);
			add("lyrics", lyrics, LYRICS_FIELDS);
			add("instrumental", readBoolean(params, INSTRUMENTAL_ALIASES), [
				"instrumental",
				"is_instrumental",
				"force_instrumental",
				"make_instrumental",
			]);
			add("duration", duration, DURATION_FIELDS, { adapt });
			file("image", IMAGE_ALIASES, ["image_url", "image", "input_image"]);
			file("referenceAudio", REFERENCE_ALIASES, ["reference_audio_url", "reference_audio", "reference_url"]);
			break;
		case "separate":
		case "isolate": {
			const input = readFileInput(params, SEPARATE_INPUT_ALIASES)?.value ?? "";
			add("input", input, isVideoPath(input) ? [...VIDEO_FIELDS, ...AUDIO_FIELDS] : AUDIO_FIELDS, {
				file: true,
				required: true,
			});
			if (action === "isolate") break;
			add("prompt", prompt, PROMPT_FIELDS, { required: true });
			add("stems", normalizeStems(readParam(params, ...STEMS_ALIASES)), ["stems", "stem"], {
				adapt: adaptStems,
				required: true,
			});
			add("spans", normalizeSpans(readParam(params, ...SPANS_ALIASES)), ["spans"], { required: true });
			file("maskVideo", MASK_VIDEO_ALIASES, ["mask_video_url", "mask_video"], true);
			add("variant", readText(params, VARIANT_ALIASES), ["variant", "model_variant", "checkpoint"]);
			add("quality", readText(params, QUALITY_ALIASES), ["quality", "acceleration"]);
			break;
		}
		case "fromVideo":
			file("video", VIDEO_INPUT_ALIASES, [...VIDEO_FIELDS, ...FILE_FIELDS], true);
			// The plain prompt goes first, so the special ones fall back to its field only when it is free.
			add("prompt", prompt, [...PROMPT_FIELDS, "sound_effect_prompt"]);
			add("sfxPrompt", readText(params, SFX_PROMPT_ALIASES), [
				"sound_effect_prompt",
				"sfx_prompt",
				...PROMPT_FIELDS,
			]);
			add("musicPrompt", readText(params, MUSIC_PROMPT_ALIASES), [
				"background_music_prompt",
				"music_prompt",
				...PROMPT_FIELDS,
			]);
			add("asmr", readBoolean(params, ASMR_ALIASES), ["asmr_mode", "asmr"]);
			add("duration", duration, DURATION_FIELDS, { adapt });
			break;
		case "edit":
		case "extend": {
			file("audio", AUDIO_INPUT_ALIASES, AUDIO_FIELDS, true);
			add("prompt", prompt, [...PROMPT_FIELDS, ...TAGS_FIELDS], { required: true });
			add("tags", tags, TAGS_FIELDS);
			add("lyrics", lyrics, LYRICS_FIELDS);
			// Without its window or side, the job would change another part of the clip than the caller asked for.
			const after = seconds("after", AFTER_ALIASES);
			const before = seconds("before", BEFORE_ALIASES);
			add("after", after, AFTER_FIELDS, { adapt, required: true });
			add("before", before, BEFORE_FIELDS, { adapt, required: true });
			if (action === "extend") {
				const sided = after !== undefined || before !== undefined;
				if (duration !== undefined) {
					add("duration", duration, sided ? DURATION_FIELDS : [...AFTER_FIELDS, ...DURATION_FIELDS], { adapt });
				} else if (!sided && locateFields(schema, AFTER_FIELDS).length > 0) {
					add("after", DEFAULT_EXTEND_SECONDS, AFTER_FIELDS, { adapt });
					notes.push(`defaulted after to ${formatSeconds(DEFAULT_EXTEND_SECONDS)}`);
				}
				break;
			}
			let start = seconds("start", START_ALIASES);
			let end = seconds("end", END_ALIASES);
			if (start !== undefined && end !== undefined) {
				if (start === end) throw new ToolError("start and end must differ; widen the window.");
				if (start > end) {
					[start, end] = [end, start];
					notes.push("swapped start and end so start < end");
				}
			}
			add("start", start, [...INPAINT_START_FIELDS, "start_seconds", "start"], { adapt, required: true });
			add("end", end, [...INPAINT_END_FIELDS, "end_seconds", "seconds_end", "end"], { adapt, required: true });
			add("duration", duration, DURATION_FIELDS, { adapt });
			add("strength", readParam(params, ...STRENGTH_ALIASES), ["strength", "init_noise_level", "variance"]);
			add("mode", readText(params, MODE_ALIASES), ["edit_mode", "mode"]);
			add("originalPrompt", readText(params, ORIGINAL_PROMPT_ALIASES), ["original_prompt", "original_tags"]);
			break;
		}
	}
	add("negativePrompt", readText(params, NEGATIVE_ALIASES), ["negative_prompt"]);
	add("expandPrompt", readParam(params, ...EXPAND_ALIASES), ["enable_prompt_expansion", "expand_prompt"]);
	add("seed", readParam(params, ...SEED_ALIASES), ["seed"]);
	add("guidance", readParam(params, ...GUIDANCE_ALIASES), ["guidance_scale", "cfg_strength", "cfg_scale", "guidance"]);
	add("steps", readParam(params, ...STEPS_ALIASES), [
		"num_inference_steps",
		"number_of_steps",
		"num_steps",
		"inference_steps",
		"steps",
	]);

	const encoded: BuildState = { schema, model: entry.id, raw: {}, notes };
	applyEncoding(encoded, encoding, {
		format: [
			...locateFields(schema, FORMAT_FIELDS).filter(field => takesAudioFormat(schema.fields[field])),
			"audio_setting.format",
		],
		bitrate: [...locateFields(schema, ["bitrate", "output_bitrate", "audio_bitrate"]), "audio_setting.bitrate"],
		sampleRate: [...locateFields(schema, ["sample_rate", "output_sample_rate"]), "audio_setting.sample_rate"],
	});
	for (const field in encoded.raw) add(field, encoded.raw[field], [field]);
	return fitExtensionInput(entry, options, userExtra, notes);
}

/**
 * Run one `media.audio` action on the model the call or its role names, else on the hosted default for its inputs,
 * healing the request to that model's schema. `separate` also returns a `stems` map.
 */
export async function runMediaAudioAction(
	action: MediaAudioAction,
	params: Params,
	available: MediaAvailability,
	_callId: string,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	if (!MEDIA_AUDIO_ACTIONS.includes(action)) {
		throw new ToolError(`Unknown media.audio action ${JSON.stringify(action)}.`);
	}
	const requested = readModel(params);
	const route = resolveMediaRoute(`audio.${action}`, { ...params, model: requested }, available, ctx);
	const explicitModel = route?.model ?? requested;
	if (route?.kind !== "extension") {
		assertHostedModel(explicitModel);
		if (!available.kinds.includes("audio")) {
			const hint = available.extensionJobs?.includes("audio")
				? ' Pass a model from media.job.models({ kind: "audio" }).'
				: "";
			throw new ToolError(
				`media.audio is not available: this session's Stencil login does not include hosted audio models.${hint}`,
			);
		}
	}

	const userExtra = readExtra(params);
	const outputPath = readOutputPath(params);
	const encoding: EncodingRequest = {
		format: readFormatRequest(params, outputPath),
		bitrateRaw: readParam(params, ...BITRATE_ALIASES),
		sampleRateRaw: readParam(params, ...SAMPLE_RATE_ALIASES),
	};

	let plan: AudioPlan;
	switch (action) {
		case "sfx":
			plan = planSfx(params, explicitModel, userExtra, encoding);
			break;
		case "music":
			plan = planMusic(params, explicitModel, userExtra, encoding);
			break;
		case "separate":
			plan = planSeparate(params, explicitModel, userExtra, encoding);
			break;
		case "isolate":
			plan = planIsolate(params, explicitModel, userExtra, encoding);
			break;
		case "fromVideo":
			plan = planFromVideo(params, explicitModel, userExtra, encoding);
			break;
		case "edit":
			plan = planEdit(params, explicitModel, userExtra, encoding);
			break;
		case "extend":
			plan = planExtendAction(params, explicitModel, userExtra, encoding);
			break;
	}

	let client: MediaJobClient;
	let build = plan.build;
	if (route?.kind === "extension") {
		client = route.client;
		build = entry => buildExtensionInput(action, params, userExtra, encoding, entry);
	} else {
		client = new MediaClient({
			authStorage: ctx.modelRegistry.authStorage,
			sessionId: ctx.sessionManager.getSessionId(),
			fetch: ctx.fetch,
		});
	}
	const cwd = ctx.sessionManager.getCwd();
	const outcome = await runBoundHostedJob(client, plan.model, build, {
		outputPath,
		cwd,
		signal,
	});
	return action === "separate" ? attachStems(outcome) : outcome;
}

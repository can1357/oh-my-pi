/** Generic schema-guided coercion of media model inputs against Cloud's fal JSON Schema dialect. */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { FileFieldPolicy } from "../media-files";
import { ToolError } from "../tool-errors";

/** How a schema field treats local file paths during upload resolution (`strict` or `opportunistic`). */
export type { FileFieldPolicy } from "../media-files";

/** One node of the JSON Schema dialect (unions flattened on demand by {@link leaves}). */
export interface SchemaNode {
	type?: string | readonly string[];
	title?: string;
	description?: string;
	format?: string;
	enum?: readonly unknown[];
	const?: unknown;
	default?: unknown;
	minimum?: number;
	maximum?: number;
	exclusiveMinimum?: number;
	exclusiveMaximum?: number;
	minItems?: number;
	maxItems?: number;
	required?: readonly string[];
	properties?: Readonly<Record<string, SchemaNode>>;
	items?: SchemaNode;
	anyOf?: readonly SchemaNode[];
	oneOf?: readonly SchemaNode[];
	allOf?: readonly SchemaNode[];
}

/** A model's input schema reduced to its root fields, required keys, and conditional alternatives. */
export interface RootSchema {
	fields: Readonly<Record<string, SchemaNode>>;
	required: readonly string[];
	/** Root `anyOf`/`oneOf` required sets (e.g. Gemini edit models); at least one must be satisfied. */
	requiredAlternatives: readonly (readonly string[])[];
}

/** Options controlling {@link healAgainstSchema} and {@link healValue}. */
export interface HealOptions {
	/** Drop unknown optional keys with an adjustment note (default: true). */
	dropUnknown?: boolean;
	/** Snap non-matching numbers to nearest numeric enum or clamp to [min, max] (default: true). */
	clampAndSnap?: boolean;
	/** Extra caller-key -> candidate schema-key aliases (merged ahead of GENERIC_ALIASES). */
	aliases?: Readonly<Record<string, readonly string[]>>;
	/** Dot-path prefix for nested recursion diagnostics. */
	path?: string;
	/** Enforce root required / requiredAlternatives checks (default: true). */
	validate?: boolean;
}

/** Healed value of one schema node, with its coercion tier and notes. */
export interface HealedField {
	value: unknown;
	/** 0 exact, 1 lossless coercion, 2 clamped/snapped or typo repair. */
	tier: 0 | 1 | 2;
	adjustments: string[];
	fileFields: Map<string, FileFieldPolicy>;
}

/** Result of healing a whole model input. */
export interface HealResult {
	input: Record<string, unknown>;
	/** Concise human-readable notes for every healing action applied (empty when clean). */
	adjustments: string[];
	/** Exact paths (e.g. "image_url", "context[1].image_url", "background.value") needing upload resolution. */
	fileFields: Map<string, FileFieldPolicy>;
}

const ENUM_DISPLAY_MAX = 12;
const URL_KEY = /(?:^|_)ur[il]s?$/i;
const STRICT_MEDIA_KEY = /^(?:model_image|garment_image|face_image)$/i;
const FILE_KEY = /(?:^|_)(?:path|file|image|video|audio|mask|mesh|model)s?$/i;
const NON_FILE_TEXT_KEY = /^(?:prompt|text|lyrics|tags|negative_prompt|caption|description|title|name|system_prompt)$/i;
const URL_HINT = /\b(?:url|urls|uri|link|path|file|upload)\b|https?:\/\//i;
const SECONDS_ALIAS_KEY = /^(?:duration|secs|seconds|length|audiolength)$/i;

/** Caller-key aliases tried before fuzzy typo matching, in priority order. */
const GENERIC_ALIASES: Readonly<Record<string, readonly string[]>> = {
	img: ["image_url", "image_urls", "input_image", "model_image", "start_image_url"],
	image: ["image_url", "image_urls", "input_image", "start_image_url", "first_frame_url", "model_image"],
	images: ["image_urls", "image_url", "input_images", "input_image", "start_image_urls"],
	video: ["video_url", "video_urls", "input_video", "start_video_url"],
	videos: ["video_urls", "video_url"],
	audio: ["audio_url", "audio_urls", "input_audio"],
	audios: ["audio_urls", "audio_url"],
	mask: ["mask_url", "mask_urls", "mask"],
	aspect: ["aspect_ratio"],
	ratio: ["aspect_ratio"],
	secs: ["duration", "duration_seconds", "seconds_total", "total_seconds", "music_length_ms"],
	seconds: ["duration", "duration_seconds", "seconds_total", "total_seconds", "music_length_ms"],
	duration: ["duration", "duration_seconds", "seconds_total", "total_seconds", "music_length_ms"],
	steps: ["num_inference_steps", "steps", "inference_steps"],
	cfg: ["guidance_scale", "cfg_scale", "guidance"],
	n: ["num_images", "num_samples", "num_outputs", "num_videos"],
	count: ["num_images", "num_samples", "num_outputs", "num_videos"],
	res: ["resolution"],
	size: ["image_size", "video_size", "resolution"],
	format: ["output_format", "audio_format", "format"],
	neg: ["negative_prompt"],
	negative: ["negative_prompt"],
	withaudio: ["generate_audio", "with_audio", "enable_audio"],
	sound: ["generate_audio", "with_audio", "enable_audio"],
	prompt: ["prompt", "text_prompt", "text"],
};

interface Attempt {
	value: unknown;
	tier: 0 | 1 | 2;
	adjustments: string[];
	fileFields: Map<string, FileFieldPolicy>;
	enumerated: boolean;
}

interface Failure {
	path?: string;
	node?: SchemaNode;
	missing?: string[];
	dropped?: string[];
}

/** A JSON value as a schema node, when it is a plain object. */
function asNode(value: unknown): SchemaNode | undefined {
	return isRecord(value) ? (value as SchemaNode) : undefined;
}

function hasSchemaShape(node: SchemaNode): boolean {
	return (
		node.type !== undefined ||
		node.enum !== undefined ||
		node.const !== undefined ||
		node.properties !== undefined ||
		node.items !== undefined
	);
}

function isEmptySchema(node: SchemaNode): boolean {
	return !hasSchemaShape(node);
}

/** Flattened leaves of a schema node, preserving keywords declared beside a union. */
export function leaves(node: SchemaNode | undefined): SchemaNode[] {
	if (!node || !isRecord(node)) return [];
	const children: SchemaNode[] = [
		...(Array.isArray(node.anyOf) ? node.anyOf : []),
		...(Array.isArray(node.oneOf) ? node.oneOf : []),
		...(Array.isArray(node.allOf) ? node.allOf : []),
	];
	const self: SchemaNode = { ...node };
	delete self.anyOf;
	delete self.oneOf;
	delete self.allOf;
	const hasSelf = hasSchemaShape(self);
	if (children.length === 0) return hasSelf ? [node] : [];
	const out: SchemaNode[] = [];
	if (hasSelf) out.push(self);
	const parentDescription: string | undefined = typeof node.description === "string" ? node.description : undefined;
	for (const child of children) {
		for (const leaf of leaves(child)) {
			if (parentDescription && !leaf.description) {
				out.push({ ...leaf, description: parentDescription });
			} else {
				out.push(leaf);
			}
		}
	}
	return out;
}

function leafTypes(leaf: SchemaNode): string[] {
	const raw = leaf.type;
	if (typeof raw === "string") return [raw];
	if (Array.isArray(raw)) return raw.filter((t): t is string => typeof t === "string");
	if (leaf.properties !== undefined) return ["object"];
	if (leaf.items !== undefined) return ["array"];
	if (Array.isArray(leaf.enum)) {
		const out = new Set<string>();
		for (const value of leaf.enum) {
			if (value === null) out.add("null");
			else if (typeof value === "string") out.add("string");
			else if (typeof value === "number") out.add(Number.isInteger(value) ? "integer" : "number");
			else if (typeof value === "boolean") out.add("boolean");
		}
		return [...out];
	}
	if (leaf.const !== undefined) {
		if (leaf.const === null) return ["null"];
		if (typeof leaf.const === "number") return [Number.isInteger(leaf.const) ? "integer" : "number"];
		if (typeof leaf.const === "string") return ["string"];
		if (typeof leaf.const === "boolean") return ["boolean"];
	}
	return [];
}

/** Whether any branch of `node` accepts `null`. */
export function isNullable(node: SchemaNode): boolean {
	return leaves(node).some(
		leaf => leafTypes(leaf).includes("null") || (Array.isArray(leaf.enum) && leaf.enum.includes(null)),
	);
}

/** All leaves of `node` other than pure-null branches. */
export function nonNullLeaves(node: SchemaNode | undefined): SchemaNode[] {
	return leaves(node).filter(leaf => {
		const types = leafTypes(leaf);
		if (types.some(t => t !== "null")) return true;
		if (types.length > 0) return false;
		return Array.isArray(leaf.enum) ? leaf.enum.some(v => v !== null) : leaf.const !== undefined;
	});
}

/** Whether every non-null branch of `node` is a plain boolean without enum/const. */
export function isBooleanOnly(node: SchemaNode): boolean {
	const branches = nonNullLeaves(node);
	return (
		branches.length > 0 &&
		branches.every(leaf => {
			const types = leafTypes(leaf).filter(t => t !== "null");
			return (
				types.length > 0 && types.every(t => t === "boolean") && leaf.enum === undefined && leaf.const === undefined
			);
		})
	);
}

function enumIsNumeric(leaf: SchemaNode): boolean {
	if (!Array.isArray(leaf.enum)) return false;
	const values = leaf.enum.filter(value => value !== null);
	return values.length > 0 && values.every(value => numericValue(value) !== undefined);
}

/** Whether every non-null branch of `node` describes a number (numeric enums included). */
export function isNumericNode(node: SchemaNode): boolean {
	const branches = nonNullLeaves(node);
	return (
		branches.length > 0 &&
		branches.every(leaf => {
			const types = leafTypes(leaf).filter(t => t !== "null");
			return (types.length > 0 && types.every(t => t === "number" || t === "integer")) || enumIsNumeric(leaf);
		})
	);
}

/** Whether every non-null branch of `node` describes text (string-typed enums included). */
export function isTextualNode(node: SchemaNode): boolean {
	const branches = nonNullLeaves(node);
	return (
		branches.length > 0 &&
		branches.every(leaf => {
			const types = leafTypes(leaf).filter(t => t !== "null");
			if (types.includes("string")) return true;
			return Array.isArray(leaf.enum) && leaf.enum.some(value => typeof value === "string");
		})
	);
}

/** Whether any branch of `node` accepts an object with numeric `width` and `height` fields. */
export function isDimensionsNode(node: SchemaNode): boolean {
	return nonNullLeaves(node).some(
		leaf =>
			leaf.properties !== undefined &&
			Object.hasOwn(leaf.properties, "width") &&
			Object.hasOwn(leaf.properties, "height"),
	);
}

/** Whether any branch of `node` accepts an array. */
export function isArrayNode(node: SchemaNode): boolean {
	return nonNullLeaves(node).some(leaf => leafTypes(leaf).includes("array") || leaf.items !== undefined);
}

/** Extract root fields, required keys and conditional required alternatives from a raw JSON Schema. */
export function extractRootSchema(schema: unknown): RootSchema {
	const root = asNode(schema);
	const fields: Record<string, SchemaNode> = {};
	const required: string[] = [];
	const alternatives: string[][] = [];
	if (!root) return { fields, required, requiredAlternatives: alternatives };

	const addRequired = (target: string[], key: unknown): void => {
		if (typeof key === "string" && !target.includes(key)) target.push(key);
	};
	const mergeProps = (props: Readonly<Record<string, SchemaNode>> | undefined): void => {
		if (!props) return;
		for (const name in props) {
			if (!Object.hasOwn(props, name)) continue;
			const incoming = asNode(props[name]);
			if (!incoming) continue;
			const existing = fields[name];
			if (!existing) fields[name] = incoming;
			else if (!isEmptySchema(incoming) && isEmptySchema(existing)) fields[name] = incoming;
		}
	};

	const self: SchemaNode = { ...root };
	delete self.anyOf;
	delete self.oneOf;
	delete self.allOf;
	if (hasSchemaShape(self)) {
		mergeProps(self.properties);
		if (Array.isArray(self.required)) for (const key of self.required) addRequired(required, key);
	}

	const collectBranch = (branch: SchemaNode): void => {
		for (const leaf of leaves(branch)) {
			mergeProps(leaf.properties);
			if (Array.isArray(leaf.required) && leaf.required.length > 0) {
				const alt: string[] = [];
				for (const key of leaf.required) addRequired(alt, key);
				if (alt.length === 0) continue;
				if (
					!alternatives.some(existing => existing.length === alt.length && existing.every((k, i) => k === alt[i]))
				) {
					alternatives.push(alt);
				}
			}
		}
	};
	for (const child of [...(root.anyOf ?? []), ...(root.oneOf ?? [])]) collectBranch(child);
	for (const child of root.allOf ?? []) {
		for (const leaf of leaves(child)) {
			mergeProps(leaf.properties);
			if (Array.isArray(leaf.required)) for (const key of leaf.required) addRequired(required, key);
		}
	}
	return { fields, required, requiredAlternatives: alternatives };
}

function valueLabel(value: unknown): string {
	return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

function formatChoices(values: readonly unknown[]): string {
	const shown = values.slice(0, ENUM_DISPLAY_MAX).map(valueLabel).join(", ");
	return values.length > ENUM_DISPLAY_MAX ? `${shown}, +${values.length - ENUM_DISPLAY_MAX} more` : shown;
}

function describeNode(node: SchemaNode): string {
	const branches = nonNullLeaves(node);
	const types = new Set<string>();
	const choices: unknown[] = [];
	const seen = new Set<string>();
	for (const leaf of branches) {
		for (const type of leafTypes(leaf)) if (type !== "null") types.add(type);
		if (Array.isArray(leaf.enum)) {
			for (const value of leaf.enum) {
				if (value === null) continue;
				const key = valueLabel(value);
				if (!seen.has(key)) {
					seen.add(key);
					choices.push(value);
				}
			}
		}
		if (leaf.const !== undefined) {
			const key = valueLabel(leaf.const);
			if (!seen.has(key)) {
				seen.add(key);
				choices.push(leaf.const);
			}
		}
	}
	const parts: string[] = [];
	if (types.size > 0) parts.push([...types].join(" | "));
	if (choices.length > 0) parts.push(`choices: ${formatChoices(choices)}`);
	const mins = new Set<number>();
	const maxs = new Set<number>();
	for (const leaf of branches) {
		if (typeof leaf.minimum === "number") mins.add(leaf.minimum);
		if (typeof leaf.maximum === "number") maxs.add(leaf.maximum);
	}
	if (mins.size === 1) parts.push(`>= ${[...mins][0]}`);
	if (maxs.size === 1) parts.push(`<= ${[...maxs][0]}`);
	if (isNullable(node)) parts.push("nullable");
	return parts.join(" ") || "value";
}

/** Parse a duration value (`5`, `"5"`, `"5s"`, `"1m"`, `"500ms"`) into seconds. */
export function parseDurationSeconds(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
	if (typeof value !== "string") return undefined;
	const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|msec|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)?\s*$/i.exec(
		value.trim(),
	);
	if (!match) return undefined;
	const amount = Number(match[1]);
	if (!Number.isFinite(amount) || amount < 0) return undefined;
	const unit = (match[2] ?? "s").toLowerCase();
	if (unit.startsWith("ms") || unit.startsWith("msec") || unit.startsWith("milli")) return amount / 1000;
	if (unit === "m" || unit.startsWith("min")) return amount * 60;
	return amount;
}

function parseMilliseconds(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) : undefined;
	}
	if (typeof value !== "string") return undefined;
	const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|msec|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)?\s*$/i.exec(
		value.trim(),
	);
	if (!match) return undefined;
	const amount = Number(match[1]);
	if (!Number.isFinite(amount) || amount < 0) return undefined;
	const unit = (match[2] ?? "s").toLowerCase();
	if (unit.startsWith("ms") || unit.startsWith("msec") || unit.startsWith("milli")) return Math.round(amount);
	if (unit === "m" || unit.startsWith("min")) return Math.round(amount * 60_000);
	return Math.round(amount * 1000);
}

function numericValue(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed === "" || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return undefined;
	const num = Number(trimmed);
	return Number.isFinite(num) ? num : undefined;
}

/** Parse `WxH`, `{ width, height }` or `[w, h]` dimensions into rounded positive integers. */
export function parseDimensionPair(value: unknown): { width: number; height: number } | undefined {
	const pair = (rawWidth: unknown, rawHeight: unknown): { width: number; height: number } | undefined => {
		const width = numericValue(rawWidth);
		const height = numericValue(rawHeight);
		if (width === undefined || height === undefined || width <= 0 || height <= 0) return undefined;
		return { width: Math.round(width), height: Math.round(height) };
	};
	if (Array.isArray(value) && value.length === 2) return pair(value[0], value[1]);
	if (isRecord(value)) return pair(value.width ?? value.w, value.height ?? value.h);
	if (typeof value === "string") {
		const match = /^\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*$/i.exec(value);
		if (!match) return undefined;
		return pair(match[1], match[2]);
	}
	return undefined;
}

/** Parse an aspect ratio (`16:9`, `16x9`, `16/9`, named image_size) into a width:height pair. */
export function parseAspectRatio(value: unknown): { width: number; height: number } | undefined {
	if (isRecord(value)) return parseDimensionPair(value);
	if (typeof value === "number") {
		return Number.isFinite(value) && value > 0 ? { width: value, height: 1 } : undefined;
	}
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	const lower = trimmed.toLowerCase();
	if (lower === "square" || lower === "square_hd") return { width: 1, height: 1 };
	const named = /^(landscape|portrait)_(\d+(?:\.\d+)?)_(\d+(?:\.\d+)?)$/i.exec(trimmed);
	if (named) {
		const a = Number(named[2]);
		const b = Number(named[3]);
		if (!(a > 0 && b > 0)) return undefined;
		return named[1]?.toLowerCase() === "landscape" ? { width: a, height: b } : { width: b, height: a };
	}
	const match = /^\s*(\d+(?:\.\d+)?)\s*[:x×/]\s*(\d+(?:\.\d+)?)\s*$/i.exec(trimmed);
	if (!match) return undefined;
	const width = Number(match[1]);
	const height = Number(match[2]);
	return width > 0 && height > 0 ? { width, height } : undefined;
}

const RESOLUTION_K_HEIGHT: Readonly<Record<number, number>> = {
	0.5: 540,
	1: 720,
	2: 1440,
	4: 2160,
	6: 3240,
	8: 4320,
};

const RESOLUTION_NAMED_HEIGHT: Readonly<Record<string, number>> = {
	sd: 480,
	hd: 720,
	fhd: 1080,
	qhd: 1440,
	uhd: 2160,
};

/** Parse a resolution token (`720p`, `4K`, `1080p`, `WxH`) into 16:9 pixel dimensions. */
export function parseResolution(value: unknown): { width: number; height: number } | undefined {
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value <= 0) return undefined;
		const height = Math.round(value);
		return { width: Math.round((height * 16) / 9), height };
	}
	if (typeof value !== "string") {
		const dims = parseDimensionPair(value);
		if (dims) return dims;
		return undefined;
	}
	const trimmed = value.trim().toLowerCase();
	const dims = parseDimensionPair(trimmed);
	if (dims && (dims.width >= 64 || dims.height >= 64)) return dims;
	const pixel = /^(\d+(?:\.\d+)?)\s*p$/.exec(trimmed);
	if (pixel) {
		const height = Math.round(Number(pixel[1]));
		return height > 0 ? { width: Math.round((height * 16) / 9), height } : undefined;
	}
	const kilo = /^(\d+(?:\.\d+)?)\s*k$/.exec(trimmed);
	if (kilo) {
		const k = Number(kilo[1]);
		const height = RESOLUTION_K_HEIGHT[k] ?? Math.round(k * 540);
		return height > 0 ? { width: Math.round((height * 16) / 9), height } : undefined;
	}
	const named = RESOLUTION_NAMED_HEIGHT[trimmed];
	if (named !== undefined) return { width: Math.round((named * 16) / 9), height: named };
	return undefined;
}

/** Normalize audio format spellings (`mpeg`, `wave`, `ogg_opus`, ...) to a canonical token. */
export function normalizeAudioFormat(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const lower = value.trim().toLowerCase();
	if (lower === "") return undefined;
	const tokens = lower.split(/[^a-z0-9]+/).filter(token => token !== "");
	const has = (token: string): boolean => tokens.includes(token);
	if (has("mp3") || has("mpeg")) return "mp3";
	if (has("wav") || has("wave")) return "wav";
	if (has("flac")) return "flac";
	if (has("opus")) return "opus";
	if (has("ogg") || has("vorbis")) return "ogg";
	if (has("pcm") || has("raw")) return "pcm";
	if (has("aac")) return "aac";
	if (has("m4a") || has("mp4a")) return "m4a";
	if (has("ulaw") || has("mulaw")) return "ulaw";
	if (has("alaw")) return "alaw";
	if (has("webm")) return "webm";
	if (has("wma")) return "wma";
	return undefined;
}

/** Clamp `value` to the inclusive `[minimum, maximum]` bounds that are given. */
export function clampNumber(value: number, minimum?: number, maximum?: number): number {
	let out = value;
	if (minimum !== undefined && out < minimum) out = minimum;
	if (maximum !== undefined && out > maximum) out = maximum;
	return out;
}

/** Nearest numeric member of `candidates`, breaking ties upward; `undefined` when empty. */
export function snapToNumericEnum(value: number, candidates: readonly number[]): number | undefined {
	let best: number | undefined;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const candidate of candidates) {
		if (!Number.isFinite(candidate)) continue;
		const distance = Math.abs(candidate - value);
		if (distance < bestDistance || (distance === bestDistance && best !== undefined && candidate > best)) {
			best = candidate;
			bestDistance = distance;
		}
	}
	return best;
}

/** Damerau-Levenshtein (optimal string alignment) edit distance between two strings. */
export function damerauLevenshtein(a: string, b: string): number {
	const m = a.length;
	const n = b.length;
	if (m === 0) return n;
	if (n === 0) return m;
	const rows: number[][] = Array.from({ length: m + 1 }, () => Array.from({ length: n + 1 }, () => 0));
	const row = (i: number): number[] => rows[i] ?? [];
	for (let i = 0; i <= m; i++) row(i)[0] = i;
	for (let j = 0; j <= n; j++) row(0)[j] = j;
	for (let i = 1; i <= m; i++) {
		for (let j = 1; j <= n; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			let best = Math.min(row(i - 1)[j] ?? 0, row(i)[j - 1] ?? 0, row(i - 1)[j - 1] ?? 0) + cost;
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
				best = Math.min(best, (row(i - 2)[j - 2] ?? 0) + 1);
			}
			row(i)[j] = best;
		}
	}
	return row(m)[n] ?? Math.max(m, n);
}

function normalizeKey(key: string): string {
	return key.toLowerCase().replace(/[-_\s]/g, "");
}

function enumNorm(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
}

function enumNumber(value: unknown): number | undefined {
	const direct = numericValue(value);
	if (direct !== undefined) return direct;
	if (typeof value === "string" && /^\s*\d+(?:\.\d+)?\s*s\s*$/i.test(value)) return parseDurationSeconds(value);
	return undefined;
}

function ratiosEqual(a: { width: number; height: number }, b: { width: number; height: number }): boolean {
	const left = a.width * b.height;
	const right = b.width * a.height;
	return Math.abs(left - right) <= 1e-6 * Math.max(1, Math.abs(left), Math.abs(right));
}

function namedShapeRatio(name: string): { width: number; height: number } | undefined {
	const lower = name.toLowerCase();
	if (lower === "square" || lower === "square_hd") return { width: 1, height: 1 };
	const named = /^(landscape|portrait)_(\d+(?:\.\d+)?)_(\d+(?:\.\d+)?)$/.exec(lower);
	if (!named) return undefined;
	const a = Number(named[2]);
	const b = Number(named[3]);
	if (!(a > 0 && b > 0)) return undefined;
	return named[1] === "landscape" ? { width: a, height: b } : { width: b, height: a };
}

function aspectRatioForEnum(value: string): { width: number; height: number } | undefined {
	const trimmed = value.trim();
	if (/[:/]/.test(trimmed)) return parseAspectRatio(trimmed);
	const dims = parseDimensionPair(trimmed);
	if (dims && dims.width <= 32 && dims.height <= 32) return { width: dims.width, height: dims.height };
	return undefined;
}

function matchesEnumChoice(choice: unknown, value: unknown): { value: unknown; tier: 0 | 1 | 2 } | undefined {
	if (choice !== null && choice === value) return { value: choice, tier: 0 };
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (typeof choice === "string" && enumNorm(choice) === enumNorm(value) && enumNorm(choice) !== "") {
			return { value: choice, tier: 1 };
		}
		if (choice === null) return undefined;
		if (numericValue(choice) !== undefined && numericValue(choice) === numericValue(trimmed)) {
			return { value: choice, tier: 1 };
		}
		const choiceDuration = parseDurationSeconds(choice);
		const valueDuration = parseDurationSeconds(trimmed);
		if (choiceDuration !== undefined && valueDuration !== undefined && choiceDuration === valueDuration) {
			return { value: choice, tier: 1 };
		}
		if (typeof choice === "string") {
			const choiceRes = parseResolution(choice);
			if (choiceRes && /[pk]$|^\d+x\d+$/i.test(trimmed)) {
				const valueRes = parseResolution(trimmed);
				if (valueRes && choiceRes.height === valueRes.height) return { value: choice, tier: 1 };
			}
			const choiceAspect = parseAspectRatio(choice);
			const valueAspect = aspectRatioForEnum(trimmed);
			if (choiceAspect && valueAspect && ratiosEqual(choiceAspect, valueAspect)) {
				return { value: choice, tier: 1 };
			}
			const shape = namedShapeRatio(choice);
			const ratio = aspectRatioForEnum(trimmed);
			if (shape && ratio && ratiosEqual(shape, ratio)) return { value: choice, tier: 1 };
		}
		if (typeof choice === "boolean" && /^(true|false)$/i.test(trimmed)) {
			if ((trimmed.toLowerCase() === "true") === choice) return { value: choice, tier: 1 };
		}
		return undefined;
	}
	if (typeof value === "number") {
		if (choice === null) return undefined;
		if (numericValue(choice) === value && numericValue(choice) !== undefined) return { value: choice, tier: 1 };
		const choiceDuration = parseDurationSeconds(choice);
		if (choiceDuration !== undefined && choiceDuration === value) return { value: choice, tier: 1 };
		return undefined;
	}
	if (typeof value === "boolean") {
		if (typeof choice === "string" && /^(true|false)$/i.test(choice.trim())) {
			if ((choice.trim().toLowerCase() === "true") === value) return { value: choice, tier: 1 };
		}
		return undefined;
	}
	return undefined;
}

function matchEnumLeaf(
	leaf: SchemaNode,
	value: unknown,
	path: string,
	options: HealOptions,
): { value: unknown; tier: 0 | 1 | 2; adjustments: string[] } | undefined {
	const choices = leaf.const !== undefined ? [leaf.const] : Array.isArray(leaf.enum) ? leaf.enum : [];
	if (choices.length === 0) return undefined;
	for (const choice of choices) {
		if (choice !== null && choice === value) return { value: choice, tier: 0, adjustments: [] };
	}
	for (const choice of choices) {
		const matched = matchesEnumChoice(choice, value);
		if (!matched) continue;
		const note = matched.tier === 0 ? "" : `normalized '${path}' to ${valueLabel(choice)}`;
		const adjustments: string[] = [];
		if (matched.tier > 0 && note) adjustments.push(note);
		if (typeof value === "string" && typeof choice === "boolean" && matched.tier === 1) {
			adjustments.push(`coerced '${path}' to boolean`);
		}
		return { value: matched.value, tier: matched.tier, adjustments };
	}
	if (options.clampAndSnap === false) return undefined;
	const nonNull = choices.filter(choice => choice !== null);
	if (nonNull.length === 0) return undefined;

	const choiceNumbers = nonNull.map(enumNumber);
	if (choiceNumbers.length > 0 && choiceNumbers.every((num): num is number => num !== undefined)) {
		const input =
			typeof value === "number"
				? value
				: typeof value === "string"
					? (numericValue(value) ?? parseDurationSeconds(value))
					: undefined;
		if (input !== undefined) {
			const nearest = snapToNumericEnum(input, choiceNumbers);
			if (nearest !== undefined) {
				const index = choiceNumbers.indexOf(nearest);
				const target = nonNull[index];
				if (target !== undefined) {
					return {
						value: target,
						tier: 2,
						adjustments: [`snapped '${path}' from ${valueLabel(value)} to ${valueLabel(target)}`],
					};
				}
			}
		}
	}

	if (typeof value === "string" && nonNull.every(choice => typeof choice === "string")) {
		const heights = nonNull.map(choice => (typeof choice === "string" ? parseResolution(choice)?.height : undefined));
		const inputResolution = parseResolution(value);
		if (heights.every((h): h is number => h !== undefined) && inputResolution) {
			const nearest = snapToNumericEnum(inputResolution.height, heights);
			if (nearest !== undefined) {
				const index = heights.indexOf(nearest);
				const target = nonNull[index];
				if (target !== undefined) {
					return {
						value: target,
						tier: 2,
						adjustments: [`snapped '${path}' from ${valueLabel(value)} to ${valueLabel(target)}`],
					};
				}
			}
		}
	}

	if (typeof value === "string" && nonNull.length <= 60 && nonNull.every(choice => typeof choice === "string")) {
		const normalized = enumNorm(value);
		let target: string | undefined;
		let count = 0;
		for (const choice of nonNull) {
			if (typeof choice !== "string") continue;
			if (damerauLevenshtein(normalized, enumNorm(choice)) === 1) {
				target = choice;
				count++;
			}
		}
		if (count === 1 && target !== undefined) {
			return {
				value: target,
				tier: 2,
				adjustments: [`snapped '${path}' typo '${value}' to '${target}'`],
			};
		}
	}

	const dims = parseDimensionPair(value);
	if (dims && nonNull.every(choice => typeof choice === "string")) {
		const ratio = dims.width / dims.height;
		let best: string | undefined;
		let bestDiff = Number.POSITIVE_INFINITY;
		for (const choice of nonNull) {
			if (typeof choice !== "string") continue;
			const target = namedShapeRatio(choice);
			if (!target) continue;
			const targetRatio = target.width / target.height;
			const diff = Math.abs(ratio - targetRatio) / targetRatio;
			if (diff <= 0.02 && diff < bestDiff) {
				best = choice;
				bestDiff = diff;
			}
		}
		if (best !== undefined) {
			return { value: best, tier: 2, adjustments: [`snapped '${path}' dimensions to '${best}'`] };
		}
	}
	return undefined;
}

function leafAcceptsArray(leaf: SchemaNode): boolean {
	return leafTypes(leaf).includes("array") || leaf.items !== undefined;
}

function acceptsString(node: SchemaNode): boolean {
	return nonNullLeaves(node).some(leaf => {
		const types = leafTypes(leaf).filter(t => t !== "null");
		if (types.includes("string")) return true;
		if (Array.isArray(leaf.enum) && leaf.enum.some(v => typeof v === "string")) return true;
		if (types.includes("array") && leaf.items && acceptsString(leaf.items)) return true;
		return false;
	});
}

function fileWrapperPath(value: Record<string, unknown>): string | undefined {
	let only: string | undefined;
	let count = 0;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		only = key;
		count++;
	}
	if (count !== 1 || (only !== "path" && only !== "url")) return undefined;
	const inner = value[only];
	return typeof inner === "string" ? inner : undefined;
}

function childPath(base: string, key: string): string {
	return base ? `${base}.${key}` : key;
}

function keyOfPath(path: string): string {
	const base = path.replace(/\[\d+\]/g, "");
	const dot = base.lastIndexOf(".");
	return dot === -1 ? base : base.slice(dot + 1);
}

function classifyFileField(key: string, prop: SchemaNode): FileFieldPolicy | undefined {
	if (URL_KEY.test(key) || STRICT_MEDIA_KEY.test(key)) return "strict";
	if (FILE_KEY.test(key)) return "opportunistic";
	if (!NON_FILE_TEXT_KEY.test(key)) {
		let description = prop.description;
		if (!description) {
			for (const leaf of leaves(prop)) {
				if (leaf.description) {
					description = leaf.description;
					break;
				}
			}
		}
		if (description && URL_HINT.test(description)) return "opportunistic";
	}
	return undefined;
}

function setFilePolicy(files: Map<string, FileFieldPolicy>, fieldPath: string, policy: FileFieldPolicy): void {
	if (files.get(fieldPath) === "strict") return;
	files.set(fieldPath, policy);
}

function applyFilePolicy(
	files: Map<string, FileFieldPolicy>,
	fieldPath: string,
	policy: FileFieldPolicy,
	value: unknown,
): void {
	if (typeof value === "string" || Array.isArray(value)) setFilePolicy(files, fieldPath, policy);
	if (!Array.isArray(value)) return;
	for (let index = 0; index < value.length; index++) {
		if (typeof value[index] === "string") setFilePolicy(files, `${fieldPath}[${index}]`, policy);
	}
}

function mergeFilePolicies(target: Map<string, FileFieldPolicy>, source: ReadonlyMap<string, FileFieldPolicy>): void {
	for (const [fieldPath, policy] of source) setFilePolicy(target, fieldPath, policy);
}

function attemptBoolean(value: unknown, path: string): Attempt | undefined {
	if (typeof value === "boolean") {
		return { value, tier: 0, adjustments: [], fileFields: new Map(), enumerated: false };
	}
	if (typeof value === "string") {
		const lower = value.trim().toLowerCase();
		if (lower === "true" || lower === "false") {
			return {
				value: lower === "true",
				tier: 1,
				adjustments: [`coerced '${path}' to boolean`],
				fileFields: new Map(),
				enumerated: false,
			};
		}
	}
	return undefined;
}

function attemptString(value: unknown, path: string): Attempt | undefined {
	if (typeof value === "string") {
		return { value, tier: 0, adjustments: [], fileFields: new Map(), enumerated: false };
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return {
			value: String(value),
			tier: 1,
			adjustments: [`coerced '${path}' to string`],
			fileFields: new Map(),
			enumerated: false,
		};
	}
	return undefined;
}

function attemptNumeric(
	leaf: SchemaNode,
	value: unknown,
	path: string,
	integer: boolean,
	options: HealOptions,
): Attempt | undefined {
	const adjustments: string[] = [];
	let tier: 0 | 1 | 2 = 0;
	let num: number | undefined;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return undefined;
		num = value;
	} else if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed === "") return undefined;
		const direct = numericValue(trimmed);
		if (direct !== undefined) num = direct;
		else {
			const duration = parseDurationSeconds(trimmed);
			if (duration === undefined) return undefined;
			num = duration;
		}
		tier = 1;
		adjustments.push(`coerced '${path}' to number`);
	} else {
		return undefined;
	}
	if (integer && !Number.isInteger(num)) {
		if (options.clampAndSnap === false) return undefined;
		num = Math.round(num);
		tier = 2;
		adjustments.push(`rounded '${path}' to an integer`);
	}
	const min =
		typeof leaf.minimum === "number"
			? leaf.minimum
			: typeof leaf.exclusiveMinimum === "number"
				? leaf.exclusiveMinimum + (integer ? 1 : 1e-9)
				: undefined;
	const max =
		typeof leaf.maximum === "number"
			? leaf.maximum
			: typeof leaf.exclusiveMaximum === "number"
				? leaf.exclusiveMaximum - (integer ? 1 : 1e-9)
				: undefined;
	if (min !== undefined || max !== undefined) {
		const clamped = clampNumber(num, min, max);
		if (clamped !== num) {
			if (options.clampAndSnap === false) return undefined;
			num = clamped;
			tier = 2;
			adjustments.push(`clamped '${path}' to [${min ?? "-inf"}, ${max ?? "inf"}]`);
		}
	}
	if (integer && !Number.isInteger(num)) {
		if (options.clampAndSnap === false) return undefined;
		num = Math.round(num);
		tier = 2;
	}
	return { value: num, tier, adjustments, fileFields: new Map(), enumerated: false };
}

function attemptArray(
	leaf: SchemaNode,
	value: unknown,
	path: string,
	options: HealOptions,
	fail?: Failure,
): Attempt | undefined {
	if (!Array.isArray(value)) {
		if (value === null || value === undefined) return undefined;
		if (!leaf.items) {
			return {
				value: [value],
				tier: 1,
				adjustments: [`wrapped '${path}' in an array`],
				fileFields: new Map(),
				enumerated: false,
			};
		}
		const item = tryHeal(leaf.items, value, `${path}[0]`, options, fail);
		if (!item) return undefined;
		return {
			value: [item.value],
			tier: item.tier > 1 ? item.tier : 1,
			adjustments: [`wrapped '${path}' in an array`, ...item.adjustments],
			fileFields: new Map(item.fileFields),
			enumerated: false,
		};
	}
	let tier: 0 | 1 | 2 = 0;
	const adjustments: string[] = [];
	const fileFields = new Map<string, FileFieldPolicy>();
	if (typeof leaf.minItems === "number" && value.length < leaf.minItems) return undefined;
	let items: unknown[] = value;
	if (typeof leaf.maxItems === "number" && value.length > leaf.maxItems) {
		if (options.clampAndSnap === false) return undefined;
		items = value.slice(0, leaf.maxItems);
		tier = 2;
		adjustments.push(`trimmed '${path}' to ${leaf.maxItems} items`);
	}
	if (!leaf.items) return { value: items, tier, adjustments, fileFields, enumerated: false };
	const healed: unknown[] = [];
	for (let index = 0; index < items.length; index++) {
		const item = tryHeal(leaf.items, items[index], `${path}[${index}]`, options, fail);
		if (!item) {
			if (fail && !fail.path) {
				fail.path = `${path}[${index}]`;
				fail.node = leaf.items;
			}
			return undefined;
		}
		healed.push(item.value);
		if (item.tier > tier) tier = item.tier;
		for (const note of item.adjustments) adjustments.push(note);
		mergeFilePolicies(fileFields, item.fileFields);
	}
	return { value: healed, tier, adjustments, fileFields, enumerated: false };
}

function hasDimensionsProps(props: Readonly<Record<string, SchemaNode>>): boolean {
	return Object.hasOwn(props, "width") && Object.hasOwn(props, "height");
}

function attemptObject(
	leaf: SchemaNode,
	value: unknown,
	path: string,
	options: HealOptions,
	fail?: Failure,
): Attempt | undefined {
	const props = leaf.properties;
	if (!props) {
		if (!isRecord(value)) return undefined;
		return { value, tier: 0, adjustments: [], fileFields: new Map(), enumerated: false };
	}
	const prefixAdjustments: string[] = [];
	let tier: 0 | 1 | 2 = 0;
	let source: Record<string, unknown>;
	if (isRecord(value)) source = value;
	else if (typeof value === "string") {
		const dims = parseDimensionPair(value);
		if (!dims || !hasDimensionsProps(props)) return undefined;
		source = { width: dims.width, height: dims.height };
		tier = 1;
		prefixAdjustments.push(`parsed dimensions for '${path}'`);
	} else {
		return undefined;
	}
	if (isRecord(leaf.default)) {
		let filled = false;
		for (const key in leaf.default) {
			if (Object.hasOwn(leaf.default, key) && Object.hasOwn(props, key) && !Object.hasOwn(source, key)) {
				filled = true;
				break;
			}
		}
		if (filled) {
			const merged: Record<string, unknown> = {};
			for (const key in leaf.default) {
				if (!Object.hasOwn(leaf.default, key) || !Object.hasOwn(props, key)) continue;
				merged[key] = Object.hasOwn(source, key) ? source[key] : leaf.default[key];
			}
			for (const key in source) {
				if (Object.hasOwn(source, key) && !Object.hasOwn(merged, key)) merged[key] = source[key];
			}
			source = merged;
			prefixAdjustments.push(`merged defaults for '${path}'`);
		}
	}
	const inner = healObjectProps(props, source, path, options, true, leaf.required ?? [], fail);
	if (!inner) return undefined;
	const combinedTier: 0 | 1 | 2 = inner.tier > tier ? inner.tier : tier;
	return {
		value: inner.value,
		tier: combinedTier,
		adjustments: [...prefixAdjustments, ...inner.adjustments],
		fileFields: inner.fileFields,
		enumerated: false,
	};
}

interface ResolvedFieldKey {
	target: string;
	kind: "exact" | "normalized" | "alias" | "typo";
	tier: 0 | 1 | 2;
}

function findNormalizedField(props: Readonly<Record<string, SchemaNode>>, name: string): string | undefined {
	const norm = normalizeKey(name);
	let match: string | undefined;
	let count = 0;
	for (const field in props) {
		if (!Object.hasOwn(props, field)) continue;
		if (normalizeKey(field) === norm) {
			match = field;
			count++;
		}
	}
	return count === 1 ? match : undefined;
}

function aliasCandidates(rawKey: string, options: HealOptions): readonly string[] {
	const norm = normalizeKey(rawKey);
	const out: string[] = [];
	const collect = (table: Readonly<Record<string, readonly string[]>> | undefined): void => {
		if (!table) return;
		for (const key in table) {
			if (!Object.hasOwn(table, key) || normalizeKey(key) !== norm) continue;
			for (const candidate of table[key] ?? []) if (!out.includes(candidate)) out.push(candidate);
		}
	};
	collect(options.aliases);
	collect(GENERIC_ALIASES);
	return out;
}

function resolveFieldKey(
	props: Readonly<Record<string, SchemaNode>>,
	rawKey: string,
	options: HealOptions,
): ResolvedFieldKey | undefined {
	if (Object.hasOwn(props, rawKey)) return { target: rawKey, kind: "exact", tier: 0 };
	const normalized = findNormalizedField(props, rawKey);
	if (normalized) return { target: normalized, kind: "normalized", tier: 1 };
	for (const candidate of aliasCandidates(rawKey, options)) {
		if (Object.hasOwn(props, candidate)) return { target: candidate, kind: "alias", tier: 1 };
		const matched = findNormalizedField(props, candidate);
		if (matched) return { target: matched, kind: "alias", tier: 1 };
	}
	const norm = normalizeKey(rawKey);
	const maxDistance = norm.length >= 8 ? 2 : norm.length >= 4 ? 1 : 0;
	if (maxDistance > 0) {
		let match: string | undefined;
		let count = 0;
		for (const field in props) {
			if (!Object.hasOwn(props, field)) continue;
			const distance = damerauLevenshtein(norm, normalizeKey(field));
			if (distance > 0 && distance <= maxDistance) {
				match = field;
				count++;
			}
		}
		if (count === 1 && match !== undefined) return { target: match, kind: "typo", tier: 2 };
	}
	return undefined;
}

function healObjectProps(
	props: Readonly<Record<string, SchemaNode>>,
	value: Record<string, unknown>,
	path: string,
	options: HealOptions,
	enforceRequired: boolean,
	required: readonly string[],
	fail?: Failure,
): Attempt | undefined {
	const out: Record<string, unknown> = {};
	const adjustments: string[] = [];
	const fileFields = new Map<string, FileFieldPolicy>();
	let tier: 0 | 1 | 2 = 0;

	interface Entry {
		key: string;
		raw: unknown;
		resolved: ResolvedFieldKey | undefined;
	}
	const entries: Entry[] = [];
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const raw = value[key];
		if (raw === undefined) continue;
		entries.push({ key, raw, resolved: resolveFieldKey(props, key, options) });
	}
	const claimed = new Map<string, string>();
	for (const entry of entries) {
		if (entry.resolved?.kind === "exact") claimed.set(entry.resolved.target, entry.key);
	}

	for (const entry of entries) {
		const resolved = entry.resolved;
		const originalPath = childPath(path, entry.key);
		if (!resolved) {
			if (options.dropUnknown === false) {
				const names: string[] = [];
				for (const field in props) if (Object.hasOwn(props, field)) names.push(field);
				throw new ToolError(`Unknown field '${originalPath}'. Accepted fields: ${names.join(", ")}.`);
			}
			adjustments.push(`dropped unsupported field '${originalPath}'`);
			if (fail) {
				if (!fail.dropped) fail.dropped = [];
				fail.dropped.push(originalPath);
			}
			continue;
		}
		const target = resolved.target;
		const targetPath = childPath(path, target);
		const claim = claimed.get(target);
		if (claim !== undefined && claim !== entry.key) {
			adjustments.push(`dropped duplicate '${originalPath}' (already set by '${childPath(path, claim)}')`);
			continue;
		}
		claimed.set(target, entry.key);
		const prop = props[target];
		if (!prop) continue;
		if (target === "sync_mode" && isBooleanOnly(prop)) {
			if (entry.raw) adjustments.push(`stripped boolean '${targetPath}'`);
			continue;
		}
		if (entry.key !== target) adjustments.push(`renamed '${originalPath}' -> '${targetPath}'`);
		if (resolved.tier > tier) tier = resolved.tier;
		if (entry.raw === null) {
			if (isNullable(prop)) {
				out[target] = null;
				continue;
			}
			adjustments.push(`omitted null for non-nullable '${targetPath}'`);
			continue;
		}
		let val = entry.raw;
		const rawNorm = normalizeKey(entry.key);
		if (target.endsWith("_ms") && SECONDS_ALIAS_KEY.test(rawNorm) && !rawNorm.endsWith("ms") && isNumericNode(prop)) {
			const ms = parseMilliseconds(val);
			if (ms !== undefined) {
				val = ms;
				if (tier < 1) tier = 1;
				adjustments.push(`scaled '${originalPath}' to milliseconds for '${targetPath}'`);
			}
		}
		const attempt = tryHeal(prop, val, targetPath, options, fail);
		if (!attempt) {
			if (fail && !fail.path) {
				fail.path = targetPath;
				fail.node = prop;
			}
			return undefined;
		}
		if (attempt.tier > tier) tier = attempt.tier;
		for (const note of attempt.adjustments) adjustments.push(note);
		out[target] = attempt.value;
		const policy = classifyFileField(target, prop);
		if (policy) applyFilePolicy(attempt.fileFields, targetPath, policy, attempt.value);
		mergeFilePolicies(fileFields, attempt.fileFields);
	}

	const sync = props.sync_mode;
	if (sync && isBooleanOnly(sync) && sync.default === true && !Object.hasOwn(out, "sync_mode")) {
		out.sync_mode = false;
		adjustments.push(`forced boolean '${childPath(path, "sync_mode")}' to false`);
	}

	if (enforceRequired) {
		const missing: string[] = [];
		for (const key of required) {
			if (!Object.hasOwn(out, key) && props[key]?.default === undefined) missing.push(key);
		}
		if (missing.length > 0) {
			if (fail && !fail.missing) {
				fail.missing = missing;
				fail.path = path;
				fail.node = { type: "object", properties: props, required };
			}
			return undefined;
		}
	}
	return { value: out, tier, adjustments, fileFields, enumerated: false };
}

function attemptLeaf(
	leaf: SchemaNode,
	value: unknown,
	path: string,
	options: HealOptions,
	fail?: Failure,
): Attempt | undefined {
	if (!leafAcceptsArray(leaf) && Array.isArray(value) && value.length === 1) {
		const inner = attemptLeaf(leaf, value[0], path, options, fail);
		if (!inner) return undefined;
		return {
			...inner,
			tier: inner.tier === 0 ? 1 : inner.tier,
			adjustments: [`unwrapped single-element array for '${path}'`, ...inner.adjustments],
		};
	}
	if (Array.isArray(leaf.enum) || leaf.const !== undefined) {
		const matched = matchEnumLeaf(leaf, value, path, options);
		if (!matched) return undefined;
		return {
			value: matched.value,
			tier: matched.tier,
			adjustments: matched.adjustments,
			fileFields: new Map(),
			enumerated: true,
		};
	}
	const types = leafTypes(leaf).filter(type => type !== "null");
	if (types.length === 0) {
		if (leaf.properties !== undefined) return attemptObject(leaf, value, path, options, fail);
		if (leaf.items !== undefined) return attemptArray(leaf, value, path, options, fail);
		return { value, tier: 0, adjustments: [], fileFields: new Map(), enumerated: false };
	}
	let best: Attempt | undefined;
	for (const type of types) {
		let attempt: Attempt | undefined;
		if (type === "boolean") attempt = attemptBoolean(value, path);
		else if (type === "string") attempt = attemptString(value, path);
		else if (type === "integer") attempt = attemptNumeric(leaf, value, path, true, options);
		else if (type === "number") attempt = attemptNumeric(leaf, value, path, false, options);
		else if (type === "object") attempt = attemptObject(leaf, value, path, options, fail);
		else if (type === "array") attempt = attemptArray(leaf, value, path, options, fail);
		if (!attempt) continue;
		if (!best || attempt.tier < best.tier) best = attempt;
	}
	return best;
}

function tryHeal(
	node: SchemaNode,
	value: unknown,
	path: string,
	options: HealOptions,
	fail?: Failure,
): Attempt | undefined {
	if (value === null) {
		return isNullable(node)
			? { value: null, tier: 0, adjustments: [], fileFields: new Map(), enumerated: false }
			: undefined;
	}
	if (isRecord(value) && acceptsString(node)) {
		const unwrapped = fileWrapperPath(value);
		if (unwrapped !== undefined) {
			const inner = tryHeal(node, unwrapped, path, options, fail);
			if (!inner) return undefined;
			const fileFields = new Map(inner.fileFields);
			fileFields.set(path, "strict");
			return {
				...inner,
				adjustments: [`unwrapped file object for '${path}'`, ...inner.adjustments],
				fileFields,
			};
		}
	}
	const branches = nonNullLeaves(node);
	const hasEnumBranch = branches.some(branch => branch.enum !== undefined || branch.const !== undefined);
	let best: Attempt | undefined;
	let bestRank = Number.POSITIVE_INFINITY;
	const localFail: Failure = {};
	for (const branch of branches) {
		const attempt = attemptLeaf(branch, value, path, options, localFail);
		if (!attempt) continue;
		const freeString =
			hasEnumBranch &&
			branch.enum === undefined &&
			branch.const === undefined &&
			leafTypes(branch)
				.filter(type => type !== "null")
				.includes("string");
		const rank = attempt.tier + (freeString ? 1 : 0);
		if (!best || rank < bestRank || (rank === bestRank && attempt.enumerated && !best.enumerated)) {
			best = attempt;
			bestRank = rank;
		}
	}
	if (best) return best;
	if (fail && !fail.path) {
		if (localFail.missing) {
			fail.missing = localFail.missing;
			fail.path = localFail.path ?? path;
			fail.node = localFail.node;
		} else {
			fail.path = localFail.path ?? path;
			fail.node = localFail.node ?? node;
		}
	}
	return undefined;
}

/**
 * Heal one value against a schema node. Returns `undefined` when the value does not fit; `null` is kept
 * only when the node is nullable.
 */
export function healValue(
	node: SchemaNode,
	value: unknown,
	path = "",
	options: HealOptions = {},
): HealedField | undefined {
	const attempt = tryHeal(node, value, path, options);
	if (!attempt) return undefined;
	const fileFields = new Map(attempt.fileFields);
	if (path !== "") {
		const policy = classifyFileField(keyOfPath(path), node);
		if (policy) applyFilePolicy(fileFields, path, policy, attempt.value);
	}
	return { value: attempt.value, tier: attempt.tier, adjustments: attempt.adjustments, fileFields };
}

function acceptedFieldNames(schema: RootSchema): string[] {
	const names: string[] = [];
	for (const key in schema.fields) {
		if (!Object.hasOwn(schema.fields, key)) continue;
		const node = schema.fields[key];
		if (node && key === "sync_mode" && isBooleanOnly(node)) continue;
		names.push(key);
	}
	return names;
}

function failureSuffix(
	schema: RootSchema,
	adjustments: readonly string[],
	droppedOverride?: readonly string[],
): string {
	const dropped = droppedOverride ? [...droppedOverride] : [];
	if (!droppedOverride) {
		for (const note of adjustments) {
			const match = /^dropped unsupported field '(.+)'$/.exec(note);
			if (match?.[1]) dropped.push(match[1]);
		}
	}
	const accepted = acceptedFieldNames(schema);
	let suffix = "";
	if (dropped.length > 0) {
		suffix += ` Dropped unknown field${dropped.length === 1 ? "" : "s"}: ${dropped.join(", ")}.`;
	}
	if (accepted.length > 0) suffix += ` Accepted fields: ${accepted.join(", ")}.`;
	return suffix;
}

function failureError(fail: Failure, schema: RootSchema): ToolError {
	if (fail.missing && fail.missing.length > 0) {
		const where = fail.path ? ` in '${fail.path}'` : "";
		const detail = fail.missing
			.map(key => {
				const node = fail.node?.properties?.[key];
				return node ? `${key} (${describeNode(node)})` : key;
			})
			.join(", ");
		return new ToolError(
			`Missing required field${fail.missing.length === 1 ? "" : "s"}${where}: ${detail}.${failureSuffix(schema, [], fail.dropped)}`,
		);
	}
	if (fail.path && fail.node) {
		return new ToolError(
			`Invalid value for '${fail.path}': expected ${describeNode(fail.node)}.${failureSuffix(schema, [], fail.dropped)}`,
		);
	}
	return new ToolError(`Invalid media input.${failureSuffix(schema, [], fail.dropped)}`);
}

/**
 * Heal a raw model input object against `schema`: rename camelCase/alias/typo keys, coerce types/enums/
 * units, merge nested object defaults, strip boolean `sync_mode`, tag local file fields, drop unknown
 * keys, and validate required fields and conditional required alternatives.
 */
export function healAgainstSchema(schema: RootSchema, input: unknown, options: HealOptions = {}): HealResult {
	if (!isRecord(input) || Array.isArray(input)) {
		throw new ToolError("Media model input must be a JSON object of fields.");
	}
	const fail: Failure = {};
	const attempt = healObjectProps(schema.fields, input, options.path ?? "", options, false, schema.required, fail);
	if (!attempt) throw failureError(fail, schema);
	const out = isRecord(attempt.value) ? attempt.value : {};
	const adjustments = attempt.adjustments;
	if (options.validate !== false) {
		const missing: string[] = [];
		for (const key of schema.required) {
			if (!Object.hasOwn(out, key) && schema.fields[key]?.default === undefined) missing.push(key);
		}
		if (missing.length > 0) {
			const detail = missing
				.map(key => {
					const node = schema.fields[key];
					return node ? `${key} (${describeNode(node)})` : key;
				})
				.join(", ");
			throw new ToolError(
				`Missing required field${missing.length === 1 ? "" : "s"}: ${detail}.${failureSuffix(schema, adjustments)}`,
			);
		}
		if (schema.requiredAlternatives.length > 0) {
			const satisfied = schema.requiredAlternatives.some(alt =>
				alt.every(key => Object.hasOwn(out, key) || schema.fields[key]?.default !== undefined),
			);
			if (!satisfied) {
				const alternatives = schema.requiredAlternatives.map(alt => alt.join(" + ")).join(" | ");
				throw new ToolError(`Requires one of: ${alternatives}.${failureSuffix(schema, adjustments)}`);
			}
		}
	}
	return { input: out, adjustments, fileFields: attempt.fileFields };
}

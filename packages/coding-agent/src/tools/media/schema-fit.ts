/** Declarative semantic binding of canonical media options onto arbitrary model schemas. */
import { isRecord } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tool-errors";
import {
	type FileFieldPolicy,
	type HealResult,
	healAgainstSchema,
	healValue,
	isArrayNode,
	isNumericNode,
	isTextualNode,
	leaves,
	type RootSchema,
	type SchemaNode,
	normalizeAudioFormat,
	parseAspectRatio,
	parseDimensionPair,
	parseDurationSeconds,
	parseResolution,
} from "./heal";
import { unwrapFileInputList } from "./types";

/** One declarative mapping from a canonical namespace option onto schema paths or a domain binder. */
export interface FieldBinding<TParams extends Record<string, unknown>, K extends keyof TParams = keyof TParams> {
	/** Canonical option key on the sub-namespace (e.g. "prompt", "duration", "aspectRatio"). */
	param: K;
	/** Priority-ordered schema paths; dot paths ("voice_setting.voice_id") auto-merge over object defaults. */
	paths: readonly string[];
	/** Optional predicate restricting which schema node shape qualifies. */
	fits?: (node: SchemaNode) => boolean;
	/** Optional multi-field / domain binder; return `false` to fall through to declarative `paths`. */
	bind?: (value: NonNullable<TParams[K]>, binder: FormBinder) => boolean | void;
	/** When true and the caller passed this param, fail if the model has no matching field. */
	required?: boolean;
	/** Friendly concept name for error and adjustment messages. */
	label?: string;
}

function propertyNode(node: SchemaNode, name: string): SchemaNode | undefined {
	for (const leaf of leaves(node)) {
		if (leaf.properties && Object.hasOwn(leaf.properties, name)) return leaf.properties[name];
	}
	return undefined;
}

function itemNode(node: SchemaNode): SchemaNode | undefined {
	for (const leaf of leaves(node)) {
		if (leaf.items) return leaf.items;
	}
	return undefined;
}

function assignPath(target: Record<string, unknown>, path: string, value: unknown): void {
	const segments = path.split(".").filter(segment => segment !== "");
	if (segments.length === 0) return;
	let current = target;
	for (let index = 0; index < segments.length - 1; index++) {
		const segment = segments[index]!;
		const child = current[segment];
		if (isRecord(child)) {
			current = child;
		} else {
			const created: Record<string, unknown> = {};
			current[segment] = created;
			current = created;
		}
	}
	current[segments[segments.length - 1]!] = value;
}

function readPath(target: Record<string, unknown>, path: string): { found: boolean; value?: unknown } {
	const segments = path.split(".").filter(segment => segment !== "");
	let current: unknown = target;
	for (const segment of segments) {
		if (!isRecord(current) || !Object.hasOwn(current, segment)) return { found: false };
		current = current[segment];
	}
	return { found: true, value: current };
}

function mergeFilePolicies(target: Map<string, FileFieldPolicy>, source: ReadonlyMap<string, FileFieldPolicy>): void {
	for (const [path, policy] of source) {
		if (target.get(path) === "strict") continue;
		target.set(path, policy);
	}
}

function shapeSummary(node: SchemaNode): string {
	const types: string[] = [];
	const choices: unknown[] = [];
	for (const leaf of leaves(node)) {
		if (typeof leaf.type === "string" && !types.includes(leaf.type)) types.push(leaf.type);
		if (Array.isArray(leaf.enum)) {
			for (const value of leaf.enum) if (!choices.includes(value)) choices.push(value);
		}
	}
	const parts: string[] = [];
	if (types.length > 0) parts.push(types.join(" | "));
	if (choices.length > 0) {
		const shown = choices
			.slice(0, 12)
			.map(value => String(value))
			.join(", ");
		parts.push(`choices: ${choices.length > 12 ? `${shown}, +${choices.length - 12} more` : shown}`);
	}
	return parts.join(" ");
}

/** Working state and helpers for one declarative form binding pass. */
export class FormBinder {
	readonly schema: RootSchema;
	readonly out: Record<string, unknown> = {};
	readonly adjustments: string[] = [];
	readonly fileFields: Map<string, FileFieldPolicy> = new Map();

	constructor(schema: RootSchema) {
		this.schema = schema;
	}

	/** Resolve a dot/bracket path (`voice_setting.voice_id`, `loras[].path`) to its schema node. */
	lookup(path: string): SchemaNode | undefined {
		let node: SchemaNode = { type: "object", properties: this.schema.fields };
		for (const raw of path.split(".")) {
			if (raw === "") continue;
			let name = raw;
			let each = false;
			while (name.endsWith("[]")) {
				each = true;
				name = name.slice(0, -2);
			}
			if (name !== "") {
				const next = propertyNode(node, name);
				if (!next) return undefined;
				node = next;
			}
			if (each) {
				const next = itemNode(node);
				if (!next) return undefined;
				node = next;
			}
		}
		return node;
	}

	/** First path whose schema node exists and satisfies `fits`. */
	find(fits: (node: SchemaNode) => boolean, paths: readonly string[]): string | undefined {
		for (const path of paths) {
			const node = this.lookup(path);
			if (node && fits(node)) return path;
		}
		return undefined;
	}

	/** Set an already-healed value at `path`; records `note` when given. */
	set(path: string, value: unknown, note?: string): void {
		assignPath(this.out, path, value);
		if (note) this.adjustments.push(note);
	}

	/** Heal and set a value at `path`, recording coercion adjustments and file-field tags. */
	setHealed(path: string, value: unknown, label?: string): void {
		const node = this.lookup(path);
		if (!node) this.fail(`Field '${path}' is not supported by this model.`);
		const healed = healValue(node, value, path, { dropUnknown: true, clampAndSnap: true });
		if (!healed) {
			const expected = shapeSummary(node);
			this.fail(`Invalid value for ${label ?? `'${path}'`}: expected ${expected || "a matching value"}.`);
		}
		for (const note of healed.adjustments) this.adjustments.push(note);
		mergeFilePolicies(this.fileFields, healed.fileFields);
		assignPath(this.out, path, healed.value);
	}

	/** Record a free-form adjustment note. */
	note(message: string): void {
		this.adjustments.push(message);
	}

	/** Throw a {@link ToolError} describing an unusable model field. */
	fail(message: string): never {
		throw new ToolError(message);
	}

	/** Whether `path` has already been assigned in {@link out}. */
	isSet(path: string): boolean {
		return readPath(this.out, path).found;
	}
}

/** Bind canonical options onto `schema`, heal `extra` on top, and validate required fields. */
export function bindForm<TParams extends Record<string, unknown>>(
	schema: RootSchema,
	params: TParams,
	bindings: readonly FieldBinding<TParams>[],
	extra?: Record<string, unknown>,
): HealResult {
	const binder = new FormBinder(schema);
	for (const binding of bindings) {
		const raw = params[binding.param];
		if (raw === undefined || raw === null) continue;
		const label = binding.label ?? String(binding.param);
		let handled = false;
		if (binding.bind) {
			const result = binding.bind(raw as NonNullable<TParams[keyof TParams]>, binder);
			if (result !== false) handled = true;
		}
		if (!handled && binding.paths.length > 0) {
			const fits = binding.fits ?? (() => true);
			const path = binder.find(fits, binding.paths);
			if (path) {
				binder.setHealed(path, raw, label);
				handled = true;
			}
		}
		if (!handled) {
			if (binding.required) binder.fail(`This model has no field for ${label}.`);
			binder.note(`ignored ${label}: not supported by this model`);
		}
	}

	const base = healAgainstSchema(schema, binder.out, { validate: false });
	const extraHealed = extra && isRecord(extra) ? healAgainstSchema(schema, extra, { validate: false }) : undefined;
	const merged: Record<string, unknown> = {};
	for (const key in base.input) if (Object.hasOwn(base.input, key)) merged[key] = base.input[key];
	if (extraHealed) {
		for (const key in extraHealed.input) {
			if (!Object.hasOwn(extraHealed.input, key)) continue;
			const incoming = extraHealed.input[key];
			const existing = merged[key];
			merged[key] = isRecord(existing) && isRecord(incoming) ? { ...existing, ...incoming } : incoming;
		}
	}
	const final = healAgainstSchema(schema, merged);
	const adjustments: string[] = [];
	const seen = new Set<string>();
	const allNotes = [
		...binder.adjustments,
		...base.adjustments,
		...(extraHealed?.adjustments ?? []),
		...final.adjustments,
	];
	for (const note of allNotes) {
		if (seen.has(note)) continue;
		seen.add(note);
		adjustments.push(note);
	}
	const fileFields = new Map<string, FileFieldPolicy>();
	mergeFilePolicies(fileFields, base.fileFields);
	if (extraHealed) mergeFilePolicies(fileFields, extraHealed.fileFields);
	mergeFilePolicies(fileFields, final.fileFields);
	return { input: final.input, adjustments, fileFields };
}

function hasEnumLeaf(node: SchemaNode): boolean {
	return leaves(node).some(leaf => leaf.enum !== undefined || leaf.const !== undefined);
}

function computeShapeDimensions(
	aspectRatio: unknown,
	resolution: unknown,
	size: unknown,
	mode: "image" | "video",
): { width: number; height: number } | undefined {
	const block = mode === "image" ? 16 : 8;
	const snap = (value: number): number => Math.max(block, Math.round(value / block) * block);
	const auto = typeof aspectRatio === "string" && /^(auto|match_input)$/i.test(aspectRatio.trim());
	const ratio = auto ? undefined : parseAspectRatio(aspectRatio);
	const explicitPair = parseDimensionPair(size);
	const resolutionPair = parseResolution(resolution) ?? (explicitPair ? undefined : parseResolution(size));
	const source = explicitPair ?? resolutionPair;
	if (!source) return undefined;
	let width = source.width;
	let height = source.height;
	if (ratio) {
		const target = ratio.width / ratio.height;
		if (explicitPair) {
			const area = source.width * source.height;
			width = Math.sqrt(area * target);
			height = width / target;
		} else if (ratio.width >= ratio.height) {
			const short = Math.min(source.width, source.height);
			height = short;
			width = short * target;
		} else {
			const short = Math.min(source.width, source.height);
			width = short;
			height = short / target;
		}
	}
	return { width: snap(width), height: snap(height) };
}

/**
 * Bind aspect ratio, resolution and size options onto separate aspect/resolution fields, a single
 * `image_size`/`video_size` field, or top-level `width`/`height` pair fields.
 */
export function bindShape(
	binder: FormBinder,
	aspectRatio?: string | number,
	resolution?: string | number,
	size?: string | number | { width?: number; height?: number },
	mode: "image" | "video" = "video",
): boolean {
	const hasAspect = aspectRatio !== undefined && aspectRatio !== null && aspectRatio !== "";
	const hasResolution = resolution !== undefined && resolution !== null && resolution !== "";
	const hasSize = size !== undefined && size !== null && size !== "";
	if (!hasAspect && !hasResolution && !hasSize) return false;
	let changed = false;

	const aspectPath = binder.find(isTextualNode, ["aspect_ratio", "aspect", "ratio"]);
	if (hasAspect && aspectPath) {
		const node = binder.lookup(aspectPath);
		const auto = typeof aspectRatio === "string" && /^(auto|match_input)$/i.test(aspectRatio.trim());
		if (auto && node && !healValue(node, aspectRatio, aspectPath)) {
			binder.note(`ignored aspect ratio '${String(aspectRatio)}': not supported by this model`);
		} else {
			binder.setHealed(aspectPath, aspectRatio, "aspect ratio");
			changed = true;
		}
	}

	const resolutionPath = binder.find(node => isTextualNode(node) || hasEnumLeaf(node), ["resolution"]);
	if (hasResolution && resolutionPath) {
		binder.setHealed(resolutionPath, resolution, "resolution");
		changed = true;
	}

	const dims = computeShapeDimensions(aspectRatio, resolution, size, mode);
	const sizePaths = mode === "video" ? ["video_size", "image_size", "size"] : ["image_size", "size", "video_size"];
	for (const path of sizePaths) {
		const node = binder.lookup(path);
		if (!node) continue;
		let bound = false;
		if (hasSize && healValue(node, size, path)) {
			binder.setHealed(path, size, "size");
			bound = true;
		}
		if (!bound && dims && healValue(node, dims, path)) {
			binder.setHealed(path, dims, "dimensions");
			bound = true;
		}
		if (!bound && hasAspect && healValue(node, aspectRatio, path)) {
			binder.setHealed(path, aspectRatio, "aspect ratio");
			bound = true;
		}
		if (!bound && hasResolution && healValue(node, resolution, path)) {
			binder.setHealed(path, resolution, "resolution");
			bound = true;
		}
		if (bound) {
			changed = true;
			break;
		}
	}

	if (dims) {
		const widthPath = binder.find(isNumericNode, ["width"]);
		const heightPath = binder.find(isNumericNode, ["height"]);
		if (widthPath) {
			binder.setHealed(widthPath, dims.width, "width");
			changed = true;
		}
		if (heightPath) {
			binder.setHealed(heightPath, dims.height, "height");
			changed = true;
		}
	}
	return changed;
}

/** Bind a duration in seconds/`"5s"` onto duration, `_ms`, or `num_frames` schema fields. */
export function bindDuration(binder: FormBinder, duration: unknown, fps?: number | string): boolean {
	if (duration === undefined || duration === null) return false;
	const seconds = parseDurationSeconds(duration);
	if (seconds === undefined) {
		binder.fail(`Invalid duration ${JSON.stringify(duration)}: expected seconds or a value like "5s".`);
	}
	let handled = false;

	const durationPath = binder.find(
		node => isNumericNode(node) || hasEnumLeaf(node),
		["duration", "duration_seconds", "seconds_total", "total_seconds", "music_length_ms", "length_seconds"],
	);
	if (durationPath) {
		const isMs = durationPath.endsWith("_ms");
		const value = isMs ? Math.round(seconds * 1000) : seconds;
		if (isMs) binder.note(`converted duration to milliseconds for '${durationPath}'`);
		binder.setHealed(durationPath, value, "duration");
		handled = true;
	}

	const fpsNum =
		typeof fps === "number" ? fps : typeof fps === "string" && fps.trim() !== "" ? Number(fps) : undefined;
	const validFps = fpsNum !== undefined && Number.isFinite(fpsNum) && fpsNum > 0 ? fpsNum : undefined;

	const framesPath = binder.find(isNumericNode, ["num_frames", "frames", "frame_count"]);
	if (framesPath) {
		const fpsNode = binder.lookup("fps") ?? binder.lookup("frames_per_second");
		const defaultFps = typeof fpsNode?.default === "number" && fpsNode.default > 0 ? fpsNode.default : 24;
		const rate = validFps ?? defaultFps;
		binder.setHealed(framesPath, Math.max(1, Math.round(seconds * rate)), "frame count");
		handled = true;
	}

	if (handled && validFps !== undefined) {
		const fpsPath = binder.find(isNumericNode, ["fps", "frames_per_second"]);
		if (fpsPath) binder.setHealed(fpsPath, validFps, "fps");
	}
	return handled;
}

function acceptsSingleValue(node: SchemaNode): boolean {
	return leaves(node).some(leaf => {
		if (leaf.type === "array") return false;
		if (Array.isArray(leaf.type) && leaf.type.every(type => type === "array")) return false;
		if (leaf.type === undefined && leaf.items !== undefined) return false;
		return true;
	});
}

/** Bind one file or a list of files onto the best matching single/array file schema path. */
export function bindMediaFiles(binder: FormBinder, files: unknown, paths: readonly string[]): boolean {
	const list = unwrapFileInputList(files);
	if (list.length === 0) return false;
	const candidates: Array<{ path: string; single: boolean; array: boolean }> = [];
	for (const path of paths) {
		const node = binder.lookup(path);
		if (!node) continue;
		candidates.push({ path, single: acceptsSingleValue(node), array: isArrayNode(node) });
	}
	if (candidates.length === 0) return false;

	let chosen: { path: string; single: boolean; array: boolean } | undefined;
	let value: unknown;
	if (list.length === 1) {
		chosen = candidates.find(candidate => candidate.single) ?? candidates.find(candidate => candidate.array);
		if (!chosen) return false;
		value = chosen.single ? list[0] : list;
	} else {
		chosen =
			candidates.find(candidate => candidate.array && !candidate.single) ??
			candidates.find(candidate => candidate.array);
		if (!chosen) {
			binder.fail(`This model accepts a single file, but ${list.length} were given.`);
			return false;
		}
		value = list;
	}
	binder.setHealed(chosen.path, value, "file");
	const tag = (path: string): void => {
		if (binder.fileFields.get(path) !== "strict") binder.fileFields.set(path, "strict");
	};
	tag(chosen.path);
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) tag(`${chosen.path}[${index}]`);
	}
	return true;
}

function collectEnumStrings(node: SchemaNode): string[] {
	const out: string[] = [];
	for (const leaf of leaves(node)) {
		if (Array.isArray(leaf.enum)) {
			for (const value of leaf.enum) {
				if (typeof value === "string" && !out.includes(value)) out.push(value);
			}
		}
		if (typeof leaf.const === "string" && !out.includes(leaf.const)) out.push(leaf.const);
	}
	return out;
}

function scoreAudioEnum(canonical: string, candidate: string): number | undefined {
	const lower = candidate.trim().toLowerCase();
	if (lower === canonical) return 0;
	const tokens = lower.split(/[^a-z0-9]+/).filter(token => token !== "");
	if (tokens.length === 0) return undefined;
	if (tokens[0] === canonical) return 1;
	if (tokens.includes(canonical)) return 2;
	if (lower.includes(canonical)) return 3;
	return undefined;
}

function chooseAudioFormat(canonical: string, enums: readonly string[], node: SchemaNode): string | undefined {
	let defaultFormat: string | undefined;
	for (const leaf of leaves(node)) {
		if (typeof leaf.default === "string") {
			defaultFormat = leaf.default;
			break;
		}
	}
	if (defaultFormat !== undefined && scoreAudioEnum(canonical, defaultFormat) !== undefined) {
		const exact = enums.find(candidate => candidate.toLowerCase() === defaultFormat.toLowerCase());
		return exact ?? defaultFormat;
	}
	let best: string | undefined;
	let bestScore = Number.POSITIVE_INFINITY;
	for (const candidate of enums) {
		const score = scoreAudioEnum(canonical, candidate);
		if (score !== undefined && score < bestScore) {
			best = candidate;
			bestScore = score;
		}
	}
	return best;
}

/** Bind an audio format alias (`mp3`, `wav`, `ogg`, `opus`, `flac`, `pcm`) to a model's spelling. */
export function bindAudioFormat(binder: FormBinder, format: unknown): boolean {
	const canonical = normalizeAudioFormat(format);
	if (canonical === undefined) return false;
	const paths = [
		"audio_format",
		"audio_setting.format",
		"output_audio_format",
		"response_format",
		"output_format",
		"format",
		"codec",
	];
	let fallbackPath: string | undefined;
	let fallbackEnums: string[] = [];
	for (const path of paths) {
		const node = binder.lookup(path);
		if (!node) continue;
		if (hasEnumLeaf(node)) {
			const enums = collectEnumStrings(node);
			if (enums.length > 0) {
				const chosen = chooseAudioFormat(canonical, enums, node);
				if (chosen !== undefined) {
					binder.setHealed(path, chosen, "audio format");
					return true;
				}
				if (fallbackPath === undefined) {
					fallbackPath = path;
					fallbackEnums = enums;
				}
				continue;
			}
		}
		if (isTextualNode(node)) {
			binder.setHealed(path, canonical, "audio format");
			return true;
		}
	}
	if (fallbackPath !== undefined) {
		const shown = fallbackEnums.slice(0, 12).join(", ");
		const more = fallbackEnums.length > 12 ? `, +${fallbackEnums.length - 12} more` : "";
		binder.fail(`Unsupported audio format '${String(format)}' for '${fallbackPath}'; choices: ${shown}${more}.`);
	}
	return false;
}

/**
 * Multimodal judgment normalization, validation, capability intersection, and inline/upload planning.
 *
 * Public callers may supply split fields (`images`, `audio`, `videos`, `documents`) or an
 * explicitly ordered `media` list (mutually exclusive). Every downstream layer — `ChainJudge`,
 * `JudgmentCache`, `JudgmentMediaSession`, `NativeJudge`, and `JudgmentWire` — consumes the single
 * normalized {@link JudgmentMedia} array produced here.
 */
import {
	JUDGMENT_MODALITIES,
	type JudgmentMediaAggregateLimits,
	type JudgmentMediaInputBounds,
	type JudgmentModality,
	type JudgmentQuestionKind,
	type JudgmentUriKind,
} from "@oh-my-pi/pi-catalog/compat/judgment-media";
import { judgmentImagePatches } from "@oh-my-pi/pi-catalog/compat/judgment-images";
import {
	base64ImageDataFailureReason,
	IMAGE_METADATA_HEADER_BYTES,
	isRecord,
	parseImageMetadata,
} from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { isDataUrlMimeType } from "../images/shared";
import type { ImageContent } from "../types";
import type {
	CanonicalJudgmentRequest,
	JudgmentCapabilities,
	JudgmentDocumentProcessing,
	JudgmentImageResolution,
	JudgmentMedia,
	JudgmentMediaPlan,
	JudgmentRequest,
	JudgmentResolution,
	JudgmentState,
	PlannedJudgmentMedia,
	Questions,
} from "./types";
import type { JudgmentImageAssets } from "./wire";

export type { JudgmentMediaPlan, PlannedJudgmentMedia };

const MIME_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const VALID_DETAILS: Record<string, true> = { auto: true, low: true, high: true, original: true };
const VALID_RESOLUTIONS: Record<string, true> = { low: true, medium: true, high: true };
const VALID_IMAGE_RESOLUTIONS: Record<string, true> = { low: true, medium: true, high: true, ultra_high: true };

const MODALITY_PLURAL: Readonly<Record<JudgmentModality, string>> = {
	image: "images",
	audio: "audio",
	video: "videos",
	document: "documents",
};

const SPLIT_MEDIA_FIELDS = [
	["images", "image"],
	["documents", "document"],
	["audio", "audio"],
	["videos", "video"],
] as const;

function validateOptionalEnum<T extends string>(
	value: unknown,
	allowed: Record<string, true>,
	label: string,
	expectedDescription: string,
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !Object.hasOwn(allowed, value)) {
		throw new AIError.ValidationError(`judgment: ${label} must be ${expectedDescription}`);
	}
	return value as T;
}

/** Whether `state` is non-empty text or a JSON container. */
export function hasJudgmentState(state: JudgmentState | undefined): state is JudgmentState {
	if (state === undefined) return false;
	if (typeof state === "string") return state.length > 0;
	return typeof state === "object" && state !== null;
}

/** Exact decoded byte count of a validated standard base64 string without allocating a decoded buffer. */
export function decodedBase64ByteLength(data: string): number {
	const len = data.length;
	if (len === 0) return 0;
	let padding = 0;
	if (data.endsWith("==")) padding = 2;
	else if (data.endsWith("=")) padding = 1;
	const unpadded = len - padding;
	return Math.floor((unpadded * 3) / 4);
}

/** Encoded base64 character length for `decodedBytes` of binary data. */
export function encodedBase64Length(decodedBytes: number): number {
	return Math.ceil(decodedBytes / 3) * 4;
}

/** Classify a caller-supplied URI into a supported {@link JudgmentUriKind}, or `undefined` when disallowed. */
export function classifyJudgmentUri(raw: string): JudgmentUriKind | undefined {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
	if (
		parsed.protocol === "https:" &&
		parsed.hostname === "generativelanguage.googleapis.com" &&
		/^\/v1beta\/files\/[^/]+$/.test(parsed.pathname)
	) {
		return "google-files";
	}
	const host = parsed.hostname.toLowerCase();
	if (host === "youtube.com" || host === "www.youtube.com" || host === "m.youtube.com" || host === "youtu.be") {
		return "youtube";
	}
	return "https";
}

function validateMimeForModality(mimeType: unknown, modality: JudgmentModality, slot: string): string {
	if (typeof mimeType !== "string" || !MIME_TYPE_RE.test(mimeType) || !isDataUrlMimeType(mimeType)) {
		throw new AIError.ValidationError(`judgment: ${slot} has invalid MIME type ${JSON.stringify(mimeType)}`);
	}
	const lower = mimeType.toLowerCase();
	if (modality === "image" && !lower.startsWith("image/")) {
		throw new AIError.ValidationError(`judgment: ${slot} must have an image/* MIME type, got ${mimeType}`);
	}
	if (modality === "audio" && !lower.startsWith("audio/")) {
		throw new AIError.ValidationError(`judgment: ${slot} must have an audio/* MIME type, got ${mimeType}`);
	}
	if (modality === "video" && !lower.startsWith("video/")) {
		throw new AIError.ValidationError(`judgment: ${slot} must have a video/* MIME type, got ${mimeType}`);
	}
	if (
		modality === "document" &&
		(lower.startsWith("image/") || lower.startsWith("audio/") || lower.startsWith("video/"))
	) {
		throw new AIError.ValidationError(`judgment: ${slot} must have a document MIME type, got ${mimeType}`);
	}
	return lower;
}

function validateSource(
	item: Record<string, unknown>,
	slot: string,
): { data: string } | { uri: string } | { blob: Blob } {
	const hasData = item.data !== undefined;
	const hasUri = item.uri !== undefined;
	const hasBlob = item.blob !== undefined;
	const count = Number(hasData) + Number(hasUri) + Number(hasBlob);
	if (count !== 1) {
		throw new AIError.ValidationError(`judgment: ${slot} must specify exactly one of data, uri, or blob`);
	}
	if (hasData) {
		if (typeof item.data !== "string") {
			throw new AIError.ValidationError(`judgment: ${slot} must contain non-empty base64 data`);
		}
		const reason = base64ImageDataFailureReason(item.data);
		if (reason) throw new AIError.ValidationError(`judgment: ${slot} must contain non-empty base64 data (${reason})`);
		return { data: item.data };
	}
	if (hasUri) {
		if (typeof item.uri !== "string" || item.uri.trim().length === 0) {
			throw new AIError.ValidationError(`judgment: ${slot}.uri must be a non-empty HTTP(S) URI`);
		}
		const uri = item.uri.trim();
		if (classifyJudgmentUri(uri) === undefined) {
			throw new AIError.ValidationError(
				`judgment: ${slot}.uri uses an unsupported URI or scheme (expected http:// or https://)`,
			);
		}
		return { uri };
	}
	if (!(item.blob instanceof Blob)) {
		throw new AIError.ValidationError(`judgment: ${slot}.blob must be a Blob`);
	}
	if (item.blob.size === 0) {
		throw new AIError.ValidationError(`judgment: ${slot}.blob must not be empty`);
	}
	return { blob: item.blob };
}

function validateDocumentProcessing(value: unknown, slot: string): JudgmentDocumentProcessing | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) throw new AIError.ValidationError(`judgment: ${slot}.processing must be an object`);
	const out: JudgmentDocumentProcessing = {};
	if (value.pages !== undefined) {
		if (Array.isArray(value.pages)) {
			if (value.pages.length === 0 || value.pages.some(page => !Number.isInteger(page) || page < 1)) {
				throw new AIError.ValidationError(`judgment: ${slot}.processing.pages must be positive integers`);
			}
			out.pages = value.pages as number[];
		} else if (isRecord(value.pages)) {
			const start = value.pages.start;
			const end = value.pages.end;
			if (start !== undefined && (!Number.isInteger(start) || (start as number) < 1)) {
				throw new AIError.ValidationError(`judgment: ${slot}.processing.pages.start must be a positive integer`);
			}
			if (end !== undefined && (!Number.isInteger(end) || (end as number) < 1)) {
				throw new AIError.ValidationError(`judgment: ${slot}.processing.pages.end must be a positive integer`);
			}
			if (start !== undefined && end !== undefined && (start as number) > (end as number)) {
				throw new AIError.ValidationError(`judgment: ${slot}.processing.pages.start must not exceed end`);
			}
			out.pages = {
				...(start !== undefined && { start: start as number }),
				...(end !== undefined && { end: end as number }),
			};
		} else {
			throw new AIError.ValidationError(`judgment: ${slot}.processing.pages must be an array or { start?, end? }`);
		}
	}
	if (value.layers !== undefined) {
		if (
			!Array.isArray(value.layers) ||
			value.layers.length === 0 ||
			value.layers.some(layer => typeof layer !== "string" || layer.trim().length === 0)
		) {
			throw new AIError.ValidationError(`judgment: ${slot}.processing.layers must be non-empty strings`);
		}
		out.layers = value.layers as string[];
	}
	return out;
}

/** Validate and normalize a single raw media item (optionally forcing its modality). */
export function normalizeJudgmentMediaItem(
	raw: unknown,
	forcedModality: JudgmentModality | undefined,
	slot: string,
): JudgmentMedia {
	if (!isRecord(raw)) {
		throw new AIError.ValidationError(`judgment: ${slot} must be a media object`);
	}
	let modality: JudgmentModality;
	if (forcedModality !== undefined) {
		if (raw.type !== undefined && raw.type !== forcedModality) {
			throw new AIError.ValidationError(`judgment: ${slot}.type must be "${forcedModality}"`);
		}
		modality = forcedModality;
	} else {
		if (typeof raw.type !== "string" || !(JUDGMENT_MODALITIES as readonly string[]).includes(raw.type)) {
			throw new AIError.ValidationError(`judgment: ${slot}.type must be one of ${JUDGMENT_MODALITIES.join(", ")}`);
		}
		modality = raw.type as JudgmentModality;
	}

	const mimeType = validateMimeForModality(raw.mimeType, modality, slot);
	const source = validateSource(raw, slot);

	let filename: string | undefined;
	if (raw.filename !== undefined) {
		if (typeof raw.filename !== "string" || raw.filename.trim().length === 0) {
			throw new AIError.ValidationError(`judgment: ${slot}.filename must be a non-empty string`);
		}
		filename = raw.filename.trim();
	}

	let durationSeconds: number | undefined;
	if (raw.durationSeconds !== undefined) {
		if (typeof raw.durationSeconds !== "number" || !Number.isFinite(raw.durationSeconds) || raw.durationSeconds < 0) {
			throw new AIError.ValidationError(`judgment: ${slot}.durationSeconds must be a non-negative number`);
		}
		durationSeconds = raw.durationSeconds;
	}

	const common = {
		mimeType,
		...source,
		...(filename !== undefined && { filename }),
		...(durationSeconds !== undefined && { durationSeconds }),
	};

	switch (modality) {
		case "image": {
			const detail = validateOptionalEnum<NonNullable<ImageContent["detail"]>>(
				raw.detail,
				VALID_DETAILS,
				`${slot}.detail`,
				"auto, low, high, or original",
			);
			const resolution = validateOptionalEnum<JudgmentImageResolution>(
				raw.resolution,
				VALID_IMAGE_RESOLUTIONS,
				`${slot}.resolution`,
				"low, medium, high, or ultra_high",
			);
			return {
				...common,
				type: "image",
				...(detail !== undefined && { detail }),
				...(resolution !== undefined && { resolution }),
			};
		}
		case "audio":
			return { ...common, type: "audio" };
		case "video": {
			const resolution = validateOptionalEnum<JudgmentResolution>(
				raw.resolution,
				VALID_RESOLUTIONS,
				`${slot}.resolution`,
				"low, medium, or high",
			);
			return { ...common, type: "video", ...(resolution !== undefined && { resolution }) };
		}
		case "document": {
			const resolution = validateOptionalEnum<JudgmentResolution>(
				raw.resolution,
				VALID_RESOLUTIONS,
				`${slot}.resolution`,
				"low, medium, or high",
			);
			const processing = validateDocumentProcessing(raw.processing, slot);
			return {
				...common,
				type: "document",
				...(resolution !== undefined && { resolution }),
				...(processing !== undefined && { processing }),
			};
		}
	}
}

/** Whether `request` is already a {@link CanonicalJudgmentRequest}. */
export function isCanonicalJudgmentRequest<Q extends Questions>(
	request: JudgmentRequest<Q> | CanonicalJudgmentRequest<Q>,
): request is CanonicalJudgmentRequest<Q> {
	return "ordering" in request && (request.ordering === "grouped" || request.ordering === "ordered");
}

/**
 * Normalize a public {@link JudgmentRequest} (split fields `images`, `documents`, `audio`, `videos`
 * or ordered `media`) into one validated {@link CanonicalJudgmentRequest}.
 *
 * Canonical flattening order for split fields: `images`, `documents`, `audio`, `videos`.
 * Passing `media` alongside any split field property (even empty arrays) is rejected.
 */
export function normalizeJudgmentRequest<Q extends Questions>(
	request: JudgmentRequest<Q> | CanonicalJudgmentRequest<Q>,
): CanonicalJudgmentRequest<Q> {
	if (isCanonicalJudgmentRequest(request)) return request;
	const hasMediaProp = request.media !== undefined;
	const hasSplitProp = SPLIT_MEDIA_FIELDS.some(([field]) => request[field] !== undefined);
	if (hasMediaProp && hasSplitProp) {
		throw new AIError.ValidationError(
			"judgment: pass either `media` or split modality fields (`images`, `audio`, `videos`, `documents`), not both",
		);
	}
	if (request.media !== undefined) {
		return {
			...(request.state !== undefined ? { state: request.state } : {}),
			questions: request.questions,
			media: request.media.map((item, index) => normalizeJudgmentMediaItem(item, undefined, `media[${index}]`)),
			ordering: "ordered",
		};
	}
	const out: JudgmentMedia[] = [];
	for (const [field, modality] of SPLIT_MEDIA_FIELDS) {
		const list = request[field];
		if (!list) continue;
		for (let i = 0; i < list.length; i++) {
			out.push(normalizeJudgmentMediaItem(list[i], modality, `${field}[${i}]`));
		}
	}
	return {
		...(request.state !== undefined ? { state: request.state } : {}),
		questions: request.questions,
		media: out,
		ordering: "grouped",
	};
}

/**
 * Normalize a public {@link JudgmentRequest}'s split fields (`images`, `documents`, `audio`, `videos`)
 * or ordered `media` list into one validated canonical {@link JudgmentMedia} array.
 */
export function normalizeJudgmentMedia(request: JudgmentRequest | CanonicalJudgmentRequest): JudgmentMedia[] {
	return [...normalizeJudgmentRequest(request).media];
}

/** Count image entries in `request` without running full base64 validation. */
export function requestImageCount(request: JudgmentRequest | CanonicalJudgmentRequest): number {
	if (isCanonicalJudgmentRequest(request) || request.media !== undefined) {
		const list = isCanonicalJudgmentRequest(request) ? request.media : (request.media ?? []);
		let count = 0;
		for (const item of list) if (item.type === "image") count++;
		return count;
	}
	return request.images?.length ?? 0;
}

/** Whether `request` carries any media attachment across split fields or `media`. */
export function requestHasMedia(request: JudgmentRequest | CanonicalJudgmentRequest): boolean {
	if (isCanonicalJudgmentRequest(request)) return request.media.length > 0;
	return (
		(request.media?.length ?? 0) > 0 ||
		(request.images?.length ?? 0) > 0 ||
		(request.audio?.length ?? 0) > 0 ||
		(request.videos?.length ?? 0) > 0 ||
		(request.documents?.length ?? 0) > 0
	);
}

/** Intersect two per-modality bound records: shared allowlists, lower caps, higher floors. */
export function intersectMediaBounds(
	a: JudgmentMediaInputBounds,
	b: JudgmentMediaInputBounds,
): JudgmentMediaInputBounds {
	const out: JudgmentMediaInputBounds = {};
	const intersectList = <T extends string>(
		left: readonly T[] | undefined,
		right: readonly T[] | undefined,
	): readonly T[] | undefined => {
		if (left && right) return left.filter(item => right.includes(item));
		return left ?? right;
	};
	const mimeTypes = intersectList(a.mimeTypes, b.mimeTypes);
	if (mimeTypes !== undefined) out.mimeTypes = mimeTypes;
	const uriKinds = intersectList(a.uriKinds, b.uriKinds);
	if (uriKinds !== undefined) out.uriKinds = uriKinds;
	const resolutions = intersectList(a.resolutions, b.resolutions);
	if (resolutions !== undefined) out.resolutions = resolutions;
	const processingKinds = intersectList(a.processingKinds, b.processingKinds);
	if (processingKinds !== undefined) out.processingKinds = processingKinds;
	if (a.supportsDetail !== undefined || b.supportsDetail !== undefined) {
		out.supportsDetail = (a.supportsDetail ?? true) && (b.supportsDetail ?? true);
	}
	for (const cap of [
		"maxCount",
		"maxBytes",
		"maxTotalBytes",
		"maxInlineBytes",
		"maxPixels",
		"maxSide",
		"maxTotalPatches",
		"maxDurationSeconds",
	] as const) {
		const limit = a[cap] === undefined ? b[cap] : b[cap] === undefined ? a[cap] : Math.min(a[cap], b[cap]);
		if (limit !== undefined) out[cap] = limit;
	}
	for (const floor of ["minPixels", "minSide"] as const) {
		const limit =
			a[floor] === undefined ? b[floor] : b[floor] === undefined ? a[floor] : Math.max(a[floor], b[floor]);
		if (limit !== undefined) out[floor] = limit;
	}
	return out;
}

/** Intersect two aggregate cross-modality limit objects. */
export function intersectAggregateLimits(
	a: JudgmentMediaAggregateLimits | undefined,
	b: JudgmentMediaAggregateLimits | undefined,
): JudgmentMediaAggregateLimits | undefined {
	if (!a) return b;
	if (!b) return a;
	const out: JudgmentMediaAggregateLimits = {};
	for (const cap of ["maxInlineBytes", "maxRequestBytes", "maxAudioVideoBytes"] as const) {
		const limit = a[cap] === undefined ? b[cap] : b[cap] === undefined ? a[cap] : Math.min(a[cap], b[cap]);
		if (limit !== undefined) out[cap] = limit;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function itemDecodedBytes(item: JudgmentMedia): number | undefined {
	if (item.data !== undefined) return decodedBase64ByteLength(item.data);
	if (item.blob !== undefined) return item.blob.size;
	return undefined;
}

function imageHeaderMetadataSync(item: JudgmentMedia): { width?: number; height?: number } | undefined {
	if (item.type !== "image" || item.data === undefined) return undefined;
	// First 1024 base64 chars decode to 768 bytes, covering PNG/GIF/WebP/typical JPEG SOF headers;
	// fall back to full buffer only when needed for JPEGs with large EXIF segments.
	const head = parseImageMetadata(Buffer.from(item.data.slice(0, 1024), "base64"));
	if (head?.width && head?.height) return head;
	return parseImageMetadata(Buffer.from(item.data, "base64")) ?? undefined;
}

/** Read image pixel dimensions from either base64 `data` or a local `Blob`. */
export async function resolveImageDimensions(
	item: JudgmentMedia,
): Promise<{ width?: number; height?: number } | undefined> {
	if (item.type !== "image") return undefined;
	if (item.data !== undefined) return imageHeaderMetadataSync(item);
	if (item.blob !== undefined) {
		const header = new Uint8Array(await item.blob.slice(0, IMAGE_METADATA_HEADER_BYTES).arrayBuffer());
		return parseImageMetadata(header) ?? undefined;
	}
	return undefined;
}

function imageBoundsNeedDimensions(bounds: JudgmentMediaInputBounds): boolean {
	return (
		bounds.minPixels !== undefined ||
		bounds.maxPixels !== undefined ||
		bounds.minSide !== undefined ||
		bounds.maxSide !== undefined ||
		bounds.maxTotalPatches !== undefined
	);
}

/** Validate image pixel and side bounds for one image header, returning its 32x32 patch count. */
function validateImageDimensions(
	prefix: string,
	label: string,
	slot: string,
	meta: { width?: number; height?: number } | undefined,
	bounds: JudgmentMediaInputBounds,
): number {
	if (!meta?.width || !meta?.height) return 0;
	const { width, height } = meta;
	const size = `${slot} is ${width}x${height}`;
	if (bounds.maxPixels !== undefined && width * height > bounds.maxPixels) {
		throw new AIError.ValidationError(`${prefix} ${label} accepts images up to ${bounds.maxPixels} pixels; ${size}`);
	}
	if (bounds.minPixels !== undefined && width * height < bounds.minPixels) {
		throw new AIError.ValidationError(
			`${prefix} ${label} accepts images of at least ${bounds.minPixels} pixels; ${size}`,
		);
	}
	if (bounds.maxSide !== undefined && Math.max(width, height) > bounds.maxSide) {
		throw new AIError.ValidationError(
			`${prefix} ${label} accepts images up to ${bounds.maxSide} pixels per side; ${size}`,
		);
	}
	if (bounds.minSide !== undefined && Math.min(width, height) < bounds.minSide) {
		throw new AIError.ValidationError(
			`${prefix} ${label} accepts images of at least ${bounds.minSide} pixels per side; ${size}`,
		);
	}
	return judgmentImagePatches(width, height);
}

/** Validate a list of inline images directly against `bounds` without constructing a dummy request. */
export function validateImageBounds(images: readonly ImageContent[], bounds: JudgmentMediaInputBounds): boolean {
	try {
		if (bounds.maxCount !== undefined && images.length > bounds.maxCount) return false;
		const needsDims = imageBoundsNeedDimensions(bounds);
		let totalBytes = 0;
		let totalPatches = 0;
		for (let i = 0; i < images.length; i++) {
			const image = images[i];
			const mime = validateMimeForModality(image.mimeType, "image", `images[${i}]`);
			if (bounds.mimeTypes && !bounds.mimeTypes.includes(mime)) return false;
			const reason = base64ImageDataFailureReason(image.data);
			if (reason) return false;
			const decodedBytes = decodedBase64ByteLength(image.data);
			totalBytes += decodedBytes;
			if (bounds.maxBytes !== undefined && decodedBytes > bounds.maxBytes) return false;
			if (needsDims) {
				totalPatches += validateImageDimensions(
					"Judgment backend",
					"candidate",
					`images[${i}]`,
					imageHeaderMetadataSync({ type: "image", data: image.data, mimeType: mime }),
					bounds,
				);
			}
		}
		if (bounds.maxTotalBytes !== undefined && totalBytes > bounds.maxTotalBytes) return false;
		if (bounds.maxTotalPatches !== undefined && totalPatches > bounds.maxTotalPatches) return false;
		return true;
	} catch {
		return false;
	}
}

function validateAssetImages(
	prefix: string,
	label: string,
	assets: readonly ImageContent[],
	imageBounds: JudgmentMediaInputBounds | undefined,
	counts: Record<JudgmentModality, number>,
	decodedTotals: Record<JudgmentModality, number>,
): number {
	if (!imageBounds) {
		throw new AIError.ValidationError(`${prefix} ${label} does not support image inputs`);
	}
	const needsDims = imageBoundsNeedDimensions(imageBounds);
	let patches = 0;
	for (const asset of assets) {
		const slot = `images[${counts.image++}]`;
		const mime = validateMimeForModality(asset.mimeType, "image", slot);
		if (typeof asset.data !== "string") {
			throw new AIError.ValidationError(`judgment: ${slot} must contain non-empty base64 data`);
		}
		const reason = base64ImageDataFailureReason(asset.data);
		if (reason) throw new AIError.ValidationError(`judgment: ${slot} must contain non-empty base64 data (${reason})`);
		if (imageBounds.mimeTypes && !imageBounds.mimeTypes.includes(mime)) {
			throw new AIError.ValidationError(
				`${prefix} ${label} does not accept ${mime} images (${slot}); use ${imageBounds.mimeTypes.join(", ")}`,
			);
		}
		const bytes = Buffer.from(asset.data, "base64");
		decodedTotals.image += bytes.length;
		if (imageBounds.maxBytes !== undefined && bytes.length > imageBounds.maxBytes) {
			throw new AIError.ValidationError(
				`${prefix} ${label} accepts images up to ${imageBounds.maxBytes} bytes; ${slot} is ${bytes.length} bytes`,
			);
		}
		if (needsDims) {
			patches += validateImageDimensions(prefix, label, slot, parseImageMetadata(bytes) ?? undefined, imageBounds);
		}
	}
	return patches;
}

function validateDocumentProcessingCapabilities(
	prefix: string,
	label: string,
	processing: JudgmentDocumentProcessing,
	bounds: JudgmentMediaInputBounds,
): void {
	const allowed = bounds.processingKinds;
	if (!allowed?.length) {
		throw new AIError.ValidationError(`${prefix} ${label} does not support document processing options`);
	}
	if (processing.pages !== undefined && !allowed.includes("pages")) {
		throw new AIError.ValidationError(`${prefix} ${label} does not support document page processing`);
	}
	if (processing.layers !== undefined && !allowed.includes("layers")) {
		throw new AIError.ValidationError(`${prefix} ${label} does not support document layer processing`);
	}
}

function validateAggregateLimits(
	prefix: string,
	label: string,
	counts: Record<JudgmentModality, number>,
	decodedTotals: Record<JudgmentModality, number>,
	totalImagePatches: number,
	capabilities: JudgmentCapabilities,
	allowImageFitting: boolean,
): void {
	for (const modality of JUDGMENT_MODALITIES) {
		const count = counts[modality];
		if (count === 0) continue;
		const bounds = capabilities.modalities[modality]!;
		if (bounds.maxCount !== undefined && count > bounds.maxCount) {
			throw new AIError.ValidationError(
				`${prefix} ${label} accepts at most ${bounds.maxCount} ${MODALITY_PLURAL[modality]}, got ${count}`,
			);
		}
		const canFit = allowImageFitting && modality === "image";
		if (bounds.maxTotalBytes !== undefined && decodedTotals[modality] > bounds.maxTotalBytes && !canFit) {
			throw new AIError.ValidationError(
				`${prefix} ${label} accepts at most ${bounds.maxTotalBytes} ${modality} bytes per request, got ${decodedTotals[modality]}`,
			);
		}
		if (
			modality === "image" &&
			bounds.maxTotalPatches !== undefined &&
			totalImagePatches > bounds.maxTotalPatches &&
			!canFit
		) {
			throw new AIError.ValidationError(
				`${prefix} ${label} accepts at most ${bounds.maxTotalPatches} 32x32 image patches per request, got ${totalImagePatches}`,
			);
		}
	}

	const avCap = capabilities.limits?.maxAudioVideoBytes;
	if (avCap !== undefined) {
		const combinedAv = decodedTotals.audio + decodedTotals.video;
		if (combinedAv > avCap) {
			throw new AIError.ValidationError(
				`${prefix} ${label} accepts at most ${avCap} combined audio and video bytes, got ${combinedAv}`,
			);
		}
	}
}

function enforceInlineBudget(
	prefix: string,
	label: string,
	planned: PlannedJudgmentMedia[],
	maxInlineBytes: number,
	serializedOverheadBytes: number,
	canUpload: boolean,
	allowImageFitting: boolean,
): void {
	const inlineEncodedBytes = (entry: PlannedJudgmentMedia): number =>
		entry.decodedBytes === undefined || entry.requiresUpload ? 0 : encodedBase64Length(entry.decodedBytes);

	let currentInline = serializedOverheadBytes;
	for (const entry of planned) currentInline += inlineEncodedBytes(entry);
	if (currentInline <= maxInlineBytes) return;

	const allImagesAndFittable =
		allowImageFitting && planned.every(entry => entry.item.type === "image" && entry.item.uri === undefined);
	if (!canUpload && !allImagesAndFittable) {
		throw new AIError.ValidationError(
			`${prefix} ${label} accepts at most ${maxInlineBytes} inline bytes per request, got ${currentInline}`,
		);
	}
	if (!canUpload) return;

	// Largest-first promotion preserves attachment order while minimizing upload count.
	const candidates = planned
		.map((entry, idx) => ({ idx, bytes: inlineEncodedBytes(entry) }))
		.filter(entry => entry.bytes > 0)
		.sort((a, b) => b.bytes - a.bytes);
	for (const candidate of candidates) {
		if (currentInline <= maxInlineBytes) break;
		planned[candidate.idx].requiresUpload = true;
		currentInline -= candidate.bytes;
	}
	if (currentInline > maxInlineBytes) {
		throw new AIError.ValidationError(
			`${prefix} ${label} request overhead (${currentInline} bytes) exceeds ${maxInlineBytes} byte limit`,
		);
	}
}

export interface PlanJudgmentOptions {
	imageAssets?: JudgmentImageAssets;
	serializedOverheadBytes?: number;
	allowImageFitting?: boolean;
	allowUpload?: boolean;
	backendPrefix?: string;
	/** Pre-resolved dimensions by media array index (used by async planning for Blob images). */
	resolvedImageDimensions?: ReadonlyMap<number, { width?: number; height?: number }>;
	/** Explicitly specify ordering when passing a public request instead of a canonical one. */
	ordering?: "grouped" | "ordered";
}

/**
 * Validate `request` and `media` against `capabilities`, returning a deterministic inline-vs-upload
 * preparation plan or throwing {@link AIError.ValidationError}.
 *
 * `options.allowImageFitting` suppresses image byte/pixel/side/patch/MIME failures when a higher layer
 * (such as `ChainJudge`) will locally fit inline images before invoking the backend.
 */
export function planJudgmentRequest(
	label: string,
	request: JudgmentRequest | CanonicalJudgmentRequest,
	media: readonly JudgmentMedia[],
	capabilities: JudgmentCapabilities,
	options: PlanJudgmentOptions = {},
): JudgmentMediaPlan {
	const prefix = options.backendPrefix ?? "Judgment backend";
	const allowImageFitting = options.allowImageFitting === true;
	const ordering =
		options.ordering ??
		(isCanonicalJudgmentRequest(request) ? request.ordering : request.media !== undefined ? "ordered" : "grouped");

	const questionIds = Object.keys(request.questions);
	if (questionIds.length === 0) {
		throw new AIError.ValidationError("judgment request has no questions");
	}
	for (const id of questionIds) {
		const qType: JudgmentQuestionKind = request.questions[id].type;
		if (!capabilities.questionTypes.includes(qType)) {
			throw new AIError.ValidationError(`${prefix} ${label} does not answer ${qType} questions`);
		}
	}

	const assets = Object.values(options.imageAssets ?? {});
	if (assets.length > 0 && capabilities.assets !== "typesafe-image") {
		throw new AIError.ValidationError(`${prefix} ${label} does not support image assets`);
	}

	if (!hasJudgmentState(request.state)) {
		if (media.length + assets.length === 0) {
			throw new AIError.ValidationError(
				"judgment: request must include a non-empty state or at least one media item",
			);
		}
		if (!capabilities.allowsMediaOnly) {
			throw new AIError.ValidationError(`${prefix} ${label} requires a non-empty state`);
		}
	}

	if (ordering === "ordered" && capabilities.preservesCrossModalityOrder === false) {
		const distinctModalities = new Set(media.map(item => item.type));
		if (distinctModalities.size > 1) {
			throw new AIError.ValidationError(
				`${prefix} ${label} groups attachments by modality and cannot preserve cross-modality ordering in media`,
			);
		}
	}

	const canUpload = capabilities.upload !== "none" && options.allowUpload !== false;
	const counts: Record<JudgmentModality, number> = { image: 0, audio: 0, video: 0, document: 0 };
	const decodedTotals: Record<JudgmentModality, number> = { image: 0, audio: 0, video: 0, document: 0 };
	let totalImagePatches = 0;

	const planned: PlannedJudgmentMedia[] = [];
	for (let mediaIndex = 0; mediaIndex < media.length; mediaIndex++) {
		const item = media[mediaIndex];
		const bounds = capabilities.modalities[item.type];
		if (!bounds) {
			throw new AIError.ValidationError(`${prefix} ${label} does not support ${item.type} inputs`);
		}
		const plural = MODALITY_PLURAL[item.type];
		const slot = `${plural}[${counts[item.type]++}]`;
		const canFitThisImage = allowImageFitting && item.type === "image" && item.uri === undefined;

		if (bounds.mimeTypes && !bounds.mimeTypes.includes(item.mimeType) && !canFitThisImage) {
			throw new AIError.ValidationError(
				`${prefix} ${label} does not accept ${item.mimeType} ${plural} (${slot}); use ${bounds.mimeTypes.join(", ")}`,
			);
		}
		if ("resolution" in item && item.resolution !== undefined && !bounds.resolutions?.includes(item.resolution)) {
			throw new AIError.ValidationError(
				`${prefix} ${label} does not support resolution "${item.resolution}" for ${item.type}`,
			);
		}
		if (item.type === "document" && item.processing !== undefined) {
			validateDocumentProcessingCapabilities(prefix, label, item.processing, bounds);
		}
		if (
			item.durationSeconds !== undefined &&
			bounds.maxDurationSeconds !== undefined &&
			item.durationSeconds > bounds.maxDurationSeconds
		) {
			throw new AIError.ValidationError(
				`${prefix} ${label} accepts ${plural} up to ${bounds.maxDurationSeconds}s; ${slot} is ${item.durationSeconds}s`,
			);
		}

		if (item.uri !== undefined) {
			const uriKind = classifyJudgmentUri(item.uri);
			if (!uriKind || !bounds.uriKinds?.includes(uriKind)) {
				throw new AIError.ValidationError(
					`${prefix} ${label} does not support ${uriKind ?? "unknown"} URIs for ${item.type}`,
				);
			}
			planned.push({ item, uriKind, requiresUpload: false });
			continue;
		}

		const decodedBytes = itemDecodedBytes(item) ?? 0;
		decodedTotals[item.type] += decodedBytes;
		if (bounds.maxBytes !== undefined && decodedBytes > bounds.maxBytes && !canFitThisImage) {
			throw new AIError.ValidationError(
				`${prefix} ${label} accepts ${plural} up to ${bounds.maxBytes} bytes; ${slot} is ${decodedBytes} bytes`,
			);
		}
		if (item.type === "image" && !canFitThisImage && imageBoundsNeedDimensions(bounds)) {
			const meta = options.resolvedImageDimensions?.get(mediaIndex) ?? imageHeaderMetadataSync(item);
			totalImagePatches += validateImageDimensions(prefix, label, slot, meta, bounds);
		}

		const exceedsItemInline = bounds.maxInlineBytes !== undefined && decodedBytes > bounds.maxInlineBytes;
		if (exceedsItemInline && !canUpload && !canFitThisImage) {
			throw new AIError.ValidationError(
				`${prefix} ${label} accepts inline ${plural} up to ${bounds.maxInlineBytes} bytes; ${slot} is ${decodedBytes} bytes`,
			);
		}
		planned.push({ item, decodedBytes, requiresUpload: exceedsItemInline && canUpload });
	}

	if (assets.length > 0) {
		totalImagePatches += validateAssetImages(
			prefix,
			label,
			assets,
			capabilities.modalities.image,
			counts,
			decodedTotals,
		);
	}

	validateAggregateLimits(prefix, label, counts, decodedTotals, totalImagePatches, capabilities, allowImageFitting);

	if (capabilities.limits?.maxInlineBytes !== undefined) {
		enforceInlineBudget(
			prefix,
			label,
			planned,
			capabilities.limits.maxInlineBytes,
			options.serializedOverheadBytes ?? 0,
			canUpload,
			allowImageFitting,
		);
	}

	return {
		items: planned,
		requiresUpload: planned.some(entry => entry.requiresUpload),
	};
}

/**
 * Async variant of {@link planJudgmentRequest} that also inspects headers of `Blob`-backed images
 * so dimension, pixel, and patch limits apply identically to base64 and file-backed images.
 */
export async function planJudgmentRequestAsync(
	label: string,
	request: JudgmentRequest | CanonicalJudgmentRequest,
	media: readonly JudgmentMedia[],
	capabilities: JudgmentCapabilities,
	options: PlanJudgmentOptions = {},
): Promise<JudgmentMediaPlan> {
	const imageBounds = capabilities.modalities.image;
	let resolvedImageDimensions = options.resolvedImageDimensions;
	if (!options.allowImageFitting && imageBounds && imageBoundsNeedDimensions(imageBounds)) {
		const blobIndices: number[] = [];
		for (let i = 0; i < media.length; i++) {
			if (media[i].type === "image" && media[i].blob !== undefined) blobIndices.push(i);
		}
		if (blobIndices.length > 0) {
			const map = new Map(resolvedImageDimensions);
			await Promise.all(
				blobIndices.map(async index => {
					const meta = await resolveImageDimensions(media[index]);
					if (meta) map.set(index, meta);
				}),
			);
			resolvedImageDimensions = map;
		}
	}
	return planJudgmentRequest(label, request, media, capabilities, { ...options, resolvedImageDimensions });
}

/** Non-throwing capability check sharing the exact same rules as {@link planJudgmentRequest}. */
export function capabilitiesAcceptRequest(
	request: JudgmentRequest | CanonicalJudgmentRequest,
	media: readonly JudgmentMedia[],
	capabilities: JudgmentCapabilities,
	options: { allowImageFitting?: boolean; allowUpload?: boolean; ordering?: "grouped" | "ordered" } = {},
): boolean {
	try {
		planJudgmentRequest("candidate", request, media, capabilities, options);
		return true;
	} catch {
		return false;
	}
}

const blobVerifiers = new WeakMap<Blob, () => Promise<void>>();
const immutableBlobDigests = new WeakMap<Blob, string>();

/** Attach a stability verifier (e.g. stat check) to a file-backed `Blob` so mid-flight edits are detected. */
export function attachBlobStabilityVerifier(blob: Blob, verify: () => Promise<void>): void {
	blobVerifiers.set(blob, verify);
}

/** Run any attached stability verifier on `blob`, throwing {@link AIError.ValidationError} if mutated. */
export async function verifyStableBlob(blob: Blob): Promise<void> {
	const verify = blobVerifiers.get(blob);
	if (verify) await verify();
}

/** Stream-hash a `Blob` into a lowercase SHA-256 hex digest without buffering the whole payload. */
export async function hashBlobSha256(blob: Blob, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const hasVerifier = blobVerifiers.has(blob);
	if (!hasVerifier) {
		const cached = immutableBlobDigests.get(blob);
		if (cached !== undefined) return cached;
	}
	await verifyStableBlob(blob);
	const hasher = new Bun.CryptoHasher("sha256");
	const reader = blob.stream().getReader();
	const onAbort = (): void => {
		void reader.cancel().catch(() => {});
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		while (true) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			if (value) hasher.update(value);
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
	await verifyStableBlob(blob);
	const digest = hasher.digest("hex");
	if (!hasVerifier) immutableBlobDigests.set(blob, digest);
	return digest;
}

/** Compute the decoded content SHA-256 hex digest for a local (`data` or `blob`) media item. */
export async function hashJudgmentMediaContent(item: JudgmentMedia, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	if (item.data !== undefined) {
		return new Bun.CryptoHasher("sha256").update(Buffer.from(item.data, "base64")).digest("hex");
	}
	if (item.blob !== undefined) {
		return hashBlobSha256(item.blob, signal);
	}
	throw new AIError.ValidationError("judgment: cannot hash URI media content");
}

/** Materialize a local (`data` or `blob`) media item into a base64 string. */
export async function materializeMediaBase64(item: JudgmentMedia, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	if (item.data !== undefined) return item.data;
	if (item.blob !== undefined) {
		await verifyStableBlob(item.blob);
		const bytes = new Uint8Array(await item.blob.arrayBuffer());
		signal?.throwIfAborted();
		await verifyStableBlob(item.blob);
		return bytes.toBase64();
	}
	throw new AIError.ValidationError(`judgment: cannot materialize base64 from URI media (${item.type})`);
}

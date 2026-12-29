import type { Model } from "../types";
import { isRecord } from "../utils";
import { resolveCatalogPolicy } from "./catalog-policy";
import type { JudgmentImageInput } from "./judgment-images";

/** Non-text media modalities accepted by multimodal judgment backends. */
export const JUDGMENT_MODALITIES = ["image", "audio", "video", "document"] as const;
export type JudgmentModality = (typeof JUDGMENT_MODALITIES)[number];

/** Question primitives a judgment backend can answer. */
export const JUDGMENT_QUESTION_KINDS = ["noul", "choice", "score", "box"] as const;
export type JudgmentQuestionKind = (typeof JUDGMENT_QUESTION_KINDS)[number];

/** Remote URI classes a judgment backend can consume directly. */
export const JUDGMENT_URI_KINDS = ["https", "google-files", "youtube"] as const;
export type JudgmentUriKind = (typeof JUDGMENT_URI_KINDS)[number];

/** Out-of-band upload transports a judgment deployment can use for oversized local media. */
export const JUDGMENT_UPLOAD_MODES = ["none", "google-files"] as const;
export type JudgmentUploadMode = (typeof JUDGMENT_UPLOAD_MODES)[number];

/** Per-modality bounds a judgment wire or catalog rule applies to media attachments. */
export interface JudgmentMediaInputBounds extends JudgmentImageInput {
	/** Maximum decoded bytes allowed inline before requiring out-of-band upload. */
	maxInlineBytes?: number;
	/** Maximum duration in seconds (audio/video), when duration metadata is known. */
	maxDurationSeconds?: number;
	/** Remote URI kinds accepted for this modality. */
	uriKinds?: readonly JudgmentUriKind[];
	/** Resolution hints accepted for this modality (e.g. `low`, `medium`, `high`, `ultra_high`). */
	resolutions?: readonly string[];
	/** Whether per-image `detail` metadata is forwarded. */
	supportsDetail?: boolean;
	/** Processing controls accepted for this modality (e.g. `document` page/layer controls). */
	processingKinds?: readonly string[];
}

/** Cross-modality aggregate byte limits for a single judgment request. */
export interface JudgmentMediaAggregateLimits {
	/** Maximum total inline bytes across all modalities before promoting items to upload or rejecting. */
	maxInlineBytes?: number;
	/** Maximum serialized request body size in bytes. */
	maxRequestBytes?: number;
	/** Combined decoded byte cap across audio and video attachments (e.g. Cloudflare Clef Omni). */
	maxAudioVideoBytes?: number;
}

/** Catalog-level multimodal judgment policy resolved from the KDL cascade for one model. */
export interface JudgmentMediaPolicy {
	image?: JudgmentMediaInputBounds;
	audio?: JudgmentMediaInputBounds;
	video?: JudgmentMediaInputBounds;
	document?: JudgmentMediaInputBounds;
	limits?: JudgmentMediaAggregateLimits;
	questionTypes?: readonly JudgmentQuestionKind[];
	allowsMediaOnly?: boolean;
	upload?: JudgmentUploadMode;
}

type MediaNumericField =
	| "maxCount"
	| "maxBytes"
	| "maxTotalBytes"
	| "maxInlineBytes"
	| "maxPixels"
	| "minPixels"
	| "minSide"
	| "maxSide"
	| "maxTotalPatches"
	| "maxDurationSeconds";

const MEDIA_NUMERIC_FIELDS: readonly MediaNumericField[] = [
	"maxCount",
	"maxBytes",
	"maxTotalBytes",
	"maxInlineBytes",
	"maxPixels",
	"minPixels",
	"minSide",
	"maxSide",
	"maxTotalPatches",
	"maxDurationSeconds",
];

const MEDIA_POLICY_FIELDS: Record<string, true> = {
	mimeTypes: true,
	maxCount: true,
	maxBytes: true,
	maxTotalBytes: true,
	maxInlineBytes: true,
	maxPixels: true,
	minPixels: true,
	minSide: true,
	maxSide: true,
	maxTotalPatches: true,
	maxDurationSeconds: true,
	uriKinds: true,
	resolutions: true,
	supportsDetail: true,
	processingKinds: true,
};

const LIMITS_POLICY_FIELDS: Record<string, true> = {
	maxInlineBytes: true,
	maxRequestBytes: true,
	maxAudioVideoBytes: true,
};

const MIME_TYPE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;
const TOKEN = /^[A-Za-z0-9_-]+$/;

function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseCommaList(value: unknown, pattern: RegExp): readonly string[] | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;
	const parts = value.split(",");
	if (parts.some(part => !pattern.test(part))) return undefined;
	return Object.freeze(parts);
}

/** Parse a KDL per-modality bounds record (shared across image, audio, video, and document axes). */
export function parseJudgmentMediaBounds(value: unknown): JudgmentMediaInputBounds | undefined {
	if (!isRecord(value) || Object.keys(value).some(key => !Object.hasOwn(MEDIA_POLICY_FIELDS, key))) {
		return undefined;
	}

	let mimeTypes: readonly string[] | undefined;
	if (value.mimeTypes !== undefined) {
		mimeTypes = parseCommaList(value.mimeTypes, MIME_TYPE);
		if (mimeTypes === undefined) return undefined;
	}

	let uriKinds: readonly JudgmentUriKind[] | undefined;
	if (value.uriKinds !== undefined) {
		const parsed = parseCommaList(value.uriKinds, TOKEN);
		if (parsed === undefined || parsed.some(kind => !(JUDGMENT_URI_KINDS as readonly string[]).includes(kind))) {
			return undefined;
		}
		uriKinds = Object.freeze(parsed as JudgmentUriKind[]);
	}

	let resolutions: readonly string[] | undefined;
	if (value.resolutions !== undefined) {
		resolutions = parseCommaList(value.resolutions, TOKEN);
		if (resolutions === undefined) return undefined;
	}

	let processingKinds: readonly string[] | undefined;
	if (value.processingKinds !== undefined) {
		processingKinds = parseCommaList(value.processingKinds, TOKEN);
		if (processingKinds === undefined) return undefined;
	}

	let supportsDetail: boolean | undefined;
	if (value.supportsDetail !== undefined) {
		if (typeof value.supportsDetail !== "boolean") return undefined;
		supportsDetail = value.supportsDetail;
	}

	const numeric: Partial<Record<MediaNumericField, number>> = {};
	for (const field of MEDIA_NUMERIC_FIELDS) {
		const bound = value[field];
		if (bound === undefined) continue;
		if (!positiveInteger(bound)) return undefined;
		numeric[field] = bound;
	}
	if (
		(numeric.minPixels !== undefined && numeric.maxPixels !== undefined && numeric.minPixels > numeric.maxPixels) ||
		(numeric.minSide !== undefined && numeric.maxSide !== undefined && numeric.minSide > numeric.maxSide)
	) {
		return undefined;
	}

	return {
		...(mimeTypes !== undefined && { mimeTypes }),
		...(uriKinds !== undefined && { uriKinds }),
		...(resolutions !== undefined && { resolutions }),
		...(processingKinds !== undefined && { processingKinds }),
		...(supportsDetail !== undefined && { supportsDetail }),
		...numeric,
	};
}

function parseAggregateLimits(value: unknown): JudgmentMediaAggregateLimits | undefined {
	if (!isRecord(value) || Object.keys(value).some(key => !Object.hasOwn(LIMITS_POLICY_FIELDS, key))) {
		return undefined;
	}
	const limits: JudgmentMediaAggregateLimits = {};
	for (const field of ["maxInlineBytes", "maxRequestBytes", "maxAudioVideoBytes"] as const) {
		const bound = value[field];
		if (bound === undefined) continue;
		if (!positiveInteger(bound)) return undefined;
		limits[field] = bound;
	}
	return Object.keys(limits).length > 0 ? limits : undefined;
}

function parseQuestionTypes(value: unknown): readonly JudgmentQuestionKind[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	if (value.some(kind => typeof kind !== "string" || !(JUDGMENT_QUESTION_KINDS as readonly string[]).includes(kind))) {
		return undefined;
	}
	return Object.freeze(value as JudgmentQuestionKind[]);
}

function parseUploadMode(value: unknown): JudgmentUploadMode | undefined {
	return typeof value === "string" && (JUDGMENT_UPLOAD_MODES as readonly string[]).includes(value)
		? (value as JudgmentUploadMode)
		: undefined;
}

/** Resolve all multimodal judgment policy axes assigned to `model` by the catalog cascade. */
export function resolveJudgmentMediaPolicy(model: Model): JudgmentMediaPolicy {
	const policy = resolveCatalogPolicy(model);
	const image = parseJudgmentMediaBounds(policy.judgmentImageInput);
	const audio = parseJudgmentMediaBounds(policy.judgmentAudioInput);
	const video = parseJudgmentMediaBounds(policy.judgmentVideoInput);
	const document = parseJudgmentMediaBounds(policy.judgmentDocumentInput);
	const limits = parseAggregateLimits(policy.judgmentMediaLimits);
	const questionTypes = parseQuestionTypes(policy.judgmentQuestionTypes);
	const allowsMediaOnly = typeof policy.judgmentMediaOnly === "boolean" ? policy.judgmentMediaOnly : undefined;
	const upload = parseUploadMode(policy.judgmentUpload);
	return {
		...(image !== undefined && { image }),
		...(audio !== undefined && { audio }),
		...(video !== undefined && { video }),
		...(document !== undefined && { document }),
		...(limits !== undefined && { limits }),
		...(questionTypes !== undefined && { questionTypes }),
		...(allowsMediaOnly !== undefined && { allowsMediaOnly }),
		...(upload !== undefined && { upload }),
	};
}

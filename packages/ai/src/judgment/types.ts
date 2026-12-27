/**
 * Typed judgments: small, structured decisions over text, JSON state, and multimodal media.
 *
 * A {@link Judge} answers a map of named questions — {@link ChoiceQuestion}
 * (one option from a fixed set), {@link NoulQuestion} (probability that a
 * yes/no condition holds), {@link ScoreQuestion} (position on ordered levels),
 * {@link BoxQuestion} (where a target is in one of the request's images, native
 * judges only) — about one shared input ({@link JudgmentState} and/or media
 * attachments: `images`, `audio`, `videos`, `documents`, or ordered `media`).
 * Every question in a request sees the same input and is answered independently,
 * so callers batch independent questions into one call.
 */
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import type {
	JudgmentMediaAggregateLimits,
	JudgmentMediaInputBounds,
	JudgmentModality,
	JudgmentQuestionKind,
	JudgmentUploadMode,
	JudgmentUriKind,
} from "@oh-my-pi/pi-catalog/compat/judgment-media";
import type { ImageContent, Usage } from "../types";

export type {
	JudgmentMediaAggregateLimits,
	JudgmentMediaInputBounds,
	JudgmentModality,
	JudgmentQuestionKind,
	JudgmentUploadMode,
	JudgmentUriKind,
};

/** JSON-compatible value; readonly containers are accepted so `as const` state passes through. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** The content a request evaluates: plain text, or a named-field object / array for multi-part context. */
export type JudgmentState = string | { readonly [key: string]: JsonValue } | readonly JsonValue[];

/** Media payload source: inline base64 bytes, a remote/provider URI, or a replayable Blob (e.g. `Bun.file()`). */
export type JudgmentMediaSource =
	| {
			/** Base64-encoded payload bytes. */
			data: string;
			uri?: never;
			blob?: never;
	  }
	| {
			/** Remote HTTP(S) URL, YouTube URL, or provider file URI. */
			uri: string;
			data?: never;
			blob?: never;
	  }
	| {
			/** Replayable byte source (such as `Bun.file(path)` or an in-memory `Blob`). */
			blob: Blob;
			data?: never;
			uri?: never;
	  };

/** Shared resolution hint levels supported by multimodal decision backends. */
export type JudgmentResolution = "low" | "medium" | "high";

/** Image resolution levels (Gemini Decisions additionally supports `ultra_high`). */
export type JudgmentImageResolution = JudgmentResolution | "ultra_high";

/** Document processing controls supported by multimodal decision backends (e.g. Gemini Decisions PDFs). */
export interface JudgmentDocumentProcessing {
	/** Explicit 1-based pages or page range to evaluate. */
	pages?: readonly number[] | { start?: number; end?: number };
	/** Document content layers to inspect (provider-defined). */
	layers?: readonly string[];
}

interface JudgmentMediaCommon {
	mimeType: string;
	filename?: string;
	/** Optional duration in seconds for audio/video bounds checking when known. */
	durationSeconds?: number;
}

/** Image attachment accepted on `JudgmentRequest.images` (superset of `ImageContent`). */
export type JudgmentImageInputItem = JudgmentMediaCommon &
	JudgmentMediaSource & {
		type?: "image";
		detail?: ImageContent["detail"];
		resolution?: JudgmentImageResolution;
	};

/** Audio attachment accepted on `JudgmentRequest.audio`. */
export type JudgmentAudioInputItem = JudgmentMediaCommon &
	JudgmentMediaSource & {
		type?: "audio";
	};

/** Video attachment accepted on `JudgmentRequest.videos`. */
export type JudgmentVideoInputItem = JudgmentMediaCommon &
	JudgmentMediaSource & {
		type?: "video";
		resolution?: JudgmentResolution;
	};

/** Document (e.g. PDF) attachment accepted on `JudgmentRequest.documents`. */
export type JudgmentDocumentInputItem = JudgmentMediaCommon &
	JudgmentMediaSource & {
		type?: "document";
		resolution?: JudgmentResolution;
		processing?: JudgmentDocumentProcessing;
	};

/** Canonical discriminated media attachment used in `JudgmentRequest.media` and internal pipelines. */
export type JudgmentMedia =
	| (JudgmentMediaCommon &
			JudgmentMediaSource & {
				type: "image";
				detail?: ImageContent["detail"];
				resolution?: JudgmentImageResolution;
			})
	| (JudgmentMediaCommon &
			JudgmentMediaSource & {
				type: "audio";
			})
	| (JudgmentMediaCommon &
			JudgmentMediaSource & {
				type: "video";
				resolution?: JudgmentResolution;
			})
	| (JudgmentMediaCommon &
			JudgmentMediaSource & {
				type: "document";
				resolution?: JudgmentResolution;
				processing?: JudgmentDocumentProcessing;
			});

/** Prepared inline media block ready for synchronous wire encoding. */
export type InlineJudgmentMedia =
	| {
			type: "image";
			kind: "inline";
			mimeType: string;
			data: string;
			filename?: string;
			detail?: ImageContent["detail"];
			resolution?: JudgmentImageResolution;
	  }
	| {
			type: "audio";
			kind: "inline";
			mimeType: string;
			data: string;
			filename?: string;
	  }
	| {
			type: "video";
			kind: "inline";
			mimeType: string;
			data: string;
			filename?: string;
			resolution?: JudgmentResolution;
	  }
	| {
			type: "document";
			kind: "inline";
			mimeType: string;
			data: string;
			filename?: string;
			resolution?: JudgmentResolution;
			processing?: JudgmentDocumentProcessing;
	  };

/** Prepared URI-backed media block (caller URI or credential-scoped uploaded handle) ready for synchronous wire encoding. */
export type UriJudgmentMedia =
	| {
			type: "image";
			kind: "uri";
			mimeType: string;
			uri: string;
			uriKind: JudgmentUriKind;
			filename?: string;
			detail?: ImageContent["detail"];
			resolution?: JudgmentImageResolution;
	  }
	| {
			type: "audio";
			kind: "uri";
			mimeType: string;
			uri: string;
			uriKind: JudgmentUriKind;
			filename?: string;
	  }
	| {
			type: "video";
			kind: "uri";
			mimeType: string;
			uri: string;
			uriKind: JudgmentUriKind;
			filename?: string;
			resolution?: JudgmentResolution;
	  }
	| {
			type: "document";
			kind: "uri";
			mimeType: string;
			uri: string;
			uriKind: JudgmentUriKind;
			filename?: string;
			resolution?: JudgmentResolution;
			processing?: JudgmentDocumentProcessing;
	  };

/** Prepared media attachment delivered to a wire encoder. */
export type PreparedJudgmentMedia = InlineJudgmentMedia | UriJudgmentMedia;

/** Normalized and media-prepared request passed to a synchronous {@link JudgmentWire}. */
export interface PreparedJudgmentRequest<Q extends Questions = Questions> {
	state?: JudgmentState;
	questions: Q;
	media: readonly PreparedJudgmentMedia[];
}

/** Pick one option from a fixed set. `criteria` maps option → rubric (`null` when the name suffices). */
export interface ChoiceQuestion<L extends string = string> {
	type: "choice";
	instructions: string;
	criteria: Record<L, string | null>;
}

/** Probability that a yes/no condition holds. `criteria` optionally spells out what yes and no mean. */
export interface NoulQuestion {
	type: "noul";
	instructions: string;
	criteria?: { true?: string; false?: string };
}

/** Position on ordered levels; `criteria` lists at least two level descriptions from lowest to highest. */
export interface ScoreQuestion {
	type: "score";
	instructions: string;
	criteria: readonly [string, string, ...string[]];
}

/**
 * Where one target is in an image (TypeSafe Box, Jev 1.14+): https://docs.typesafe.ai/primitives/box.
 * Only native judges answer it. `instructions` must name the target and, among several images, which
 * one to search; `image` stays local and says which entry of {@link JudgmentRequest.images} (or which
 * image entry of {@link JudgmentRequest.media}) the answer's edges measure, so a judge that resizes or
 * pads that image can map them back.
 */
export interface BoxQuestion {
	type: "box";
	instructions: string;
	/** Zero-based index among the request's image attachments. */
	image: number;
}

export type Question = ChoiceQuestion | NoulQuestion | ScoreQuestion | BoxQuestion;

/** Questions keyed by caller-chosen ids; answers come back under the same ids. */
export type Questions = Record<string, Question>;

/**
 * An empty map keyed by question id. Its prototype is null, so an id such as `__proto__` becomes an own
 * property; a plain `{}` would take the assignment as a prototype change and drop the answer. Every
 * id-keyed map in the judgment module is built here.
 */
export function idMap<T>(): Record<string, T> {
	return Object.create(null) as Record<string, T>;
}

export interface ChoiceAnswer<L extends string = string> {
	type: "choice";
	/** Highest-probability option. */
	choice: L;
	/** Every option mapped to its probability (sums to 1). */
	probabilities: Record<L, number>;
	/** Concentration of the distribution, 0–1. */
	confidence: number;
}

export interface NoulAnswer {
	type: "noul";
	/** Probability of yes, 0–1. */
	noul: number;
}

export interface ScoreAnswer {
	type: "score";
	/** Probability-weighted level index; may land between levels. */
	score: number;
	/** Level index (as a string key) mapped to its probability. */
	probabilities: Record<string, number>;
	/** Concentration of the distribution, 0–1. */
	confidence: number;
}

/** A rectangle's edges as 0–1 fractions of an image's width (`left` < `right`) and height (`top` < `bottom`), from its top-left corner. */
export interface BoxEdges {
	top: number;
	bottom: number;
	left: number;
	right: number;
}

export interface BoxAnswer {
	type: "box";
	/** Smallest rectangle containing the target, on the image the question's `image` names. Always present: absence is a separate yes/no question. */
	box: BoxEdges;
	/** How sure the model is of the box, 0–1. */
	confidence: number;
}

export type Answer = ChoiceAnswer | NoulAnswer | ScoreAnswer | BoxAnswer;

/** The answer type for a question, preserving choice labels. */
export type AnswerFor<Q extends Question> =
	Q extends ChoiceQuestion<infer L>
		? ChoiceAnswer<L>
		: Q extends NoulQuestion
			? NoulAnswer
			: Q extends BoxQuestion
				? BoxAnswer
				: ScoreAnswer;

/** Mutually exclusive attachment fields on a public {@link JudgmentRequest}. */
export type JudgmentAttachments =
	| {
			/**
			 * Ordered mixed-modality attachments when interleaved ordering across modalities matters.
			 * Mutually exclusive with `images`, `audio`, `videos`, and `documents`.
			 */
			media: readonly JudgmentMedia[];
			images?: never;
			audio?: never;
			videos?: never;
			documents?: never;
	  }
	| {
			media?: never;
			/** Images evaluated alongside the state; `BoxQuestion.image` indexes this array directly. */
			images?: readonly JudgmentImageInputItem[];
			/** Audio clips evaluated alongside the state. */
			audio?: readonly JudgmentAudioInputItem[];
			/** Video clips evaluated alongside the state. */
			videos?: readonly JudgmentVideoInputItem[];
			/** Documents (such as PDFs) evaluated alongside the state. */
			documents?: readonly JudgmentDocumentInputItem[];
	  };

export type JudgmentRequest<Q extends Questions = Questions> = {
	/** Text or structured JSON evaluated alongside any attachments; optional when media is supplied on a media-only capable backend. */
	state?: JudgmentState;
	questions: Q;
} & JudgmentAttachments;

/** Single normalized internal representation consumed across routing, planning, caching, and transport. */
export interface CanonicalJudgmentRequest<Q extends Questions = Questions> {
	state?: JudgmentState;
	questions: Q;
	media: readonly JudgmentMedia[];
	/** `"ordered"` when supplied via `media` (cross-modality order matters); `"grouped"` when supplied via split fields. */
	ordering: "grouped" | "ordered";
}

export interface JudgmentResult<Q extends Questions = Questions> {
	/** Transport that produced the answers (a judgment api such as `typesafe`, or the chat model's api). */
	api: string;
	provider: string;
	model: string;
	answers: { [K in keyof Q]: AnswerFor<Q[K]> };
	usage: Usage;
	/**
	 * Provider and model a Bifrost gateway reports serving the judgment with in place of the one
	 * requested (a routing rule rewrote it, or a fallback to another model answered). For a split
	 * judgment, the first route any of its requests reported.
	 */
	gatewayRoute?: JudgmentGatewayRoute;
}

/** Provider and model a gateway reports serving a judgment with, from its response headers. */
export interface JudgmentGatewayRoute {
	provider: string;
	model: string;
}

/** Resolved multimodal, primitive, and upload capabilities for a concrete judgment backend. */
export interface JudgmentCapabilities {
	/** Per-modality bounds; presence of a key means that modality is supported. */
	modalities: Readonly<Partial<Record<JudgmentModality, JudgmentMediaInputBounds>>>;
	/** Question primitives this backend answers. */
	questionTypes: readonly JudgmentQuestionKind[];
	/** Whether requests with media and no text/JSON `state` are accepted. */
	allowsMediaOnly: boolean;
	/** Whether interleaved cross-modality order in `media` is preserved on the wire; defaults to true. */
	preservesCrossModalityOrder?: boolean;
	/** True when the wire discards per-image `detail` metadata (used to project cache identity). */
	ignoresImageDetail?: boolean;
	/** True when the wire forwards document `filename` metadata (used to project cache identity). */
	forwardsDocumentFilename?: boolean;
	/** Maximum questions per single wire request, if capped. */
	maxQuestions?: number;
	/** Cross-modality aggregate payload limits. */
	limits?: JudgmentMediaAggregateLimits;
	/** Out-of-band media upload transport available for oversized local media. */
	upload: JudgmentUploadMode;
	/** Asset-reference map transport when supported (`typesafe`). */
	assets?: "typesafe-image";
}

/** One item in a validated media preparation plan. */
export interface PlannedJudgmentMedia {
	item: JudgmentMedia;
	/** Decoded byte length when local (`data` or `blob`), `undefined` for caller URIs. */
	decodedBytes?: number;
	/** Classified URI kind when `item.uri` is set. */
	uriKind?: JudgmentUriKind;
	/** Whether this local item must be uploaded via `capabilities.upload` before encoding. */
	requiresUpload: boolean;
}

export interface JudgmentMediaPlan {
	items: PlannedJudgmentMedia[];
	requiresUpload: boolean;
}

export interface PrepareMediaContext {
	uploadMode: JudgmentUploadMode;
	baseUrl: string;
	apiKey: string;
	fetch?: FetchImpl;
	signal?: AbortSignal;
}

/** Scoped media upload and preparation lifecycle shared across a request or batch. */
export interface JudgmentMediaSessionHandle {
	prepare(plan: JudgmentMediaPlan, context: PrepareMediaContext): Promise<PreparedJudgmentMedia[]>;
	dispose(): Promise<void>;
}

export interface JudgeOptions {
	signal?: AbortSignal;
	/** Optional shared upload session (e.g. owned by a `JudgmentBatch` to deduplicate Files API uploads across rows). */
	mediaSession?: JudgmentMediaSessionHandle;
	/** Per-candidate deadline applied strictly to inference attempts (excluding media upload/processing phases). */
	inferenceTimeoutMs?: number;
}

/** Answers typed questions about a state and/or multimodal attachments. Implementations are stateless and safe to share. */
export interface Judge {
	/** Whether this backend can consume image attachments; derived from `capabilities.modalities.image`. */
	readonly supportsImages?: boolean;
	/** Resolved multimodal and primitive capabilities; populated on all built-in judges. */
	readonly capabilities?: JudgmentCapabilities;
	/** Backend description for logs, e.g. `typesafe/jev-latest`. */
	readonly label: string;
	judge<Q extends Questions>(request: JudgmentRequest<Q>, options?: JudgeOptions): Promise<JudgmentResult<Q>>;
}

/** Thrown when a backend returned output that does not resolve to an answer for every question. */
export class JudgmentParseError extends Error {
	readonly questionId: string;
	readonly output: string;

	constructor(questionId: string, output: string, detail: string) {
		super(`judgment "${questionId}": ${detail}: ${JSON.stringify(output)}`);
		this.name = "JudgmentParseError";
		this.questionId = questionId;
		this.output = output;
	}
}

/**
 * Usage from a backend that reports token counts and, optionally, one billed
 * USD amount. Missing or non-finite amounts contribute zero to session totals.
 * Judgment pricing is input-only, so the amount lands on `input`.
 */
export function tokenUsage(input: number | undefined, output: number | undefined, cost = 0): Usage {
	const inputTokens = typeof input === "number" && Number.isFinite(input) ? input : 0;
	const outputTokens = typeof output === "number" && Number.isFinite(output) ? output : 0;
	const billedCost = Number.isFinite(cost) ? cost : 0;
	return {
		input: inputTokens,
		output: outputTokens,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: inputTokens + outputTokens,
		cost: { input: billedCost, output: 0, cacheRead: 0, cacheWrite: 0, total: billedCost },
	};
}

/**
 * Native judgment client: the {@link Judge} backend for catalog models whose
 * API answers typed questions directly ({@link isJudgmentApi}).
 *
 * Supports text, structured JSON state, images, audio, video, and documents
 * (including PDFs) via unified capability resolution, credential-bound media
 * preparation (inline base64, caller URIs, or Gemini Files API uploads),
 * concurrent question chunking, credential rotation, and bounded retries.
 */
import { type JudgmentImageInput, resolveJudgmentImageInput } from "@oh-my-pi/pi-catalog/compat/judgment-images";
import {
	JUDGMENT_MODALITIES,
	type JudgmentMediaInputBounds,
	type JudgmentModality,
	type JudgmentQuestionKind,
	type JudgmentUploadMode,
	resolveJudgmentMediaPolicy,
} from "@oh-my-pi/pi-catalog/compat/judgment-media";
import { resolveJudgmentBasePath, resolveJudgmentQuestionsMax } from "@oh-my-pi/pi-catalog/compat/judgment-questions";
import { TYPESAFE_DEFAULT_BASE_URL } from "@oh-my-pi/pi-catalog/discovery";
import type { Api, FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { parseGitHubCopilotApiKey } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { $env, isRecord, tryParseJson } from "@oh-my-pi/pi-utils";
import { type ApiKey, withAuth } from "../auth-retry";
import * as AIError from "../error";
import { resolveCopilotRequestIdentity, resolveGitHubCopilotBaseUrl } from "../providers/github-copilot-headers";
import { isOfficialGeminiFilesBaseUrl } from "../providers/google-files";
import { withInferenceUserAgent } from "../providers/inference-headers";
import { redactSensitiveInObject } from "../providers/transform-messages";
import type { ImageContent, Model, Usage } from "../types";
import { getRetryAfterMsFromHeaders } from "../utils/retry-after";
import { googleDecisionsWire } from "./google-decisions";
import {
	intersectAggregateLimits,
	intersectMediaBounds,
	normalizeJudgmentRequest,
	planJudgmentRequest,
	planJudgmentRequestAsync,
	requestImageCount,
	validateImageBounds,
} from "./media";
import { JudgmentMediaSession } from "./media-session";
import { openaiDecisionsWire } from "./openai-decisions";
import {
	liquidWire,
	naceWire,
	ollamaWire,
	openrouterDecisionsWire,
	piNativeGatewayWire,
	referencedImageAssets,
	stencilSystemOneWire,
	subqWire,
	typesafeWire,
	workersAiWire,
} from "./systemone";
import {
	type Answer,
	type CanonicalJudgmentRequest,
	idMap,
	type Judge,
	type JudgeOptions,
	type JudgmentCapabilities,
	type JudgmentGatewayRoute,
	type JudgmentMediaPlan,
	type JudgmentMediaSessionHandle,
	type JudgmentRequest,
	type JudgmentResult,
	type JudgmentState,
	type PreparedJudgmentRequest,
	type Questions,
	tokenUsage,
} from "./types";
import type { JudgmentImageAssets, JudgmentWire } from "./wire";

export type { JudgmentImageAssets } from "./wire";

export const TYPESAFE_PROVIDER = "typesafe";
export const TYPESAFE_DEFAULT_MODEL = "jev-latest";

const JUDGMENT_WIRES = {
	typesafe: typesafeWire,
	"openrouter-decisions": openrouterDecisionsWire,
	"workers-ai-systemone": workersAiWire,
	"openai-decisions": openaiDecisionsWire,
	"google-decisions": googleDecisionsWire,
	"liquid-systemone": liquidWire,
	"nace-systemone": naceWire,
	"ollama-systemone": ollamaWire,
	"subq-systemone": subqWire,
	"stencil-systemone": stencilSystemOneWire,
} as const satisfies Partial<Record<Api, JudgmentWire>>;

/** APIs {@link NativeJudge} can serve. */
export type JudgmentApi = keyof typeof JUDGMENT_WIRES;

/** Whether a catalog API answers judgments natively. */
export function isJudgmentApi(api: Api): api is JudgmentApi {
	return Object.hasOwn(JUDGMENT_WIRES, api);
}

/**
 * Resolve the effective multimodal, question-primitive, and upload capabilities for a catalog
 * native judgment model by intersecting its wire dialect, `model.input`, KDL media/question policy,
 * and endpoint eligibility. Returns `undefined` when `model.api` is not a judgment API.
 */
export function resolveNativeJudgmentCapabilities(
	model: Model,
	options: { allowUpload?: boolean } = {},
): JudgmentCapabilities | undefined {
	if (!isJudgmentApi(model.api)) return undefined;
	const wire = JUDGMENT_WIRES[model.api];
	const wireCaps = wire.capabilities;
	const policy = resolveJudgmentMediaPolicy(model);

	const modalities: Partial<Record<JudgmentModality, JudgmentMediaInputBounds>> = {};
	for (const modality of JUDGMENT_MODALITIES) {
		const wireBounds = wireCaps.modalities[modality];
		if (wireBounds === undefined) continue;
		if (!model.input.includes(modality)) continue;
		const catalogBounds = policy[modality];
		modalities[modality] = catalogBounds === undefined ? wireBounds : intersectMediaBounds(wireBounds, catalogBounds);
	}

	const questionTypes: JudgmentQuestionKind[] = policy.questionTypes
		? wireCaps.questionTypes.filter(type => policy.questionTypes?.includes(type))
		: [...wireCaps.questionTypes];

	const wireUpload: JudgmentUploadMode = wireCaps.upload ?? "none";
	const policyUpload: JudgmentUploadMode | undefined = policy.upload;
	let upload: JudgmentUploadMode =
		policyUpload !== undefined ? (policyUpload === wireUpload ? policyUpload : "none") : wireUpload;
	// Pi-native gateway models delegate provider-side uploads to the gateway.
	if (options.allowUpload === false || model.transport === "pi-native") upload = "none";
	if (upload === "google-files" && !isOfficialGeminiFilesBaseUrl(model.baseUrl)) {
		upload = "none";
	}

	const allowsMediaOnly =
		policy.allowsMediaOnly !== undefined
			? Boolean(wireCaps.allowsMediaOnly && policy.allowsMediaOnly)
			: Boolean(wireCaps.allowsMediaOnly);

	const limits = intersectAggregateLimits(wireCaps.limits, policy.limits);
	const maxQuestions = resolveJudgmentQuestionsMax(model);

	return {
		modalities,
		questionTypes,
		allowsMediaOnly,
		...(wireCaps.preservesCrossModalityOrder === false && { preservesCrossModalityOrder: false }),
		...(wire.ignoresImageDetail === true && { ignoresImageDetail: true }),
		...(wireCaps.forwardsDocumentFilename === true && { forwardsDocumentFilename: true }),
		...(maxQuestions !== undefined && { maxQuestions }),
		...(limits !== undefined && { limits }),
		upload,
		...(wire.supportsImageAssets === true && { assets: "typesafe-image" }),
	};
}

/** Whether both the native protocol and catalog model support image input. */
export function nativeJudgmentSupportsImages(model: Model): boolean {
	return resolveNativeJudgmentCapabilities(model)?.modalities.image !== undefined;
}

/** Whether `model`'s native judgment takes images and answers `box` questions (wire and catalog policy both permit it). */
export function nativeJudgmentSupportsBoxes(model: Model): boolean {
	const caps = resolveNativeJudgmentCapabilities(model);
	return caps !== undefined && caps.modalities.image !== undefined && caps.questionTypes.includes("box");
}

/**
 * Every image bound `model`'s native judgment enforces: its wire's transport limits tightened by the
 * catalog's model bounds. `undefined` when it takes no images.
 */
export function nativeJudgmentImageBounds(model: Model): JudgmentImageInput | undefined {
	return resolveNativeJudgmentCapabilities(model)?.modalities.image;
}

/** Whether `model`'s native judgment API takes these exact images within every bound. */
export function nativeJudgmentAcceptsImages(model: Model, images: readonly ImageContent[]): boolean {
	const bounds = nativeJudgmentImageBounds(model);
	return bounds !== undefined && judgmentImagesWithin(images, bounds);
}

/** Whether `images` fall within every cap and floor of `bounds`. */
export function judgmentImagesWithin(images: readonly ImageContent[], bounds: JudgmentImageInput): boolean {
	return validateImageBounds(images, bounds);
}

/**
 * Reject a native judgment request that `model` cannot serve (unsupported modality, MIME type, URI,
 * primitive, unreferenced asset, or exceeded limit) before any credential or upstream work.
 * @throws {AIError.ValidationError} naming the reason.
 */
export function checkNativeJudgmentRequest(
	model: Model,
	request: JudgmentRequest | CanonicalJudgmentRequest,
	imageAssets?: JudgmentImageAssets,
	options: { allowUpload?: boolean; allowWireOmittedImageIndex?: boolean } = {},
): void {
	const label = `${model.provider}/${model.id}`;
	const caps = resolveNativeJudgmentCapabilities(model, options);
	const canonical = normalizeJudgmentRequest(request);
	if (!caps) {
		if (canonical.media.length > 0 || Object.keys(imageAssets ?? {}).length > 0) {
			throw new AIError.ValidationError(`Native judgment backend ${label} does not support media inputs`);
		}
		throw new AIError.ValidationError(`Model ${label} does not answer native judgments`);
	}
	checkReferencedAssets(label, canonical, imageAssets);
	checkBoxQuestions(canonical, {
		imageAssetCount: Object.keys(imageAssets ?? {}).length,
		allowWireOmittedImageIndex: options.allowWireOmittedImageIndex,
	});
	planJudgmentRequest(label, canonical, canonical.media, caps, {
		imageAssets,
		allowUpload: options.allowUpload,
		backendPrefix: "Native judgment backend",
	});
}

/** Backwards-compatible alias for {@link checkNativeJudgmentRequest}. */
export function checkNativeJudgmentImages(
	model: Model,
	request: JudgmentRequest,
	imageAssets?: JudgmentImageAssets,
): void {
	checkNativeJudgmentRequest(model, request, imageAssets);
}

/**
 * Reject box questions whose `image` is not an index into the request's image attachments.
 * Gateway System One ingress sets `allowWireOmittedImageIndex` because TypeSafe wire box questions
 * deliberately omit the local `image` index while still requiring at least one image or image asset.
 * @throws {AIError.ValidationError} naming the question.
 */
export function checkBoxQuestions(
	request: JudgmentRequest | CanonicalJudgmentRequest,
	options: { imageAssetCount?: number; allowWireOmittedImageIndex?: boolean } = {},
): void {
	const count = requestImageCount(request);
	const totalImages = count + (options.imageAssetCount ?? 0);
	for (const id in request.questions) {
		const question = request.questions[id];
		if (question.type !== "box") continue;
		if (options.allowWireOmittedImageIndex && question.image === undefined) {
			if (totalImages > 0) continue;
			throw new AIError.ValidationError(`judgment: box question "${id}" requires at least one image or image asset`);
		}
		if (Number.isInteger(question.image) && question.image >= 0 && question.image < count) continue;
		throw new AIError.ValidationError(
			`judgment: box question "${id}" names image ${question.image}, but the request has ${count} images`,
		);
	}
}

function checkReferencedAssets(
	label: string,
	request: JudgmentRequest,
	imageAssets: JudgmentImageAssets | undefined,
): void {
	if (!imageAssets) return;
	const keys = Object.keys(imageAssets);
	if (keys.length === 0) return;
	const referenced = referencedImageAssets(request, imageAssets);
	for (const reference of keys) {
		if (Object.hasOwn(referenced, reference)) continue;
		throw new AIError.ValidationError(
			`Native judgment backend ${label}: image asset ${JSON.stringify(reference)} is not referenced in state, instructions, or criteria`,
		);
	}
}

/** `TYPESAFE_BASE_URL` when set, else the public API root; trailing slashes stripped. */
export function typesafeBaseUrl(): string {
	return ($env.TYPESAFE_BASE_URL?.trim() || TYPESAFE_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

/** `TYPESAFE_DEFAULT_MODEL` when set, else {@link TYPESAFE_DEFAULT_MODEL}. */
export function typesafeModel(): string {
	return $env.TYPESAFE_DEFAULT_MODEL?.trim() || TYPESAFE_DEFAULT_MODEL;
}

/** Credential and transport overrides for a judge; see {@link createNativeJudge}. */
export interface NativeJudgeConnection {
	apiKey: ApiKey;
	/** Static headers attached to judgment requests (e.g. proxy routing, gateway auth). */
	headers?: Record<string, string>;
	fetch?: FetchImpl;
	/** Permit or disable provider-native out-of-band uploads (e.g. Gemini Files API). Defaults to true when supported. */
	allowUpload?: boolean;
	uploadTimeoutMs?: number;
	processingTimeoutMs?: number;
	pollIntervalMs?: number;
	maxConcurrentUploads?: number;
}

export interface NativeJudgeOptions extends NativeJudgeConnection {
	/** Wire dialect; defaults to TypeSafe's own API. */
	api?: JudgmentApi;
	/** Catalog provider reported on results; defaults to {@link TYPESAFE_PROVIDER}. */
	provider?: string;
	/** Defaults to {@link typesafeBaseUrl}. */
	baseUrl?: string;
	/** Path between the attempt's base URL and the wire's route (`judgment-base-path`); unset: none. */
	basePath?: string;
	/** Wire model id; defaults to {@link typesafeModel}. */
	model?: string;
	/** Per-attempt timeout; defaults to {@link DEFAULT_TIMEOUT_MS}. */
	timeoutMs?: number;
	/**
	 * Most questions per request the endpoint accepts, a positive integer; larger
	 * requests are split. Unset: no cap.
	 */
	maxQuestions?: number;
	/**
	 * Whether images are enabled for this judge. `false` disables image input; `true` enables
	 * dialects that require explicit opt-in but cannot enable a wire without image support.
	 */
	supportsImages?: boolean;
	/** Catalog-selected image bounds, applied in addition to the wire's transport constraints. */
	imageInput?: JudgmentImageInput;
	/** Explicit resolved capabilities (overrides individual wire/image flags when supplied). */
	capabilities?: JudgmentCapabilities;
	/** Fields merged over every encoded request body (e.g. OpenRouter `provider` routing preferences). */
	extraBody?: Record<string, unknown>;
	/** Route through the auth-gateway's `/v1/systemone` wire (`transport: "pi-native"`). */
	usePiNativeGateway?: boolean;
}

/** Per-call options for {@link NativeJudge.judge}. */
export interface NativeJudgeCallOptions extends JudgeOptions {
	/** Assets keyed by their existing references; wires without asset transport reject them. */
	imageAssets?: JudgmentImageAssets;
	/** Gateway System One ingress flag allowing wire-encoded box questions without a local `image` index. */
	allowWireOmittedImageIndex?: boolean;
	/**
	 * Called before a judgment rejects with usage the provider billed for it: a rejected response's own
	 * usage, or for a split judgment the summed usage of every chunk that answered or was rejected.
	 */
	onPartialUsage?: (usage: Usage) => void;
	/**
	 * Prices one request's unbilled usage (`cost.total` 0) in place, given the route a gateway reported
	 * serving that request with.
	 */
	priceUsage?: (usage: Usage, gatewayRoute: JudgmentGatewayRoute | undefined) => void;
}

/** Non-2xx response from a native judgment API; `code` is the error envelope's `code` or `type`. */
export class JudgmentApiError extends AIError.ProviderHttpError {
	override readonly name = "JudgmentApiError";
}

/**
 * Whether `error` is a gateway's 502 `upstream_credentials_exhausted` (Bifrost: every upstream key for
 * the provider and model failed). Retrying cannot succeed until the gateway's keys change.
 */
export function isGatewayCredentialsExhausted(error: unknown): boolean {
	return (
		error instanceof AIError.ProviderHttpError &&
		error.status === 502 &&
		error.code === "upstream_credentials_exhausted"
	);
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 5_000;
/** Chunks of one split judgment in flight at once, so a split never bursts the endpoint unboundedly. */
const CHUNK_PARALLEL = 4;

/** Server hint wins (capped); otherwise exponential backoff from {@link BACKOFF_BASE_MS}. */
function backoffMs(attempt: number, headers: Headers | undefined): number {
	const hinted = headers === undefined ? undefined : getRetryAfterMsFromHeaders(headers);
	if (hinted !== undefined) return Math.min(hinted, BACKOFF_MAX_MS);
	return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
}

/** Whether `value` is a wire answer of `type`. Answers are trusted past their discriminant, as forwarded verbatim. */
function isAnswerOf(value: unknown, type: Answer["type"]): value is Answer {
	return isRecord(value) && value.type === type;
}

function buildDirectCapabilities(wire: JudgmentWire, options: NativeJudgeOptions): JudgmentCapabilities {
	if (options.capabilities) {
		const maxQuestions = options.maxQuestions ?? options.capabilities.maxQuestions;
		return {
			...options.capabilities,
			...(maxQuestions !== undefined ? { maxQuestions } : {}),
			...(options.allowUpload === false ? { upload: "none" } : {}),
		};
	}
	const wireCaps = wire.capabilities;
	const optedIntoImages = options.supportsImages ?? wire.imagesRequireOptIn !== true;
	const modalities: Partial<Record<JudgmentModality, JudgmentMediaInputBounds>> = {};
	for (const modality of JUDGMENT_MODALITIES) {
		const bounds = wireCaps.modalities[modality];
		if (bounds === undefined) continue;
		if (modality === "image") {
			if (!optedIntoImages) continue;
			modalities.image = options.imageInput ? intersectMediaBounds(bounds, options.imageInput) : bounds;
		} else {
			modalities[modality] = bounds;
		}
	}
	const baseUrl = (options.baseUrl ?? typesafeBaseUrl()).replace(/\/+$/, "");
	let upload: JudgmentUploadMode = options.allowUpload === false ? "none" : (wireCaps.upload ?? "none");
	if (upload === "google-files" && !isOfficialGeminiFilesBaseUrl(baseUrl)) {
		upload = "none";
	}
	return {
		modalities,
		questionTypes: [...wireCaps.questionTypes],
		allowsMediaOnly: Boolean(wireCaps.allowsMediaOnly),
		...(wireCaps.preservesCrossModalityOrder === false && { preservesCrossModalityOrder: false }),
		...(wire.ignoresImageDetail === true && { ignoresImageDetail: true }),
		...(wireCaps.forwardsDocumentFilename === true && { forwardsDocumentFilename: true }),
		...(options.maxQuestions !== undefined && { maxQuestions: options.maxQuestions }),
		...(wireCaps.limits !== undefined && { limits: wireCaps.limits }),
		upload,
		...(wire.supportsImageAssets === true && { assets: "typesafe-image" }),
	};
}

/** Estimate non-payload serialized JSON overhead (state + largest question chunk + media envelopes + extraBody). */
function estimateSerializedOverhead(
	request: CanonicalJudgmentRequest,
	maxQuestions: number | undefined,
	extraBody: Record<string, unknown> | undefined,
): number {
	const stateBytes = request.state === undefined ? 0 : Buffer.byteLength(JSON.stringify(request.state));
	const ids = Object.keys(request.questions);
	let maxChunkQuestionBytes = 0;
	if (maxQuestions === undefined || ids.length <= maxQuestions) {
		maxChunkQuestionBytes = Buffer.byteLength(JSON.stringify(request.questions));
	} else {
		for (let start = 0; start < ids.length; start += maxQuestions) {
			const chunk: Questions = idMap();
			for (const id of ids.slice(start, start + maxQuestions)) chunk[id] = request.questions[id];
			const bytes = Buffer.byteLength(JSON.stringify(chunk));
			if (bytes > maxChunkQuestionBytes) maxChunkQuestionBytes = bytes;
		}
	}
	let mediaEnvelopeBytes = 0;
	for (const item of request.media) {
		// Account for JSON keys, mime_type/type wrapper, optional URI, filename, resolution, and document processing.
		mediaEnvelopeBytes += 48 + Buffer.byteLength(item.mimeType);
		if (item.uri !== undefined) mediaEnvelopeBytes += Buffer.byteLength(item.uri);
		if (item.filename !== undefined) mediaEnvelopeBytes += Buffer.byteLength(item.filename);
		if (item.type === "document" && item.processing !== undefined) {
			mediaEnvelopeBytes += Buffer.byteLength(JSON.stringify(item.processing));
		}
	}
	const extraBytes = extraBody ? Buffer.byteLength(JSON.stringify(extraBody)) : 0;
	return stateBytes + maxChunkQuestionBytes + mediaEnvelopeBytes + extraBytes + 64;
}

/**
 * The route a Bifrost gateway reports serving a request with in place of the model `sent`, or `undefined`.
 */
export function bifrostGatewayRoute(headers: Headers, sent: string): JudgmentGatewayRoute | undefined {
	const requestedModel = headers.get("x-bifrost-routing-info-requested-model");
	const provider = headers.get("x-bifrost-routing-info-provider");
	const model = headers.get("x-bifrost-routing-info-model");
	if (!requestedModel || !provider || !model || model === requestedModel) return undefined;
	const requestedProvider = headers.get("x-bifrost-routing-info-requested-provider");
	if ((requestedProvider ? `${requestedProvider}/${requestedModel}` : requestedModel) !== sent) return undefined;
	return { provider, model };
}

export class NativeJudge implements Judge {
	readonly label: string;
	/** Resolved multimodal, primitive, and upload capabilities. */
	readonly capabilities: JudgmentCapabilities;
	/** Derived convenience flag: true when `capabilities.modalities.image` is present. */
	readonly supportsImages?: boolean;
	readonly api: JudgmentApi;
	readonly provider: string;
	/** Wire model id sent with every request. */
	readonly model: string;
	readonly baseUrl: string;
	readonly #wire: JudgmentWire;
	readonly #basePath: string;
	readonly #apiKey: ApiKey;
	readonly #headers: Record<string, string> | undefined;
	readonly #fetch: FetchImpl;
	readonly #timeoutMs: number;
	readonly #maxQuestions: number | undefined;
	readonly #extraBody: Record<string, unknown> | undefined;
	readonly #uploadTimeoutMs: number | undefined;
	readonly #processingTimeoutMs: number | undefined;
	readonly #pollIntervalMs: number | undefined;
	readonly #maxConcurrentUploads: number | undefined;

	constructor(options: NativeJudgeOptions) {
		this.#apiKey = options.apiKey;
		this.api = options.api ?? TYPESAFE_PROVIDER;
		this.#wire = options.usePiNativeGateway ? piNativeGatewayWire : JUDGMENT_WIRES[this.api];
		this.provider = options.provider ?? TYPESAFE_PROVIDER;
		this.baseUrl = (options.baseUrl ?? typesafeBaseUrl()).replace(/\/+$/, "");
		this.#basePath = options.basePath ?? "";
		this.model = options.model ?? typesafeModel();
		this.#headers = options.headers;
		this.#fetch = options.fetch ?? fetch;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.#extraBody = options.extraBody;
		this.#uploadTimeoutMs = options.uploadTimeoutMs;
		this.#processingTimeoutMs = options.processingTimeoutMs;
		this.#pollIntervalMs = options.pollIntervalMs;
		this.#maxConcurrentUploads = options.maxConcurrentUploads;
		this.capabilities = buildDirectCapabilities(this.#wire, options);
		const resolvedMaxQuestions = this.capabilities.maxQuestions;
		if (resolvedMaxQuestions !== undefined && !(Number.isInteger(resolvedMaxQuestions) && resolvedMaxQuestions > 0)) {
			throw new RangeError(`NativeJudge maxQuestions must be a positive integer, got ${resolvedMaxQuestions}`);
		}
		this.#maxQuestions = resolvedMaxQuestions;
		if (this.capabilities.modalities.image !== undefined) this.supportsImages = true;
		this.label = `${this.provider}/${this.model}`;
	}

	async judge<Q extends Questions>(
		request: JudgmentRequest<Q>,
		options?: NativeJudgeCallOptions,
	): Promise<JudgmentResult<Q>> {
		return this.judgeCanonical(normalizeJudgmentRequest(request), options);
	}

	/** Execute an already normalized {@link CanonicalJudgmentRequest} without re-normalizing attachments. */
	async judgeCanonical<Q extends Questions>(
		canonical: CanonicalJudgmentRequest<Q>,
		options?: NativeJudgeCallOptions,
	): Promise<JudgmentResult<Q>> {
		// The state goes to the wire as is, past the message transforms that redact chat requests.
		let activeRequest = canonical;
		if (canonical.state !== undefined) {
			const redacted = redactSensitiveInObject(canonical.state);
			if (redacted.changed) activeRequest = { ...canonical, state: redacted.result as JudgmentState };
		}
		checkReferencedAssets(this.label, activeRequest, options?.imageAssets);
		checkBoxQuestions(activeRequest, {
			imageAssetCount: Object.keys(options?.imageAssets ?? {}).length,
			allowWireOmittedImageIndex: options?.allowWireOmittedImageIndex,
		});
		const overhead = estimateSerializedOverhead(activeRequest, this.#maxQuestions, this.#extraBody);
		const plan = await planJudgmentRequestAsync(this.label, activeRequest, activeRequest.media, this.capabilities, {
			imageAssets: options?.imageAssets,
			serializedOverheadBytes: overhead,
			backendPrefix: "Native judgment backend",
		});

		const callerSession = options?.mediaSession;
		const ownedSession =
			callerSession === undefined && plan.items.length > 0
				? new JudgmentMediaSession({
						maxConcurrentUploads: this.#maxConcurrentUploads,
						uploadTimeoutMs: this.#uploadTimeoutMs,
						processingTimeoutMs: this.#processingTimeoutMs,
						pollIntervalMs: this.#pollIntervalMs,
					})
				: undefined;
		const session: JudgmentMediaSessionHandle | undefined = callerSession ?? ownedSession;

		const ids = Object.keys(activeRequest.questions);
		const cap = this.#maxQuestions;
		try {
			if (cap !== undefined && ids.length > cap) {
				return await this.#judgeChunked(activeRequest, plan, session, ids, cap, options);
			}
			return await this.#judgeOnce(activeRequest, plan, session, options);
		} finally {
			if (ownedSession) await ownedSession.dispose();
		}
	}

	/** Effective image detail for cache identity after applying this wire's forwarding behavior. */
	effectiveImageDetail(detail: ImageContent["detail"]): ImageContent["detail"] {
		return this.#wire.ignoresImageDetail ? undefined : detail;
	}

	/**
	 * Answer `request` in requests of at most `cap` questions each, {@link CHUNK_PARALLEL} at a time;
	 * answers merge and usage sums. All chunks share `session` so oversized files upload once.
	 */
	async #judgeChunked<Q extends Questions>(
		request: CanonicalJudgmentRequest<Q>,
		plan: JudgmentMediaPlan,
		session: JudgmentMediaSessionHandle | undefined,
		ids: string[],
		cap: number,
		options: NativeJudgeCallOptions | undefined,
	): Promise<JudgmentResult<Q>> {
		const chunks: Questions[] = [];
		for (let start = 0; start < ids.length; start += cap) {
			const questions: Questions = idMap();
			for (const id of ids.slice(start, start + cap)) questions[id] = request.questions[id];
			chunks.push(questions);
		}
		const failed = new AbortController();
		const signal = options?.signal ? AbortSignal.any([options.signal, failed.signal]) : failed.signal;
		const imageAssets = options?.imageAssets;
		const results: JudgmentResult[] = [];
		const rejected: Usage[] = [];
		let next = 0;
		const drain = async (): Promise<void> => {
			while (next < chunks.length && !signal.aborted) {
				const index = next++;
				const chunk: CanonicalJudgmentRequest = { ...request, questions: chunks[index] };
				const chunkAssets = imageAssets === undefined ? undefined : referencedImageAssets(chunk, imageAssets);
				try {
					results[index] = await this.#judgeOnce(chunk, plan, session, {
						signal,
						inferenceTimeoutMs: options?.inferenceTimeoutMs,
						imageAssets: chunkAssets,
						priceUsage: options?.priceUsage,
						onPartialUsage: usage => rejected.push(usage),
					});
				} catch (error) {
					failed.abort(error);
					throw error;
				}
			}
		};
		await Promise.allSettled(Array.from({ length: Math.min(CHUNK_PARALLEL, chunks.length) }, drain));
		const answers: Record<string, Answer> = idMap();
		let settled = 0;
		let input = 0;
		let output = 0;
		let cost = 0;
		for (const result of results) {
			if (result === undefined) continue;
			settled++;
			Object.assign(answers, result.answers);
			input += result.usage.input;
			output += result.usage.output;
			cost += result.usage.cost.total;
		}
		for (const usage of rejected) {
			input += usage.input;
			output += usage.output;
			cost += usage.cost.total;
		}
		if (signal.aborted) {
			if (settled > 0 || rejected.length > 0) options?.onPartialUsage?.(tokenUsage(input, output, cost));
			throw signal.reason;
		}
		const gatewayRoute = results.find(result => result.gatewayRoute !== undefined)?.gatewayRoute;
		return {
			api: this.api,
			provider: this.provider,
			model: results[0].model,
			answers: answers as JudgmentResult<Q>["answers"],
			usage: tokenUsage(input, output, cost),
			...(gatewayRoute === undefined ? {} : { gatewayRoute }),
		};
	}

	async #judgeOnce<Q extends Questions>(
		request: CanonicalJudgmentRequest<Q>,
		plan: JudgmentMediaPlan,
		session: JudgmentMediaSessionHandle | undefined,
		options: NativeJudgeCallOptions | undefined,
	): Promise<JudgmentResult<Q>> {
		const hasImages =
			plan.items.some(entry => entry.item.type === "image") || Object.keys(options?.imageAssets ?? {}).length > 0;
		const requestHeaders = hasImages ? this.#wire.imageHeaders : undefined;
		const signal = options?.signal;
		const maxRequestBytes = this.capabilities.limits?.maxRequestBytes;

		const serializeBody = (prepared: PreparedJudgmentRequest<Q>): string => {
			const encoded = this.#wire.encode(prepared, this.model, options?.imageAssets);
			const serialized = JSON.stringify(this.#extraBody ? { ...encoded, ...this.#extraBody } : encoded);
			if (maxRequestBytes !== undefined) {
				const byteLength = Buffer.byteLength(serialized);
				if (byteLength > maxRequestBytes) {
					throw new AIError.ValidationError(
						`Native judgment backend ${this.label} serialized request (${byteLength} bytes) exceeds ${maxRequestBytes} byte limit`,
					);
				}
			}
			return serialized;
		};

		// When no credential-bound upload is required, prepare inline/URI media once before auth attempts.
		let staticPrepared: PreparedJudgmentRequest<Q> | undefined;
		let staticBody: string | undefined;
		if (!plan.requiresUpload) {
			const preparedMedia =
				plan.items.length > 0 && session
					? await session.prepare(plan, {
							uploadMode: "none",
							baseUrl: this.baseUrl,
							apiKey: "",
							fetch: this.#fetch,
							signal,
						})
					: [];
			staticPrepared = { state: request.state, questions: request.questions, media: preparedMedia };
			staticBody = serializeBody(staticPrepared);
		}

		let lastPrepared: PreparedJudgmentRequest<Q> = staticPrepared ?? {
			state: request.state,
			questions: request.questions,
			media: [],
		};

		const { payload, headers } = await withAuth(
			this.#apiKey,
			async key => {
				const endpoint = this.#endpoint(key);
				let body = staticBody;
				if (body === undefined) {
					const preparedMedia = await session!.prepare(plan, {
						uploadMode: this.capabilities.upload,
						baseUrl: `${endpoint.baseUrl}${this.#basePath}`,
						apiKey: endpoint.key,
						fetch: this.#fetch,
						signal,
					});
					lastPrepared = { state: request.state, questions: request.questions, media: preparedMedia };
					body = serializeBody(lastPrepared);
				}
				const inferenceSignal =
					options?.inferenceTimeoutMs !== undefined
						? signal
							? AbortSignal.any([signal, AbortSignal.timeout(options.inferenceTimeoutMs)])
							: AbortSignal.timeout(options.inferenceTimeoutMs)
						: signal;
				return this.#attempt(body, endpoint, inferenceSignal, requestHeaders);
			},
			{ signal },
		);

		const decoded = this.#wire.decode(payload, lastPrepared);
		if (!decoded) {
			throw new AIError.ProviderResponseError(`${this.label} returned a malformed judgment response`, {
				provider: this.provider,
				kind: "envelope",
			});
		}
		const gatewayRoute = bifrostGatewayRoute(headers, this.model);
		const usage = decoded.usage;
		const reject = (message: string, kind: "content-blocked" | "envelope") => {
			if (usage.totalTokens > 0 || usage.cost.total > 0) {
				if (usage.cost.total === 0) options?.priceUsage?.(usage, gatewayRoute);
				options?.onPartialUsage?.(usage);
			}
			return new AIError.ProviderResponseError(message, { provider: this.provider, kind });
		};
		const answers: Record<string, Answer> = idMap();
		for (const id in request.questions) {
			const type = request.questions[id].type;
			if (decoded.refused.includes(id)) {
				throw reject(`${this.label} refused to answer question "${id}"`, "content-blocked");
			}
			const answer = decoded.answers[id];
			if (!isAnswerOf(answer, type)) {
				throw reject(`${this.label} response is missing a "${type}" answer for question "${id}"`, "envelope");
			}
			if (answer.type === "noul" && !(typeof answer.noul === "number" && answer.noul >= 0 && answer.noul <= 1)) {
				throw reject(
					`${this.label} response has an out-of-range "noul" answer for question "${id}": ${answer.noul}`,
					"envelope",
				);
			}
			answers[id] = answer;
		}
		if (usage.cost.total === 0) options?.priceUsage?.(usage, gatewayRoute);
		return {
			api: this.api,
			provider: this.provider,
			model: decoded.model ?? this.model,
			answers: answers as JudgmentResult<Q>["answers"],
			usage,
			...(gatewayRoute === undefined ? {} : { gatewayRoute }),
		};
	}

	#endpoint(key: string): { baseUrl: string; key: string } {
		if (this.provider !== "github-copilot") return { baseUrl: this.baseUrl, key };
		return {
			baseUrl: resolveGitHubCopilotBaseUrl(this.baseUrl, key) ?? this.baseUrl,
			key: parseGitHubCopilotApiKey(key).accessToken,
		};
	}

	async #attempt(
		body: string,
		endpoint: { baseUrl: string; key: string },
		signal: AbortSignal | undefined,
		requestHeaders: Readonly<Record<string, string>> | undefined,
	): Promise<{ payload: unknown; headers: Headers }> {
		const target = this.#wire.target(`${endpoint.baseUrl}${this.#basePath}`, this.model, endpoint.key);
		const headers: Record<string, string> = {
			...this.#headers,
			...requestHeaders,
			...(target.tokenHeader === undefined
				? { Authorization: `Bearer ${target.token}` }
				: { [target.tokenHeader]: target.token }),
			Accept: "application/json",
			"Content-Type": "application/json",
		};
		if (this.provider === "github-copilot") applyCopilotIdentity(headers, requestHeaders);
		for (let attempt = 0; ; attempt++) {
			signal?.throwIfAborted();
			const timeout = AbortSignal.timeout(this.#timeoutMs);
			let response: Response;
			try {
				response = await this.#fetch(
					target.url,
					withInferenceUserAgent(target.url, {
						method: "POST",
						headers,
						body,
						signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
					}),
				);
			} catch (error) {
				if (signal?.aborted || attempt + 1 >= MAX_ATTEMPTS) throw error;
				await Bun.sleep(backoffMs(attempt, undefined));
				continue;
			}
			if (response.ok) return { payload: await response.json(), headers: response.headers };
			const text = await response.text();
			const error = new JudgmentApiError(`${this.label} API error (${response.status}): ${text}`, response.status, {
				headers: response.headers,
				code: AIError.OpenAIHttpError.parseEnvelope(tryParseJson(text), text).code,
			});
			const transient =
				(response.status === 408 || response.status === 429 || response.status >= 500) &&
				!isGatewayCredentialsExhausted(error);
			if (!transient || attempt + 1 >= MAX_ATTEMPTS) throw error;
			await Bun.sleep(backoffMs(attempt, response.headers));
		}
	}
}

function applyCopilotIdentity(
	headers: Record<string, string>,
	requestHeaders: Readonly<Record<string, string>> | undefined,
): void {
	const identity = resolveCopilotRequestIdentity(requestHeaders);
	if (identity === undefined) return;
	for (const name of Object.keys(headers)) {
		if (name.toLowerCase() === "copilot-integration-id") delete headers[name];
	}
	headers["Copilot-Integration-Id"] = identity;
}

/**
 * The {@link NativeJudge} for a catalog judge model, wiring its API dialect, resolved multimodal
 * capabilities, question cap, and OpenRouter Decisions routing controls.
 */
export function createNativeJudge(model: Model, connection: NativeJudgeConnection): NativeJudge {
	if (!isJudgmentApi(model.api)) {
		throw new AIError.ConfigurationError(`${model.provider}/${model.id} does not answer native judgments`);
	}
	const isPiNativeGateway = model.transport === "pi-native";
	const capabilities = resolveNativeJudgmentCapabilities(model, {
		allowUpload: isPiNativeGateway ? false : connection.allowUpload,
	});
	return new NativeJudge({
		...connection,
		api: model.api,
		provider: model.provider,
		model: isPiNativeGateway ? `${model.provider}/${model.id}` : (model.requestModelId ?? model.id),
		baseUrl: model.baseUrl,
		basePath: isPiNativeGateway ? "" : resolveJudgmentBasePath(model),
		maxQuestions: resolveJudgmentQuestionsMax(model),
		supportsImages: capabilities?.modalities.image !== undefined,
		imageInput: resolveJudgmentImageInput(model),
		capabilities,
		extraBody: isPiNativeGateway ? undefined : openRouterDecisionsBody(model),
		usePiNativeGateway: isPiNativeGateway,
	});
}

function openRouterDecisionsBody(model: Model): Record<string, unknown> | undefined {
	const config = model.compatConfig;
	if (model.api !== "openrouter-decisions" || !config) return undefined;
	const routing = "openRouterRouting" in config ? config.openRouterRouting : undefined;
	const extraBody = "extraBody" in config ? config.extraBody : undefined;
	if (!routing && !extraBody) return undefined;
	return { ...(routing && { provider: routing }), ...extraBody };
}

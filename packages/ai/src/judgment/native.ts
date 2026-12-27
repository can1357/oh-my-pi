/**
 * Native judgment client: the {@link Judge} backend for catalog models whose
 * API answers typed questions directly ({@link isJudgmentApi}).
 *
 * Each judgment API is one wire dialect: TypeSafe's System One route
 * (`POST /v1/systemone`), OpenRouter Decisions (`POST /api/alpha/decisions`,
 * same body), Cloudflare Workers AI (`POST /ai/run/{model}`, same body plus
 * top-level data URL images; `systemone.ts`), SubQ Snap
 * (`POST /v1/systemone`, same body plus `{ mediaType, base64 }` images),
 * Ollama (`POST /v1/systemone`, same body plus bare base64 images),
 * OpenAI Decisions (`POST /v1/decisions`, translated both ways;
 * `openai-decisions.ts`), and Gemini Decisions (`POST /v1beta/decisions`,
 * positional question keys and an `x-goog-api-key` credential;
 * `google-decisions.ts`).
 * Credentials flow through {@link withAuth}, so a stored key rotates on
 * 401/403 exactly like chat providers; transient 429/5xx responses retry with
 * bounded, `retry-after`-aware backoff, except a gateway's 502 that
 * {@link isGatewayCredentialsExhausted}. Endpoints that cap the questions per
 * request (the catalog's `judgment-questions-max`, e.g. OpenJEV at 16) get
 * oversized requests split into chunks under `maxQuestions`, at most
 * {@link CHUNK_PARALLEL} in flight at once.
 *
 * Environment (mirrors the official TypeSafe SDK, for judges built without an
 * explicit model): `TYPESAFE_API_KEY` is resolved by the auth registry
 * (`rules/auth/typesafe.kdl`), `TYPESAFE_BASE_URL` overrides the API root,
 * `TYPESAFE_DEFAULT_MODEL` the model.
 */
import {
	type JudgmentImageInput,
	judgmentImagePatches,
	resolveJudgmentImageInput,
} from "@oh-my-pi/pi-catalog/compat/judgment-images";
import { resolveJudgmentBasePath, resolveJudgmentQuestionsMax } from "@oh-my-pi/pi-catalog/compat/judgment-questions";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { TYPESAFE_DEFAULT_BASE_URL } from "@oh-my-pi/pi-catalog/discovery";
import type { Api, FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { parseGitHubCopilotApiKey } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { $env, isRecord, parseImageMetadata, tryParseJson } from "@oh-my-pi/pi-utils";
import { type ApiKey, withAuth } from "../auth-retry";
import * as AIError from "../error";
import { validateImageInput } from "../images/shared";
import { resolveCopilotRequestIdentity, resolveGitHubCopilotBaseUrl } from "../providers/github-copilot-headers";
import { withInferenceUserAgent } from "../providers/inference-headers";
import { redactSensitiveInObject } from "../providers/transform-messages";
import type { ImageContent, Model, Usage } from "../types";
import { getRetryAfterMsFromHeaders } from "../utils/retry-after";
import { googleDecisionsWire } from "./google-decisions";
import { openaiDecisionsWire } from "./openai-decisions";
import {
	liquidWire,
	naceWire,
	ollamaWire,
	openrouterDecisionsWire,
	referencedImageAssets,
	subqWire,
	stencilSystemOneWire,
	typesafeWire,
	workersAiWire,
} from "./systemone";
import {
	type Answer,
	idMap,
	type Judge,
	type JudgeOptions,
	type JudgmentGatewayRoute,
	type JudgmentRequest,
	type JudgmentResult,
	type JudgmentState,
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

/** A judgment API as a user picks it: its display label, the path it appends, and help for its endpoint root. */
export interface JudgmentProtocol {
	api: JudgmentApi;
	label: string;
	path: string;
	rootHelp?: string;
}

/** Every judgment API, in {@link JUDGMENT_WIRES} order; adding a wire there is all it takes to list it. */
export const JUDGMENT_PROTOCOLS: readonly JudgmentProtocol[] = (Object.keys(JUDGMENT_WIRES) as JudgmentApi[]).map(api =>
	judgmentProtocol(api),
);

/** Request path each judgment API appends to its `baseUrl`; `{model}` stands for the wire model id. */
export const JUDGMENT_API_PATHS = Object.fromEntries(
	JUDGMENT_PROTOCOLS.map(protocol => [protocol.api, protocol.path]),
) as Readonly<Record<JudgmentApi, string>>;

/** The protocol entry for one judgment API. */
export function judgmentProtocol(api: JudgmentApi): JudgmentProtocol {
	const { label, path, rootHelp } = JUDGMENT_WIRES[api];
	return rootHelp === undefined ? { api, label, path } : { api, label, path, rootHelp };
}

/** The judgment APIs the catalog seeds `provider` with, in seed order. */
export function catalogJudgmentApis(provider: string): JudgmentApi[] {
	const apis = new Set<JudgmentApi>();
	for (const row of seedModels(provider)) if (isJudgmentApi(row.api)) apis.add(row.api);
	return [...apis];
}

/** A default endpoint root for a native judge, and where it came from. */
export interface NativeJudgeRootDefault {
	baseUrl: string;
	/** `model`: the model's own route; `catalog`: the provider's catalog seed; `chat`: the provider's chat root. */
	source: "model" | "catalog" | "chat";
	/** For `chat`, the model whose `baseUrl` supplied the root. */
	from?: Model;
}

/**
 * The endpoint root to propose for `api` under `provider`: the model's own root when it already speaks `api`,
 * else the catalog's seed root for that provider and protocol, else (for protocols on an OpenAI-compatible
 * root) the `baseUrl` of one of the provider's OpenAI-compatible chat models (`model` first, then `models`).
 * Only roots {@link validateNativeJudgeEndpointRoot} accepts are proposed.
 */
export function nativeJudgeRootDefault(
	api: JudgmentApi,
	provider: string,
	models: readonly Model[],
	model?: Model,
): NativeJudgeRootDefault | undefined {
	const valid = (baseUrl: string | undefined): string | undefined => {
		if (!baseUrl) return undefined;
		try {
			return validateNativeJudgeEndpointRoot(api, baseUrl);
		} catch {
			return undefined;
		}
	};
	if (model?.api === api) {
		const baseUrl = valid(model.baseUrl);
		if (baseUrl) return { baseUrl, source: "model" };
	}
	for (const row of seedModels(provider)) {
		const baseUrl = row.api === api ? valid(row.baseUrl) : undefined;
		if (baseUrl) return { baseUrl, source: "catalog" };
	}
	if (!JUDGMENT_WIRES[api].chatRoot) return undefined;
	for (const candidate of model ? [model, ...models] : models) {
		if (candidate.provider !== provider) continue;
		if (candidate.api !== "openai-completions" && candidate.api !== "openai-responses") continue;
		const baseUrl = valid(candidate.baseUrl);
		if (baseUrl) return { baseUrl, source: "chat", from: candidate };
	}
	return undefined;
}

/** A native judge model declaration: the exact provider/model id and the endpoint its API posts to. */
export interface NativeJudgeRouteDraft {
	provider: string;
	id: string;
	api: JudgmentApi;
	baseUrl: string;
}

/** Provider ids that would shadow object prototype keys or selector keywords. */
const RESERVED_PROVIDER_IDS: Record<string, boolean> = {
	default: true,
	inherit: true,
	prototype: true,
	constructor: true,
	tostring: true,
	tolocalestring: true,
	valueof: true,
	hasownproperty: true,
	isprototypeof: true,
	propertyisenumerable: true,
};

/**
 * Validate a provider namespace for a new native judge declaration: canonical lowercase, not reserved, and not a
 * case variant of an `existing` provider (which would split one provider's credentials across two namespaces).
 * @returns the trimmed id.
 * @throws {Error} naming the problem.
 */
export function validateNativeJudgeProviderId(provider: string, existing: Iterable<string> = []): string {
	const id = provider.trim();
	if (!/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/.test(id)) {
		throw new Error(
			"Use a lowercase provider ID starting with a letter, with letters, digits, and single hyphens or underscores.",
		);
	}
	if (Object.hasOwn(RESERVED_PROVIDER_IDS, id)) throw new Error("That provider ID is reserved.");
	for (const other of existing) {
		if (other !== id && other.toLowerCase() === id) {
			throw new Error(`The provider ID differs from the existing provider "${other}" only by capitalization.`);
		}
	}
	return id;
}

/**
 * Validate the `baseUrl` of a native judge: an HTTP(S) root without credentials, query or fragment, to which
 * {@link JUDGMENT_API_PATHS} appends the operation. Workers AI roots may keep the `<account>` placeholder.
 * @returns the trimmed root without trailing slashes.
 * @throws {Error} naming the problem.
 */
export function validateNativeJudgeEndpointRoot(api: JudgmentApi, baseUrl: string): string {
	if (!isJudgmentApi(api)) throw new Error("Select a supported native judgment protocol.");
	const endpoint = baseUrl.trim().replace(/\/+$/, "");
	let parsed: URL;
	try {
		parsed = new URL(endpoint);
	} catch {
		throw new Error("Enter an absolute HTTP or HTTPS endpoint root.");
	}
	if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
		throw new Error("The endpoint root must use HTTP or HTTPS.");
	}
	if (parsed.username || parsed.password || endpoint.includes("?") || endpoint.includes("#")) {
		throw new Error("The endpoint root must not contain credentials, a query, or a fragment.");
	}
	const pathname = parsed.pathname.replace(/\/+$/, "");
	const templated = api === "workers-ai-systemone" ? pathname.replaceAll("%3Caccount%3E", "") : pathname;
	if (/%3C|%3E|[{}]|%7B|%7D/i.test(templated) || /\s/.test(endpoint)) {
		throw new Error("Enter an endpoint root, not a templated URL.");
	}
	if (
		/\/(?:systemone|decisions)$/i.test(pathname) ||
		(api === "workers-ai-systemone" && /\/ai\/run\/./i.test(pathname))
	) {
		throw new Error(`Enter the endpoint root; ${api} appends ${JUDGMENT_API_PATHS[api]} itself.`);
	}
	return endpoint;
}

/** Whether both the native protocol and catalog model support image input. */
export function nativeJudgmentSupportsImages(model: Model): boolean {
	return isJudgmentApi(model.api) && JUDGMENT_WIRES[model.api].images !== undefined && model.input.includes("image");
}

/** Whether `model`'s native judgment takes images and its wire forwards box questions. The model itself may still refuse them (Box needs Jev 1.14+). */
export function nativeJudgmentSupportsBoxes(model: Model): boolean {
	return nativeJudgmentSupportsImages(model) && isJudgmentApi(model.api) && JUDGMENT_WIRES[model.api].boxes === true;
}

/**
 * Every image bound `model`'s native judgment enforces: its wire's transport limits tightened by the
 * catalog's model bounds. `undefined` when it takes no images. Native APIs reject images outside these
 * rather than resizing them, so callers size images to them first.
 */
export function nativeJudgmentImageBounds(model: Model): JudgmentImageInput | undefined {
	if (!isJudgmentApi(model.api) || !model.input.includes("image")) return undefined;
	const wire = JUDGMENT_WIRES[model.api].images;
	if (wire === undefined) return undefined;
	const catalog = resolveJudgmentImageInput(model);
	return catalog === undefined ? wire : intersectImageInput(wire, catalog);
}

/** Whether `model`'s native judgment API takes these exact images: image support within every {@link nativeJudgmentImageBounds}. */
export function nativeJudgmentAcceptsImages(model: Model, images: readonly ImageContent[]): boolean {
	const bounds = nativeJudgmentImageBounds(model);
	return bounds !== undefined && judgmentImagesWithin(images, bounds);
}

/** Whether `images` fall within every cap and floor of `bounds`. */
export function judgmentImagesWithin(images: readonly ImageContent[], bounds: JudgmentImageInput): boolean {
	return imageLimitViolation(images, bounds) === undefined;
}

/** The bounds both `a` and `b` allow: shared MIME types, the lower of each cap, the higher of each floor. */
function intersectImageInput(a: JudgmentImageInput, b: JudgmentImageInput): JudgmentImageInput {
	const bounds: JudgmentImageInput = {};
	const mimeTypes =
		a.mimeTypes && b.mimeTypes
			? a.mimeTypes.filter(type => b.mimeTypes?.includes(type))
			: (a.mimeTypes ?? b.mimeTypes);
	if (mimeTypes !== undefined) bounds.mimeTypes = mimeTypes;
	for (const cap of ["maxCount", "maxBytes", "maxTotalBytes", "maxPixels", "maxSide", "maxTotalPatches"] as const) {
		const limit = a[cap] === undefined ? b[cap] : b[cap] === undefined ? a[cap] : Math.min(a[cap], b[cap]);
		if (limit !== undefined) bounds[cap] = limit;
	}
	for (const floor of ["minPixels", "minSide"] as const) {
		const limit =
			a[floor] === undefined ? b[floor] : b[floor] === undefined ? a[floor] : Math.max(a[floor], b[floor]);
		if (limit !== undefined) bounds[floor] = limit;
	}
	return bounds;
}

/**
 * Reject images that `model`'s native judgment API cannot take — no image support, an unsupported or
 * unreferenced asset, or a transport or catalog bound exceeded — before any credential or upstream work.
 * @throws {AIError.ValidationError} naming the reason.
 */
export function checkNativeJudgmentImages(
	model: Model,
	request: JudgmentRequest,
	imageAssets?: JudgmentImageAssets,
): void {
	const label = `${model.provider}/${model.id}`;
	if (isJudgmentApi(model.api)) {
		checkJudgmentImages(
			label,
			JUDGMENT_WIRES[model.api],
			model.input.includes("image"),
			request,
			imageAssets,
			resolveJudgmentImageInput(model),
		);
	} else if ((request.images?.length ?? 0) > 0 || Object.keys(imageAssets ?? {}).length > 0) {
		throw new AIError.ValidationError(`Native judgment backend ${label} does not support image inputs`);
	}
}

/**
 * Reject box questions whose `image` is not an index into `request.images`: nothing would say which
 * image their edges measure.
 * @throws {AIError.ValidationError} naming the question.
 */
export function checkBoxQuestions(request: JudgmentRequest): void {
	const count = request.images?.length ?? 0;
	for (const id in request.questions) {
		const question = request.questions[id];
		if (question.type !== "box") continue;
		if (Number.isInteger(question.image) && question.image >= 0 && question.image < count) continue;
		throw new AIError.ValidationError(
			`judgment: box question "${id}" names image ${question.image}, but the request has ${count} images`,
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
	/** Per-attempt timeout; defaults to {@link DEFAULT_TIMEOUT_MS}. */
	timeoutMs?: number;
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
	/** Fields merged over every encoded request body (e.g. OpenRouter `provider` routing preferences). */
	extraBody?: Record<string, unknown>;
}

/** Per-call options for {@link NativeJudge.judge}. */
export interface NativeJudgeCallOptions extends JudgeOptions {
	/** Assets keyed by their existing references; wires without asset transport reject them. */
	imageAssets?: JudgmentImageAssets;
	/**
	 * Called before a judgment rejects with usage the provider billed for it: a rejected response's own
	 * usage, or for a split judgment the summed usage of every chunk that answered or was rejected, as
	 * their answers are discarded with the failure. Not called when no response reported usage.
	 */
	onPartialUsage?: (usage: Usage) => void;
	/**
	 * Prices one request's unbilled usage (`cost.total` 0) in place, given the route a gateway reported
	 * serving that request with. A split judgment calls it once per chunk before summing usage, so each
	 * chunk is priced at the model that actually served it.
	 */
	priceUsage?: (usage: Usage, gatewayRoute: JudgmentGatewayRoute | undefined) => void;
}

/**
 * Non-2xx response from a native judgment API. `code` is the error envelope's `code` or `type`, else the body's
 * top-level `type` (as Bifrost sends); `detail` is the envelope's message, else the body text.
 */
export class JudgmentApiError extends AIError.ProviderHttpError {
	override readonly name = "JudgmentApiError";
	readonly detail: string | undefined;

	constructor(message: string, status: number, options?: AIError.ProviderHttpErrorOptions & { detail?: string }) {
		super(message, status, options);
		this.detail = options?.detail;
	}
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

/** The first documented cap `images` exceed, phrased to follow the backend label; `undefined` when within every cap. */
function imageLimitViolation(images: readonly ImageContent[], limits: JudgmentImageInput): string | undefined {
	if (limits.maxCount !== undefined && images.length > limits.maxCount) {
		return `accepts at most ${limits.maxCount} images, got ${images.length}`;
	}
	let totalBytes = 0;
	let totalPatches = 0;
	const { minPixels, maxPixels, minSide, maxSide, maxTotalPatches } = limits;
	const checkDimensions =
		minPixels !== undefined ||
		maxPixels !== undefined ||
		minSide !== undefined ||
		maxSide !== undefined ||
		maxTotalPatches !== undefined;
	const needsBytes = limits.maxBytes !== undefined || limits.maxTotalBytes !== undefined;
	for (const [index, image] of images.entries()) {
		const mimeType = image.mimeType.toLowerCase();
		if (limits.mimeTypes && !limits.mimeTypes.includes(mimeType)) {
			return `does not accept ${mimeType} images (images[${index}]); use ${limits.mimeTypes.join(", ")}`;
		}
		if (!needsBytes && !checkDimensions) continue;
		const bytes = Buffer.from(image.data, "base64");
		totalBytes += bytes.length;
		if (limits.maxBytes !== undefined && bytes.length > limits.maxBytes) {
			return `accepts images up to ${limits.maxBytes} bytes; images[${index}] is ${bytes.length} bytes`;
		}
		if (!checkDimensions) continue;
		const metadata = parseImageMetadata(bytes);
		if (!metadata?.width || !metadata.height) continue;
		const { width, height } = metadata;
		totalPatches += judgmentImagePatches(width, height);
		const size = `images[${index}] is ${width}x${height}`;
		if (maxPixels !== undefined && width * height > maxPixels)
			return `accepts images up to ${maxPixels} pixels; ${size}`;
		if (minPixels !== undefined && width * height < minPixels) {
			return `accepts images of at least ${minPixels} pixels; ${size}`;
		}
		if (maxSide !== undefined && Math.max(width, height) > maxSide) {
			return `accepts images up to ${maxSide} pixels per side; ${size}`;
		}
		if (minSide !== undefined && Math.min(width, height) < minSide) {
			return `accepts images of at least ${minSide} pixels per side; ${size}`;
		}
	}
	if (limits.maxTotalBytes !== undefined && totalBytes > limits.maxTotalBytes) {
		return `accepts at most ${limits.maxTotalBytes} image bytes per request, got ${totalBytes}`;
	}
	if (maxTotalPatches !== undefined && totalPatches > maxTotalPatches) {
		return `accepts at most ${maxTotalPatches} 32x32 image patches per request, got ${totalPatches}`;
	}
	return undefined;
}

/**
 * Reject images `wire` would refuse: assets on a wire without asset transport, images when they are
 * disabled, an asset `request` never references (TypeSafe refuses those), malformed data, or a
 * documented cap exceeded.
 * @throws {AIError.ValidationError} naming the first problem.
 */
function checkJudgmentImages(
	label: string,
	wire: JudgmentWire,
	imagesEnabled: boolean,
	request: JudgmentRequest,
	imageAssets: JudgmentImageAssets | undefined,
	modelImageInput?: JudgmentImageInput,
): void {
	const assets = Object.values(imageAssets ?? {});
	if (assets.length > 0 && wire.supportsImageAssets !== true) {
		throw new AIError.ValidationError(`Native judgment backend ${label} does not support image assets`);
	}
	const images = [...(request.images ?? []), ...assets];
	if (images.length === 0) return;
	if (!imagesEnabled || wire.images === undefined) {
		throw new AIError.ValidationError(`Native judgment backend ${label} does not support image inputs`);
	}
	if (imageAssets !== undefined && assets.length > 0) {
		const referenced = referencedImageAssets(request, imageAssets);
		for (const reference in imageAssets) {
			if (Object.hasOwn(referenced, reference)) continue;
			throw new AIError.ValidationError(
				`Native judgment backend ${label}: image asset ${JSON.stringify(reference)} is not referenced in state, instructions, or criteria`,
			);
		}
	}
	for (const image of images) validateImageInput(image);
	for (const limits of [wire.images, modelImageInput]) {
		if (limits === undefined) continue;
		const violation = imageLimitViolation(images, limits);
		if (violation !== undefined) throw new AIError.ValidationError(`Native judgment backend ${label} ${violation}`);
	}
}

/**
 * The route a Bifrost gateway reports serving a request with in place of the model `sent`, or `undefined`.
 *
 * Bifrost writes `x-bifrost-routing-info-requested-provider`/`-requested-model` from what the caller sent
 * (the provider is empty for a bare model) and `x-bifrost-routing-info-provider`/`-model` from the attempt
 * that answered. Only a different model is a route: a bare id Bifrost merely resolved to a provider, or a
 * fallback to the same model on another provider, is not. Headers that do not echo `sent` are ignored.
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
	/** True when the selected native wire and model or direct-call option permit image input. */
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
	readonly #imageInput: JudgmentImageInput | undefined;
	readonly #extraBody: Record<string, unknown> | undefined;

	constructor(options: NativeJudgeOptions) {
		this.#apiKey = options.apiKey;
		this.api = options.api ?? TYPESAFE_PROVIDER;
		this.#wire = JUDGMENT_WIRES[this.api];
		this.provider = options.provider ?? TYPESAFE_PROVIDER;
		this.baseUrl = (options.baseUrl ?? typesafeBaseUrl()).replace(/\/+$/, "");
		this.#basePath = options.basePath ?? "";
		this.model = options.model ?? typesafeModel();
		this.#headers = options.headers;
		this.#fetch = options.fetch ?? fetch;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		if (options.maxQuestions !== undefined && !(Number.isInteger(options.maxQuestions) && options.maxQuestions > 0)) {
			throw new RangeError(`NativeJudge maxQuestions must be a positive integer, got ${options.maxQuestions}`);
		}
		this.#maxQuestions = options.maxQuestions;
		this.#imageInput = options.imageInput;
		this.#extraBody = options.extraBody;
		const optedIntoImages = options.supportsImages ?? this.#wire.imagesRequireOptIn !== true;
		if (this.#wire.images !== undefined && optedIntoImages) this.supportsImages = true;
		this.label = `${this.provider}/${this.model}`;
	}

	async judge<Q extends Questions>(
		request: JudgmentRequest<Q>,
		options?: NativeJudgeCallOptions,
	): Promise<JudgmentResult<Q>> {
		// The state goes to the wire as is, past the message transforms that redact chat requests.
		const redacted = redactSensitiveInObject(request.state);
		if (redacted.changed) request = { ...request, state: redacted.result as JudgmentState };
		checkJudgmentImages(
			this.label,
			this.#wire,
			this.supportsImages === true,
			request,
			options?.imageAssets,
			this.#imageInput,
		);
		checkBoxQuestions(request);
		if (this.#wire.boxes !== true) {
			for (const id in request.questions) {
				if (request.questions[id].type !== "box") continue;
				throw new AIError.ValidationError(`Native judgment backend ${this.label} does not answer box questions`);
			}
		}
		const ids = Object.keys(request.questions);
		const cap = this.#maxQuestions;
		if (cap !== undefined && ids.length > cap) return this.#judgeChunked(request, ids, cap, options);
		return this.#judgeOnce(request, options);
	}

	/** Effective image detail for cache identity after applying this wire's forwarding behavior. */
	effectiveImageDetail(detail: ImageContent["detail"]): ImageContent["detail"] {
		return this.#wire.ignoresImageDetail ? undefined : detail;
	}

	/**
	 * Answer `request` in requests of at most `cap` questions each, {@link CHUNK_PARALLEL} at a time;
	 * answers merge and usage sums. The first failing chunk aborts its in-flight siblings and stops
	 * dispatch, so a doomed judgment stops spending; once every chunk settles, the usage of those that
	 * answered or were rejected goes to `onPartialUsage` before the judgment rejects.
	 */
	async #judgeChunked<Q extends Questions>(
		request: JudgmentRequest<Q>,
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
				const chunk = { ...request, questions: chunks[index] };
				// TypeSafe refuses unreferenced assets: a chunk carries only those its own questions or the state use.
				const chunkAssets = imageAssets === undefined ? undefined : referencedImageAssets(chunk, imageAssets);
				try {
					results[index] = await this.#judgeOnce(chunk, {
						signal,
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
		// Settle every worker, not just the first failure, so no sibling's billed result goes uncounted.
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
		// Every chunk failure aborts `failed`, so `signal` carries the first failure or the caller's abort.
		if (signal.aborted) {
			if (settled > 0 || rejected.length > 0) options?.onPartialUsage?.(tokenUsage(input, output, cost));
			throw signal.reason;
		}
		// Chunks are routed independently and priced at their own routes; any route marks the judgment as routed.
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
		request: JudgmentRequest<Q>,
		options: NativeJudgeCallOptions | undefined,
	): Promise<JudgmentResult<Q>> {
		const encoded = this.#wire.encode(request, this.model, options?.imageAssets);
		const body = JSON.stringify(this.#extraBody ? { ...encoded, ...this.#extraBody } : encoded);
		const hasImages = (request.images?.length ?? 0) > 0 || Object.keys(options?.imageAssets ?? {}).length > 0;
		const requestHeaders = hasImages ? this.#wire.imageHeaders : undefined;
		const signal = options?.signal;
		const { payload, headers } = await withAuth(
			this.#apiKey,
			key => this.#attempt(body, key, signal, requestHeaders),
			{ signal },
		);
		const decoded = this.#wire.decode(payload, request);
		if (!decoded) {
			throw new AIError.ProviderResponseError(`${this.label} returned a malformed judgment response`, {
				provider: this.provider,
				kind: "envelope",
			});
		}
		const gatewayRoute = bifrostGatewayRoute(headers, this.model);
		const usage = decoded.usage;
		// A rejected response was still billed: report its usage before throwing.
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
			// Wires forward `noul` verbatim; a value outside [0, 1] (NaN included) must not be cached as an answer.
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
			// Each id was checked against its question's type above.
			answers: answers as JudgmentResult<Q>["answers"],
			usage,
			...(gatewayRoute === undefined ? {} : { gatewayRoute }),
		};
	}

	/**
	 * Base URL and bearer for one attempt's credential. A GitHub Copilot credential is a JSON
	 * envelope: its GitHub token is the bearer and its plan or enterprise endpoint the host, so a
	 * rotated credential reaches its own account, as on the chat routes.
	 */
	#endpoint(key: string): { baseUrl: string; key: string } {
		if (this.provider !== "github-copilot") return { baseUrl: this.baseUrl, key };
		return {
			baseUrl: resolveGitHubCopilotBaseUrl(this.baseUrl, key) ?? this.baseUrl,
			key: parseGitHubCopilotApiKey(key).accessToken,
		};
	}

	async #attempt(
		body: string,
		key: string,
		signal: AbortSignal | undefined,
		requestHeaders: Readonly<Record<string, string>> | undefined,
	): Promise<{ payload: unknown; headers: Headers }> {
		const endpoint = this.#endpoint(key);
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
			const errorBody = tryParseJson(text);
			const envelope = AIError.OpenAIHttpError.parseEnvelope(errorBody, text);
			const error = new JudgmentApiError(`${this.label} API error (${response.status}): ${text}`, response.status, {
				headers: response.headers,
				code:
					envelope.code ??
					(isRecord(errorBody) && typeof errorBody.type === "string" ? errorBody.type : undefined),
				detail: envelope.detail,
			});
			const transient =
				(response.status === 408 || response.status === 429 || response.status >= 500) &&
				!isGatewayCredentialsExhausted(error);
			if (!transient || attempt + 1 >= MAX_ATTEMPTS) throw error;
			await Bun.sleep(backoffMs(attempt, response.headers));
		}
	}
}

/**
 * Copilot judge identity: a caller's explicit `Copilot-Integration-Id`, else `COPILOT_INTEGRATION_ID`,
 * replaces the catalog's CLI default (the identity decision routes were verified with), as on the
 * chat routes. Unset keeps the default; judges make no reverse retry on an identity denial.
 */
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
 * The {@link NativeJudge} for a catalog judge model: its API's dialect, wire id
 * (`requestModelId ?? id`), base URL, catalog question cap
 * (`judgment-questions-max`), and, for OpenRouter Decisions, the compat
 * `openRouterRouting` (sent as `provider`) and `extraBody` request controls.
 * Shared by the coding agent's judge chain and the auth-gateway System One
 * route so both address a model the same way.
 *
 * @throws ConfigurationError when the model's API is not a judgment API.
 */
export function createNativeJudge(model: Model, connection: NativeJudgeConnection): NativeJudge {
	if (!isJudgmentApi(model.api)) {
		throw new AIError.ConfigurationError(`${model.provider}/${model.id} does not answer native judgments`);
	}
	return new NativeJudge({
		...connection,
		api: model.api,
		provider: model.provider,
		model: model.requestModelId ?? model.id,
		baseUrl: model.baseUrl,
		basePath: resolveJudgmentBasePath(model),
		maxQuestions: resolveJudgmentQuestionsMax(model),
		supportsImages: nativeJudgmentSupportsImages(model),
		imageInput: resolveJudgmentImageInput(model),
		extraBody: openRouterDecisionsBody(model),
	});
}

/**
 * OpenRouter Decisions request controls from the model's configured compat, in the chat vocabulary:
 * `openRouterRouting` becomes `provider`, then `extraBody` overlays the body as on chat requests.
 * Judgment APIs resolve no compat, so the sparse user `compatConfig` is the source. Applied under any
 * base URL: the Decisions API is OpenRouter's own, and relays forward the body to it.
 */
function openRouterDecisionsBody(model: Model): Record<string, unknown> | undefined {
	const config = model.compatConfig;
	if (model.api !== "openrouter-decisions" || !config) return undefined;
	const routing = "openRouterRouting" in config ? config.openRouterRouting : undefined;
	const extraBody = "extraBody" in config ? config.extraBody : undefined;
	if (!routing && !extraBody) return undefined;
	return { ...(routing && { provider: routing }), ...extraBody };
}

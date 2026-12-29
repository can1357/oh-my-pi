import { USER_AGENT, getInstallId, untilAborted } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { toClinePassPublicModelId } from "../cline-pass-model-id";
import {
	apiRouteExactModelIds,
	apiRouteFor,
	isBareIdReferenceProvider,
	isExcludedDiscoveryMode,
	isExcludedModel,
	isLikelyOpenAIResponsesId,
	modelLimitsFor,
} from "../compat/behavior";
import { resolveAnthropicApiVersion } from "../compat/anthropic";
import { AmbiguousOverlapError } from "../compat/cascade";
import { xaiResponsesReasoningEffortMap } from "../compat/openai";
import { hasModelScopedEffortLadder, resolveCatalogAxes, resolveModelPolicy } from "../compat/resolve";
import { compareRevision, parseRevision, revisionAtLeast } from "../compat/revision";
import { providerBaseUrl, providerEntries, providerEntry, seedModels } from "../compat/providers";
import { AmbiguousIdentityError, billingVariantPlain, classifyModel, discoveryVocabulary } from "../compat/taxonomy";
import {
	DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
	fetchOpenAICompatibleModels,
	type FetchOpenAICompatibleModelsOptions,
	type OpenAICompatibleModelRecord,
	withOpenAICompatibleDiscoveryTimeout,
} from "../discovery/openai-compatible";
import { Effort, STANDARD_EFFORTS, type StandardEffort } from "../effort";
import { FIREWORKS_FAST_SUFFIX, toFireworksPublicModelId } from "../fireworks-model-id";
import { getBundledModelReferenceIndex } from "../identity/bundled";
import { bareModelId } from "../identity/id";
import { SNAPSHOT_SUFFIX_PATTERN } from "../identity/metrics";
import { costReference, inheritReferenceInput, resolveModelReference } from "../identity/reference";
import type { ModelManagerOptions, ModelsDevFallback } from "../model-manager";
import { type GeneratedProvider, getBundledModel, getBundledModels, getBundledProviders } from "../models";
import { datedCost } from "../pricing";
import {
	mergeOpenRouterPriceCharges,
	openRouterImageEndpointPricing,
	openRouterModelPagePricing,
	openRouterTokenPricing,
	openRouterVideoPricing,
	type OpenRouterImageEndpointPricing,
	type OpenRouterModelPagePricing,
} from "../openrouter-pricing";
import {
	type InputModality,
	KIND_API_KINDS,
	MODEL_KINDS,
	SAMPLING_PARAMETER_NAMES,
	type Api,
	type FetchImpl,
	type Model,
	type ModelCost,
	type ModelKind,
	type ModelPriceCharge,
	type ModelSpec,
	type OpenAICompat,
	type Provider,
	type ThinkingConfig,
	type TokenCost,
	runnerApiKind,
} from "../types";
import { discoveryFetch, isAnthropicOAuthToken, isRecord, toBoolean, toNumber, toPositiveNumber } from "../utils";
import { ALIBABA_TOKEN_PLAN_BASE_URL, parseAlibabaTokenPlanCredential } from "../wire/alibaba-token-plan";
import { parseOtariCredential } from "../wire/otari";
import { normalizeCharmHyperBaseUrl } from "../wire/charm-hyper";
import { CLINEPASS_API_BASE_URL, clinePassClientHeaders } from "../wire/cline-pass";
import { CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL } from "../wire/cloudflare-ai-gateway";
import { coreWeaveProjectHeaders } from "../wire/coreweave";
import {
	COPILOT_API_HEADERS,
	COPILOT_DISCOVERY_HEADERS,
	discoverGitHubCopilotApiEndpoint,
	getGitHubCopilotBaseUrl,
	isPersonalGitHubCopilotBaseUrl,
	mergeCopilotApiHeaders,
	parseGitHubCopilotApiKey,
} from "../wire/github-copilot";
import { normalizeModalBaseUrl } from "../wire/modal";
import {
	SINGULARITYAPI_DEV_API_BASE_URL,
	SINGULARITYAPI_TECH_API_BASE_URL,
	normalizeSingularityApiBaseUrl,
} from "../wire/singularityapi";
import { isXiaomiTokenPlanKey } from "../wire/xiaomi-token-plan";
import { type AdvertisedReasoning, stripBorrowedEffortCompat, withAdvertisedEfforts } from "./advertised-reasoning";
import { bedrockRuntimeReference } from "./amazon-bedrock";
import { bedrockFoundationName, bedrockProfileName } from "./bedrock-profiles";
import { ollamaJudgeSpec } from "./ollama";
import { createBundledReferenceMap, createReferenceResolver, toModelSpec } from "./bundled-references";
import { getDefaultModelDiscoveryBaseUrl, resolveModelCacheProviderId } from "./cache-provider-id";
import { readCatalogCopy, writeCatalogCopy } from "./catalog-copy";
import { getClinePassModelMetadata } from "./cline-pass";
import type { ModelManagerConfig } from "./descriptor-types";
import { filterModelsDevCatalogRows } from "./models-dev-policies";

function isGlmReasoningIdentity(provider: string, modelId: string, floor: string): boolean {
	const identity = classifyModel(provider, modelId, { lenient: true });
	if (identity.class !== "glm" || !revisionAtLeast(identity.revision, floor)) return false;
	if (identity.family === "flash") return revisionAtLeast(identity.revision, "5.3");
	return identity.family === undefined || identity.family === "air" || identity.family === "turbo";
}

const MODELS_DEV_URL = "https://catalog.stencil.so/models.json.zstd";

/** Little-endian magic number opening every zstd frame (RFC 8878). */
const ZSTD_MAGIC = 0xfd2fb528;

/**
 * Marks a session's first catalog request (value `new`). The server logs one
 * row per session, so it counts that request's 304 (a copy kept from an
 * earlier session is still current) in place of the download it saved.
 */
const CATALOG_SESSION_HEADER = "Catalog-Session";

const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
const ANTHROPIC_OAUTH_BETA =
	"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11";

export interface ModelsDevModel {
	id?: string;
	name?: string;
	kind?: string;
	tool_call?: boolean;
	reasoning?: boolean;
	reasoning_options?: Array<{ type?: string; values?: string[]; min?: number; max?: number }>;
	limit?: {
		context?: number;
		output?: number;
	};
	cost?: {
		input?: number;
		output?: number;
		cache_read?: number;
		cache_write?: number;
	};
	modalities?: {
		input?: string[];
		output?: string[];
	};
	status?: string;
	provider?: { npm?: string };
	int?: number;
	tps?: number;
}

function toModelName(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function toInputCapabilities(value: unknown): ("text" | "image")[] {
	return Array.isArray(value) && value.includes("image") ? ["text", "image"] : ["text"];
}

/**
 * Conditional-request state, scoped per fetch implementation so isolated
 * registries never observe each other's payloads, ETags, or in-flight requests.
 */
interface CatalogSession {
	inflight: Promise<unknown> | null;
	payload: unknown;
	etag: string | null;
	hasPayload: boolean;
}

const defaultCatalogSession: CatalogSession = { inflight: null, payload: undefined, etag: null, hasPayload: false };
const catalogSessionsByFetch = new WeakMap<FetchImpl, CatalogSession>();

function getCatalogSession(fetchImpl: FetchImpl | undefined): CatalogSession {
	if (!fetchImpl) return defaultCatalogSession;
	const existing = catalogSessionsByFetch.get(fetchImpl);
	if (existing) return existing;
	const created: CatalogSession = { inflight: null, payload: undefined, etag: null, hasPayload: false };
	catalogSessionsByFetch.set(fetchImpl, created);
	return created;
}

function waitForCatalogRequest<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return request;
	if (signal.aborted) return Promise.reject(signal.reason);
	const aborted = Promise.withResolvers<never>();
	const rejectAborted = () => aborted.reject(signal.reason);
	signal.addEventListener("abort", rejectAborted, { once: true });
	return Promise.race([request, aborted.promise]).finally(() => {
		signal.removeEventListener("abort", rejectAborted);
	});
}

/**
 * Fetch the models.dev catalog (catalog.stencil.so, zstd or plain JSON). Concurrent
 * callers per fetch context share one request, repeats revalidate via ETag, and
 * transient failures fall back to the last good payload.
 */
export function fetchWellKnownModels(fetchImpl?: FetchImpl, signal?: AbortSignal): Promise<unknown> {
	const session = getCatalogSession(fetchImpl);
	return fetchRevalidatedWellKnownModels(fetchImpl, signal).catch(error => {
		if (session.hasPayload) return session.payload;
		throw error;
	});
}

function fetchRevalidatedWellKnownModels(fetchImpl?: FetchImpl, signal?: AbortSignal): Promise<unknown> {
	const session = getCatalogSession(fetchImpl);
	if (!session.inflight) {
		session.inflight = withOpenAICompatibleDiscoveryTimeout(
			DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
			transportSignal => fetchCatalogPayload(fetchImpl ?? discoveryFetch(), session, transportSignal),
		).finally(() => {
			session.inflight = null;
		});
	}
	return waitForCatalogRequest(session.inflight, signal);
}

function fetchRevalidatedWellKnownModelsWithTimeout(
	fetchImpl?: FetchImpl,
	timeoutMs = DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
): Promise<unknown> {
	return withOpenAICompatibleDiscoveryTimeout(timeoutMs, signal => fetchRevalidatedWellKnownModels(fetchImpl, signal));
}

/**
 * Revalidates the session's payload, or on its first request the copy an
 * earlier session kept; downloads the catalog when neither is current.
 */
async function fetchCatalogPayload(
	fetchImpl: FetchImpl,
	session: CatalogSession,
	signal?: AbortSignal,
): Promise<unknown> {
	if (session.hasPayload) {
		const response = await requestCatalog(fetchImpl, { etag: session.etag, signal });
		return response.status === 304 ? session.payload : acceptCatalog(session, response);
	}
	const copy = await readCatalogCopy();
	const response = await requestCatalog(fetchImpl, { etag: copy?.etag, sessionStart: true, signal });
	if (response.status !== 304 || !copy) return acceptCatalog(session, response);
	try {
		return keepCatalog(session, await decodeCatalog(copy.body), copy.etag);
	} catch (error) {
		logger.debug("models catalog copy unusable; downloading it again", { error: String(error) });
		return acceptCatalog(session, await requestCatalog(fetchImpl, { signal }));
	}
}

function requestCatalog(
	fetchImpl: FetchImpl,
	options: { etag?: string | null; sessionStart?: boolean; signal?: AbortSignal },
): Promise<Response> {
	const headers: Record<string, string> = {
		Accept: "application/zstd, application/json",
		"User-Agent": USER_AGENT,
	};
	if (options.etag) headers["If-None-Match"] = options.etag;
	if (options.sessionStart) headers[CATALOG_SESSION_HEADER] = "new";
	return fetchImpl(MODELS_DEV_URL, { method: "GET", headers, signal: options.signal });
}

/** Decodes a full catalog response and keeps it for the session and, given an ETag, for later sessions. */
async function acceptCatalog(session: CatalogSession, response: Response): Promise<unknown> {
	if (!response.ok) throw new Error(`models catalog fetch failed: ${response.status}`);
	const body = new Uint8Array(await response.arrayBuffer());
	const payload = await decodeCatalog(body);
	const etag = response.headers.get("etag");
	if (etag) await writeCatalogCopy({ etag, body });
	return keepCatalog(session, payload, etag);
}

function keepCatalog(session: CatalogSession, payload: unknown, etag: string | null): unknown {
	session.payload = payload;
	session.etag = etag;
	session.hasPayload = true;
	return payload;
}

/** Parses a catalog body served zstd-compressed or as plain JSON. */
async function decodeCatalog(body: Uint8Array): Promise<unknown> {
	const isZstd = body.length >= 4 && new DataView(body.buffer, body.byteOffset).getUint32(0, true) === ZSTD_MAGIC;
	return JSON.parse(new TextDecoder().decode(isZstd ? await Bun.zstdDecompress(body) : body));
}

/** The wire values (any array) that name omp effort tiers, in canonical order; `undefined` when none do. */
function knownEffortLadder(values: unknown): Effort[] | undefined {
	if (!Array.isArray(values)) return undefined;
	const ladder = STANDARD_EFFORTS.filter(effort => values.includes(effort));
	return ladder.length > 0 ? ladder : undefined;
}

/**
 * Published ladders. `byHost` (`provider\0id`) is authoritative for its deployment;
 * `byId` answers for unknown hosts only while every host agrees on a dial and its
 * tiers. `withoutLadder` marks dialless host rows: the serving host's silence vetoes
 * the bare-id fallback, and any dialless row disqualifies the bare id outright.
 */
interface PublishedEffortLadders {
	byHost: ReadonlyMap<string, readonly Effort[]>;
	byId: ReadonlyMap<string, readonly Effort[]>;
	withoutLadder: ReadonlySet<string>;
}

const EMPTY_PUBLISHED_EFFORT_LADDERS: PublishedEffortLadders = {
	byHost: new Map(),
	byId: new Map(),
	withoutLadder: new Set(),
};

function indexPublishedEffortLadders(payload: Record<string, unknown>): PublishedEffortLadders {
	const index = {
		byHost: new Map<string, readonly Effort[]>(),
		byId: new Map<string, readonly Effort[]>(),
		withoutLadder: new Set<string>(),
	};
	const unshareable = new Set<string>();
	for (const [providerKey, provider] of Object.entries(payload)) {
		if (!isRecord(provider) || !isRecord(provider.models)) continue;
		for (const [modelId, rawModel] of Object.entries(provider.models)) {
			if (!isRecord(rawModel)) continue;
			const key = `${providerKey}\u0000${modelId}`;
			const ladder = knownEffortLadder(
				(rawModel as ModelsDevModel).reasoning_options?.find(option => option?.type === "effort")?.values,
			);
			if (ladder) index.byHost.set(key, ladder);
			else index.withoutLadder.add(key);
			if (unshareable.has(modelId)) continue;
			const shared = index.byId.get(modelId);
			// A dialless deployment or disagreeing hosts leave the bare id without a ladder.
			if (!ladder || (shared && (shared.length !== ladder.length || shared.some((e, i) => e !== ladder[i])))) {
				index.byId.delete(modelId);
				unshareable.add(modelId);
			} else if (!shared) {
				index.byId.set(modelId, ladder);
			}
		}
	}
	return index;
}

/** Tagged onto the catalog payload it indexes, so each catalog version is indexed once. */
const kPublishedEffortLadders = Symbol("catalog.publishedEffortLadders");

interface IndexedCatalogPayload {
	[kPublishedEffortLadders]?: PublishedEffortLadders;
}

async function loadPublishedEffortLadders(fetchImpl?: FetchImpl): Promise<PublishedEffortLadders> {
	const payload = await fetchWellKnownModels(fetchImpl);
	if (!isRecord(payload)) return EMPTY_PUBLISHED_EFFORT_LADDERS;
	return ((payload as IndexedCatalogPayload)[kPublishedEffortLadders] ??= indexPublishedEffortLadders(payload));
}

/**
 * The ladder published for a discovered id, preferring the serving host. Gateway
 * prefixes are peeled (`deepseek/deepseek-v4`), each joining the host candidates
 * ahead of the endpoint's own catalog keys.
 */
function lookupPublishedEffortLadder(
	ladders: PublishedEffortLadders,
	providerKeys: readonly string[],
	modelId: string,
): readonly Effort[] | undefined {
	const hosts = [...providerKeys];
	let shared: readonly Effort[] | undefined;
	for (let candidate = modelId; ;) {
		let dialless = false;
		for (const host of hosts) {
			const key = `${host}\u0000${candidate}`;
			const scoped = ladders.byHost.get(key);
			if (scoped) return scoped;
			dialless ||= ladders.withoutLadder.has(key);
		}
		if (dialless) return undefined;
		shared ??= ladders.byId.get(candidate);
		const slash = candidate.indexOf("/");
		if (slash < 0) return shared;
		hosts.unshift(candidate.slice(0, slash));
		candidate = candidate.slice(slash + 1);
	}
}

/**
 * Replace guessed effort ladders (reasoning, no reported thinking, no rule-declared
 * ladder) with the catalog's published one; no request when nothing is guessed.
 */
async function applyPublishedEffortLadders<TApi extends Api>(
	models: readonly ModelSpec<TApi>[] | null,
	providerId: string,
	fetchImpl?: FetchImpl,
): Promise<readonly ModelSpec<TApi>[] | null> {
	if (models === null) return null;
	const guessed = new Set(
		models
			.filter(
				model => model.reasoning === true && model.thinking === undefined && !hasModelScopedEffortLadder(model),
			)
			.map(model => model.id),
	);
	if (guessed.size === 0) return models;
	// An unreachable catalog is not a discovery failure: the guess stays.
	const ladders = await loadPublishedEffortLadders(fetchImpl).catch(() => EMPTY_PUBLISHED_EFFORT_LADDERS);
	if (ladders.byHost.size === 0) return models;
	// Catalog keys this endpoint publishes under (`moonshot` → `moonshotai`), then the omp id.
	const providerKeys = [
		...new Set([
			...(MODELS_DEV_DESCRIPTORS_BY_PROVIDER[providerId] ?? []).map(descriptor => descriptor.modelsDevKey),
			providerId,
		]),
	];
	return models.map(model => {
		if (!guessed.has(model.id)) return model;
		const efforts = lookupPublishedEffortLadder(ladders, providerKeys, model.id);
		return efforts ? { ...model, thinking: { mode: "effort" as const, efforts } } : model;
	});
}

function mapAnthropicModelsDev(payload: unknown, baseUrl: string): ModelSpec<"anthropic-messages">[] {
	const modelsValue = isRecord(payload) && isRecord(payload.anthropic) ? payload.anthropic.models : undefined;
	if (!isRecord(modelsValue)) return [];
	const models: ModelSpec<"anthropic-messages">[] = [];
	for (const [modelId, rawModel] of Object.entries(modelsValue)) {
		if (!isRecord(rawModel)) continue;
		const model = rawModel as ModelsDevModel;
		if (model.tool_call !== true) continue;
		models.push({
			id: modelId,
			name: toModelName(model.name, modelId),
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl,
			reasoning: model.reasoning,
			input: toInputCapabilities(model.modalities?.input),
			cost: {
				input: toNumber(model.cost?.input) ?? 0,
				output: toNumber(model.cost?.output) ?? 0,
				cacheRead: toNumber(model.cost?.cache_read) ?? 0,
				cacheWrite: toNumber(model.cost?.cache_write) ?? 0,
			},
			contextWindow: toPositiveNumber(model.limit?.context, null),
			maxTokens: toPositiveNumber(model.limit?.output, null),
		});
	}
	return models.sort((left, right) => left.id.localeCompare(right.id));
}

function buildAnthropicDiscoveryHeaders(apiKey: string, baseUrl: string): Record<string, string> {
	return {
		"anthropic-version": resolveAnthropicApiVersion(baseUrl),
		"anthropic-dangerous-direct-browser-access": "true",
		"anthropic-beta": ANTHROPIC_OAUTH_BETA,
		...(isAnthropicOAuthToken(apiKey) ? { Authorization: `Bearer ${apiKey}` } : { "x-api-key": apiKey }),
	};
}

/** Input modalities from a `/v1/models` row's `capabilities`. */
function anthropicInputCapabilities(capabilities: unknown): ("text" | "image")[] {
	const imageInput = isRecord(capabilities) ? capabilities.image_input : undefined;
	return isRecord(imageInput) && imageInput.supported === true ? ["text", "image"] : ["text"];
}

function buildAnthropicReferenceMap(
	modelsDevModels: readonly ModelSpec<"anthropic-messages">[],
): Map<string, ModelSpec<"anthropic-messages">> {
	const merged = new Map(modelsDevModels.map(model => [model.id, model]));
	// Bundled metadata stays canonical; models.dev fills new ids.
	for (const model of getBundledModels("anthropic")) {
		if (model.api === "anthropic-messages") merged.set(model.id, toModelSpec(model as Model<"anthropic-messages">));
	}
	return merged;
}

function mapWithBundledReference<TApi extends Api>(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<TApi>,
	reference: ModelSpec<TApi> | undefined,
): ModelSpec<TApi> {
	const name = toModelName(entry.name, reference?.name ?? defaults.name);
	if (!reference) {
		return {
			...defaults,
			name,
			contextWindow: toPositiveNumber(entry.context_length, defaults.contextWindow),
			maxTokens: toPositiveNumber(entry.max_completion_tokens, defaults.maxTokens),
		};
	}
	// `/models` rows describe the chat roster: a reused reference's runner kind is not endpoint-authored.
	const { kind: _inheritedKind, ...chatReference } = reference;
	return {
		...chatReference,
		id: defaults.id,
		name,
		api: defaults.api,
		provider: defaults.provider,
		baseUrl: defaults.baseUrl,
		input: inheritReferenceInput(reference, defaults.provider),
		contextWindow: toPositiveNumber(entry.context_length, reference.contextWindow),
		maxTokens: toPositiveNumber(entry.max_completion_tokens, reference.maxTokens),
	};
}

/** {@link mapWithBundledReference} plus `input_modalities` / `max_output_length` / `supported_features`. */
function mapWithFeatureListMetadata<TApi extends Api>(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<TApi>,
	reference: ModelSpec<TApi> | undefined,
): ModelSpec<TApi> {
	const model = mapWithBundledReference(entry, defaults, reference);
	return {
		...model,
		input: Array.isArray(entry.input_modalities) ? toInputCapabilities(entry.input_modalities) : model.input,
		maxTokens: toPositiveNumber(entry.max_output_length, model.maxTokens),
		...(Array.isArray(entry.supported_features) && {
			supportsTools: entry.supported_features.includes("tools"),
		}),
	};
}

/**
 * Rates from an OpenRouter-shaped `pricing` object (USD per token unless the row declares
 * its unit). Missing or non-positive legs (`-1` = router-priced) map to 0 for later fill.
 */
export function perTokenPricingCost(pricing: unknown): TokenCost {
	if (isRecord(pricing) && pricing.unit === "per_million_tokens") return perMillionPricingCost(pricing);
	const rates = isRecord(pricing) && (pricing.unit === undefined || pricing.unit === "per_token") ? pricing : {};
	return {
		input: toPositiveNumber(rates.prompt, 0) * 1_000_000,
		output: toPositiveNumber(rates.completion, 0) * 1_000_000,
		cacheRead: toPositiveNumber(rates.input_cache_read ?? rates.input_cache_reads, 0) * 1_000_000,
		cacheWrite: toPositiveNumber(rates.input_cache_write ?? rates.input_cache_writes, 0) * 1_000_000,
	};
}

/** Declared USD-per-million prices (NanoGPT quotes cache legs per thousand); absent legs keep `fallback`. */
function perMillionPricingCost(
	pricing: unknown,
	fallback: TokenCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
): TokenCost {
	if (!isRecord(pricing) || pricing.unit !== "per_million_tokens") return fallback;
	const perThousand = (value: unknown, fallbackRate: number): number => {
		const rate = toPositiveNumber(value, 0);
		return rate > 0 ? rate * 1_000 : fallbackRate;
	};
	return {
		input: toPositiveNumber(pricing.prompt, fallback.input),
		output: toPositiveNumber(pricing.completion, fallback.output),
		cacheRead: perThousand(
			pricing.cacheReadInputPer1kTokens,
			toPositiveNumber(pricing.input_cache_read ?? pricing.input_cache_reads, fallback.cacheRead),
		),
		cacheWrite: perThousand(
			pricing.cacheWriteInputPer1kTokens,
			toPositiveNumber(pricing.input_cache_write ?? pricing.input_cache_writes, fallback.cacheWrite),
		),
	};
}

function normalizeAnthropicBaseUrl(baseUrl: string | undefined, fallback: string): string {
	const value = baseUrl?.trim();
	if (!value) return fallback;
	return value.endsWith("/") ? value.slice(0, -1) : value;
}

function toAnthropicDiscoveryBaseUrl(baseUrl: string): string {
	return baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
}

function normalizeOllamaBaseUrl(baseUrl?: string): string {
	return toAnthropicDiscoveryBaseUrl(normalizeAnthropicBaseUrl(baseUrl, "http://127.0.0.1:11434"));
}

/** A local Ollama row: a chat model, or a decision model served as a judge. */
type OllamaModelSpec = ModelSpec<"openai-responses"> | ModelSpec<"ollama-systemone">;

async function fetchOllamaNativeModels(
	baseUrl: string,
	resolveMetadata: (modelId: string) => Promise<OllamaResolvedMetadata>,
	fetchImpl: FetchImpl = discoveryFetch(),
): Promise<OllamaModelSpec[] | null> {
	let response: Response;
	try {
		response = await fetchImpl(`${withoutV1Suffix(baseUrl)}/api/tags`, {
			method: "GET",
			headers: { Accept: "application/json" },
		});
	} catch {
		return null;
	}
	if (!response.ok) return null;
	const payload = (await response.json()) as { models?: Array<{ name?: string; model?: string }> };
	const resolved = await Promise.all(
		(payload.models ?? []).map(async (entry): Promise<OllamaModelSpec | null> => {
			const id = entry.model ?? entry.name;
			if (!id) return null;
			const metadata = await resolveMetadata(id);
			const model: ModelSpec<"openai-responses"> = {
				id,
				name: entry.name ?? id,
				api: "openai-responses",
				provider: "ollama",
				baseUrl,
				reasoning: metadata.reasoning,
				input: metadata.input ?? ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: metadata.contextWindow,
				maxTokens: metadata.maxTokens,
			};
			return metadata.capabilities?.includes("decision") ? ollamaJudgeSpec(model, withoutV1Suffix(baseUrl)) : model;
		}),
	);
	return resolved
		.filter((m): m is OllamaModelSpec => m !== null)
		.sort((left, right) => left.id.localeCompare(right.id));
}

/** Context window when `/api/show` is unavailable or omits one (Ollama cloud's stock size). */
const OLLAMA_FALLBACK_CONTEXT_WINDOW = 128_000;
const OLLAMA_DEFAULT_MAX_TOKENS = 8192;

interface OllamaResolvedMetadata {
	contextWindow: number;
	maxTokens: number;
	capabilities?: string[];
	reasoning?: boolean;
	input?: ("text" | "image")[];
}

/** Native `/api/show` context and capability metadata; `undefined` when the endpoint is unavailable. */
async function fetchOllamaShowMetadata(
	nativeBaseUrl: string,
	modelId: string,
	fetchImpl: FetchImpl = discoveryFetch(),
): Promise<Partial<OllamaResolvedMetadata> | undefined> {
	try {
		const response = await fetchImpl(`${nativeBaseUrl}/api/show`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({ model: modelId }),
		});
		if (!response.ok) return undefined;
		const payload = (await response.json()) as { capabilities?: unknown; model_info?: Record<string, unknown> };
		const capabilities = Array.isArray(payload.capabilities)
			? payload.capabilities.filter((item): item is string => typeof item === "string")
			: undefined;
		let contextWindow: number | undefined;
		for (const [key, value] of Object.entries(payload.model_info ?? {})) {
			if (typeof value !== "number" || value <= 0) continue;
			if (key.endsWith(".context_length") || key.endsWith(".num_ctx") || key.endsWith(".context_window")) {
				contextWindow = value;
				break;
			}
		}
		return {
			contextWindow,
			maxTokens: contextWindow ? OLLAMA_DEFAULT_MAX_TOKENS : undefined,
			capabilities,
			reasoning: capabilities?.includes("thinking"),
			input: capabilities && (capabilities.includes("vision") ? ["text", "image"] : ["text"]),
		};
	} catch {
		return undefined;
	}
}

/**
 * Per-model `/api/show` resolver cached for the manager's lifetime; failed lookups
 * stay uncached so a later refresh can recover.
 */
function createOllamaMetadataResolver(
	nativeBaseUrl: string,
	fetchImpl?: FetchImpl,
): (modelId: string) => Promise<OllamaResolvedMetadata> {
	const cache = new Map<string, Promise<OllamaResolvedMetadata>>();
	return modelId => {
		const cached = cache.get(modelId);
		if (cached) return cached;
		const pending = (async () => {
			const metadata = await fetchOllamaShowMetadata(nativeBaseUrl, modelId, fetchImpl);
			if (!metadata) cache.delete(modelId);
			return {
				...metadata,
				contextWindow: metadata?.contextWindow ?? OLLAMA_FALLBACK_CONTEXT_WINDOW,
				maxTokens: metadata?.maxTokens ?? OLLAMA_DEFAULT_MAX_TOKENS,
			};
		})();
		cache.set(modelId, pending);
		void pending.catch(() => cache.delete(modelId));
		return pending;
	};
}

function isLikelyOpenAIResponsesModelId(
	id: string,
	references?: ReadonlyMap<string, ModelSpec<"openai-responses">>,
): boolean {
	const trimmed = id.trim();
	return trimmed !== "" && (references?.has(trimmed) || isLikelyOpenAIResponsesId(trimmed));
}

/** Regex matching NanoGPT `:thinking` suffixed model IDs (with or without a level). */
export const NANO_GPT_THINKING_SUFFIX_RE = /:thinking(:[^:]+)?$/;

function isLikelyNanoGptTextModelId(id: string): boolean {
	const normalized = id.trim().toLowerCase();
	return normalized !== "" && !NANO_GPT_THINKING_SUFFIX_RE.test(normalized) && !isExcludedModel("nanogpt", normalized);
}

type SimpleProviderDiscoveryHeaders = Record<string, string> | (() => Record<string, string> | undefined);
/** Credentials and transport accepted by every provider model-manager factory here. */
export interface ProviderConfig {
	apiKey?: string;
	baseUrl?: string;
	fetch?: FetchImpl;
	/** Fetch for the shared models.dev catalog; defaults to `fetch`. Kept apart so a provider-scoped proxy stays off it. */
	catalogFetch?: FetchImpl;
}

function catalogFetchOf(config: ProviderConfig | undefined): FetchImpl | undefined {
	return config?.catalogFetch ?? config?.fetch;
}
type SimpleProviderConfig = ProviderConfig & { headers?: SimpleProviderDiscoveryHeaders };

/**
 * One generic `/models` discovery manager. Manager flags (`dynamic*Authoritative`,
 * `cacheProviderId`, …) pass through verbatim; the rest configures discovery.
 */
type OpenAICompatibleModelManagerBuilderOptions<TApi extends Api> = Omit<
	ModelManagerOptions<TApi>,
	"providerId" | "fetchDynamicModels"
> & {
	api: TApi;
	providerId: GeneratedProvider;
	config?: ProviderConfig;
	headers?: SimpleProviderDiscoveryHeaders;
	/** Without a configured key the manager serves only the bundled roster. */
	requireApiKey?: true;
	/** Keep guessed effort ladders instead of filling them from the published catalog. */
	skipPublishedEffortLadders?: true;
	/** Extra `/models` request options (query, retry, timeout). */
	discovery?: Pick<
		FetchOpenAICompatibleModelsOptions<TApi>,
		"query" | "retryWithoutApiKeyOnUnauthorized" | "throwOnError" | "timeoutMs"
	>;
} &
	// Normalized or fixed endpoints supply their credential explicitly; a supplier is read on refresh.
	(
		| { defaultBaseUrl: string; baseUrl?: never; apiKey?: never }
		| { defaultBaseUrl?: never; baseUrl: string; apiKey: string | undefined | (() => string | undefined) }
	) &
	(
		| ({ withoutBundledReferences: true } & Pick<
				FetchOpenAICompatibleModelsOptions<TApi>,
				"mapModel" | "filterModel"
		  >)
		| {
				withoutBundledReferences?: false;
				filterModel?: (
					entry: OpenAICompatibleModelRecord,
					model: ModelSpec<TApi>,
					references: Map<string, ModelSpec<TApi>>,
				) => boolean;
				mapModel: (
					entry: OpenAICompatibleModelRecord,
					defaults: ModelSpec<TApi>,
					reference: ModelSpec<TApi> | undefined,
					references: Map<string, ModelSpec<TApi>>,
				) => ModelSpec<TApi> | null;
		  }
	);

function createOpenAICompatibleModelManagerOptions<TApi extends Api>({
	api,
	providerId,
	defaultBaseUrl,
	baseUrl: resolvedBaseUrl,
	apiKey: resolvedApiKey,
	config,
	headers,
	requireApiKey,
	skipPublishedEffortLadders,
	discovery,
	withoutBundledReferences,
	filterModel,
	mapModel,
	...manager
}: OpenAICompatibleModelManagerBuilderOptions<TApi>): ModelManagerOptions<TApi> {
	const apiKey = defaultBaseUrl === undefined ? resolvedApiKey : config?.apiKey;
	const baseUrl = defaultBaseUrl === undefined ? resolvedBaseUrl : (config?.baseUrl ?? defaultBaseUrl);
	const options: FetchOpenAICompatibleModelsOptions<TApi> = { api, provider: providerId, baseUrl, ...discovery };
	if (withoutBundledReferences) {
		options.mapModel = mapModel;
		options.filterModel = filterModel;
	} else {
		const references = createBundledReferenceMap<TApi>(providerId);
		options.mapModel = (entry, defaults) => mapModel(entry, defaults, references.get(defaults.id), references);
		if (filterModel) options.filterModel = (entry, model) => filterModel(entry, model, references);
	}
	const fetchModels = () =>
		fetchOpenAICompatibleModels({
			...options,
			apiKey: typeof apiKey === "function" ? apiKey() : apiKey,
			...(headers && { headers: typeof headers === "function" ? headers() : headers }),
			fetch: config?.fetch,
		});
	return {
		providerId,
		...manager,
		...((!requireApiKey || apiKey) && {
			fetchDynamicModels: skipPublishedEffortLadders
				? fetchModels
				: async () => applyPublishedEffortLadders(await fetchModels(), providerId, catalogFetchOf(config)),
		}),
	};
}

export function createSimpleOpenAICompletionsOptions(
	providerId: Parameters<typeof getBundledModels>[0],
	defaultBaseUrl: string,
	config?: SimpleProviderConfig,
): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId,
		defaultBaseUrl,
		config,
		headers: config?.headers,
		requireApiKey: true,
		mapModel: mapWithBundledReference,
	});
}

function createSimpleAnthropicProviderOptions(
	providerId: Parameters<typeof getBundledModels>[0],
	defaultBaseUrlFallback: string,
	config?: SimpleProviderConfig,
): ModelManagerOptions<"anthropic-messages"> {
	const apiKey = config?.apiKey;
	const baseUrl = normalizeAnthropicBaseUrl(config?.baseUrl, defaultBaseUrlFallback);
	const discoveryBaseUrl = toAnthropicDiscoveryBaseUrl(baseUrl);
	const references = createBundledReferenceMap<"anthropic-messages">(providerId);
	return {
		providerId,
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels({
					api: "anthropic-messages",
					provider: providerId,
					baseUrl: discoveryBaseUrl,
					headers: buildAnthropicDiscoveryHeaders(apiKey, discoveryBaseUrl),
					mapModel: (entry, defaults) => {
						const reference = references.get(defaults.id);
						const model = mapWithBundledReference(entry, defaults, reference);
						return {
							...model,
							name: toModelName(entry.display_name, model.name),
							baseUrl,
						};
					},
					fetch: config?.fetch,
				}),
		}),
	};
}

const UMANS_BASE_URL = "https://api.code.umans.ai";
const EFFORT_BY_WIRE_VALUE: Record<string, Effort> = {
	minimal: Effort.Minimal,
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};
const UMANS_DEFAULT_REASONING_EFFORTS = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] as const;

function mapUmansThinkingConfig(value: unknown): ThinkingConfig | undefined {
	if (!(isRecord(value) ? value.supported === true : value === true)) return undefined;
	const levels = isRecord(value) && Array.isArray(value.levels) ? value.levels : undefined;
	const efforts: Effort[] = [];
	for (const level of levels ?? []) {
		const effort = typeof level === "string" ? EFFORT_BY_WIRE_VALUE[level] : undefined;
		if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
	}
	const thinking: ThinkingConfig = {
		mode: levels?.includes("max") ? "anthropic-budget-effort" : "budget",
		efforts: efforts.length > 0 ? efforts : UMANS_DEFAULT_REASONING_EFFORTS,
	};
	if (isRecord(value)) {
		if (value.can_disable === false) thinking.requiresEffort = true;
		const defaultLevel =
			typeof value.default_level === "string" ? EFFORT_BY_WIRE_VALUE[value.default_level] : undefined;
		if (defaultLevel !== undefined && thinking.efforts.includes(defaultLevel)) thinking.defaultLevel = defaultLevel;
	}
	return thinking;
}

function mapUmansModelInfo(
	modelId: string,
	raw: Record<string, unknown>,
	baseUrl: string,
	reference: ModelSpec<"anthropic-messages"> | undefined,
): ModelSpec<"anthropic-messages"> {
	const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {};
	const thinking = mapUmansThinkingConfig(capabilities.reasoning);
	return {
		...reference,
		id: modelId,
		name: toModelName(raw.display_name, toModelName(raw.name, modelId)),
		api: "anthropic-messages",
		provider: "umans",
		baseUrl,
		compat: { ...reference?.compat, escapeBuiltinToolNames: true },
		reasoning: capabilities.reasoning === undefined ? reference?.reasoning : thinking !== undefined,
		...(thinking ? { thinking } : {}),
		// Only `true` accepts raw images; string sentinels (`"via-handoff"`) route through vision handoff.
		input: capabilities.supports_vision === true ? ["text", "image"] : ["text"],
		...(capabilities.supports_tools === false ? { supportsTools: false } : {}),
		cost: reference?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: toPositiveNumber(capabilities.context_window, reference?.contextWindow ?? null),
		maxTokens: toPositiveNumber(
			capabilities.recommended_max_tokens,
			toPositiveNumber(capabilities.max_completion_tokens, reference?.maxTokens ?? null),
		),
	};
}

async function fetchUmansModelsInfo(
	baseUrl: string,
	references: Map<string, ModelSpec<"anthropic-messages">>,
	apiKey: string | undefined,
	fetch?: FetchImpl,
): Promise<ModelSpec<"anthropic-messages">[] | null> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (apiKey) headers["x-api-key"] = apiKey;
	let payload: unknown;
	try {
		const response = await discoveryFetch(fetch)(`${toAnthropicDiscoveryBaseUrl(baseUrl)}/models/info`, {
			method: "GET",
			headers,
		});
		if (!response.ok) return null;
		payload = await response.json();
	} catch (error) {
		throw new Error("Failed to fetch Umans models info", { cause: error });
	}
	if (!isRecord(payload)) return null;
	const models: ModelSpec<"anthropic-messages">[] = [];
	for (const [modelId, value] of Object.entries(payload)) {
		if (modelId && isRecord(value)) models.push(mapUmansModelInfo(modelId, value, baseUrl, references.get(modelId)));
	}
	return models.sort((left, right) => left.id.localeCompare(right.id));
}

export function umansModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"anthropic-messages"> {
	const apiKey = config?.apiKey;
	const baseUrl = withoutV1Suffix(normalizeAnthropicBaseUrl(config?.baseUrl, UMANS_BASE_URL));
	const references = createBundledReferenceMap<"anthropic-messages">("umans");
	return {
		providerId: "umans",
		dynamicModelsAuthoritative: true,
		dropCachedModelIdsOnStaticMismatch: ["umans-glm-5.1", "umans-glm-5.2"],
		fetchDynamicModels: () => fetchUmansModelsInfo(baseUrl, references, apiKey, config?.fetch),
	};
}
const OPENAI_API_BASE_URL = "https://api.openai.com/v1";

export function openaiModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	const options = createOpenAICompatibleModelManagerOptions({
		api: "openai-responses",
		providerId: "openai",
		defaultBaseUrl: OPENAI_API_BASE_URL,
		config,
		requireApiKey: true,
		filterModel: (_entry, model, references) => isLikelyOpenAIResponsesModelId(model.id, references),
		mapModel: mapWithBundledReference,
	});
	const fetchDiscovered = options.fetchDynamicModels;
	if (!fetchDiscovered) return options;
	return {
		...options,
		// Append authored seeds neither discovery nor the bundle carries yet (added since the last regen).
		fetchDynamicModels: async signal => {
			const discovered = await fetchDiscovered(signal);
			if (!discovered) return null;
			const known = new Set(getBundledModels("openai").map(model => model.id));
			for (const model of discovered) known.add(model.id);
			const seeds = seedModels("openai").filter(seed => !known.has(seed.id));
			return seeds.length === 0 ? discovered : [...discovered, ...seeds.map(seed => ({ ...seed }))];
		},
	};
}

/** A derived `<base>-pro` alias row owned by this pass; a real upstream model at that id has no `reasoningMode`. */
function isGeneratedOpenAIProReasoningAlias(model: ModelSpec<Api>): boolean {
	const { proReasoningAliases, proReasoningSweep } = discoveryVocabulary();
	return (
		proReasoningSweep.includes(model.provider) &&
		model.reasoningMode !== undefined &&
		model.id.endsWith("-pro") &&
		Object.values(proReasoningAliases).some(bases => bases.includes(model.id.slice(0, -"-pro".length)))
	);
}

/** Re-derive the generated `<base>-pro` aliases from current base rows; a real upstream model at an alias id wins. */
export function projectOpenAIProReasoningAliases(models: readonly ModelSpec<Api>[]): ModelSpec<Api>[] {
	const kept = models.filter(model => !isGeneratedOpenAIProReasoningAlias(model));
	const ids = new Set(kept.map(model => `${model.provider}/${model.id}`));
	const out = [...kept];
	for (const model of kept) {
		if (!discoveryVocabulary().proReasoningAliases[model.provider]?.includes(model.id)) continue;
		const aliasId = `${model.id}-pro`;
		const aliasKey = `${model.provider}/${aliasId}`;
		if (ids.has(aliasKey)) continue;
		ids.add(aliasKey);
		out.push({ ...model, id: aliasId, name: `${model.name} Pro`, requestModelId: model.id, reasoningMode: "pro" });
	}
	return out;
}

/** Capabilities and limits for a resold open-weight id from any bundled upstream row; pricing is never borrowed. */
function mapWithCanonicalReference(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<"openai-completions">,
	withThinking: boolean,
): ModelSpec<"openai-completions"> | undefined {
	const canonical = resolveModelReference(defaults.id, getBundledModelReferenceIndex()) as
		| ModelSpec<"openai-completions">
		| undefined;
	if (!canonical) return undefined;
	const contextWindow = canonical.contextWindow ?? defaults.contextWindow;
	return {
		...defaults,
		name: toModelName(entry.name, canonical.name ?? defaults.name),
		reasoning: canonical.reasoning,
		input: canonical.input,
		...(withThinking && canonical.thinking && { thinking: canonical.thinking }),
		contextWindow,
		maxTokens:
			canonical.maxTokens != null && contextWindow != null
				? Math.min(canonical.maxTokens, contextWindow)
				: (canonical.maxTokens ?? defaults.maxTokens),
	};
}

export function gmiCloudModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "gmi-cloud",
		defaultBaseUrl: "https://api.gmi-serving.com/v1",
		cacheProviderId: resolveModelCacheProviderId("gmi-cloud"),
		config,
		requireApiKey: true,
		// Bare `{id}` rows: a bundled gmi-cloud row carries GMI's tariff; resold ids use their canonical row.
		mapModel: (entry, defaults, reference) =>
			reference
				? mapWithBundledReference(entry, defaults, reference)
				: (mapWithCanonicalReference(entry, defaults, true) ?? {
						...defaults,
						name: toModelName(entry.name, defaults.name),
					}),
	});
}

export function groqModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("groq", "https://api.groq.com/openai/v1", config);
}

export function cerebrasModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "cerebras",
		defaultBaseUrl: "https://api.cerebras.ai/v1",
		config,
		requireApiKey: true,
		mapModel: mapWithBundledReference,
	});
}

/** A SambaNova per-token USD rate as per-million; `absent` for a missing field, `undefined` when unreadable. */
function sambanovaRate(value: unknown, absent: number | undefined): number | undefined {
	if (value === undefined || value === null) return absent;
	const parsed = toNumber(value);
	return parsed !== undefined && parsed >= 0 ? Math.round(parsed * 1e12) / 1e6 : undefined;
}

/** An unreadable card stays unpriced (`unknown`) rather than free; an all-zero card is a declared free tier. */
function sambanovaPricing(
	pricing: unknown,
	fallback: TokenCost,
): Pick<ModelSpec<"openai-completions">, "cost" | "pricingStatus"> {
	const rates = isRecord(pricing) ? pricing : {};
	const input = sambanovaRate(rates.prompt, undefined);
	const output = sambanovaRate(rates.completion, undefined);
	const cacheRead = sambanovaRate(rates.input_cache_read, 0);
	const cacheWrite = sambanovaRate(rates.input_cache_write, 0);
	if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) {
		return { cost: fallback, pricingStatus: "unknown" };
	}
	const cost = { input, output, cacheRead, cacheWrite };
	return input + output + cacheRead + cacheWrite === 0 ? { cost, pricingStatus: "free" } : { cost };
}

/** SambaNova Cloud: the keyed live roster replaces the bundled seed; capabilities come from KDL. */
export function sambanovaModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "sambanova",
		defaultBaseUrl: "https://api.sambanova.ai/v1",
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		dynamicModelsAuthoritative: true,
		// The live `pricing` block is the tariff: an explicit `0` must not revert to the seed's rate.
		dynamicCostAuthoritative: true,
		filterModel: (_entry, model) => !isExcludedModel("sambanova", model.id),
		mapModel: (entry, defaults) => ({
			...defaults,
			...sambanovaPricing(entry.pricing, defaults.cost),
			contextWindow: toPositiveNumber(entry.context_length, defaults.contextWindow),
			maxTokens: toPositiveNumber(entry.max_completion_tokens, defaults.maxTokens),
		}),
	});
}

export function huggingfaceModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("huggingface", "https://router.huggingface.co/v1", config);
}

/** Resold ids resolve only against first-party rows: the bare-id index may pick a marked-up gateway row. */
const HELMCODE_RESOLD_VENDORS = ["anthropic", "openai", "google"] as const satisfies readonly GeneratedProvider[];

function createHelmcodeVendorReferenceMap(): Map<string, ModelSpec<"openai-completions">> {
	const references = new Map<string, ModelSpec<"openai-completions">>();
	for (const vendor of HELMCODE_RESOLD_VENDORS) {
		for (const [id, reference] of createBundledReferenceMap<"openai-completions">(vendor)) {
			if (!references.has(id)) references.set(id, reference);
		}
	}
	return references;
}

/** Resold frontier ids take only capability facts and list price from the vendor's bundled row. */
export function helmcodeModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	let vendorReferences: Map<string, ModelSpec<"openai-completions">> | undefined;
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "helmcode",
		defaultBaseUrl: "https://api.helmcode.com/v1",
		config,
		requireApiKey: true,
		filterModel: (_entry, model) => !isExcludedModel("helmcode", model.id),
		mapModel: (entry, defaults, helmcodeReference) => {
			if (helmcodeReference) return mapWithBundledReference(entry, defaults, helmcodeReference);
			const vendor = (vendorReferences ??= createHelmcodeVendorReferenceMap()).get(defaults.id);
			if (!vendor) return mapWithBundledReference(entry, defaults, undefined);
			return {
				...defaults,
				name: toModelName(entry.name, vendor.name),
				reasoning: vendor.reasoning,
				input: vendor.input,
				cost: vendor.cost,
				contextWindow: toPositiveNumber(entry.context_length, vendor.contextWindow),
				maxTokens: toPositiveNumber(entry.max_completion_tokens, vendor.maxTokens),
			};
		},
		// Must live on the manager options: `createModelManager()` prunes the bundled slice from this flag.
		dynamicModelsAuthoritative: true,
	});
}

export function nvidiaModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("nvidia", "https://integrate.api.nvidia.com/v1", config);
}

// Novita reports token prices in 1/10,000 USD per million tokens.
function toNovitaCostPerMillion(value: unknown): number {
	return toPositiveNumber(value, 0) / 10_000;
}

/** Builds Novita's public model-discovery manager. */
export function novitaModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "novita",
		defaultBaseUrl: "https://api.novita.ai/openai/v1",
		config,
		dynamicModelsAuthoritative: true,
		filterModel: (entry, model) =>
			(typeof entry.status !== "number" || entry.status === 1) &&
			!model.id.toLowerCase().startsWith("ai_infer_test") &&
			Array.isArray(entry.endpoints) &&
			entry.endpoints.includes("chat/completions") &&
			toPositiveNumber(entry.max_output_tokens, 0) > 0,
		mapModel: (entry, defaults, reference) => {
			const name = entry.display_name ?? entry.title ?? entry.name;
			const model = mapWithBundledReference({ ...entry, name }, defaults, reference);
			const cacheRead = isRecord(entry.pricing) ? entry.pricing.input_cache_read : undefined;
			return {
				...model,
				reasoning: Array.isArray(entry.features) ? entry.features.includes("reasoning") : model.reasoning,
				supportsTools: Array.isArray(entry.features) && entry.features.includes("function-calling"),
				input: toInputCapabilities(entry.input_modalities),
				cost: {
					input: toNovitaCostPerMillion(entry.input_token_price_per_m),
					output: toNovitaCostPerMillion(entry.output_token_price_per_m),
					cacheRead: toNovitaCostPerMillion(isRecord(cacheRead) ? cacheRead.price_per_m : undefined),
					cacheWrite: 0,
				},
				contextWindow: toPositiveNumber(entry.context_size, model.contextWindow),
				maxTokens: toPositiveNumber(entry.max_output_tokens, model.maxTokens),
			};
		},
	});
}

export const DEEPINFRA_BASE_URL = "https://api.deepinfra.com/v1/openai";
/** `filter=with_meta` attaches per-model metadata; `sort_by=omp` asks for omp-priority order. */
const DEEPINFRA_MODELS_QUERY = "?filter=with_meta&sort_by=omp";
const DEEPINFRA_EFFORTS = [Effort.Low, Effort.Medium, Effort.High] as const;

/** Map one DeepInfra catalog entry (USD per 1M tokens) to a chat spec; non-`chat` entries are dropped. */
function mapDeepinfraModel(
	entry: Record<string, unknown>,
	baseUrl: string,
	reference: ModelSpec<"openai-completions"> | undefined,
): ModelSpec<"openai-completions"> | null {
	const id = typeof entry.id === "string" ? entry.id.trim() : "";
	if (!id) return null;
	const metadata = isRecord(entry.metadata) ? entry.metadata : {};
	const tags = Array.isArray(metadata.tags) ? metadata.tags.filter(tag => typeof tag === "string") : [];
	if (!tags.includes("chat")) return null;
	const pricing = isRecord(metadata.pricing) ? metadata.pricing : {};
	// DeepInfra bills `pricing * (1 - discount)` for a promotional discount in (0, 1); `pricing.*` is list price.
	const discount = toNumber(metadata.discount);
	const discountMultiplier = discount !== undefined && discount > 0 && discount < 1 ? 1 - discount : 1;
	const thinking: ThinkingConfig | undefined = tags.includes("reasoning_effort")
		? { mode: "effort", efforts: [...DEEPINFRA_EFFORTS] }
		: undefined;
	const contextWindow = toPositiveNumber(metadata.context_length, reference?.contextWindow ?? null);
	// `metadata.max_tokens` mirrors the context window today; trust it as an output cap only when strictly below.
	const liveMaxTokens = toPositiveNumber(metadata.max_tokens, 0);
	const hasLiveOutputCap = contextWindow !== null && liveMaxTokens > 0 && liveMaxTokens < contextWindow;
	// A reference cap from a larger canonical deployment must stay inside DeepInfra's window.
	const referenceMaxTokens = reference?.maxTokens ?? null;
	const maxTokens = hasLiveOutputCap
		? liveMaxTokens
		: referenceMaxTokens !== null && contextWindow !== null
			? Math.min(referenceMaxTokens, contextWindow)
			: referenceMaxTokens;
	// A same-id runner reference's kind is not evidence that chat discovery advertised it.
	const { kind: _inheritedKind, ...chatReference } = reference ?? {};
	return {
		...chatReference,
		id,
		name: reference?.name ?? id,
		api: "openai-completions",
		provider: "deepinfra",
		baseUrl,
		reasoning: tags.includes("reasoning") || tags.includes("reasoning_effort"),
		...(thinking ? { thinking } : {}),
		input: tags.includes("vision") || tags.includes("vlm") ? ["text", "image"] : ["text"],
		cost: {
			input: toPositiveNumber(pricing.input_tokens, 0) * discountMultiplier,
			output: toPositiveNumber(pricing.output_tokens, 0) * discountMultiplier,
			cacheRead: toPositiveNumber(pricing.cache_read_tokens, 0) * discountMultiplier,
			cacheWrite: 0,
		},
		contextWindow,
		maxTokens,
	};
}

/** Bespoke fetch: the shared helper cannot send the query and re-sorts by id; dedupe keeps the first row. */
async function fetchDeepinfraModels(
	baseUrl: string,
	references: Map<string, ModelSpec<"openai-completions">>,
	apiKey: string | undefined,
	fetch?: FetchImpl,
): Promise<ModelSpec<"openai-completions">[] | null> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
	const fetchImpl = discoveryFetch(fetch);
	let payload: unknown;
	try {
		const response = await withOpenAICompatibleDiscoveryTimeout(
			DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
			signal => fetchImpl(`${baseUrl}/models${DEEPINFRA_MODELS_QUERY}`, { method: "GET", headers, signal }),
		);
		if (!response.ok) return null;
		payload = await response.json();
	} catch {
		return null;
	}
	if (!isRecord(payload) || !Array.isArray(payload.data)) return null;
	const models = new Map<string, ModelSpec<"openai-completions">>();
	for (const entry of payload.data) {
		if (!isRecord(entry)) continue;
		const reference = typeof entry.id === "string" ? references.get(entry.id) : undefined;
		const mapped = mapDeepinfraModel(entry, baseUrl, reference);
		if (mapped && !models.has(mapped.id)) models.set(mapped.id, mapped);
	}
	return [...models.values()];
}

/** DeepInfra's catalog endpoint is public, so discovery works without an API key. */
export function deepinfraModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = (config?.baseUrl ?? DEEPINFRA_BASE_URL).replace(/\/$/, "");
	const references = createBundledReferenceMap<"openai-completions">("deepinfra");
	return {
		providerId: "deepinfra",
		dynamicModelsAuthoritative: true,
		// `vision`/`vlm` tags are the whole truth for modality on this host.
		dynamicInputAuthoritative: true,
		fetchDynamicModels: () => fetchDeepinfraModels(baseUrl, references, apiKey, config?.fetch),
	};
}

export const CORALBRICKS_BASE_URL = "https://inference.coralbricks.ai/v1";

/** A live per-million price; missing or negative falls back to the reference, an explicit `0` is a real price. */
function coralRate(value: unknown, fallback: number): number {
	const parsed = toNumber(value);
	return parsed !== undefined && parsed >= 0 ? parsed : fallback;
}

/** Non-chat rows are dropped; live capability flags and reasoning controls override the reference. */
function mapCoralbricksModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<"openai-completions">,
	reference: ModelSpec<"openai-completions"> | undefined,
): ModelSpec<"openai-completions"> | null {
	if (entry.supports_chat === false) return null;
	const pricing = isRecord(entry.pricing) ? entry.pricing : {};
	const { kind: _inheritedKind, ...chatReference } = reference ?? {};
	const hasReasoningFlag = typeof entry.supports_reasoning === "boolean";
	const reasoning = hasReasoningFlag
		? entry.supports_reasoning === true
		: (reference?.reasoning ?? defaults.reasoning);
	const controls = isRecord(entry.reasoning) ? entry.reasoning : undefined;
	const wireEfforts = controls?.supported_efforts;
	let thinking = reasoning ? reference?.thinking : undefined;
	let compat = reference?.compat;
	if (reasoning && Array.isArray(wireEfforts)) {
		const efforts = knownEffortLadder(wireEfforts);
		// `none` is the server's off default, not an Effort (nor `minimal`).
		const defaultLevel = efforts?.find(effort => effort === controls?.default_effort);
		thinking = efforts && {
			mode: "effort",
			efforts,
			...(defaultLevel !== undefined && { defaultLevel }),
			...(typeof controls?.mandatory === "boolean" && { requiresEffort: controls.mandatory }),
		};
	}
	if (hasReasoningFlag || Array.isArray(wireEfforts)) {
		// An explicit empty/unknown vocabulary must not regrow a guessed dial from identity or KDL.
		compat = { ...compat, trustExplicitThinkingOnly: true };
	}
	if (reasoning && controls) {
		if (controls.mandatory === true || controls.disable === null) {
			compat = { ...compat, reasoningDisableMode: "lowest-effort" };
		} else if (isRecord(controls.disable) && controls.disable.reasoning_effort === "none") {
			compat = { ...compat, reasoningDisableMode: "none-effort" };
		}
	}
	const input: InputModality[] =
		entry.supports_image_input === true
			? ["text", "image"]
			: entry.supports_image_input === false
				? ["text"]
				: (reference?.input ?? defaults.input);
	return {
		...defaults,
		...chatReference,
		id: defaults.id,
		name: reference?.name ?? defaults.name,
		api: defaults.api,
		provider: defaults.provider,
		baseUrl: defaults.baseUrl,
		reasoning,
		thinking,
		compat,
		input,
		...(typeof entry.supports_tools === "boolean" ? { supportsTools: entry.supports_tools } : {}),
		cost: {
			input: coralRate(pricing.input_per_m, reference?.cost.input ?? 0),
			output: coralRate(pricing.output_per_m, reference?.cost.output ?? 0),
			cacheRead: coralRate(pricing.cached_input_per_m, reference?.cost.cacheRead ?? 0),
			cacheWrite: coralRate(pricing.cache_write_per_m, reference?.cost.cacheWrite ?? 0),
		},
		contextWindow: toPositiveNumber(entry.context_length, reference?.contextWindow ?? null),
		maxTokens: reference?.maxTokens ?? null,
	};
}

/**
 * CoralBricks: `/v1/models` is key-protected; with a key, live rows are
 * authoritative over the bundle. The subscription plan shares the gateway and
 * mapping, so it reuses this manager under its own provider id and cache
 * namespace.
 */
export function coralbricksModelManagerOptions(
	config?: ProviderConfig,
	providerId: "coralbricks" | "coralbricks-subscription" = "coralbricks",
): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId,
		defaultBaseUrl: CORALBRICKS_BASE_URL,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		dynamicModelsAuthoritative: true,
		dynamicReasoningAuthoritative: true,
		// `supports_image_input` is the whole truth for modality (unsupported content answers 400).
		dynamicInputAuthoritative: true,
		// The live `pricing` block is the tariff; an explicit `0` must not revert to the bundle.
		dynamicCostAuthoritative: true,
		mapModel: mapCoralbricksModel,
	});
}

const XAI_BASE_URL = "https://api.x.ai/v1";

export function xaiModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-responses"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-responses",
		providerId: "xai",
		defaultBaseUrl: XAI_BASE_URL,
		config,
		requireApiKey: true,
		mapModel: mapWithBundledReference,
		// Completions → Responses migration: drop cached rows whose stale `api` would win until TTL expiry.
		dropCachedModelIdsOnStaticMismatch: getBundledModels("xai").map(model => model.id),
	});
}

type XaiResponsesCompat = NonNullable<ModelSpec<"openai-responses">["compat"]>;

/** Effort remaps belong only on effort-capable rows; off-allowlist reasoners omit the wire param. */
function setXaiReasoningEffortMap(compat: XaiResponsesCompat, id: string, effortCapable: boolean): XaiResponsesCompat {
	if (effortCapable) {
		compat.reasoningEffortMap = { ...xaiResponsesReasoningEffortMap(id) };
	} else {
		delete compat.reasoningEffortMap;
	}
	return compat;
}

function withXaiOAuthCompatDefaults(model: ModelSpec<"openai-responses">): ModelSpec<"openai-responses"> {
	const compat = {
		...model.compat,
		includeEncryptedReasoning: model.compat?.includeEncryptedReasoning ?? true,
		filterReasoningHistory: model.compat?.filterReasoningHistory ?? false,
		supportsImageDetailOriginal: model.compat?.supportsImageDetailOriginal ?? false,
		omitReasoningEffort: model.compat?.omitReasoningEffort ?? resolveModelPolicy(model).compat.omitReasoningEffort,
	};
	return { ...model, compat };
}

/** Bake xAI Responses effort-dial facts onto a spec: api.x.ai rejects `reasoning.effort` off the allowlist. */
export function applyXaiResponsesThinkingPolicy(model: ModelSpec<"openai-responses">): ModelSpec<"openai-responses"> {
	const effortCapable =
		model.compat?.supportsReasoningEffort ?? resolveModelPolicy(model).compat.supportsReasoningEffort;
	const compat = {
		...model.compat,
		supportsReasoningEffort: effortCapable,
		omitReasoningEffort: model.compat?.omitReasoningEffort ?? !effortCapable,
	};
	return { ...model, compat: setXaiReasoningEffortMap(compat, model.id, effortCapable) };
}

/** Curated xai-oauth fields win; `maxTokens` mirrors the context window (the OAuth surface publishes none). */
function mergeCuratedIntoModel(
	base: ModelSpec<"openai-responses">,
	curated: ModelSpec<"openai-responses">,
): ModelSpec<"openai-responses"> {
	const effortCapable =
		curated.compat?.supportsReasoningEffort ??
		resolveModelPolicy({ ...base, id: curated.id, provider: "xai-oauth" }).compat.supportsReasoningEffort;
	const compat = {
		...base.compat,
		includeEncryptedReasoning: base.compat?.includeEncryptedReasoning ?? true,
		filterReasoningHistory: false,
		supportsImageDetailOriginal: base.compat?.supportsImageDetailOriginal ?? false,
		omitReasoningEffort: !effortCapable,
		supportsReasoningEffort: effortCapable,
	};
	return {
		...base,
		contextWindow: curated.contextWindow ?? base.contextWindow,
		maxTokens: curated.contextWindow ?? base.maxTokens,
		name: curated.name,
		reasoning: curated.reasoning,
		input: curated.input,
		compat: setXaiReasoningEffortMap(compat, curated.id, effortCapable),
	};
}

/** Drop exclusions and runner ids, overlay curated rows, inject missing curated ids from the first surviving row. */
function applyXAIOAuthCuration(dynamic: readonly ModelSpec<"openai-responses">[]): ModelSpec<"openai-responses">[] {
	const curatedModels: ModelSpec<"openai-responses">[] = [];
	const runnerIds = new Set<string>();
	for (const seed of seedModels("xai-oauth")) {
		if (isResponsesSeed(seed)) curatedModels.push(seed);
		else runnerIds.add(seed.id);
	}
	const filtered = dynamic.filter(e => !runnerIds.has(e.id) && !isExcludedModel("xai-oauth", e.id));
	const byId = new Map(filtered.map(e => [e.id, e]));
	const template = filtered[0];
	const curatedFirst: ModelSpec<"openai-responses">[] = [];
	for (const curated of curatedModels) {
		const base = byId.get(curated.id) ?? (template && { ...template, id: curated.id, name: curated.id });
		if (base) curatedFirst.push(mergeCuratedIntoModel(base, curated));
	}
	const curatedIds = new Set(curatedModels.map(c => c.id));
	return [...curatedFirst, ...filtered.filter(e => !curatedIds.has(e.id)).map(withXaiOAuthCompatDefaults)];
}

function isResponsesSeed(seed: ModelSpec<Api>): seed is ModelSpec<"openai-responses"> {
	return seed.api === "openai-responses";
}

/** Render the xai-oauth KDL seed as the static runtime fallback. */
export function buildXaiOAuthStaticSeed(baseUrl?: string): ModelSpec<Api>[] {
	const resolvedBaseUrl = baseUrl ?? XAI_BASE_URL;
	return seedModels("xai-oauth").map(seed => {
		if (!isResponsesSeed(seed)) return { ...seed, baseUrl: resolvedBaseUrl };
		const base: ModelSpec<"openai-responses"> = {
			...seed,
			baseUrl: resolvedBaseUrl,
			compat: { reasoningEffortMap: xaiResponsesReasoningEffortMap(seed.id) },
		};
		return mergeCuratedIntoModel(base, seed);
	});
}

export function xaiOAuthModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	const base = createOpenAICompatibleModelManagerOptions({
		api: "openai-responses",
		providerId: "xai-oauth",
		defaultBaseUrl: XAI_BASE_URL,
		config,
		requireApiKey: true,
		mapModel: mapWithBundledReference,
	});
	// Seeds the picker before OAuth tokens resolve (discovery is gated on `config.apiKey` at construction).
	const staticModels = buildXaiOAuthStaticSeed(config?.baseUrl ?? XAI_BASE_URL);
	const inner = base.fetchDynamicModels;
	if (!inner) return { ...base, staticModels };
	return {
		...base,
		staticModels,
		fetchDynamicModels: async signal => {
			const dynamic = await inner(signal);
			return dynamic == null ? dynamic : applyXAIOAuthCuration(dynamic);
		},
	};
}

export function isLikelyAimlApiChatModelId(id: string): boolean {
	const normalized = id.trim().toLowerCase();
	return normalized !== "" && !isExcludedModel("aimlapi", normalized);
}

export function aimlApiModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "aimlapi",
		defaultBaseUrl: "https://api.aimlapi.com/v1",
		config,
		dynamicModelsAuthoritative: true,
		requireApiKey: true,
		filterModel: (_entry, model) => isLikelyAimlApiChatModelId(model.id),
		mapModel: mapWithBundledReference,
	});
}

export function deepseekModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("deepseek", "https://api.deepseek.com", config);
}

function createSiliconFlowModelManagerOptions(
	providerId: "siliconflow" | "siliconflow-cn",
	defaultBaseUrl: string,
	config?: ProviderConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? defaultBaseUrl;
	return {
		providerId,
		cacheProviderId: resolveModelCacheProviderId(providerId),
		dynamicModelsAuthoritative: true,
		...(apiKey && {
			fetchDynamicModels: async () => {
				// models.dev enrichment for the bare `{id}` rows, bounded so it cannot hold back the endpoint request.
				const descriptor = openAiCompletionsDescriptor(providerId, providerId, defaultBaseUrl, {
					filterModel: () => true,
				});
				const modelsDevReferences = createModelsDevReferenceMap<"openai-completions">(
					await withOpenAICompatibleDiscoveryTimeout(5_000, signal =>
						loadModelsDevModels([descriptor], catalogFetchOf(config), signal),
					),
				);
				return fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: providerId,
					baseUrl,
					apiKey,
					// No per-model type field: non-chat models are dropped by id.
					filterModel: (_entry, model) => {
						const id = model.id.trim().toLowerCase();
						return id.length > 0 && !isExcludedModel("siliconflow", id);
					},
					mapModel: (entry, defaults) => {
						const modelsDevReference = modelsDevReferences.get(defaults.id);
						if (modelsDevReference) return mapWithBundledReference(entry, defaults, modelsDevReference);
						return mapWithCanonicalReference(entry, defaults, false) ?? defaults;
					},
					fetch: config?.fetch,
				});
			},
		}),
	};
}

export function siliconflowModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createSiliconFlowModelManagerOptions("siliconflow", "https://api.siliconflow.com/v1", config);
}

export function siliconflowCnModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createSiliconFlowModelManagerOptions("siliconflow-cn", "https://api.siliconflow.cn/v1", config);
}

export function zhipuCodingPlanModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "zhipu-coding-plan",
		defaultBaseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		dynamicModelsAuthoritative: true,
		mapModel: (_entry, defaults) => {
			const id = defaults.id;
			const thinkingVariant = classifyModel("zhipu-coding-plan", id, { lenient: true }).thinkingVariant === true;
			return {
				...defaults,
				reasoning:
					isGlmReasoningIdentity("zhipu-coding-plan", id, "4.5") || thinkingVariant ? true : defaults.reasoning,
				// Vision-capable families are rule-owned (KDL input-modalities) and corrected at build time.
				input: ["text"],
				compat: {
					thinkingFormat: "zai",
					reasoningContentField: "reasoning_content",
					supportsDeveloperRole: false,
				},
			};
		},
	});
}

/** Fast variants and prices per docs.fireworks.ai/serverless (minus the US-only router). */
const FIREWORKS_FAST_VARIANT_SPECS: ReadonlyArray<{
	base: string;
	name: string;
	cost: { input: number; output: number; cacheRead: number };
}> = [
	{ base: "kimi-k3", name: "Kimi K3 Fast", cost: { input: 4.5, output: 22.5, cacheRead: 0.45 } },
	{ base: "glm-5.3", name: "GLM-5.3 Fast", cost: { input: 2.1, output: 6.6, cacheRead: 0.39 } },
	{ base: "glm-5.2", name: "GLM-5.2 Fast", cost: { input: 2.1, output: 6.6, cacheRead: 0.21 } },
];

/** Project each bundled base spec into its `<id>-fast` variant (Fast routers never appear in discovery). */
export function buildFireworksFastSeed(): ModelSpec<"openai-completions">[] {
	const bundled = createBundledReferenceMap<"openai-completions">("fireworks");
	return FIREWORKS_FAST_VARIANT_SPECS.flatMap(variant => {
		const base = bundled.get(variant.base);
		if (!base) return [];
		return [
			{
				...base,
				id: `${variant.base}${FIREWORKS_FAST_SUFFIX}`,
				name: variant.name,
				cost: { ...variant.cost, cacheWrite: 0 },
			},
		];
	});
}

/** Fireworks DeepSeek V4 takes `reasoning_effort` but rejects the native `thinking` toggle alongside it. */
export function stripFireworksDeepSeekThinkingToggle(
	model: ModelSpec<"openai-completions">,
	publicModelId: string,
): ModelSpec<"openai-completions"> {
	if (!isDeepseekV4Generation("fireworks", publicModelId)) return model;
	const compat = model.compat;
	if (!compat?.extraBody || !("thinking" in compat.extraBody)) return model;
	const { thinking: _thinking, ...extraBody } = compat.extraBody;
	if (Object.keys(extraBody).length > 0) return { ...model, compat: { ...compat, extraBody } };
	const { extraBody: _extraBody, ...nextCompat } = compat;
	return { ...model, compat: nextCompat };
}

/** Paginated control-plane `List Models` (lists on-demand models too); any failure returns null. */
async function fetchFireworksServerlessModels(
	baseUrl: string,
	apiKey: string,
	bundledReferences: (publicModelId: string) => ModelSpec<"openai-completions"> | undefined,
	config?: ProviderConfig,
): Promise<ModelSpec<"openai-completions">[] | null> {
	// Both loaders share one in-flight models.dev request.
	const fetch = catalogFetchOf(config);
	const [modelsDevReferences, fireworksRows] = await Promise.all([
		loadModelsDevReferences<"openai-completions">(fetch),
		loadModelsDevModels(FIREWORKS_MODELS_DEV_DESCRIPTORS, fetch),
	]);
	// models.dev keys Fireworks rows by wire id, so they are re-keyed to public ids.
	const fireworksCosts = new Map(fireworksRows.map(model => [toFireworksPublicModelId(model.id), model.cost]));
	let origin: string;
	try {
		origin = new URL(baseUrl).origin;
	} catch {
		return null;
	}
	const fetchImpl = discoveryFetch(config?.fetch);
	const collected = new Map<string, ModelSpec<"openai-completions">>();
	let pageToken = "";
	for (let page = 0; page < 25; page++) {
		const url = new URL(`${origin}/v1/accounts/fireworks/models`);
		url.searchParams.set("filter", "supports_serverless=true");
		url.searchParams.set("pageSize", "200");
		if (pageToken) url.searchParams.set("pageToken", pageToken);
		let payload: unknown;
		try {
			const response = await fetchImpl(url.toString(), {
				method: "GET",
				headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
			});
			if (!response.ok) return null;
			payload = await response.json();
		} catch {
			return null;
		}
		if (!isRecord(payload)) return null;
		for (const record of Array.isArray(payload.models) ? payload.models : []) {
			if (!isRecord(record) || toBoolean(record.supportsServerless) !== true) continue;
			if (typeof record.state === "string" && record.state !== "READY") continue;
			// `name` is the resource name, e.g. `accounts/fireworks/models/kimi-k2p7-code`.
			const id = typeof record.name === "string" && toFireworksPublicModelId(record.name);
			if (!id) continue;
			const reference = modelsDevReferences.get(id) ?? bundledReferences(id);
			const model: ModelSpec<"openai-completions"> = {
				...reference,
				id,
				name: toModelName(record.displayName, reference?.name ?? id),
				api: "openai-completions",
				provider: "fireworks",
				baseUrl,
				// No reasoning bit on the control plane; every serverless chat LLM Fireworks ships reasons.
				reasoning: reference?.reasoning ?? true,
				input: toBoolean(record.supportsImageInput) === true ? ["text", "image"] : (reference?.input ?? ["text"]),
				cost: fireworksCosts.get(id) ?? reference?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: toPositiveNumber(record.contextLength, reference?.contextWindow ?? null),
				// No max-output budget either; output caps are rule-owned (providers/fireworks.kdl).
				maxTokens: reference?.maxTokens ?? null,
				...(toBoolean(record.supportsTools) === false ? { supportsTools: false } : {}),
			};
			collected.set(id, stripFireworksDeepSeekThinkingToggle(model, id));
		}
		pageToken = typeof payload.nextPageToken === "string" ? payload.nextPageToken : "";
		if (!pageToken) break;
	}
	return Array.from(collected.values());
}

function createModelsDevReferenceMap<TApi extends Api>(
	models: readonly ModelSpec<Api>[],
): Map<string, ModelSpec<TApi>> {
	const references = new Map<string, ModelSpec<TApi>>();
	for (const model of models) {
		const candidate = model as ModelSpec<TApi>;
		if (!isBareIdReferenceProvider(candidate.provider)) continue;
		const existing = references.get(candidate.id);
		if (
			!existing ||
			(candidate.contextWindow ?? 0) > (existing.contextWindow ?? 0) ||
			(candidate.contextWindow === existing.contextWindow && (candidate.maxTokens ?? 0) > (existing.maxTokens ?? 0))
		) {
			references.set(candidate.id, candidate);
		}
	}
	return references;
}

/** models.dev rows for `descriptors`; empty when the catalog is unavailable (optional enrichment). */
function loadModelsDevModels(
	descriptors: readonly ModelsDevProviderDescriptor[],
	fetchImpl?: FetchImpl,
	signal?: AbortSignal,
): Promise<ModelSpec<Api>[]> {
	return fetchWellKnownModels(fetchImpl, signal)
		.then(payload => mapModelsDevToModels(payload as Record<string, unknown>, descriptors))
		.catch(() => []);
}

async function loadModelsDevReferences<TApi extends Api>(fetchImpl?: FetchImpl): Promise<Map<string, ModelSpec<TApi>>> {
	return createModelsDevReferenceMap<TApi>(await loadModelsDevModels(MODELS_DEV_PROVIDER_DESCRIPTORS, fetchImpl));
}

/** Fireworks' own models.dev rows, for pricing only; unpriced rows are skipped, a published zero wins. */
const FIREWORKS_MODELS_DEV_DESCRIPTORS: readonly ModelsDevProviderDescriptor[] = [
	openAiCompletionsDescriptor("fireworks-ai", "fireworks", "https://api.fireworks.ai/inference/v1", {
		// `mapModelsDevToModels` maps an absent price to zeros, so tell them apart on the raw row.
		filterModel: (_id, raw) => typeof raw.cost?.input === "number" || typeof raw.cost?.output === "number",
	}),
];

export function fireworksModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const bundledReferences = createReferenceResolver(() =>
		createBundledReferenceMap<"openai-completions">("fireworks"),
	);
	const baseUrl = config?.baseUrl ?? "https://api.fireworks.ai/inference/v1";
	return {
		providerId: "fireworks",
		...(apiKey && {
			fetchDynamicModels: () => fetchFireworksServerlessModels(baseUrl, apiKey, bundledReferences, config),
		}),
	};
}

/** Fire Pass `fpk_…` keys do not authorize `/v1/models`, so the bundled catalog is canonical. */
export function firepassModelManagerOptions(_config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return { providerId: "firepass" };
}

/** `/v1/serverless/models` prices a row per SKU, in USD per 1M tokens; undefined when the row lists no token price. */
function fireworksSkuCost(pricing: unknown): TokenCost | undefined {
	if (!Array.isArray(pricing)) return undefined;
	const cost: TokenCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	for (const price of pricing) {
		if (!isRecord(price)) continue;
		const amount = toNumber(price.amount) ?? 0;
		if (price.sku === "LLM input tokens (uncached)") cost.input = amount;
		else if (price.sku === "LLM input tokens (cached)") cost.cacheRead = amount;
		else if (price.sku === "LLM output tokens") cost.output = amount;
	}
	return cost.input > 0 || cost.output > 0 ? cost : undefined;
}

/** Id suffix of each Nexus serving lane → its label. Lane rows reuse the base model's display name. */
const FIREWORKS_NEXUS_LANES: Readonly<Record<string, string>> = {
	ultrafast: "Ultrafast",
	fast: "Fast",
	flex: "Flex",
	us: "US",
};

/**
 * The models the key's plan may call (Pro/Team: the `auto` router; Ultra/Enterprise:
 * open models and their serving lanes too). A lane with its own router id is its own
 * model; Priority is a request flag, so its row folds into the row sharing its id.
 */
async function fetchFireworksNexusModels(
	baseUrl: string,
	apiKey: string,
	referenceFor: (id: string) => ModelSpec<"openai-completions"> | undefined,
	fetch: FetchImpl | undefined,
): Promise<ModelSpec<"openai-completions">[] | null> {
	const origin = URL.parse(baseUrl)?.origin;
	if (!origin) return null;
	const priority = new Map<string, { model: ModelSpec<"openai-completions">; cost: TokenCost | undefined }>();
	const models = await fetchOpenAICompatibleModels({
		api: "openai-completions",
		provider: "fireworks-nexus",
		baseUrl: `${origin}/v1/serverless`,
		apiKey,
		fetch,
		mapModel: (entry: OpenAICompatibleModelRecord & Record<string, unknown>, defaults) => {
			// Nexus plans get 403 on the spot lanes (`spot`, `flex-spot`).
			if (typeof entry.serverless_mode === "string" && entry.serverless_mode.endsWith("spot")) return null;
			// Embedding, rerank and media rows cannot run on `/chat/completions`.
			if (Array.isArray(entry.output_modalities) && !entry.output_modalities.includes("text")) return null;
			const wireId = typeof entry.usage_identifier === "string" ? entry.usage_identifier : defaults.id;
			const id = toFireworksPublicModelId(wireId);
			if (isExcludedModel("fireworks-nexus", id)) return null;

			const suffix = id.slice(id.lastIndexOf("-") + 1);
			const lane = Object.hasOwn(FIREWORKS_NEXUS_LANES, suffix) ? FIREWORKS_NEXUS_LANES[suffix] : undefined;
			const baseId = lane ? id.slice(0, -suffix.length - 1) : id;
			const ownReference = referenceFor(id) ?? referenceFor(baseId);
			// A dated snapshot has its undated model's capabilities, but must not take its name.
			const reference = ownReference ?? referenceFor(baseId.replace(SNAPSHOT_SUFFIX_PATTERN, ""));
			const name = toModelName(entry.display_name, ownReference?.name ?? id);
			const cost = fireworksSkuCost(entry.pricing);
			const model: ModelSpec<"openai-completions"> = {
				...defaults,
				id,
				...(wireId !== id && { requestModelId: wireId }),
				name: lane && !name.endsWith(lane) && !name.endsWith(`(${lane})`) ? `${name} (${lane})` : name,
				baseUrl,
				// The list has no reasoning bit; an unknown model must not get a made-up effort ladder.
				reasoning: reference?.reasoning ?? false,
				input: Array.isArray(entry.input_modalities)
					? entry.input_modalities.includes("image")
						? ["text", "image"]
						: ["text"]
					: (reference?.input ?? defaults.input),
				cost: cost ?? reference?.cost ?? defaults.cost,
				contextWindow: toPositiveNumber(entry.context_length, reference?.contextWindow ?? null),
				maxTokens: reference?.maxTokens ?? null,
				...(reference?.tokenizer && { tokenizer: reference.tokenizer }),
				...(toBoolean(entry.supports_tools) === false && { supportsTools: false }),
			};
			if (entry.service_tier !== "priority") return model;
			priority.set(id, { model, cost });
			return null;
		},
	});
	if (!models) return null;
	for (const model of models) {
		const lane = priority.get(model.id);
		if (!lane) continue;
		priority.delete(model.id);
		model.serviceTiers = ["priority"];
		if (lane.cost && model.cost.input > 0) {
			model.serviceTierCost = { priority: lane.cost.input / model.cost.input };
		}
	}
	// A model served on Priority alone is already listed at its Priority price.
	for (const { model } of priority.values()) models.push({ ...model, serviceTiers: ["priority"] });
	return models;
}

export function fireworksNexusModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? getDefaultModelDiscoveryBaseUrl("fireworks-nexus")!;
	const staticModels = seedModels<"openai-completions">("fireworks-nexus");
	const referenceFor = createReferenceResolver(() => {
		const references = createBundledReferenceMap<"openai-completions">("fireworks");
		for (const seed of staticModels) references.set(seed.id, seed);
		return references;
	});
	return {
		providerId: "fireworks-nexus",
		staticModels,
		dynamicModelsAuthoritative: true,
		cacheProviderId: resolveModelCacheProviderId("fireworks-nexus", { apiKey, baseUrl }),
		...(apiKey && {
			fetchDynamicModels: () => fetchFireworksNexusModels(baseUrl, apiKey, referenceFor, config?.fetch),
		}),
	};
}

const CLINEPASS_FALLBACK_CONTEXT_WINDOW = 128_000;
const CLINEPASS_FALLBACK_MAX_TOKENS = 8_192;

function buildClinePassFallbackModel(id: string): ModelSpec<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "cline-pass",
		baseUrl: CLINEPASS_API_BASE_URL,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: CLINEPASS_FALLBACK_CONTEXT_WINDOW,
		maxTokens: CLINEPASS_FALLBACK_MAX_TOKENS,
	};
}

/** OpenRouter catalog entry (Cline's own enrichment), consulted only for ids with no upstream reference. */
type ClinePassLiveCatalogEntry = Partial<
	Pick<ModelSpec<"openai-completions">, "name" | "contextWindow" | "maxTokens" | "cost" | "reasoning" | "input">
>;

interface ClinePassLiveCatalog {
	byId: ReadonlyMap<string, ClinePassLiveCatalogEntry>;
	bySlug: ReadonlyMap<string, ClinePassLiveCatalogEntry>;
}

function parsePerTokenRate(value: unknown): number {
	return parseFloat(String(value ?? "0")) * 1_000_000;
}

/** Enrichment tier, never authoritative: any failure degrades to the bundled path. */
async function fetchClinePassLiveCatalog(fetchImpl: FetchImpl): Promise<ClinePassLiveCatalog | undefined> {
	try {
		const response = await withOpenAICompatibleDiscoveryTimeout(5_000, signal =>
			fetchImpl("https://openrouter.ai/api/v1/models", { signal }),
		);
		if (!response.ok) return undefined;
		const payload: unknown = await response.json();
		if (!isRecord(payload) || !Array.isArray(payload.data)) return undefined;
		const byId = new Map<string, ClinePassLiveCatalogEntry>();
		const bySlug = new Map<string, ClinePassLiveCatalogEntry>();
		for (const raw of payload.data) {
			if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) continue;
			const pricing = isRecord(raw.pricing) ? raw.pricing : undefined;
			const topProvider = isRecord(raw.top_provider) ? raw.top_provider : undefined;
			const params = Array.isArray(raw.supported_parameters) ? raw.supported_parameters : undefined;
			const modality = String(isRecord(raw.architecture) ? (raw.architecture.modality ?? "") : "");
			const contextWindow = toPositiveNumber(raw.context_length, 0);
			const maxTokens = toPositiveNumber(topProvider?.max_completion_tokens, 0);
			const entry: ClinePassLiveCatalogEntry = {
				...(typeof raw.name === "string" && raw.name ? { name: raw.name.replace(/^[^:]+:\s*/, "") } : {}),
				...(contextWindow > 0 ? { contextWindow } : {}),
				...(maxTokens > 0 ? { maxTokens } : {}),
				...(pricing
					? {
							cost: {
								input: parsePerTokenRate(pricing.prompt),
								output: parsePerTokenRate(pricing.completion),
								cacheRead: parsePerTokenRate(pricing.input_cache_read),
								cacheWrite: parsePerTokenRate(pricing.input_cache_write),
							},
						}
					: {}),
				...(params ? { reasoning: params.includes("reasoning") } : {}),
				...(modality
					? { input: modality.includes("image") ? (["text", "image"] as const) : (["text"] as const) }
					: {}),
			};
			byId.set(raw.id, entry);
			// Roster ids are lab-less slugs ("glm-5.2"), so the catalog is also keyed by its last id segment.
			const slug = raw.id.split("/").at(-1);
			if (slug) bySlug.set(slug, entry);
		}
		return byId.size > 0 ? { byId, bySlug } : undefined;
	} catch {
		return undefined;
	}
}

function buildCuratedClinePassModel(
	id: string,
	tier: "subscription" | "free",
): ModelSpec<"openai-completions"> | undefined {
	const metadata = getClinePassModelMetadata(id);
	if (!metadata || metadata.tier !== tier) return undefined;
	return {
		...buildClinePassFallbackModel(id),
		name: metadata.name,
		contextWindow: metadata.contextWindow,
		maxTokens: metadata.maxTokens,
		input: metadata.input,
		cost: metadata.cost,
		reasoning: metadata.reasoning,
		thinking: metadata.thinking,
		compat: {
			...(metadata.thinking === undefined ? { supportsReasoningEffort: false } : {}),
			...(tier === "free" ? { wireModelIdMode: "raw" as const } : {}),
		},
	};
}

/** A bundled reference pointing back at ClinePass encodes regen fallback constants, so it counts as none. */
function resolveClinePassUpstreamReference(id: string): ModelSpec<Api> | undefined {
	const reference = resolveModelReference(id, getBundledModelReferenceIndex());
	return reference && reference.provider !== "cline-pass" ? reference : undefined;
}

/** Subscription rows carry the upstream list price (#5598: an all-$0 roster reads as "free"). */
function buildClinePassSubscriptionModel(
	id: string,
	references: ReadonlyMap<string, ModelSpec<"openai-completions">>,
	liveCatalog?: ClinePassLiveCatalog,
): ModelSpec<"openai-completions"> {
	const curated = buildCuratedClinePassModel(id, "subscription");
	if (curated) return curated;
	// Effort control comes from the ClinePass KDL rules, never from compat baked into an earlier bundle row.
	const { compat: _bakedCompat, ...base } = references.get(id) ?? buildClinePassFallbackModel(id);
	const upstream = resolveClinePassUpstreamReference(id);
	// A bundled entry with the fallback limit pair was written by a regen with no upstream data.
	const baseLimitsAreFallback =
		base.contextWindow === CLINEPASS_FALLBACK_CONTEXT_WINDOW && base.maxTokens === CLINEPASS_FALLBACK_MAX_TOKENS;
	if (upstream) {
		const cost = costReference(id, upstream)?.cost ?? base.cost;
		// Known to the bundle with real limits: overlay the list price only; otherwise enrich fully.
		return references.has(id) && !baseLimitsAreFallback
			? { ...base, cost }
			: {
					...base,
					name: references.has(id) ? base.name : upstream.name,
					reasoning: upstream.reasoning,
					input: upstream.input,
					cost,
					contextWindow: upstream.contextWindow,
					maxTokens: upstream.maxTokens,
					...(upstream.reasoning ? {} : { thinking: undefined }),
				};
	}
	const live = liveCatalog?.bySlug.get(id);
	if (!live) return base;
	return {
		...base,
		...(live.name ? { name: live.name } : {}),
		...(live.contextWindow ? { contextWindow: live.contextWindow } : {}),
		...(live.maxTokens ? { maxTokens: live.maxTokens } : {}),
		// Zero legs mean "unpriced upstream", not "free".
		...(live.cost && (live.cost.input > 0 || live.cost.output > 0) ? { cost: live.cost } : {}),
		...(live.reasoning !== undefined ? { reasoning: live.reasoning } : {}),
		...(live.input ? { input: live.input } : {}),
		...(live.reasoning === false ? { thinking: undefined } : {}),
	};
}

/** Free-tier OpenRouter-style ids at $0: limits from upstream or live catalog, raw wire id, no inherited compat. */
function buildClinePassFreeModel(id: string, liveCatalog?: ClinePassLiveCatalog): ModelSpec<"openai-completions"> {
	const curated = buildCuratedClinePassModel(id, "free");
	if (curated) return curated;
	const upstream = resolveClinePassUpstreamReference(id);
	// Full id before slug: the official client's own lookup order.
	const live = liveCatalog?.byId.get(id) ?? liveCatalog?.bySlug.get(id.split("/").at(-1) ?? id);
	// Strip reference free markers (e.g. "Laguna S 2.1 (free)") before applying our single suffix.
	const baseName = (upstream?.name ?? live?.name ?? id.split("/").at(-1) ?? id)
		.replace(/\s*\(free\)\s*$/i, "")
		.replace(/:free$/i, "")
		.trim();
	const fallback = buildClinePassFallbackModel(id);
	return {
		...fallback,
		name: `${baseName || id} (free)`,
		reasoning: upstream?.reasoning ?? live?.reasoning ?? fallback.reasoning,
		input: upstream?.input ?? live?.input ?? fallback.input,
		contextWindow: upstream?.contextWindow ?? live?.contextWindow ?? fallback.contextWindow,
		maxTokens: upstream?.maxTokens ?? live?.maxTokens ?? fallback.maxTokens,
		// The cline-pass rules trust only explicit thinking, so a copied ladder would surface.
		thinking: undefined,
		compat: { supportsReasoningEffort: false, wireModelIdMode: "raw" },
	};
}

async function fetchClinePassModels(
	fetchImpl: FetchImpl,
	references: ReadonlyMap<string, ModelSpec<"openai-completions">>,
): Promise<ModelSpec<"openai-completions">[]> {
	const [response, liveCatalog] = await Promise.all([
		withOpenAICompatibleDiscoveryTimeout(5_000, signal =>
			fetchImpl(`${CLINEPASS_API_BASE_URL}/ai/cline/recommended-models`, {
				signal,
				headers: clinePassClientHeaders(),
			}),
		),
		fetchClinePassLiveCatalog(fetchImpl),
	]);
	if (!response.ok) {
		throw new Error(`Failed to fetch ClinePass models: HTTP ${response.status}`);
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.clinePass)) {
		throw new Error("ClinePass model catalog response is missing clinePass");
	}
	const models = new Map<string, ModelSpec<"openai-completions">>();
	for (const entry of payload.clinePass) {
		if (!isRecord(entry) || typeof entry.id !== "string") continue;
		const wireId = entry.id.trim();
		if (!wireId.startsWith("cline-pass/")) continue;
		const id = toClinePassPublicModelId(wireId).trim();
		if (id) models.set(id, buildClinePassSubscriptionModel(id, references, liveCatalog));
	}
	if (models.size === 0) {
		throw new Error("ClinePass model catalog contains no valid model IDs");
	}
	// Optional free overlay: pass ids win collisions and stay first for the registry's fallback.
	for (const entry of Array.isArray(payload.free) ? payload.free : []) {
		if (!isRecord(entry) || typeof entry.id !== "string") continue;
		const id = entry.id.trim();
		if (id && !id.startsWith("cline-pass/") && !models.has(id))
			models.set(id, buildClinePassFreeModel(id, liveCatalog));
	}
	return [...models.values()];
}

/** ClinePass roster (`clinePass` plus optional `free` buckets) from Cline's recommended-models endpoint. */
export function clinePassModelManagerOptions(config?: ModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	const references = createBundledReferenceMap<"openai-completions">("cline-pass");
	const fetchImpl = discoveryFetch(config?.fetch);
	return {
		providerId: "cline-pass",
		dynamicModelsAuthoritative: true,
		fetchDynamicModels: () => fetchClinePassModels(fetchImpl, references),
	};
}

/** Public Serverless rate per million: `cents × 125 / 10000`. */
function waferRate(cents: unknown): number {
	return (toPositiveNumber(cents, 0) * 125) / 10000;
}

/** Wafer passes the body through, so reasoning models need their upstream's native thinking parameter. */
function resolveWaferServerlessThinkingFormat(modelId: string, upstreamProvider: unknown): "zai" | "qwen" | undefined {
	// Parses Wafer's upstream-provider field (vendor spellings), not a model id.
	const upstream = typeof upstreamProvider === "string" ? upstreamProvider.trim().toLowerCase() : "";
	if (upstream) {
		if (/^z[.-]?ai$|zhipu|moonshot|kimi/.test(upstream)) return "zai";
		return /qwen|alibaba|dashscope/.test(upstream) ? "qwen" : undefined;
	}
	// Without the hint only GLM/Kimi need an override; qwen and deepseek resolve from the id downstream.
	const identity = classifyModel("wafer-serverless", modelId, { lenient: true });
	return isGlmReasoningIdentity("wafer-serverless", modelId, "4.5") || identity.class === "kimi" ? "zai" : undefined;
}

export function waferServerlessModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	// Rows keep the configured base URL verbatim (discovery normalizes its own copy).
	const baseUrl = config?.baseUrl ?? "https://pass.wafer.ai/v1";
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "wafer-serverless",
		baseUrl,
		apiKey: config?.apiKey,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		withoutBundledReferences: true,
		mapModel: (entry, defaults) => {
			// The `wafer` envelope carries capabilities and internal wholesale pricing.
			const wafer = isRecord(entry.wafer) ? entry.wafer : {};
			const capabilities = isRecord(wafer.capabilities) ? wafer.capabilities : {};
			const pricing = isRecord(wafer.pricing) ? wafer.pricing : {};
			const reasoning = typeof capabilities.reasoning === "boolean" ? capabilities.reasoning : defaults.reasoning;
			const contextWindow = toPositiveNumber(
				wafer.context_length,
				toPositiveNumber(entry.max_model_len, defaults.contextWindow),
			);
			const thinkingFormat = reasoning
				? resolveWaferServerlessThinkingFormat(defaults.id, wafer.provider)
				: undefined;
			return {
				...defaults,
				name: toModelName(wafer.display_name, defaults.name),
				baseUrl,
				reasoning,
				input: capabilities.vision === true ? (["text", "image"] as const) : ["text"],
				cost: {
					input: waferRate(pricing.input_cents_per_million),
					output: waferRate(pricing.output_cents_per_million),
					cacheRead: waferRate(pricing.cache_read_cents_per_million),
					cacheWrite: 0,
				},
				contextWindow,
				maxTokens: contextWindow !== null ? Math.min(contextWindow, 65536) : null,
				...(toBoolean(capabilities.tools) === false ? { supportsTools: false } : {}),
				compat: reasoning
					? {
							...(thinkingFormat ? { thinkingFormat } : {}),
							reasoningContentField: "reasoning_content",
							supportsDeveloperRole: false,
						}
					: { supportsDeveloperRole: false },
			};
		},
	});
}

export function mistralModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "mistral",
		defaultBaseUrl: "https://api.mistral.ai/v1",
		config,
		requireApiKey: true,
		mapModel: (entry, defaults, reference, references) => {
			// Rows lacking `completion_chat` reject chat completions; a gateway row without `capabilities` is kept.
			const capabilities = isRecord(entry.capabilities) ? entry.capabilities : undefined;
			if (capabilities && capabilities.completion_chat !== true) return null;
			// An alias id with no bundled row of its own reuses the row of the model it aliases.
			const aliases = Array.isArray(entry.aliases) ? entry.aliases : [];
			const model = mapWithBundledReference(
				entry,
				defaults,
				reference ??
					[entry.name, ...aliases]
						.map(candidate => (typeof candidate === "string" ? references.get(candidate) : undefined))
						.find(candidate => candidate !== undefined),
			);
			// `vision`/`reasoning` capabilities can add to a bundled reference, never remove.
			return {
				...model,
				reasoning:
					model.reasoning === true || typeof capabilities?.reasoning !== "boolean"
						? model.reasoning
						: capabilities.reasoning,
				input:
					capabilities?.vision === true && !model.input.includes("image")
						? [...model.input, "image"]
						: model.input,
				contextWindow: toPositiveNumber(entry.max_context_length, model.contextWindow),
			};
		},
	});
}
/** OpenCode Console (formerly Zen) pay-as-you-go gateway; the legacy `/zen` path is superseded. */
const OPENCODE_ZEN_BASE_PATH = "https://opencode.ai/inference";
const OPENCODE_ZEN_GOOGLE_BASE_URL = "https://opencode.ai/inference/google/v1beta";

/** Console's System One endpoint under an OpenCode base path (`/inference` → `/inference/systemone`). */
function openCodeSystemOneBaseUrl(basePath: string): string {
	return `${basePath}/systemone`;
}

function withoutV1Suffix(url: string): string {
	return url.endsWith("/v1") ? url.slice(0, -3) : url;
}

function openCodeBaseUrlForApi(api: Api, basePath: string): string {
	if (api === "google-generative-ai" && basePath === OPENCODE_ZEN_BASE_PATH) {
		return OPENCODE_ZEN_GOOGLE_BASE_URL;
	}
	return api === "anthropic-messages" ? basePath : `${basePath}/v1`;
}

// Cached rows predating these identity corrections carry stale capabilities until TTL expiry.
const OPENCODE_CACHE_MIGRATION_MODEL_IDS = [
	"deepseek-flash",
	"glm-5.3-flash",
	"longcat-2.5-preview-free",
	"space-bunny-free",
] as const;
const OPENCODE_ZEN_CACHE_MIGRATION_MODEL_IDS = ["gemini-3.7-flash", "gemini-3.8-flash"] as const;

const OPENCODE_VARIANT_SUFFIXES = ["-contributor", "-free"] as const;

/** Strips a billing-variant suffix (same transport as the base id); null when `id` is not a variant. */
function openCodeBaseModelId(id: string): string | null {
	const suffix = OPENCODE_VARIANT_SUFFIXES.find(suffix => id.endsWith(suffix) && id.length > suffix.length);
	return suffix ? id.slice(0, -suffix.length) : null;
}

function openCodeModelManagerOptions(
	providerId: "opencode-go" | "opencode-zen",
	config?: ProviderConfig,
): ModelManagerOptions<Api> {
	const apiKey = config?.apiKey;
	const defaultBasePath = withoutV1Suffix(getDefaultModelDiscoveryBaseUrl(providerId)!);
	const basePath = withoutV1Suffix(normalizeAnthropicBaseUrl(config?.baseUrl, defaultBasePath));
	const discoveryBaseUrl = openCodeBaseUrlForApi("openai-completions", basePath);
	const references = createBundledReferenceMap<Api>(providerId);
	// One operator runs both gateways: the sibling's catalog hints routes for ids models.dev lacks here.
	const siblingReferences = createBundledReferenceMap<Api>(
		providerId === "opencode-go" ? "opencode-zen" : "opencode-go",
	);
	const apiOverrides = (id: string): Api | undefined => {
		const route = apiRouteFor(providerId, id)?.api;
		return route === "openai-completions" ||
			route === "openai-responses" ||
			route === "anthropic-messages" ||
			route === "google-generative-ai"
			? route
			: undefined;
	};
	const resolveApi = (id: string, defaultApi: Api): Api => {
		const base = openCodeBaseModelId(id);
		const pinned = apiOverrides(id) ?? (base ? apiOverrides(base) : undefined) ?? references.get(id)?.api;
		if (pinned) return pinned;
		// Borrow only `openai-responses`: anthropic-messages genuinely diverges across gateways (#8957).
		const hints = [
			siblingReferences.get(id)?.api,
			base ? references.get(base)?.api : undefined,
			base ? siblingReferences.get(base)?.api : undefined,
		];
		return hints.includes("openai-responses") ? "openai-responses" : defaultApi;
	};
	return {
		providerId,
		cacheProviderId: resolveModelCacheProviderId(providerId, { apiKey, baseUrl: discoveryBaseUrl }),
		dynamicModelsAuthoritative: true,
		// Route pins and capability migrations are cache identity (#8957, #9960, #10543).
		dropCachedModelIdsOnStaticMismatch: [
			...apiRouteExactModelIds(providerId),
			...OPENCODE_CACHE_MIGRATION_MODEL_IDS,
			...(providerId === "opencode-zen" ? OPENCODE_ZEN_CACHE_MIGRATION_MODEL_IDS : []),
		],
		modelsDev: {
			fetch: () => fetchRevalidatedWellKnownModelsWithTimeout(catalogFetchOf(config)),
			map: payload => {
				if (!isRecord(payload)) return [];
				return mapModelsDevToModels(payload, OPENCODE_MODELS_DEV_DESCRIPTORS)
					.filter(model => model.provider === providerId)
					.map(model => {
						const api = resolveApi(model.id, "openai-completions");
						return { ...model, api, baseUrl: openCodeBaseUrlForApi(api, basePath) };
					});
			},
		},
		...(apiKey && {
			fetchDynamicModels: async () => {
				const discovered = await fetchOpenAICompatibleModels<Api>({
					api: "openai-completions",
					provider: providerId,
					baseUrl: discoveryBaseUrl,
					apiKey,
					// The gateway requires a stable `x-opencode-session` for attribution.
					headers: { "User-Agent": USER_AGENT, "x-opencode-session": getInstallId() },
					mapModel: (entry, defaults) => {
						const reference = references.get(defaults.id);
						const name = toModelName(entry.name, reference?.name ?? defaults.name);
						// Decision models answer only on System One and reject chat completions.
						if (entry.type === "decision") {
							return {
								...defaults,
								name,
								api: "typesafe",
								baseUrl: openCodeSystemOneBaseUrl(basePath),
								kind: "judge",
								reasoning: false,
								supportsTools: false,
							};
						}
						// Media, speech, embedding, and realtime rows answer only on their own endpoints.
						if (typeof entry.type === "string" && entry.type !== "chat") return null;
						const api = resolveApi(defaults.id, defaults.api);
						const baseUrl = openCodeBaseUrlForApi(api, basePath);
						const lineage = museSparkLineageSpec(defaults.id);
						if (!reference && !lineage) return { ...defaults, name, api, baseUrl };
						return {
							...(reference ?? defaults),
							id: defaults.id,
							name,
							api,
							baseUrl,
							// Bare gateway ids often lack metadata: keep the reviewed lineage controls.
							...(lineage && {
								provider: providerId,
								reasoning: true,
								input: reference?.input ?? lineage.input,
								thinking: reference?.thinking ?? lineage.thinking,
							}),
							contextWindow: toPositiveNumber(
								entry.context_length,
								reference?.contextWindow ?? lineage?.contextWindow ?? null,
							),
							maxTokens: toPositiveNumber(
								entry.max_completion_tokens,
								reference?.maxTokens ?? lineage?.maxTokens ?? null,
							),
						};
					},
					fetch: config?.fetch,
				});
				if (!discovered) return null;
				// Seeds follow a configured base URL; Go's Jev row keeps its System One endpoint.
				const defaultSystemOne = openCodeSystemOneBaseUrl(defaultBasePath);
				// Chat seeds only fill the bundle: the live listing decides which chat models are served.
				const seeds = seedModels(providerId)
					.filter(seed => seed.api === "typesafe")
					.map(seed =>
						seed.baseUrl === defaultSystemOne ? { ...seed, baseUrl: openCodeSystemOneBaseUrl(basePath) } : seed,
					);
				const seedIds = new Set(seeds.map(seed => seed.id));
				return [...discovered.filter(model => !seedIds.has(model.id)), ...seeds];
			},
		}),
	};
}

export function opencodeZenModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	return openCodeModelManagerOptions("opencode-zen", config);
}

export function opencodeGoModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	return openCodeModelManagerOptions("opencode-go", config);
}

export function ollamaModelManagerOptions(
	config?: ProviderConfig,
): ModelManagerOptions<"openai-responses" | "ollama-systemone"> {
	const apiKey = config?.apiKey;
	const baseUrl = normalizeOllamaBaseUrl(config?.baseUrl);
	const references = createBundledReferenceMap<"openai-responses">("ollama");
	const resolveMetadata = createOllamaMetadataResolver(withoutV1Suffix(baseUrl), config?.fetch);
	return {
		providerId: "ollama",
		cacheProviderId: resolveModelCacheProviderId("ollama", { baseUrl }),
		fetchDynamicModels: async () => {
			const openAiCompatible = await fetchOpenAICompatibleModels({
				api: "openai-responses",
				provider: "ollama",
				baseUrl,
				apiKey,
				mapModel: (entry, defaults) => {
					const reference = references.get(defaults.id);
					if (reference) return mapWithBundledReference(entry, defaults, reference);
					return {
						...defaults,
						name: toModelName(entry.name, defaults.name),
						contextWindow: OLLAMA_FALLBACK_CONTEXT_WINDOW,
						maxTokens: OLLAMA_DEFAULT_MAX_TOKENS,
					};
				},
				fetch: config?.fetch,
			});
			if (openAiCompatible && openAiCompatible.length > 0) {
				return Promise.all(
					openAiCompatible.map(async (model): Promise<OllamaModelSpec> => {
						const metadata = await resolveMetadata(model.id);
						model.contextWindow = metadata.contextWindow;
						if (metadata.reasoning !== undefined) {
							model.reasoning = metadata.reasoning;
							// The effort ladder is rule-owned and derived from the reasoning flag.
							model.thinking = undefined;
						}
						if (metadata.input) model.input = metadata.input;
						return metadata.capabilities?.includes("decision")
							? ollamaJudgeSpec(model, withoutV1Suffix(baseUrl))
							: model;
					}),
				);
			}
			const nativeFallback = await fetchOllamaNativeModels(baseUrl, resolveMetadata, config?.fetch);
			return nativeFallback && nativeFallback.length > 0 ? nativeFallback : openAiCompatible;
		},
	};
}

/** OpenRouter's Decisions API root (`/api/alpha`), derived from the `/api/v1` chat root. */
export function openrouterDecisionsBaseUrl(chatBaseUrl: string): string {
	return `${withoutV1Suffix(chatBaseUrl.replace(/\/+$/g, ""))}/alpha`;
}

/** Effort ladder from an advertised effort list; `defaultEffort` is kept only when on the ladder. */
function toAdvertisedEffortThinking(
	advertised: unknown,
	defaultEffort: unknown,
	requiresEffort: boolean,
): ThinkingConfig | undefined {
	const efforts = knownEffortLadder(advertised);
	if (!efforts) return undefined;
	const defaultLevel = efforts.find(effort => effort === defaultEffort);
	return {
		mode: "effort",
		efforts,
		...(defaultLevel !== undefined && { defaultLevel }),
		...(requiresEffort && { requiresEffort: true }),
	};
}

// OpenRouter's live reasoning controls; a `mandatory` endpoint without `supported_efforts`
// keeps the reference/policy ladder plus `requiresEffort`, so thinking-off clamps.
function mapOpenRouterThinking(
	entry: OpenAICompatibleModelRecord,
	spec: ModelSpec<"openrouter">,
): ThinkingConfig | undefined {
	const reasoning = entry.reasoning;
	if (!isRecord(reasoning)) return undefined;
	const requiresEffort = reasoning.mandatory === true;
	if (Array.isArray(reasoning.supported_efforts)) {
		return toAdvertisedEffortThinking(reasoning.supported_efforts, reasoning.default_effort, requiresEffort);
	}
	if (!requiresEffort) return undefined;
	const ladder = spec.thinking ?? resolveModelPolicy({ ...spec, reasoning: true, thinking: undefined }).thinking;
	return ladder && { ...ladder, requiresEffort: true };
}

/** OpenRouter quotes USD per token as decimal strings. */
function openRouterPerMillion(value: unknown): number {
	return parseFloat(String(value ?? "0")) * 1_000_000;
}

function openRouterMaxCompletionTokens(entry: OpenAICompatibleModelRecord): unknown {
	return isRecord(entry.top_provider) ? entry.top_provider.max_completion_tokens : undefined;
}

/** OpenRouter's public API root; its `/models` roster needs no credential. */
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/** Best-effort per-model price enrichment never holds the roster longer than this. */
const OPENROUTER_PRICE_ENRICHMENT_TIMEOUT_MS = 2_000;

/** Chat-roster prices for a model id that also appears in OpenRouter's image listing. */
export interface OpenRouterImageRosterCost {
	/** Chat token rates from `/models`. */
	cost: ModelCost;
	/** Per-million-token rate for generated image tokens (`pricing.image_output`), when quoted. */
	imageOutput?: number;
	/** Additional rates and conditional overrides from the same roster row. */
	priceCharges?: readonly ModelPriceCharge[];
	/** Whether the row contains conditional or non-fixed pricing. */
	variable?: boolean;
}

/** Options for {@link fetchOpenRouterChatModels}; `apiKey` scopes the roster to the key's guardrails. */
export type OpenRouterChatModelsOptions = Partial<
	Pick<FetchOpenAICompatibleModelsOptions<"openrouter">, "baseUrl" | "apiKey" | "timeoutMs" | "fetch" | "signal">
> & {
	/** Receives every roster row's token cost and optional image-output rate, including rows excluded by the tool-capable filter. */
	tokenCosts?: Map<string, OpenRouterImageRosterCost>;
};

async function fetchOpenRouterPrice<T>(
	url: string,
	headers: Record<string, string>,
	config: ProviderConfig | undefined,
	signal: AbortSignal | undefined,
	parse: (response: Response) => Promise<T>,
): Promise<T | undefined> {
	if (signal?.aborted) return undefined;
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")),
		DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
	);
	const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
	const aborted = Promise.withResolvers<undefined>();
	requestSignal.addEventListener("abort", () => aborted.resolve(undefined), { once: true });
	try {
		const request = discoveryFetch(config?.fetch)(url, { method: "GET", headers, signal: requestSignal });
		const response = await Promise.race([request.catch(() => undefined), aborted.promise]);
		if (!response?.ok) return undefined;
		return await parse(response);
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

async function fetchOpenRouterModelPagePricing(
	baseUrl: string,
	id: string,
	config: ProviderConfig | undefined,
	signal?: AbortSignal,
): Promise<OpenRouterModelPagePricing | undefined> {
	let origin: string;
	try {
		const url = new URL(baseUrl);
		if (url.hostname !== "openrouter.ai" && url.hostname !== "www.openrouter.ai") return undefined;
		origin = url.origin;
	} catch {
		return undefined;
	}
	const path = id.split("/").map(encodeURIComponent).join("/");
	return fetchOpenRouterPrice(
		`${origin}/${path}/llms.txt`,
		{ Accept: "text/markdown", "User-Agent": USER_AGENT },
		config,
		signal,
		async response => openRouterModelPagePricing(await response.text()),
	);
}

async function fetchOpenRouterImageEndpointPricing(
	baseUrl: string,
	id: string,
	config: ProviderConfig | undefined,
	signal?: AbortSignal,
): Promise<OpenRouterImageEndpointPricing | undefined> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (config?.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
	const path = id.split("/").map(encodeURIComponent).join("/");
	return fetchOpenRouterPrice(`${baseUrl}/images/models/${path}/endpoints`, headers, config, signal, async response =>
		openRouterImageEndpointPricing(await response.json()),
	);
}

function hasOpenRouterTokenPrice(cost: ModelCost): boolean {
	return [cost.input, cost.output, cost.cacheRead, cost.cacheWrite].some(value => Number.isFinite(value) && value > 0);
}

function openRouterPricingStatus(
	variable: boolean,
	priceCharges: readonly ModelPriceCharge[],
	cost?: ModelCost,
): "variable" | undefined {
	return variable && priceCharges.length === 0 && (!cost || (!hasOpenRouterTokenPrice(cost) && !cost.image))
		? "variable"
		: undefined;
}

function openRouterEntryId(entry: OpenAICompatibleModelRecord): string {
	return typeof entry.id === "string" ? entry.id : "";
}

function openRouterListingPricingStatus(
	id: string,
	variable: boolean,
	priceCharges: readonly ModelPriceCharge[],
	cost?: ModelCost,
): "free" | "variable" | "unknown" | undefined {
	const hasUnitPrice =
		cost !== undefined &&
		(hasOpenRouterTokenPrice(cost) || (cost.image?.output ?? 0) > 0 || (cost.image?.input ?? 0) > 0);
	if (priceCharges.length > 0 || hasUnitPrice) return undefined;
	if (id.endsWith(":free")) return "free";
	return variable ? "variable" : "unknown";
}

function preserveOpenRouterRatePrecision(charge: ModelPriceCharge, flatCost: ModelCost): ModelPriceCharge {
	const scale = charge.unit.startsWith("M ") ? 1_000_000 : 1;
	const pageRate = charge.amount / scale;
	const candidates = [flatCost.input, flatCost.output].filter(rate => rate > 0).map(rate => rate / 1_000_000);
	let best: number | undefined;
	for (const candidate of candidates) {
		if (best === undefined || Math.abs(candidate - pageRate) < Math.abs(best - pageRate)) best = candidate;
	}
	if (best === undefined || Math.abs(best - pageRate) > Math.max(pageRate * 0.02, 1e-12)) return charge;
	return { ...charge, amount: best * scale };
}

/** Best-effort enrichment that yields the roster even when a probe ignores its abort signal. */
function withOpenRouterEnrichmentBudget(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
	const controller = new AbortController();
	const done = Promise.withResolvers<void>();
	const timer = setTimeout(() => {
		controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
		done.resolve();
	}, OPENROUTER_PRICE_ENRICHMENT_TIMEOUT_MS);
	run(controller.signal).then(
		() => {
			clearTimeout(timer);
			done.resolve();
		},
		() => {
			clearTimeout(timer);
			done.resolve();
		},
	);
	return done.promise;
}

async function enrichOpenRouterModelPages<TApi extends Api>(
	models: readonly ModelSpec<TApi>[],
	baseUrl: string,
	config: ProviderConfig | undefined,
	signal: AbortSignal,
): Promise<void> {
	await mapOpenRouterItems(models, async model => {
		if (signal.aborted) return;
		const flatCost = model.cost;
		const pagePricing = await fetchOpenRouterModelPagePricing(baseUrl, model.id, config, signal);
		if (signal.aborted) return;
		if (!pagePricing) {
			model.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
			model.pricingStatus = model.id.endsWith(":free") ? "free" : "unknown";
			return;
		}
		if (pagePricing.cost.input > 0 || pagePricing.cost.output > 0) model.cost = pagePricing.cost;
		else model.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const pageCharges =
			pagePricing.priceCharges.length === 1
				? [preserveOpenRouterRatePrecision(pagePricing.priceCharges[0]!, flatCost)]
				: pagePricing.priceCharges;
		model.priceCharges = mergeOpenRouterPriceCharges(model.priceCharges, pageCharges);
		if (hasOpenRouterTokenPrice(model.cost) || model.priceCharges.length > 0) delete model.pricingStatus;
		else if (model.id.endsWith(":free")) model.pricingStatus = "free";
		else if (pagePricing.variable) model.pricingStatus = "unknown";
	});
}

async function enrichOpenRouterListing<TApi extends Api, T extends { models: readonly ModelSpec<TApi>[] | null }>(
	listing: Promise<T>,
	baseUrl: string,
	config: ProviderConfig | undefined,
): Promise<T> {
	const resolved = await listing;
	if (!resolved.models) return resolved;
	await withOpenRouterEnrichmentBudget(signal =>
		enrichOpenRouterModelPages(resolved.models!, baseUrl, config, signal),
	);
	return resolved;
}

/** Build an image-listing token card from the chat roster, preferring the image-output rate over text output. */
function openRouterImageTokenCost(priced: OpenRouterImageRosterCost | undefined): ModelCost | undefined {
	if (!priced) return undefined;
	const cost = priced.imageOutput !== undefined ? { ...priced.cost, output: priced.imageOutput } : priced.cost;
	return hasOpenRouterTokenPrice(cost) ? cost : undefined;
}

/** Fetch OpenRouter's tool-capable chat roster; `null` on transport/protocol failures. */
export function fetchOpenRouterChatModels(
	options: OpenRouterChatModelsOptions = {},
): Promise<ModelSpec<"openrouter">[] | null> {
	const references = createBundledReferenceMap<"openrouter">("openrouter");
	return fetchOpenAICompatibleModels({
		api: "openrouter",
		provider: "openrouter",
		baseUrl: options.baseUrl ?? OPENROUTER_BASE_URL,
		apiKey: options.apiKey,
		timeoutMs: options.timeoutMs,
		filterModel: entry => {
			const architecture = isRecord(entry.architecture) ? entry.architecture : undefined;
			return !Array.isArray(architecture?.output_modalities) || architecture.output_modalities.includes("text");
		},
		mapModel: (entry, defaults): ModelSpec<"openrouter"> => {
			const baseModel = mapWithBundledReference(entry, defaults, references.get(defaults.id));
			const pricing = isRecord(entry.pricing) ? entry.pricing : {};
			const { cost, priceCharges, variable } = openRouterTokenPricing(pricing);
			const imageOutput = openRouterPerMillion(pricing.image_output);
			options.tokenCosts?.set(defaults.id, {
				cost,
				...(imageOutput > 0 ? { imageOutput } : {}),
				...(priceCharges.length > 0 ? { priceCharges } : {}),
				...(variable ? { variable } : {}),
			});
			const params = Array.isArray(entry.supported_parameters)
				? entry.supported_parameters.filter((value): value is string => typeof value === "string")
				: [];
			const pricingStatus = openRouterPricingStatus(variable, priceCharges, cost);
			const thinking = mapOpenRouterThinking(entry, baseModel);
			const architecture = isRecord(entry.architecture) ? entry.architecture : undefined;
			const input: ("text" | "image")[] = Array.isArray(architecture?.input_modalities)
				? toInputCapabilities(architecture.input_modalities)
				: String(architecture?.modality ?? "").includes("image")
					? ["text", "image"]
					: ["text"];
			return {
				...baseModel,
				reasoning: params.includes("reasoning"),
				supportsTools: params.includes("tools"),
				...(thinking !== undefined ? { thinking } : {}),
				input,
				cost,
				...(priceCharges.length > 0 ? { priceCharges } : {}),
				...(pricingStatus ? { pricingStatus } : {}),
				contextWindow: toPositiveNumber(entry.context_length, baseModel.contextWindow),
				maxTokens: toPositiveNumber(openRouterMaxCompletionTokens(entry), baseModel.maxTokens),
				compat: {
					...baseModel.compat,
					...(!params.includes("tool_choice") && { supportsToolChoice: false }),
					samplingParameters: SAMPLING_PARAMETER_NAMES.filter(parameter => params.includes(parameter)),
				},
			};
		},
		fetch: options.fetch,
		signal: options.signal
			? AbortSignal.any([
					options.signal,
					AbortSignal.timeout(options.timeoutMs ?? DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS),
				])
			: undefined,
	});
}

type OpenRouterListingFields<TApi extends Api> = Pick<ModelSpec<TApi>, "kind" | "input"> &
	Partial<
		Pick<ModelSpec<TApi>, "baseUrl" | "cost" | "contextWindow" | "maxTokens" | "priceCharges" | "pricingStatus">
	>;

async function mapOpenRouterItems<T>(items: readonly T[], visit: (item: T) => Promise<void>, limit = 8): Promise<void> {
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const item = items[next++];
			await visit(item);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

export function openrouterModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	const apiKey = config?.apiKey;
	const baseUrl = (config?.baseUrl ?? OPENROUTER_BASE_URL).replace(/\/+$/g, "");
	const decisionsBaseUrl = openrouterDecisionsBaseUrl(baseUrl);
	// Non-chat listings: unpriced, unlimited rows on the chat root that never reason or call tools.
	const fetchListing = async <TApi extends Api>(
		label: string,
		api: TApi,
		path: string,
		describe: (entry: OpenAICompatibleModelRecord) => OpenRouterListingFields<TApi>,
		byModality?: { modality: string; query?: true },
		signal?: AbortSignal,
	) => {
		const query = byModality?.query ? { output_modalities: byModality.modality } : undefined;
		const models = await fetchOpenAICompatibleModels({
			api,
			provider: "openrouter",
			baseUrl: `${baseUrl}${path}`,
			apiKey,
			query,
			...(byModality && {
				filterModel: (entry: OpenAICompatibleModelRecord) => {
					const architecture = isRecord(entry.architecture) ? entry.architecture : undefined;
					return (
						Array.isArray(architecture?.output_modalities) &&
						architecture.output_modalities.includes(byModality.modality)
					);
				},
			}),
			mapModel: (entry, defaults): ModelSpec<TApi> => ({
				...defaults,
				baseUrl,
				reasoning: false,
				supportsTools: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: null,
				maxTokens: null,
				...describe(entry),
			}),
			fetch: config?.fetch,
			signal: signal
				? AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS)])
				: undefined,
		});
		return { label, endpoint: `${baseUrl}${path}/models${query ? `?${new URLSearchParams(query)}` : ""}`, models };
	};
	return {
		providerId: "openrouter",
		// Hides legacy `openai-completions` cache rows; key-scoped because guardrails filter the roster.
		cacheProviderId: resolveModelCacheProviderId("openrouter", { apiKey, baseUrl }),
		// A keyed `/models` lists only guardrail-allowed models; bundled rows must not widen it.
		dynamicModelsAuthoritative: true,
		// OpenRouter zeros are live quotes (including explicit free rates), not
		// missing evidence that should resurrect a stale bundled price.
		dynamicCostAuthoritative: true,
		fetchDynamicModels: async signal => {
			const tokenCosts = new Map<string, OpenRouterImageRosterCost>();
			// Start chat and every independent listing together; a failed chat roster
			// returns before any best-effort price enrichment runs.
			const chatModelsPromise = fetchOpenRouterChatModels({
				baseUrl,
				apiKey,
				fetch: config?.fetch,
				signal,
				tokenCosts,
			});
			const listingsPromise = Promise.all([
				fetchListing(
					"image",
					"openrouter-images",
					"/images",
					() => ({ kind: "image", input: ["text", "image"] }),
					{ modality: "image" },
					signal,
				),
				// Decision models are absent from the default roster and answer only on the Decisions API.
				fetchListing(
					"decision",
					"openrouter-decisions",
					"",
					entry => {
						const { cost, priceCharges, variable } = openRouterTokenPricing(
							isRecord(entry.pricing) ? entry.pricing : {},
							{ requestAsImage: true },
						);
						const pricingStatus = openRouterListingPricingStatus(
							openRouterEntryId(entry),
							variable,
							priceCharges,
							cost,
						);
						return {
							baseUrl: decisionsBaseUrl,
							kind: "judge",
							input: ["text"],
							cost,
							...(priceCharges.length > 0 ? { priceCharges } : {}),
							...(pricingStatus ? { pricingStatus } : {}),
							// Some rows advertise `0` for unknown limits.
							contextWindow: toPositiveNumber(entry.context_length, null),
							maxTokens: toPositiveNumber(openRouterMaxCompletionTokens(entry), null),
						};
					},
					{ modality: "decisions", query: true },
				),
				fetchListing(
					"rerank",
					"openrouter-rerank",
					"",
					entry => {
						const architecture = isRecord(entry.architecture) ? entry.architecture : undefined;
						const { cost, priceCharges, variable } = openRouterTokenPricing(
							isRecord(entry.pricing) ? entry.pricing : {},
							{ requestAsImage: true },
						);
						const pricingStatus = openRouterListingPricingStatus(
							openRouterEntryId(entry),
							variable,
							priceCharges,
							cost,
						);
						return {
							kind: "rerank",
							input: Array.isArray(architecture?.input_modalities)
								? toInputCapabilities(architecture.input_modalities)
								: ["text"],
							cost,
							...(priceCharges.length > 0 ? { priceCharges } : {}),
							...(pricingStatus ? { pricingStatus } : {}),
							contextWindow: toPositiveNumber(entry.context_length, null),
							maxTokens: toPositiveNumber(openRouterMaxCompletionTokens(entry), null),
						};
					},
					{ modality: "rerank", query: true },
				),
				// Video SKUs stay dynamic: their units are not token rates.
				fetchListing("video", "openrouter-video", "/videos", entry => {
					const { priceCharges, variable } = openRouterVideoPricing(entry.pricing_skus);
					const pricingStatus = openRouterListingPricingStatus(openRouterEntryId(entry), variable, priceCharges);
					return {
						kind: "video",
						input: ["text", "image"],
						...(priceCharges.length > 0 ? { priceCharges } : {}),
						...(pricingStatus ? { pricingStatus } : {}),
					};
				}),
				fetchListing("embedding", "openai-embeddings", "/embeddings", entry => {
					const { cost, priceCharges, variable } = openRouterTokenPricing(
						isRecord(entry.pricing) ? entry.pricing : {},
					);
					const pricingStatus = openRouterListingPricingStatus(
						openRouterEntryId(entry),
						variable,
						priceCharges,
						cost,
					);
					return {
						kind: "embedding",
						input: ["text"],
						cost,
						...(priceCharges.length > 0 ? { priceCharges } : {}),
						...(pricingStatus ? { pricingStatus } : {}),
						contextWindow: toPositiveNumber(entry.context_length, null),
					};
				}),
				fetchListing(
					"speech",
					"openai-speech",
					"",
					entry => {
						const { cost, priceCharges, variable } = openRouterTokenPricing(
							isRecord(entry.pricing) ? entry.pricing : {},
						);
						const pricingStatus = openRouterListingPricingStatus(
							openRouterEntryId(entry),
							variable,
							priceCharges,
							cost,
						);
						return {
							kind: "tts",
							input: ["text"],
							cost,
							...(priceCharges.length > 0 ? { priceCharges } : {}),
							...(pricingStatus ? { pricingStatus } : {}),
						};
					},
					{ modality: "speech", query: true },
					signal,
				),
				fetchListing(
					"transcription",
					"openai-transcriptions",
					"",
					entry => {
						const { cost, priceCharges, variable } = openRouterTokenPricing(
							isRecord(entry.pricing) ? entry.pricing : {},
						);
						const pricingStatus = openRouterListingPricingStatus(
							openRouterEntryId(entry),
							variable,
							priceCharges,
							cost,
						);
						return {
							kind: "stt",
							input: ["audio"],
							cost,
							...(priceCharges.length > 0 ? { priceCharges } : {}),
							...(pricingStatus ? { pricingStatus } : {}),
						};
					},
					{ modality: "transcription", query: true },
					signal,
				),
			]);
			const chatModels = await chatModelsPromise;
			if (chatModels === null) {
				void listingsPromise.catch(() => undefined);
				logger.warn("OpenRouter chat model discovery unavailable; keeping cached model catalog", {
					endpoint: `${baseUrl}/models`,
				});
				return null;
			}
			const listings = await listingsPromise;
			await Promise.all(
				listings.map(async listing => {
					if (!listing.models) return;
					const models = listing.models as readonly ModelSpec<Api>[];
					if (listing.label === "image") {
						for (const model of models) {
							const roster = tokenCosts.get(model.id);
							const cost = openRouterImageTokenCost(roster);
							const priceCharges = roster?.priceCharges?.filter(item => item.key !== "image_output") ?? [];
							const pricingStatus = openRouterListingPricingStatus(
								model.id,
								roster?.variable ?? false,
								priceCharges,
								cost,
							);
							if (cost) model.cost = cost;
							if (priceCharges.length > 0) model.priceCharges = priceCharges;
							if (pricingStatus) model.pricingStatus = pricingStatus;
						}
						await withOpenRouterEnrichmentBudget(async enrichmentSignal => {
							await mapOpenRouterItems(models, async model => {
								if (enrichmentSignal.aborted) return;
								const endpointPricing = await fetchOpenRouterImageEndpointPricing(
									baseUrl,
									model.id,
									config,
									enrichmentSignal,
								);
								if (!endpointPricing || enrichmentSignal.aborted) return;
								if (!model.cost.image && !hasOpenRouterTokenPrice(model.cost) && endpointPricing.cost) {
									model.cost = endpointPricing.cost;
								}
								const merged = mergeOpenRouterPriceCharges(model.priceCharges, endpointPricing.priceCharges);
								if (merged.length > 0) model.priceCharges = merged;
								if (
									model.cost.image ||
									hasOpenRouterTokenPrice(model.cost) ||
									(model.priceCharges?.length ?? 0) > 0
								) {
									delete model.pricingStatus;
								}
							});
						});
					} else if (listing.label === "speech" || listing.label === "transcription") {
						await withOpenRouterEnrichmentBudget(enrichmentSignal =>
							enrichOpenRouterModelPages(models, baseUrl, config, enrichmentSignal),
						);
					}
				}),
			);
			for (const { label, endpoint, models } of listings) {
				if (models === null) {
					logger.warn(`OpenRouter ${label} model discovery unavailable; preserving other model discovery`, {
						endpoint,
					});
				}
			}
			const models = new Map<string, ModelSpec<Api>>();
			for (const model of chatModels) models.set(model.id, model);
			for (const listing of listings) {
				for (const model of listing.models ?? []) models.set(model.id, model);
			}
			return Array.from(models.values()).sort((left, right) => left.id.localeCompare(right.id));
		},
	};
}

const ZENMUX_OPENAI_BASE_URL = "https://zenmux.ai/api/v1";
const ZENMUX_ANTHROPIC_BASE_URL = "https://zenmux.ai/api/anthropic";

function toZenMuxAnthropicBaseUrl(openAiBaseUrl: string): string {
	try {
		const parsed = new URL(openAiBaseUrl);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		parsed.pathname = trimmedPath.endsWith("/api/v1")
			? `${trimmedPath.slice(0, -"/api/v1".length)}/api/anthropic`
			: "/api/anthropic";
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		return ZENMUX_ANTHROPIC_BASE_URL;
	}
}

function getZenMuxPricingValue(pricings: Record<string, unknown>, key: string): number {
	const bucket = pricings[key];
	for (const item of Array.isArray(bucket) ? bucket : []) {
		const value = isRecord(item) ? toNumber(item.value) : undefined;
		if (value !== undefined) return value;
	}
	return 0;
}

export function zenmuxModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	const apiKey = config?.apiKey;
	const normalized = normalizeAnthropicBaseUrl(config?.baseUrl, ZENMUX_OPENAI_BASE_URL);
	const openAiBaseUrl = normalized.endsWith("/api/anthropic")
		? normalized.replace("/api/anthropic", "/api/v1")
		: normalized;
	const anthropicBaseUrl = toZenMuxAnthropicBaseUrl(openAiBaseUrl);
	return createOpenAICompatibleModelManagerOptions<Api>({
		api: "openai-completions",
		providerId: "zenmux",
		baseUrl: openAiBaseUrl,
		apiKey,
		config,
		withoutBundledReferences: true,
		skipPublishedEffortLadders: true,
		mapModel: (entry, defaults) => {
			const pricings = isRecord(entry.pricings) ? entry.pricings : {};
			const capabilities = isRecord(entry.capabilities) ? entry.capabilities : undefined;
			const isAnthropicModel =
				(typeof entry.owned_by === "string" && entry.owned_by.toLowerCase() === "anthropic") ||
				classifyModel("zenmux", defaults.id, { lenient: true }).class === "anthropic";
			const cacheWrite =
				["input_cache_write_1_h", "input_cache_write_5_min"]
					.map(key => getZenMuxPricingValue(pricings, key))
					.find(value => value > 0) ?? getZenMuxPricingValue(pricings, "input_cache_write");
			return {
				...defaults,
				name: toModelName(entry.display_name, defaults.name),
				api: isAnthropicModel ? "anthropic-messages" : "openai-completions",
				baseUrl: isAnthropicModel ? anthropicBaseUrl : openAiBaseUrl,
				reasoning: typeof capabilities?.reasoning === "boolean" ? capabilities.reasoning : defaults.reasoning,
				input: toInputCapabilities(entry.input_modalities),
				cost: {
					input: getZenMuxPricingValue(pricings, "prompt"),
					output: getZenMuxPricingValue(pricings, "completion"),
					cacheRead: getZenMuxPricingValue(pricings, "input_cache_read"),
					cacheWrite,
				},
				contextWindow: toPositiveNumber(entry.context_length, defaults.contextWindow),
				maxTokens: toPositiveNumber(entry.max_completion_tokens, defaults.maxTokens),
			};
		},
	});
}

export function kiloModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "kilo",
		defaultBaseUrl: "https://api.kilo.ai/api/gateway",
		withoutBundledReferences: true,
		config,
		skipPublishedEffortLadders: true,
		mapModel: (entry, defaults) => {
			const model = { ...defaults, cost: perTokenPricingCost(entry.pricing) };
			// The list describes only models omp has no window for; bundled rows keep their request budgets.
			if (getBundledModel("kilo", defaults.id)?.contextWindow) return model;
			return {
				...model,
				input: toInputCapabilities(isRecord(entry.architecture) ? entry.architecture.input_modalities : undefined),
				contextWindow: toPositiveNumber(entry.context_length, null),
				maxTokens: toPositiveNumber(openRouterMaxCompletionTokens(entry), null),
			};
		},
	});
}

export function alibabaCodingPlanModelManagerOptions(
	config?: ProviderConfig,
): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "alibaba-coding-plan",
		defaultBaseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
		config,
		mapModel: mapWithBundledReference,
	});
}

export { ALIBABA_TOKEN_PLAN_BASE_URL };

export function alibabaTokenPlanModelManagerOptions(
	config?: ProviderConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const credential = apiKey ? parseAlibabaTokenPlanCredential(apiKey) : undefined;
	const staticModels = seedModels<"openai-completions">("alibaba-token-plan");
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "alibaba-token-plan",
		baseUrl: credential?.baseUrl ?? config?.baseUrl ?? ALIBABA_TOKEN_PLAN_BASE_URL,
		// A region-locked credential only authenticates against its own region's endpoint (#6682).
		apiKey: credential?.token,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		withoutBundledReferences: true,
		discovery: { throwOnError: true },
		dynamicModelsAuthoritative: true,
		staticModels,
		filterModel: (_entry, model) => {
			const normalized = model.id.trim().toLowerCase();
			return normalized.length > 0 && !isExcludedModel("alibaba-token-plan", normalized);
		},
		mapModel: (_entry, defaults) => {
			const reference = staticModels.find(model => model.id === defaults.id);
			if (reference) {
				return {
					...reference,
					id: defaults.id,
					api: defaults.api,
					provider: defaults.provider,
					baseUrl: defaults.baseUrl,
				};
			}
			const normalizedId = defaults.id.trim().toLowerCase();
			// Discovery carries no limits; the `model-limits` rules pin documented values.
			const limits = modelLimitsFor("alibaba-token-plan", normalizedId);
			const enriched = {
				...defaults,
				contextWindow: limits?.context ?? defaults.contextWindow,
				maxTokens: limits?.maxTokens ?? defaults.maxTokens,
			};
			if (!isDeepseekV4Generation("alibaba-token-plan", normalizedId)) return enriched;
			return { ...enriched, reasoning: true, thinking: { mode: "effort", efforts: [Effort.High, Effort.Max] } };
		},
	});
}

export function vercelAiGatewayModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"anthropic-messages"> {
	const apiKey = config?.apiKey;
	const gatewayUrl = (config?.baseUrl?.trim() || "https://ai-gateway.vercel.sh").replace(/\/+$/, "");
	const catalogBaseUrl = gatewayUrl === "" || gatewayUrl.endsWith("/v1") ? gatewayUrl : `${gatewayUrl}/v1`;
	const baseUrl = withoutV1Suffix(gatewayUrl);
	return createOpenAICompatibleModelManagerOptions({
		api: "anthropic-messages",
		providerId: "vercel-ai-gateway",
		baseUrl: catalogBaseUrl,
		apiKey,
		config,
		withoutBundledReferences: true,
		skipPublishedEffortLadders: true,
		discovery: { retryWithoutApiKeyOnUnauthorized: true },
		filterModel: entry => Array.isArray(entry.tags) && entry.tags.includes("tool-use"),
		mapModel: (entry, defaults) => {
			const pricing = isRecord(entry.pricing) ? entry.pricing : {};
			const rate = (key: string): number => (toNumber(pricing[key]) ?? 0) * 1_000_000;
			const tags = Array.isArray(entry.tags) ? (entry.tags as string[]) : [];
			const reportedMaxTokens = typeof entry.max_tokens === "number" ? entry.max_tokens : defaults.maxTokens;
			const modelId = typeof entry.id === "string" ? entry.id : defaults.id;
			return {
				...defaults,
				baseUrl,
				reasoning: Array.isArray(entry.tags) ? tags.includes("reasoning") : defaults.reasoning,
				input: tags.includes("vision") ? ["text", "image"] : ["text"],
				cost: {
					input: rate("input"),
					output: rate("output"),
					cacheRead: rate("input_cache_read"),
					cacheWrite: rate("input_cache_write"),
				},
				contextWindow: typeof entry.context_window === "number" ? entry.context_window : defaults.contextWindow,
				maxTokens:
					modelId === "meta/muse-spark-1.2-contributor" && typeof reportedMaxTokens === "number"
						? Math.min(reportedMaxTokens, 131_072)
						: reportedMaxTokens,
			};
		},
	});
}

function kimiSupportsReasoning(entry: OpenAICompatibleModelRecord, modelId: string): boolean {
	const thinkingType = entry.supports_thinking_type;
	if (thinkingType === "only" || thinkingType === "both") return true;
	if (thinkingType === "no") return false;
	// Without a reasoning bit, the classified thinking-variant fact names the reasoning sibling.
	return (
		entry.supports_reasoning === true ||
		classifyModel("kimi-code", modelId, { lenient: true }).thinkingVariant === true
	);
}

/** Fallback output cap for Kimi Code families without a documented ceiling (legacy K2 discovery rows). */
export const KIMI_CODE_DEFAULT_MAX_TOKENS = 32_000;

/** Kimi Code output ceiling: rule-owned per-family caps (`model-limits`), else `fallback` (#6711). */
export function kimiCodeMaxTokens(provider: string, modelId: string, fallback?: number): number;
export function kimiCodeMaxTokens(provider: string, modelId: string, fallback: number | null): number | null;
export function kimiCodeMaxTokens(
	provider: string,
	modelId: string,
	fallback: number | null = KIMI_CODE_DEFAULT_MAX_TOKENS,
): number | null {
	return modelLimitsFor(provider, modelId.trim().toLowerCase())?.maxTokens ?? fallback;
}

export function kimiCodeModelManagerOptions(
	config?: ProviderConfig,
	provider: string = "kimi-code",
): ModelManagerOptions<"openai-completions"> {
	// The managed `/coding/v1` base URL is rule-owned (`base-url` in `providers/<id>.kdl`).
	const baseUrl = config?.baseUrl ?? providerBaseUrl(provider);
	if (!baseUrl) {
		throw new Error(`provider \`${provider}\` declares no managed base URL (\`base-url\` in providers/<id>.kdl)`);
	}
	const apiKey = config?.apiKey;
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: provider,
		baseUrl,
		apiKey,
		config,
		headers: { "User-Agent": "KimiCLI/1.0", "X-Msh-Platform": "kimi_cli" },
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		withoutBundledReferences: true,
		cacheProviderId: resolveModelCacheProviderId(provider, { apiKey, baseUrl }),
		dynamicModelsAuthoritative: true,
		mapModel: (entry, defaults) => {
			const reasoning = kimiSupportsReasoning(entry, defaults.id);
			const efforts = entry.think_efforts;
			const thinking =
				reasoning && isRecord(efforts) && efforts.support === true
					? toAdvertisedEffortThinking(
							efforts.valid_efforts,
							efforts.default_effort,
							entry.supports_thinking_type === "only",
						)
					: undefined;
			return {
				...defaults,
				name: typeof entry.display_name === "string" ? entry.display_name : defaults.name,
				reasoning,
				// K2.5's misreported vision support is rule-owned (`input-modalities`).
				input: entry.supports_image_in === true ? ["text", "image"] : ["text"],
				contextWindow: typeof entry.context_length === "number" ? entry.context_length : 262144,
				maxTokens: kimiCodeMaxTokens(provider, defaults.id),
				thinking,
				compat: {
					thinkingFormat: thinking ? "kimi" : "zai",
					kimiApiFormat:
						entry.protocol === "anthropic" ? "anthropic" : entry.protocol === null ? "openai" : undefined,
					reasoningContentField: "reasoning_content",
					supportsDeveloperRole: false,
				},
			};
		},
	});
}

/** Native LM Studio metadata keyed by model id from `/api/v0/models` and `/api/v1/models`. */
export interface LmStudioNativeModelMetadata {
	input: ("text" | "image")[];
	contextWindow?: number;
	/** A decision model: answers on `/v1/decisions` and rejects chat completions. */
	decision?: true;
}

const LM_STUDIO_NATIVE_METADATA_TIMEOUT_MS = 250;

function getLmStudioModelType(entry: Record<string, unknown>): string {
	return typeof entry.type === "string" ? entry.type.toLowerCase() : "";
}

function getLmStudioNativeInput(entry: Record<string, unknown>): ("text" | "image")[] {
	const modelType = getLmStudioModelType(entry);
	// A decision model that reads images reports it via `has_vision_adapter`, not its type.
	if (modelType === "decision") {
		return entry.has_vision_adapter === true ? ["text", "image"] : ["text"];
	}
	const capabilities = Array.isArray(entry.capabilities)
		? entry.capabilities.flatMap(item => (typeof item === "string" ? [item.toLowerCase()] : []))
		: [];
	const supportsImage = modelType === "vlm" || capabilities.includes("vision") || capabilities.includes("image");
	return supportsImage ? ["text", "image"] : ["text"];
}

/** Decision models from the v1 listing (v0 predates them), keyed by model key and loaded instance ids. */
function getLmStudioV1DecisionModels(payload: unknown): Map<string, LmStudioNativeModelMetadata> {
	const metadata = new Map<string, LmStudioNativeModelMetadata>();
	if (!isRecord(payload) || !Array.isArray(payload.models)) return metadata;
	for (const entry of payload.models) {
		if (!isRecord(entry) || getLmStudioModelType(entry) !== "decision") continue;
		const instances = Array.isArray(entry.loaded_instances) ? entry.loaded_instances.filter(isRecord) : [];
		const loadedContextWindow = instances
			.map(instance => (isRecord(instance.config) ? toPositiveNumber(instance.config.context_length, null) : null))
			.find(window => window !== null);
		const contextWindow = loadedContextWindow ?? toPositiveNumber(entry.max_context_length, null) ?? undefined;
		const model = toLmStudioMetadata(entry, contextWindow);
		for (const id of [entry.key, ...instances.map(instance => instance.id)]) {
			if (typeof id === "string" && id.length > 0) metadata.set(id, model);
		}
	}
	return metadata;
}

function toLmStudioMetadata(
	entry: Record<string, unknown>,
	contextWindow: number | undefined,
): LmStudioNativeModelMetadata {
	return {
		input: getLmStudioNativeInput(entry),
		...(contextWindow === undefined ? {} : { contextWindow }),
		...(getLmStudioModelType(entry) === "decision" ? { decision: true as const } : {}),
	};
}

function getLmStudioNativeContextWindow(entry: Record<string, unknown>): number | undefined {
	// Prefer the window the loaded instance serves over the architectural maximum (#3754).
	const loadedContextWindow = entry.state === "loaded" ? toPositiveNumber(entry.loaded_context_length, null) : null;
	return (
		loadedContextWindow ??
		toPositiveNumber(entry.max_context_length, null) ??
		toPositiveNumber(entry.context_length, null) ??
		toPositiveNumber(entry.max_model_len, null) ??
		undefined
	);
}

/** Fetches LM Studio native metadata marking VLMs image-capable and decision models as judges. */
export async function fetchLmStudioNativeModelMetadata(
	baseUrl: string,
	fetchImpl: FetchImpl = fetch,
	options?: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<Map<string, LmStudioNativeModelMetadata> | null> {
	const nativeBaseUrl = withoutV1Suffix(normalizeAnthropicBaseUrl(baseUrl, ""));
	const fetchJson = async (path: string, signal?: AbortSignal): Promise<unknown> => {
		try {
			const response = await fetchImpl(`${nativeBaseUrl}${path}`, {
				method: "GET",
				headers: { Accept: "application/json", ...options?.headers },
				signal,
			});
			return response.ok ? await response.json() : null;
		} catch {
			return null;
		}
	};
	const fetchMetadata = async (signal?: AbortSignal): Promise<Map<string, LmStudioNativeModelMetadata> | null> => {
		// Builds without the v1 listing answer 404 there and keep v0 metadata alone.
		const [v0, v1] = await Promise.all([fetchJson("/api/v0/models", signal), fetchJson("/api/v1/models", signal)]);
		const decisions = getLmStudioV1DecisionModels(v1);
		const v0Rows = isRecord(v0) && Array.isArray(v0.data) ? v0.data : undefined;
		if (!v0Rows && decisions.size === 0) return null;
		const metadata = new Map<string, LmStudioNativeModelMetadata>();
		for (const entry of v0Rows ?? []) {
			if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) continue;
			metadata.set(entry.id, toLmStudioMetadata(entry, getLmStudioNativeContextWindow(entry)));
		}
		for (const [id, model] of decisions) metadata.set(id, model);
		return metadata;
	};
	return options?.signal !== undefined
		? fetchMetadata(options.signal)
		: withOpenAICompatibleDiscoveryTimeout(LM_STUDIO_NATIVE_METADATA_TIMEOUT_MS, fetchMetadata);
}

export function lmStudioModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? Bun.env.LM_STUDIO_BASE_URL ?? "http://127.0.0.1:1234/v1";
	return {
		providerId: "lm-studio",
		fetchDynamicModels: async () => {
			const nativeMetadataPromise = fetchLmStudioNativeModelMetadata(baseUrl, config?.fetch, {
				headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
			});
			const models = await fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "lm-studio",
				baseUrl,
				apiKey,
				// LM Studio ships no bundled rows: every id is local, so there is no reference to borrow.
				mapModel: (entry, defaults) => mapWithBundledReference(entry, defaults, undefined),
				fetch: config?.fetch,
			});
			if (!models) return models;
			const nativeMetadata = await nativeMetadataPromise;
			if (!nativeMetadata) return models;
			return models.map((model): ModelSpec<Api> => {
				const metadata = nativeMetadata.get(model.id);
				if (!metadata) return model;
				return {
					...model,
					// Decision models answer only on `/v1/decisions` (OpenAI's Decisions API).
					...(metadata.decision
						? { api: "openai-decisions", kind: "judge", reasoning: false, supportsTools: false }
						: {}),
					input: metadata.input,
					contextWindow: metadata.contextWindow ?? model.contextWindow,
				};
			});
		},
	};
}

/** Synthetic's thinking-off wire tier — a router state, not a user effort. */
const SYNTHETIC_WIRE_EFFORT_NONE = "none";
/** Output cap for routes that advertise no `max_output_length`. */
const SYNTHETIC_FALLBACK_MAX_TOKENS = 8192;
const SYNTHETIC_BASE_URL = "https://api.synthetic.new/openai/v1";

function toSyntheticStringList(value: unknown): readonly string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

// Synthetic's `reasoning_effort` vocabulary as a ladder; the thinking-off `none` backs `minimal`
// through the wire map, even when it is the only advertised value.
function resolveSyntheticThinking(wireEfforts: readonly string[]): ThinkingConfig | undefined {
	const efforts = knownEffortLadder(wireEfforts);
	if (!wireEfforts.includes(SYNTHETIC_WIRE_EFFORT_NONE)) return efforts && { mode: "effort", efforts };
	if (efforts?.includes(Effort.Minimal)) return { mode: "effort", efforts };
	return {
		mode: "effort",
		efforts: [Effort.Minimal, ...(efforts ?? [])],
		effortMap: { [Effort.Minimal]: SYNTHETIC_WIRE_EFFORT_NONE },
	};
}

/** Synthetic quotes per-token USD as `"$0.000001"`; catalog cost is per-million. */
function toSyntheticCostPerMillion(value: unknown): number | undefined {
	const parsed = toNumber(typeof value === "string" ? value.trim().replace(/^\$/, "") : value);
	if (parsed === undefined || parsed < 0) return undefined;
	// Scaling by 1e6 drifts (4.5e-7 → 0.44999999999999996); round to a millionth of a dollar.
	return Math.round(parsed * 1e12) / 1e6;
}

function resolveSyntheticCost(pricing: unknown, fallback: TokenCost): TokenCost {
	if (!isRecord(pricing)) return fallback;
	const input = toSyntheticCostPerMillion(pricing.prompt);
	const output = toSyntheticCostPerMillion(pricing.completion);
	if (input === undefined || output === undefined) return fallback;
	return {
		input,
		output,
		cacheRead: toSyntheticCostPerMillion(pricing.input_cache_reads) ?? fallback.cacheRead,
		cacheWrite: toSyntheticCostPerMillion(pricing.input_cache_writes) ?? fallback.cacheWrite,
	};
}

export function syntheticModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	const baseUrl = config?.baseUrl ?? SYNTHETIC_BASE_URL;
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "synthetic",
		defaultBaseUrl: SYNTHETIC_BASE_URL,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		dynamicModelsAuthoritative: true,
		dynamicReasoningAuthoritative: true,
		mapModel: (entry, defaults, reference) => {
			const features = toSyntheticStringList(entry.supported_features);
			const hasFeatureList = entry.supported_features !== undefined;
			const modalities = toSyntheticStringList(entry.input_modalities);
			const wireEfforts = isRecord(entry.reasoning_parameters)
				? toSyntheticStringList(entry.reasoning_parameters.efforts)
				: [];
			const thinking = resolveSyntheticThinking(wireEfforts);
			// An advertised effort vocabulary is authoritative (named tier = on, `none` alone = off);
			// otherwise the reference votes, and a feature list without `reasoning` means no.
			const namedTierCount =
				(thinking?.efforts.length ?? 0) - (wireEfforts.includes(SYNTHETIC_WIRE_EFFORT_NONE) ? 1 : 0);
			const reasoning =
				namedTierCount > 0
					? true
					: wireEfforts.length > 0
						? false
						: typeof entry.supports_reasoning === "boolean"
							? entry.supports_reasoning
							: (reference?.reasoning ??
								(hasFeatureList && !features.includes("reasoning") ? false : undefined));
			// Router aliases (`syn:*`) and new routes have no reference: advertised capabilities are all we have.
			const base = reference ? { ...reference, id: defaults.id, baseUrl } : defaults;
			return {
				...base,
				name: toModelName(entry.name, reference?.name ?? defaults.name),
				reasoning,
				...(thinking ? { thinking } : {}),
				// Advertised modalities are authoritative; otherwise `supports_vision` and the reference vote.
				input:
					modalities.length > 0
						? toInputCapabilities(modalities)
						: entry.supports_vision === true || reference?.input.includes("image")
							? ["text", "image"]
							: ["text"],
				// A feature list without `tools` means no tools unless the reference vouched for them.
				...((hasFeatureList && !features.includes("tools") && reference?.supportsTools !== true) ||
				reference?.supportsTools === false
					? { supportsTools: false }
					: {}),
				cost: resolveSyntheticCost(entry.pricing, base.cost),
				contextWindow: toPositiveNumber(entry.context_length, reference?.contextWindow ?? defaults.contextWindow),
				maxTokens: toPositiveNumber(
					entry.max_output_length ?? entry.max_tokens,
					reference?.maxTokens ?? SYNTHETIC_FALLBACK_MAX_TOKENS,
				),
			};
		},
	});
}

export function veniceModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "venice",
		defaultBaseUrl: "https://api.venice.ai/api/v1",
		config,
		mapModel: (entry, defaults, reference) => {
			const model = mapWithBundledReference(entry, defaults, reference);
			return { ...model, compat: { ...model.compat, supportsUsageInStreaming: false } };
		},
	});
}

// Shipped earlier without reasoning levels; dropping cached rows picks them up immediately.
const BASETEN_CACHE_MIGRATION_MODEL_IDS = [
	"zai-org/GLM-5.3",
	"zai-org/GLM-5.3-Flash",
	"deepseek-ai/DeepSeek-V4-Flash-0731",
	"deepseek-ai/DeepSeek-V4.1-Flash",
	"deepseek-ai/DeepSeek-V4-Pro-0813",
] as const;

export function basetenModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "baseten",
		defaultBaseUrl: "https://inference.baseten.co/v1",
		config,
		dynamicModelsAuthoritative: true,
		requireApiKey: true,
		dropCachedModelIdsOnStaticMismatch: BASETEN_CACHE_MIGRATION_MODEL_IDS,
		mapModel: (entry, defaults, reference) => {
			const features = Array.isArray(entry.supported_features) ? entry.supported_features : [];
			const modalities = Array.isArray(entry.input_modalities) ? entry.input_modalities : [];
			const pricing = isRecord(entry.pricing) ? entry.pricing : {};
			// Only models with a verified Baseten reasoning policy may reason; others' wire shape is unknown.
			const identity = classifyModel("baseten", defaults.id, { lenient: true });
			const isSupportedBasetenReasoningModel =
				(identity.class === "kimi" && identity.family === "k3") ||
				isGlmReasoningIdentity("baseten", defaults.id, "5.2") ||
				defaults.id === "openai/gpt-oss-120b" ||
				isDeepseekV4Generation("baseten", defaults.id);
			const vision = modalities.includes("image") || (reference?.input.includes("image") ?? false);
			return {
				...mapWithBundledReference(entry, defaults, reference),
				reasoning:
					isSupportedBasetenReasoningModel &&
					(features.includes("reasoning") || features.includes("reasoning_effort")),
				input: vision ? ["text", "image"] : ["text"],
				cost: {
					input: toPositiveNumber(pricing.prompt, 0) * 1_000_000,
					output: toPositiveNumber(pricing.completion, 0) * 1_000_000,
					cacheRead: toPositiveNumber(pricing.input_cache_read, 0) * 1_000_000,
					cacheWrite: 0,
				},
				...(!features.includes("tools") && { supportsTools: false }),
			};
		},
	});
}

export function togetherModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("together", "https://api.together.xyz/v1", config);
}

export function chutesModelManagerOptions(config?: SimpleProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "chutes",
		defaultBaseUrl: "https://llm.chutes.ai/v1",
		config,
		requireApiKey: true,
		// `createModelManager()` prunes the bundled slice from this manager flag.
		dynamicModelsAuthoritative: true,
		// Live feature/modality lists are the deployment's whole truth.
		dynamicReasoningAuthoritative: true,
		dynamicInputAuthoritative: true,
		mapModel: (entry, defaults, reference) => {
			const model = mapWithFeatureListMetadata(entry, defaults, reference);
			const reasoning = Array.isArray(entry.supported_features)
				? entry.supported_features.includes("reasoning")
				: model.reasoning;
			const pricing = isRecord(entry.pricing) ? entry.pricing : {};
			return {
				...model,
				reasoning,
				// A row that reports no reasoning must not carry a reference effort ladder.
				...(reasoning ? {} : { thinking: undefined }),
				// USD per million; each absent price falls back to the bundled row independently.
				cost: {
					input: toPositiveNumber(pricing.prompt, model.cost.input),
					output: toPositiveNumber(pricing.completion, model.cost.output),
					cacheRead: toPositiveNumber(pricing.input_cache_read, model.cost.cacheRead),
					cacheWrite: model.cost.cacheWrite,
				},
			};
		},
	});
}

/** Inception discovery: the authenticated roster's `chat.completions` rows, else bundled Mercury seeds. */
export function inceptionModelManagerOptions(config?: ModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	return {
		...createOpenAICompatibleModelManagerOptions({
			api: "openai-completions",
			providerId: "inception",
			defaultBaseUrl: "https://api.inceptionlabs.ai/v1",
			config,
			requireApiKey: true,
			dynamicModelsAuthoritative: true,
			mapModel: (entry, defaults, reference) => {
				// The shared roster also lists FIM/edit and Decisions-only models.
				if (!Array.isArray(entry.supported_endpoints) || !entry.supported_endpoints.includes("chat.completions")) {
					return null;
				}
				const model = mapWithFeatureListMetadata(entry, defaults, reference);
				return {
					...model,
					cost: isRecord(entry.pricing) ? perTokenPricingCost(entry.pricing) : model.cost,
				};
			},
		}),
		staticModels: seedModels<"openai-completions">("inception"),
	};
}

export function coreWeaveModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("coreweave", "https://api.inference.wandb.ai/v1", {
		...config,
		headers: () => coreWeaveProjectHeaders(Bun.env),
	});
}

const META_MODEL_API_BASE_URL = getDefaultModelDiscoveryBaseUrl("meta")!;

// Reference for an unseeded Muse Spark revision: the newest seeded revision of its tier, minus the
// reviewed `thinking` (only seed rows may advertise `max`; others take `providers/meta.kdl`).
function museSparkLineageSpec(id: string): ModelSpec<"openai-responses"> | undefined {
	const identity = classifyModel("meta", id, { lenient: true });
	if (identity.family !== "muse-spark" || identity.revision === undefined) return undefined;
	const [major, minor, patch] = parseRevision(identity.revision) ?? [0, 0, 0];
	const revision = patch === 0 ? `${major}.${minor}` : identity.revision;
	const contributor = billingVariantPlain(id) !== undefined;
	let template: ModelSpec<"openai-responses"> | undefined;
	let templateRevision: readonly [number, number, number] | undefined;
	for (const model of seedModels<"openai-responses">("meta")) {
		if ((billingVariantPlain(model.id) !== undefined) !== contributor) continue;
		const seedIdentity = classifyModel("meta", model.id, { lenient: true });
		if (seedIdentity.family !== "muse-spark") continue;
		const candidate = parseRevision(seedIdentity.revision ?? "");
		if (candidate === undefined) continue;
		if (templateRevision === undefined || compareRevision(candidate, templateRevision) > 0) {
			template = model;
			templateRevision = candidate;
		}
	}
	if (template === undefined) return undefined;
	const { thinking: _reviewedLadder, ...lineage } = template;
	return { ...lineage, id, name: contributor ? `Muse Spark ${revision} (C)` : `Muse Spark ${revision}` };
}

const BEDROCK_MANTLE_APIS = ["anthropic-messages", "openai-completions", "openai-responses"] as const;
/** Mantle's endpoint per wire; `api-routes` in `runtime/behavior.kdl` picks each model's wire. */
const BEDROCK_MANTLE_BASE_URLS: Record<(typeof BEDROCK_MANTLE_APIS)[number], string> = {
	"anthropic-messages": "https://bedrock-mantle.{region}.api.aws/anthropic",
	"openai-completions": "https://bedrock-mantle.{region}.api.aws/v1",
	"openai-responses": "https://bedrock-mantle.{region}.api.aws/openai/v1",
};
const BEDROCK_MANTLE_MODEL_BY_ID = new Map(
	seedModels<"openai-responses">("bedrock-mantle").map(model => [model.id, model]),
);

/**
 * Mantle `/v1/models` rows carry only ids. Mantle is a second front door to
 * Bedrock's own models and rates, so an id without a Mantle seed borrows the
 * intrinsic facts (name, modalities, limits, price) of the same foundation
 * model's Bedrock Runtime row; wire policy (thinking, caching) re-derives for
 * the Mantle route. Ids Bedrock Runtime does not list stay unpriced, not free.
 */
function mapBedrockMantleModel(entry: OpenAICompatibleModelRecord, defaults: ModelSpec<Api>): ModelSpec<Api> | null {
	// The roster also lists models the account cannot invoke (`status: "unavailable"`).
	if (entry.status !== undefined && entry.status !== "available") return null;
	const api = routedApi("bedrock-mantle", defaults.id, BEDROCK_MANTLE_APIS);
	if (!api) return null;
	const routed: ModelSpec<Api> = { ...defaults, api, baseUrl: BEDROCK_MANTLE_BASE_URLS[api] };
	const seed = BEDROCK_MANTLE_MODEL_BY_ID.get(defaults.id);
	if (seed) return mapWithBundledReference(entry, routed, seed);
	const runtime = bedrockRuntimeReference(defaults.id);
	if (!runtime) return { ...routed, pricingStatus: "unknown" };
	return {
		...routed,
		name: bedrockFoundationName(runtime.name),
		reasoning: runtime.reasoning,
		input: runtime.input,
		cost: runtime.cost,
		contextWindow: runtime.contextWindow,
		maxTokens: runtime.maxTokens,
	};
}

export function bedrockMantleModelManagerOptions(config: ModelManagerConfig = {}): ModelManagerOptions<Api> {
	const discoveryBaseUrl = (config.baseUrl ?? BEDROCK_MANTLE_BASE_URLS["openai-responses"]).replace(
		/\/openai\/v1\/?$/,
		"/v1",
	);
	return {
		providerId: "bedrock-mantle",
		staticModels: seedModels<"openai-responses">("bedrock-mantle"),
		// The bearer-scoped listing names only the account's enabled models.
		dynamicModelsAuthoritative: true,
		...(config.authenticated && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels<Api>({
					api: "openai-completions",
					provider: "bedrock-mantle",
					baseUrl: discoveryBaseUrl,
					fetch: config.fetch,
					mapModel: mapBedrockMantleModel,
				}),
		}),
	};
}

/** Shared Muse discovery; seeds back ids missing from the bundle, lineage specs back revisions missing from the seed. */
function museModelManagerOptions(
	providerId: "meta" | "muse-code",
	config: ProviderConfig | undefined,
	manager: Pick<
		OpenAICompatibleModelManagerBuilderOptions<"openai-responses">,
		"headers" | "dynamicModelsAuthoritative" | "cacheProviderId"
	>,
): ModelManagerOptions<"openai-responses"> {
	const staticModels = seedModels<"openai-responses">(providerId);
	const seedsById = new Map(staticModels.map(model => [model.id, model]));
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-responses",
		providerId,
		defaultBaseUrl: META_MODEL_API_BASE_URL,
		config,
		requireApiKey: true,
		...manager,
		staticModels,
		filterModel: (_entry, model) => !isExcludedModel(providerId, model.id),
		mapModel: (entry, defaults, reference) => {
			const known = reference ?? seedsById.get(defaults.id);
			const lineage = known ? undefined : museSparkLineageSpec(defaults.id);
			return mapWithBundledReference(entry, defaults, known ?? (lineage && { ...lineage, provider: providerId }));
		},
	});
}

export function metaModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-responses"> {
	return museModelManagerOptions("meta", config, {});
}

export function museCodeModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-responses"> {
	return museModelManagerOptions("muse-code", config, {
		headers: { "x-api-version": "1.0.0" },
		dynamicModelsAuthoritative: true,
		cacheProviderId: resolveModelCacheProviderId("muse-code", {
			apiKey: config?.apiKey,
			baseUrl: config?.baseUrl ?? META_MODEL_API_BASE_URL,
		}),
	});
}

/** Official Kimi K3 pricing (platform.kimi.ai/docs/pricing/chat-k3.md); K3 has no bundled reference (#5756). */
const MOONSHOT_KIMI_K3_COST = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 } as const;
export function moonshotModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "moonshot",
		// `MOONSHOT_BASE_URL` points discovery and streaming at the China platform (#2883).
		defaultBaseUrl: Bun.env.MOONSHOT_BASE_URL ?? "https://api.moonshot.ai/v1",
		config,
		requireApiKey: true,
		mapModel: (entry, defaults, reference) => {
			const model = mapWithBundledReference(entry, defaults, reference);
			const id = model.id.toLowerCase();
			const identity = classifyModel("moonshot", id, { lenient: true });
			// Unreferenced K3 would read "Free" with no limits; modalities and reasoning surface are rule-owned.
			if (!reference && identity.class === "kimi" && identity.family === "k3") {
				const isZeroCost = model.cost.input === 0 && model.cost.output === 0 && model.cost.cacheRead === 0;
				const limits = modelLimitsFor("moonshot", id) ?? modelLimitsFor("moonshot", "kimi-k3");
				return {
					...model,
					reasoning: true,
					cost: isZeroCost ? { ...MOONSHOT_KIMI_K3_COST } : model.cost,
					contextWindow: model.contextWindow ?? limits?.context ?? null,
					maxTokens: model.maxTokens ?? limits?.maxTokens ?? null,
				};
			}
			// K2.x and thinking variants reason on the native API (#2113).
			const isKimiK2Generation = identity.class === "kimi" && identity.family?.startsWith("k2") === true;
			return {
				...model,
				reasoning: identity.thinkingVariant === true || isKimiK2Generation || model.reasoning,
			};
		},
	});
}
function toV1BaseUrl(baseUrl: string | undefined, fallback: string): string {
	const normalized = (baseUrl?.trim() || fallback).replace(/\/+$/, "");
	return normalized.endsWith("/v1") ? normalized : `${normalized}/v1`;
}

/** Keyed, authoritative Responses discovery; ids in neither the bundle nor the seed go through `patchUnseeded`. */
function seededResponsesManagerOptions(
	providerId: GeneratedProvider,
	baseUrl: string,
	apiKey: string | undefined,
	config: ProviderConfig | undefined,
	patchUnseeded: (model: ModelSpec<"openai-responses">) => ModelSpec<"openai-responses">,
): ModelManagerOptions<"openai-responses"> {
	const seeds = seedModels<"openai-responses">(providerId);
	const seedById = new Map(seeds.map(model => [model.id, model] as const));
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-responses",
		providerId,
		baseUrl,
		apiKey,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		dynamicModelsAuthoritative: true,
		dropCachedModelIdsOnStaticMismatch: seeds.map(model => model.id),
		mapModel: (entry, defaults, bundled) => {
			const reference = bundled ?? seedById.get(defaults.id);
			const model = mapWithBundledReference(entry, defaults, reference);
			return reference ? model : patchUnseeded(model);
		},
	});
}

export function sakanaModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-responses"> {
	const apiKey = config?.apiKey;
	const baseUrl = toV1BaseUrl(
		config?.baseUrl ?? Bun.env.SAKANA_BASE_URL ?? Bun.env.FUGU_BASE_URL,
		"https://api.sakana.ai/v1",
	);
	return seededResponsesManagerOptions("sakana", baseUrl, apiKey, config, model =>
		/^fugu(?:$|-)/i.test(model.id)
			? {
					...model,
					reasoning: true,
					thinking: { mode: "effort", efforts: [Effort.High, Effort.Max] },
					compat: { includeEncryptedReasoning: false, streamIdleTimeoutMs: 0 },
				}
			: model,
	);
}

export function abliterationModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-responses"> {
	// Every abliteration.ai model reasons, but `/v1/models` carries no capability metadata.
	const apiKey = config?.apiKey;
	const baseUrl = toV1BaseUrl(config?.baseUrl, "https://api.abliteration.ai/v1");
	return seededResponsesManagerOptions("abliteration", baseUrl, apiKey, config, model => ({
		...model,
		reasoning: true,
	}));
}

/** Parse a discovered effort list, dropping unknown wire values; empty when absent or unrecognized. */
function parseWireEfforts(value: unknown): Effort[] {
	return Array.isArray(value)
		? value.flatMap(item =>
				typeof item === "string" && EFFORT_BY_WIRE_VALUE[item] ? [EFFORT_BY_WIRE_VALUE[item]] : [],
			)
		: [];
}

/** ai& rows carry a blurb, capabilities, an effort ladder, context, and per-1M prices in the org's billing currency. */
function mapAiandModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<"openai-completions">,
	reference: ModelSpec<"openai-completions"> | undefined,
): ModelSpec<"openai-completions"> {
	const capabilities: unknown[] = Array.isArray(entry.capabilities) ? entry.capabilities : [];
	const reasoning = Array.isArray(entry.capabilities) ? capabilities.includes("reasoning") : defaults.reasoning;
	const efforts = reasoning ? parseWireEfforts(entry.reasoning_efforts) : [];
	const defaultLevel =
		typeof entry.reasoning_effort_default === "string"
			? EFFORT_BY_WIRE_VALUE[entry.reasoning_effort_default]
			: undefined;
	const thinking: ThinkingConfig | undefined =
		efforts.length > 0
			? { mode: "effort", efforts, ...(defaultLevel && efforts.includes(defaultLevel) && { defaultLevel }) }
			: undefined;
	const description =
		typeof entry.description === "string" && entry.description.trim() ? entry.description : undefined;
	// JPY figures would corrupt the USD cost model, so only USD orgs map prices.
	const usd = typeof entry.currency !== "string" || entry.currency === "usd";
	return {
		...defaults,
		name: toModelName(entry.name, reference?.name ?? defaults.name),
		...(description && { description }),
		reasoning,
		input: capabilities.includes("vision") ? ["text", "image"] : ["text"],
		cost: {
			input: usd ? toPositiveNumber(entry.input_per_1m, 0) : 0,
			output: usd ? toPositiveNumber(entry.output_per_1m, 0) : 0,
			cacheRead: 0,
			cacheWrite: 0,
		},
		contextWindow: toPositiveNumber(entry.context_window, null),
		...(thinking && { thinking }),
	};
}

/** ai& (aiand.com): org-scoped `/v1/models` metadata is authoritative over the bundled seed. */
export function aiandModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = toV1BaseUrl(config?.baseUrl ?? Bun.env.AIAND_BASE_URL, "https://api.aiand.com/v1");
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "aiand",
		baseUrl,
		apiKey,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		dynamicModelsAuthoritative: true,
		dropCachedModelIdsOnStaticMismatch: seedModels("aiand").map(model => model.id),
		mapModel: mapAiandModel,
	});
}

const REFUSELESS_SEED_BY_ID = new Map(
	seedModels<"openai-completions">("refuseless").map(model => [model.id, model] as const),
);

/** Refuseless rows carry `reasoning_efforts`, `vision`, `context_length`, and billed `pricing.*_per_m`; omitted fields keep the seed row. */
function mapRefuselessModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<"openai-completions">,
	reference: ModelSpec<"openai-completions"> | undefined,
): ModelSpec<"openai-completions"> {
	const model = mapWithBundledReference(entry, defaults, reference ?? REFUSELESS_SEED_BY_ID.get(defaults.id));
	const levels: unknown[] | undefined = Array.isArray(entry.reasoning_efforts) ? entry.reasoning_efforts : undefined;
	const efforts = parseWireEfforts(levels);
	// Without an `off` level, thinking cannot be disabled.
	const thinking: ThinkingConfig | undefined = !levels
		? model.thinking
		: efforts.length > 0
			? { mode: "effort", efforts, requiresEffort: !levels.includes("off") }
			: undefined;
	const pricing = isRecord(entry.pricing) ? entry.pricing : {};
	return {
		...model,
		reasoning: levels ? thinking !== undefined : model.reasoning,
		thinking,
		input: typeof entry.vision === "boolean" ? (entry.vision ? ["text", "image"] : ["text"]) : model.input,
		cost: {
			input: toPositiveNumber(pricing.input_per_m, model.cost.input),
			output: toPositiveNumber(pricing.output_per_m, model.cost.output),
			cacheRead: toPositiveNumber(pricing.cached_input_per_m, model.cost.cacheRead),
			cacheWrite: 0,
		},
	};
}

/** Refuseless: keyed `/v1/models` is the account's whole lineup at billed rates, cached per key. */
export function refuselessModelManagerOptions(
	config?: SimpleProviderConfig,
): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "refuseless",
		defaultBaseUrl: getDefaultModelDiscoveryBaseUrl("refuseless")!,
		config,
		requireApiKey: true,
		dynamicModelsAuthoritative: true,
		dynamicReasoningAuthoritative: true,
		dynamicInputAuthoritative: true,
		cacheProviderId: resolveModelCacheProviderId("refuseless", {
			apiKey: config?.apiKey,
			baseUrl: config?.baseUrl,
		}),
		mapModel: mapRefuselessModel,
		staticModels: seedModels<"openai-completions">("refuseless"),
	});
}

/**
 * Map onto the reference, then re-apply Yolo-Auto's provider-wide flat-rate, no-store
 * surface: a reference from another provider's bundle would otherwise leak its pricing.
 */
function mapYoloAutoModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<"openai-completions">,
	reference: ModelSpec<"openai-completions"> | undefined,
): ModelSpec<"openai-completions"> {
	const model = mapWithBundledReference(entry, defaults, reference);
	// An advertised `thinking` ladder is authoritative; rows without one keep the reference surface.
	const efforts = parseWireEfforts(entry.thinking);
	const thinking: ThinkingConfig | undefined =
		efforts.length > 0
			? {
					...model.thinking,
					mode: model.thinking?.mode ?? "effort",
					efforts,
					defaultLevel:
						model.thinking?.defaultLevel && efforts.includes(model.thinking.defaultLevel)
							? model.thinking.defaultLevel
							: undefined,
				}
			: model.thinking;
	return {
		...model,
		...(efforts.length > 0 && { reasoning: true }),
		thinking,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: { ...model.compat, supportsStore: false, supportsDeveloperRole: false },
	};
}

/** Yolo-Auto: flat-rate chat completions; ids added later inherit metadata from the global reference index. */
export function yoloAutoModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	// Curated seed rows win over the previous bundle, which still supplies the generation-filled
	// fields the seed leaves null (max-output cap, derived thinking).
	const references = createBundledReferenceMap<"openai-completions">("yolo-auto");
	for (const model of seedModels<"openai-completions">("yolo-auto")) {
		const previous = references.get(model.id);
		references.set(model.id, {
			...previous,
			...model,
			maxTokens: model.maxTokens ?? previous?.maxTokens ?? null,
			thinking: model.thinking ?? previous?.thinking,
		});
	}
	const resolveReference = createReferenceResolver(() => references);
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "yolo-auto",
		defaultBaseUrl: "https://yolo-auto.com/v1",
		config,
		requireApiKey: true,
		mapModel: (entry, defaults) => mapYoloAutoModel(entry, defaults, resolveReference(defaults.id)),
		dynamicModelsAuthoritative: true,
	});
}

/** StepFun deployments: global/China × pay-as-you-go/Step Plan. */
export type StepfunProviderId = "stepfun" | "stepfun-cn" | "stepfun-plan" | "stepfun-plan-cn";

/** Whether a StepFun `/models` row is a routable chat model; rows without metadata pass unless excluded by id. */
function isStepfunChatModel(entry: OpenAICompatibleModelRecord, id: string): boolean {
	if (isExcludedModel("stepfun", id)) return false;
	const { supported_protocols: protocols, model_type: type } = entry;
	if (Array.isArray(protocols) && protocols.length > 0) return protocols.includes("chat");
	// "Large language model" and "router model".
	return !type || type === "大语言模型" || type === "路由模型";
}

/** Live StepFun limits and capabilities over the seeded name, pricing, and video input, which `/models` omits. */
function mapStepfunModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<"openai-completions">,
	reference: ModelSpec<"openai-completions"> | undefined,
): ModelSpec<"openai-completions"> {
	const model = mapWithBundledReference(entry, defaults, reference);
	const { enable_reason: liveReasoning, enable_vision_input: vision } = entry;
	const liveThinking = toAdvertisedEffortThinking(
		entry.reasoning_effort_support_list,
		model.thinking?.defaultLevel,
		false,
	);
	const reasoning = liveThinking ? true : typeof liveReasoning === "boolean" ? liveReasoning : model.reasoning;
	let input = model.input;
	if (vision === true && !input.includes("image")) input = [...input, "image"];
	else if (vision === false) input = input.filter(modality => modality !== "image");
	return {
		...model,
		contextWindow: toPositiveNumber(entry.max_input_tokens, model.contextWindow),
		maxTokens: toPositiveNumber(entry.max_output_tokens, model.maxTokens),
		input,
		reasoning,
		thinking: reasoning === false ? undefined : (liveThinking ?? model.thinking),
	};
}

/** StepFun: a `/models` snapshot is authoritative over the bundled seed rows. */
export function stepfunModelManagerOptions(
	providerId: StepfunProviderId,
	config?: ProviderConfig,
): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId,
		defaultBaseUrl: getDefaultModelDiscoveryBaseUrl(providerId)!,
		config,
		requireApiKey: true,
		filterModel: (entry, model) => isStepfunChatModel(entry, model.id),
		mapModel: mapStepfunModel,
		// `createModelManager()` prunes the bundled slice from this flag.
		dynamicModelsAuthoritative: true,
		dynamicInputAuthoritative: true,
		dynamicReasoningAuthoritative: true,
	});
}

export function qwenPortalModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("qwen-portal", "https://portal.qwen.ai/v1", config);
}

export function qianfanModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("qianfan", "https://qianfan.baidubce.com/v2", config);
}

export function cloudflareAiGatewayModelManagerOptions(
	config?: ProviderConfig,
): ModelManagerOptions<"anthropic-messages"> {
	return createSimpleAnthropicProviderOptions(
		"cloudflare-ai-gateway",
		"https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic",
		config,
	);
}

/** Region codes for Xiaomi Token Plan clusters exposed as separate login providers. */
export type XiaomiTokenPlanRegion = "sgp" | "ams" | "cn";

/** Configures Xiaomi standard or regional Token Plan OpenAI-compatible model discovery. */
export interface XiaomiModelManagerConfig extends ProviderConfig {
	providerId?: Provider;
	tokenPlanRegion?: XiaomiTokenPlanRegion;
}

const XIAOMI_TOKEN_PLAN_BASE_URLS: Record<XiaomiTokenPlanRegion, string> = {
	sgp: "https://token-plan-sgp.xiaomimimo.com/v1",
	ams: "https://token-plan-ams.xiaomimimo.com/v1",
	cn: "https://token-plan-cn.xiaomimimo.com/v1",
};

/** Builds a Xiaomi model manager, preserving Token Plan region provider ids during discovery. */
export function xiaomiModelManagerOptions(
	config?: XiaomiModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const providerId = config?.providerId ?? "xiaomi";
	const isTokenPlanKey =
		config?.tokenPlanRegion !== undefined ||
		providerId.startsWith("xiaomi-token-plan-") ||
		(apiKey !== undefined && isXiaomiTokenPlanKey(apiKey));
	// Token-plan keys always use a TP cluster (tried in order); the catalog's baseUrl would pin the standard endpoint.
	const baseUrls = !isTokenPlanKey
		? [config?.baseUrl ?? "https://api.xiaomimimo.com/v1"]
		: config?.tokenPlanRegion
			? [XIAOMI_TOKEN_PLAN_BASE_URLS[config.tokenPlanRegion]]
			: Object.values(XIAOMI_TOKEN_PLAN_BASE_URLS);
	const references = createBundledReferenceMap<"openai-completions">("xiaomi");
	for (const seed of seedModels<"openai-completions">(providerId)) {
		references.set(seed.id, seed);
	}
	const fetchModels = (url: string) =>
		fetchOpenAICompatibleModels({
			api: "openai-completions",
			provider: providerId,
			baseUrl: url,
			apiKey,
			filterModel: (_entry, model) => !isExcludedModel(providerId, model.id),
			mapModel: (entry, defaults) => {
				const model = mapWithBundledReference(entry, defaults, references.get(defaults.id));
				return { ...model, name: toModelName(entry.display_name, model.name) };
			},
			fetch: config?.fetch,
		});
	return {
		providerId,
		...(apiKey && {
			fetchDynamicModels: async () => {
				for (const url of baseUrls) {
					const result = await fetchModels(url);
					if (result) return result;
				}
				return null;
			},
		}),
	};
}

export interface FetchLiteLLMRichModelsOptions<TApi extends Api> {
	api: TApi;
	provider: Provider;
	baseUrl: string;
	apiKey?: string;
	headers?: Record<string, string>;
	fetch?: FetchImpl;
	signal?: AbortSignal;
	timeoutMs?: number;
	referenceResolver?: (modelId: string) => ModelSpec<TApi> | undefined;
	resolveApi?: (entry: Record<string, unknown>, modelId: string) => TApi;
}

type LiteLLMRichModelEntry = Record<string, unknown>;
type LiteLLMApiRoute = "openai" | "other" | "unknown";
/** A management-endpoint row as a model plus which axes the endpoint actually reported. */
type LiteLLMRichEndpointModel<TApi extends Api> = {
	model: ModelSpec<TApi>;
	apiRoute: LiteLLMApiRoute;
	supportsVision: unknown;
	supportsReasoning: unknown;
	hasContextWindow: boolean;
	hasMaxTokens: boolean;
	hasToolMetadata: boolean;
	hasSupportedOpenAIParams: boolean;
	/** Whether an endpoint reported a string `mode`, the only signal that selects a runner api. */
	hasMode: boolean;
	/** Whether a per-deployment endpoint (`/model/info` family) answered; `/model_group/info` omits `reasoning_effort_levels`. */
	hasDeploymentModelInfo: boolean;
	effortLevels: LiteLLMEffortLevels | undefined;
	reportedCost: Partial<ModelSpec<Api>["cost"]>;
};
/** A deployment's declared `model_info.reasoning_effort_levels`, split into OMP tiers and the thinking-off value. */
type LiteLLMEffortLevels = {
	efforts: readonly Effort[];
	acceptsNone: boolean;
};
type LiteLLMRichEndpointFailure = {
	endpoint: string;
	reason: "http-status" | "invalid-json" | "invalid-pagination" | "network-error";
	status?: number;
	error?: unknown;
};
type LiteLLMRichModels<TModel> = { models: TModel[]; excludedModelIds: ReadonlySet<string> };

const LITELLM_RICH_ENDPOINTS = ["/model_group/info", "/v2/model/info", "/model/info", "/v1/model/info"] as const;
// Bound paginated management responses before trusting their advertised page count.
const LITELLM_MAX_RICH_PAGES = 100;
export const OPENAI_COMPAT_DISCOVERY_DEFAULT_CONTEXT_WINDOW = 128_000;
export const OPENAI_COMPAT_DISCOVERY_DEFAULT_MAX_TOKENS = 32_768;
const UNKNOWN_PROXY_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;
const warnedLiteLLMMetadataBases = new Set<string>();
const LITELLM_UNUSABLE_SENTINEL_IDS: Record<string, true> = {
	"all-team-models": true,
	"all-proxy-models": true,
	"no-default-models": true,
};
const LITELLM_COST_FIELDS = [
	["input", "input_cost_per_token"],
	["output", "output_cost_per_token"],
	["cacheRead", "cache_read_input_token_cost"],
	["cacheWrite", "cache_creation_input_token_cost"],
] as const;

function warnLiteLLMMetadataFallback(managementBaseUrl: string, failure: LiteLLMRichEndpointFailure): void {
	if (warnedLiteLLMMetadataBases.has(managementBaseUrl)) return;
	warnedLiteLLMMetadataBases.add(managementBaseUrl);
	logger.warn("LiteLLM rich model metadata unavailable; falling back to /v1/models", {
		endpoint: `${managementBaseUrl}${failure.endpoint}`,
		status: failure.status ?? "unavailable",
		reason: failure.reason,
		...(failure.status === 403
			? { requiredPermission: "Grant this LiteLLM key access to the model metadata endpoints" }
			: {}),
		...(failure.error !== undefined ? { error: failure.error } : {}),
	});
}

/** Exclude only known non-conversational modes; unknown and non-string modes remain selectable for aliases. */
export function isSelectableLiteLLMModelMode(mode: unknown): boolean {
	return typeof mode !== "string" || !isExcludedDiscoveryMode("litellm", mode);
}

export function normalizeLiteLLMManagementBaseUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/g, "");
	if (!trimmed) return "";
	try {
		const parsed = new URL(trimmed);
		const path = parsed.pathname.replace(/\/+$/g, "");
		parsed.pathname = path.endsWith("/v1") ? path.slice(0, -3) || "/" : path || "/";
		const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
		return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
	} catch {
		return trimmed.replace(/\/v1$/, "");
	}
}

const LITELLM_RESELLER_USAGE_SUFFIX = /\s+\(\d+(?:\.\d+)?[x×] usage\)$/i;

function stripLiteLLMResellerUsageSuffix(name: string): string {
	const cleaned = name.replace(LITELLM_RESELLER_USAGE_SUFFIX, "").trim();
	return cleaned.length > 0 ? cleaned : name;
}

function toLiteLLMDisplayName(modelName: string | undefined, referenceName: string | undefined, id: string): string {
	const cleanedModelName = modelName ? stripLiteLLMResellerUsageSuffix(modelName) : undefined;
	if (cleanedModelName && cleanedModelName !== id) return cleanedModelName;
	return referenceName ? stripLiteLLMResellerUsageSuffix(referenceName) : id;
}

function toNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

function extractLiteLLMRichEntries(payload: unknown): LiteLLMRichModelEntry[] | null {
	if (Array.isArray(payload)) return payload.flatMap(entry => (isRecord(entry) ? [entry] : []));
	if (!isRecord(payload)) return null;
	for (const candidate of [payload.data, payload.models, payload.result, payload.items]) {
		const entries = candidate === undefined ? null : extractLiteLLMRichEntries(candidate);
		if (entries !== null) return entries;
	}
	return null;
}

function getLiteLLMParams(entry: LiteLLMRichModelEntry): LiteLLMRichModelEntry | undefined {
	return isRecord(entry.litellm_params) ? entry.litellm_params : undefined;
}

function getLiteLLMMetadataValue(entry: LiteLLMRichModelEntry, key: string): unknown {
	return entry[key] ?? (isRecord(entry.model_info) ? entry.model_info[key] : undefined);
}

/**
 * `model_info.reasoning_effort_levels` (LiteLLM v1.108+): the wire levels a deployment accepts, onto which
 * the proxy rounds every other requested level. An empty list is no declaration, as in LiteLLM.
 */
function getLiteLLMEffortLevels(entry: LiteLLMRichModelEntry): LiteLLMEffortLevels | undefined {
	const levels = getLiteLLMMetadataValue(entry, "reasoning_effort_levels");
	if (!Array.isArray(levels) || levels.length === 0) return undefined;
	return { efforts: STANDARD_EFFORTS.filter(effort => levels.includes(effort)), acceptsNone: levels.includes("none") };
}

/**
 * Make a deployment's declared effort levels the model's whole effort surface, through the same
 * advertised-ladder contract as `/v1/models` discovery. The declaration outranks the bundled reference
 * (whose ladder and wire map describe another host) and `supported_openai_params` (LiteLLM forwards
 * `reasoning_effort` to any deployment declaring levels). `none` is LiteLLM's never-rounded thinking-off
 * value, so it backs thinking-off rather than a tier and makes reasoning optional. Messages routes keep
 * their Anthropic thinking mode and take only the tiers.
 */
function applyLiteLLMEffortLevels<TApi extends Api>(
	model: ModelSpec<TApi>,
	levels: LiteLLMEffortLevels,
): ModelSpec<TApi> {
	const isAnthropic = model.api === "anthropic-messages";
	if (levels.efforts.length > 0) {
		const advertised: AdvertisedReasoning = {
			kind: "ladder",
			efforts: [...levels.efforts],
			acceptsNone: levels.acceptsNone,
			...(levels.acceptsNone && { requiresEffort: false }),
		};
		return withAdvertisedEfforts(model, advertised, isAnthropic) as ModelSpec<TApi>;
	}
	// No OMP tier was declared (or the group's deployments share none): keep no dial rather than regrowing
	// one from the reference, identity, or KDL. A declaration still means the deployment takes
	// `reasoning_effort`, so the model reasons; thinking-off needs a mode that does not clamp to a tier.
	if (isAnthropic) return { ...model, thinking: undefined };
	return {
		...model,
		reasoning: true,
		thinking: undefined,
		compat: {
			...stripBorrowedEffortCompat(model),
			trustExplicitThinkingOnly: true,
			reasoningDisableMode: levels.acceptsNone ? "none-effort" : "omit",
		} as ModelSpec<TApi>["compat"],
	};
}

/** Positive LiteLLM per-token prices as per-million cost legs; unreported legs stay absent. */
function getLiteLLMReportedCost(entry: LiteLLMRichModelEntry): Partial<ModelSpec<Api>["cost"]> {
	const cost: Partial<ModelSpec<Api>["cost"]> = {};
	for (const [leg, key] of LITELLM_COST_FIELDS) {
		const perToken = toNumber(getLiteLLMMetadataValue(entry, key));
		if (perToken !== undefined && perToken > 0) cost[leg] = perToken * 1_000_000;
	}
	return cost;
}

function getLiteLLMRichModelId(entry: LiteLLMRichModelEntry): string | undefined {
	return (
		toNonEmptyString(entry.model_group) ??
		toNonEmptyString(entry.model_name) ??
		toNonEmptyString(entry.id) ??
		toNonEmptyString(getLiteLLMParams(entry)?.model)
	);
}

function getSupportedOpenAIParams(entry: LiteLLMRichModelEntry): string[] | undefined {
	const value = getLiteLLMMetadataValue(entry, "supported_openai_params");
	return Array.isArray(value) ? value.flatMap(item => (typeof item === "string" ? [item] : [])) : undefined;
}

/** Lowercased `provider` of a `provider/model` string. */
function liteLLMModelProviderPrefix(value: unknown): string | undefined {
	const model = toNonEmptyString(value);
	const separator = model?.indexOf("/") ?? -1;
	return model && separator > 0 ? model.slice(0, separator).toLowerCase() : undefined;
}

function classifyLiteLLMApiRoute(entry: LiteLLMRichModelEntry | undefined, id: string): LiteLLMApiRoute {
	if (entry) {
		const providers = Array.isArray(entry.providers)
			? entry.providers.flatMap(provider => toNonEmptyString(provider)?.toLowerCase() ?? [])
			: [];
		if (providers.length > 0) return providers.every(provider => provider === "openai") ? "openai" : "other";
		const params = getLiteLLMParams(entry);
		const provider =
			toNonEmptyString(params?.custom_llm_provider)?.toLowerCase() ??
			liteLLMModelProviderPrefix(params?.model) ??
			liteLLMModelProviderPrefix(getLiteLLMMetadataValue(entry, "base_model"));
		if (provider) return provider === "openai" ? "openai" : "other";
	}
	const modelId = id.toLowerCase().startsWith("openai/") ? id.slice("openai/".length) : id;
	return isLikelyOpenAIResponsesModelId(modelId) ? "openai" : "unknown";
}

/**
 * Transport for a LiteLLM model group: `mode: "decisions"` answers only on the
 * proxy's `/v1/decisions` route, OpenAI-backed groups use Responses, and every
 * other group uses `fallbackApi`.
 */
export function resolveLiteLLMApi(
	entry: Record<string, unknown> | undefined,
	id: string,
	fallbackApi: Api = "openai-completions",
): Api {
	if (entry && getLiteLLMMetadataValue(entry, "mode") === "decisions") return "openai-decisions";
	return classifyLiteLLMApiRoute(entry, id) === "openai" ? "openai-responses" : fallbackApi;
}

/** `kind` a LiteLLM row takes on `api`: runner apis (Decisions → judge) leave the chat roster; chat transports add nothing. */
function liteLLMRunnerKind(api: Api): { kind?: ModelKind } {
	const kind = runnerApiKind(api);
	return kind ? { kind } : {};
}

/** A wildcard access placeholder (`all-team-models`, …) carrying no real model metadata. */
function isLiteLLMUnusableSentinelPlaceholder(entry: LiteLLMRichModelEntry): boolean {
	const isSentinel = (value: unknown): boolean => {
		const id = toNonEmptyString(value);
		return id !== undefined && LITELLM_UNUSABLE_SENTINEL_IDS[id] === true;
	};
	const isSentinelOrAbsent = (value: unknown): boolean => toNonEmptyString(value) === undefined || isSentinel(value);
	const meta = (key: string): unknown => getLiteLLMMetadataValue(entry, key);
	const providers = entry.providers;
	return (
		(isSentinel(entry.model_group) || isSentinel(entry.id)) &&
		isSentinelOrAbsent(entry.id) &&
		isSentinelOrAbsent(entry.model_name) &&
		isSentinelOrAbsent(getLiteLLMParams(entry)?.model) &&
		(providers === undefined || (Array.isArray(providers) && providers.length === 0)) &&
		toPositiveNumber(meta("max_input_tokens"), null) === null &&
		toPositiveNumber(meta("max_output_tokens"), null) === null &&
		!["supports_vision", "supports_reasoning", "supports_function_calling", "supports_tools"].some(
			key => meta(key) === true,
		) &&
		!getSupportedOpenAIParams(entry)?.length
	);
}

function mapLiteLLMRichEntry<TApi extends Api>(
	entry: LiteLLMRichModelEntry,
	id: string,
	endpoint: string,
	options: FetchLiteLLMRichModelsOptions<TApi>,
	runtimeBaseUrl: string,
): LiteLLMRichEndpointModel<TApi> {
	const reference = options.referenceResolver?.(id);
	const reportedContextWindow = toPositiveNumber(getLiteLLMMetadataValue(entry, "max_input_tokens"), null);
	const reportedMaxTokens = toPositiveNumber(getLiteLLMMetadataValue(entry, "max_output_tokens"), null);
	const contextWindow =
		reportedContextWindow ?? reference?.contextWindow ?? OPENAI_COMPAT_DISCOVERY_DEFAULT_CONTEXT_WINDOW;
	const reportedCost = getLiteLLMReportedCost(entry);
	const supportsVision = getLiteLLMMetadataValue(entry, "supports_vision");
	const supportsReasoning = getLiteLLMMetadataValue(entry, "supports_reasoning");
	const supportsFunctionCalling = getLiteLLMMetadataValue(entry, "supports_function_calling");
	const supportedOpenAIParams = getSupportedOpenAIParams(entry);
	// LiteLLM's `ModelGroupInfo` coerces every capability it could not look up (a deployment missing from its
	// cost map) to `false` and `supported_openai_params` to `[]`, so `/model_group/info` proves tool support
	// only affirmatively; a defaulted `false` must not push a tool-capable model onto an in-band dialect (#21061).
	const reportedFunctionCalling =
		supportsFunctionCalling === true || (supportsFunctionCalling === false && endpoint !== "/model_group/info")
			? supportsFunctionCalling
			: undefined;
	const reportedToolParams = supportedOpenAIParams?.length
		? supportedOpenAIParams.some(param => ["tools", "tool_choice", "functions", "function_call"].includes(param))
		: undefined;
	const supportsTools = reportedFunctionCalling ?? reportedToolParams ?? reference?.supportsTools;
	// Only effort hints come from the reference: it resolves against the global catalog, so a
	// colliding proxy alias must not inherit another provider's transport compat (#9938). The effort
	// map travels with the inherited ladder; whether `reasoning_effort` is sent at all is a host
	// contract, so only a same-provider reference lends that.
	const referenceCompat = reference?.compat as OpenAICompat | undefined;
	const sameProviderCompat = reference?.provider === options.provider ? referenceCompat : undefined;
	const compat: OpenAICompat = {
		supportsStore: false,
		supportsDeveloperRole: false,
		...(supportedOpenAIParams !== undefined
			? { supportsReasoningEffort: supportedOpenAIParams.includes("reasoning_effort") }
			: sameProviderCompat?.supportsReasoningEffort !== undefined
				? { supportsReasoningEffort: sameProviderCompat.supportsReasoningEffort }
				: {}),
		...(referenceCompat?.reasoningEffortMap ? { reasoningEffortMap: referenceCompat.reasoningEffortMap } : {}),
		...(sameProviderCompat?.omitReasoningEffort !== undefined
			? { omitReasoningEffort: sameProviderCompat.omitReasoningEffort }
			: {}),
		// The deployment's own vision declaration outranks id-keyed text-only class guards (#11982).
		...(supportsVision === true ? { stripImageInput: false } : {}),
	};
	const api = options.resolveApi?.(entry, id) ?? options.api;
	return {
		model: {
			id,
			name: toLiteLLMDisplayName(toNonEmptyString(entry.model_name), reference?.name, id),
			api,
			...liteLLMRunnerKind(api),
			provider: options.provider,
			baseUrl: runtimeBaseUrl,
			contextWindow,
			maxTokens:
				reportedMaxTokens ??
				reference?.maxTokens ??
				Math.min(contextWindow, OPENAI_COMPAT_DISCOVERY_DEFAULT_MAX_TOKENS),
			input:
				typeof supportsVision === "boolean"
					? supportsVision
						? ["text", "image"]
						: ["text"]
					: reference
						? inheritReferenceInput(reference, options.provider)
						: ["text"],
			reasoning: typeof supportsReasoning === "boolean" ? supportsReasoning : reference?.reasoning,
			thinking: reference?.thinking,
			cost:
				reportedCost.input === undefined && reportedCost.output === undefined
					? (costReference(id, reference)?.cost ?? UNKNOWN_PROXY_COST)
					: { ...UNKNOWN_PROXY_COST, ...reportedCost },
			...(supportsTools !== undefined ? { supportsTools } : {}),
			compat: compat as ModelSpec<TApi>["compat"],
		},
		apiRoute: classifyLiteLLMApiRoute(entry, id),
		supportsVision,
		supportsReasoning,
		hasContextWindow: reportedContextWindow !== null,
		hasMaxTokens: reportedMaxTokens !== null,
		hasToolMetadata: reportedFunctionCalling !== undefined || reportedToolParams !== undefined,
		hasSupportedOpenAIParams: supportedOpenAIParams !== undefined,
		hasMode: typeof getLiteLLMMetadataValue(entry, "mode") === "string",
		hasDeploymentModelInfo: endpoint !== "/model_group/info",
		effortLevels: getLiteLLMEffortLevels(entry),
		reportedCost,
	};
}

/**
 * Field-wise compat union for the management endpoints describing one group: they are complementary,
 * so a later endpoint overrides only the axes it reports; an absent axis means "no news", never "retract".
 */
function mergeLiteLLMCompat<TApi extends Api>(
	existing: ModelSpec<TApi>["compat"],
	next: ModelSpec<TApi>["compat"],
	nextReportedParams: boolean,
): ModelSpec<TApi>["compat"] {
	if (!existing) return next;
	if (!next) return existing;
	const merged: Record<string, unknown> = { ...(existing as Record<string, unknown>) };
	for (const axis in next as Record<string, unknown>) {
		const value = (next as Record<string, unknown>)[axis];
		if (value !== undefined) merged[axis] = value;
	}
	// Only a reported `supported_openai_params` list is evidence for `supportsReasoningEffort`;
	// a reference-inferred value must not override the other endpoint's verdict (#11985).
	if (!nextReportedParams) {
		const reported = (existing as Record<string, unknown>).supportsReasoningEffort;
		if (reported === undefined) delete merged.supportsReasoningEffort;
		else merged.supportsReasoningEffort = reported;
	}
	return merged as unknown as ModelSpec<TApi>["compat"];
}

function mergeLiteLLMRichEndpointModels<TApi extends Api>(
	existing: LiteLLMRichEndpointModel<TApi>,
	next: LiteLLMRichEndpointModel<TApi>,
): LiteLLMRichEndpointModel<TApi> {
	const apiRoute =
		existing.apiRoute === "other" || next.apiRoute === "other"
			? "other"
			: existing.apiRoute === "openai" || next.apiRoute === "openai"
				? "openai"
				: "unknown";
	// Only a group's `mode` selects a runner api, so a runner api reported by either side wins.
	const runnerApi = [next.model.api, existing.model.api].find(api => runnerApiKind(api) !== undefined);
	const api = runnerApi ?? (next.apiRoute === apiRoute ? next.model.api : existing.model.api);
	const model: ModelSpec<TApi> = {
		...existing.model,
		api,
		...liteLLMRunnerKind(api),
		name: next.model.name === next.model.id ? existing.model.name : next.model.name,
		contextWindow: next.hasContextWindow ? next.model.contextWindow : existing.model.contextWindow,
		maxTokens: next.hasMaxTokens ? next.model.maxTokens : existing.model.maxTokens,
		input: typeof next.supportsVision === "boolean" ? next.model.input : existing.model.input,
		reasoning: typeof next.supportsReasoning === "boolean" ? next.model.reasoning : existing.model.reasoning,
		cost: { ...existing.model.cost, ...existing.reportedCost, ...next.reportedCost },
		compat: mergeLiteLLMCompat(existing.model.compat, next.model.compat, next.hasSupportedOpenAIParams),
	};
	if (next.hasToolMetadata) model.supportsTools = next.model.supportsTools;
	return {
		...next,
		apiRoute,
		model,
		effortLevels: next.effortLevels ?? existing.effortLevels,
		hasDeploymentModelInfo: existing.hasDeploymentModelInfo || next.hasDeploymentModelInfo,
		reportedCost: { ...existing.reportedCost, ...next.reportedCost },
		hasContextWindow: existing.hasContextWindow || next.hasContextWindow,
		hasMaxTokens: existing.hasMaxTokens || next.hasMaxTokens,
		hasToolMetadata: existing.hasToolMetadata || next.hasToolMetadata,
		hasSupportedOpenAIParams: existing.hasSupportedOpenAIParams || next.hasSupportedOpenAIParams,
		hasMode: existing.hasMode || next.hasMode,
	};
}

/** Whether a group still lacks an axis besides effort levels that a later endpoint may answer. */
function liteLLMEntryNeedsMetadata<TApi extends Api>(
	entry: LiteLLMRichEndpointModel<TApi>,
	options: FetchLiteLLMRichModelsOptions<TApi>,
): boolean {
	const reportedLegs = Object.keys(entry.reportedCost).length;
	return (
		typeof entry.supportsVision !== "boolean" ||
		(options.resolveApi !== undefined && (entry.apiRoute === "unknown" || !entry.hasMode)) ||
		(reportedLegs > 0 && reportedLegs < LITELLM_COST_FIELDS.length)
	);
}

/**
 * Take only a per-deployment endpoint's effort declaration. Used for groups
 * whose other axes earlier endpoints already answered: `/model/info` lists one
 * row per deployment, and those rows must not overwrite the group's aggregate
 * limits, vision, cost, or mode.
 */
function mergeLiteLLMEffortLevels<TApi extends Api>(
	existing: LiteLLMRichEndpointModel<TApi>,
	next: LiteLLMRichEndpointModel<TApi>,
): LiteLLMRichEndpointModel<TApi> {
	return {
		...existing,
		effortLevels: next.effortLevels ?? existing.effortLevels,
		hasDeploymentModelInfo: existing.hasDeploymentModelInfo || next.hasDeploymentModelInfo,
	};
}

/** One LiteLLM endpoint probe: its models, a recorded failure, or nothing usable. */
type LiteLLMRichEndpointResult<TApi extends Api> =
	| LiteLLMRichModels<LiteLLMRichEndpointModel<TApi>>
	| { failure: LiteLLMRichEndpointFailure }
	| null;

async function fetchLiteLLMRichEndpoint<TApi extends Api>(
	endpoint: string,
	options: FetchLiteLLMRichModelsOptions<TApi>,
	managementBaseUrl: string,
	runtimeBaseUrl: string,
	signal?: AbortSignal,
): Promise<LiteLLMRichEndpointResult<TApi>> {
	const fetchImpl = discoveryFetch(options.fetch);
	const requestHeaders: Record<string, string> = {
		Accept: "application/json",
		...options.headers,
		...(options.apiKey && { Authorization: `Bearer ${options.apiKey}` }),
	};
	const fetchPage = async (
		page?: number,
	): Promise<{ payload: unknown; status: number } | { failure: LiteLLMRichEndpointFailure } | null> => {
		let response: Response;
		try {
			response = await fetchImpl(`${managementBaseUrl}${endpoint}${page === undefined ? "" : `?page=${page}`}`, {
				method: "GET",
				headers: requestHeaders,
				signal,
			});
		} catch (error) {
			return { failure: { endpoint, reason: "network-error", error } };
		}
		if (!response.ok) {
			return response.status === 404 && page === undefined
				? null
				: { failure: { endpoint, reason: "http-status", status: response.status } };
		}
		try {
			return { payload: await response.json(), status: response.status };
		} catch (error) {
			return { failure: { endpoint, reason: "invalid-json", status: response.status, error } };
		}
	};
	const firstPage = await fetchPage();
	if (!firstPage || "failure" in firstPage) return firstPage;
	const entries = extractLiteLLMRichEntries(firstPage.payload);
	if (!entries || entries.length === 0) return null;
	// /v2/model/info returns {current_page, total_pages, data}; older endpoints and unpaginated /v2 proxies do not.
	if (
		endpoint === "/v2/model/info" &&
		isRecord(firstPage.payload) &&
		("current_page" in firstPage.payload || "total_pages" in firstPage.payload)
	) {
		const { current_page: currentPage, total_pages: totalPages, total_count: totalCount } = firstPage.payload;
		const invalidPage = (status: number) => ({
			failure: { endpoint, reason: "invalid-pagination" as const, status },
		});
		if (
			currentPage !== 1 ||
			typeof totalPages !== "number" ||
			!Number.isSafeInteger(totalPages) ||
			totalPages < 1 ||
			totalPages > LITELLM_MAX_RICH_PAGES ||
			(totalCount !== undefined &&
				(typeof totalCount !== "number" || !Number.isSafeInteger(totalCount) || totalCount < entries.length))
		) {
			return invalidPage(firstPage.status);
		}
		const remainingPages = await Promise.all(
			Array.from({ length: totalPages - 1 }, (_, index) => fetchPage(index + 2)),
		);
		for (const [index, nextPage] of remainingPages.entries()) {
			if (!nextPage || "failure" in nextPage) return nextPage ?? invalidPage(firstPage.status);
			const nextEntries = extractLiteLLMRichEntries(nextPage.payload);
			if (
				!isRecord(nextPage.payload) ||
				nextPage.payload.current_page !== index + 2 ||
				nextPage.payload.total_pages !== totalPages ||
				(totalCount !== undefined && nextPage.payload.total_count !== totalCount) ||
				!nextEntries?.length
			) {
				return invalidPage(nextPage.status);
			}
			entries.push(...nextEntries);
		}
		if (totalCount !== undefined && entries.length !== totalCount) return invalidPage(firstPage.status);
	}
	const deduped = new Map<string, LiteLLMRichEndpointModel<TApi>>();
	const excludedModelIds = new Set<string>();
	for (const entry of entries) {
		if (isLiteLLMUnusableSentinelPlaceholder(entry)) continue;
		const modelId = getLiteLLMRichModelId(entry);
		if (!isSelectableLiteLLMModelMode(getLiteLLMMetadataValue(entry, "mode"))) {
			if (modelId) {
				excludedModelIds.add(modelId);
				deduped.delete(modelId);
			}
			continue;
		}
		if (!modelId || excludedModelIds.has(modelId)) continue;
		const next = mapLiteLLMRichEntry(entry, modelId, endpoint, options, runtimeBaseUrl);
		const existing = deduped.get(modelId);
		const declared = existing?.effortLevels;
		if (declared && next.effortLevels) {
			// LiteLLM routes each call to any deployment of the group, so only
			// levels every declaring deployment accepts are safe to offer.
			next.effortLevels = {
				efforts: next.effortLevels.efforts.filter(effort => declared.efforts.includes(effort)),
				acceptsNone: next.effortLevels.acceptsNone && declared.acceptsNone,
			};
		}
		deduped.set(modelId, existing ? mergeLiteLLMRichEndpointModels(existing, next) : next);
	}
	if (deduped.size === 0 && excludedModelIds.size === 0) return null;
	return {
		models: Array.from(deduped.values()).sort((left, right) => left.model.id.localeCompare(right.model.id)),
		excludedModelIds,
	};
}

async function fetchLiteLLMRichModelsInternal<TApi extends Api>(
	options: FetchLiteLLMRichModelsOptions<TApi>,
): Promise<LiteLLMRichModels<ModelSpec<TApi>> | null> {
	const managementBaseUrl = normalizeLiteLLMManagementBaseUrl(options.baseUrl);
	const runtimeBaseUrl = options.baseUrl.trim().replace(/\/$/, "");
	if (!managementBaseUrl || !runtimeBaseUrl) return null;
	const fetchModels = async (signal?: AbortSignal): Promise<LiteLLMRichModels<ModelSpec<TApi>> | null> => {
		const deduped = new Map<string, LiteLLMRichEndpointModel<TApi>>();
		const excludedModelIds = new Set<string>();
		let metadataFailure: LiteLLMRichEndpointFailure | undefined;
		for (const endpoint of LITELLM_RICH_ENDPOINTS) {
			let result: LiteLLMRichEndpointResult<TApi>;
			try {
				// A hard deadline: a transport that ignores abort must not hold
				// discovery, or the metadata already gathered, past it.
				result = await untilAborted(
					signal,
					fetchLiteLLMRichEndpoint(endpoint, options, managementBaseUrl, runtimeBaseUrl, signal),
				);
			} catch (error) {
				if (!signal?.aborted) throw error;
				metadataFailure ??= { endpoint, reason: "network-error", error };
				break;
			}
			if (!result) continue;
			if ("failure" in result) {
				// A 401 belongs to the caller's auth-retry path, so warning on it would be premature;
				// a 403 is never retried and outranks other failures.
				if (
					result.failure.status !== 401 &&
					(!metadataFailure || (metadataFailure.status !== 403 && result.failure.status === 403))
				) {
					metadataFailure = result.failure;
				}
				continue;
			}
			for (const modelId of result.excludedModelIds) {
				const existing = deduped.get(modelId);
				if (existing && !liteLLMEntryNeedsMetadata(existing, options)) {
					continue;
				}
				excludedModelIds.add(modelId);
				deduped.delete(modelId);
			}
			const hadPriorModels = deduped.size > 0;
			for (const next of result.models) {
				if (excludedModelIds.has(next.model.id)) continue;
				const existing = deduped.get(next.model.id);
				if (existing) {
					deduped.set(
						next.model.id,
						liteLLMEntryNeedsMetadata(existing, options)
							? mergeLiteLLMRichEndpointModels(existing, next)
							: mergeLiteLLMEffortLevels(existing, next),
					);
				} else if (!hadPriorModels) {
					deduped.set(next.model.id, next);
				}
			}
			// Effort levels live only in per-deployment `model_info`, and a
			// declaration is itself reasoning evidence, so every group needs it.
			let needsMoreMetadata = deduped.size === 0;
			for (const entry of deduped.values()) {
				if (
					liteLLMEntryNeedsMetadata(entry, options) ||
					(!entry.hasDeploymentModelInfo && entry.effortLevels === undefined)
				) {
					needsMoreMetadata = true;
					break;
				}
			}
			if (!needsMoreMetadata) break;
		}
		if (deduped.size === 0) {
			if (excludedModelIds.size > 0) {
				return { models: [], excludedModelIds };
			}
			if (metadataFailure) warnLiteLLMMetadataFallback(managementBaseUrl, metadataFailure);
			return null;
		}
		return {
			// Applied once, after every endpoint merged: the declaration owns the
			// effort surface over the reference and the params-list verdict.
			models: Array.from(deduped.values(), entry =>
				entry.effortLevels ? applyLiteLLMEffortLevels(entry.model, entry.effortLevels) : entry.model,
			).sort((left, right) => left.id.localeCompare(right.id)),
			excludedModelIds,
		};
	};
	if (options.signal !== undefined) return fetchModels(options.signal);
	return options.timeoutMs !== undefined
		? withOpenAICompatibleDiscoveryTimeout(options.timeoutMs, fetchModels)
		: fetchModels();
}

export async function fetchLiteLLMRichModels<TApi extends Api>(
	options: FetchLiteLLMRichModelsOptions<TApi>,
): Promise<ModelSpec<TApi>[] | null> {
	return (await fetchLiteLLMRichModelsInternal(options))?.models ?? null;
}

export function litellmModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? getDefaultModelDiscoveryBaseUrl("litellm")!;
	return {
		providerId: "litellm",
		dynamicModelsAuthoritative: true,
		// Virtual keys on one proxy can see different rosters.
		cacheProviderId: resolveModelCacheProviderId("litellm", { apiKey, baseUrl }),
		// Authenticated /v1/models is the selectable roster; management endpoints only add metadata for those ids.
		fetchDynamicModels: async () => {
			const modelsDevReferences = await loadModelsDevReferences<Api>(catalogFetchOf(config));
			const resolveReference = createReferenceResolver(modelsDevReferences);
			const scopedModels = await fetchOpenAICompatibleModels<Api>({
				api: "openai-completions",
				provider: "litellm",
				baseUrl,
				apiKey,
				mapModel: (entry, defaults) => {
					if (!isSelectableLiteLLMModelMode(entry.mode)) return null;
					const model = mapWithBundledReference(entry, defaults, resolveReference(defaults.id));
					const api = resolveLiteLLMApi(entry, model.id);
					return { ...model, api, ...liteLLMRunnerKind(api), name: stripLiteLLMResellerUsageSuffix(model.name) };
				},
				fetch: config?.fetch,
			});
			if (scopedModels === null) {
				logger.warn("LiteLLM /v1/models unavailable; cannot determine the authorized model roster", { baseUrl });
				return null;
			}
			if (scopedModels.length === 0) return [];
			const rich = await fetchLiteLLMRichModelsInternal<Api>({
				api: "openai-completions",
				provider: "litellm",
				baseUrl,
				apiKey,
				fetch: config?.fetch,
				referenceResolver: resolveReference,
				resolveApi: resolveLiteLLMApi,
				timeoutMs: 10_000,
			});
			const richById = new Map(rich?.models.map(model => [model.id, model]));
			// Bare catalog names may label proxy namespaces, but never enrich pricing, limits, or routing.
			return scopedModels
				.filter(model => !rich?.excludedModelIds.has(model.id))
				.map(model => {
					const resolved = richById.get(model.id) ?? model;
					const name = toLiteLLMDisplayName(
						resolved.name,
						resolveReference(bareModelId(resolved.id))?.name,
						resolved.id,
					);
					return name === resolved.name ? resolved : { ...resolved, name };
				});
		},
	};
}

export function vllmModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	const baseUrl = config?.baseUrl ?? getDefaultModelDiscoveryBaseUrl("vllm")!;
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "vllm" as GeneratedProvider,
		baseUrl,
		apiKey: config?.apiKey,
		config,
		skipPublishedEffortLadders: true,
		cacheProviderId: resolveModelCacheProviderId("vllm", { baseUrl }),
		discovery: { timeoutMs: 10_000 },
		mapModel: (entry, defaults, reference) => {
			const model = mapWithBundledReference(entry, defaults, reference);
			const identity = classifyModel("vllm", model.id, { lenient: true });
			return {
				...model,
				contextWindow: toPositiveNumber(entry.max_model_len, model.contextWindow),
				// vLLM reports no reasoning bit, but Qwen 3.8+ open weights always think.
				reasoning: identity.class === "qwen" && revisionAtLeast(identity.revision, "3.8") ? true : model.reasoning,
			};
		},
	});
}

export function nanoGptModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "https://nano-gpt.com/api/v1";
	const resolveReference = createReferenceResolver(() =>
		createBundledReferenceMap<"openai-completions">("nanogpt" as GeneratedProvider),
	);
	return {
		providerId: "nanogpt",
		...(apiKey && {
			fetchDynamicModels: async () => {
				// Base ids with a `:thinking` variant are reasoning-capable.
				const thinkingBaseIds = new Set<string>();
				const models = await fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: "nanogpt",
					baseUrl,
					apiKey,
					// Only the detailed roster carries per-model pricing, names, and limits (output cap: `max_output_tokens`).
					query: { detailed: "true" },
					mapModel: (entry, defaults) => {
						const maxOutputTokens = entry.max_output_tokens ?? entry.max_completion_tokens;
						const mapped = mapWithBundledReference(
							{ ...entry, max_completion_tokens: maxOutputTokens },
							defaults,
							resolveReference(defaults.id),
						);
						// `vision` adds images to a model omp does not bundle; a bundled row keeps its own modalities.
						const addsImages =
							isRecord(entry.capabilities) &&
							entry.capabilities.vision === true &&
							!mapped.input.includes("image") &&
							!getBundledModel("nanogpt", defaults.id);
						return {
							...mapped,
							input: addsImages ? [...mapped.input, "image"] : mapped.input,
							cost: { ...mapped.cost, ...perMillionPricingCost(entry.pricing, mapped.cost) },
						};
					},
					filterModel: (_entry, model) => {
						const match = NANO_GPT_THINKING_SUFFIX_RE.exec(model.id);
						if (match) {
							thinkingBaseIds.add(model.id.slice(0, match.index));
							return false;
						}
						return isLikelyNanoGptTextModelId(model.id);
					},
					fetch: config?.fetch,
				});
				if (!models) return null;
				for (const model of models) {
					if (!model.reasoning && thinkingBaseIds.has(model.id)) {
						(model as { reasoning: boolean }).reasoning = true;
					}
				}
				return models;
			},
		}),
	};
}

// Copilot ids whose cached route predates the Responses pin: an older cache still says
// openai-completions, which Copilot answers with 400 unsupported_api_for_model (#7096, #8807, #12901).
const COPILOT_CACHE_INVALIDATED_MODEL_IDS = [
	"gpt-6-astra",
	"gpt-6-astra-1m",
	"grok-4.5",
	"grok-4.5-1m",
	"grok-4.6",
	"grok-4.6-1m",
	"grok-4.7",
	"grok-4.7-1m",
	"mai-code-1-flash-picker",
];

function nestedRecord(entry: Record<string, unknown>, outer: string, inner: string): Record<string, unknown> {
	const outerValue = entry[outer];
	const innerValue = isRecord(outerValue) ? outerValue[inner] : undefined;
	return isRecord(innerValue) ? innerValue : {};
}

/** Prompt boundary of a `billing.token_prices.{default,long_context}` tier. */
function copilotTierContextMax(tier: unknown): number | undefined {
	return isRecord(tier) ? (toNumber(tier.max_prompt_tokens) ?? toNumber(tier.context_max)) : undefined;
}

/**
 * What a Copilot `/models` row serves the account, or `undefined` when it is unusable:
 * `policy.state: "disabled"` blocks (#16199), while `model_picker_enabled: false` does not
 * (opencode#57955). `type: "chat"` (or untyped) rows are chat models and `type: "decisions"`
 * rows judges; other types (embeddings) are skipped.
 */
function copilotModelKind(entry: OpenAICompatibleModelRecord): "chat" | "judge" | undefined {
	if (isRecord(entry.policy) && entry.policy.state === "disabled") return undefined;
	const type = isRecord(entry.capabilities) ? entry.capabilities.type : undefined;
	if (typeof type !== "string" || type === "chat") return "chat";
	return type === "decisions" ? "judge" : undefined;
}

/** Round per-1M token USD costs to 9 decimal places to avoid binary-float drift and `-0`. */
function roundCopilotCost(value: number): number {
	return Math.round(value * 1e9) / 1e9 || 0;
}

/** Convert a Copilot `token_prices` figure (cents per `batch_size` tokens, default 1M) to USD per 1M tokens. */
function copilotPriceToPerMillion(price: number, batchSize: number | undefined): number {
	const raw =
		batchSize === undefined || batchSize === 1_000_000 ? price / 100 : (price * 1_000_000) / (batchSize * 100);
	return roundCopilotCost(raw);
}

/**
 * Price a Copilot tier (hundredths of a dollar per `batch_size` tokens, default 1M).
 * `batch_size <= 0` marks an unpriced sentinel row (e.g. `gpt-5.4-nano`, legacy `gpt-4o`) and
 * returns `undefined` so the bundled/reference price survives. Omitted cache legs are unknown,
 * not free: they carry over from `inherited`, scaled by the input-price ratio under `tier-cache-follows-input`.
 */
function copilotTierCost(
	tier: unknown,
	inherited: ModelSpec<Api>["cost"],
	scaleCacheWithInput: boolean,
	batchSize: number | undefined,
): TokenCost | undefined {
	if (batchSize !== undefined && batchSize <= 0) return undefined;
	if (!isRecord(tier)) return undefined;
	const inputPrice = toNumber(tier.input_price);
	const outputPrice = toNumber(tier.output_price);
	const cacheReadPrice = toNumber(tier.cache_read_price) ?? toNumber(tier.cache_price);
	const cacheWritePrice = toNumber(tier.cache_write_price);
	if (inputPrice === undefined || outputPrice === undefined) return undefined;
	const input = copilotPriceToPerMillion(inputPrice, batchSize);
	const ratio = scaleCacheWithInput && inherited.input > 0 ? input / inherited.input : 1;
	return {
		input,
		output: copilotPriceToPerMillion(outputPrice, batchSize),
		cacheRead:
			cacheReadPrice !== undefined
				? copilotPriceToPerMillion(cacheReadPrice, batchSize)
				: roundCopilotCost(inherited.cacheRead * ratio),
		cacheWrite:
			cacheWritePrice !== undefined
				? copilotPriceToPerMillion(cacheWritePrice, batchSize)
				: roundCopilotCost(inherited.cacheWrite * ratio),
	};
}

/**
 * Wrap a Copilot list-price card with its `billing.promo` discount and expiry timestamp so
 * active sessions bill the promo rate now and automatically revert to list price after `ends_at`.
 */
function applyCopilotPromo(cost: TokenCost, promo: unknown): ModelSpec<Api>["cost"] {
	if (!isRecord(promo)) return cost;
	const discountPercent = toNumber(promo.discount_percent);
	if (discountPercent === undefined || discountPercent <= 0 || discountPercent > 100) return cost;
	const endsAt = typeof promo.ends_at === "string" ? Date.parse(promo.ends_at) : Number.NaN;
	if (!Number.isFinite(endsAt)) return cost;
	const factor = (100 - discountPercent) / 100;
	const discounted: TokenCost = {
		input: roundCopilotCost(cost.input * factor),
		output: roundCopilotCost(cost.output * factor),
		cacheRead: roundCopilotCost(cost.cacheRead * factor),
		cacheWrite: roundCopilotCost(cost.cacheWrite * factor),
	};
	return datedCost(discounted, [{ effectiveFrom: endsAt, ...cost }]);
}

/** Preferred request API advertised by Copilot's `supported_endpoints` array, if present. */
function copilotEndpointApi(entry: OpenAICompatibleModelRecord): Api | undefined {
	const endpoints = Array.isArray(entry.supported_endpoints) ? entry.supported_endpoints : undefined;
	if (!endpoints || endpoints.length === 0) return undefined;
	const supported = new Set(endpoints.filter((ep): ep is string => typeof ep === "string"));
	if (supported.has("/v1/messages")) return "anthropic-messages";
	if (supported.has("/responses")) return "openai-responses";
	if (supported.has("/chat/completions")) return "openai-completions";
	return undefined;
}

/** Judgment API a Copilot decision row's `supported_endpoints` array names, if any. */
function copilotJudgmentApi(entry: OpenAICompatibleModelRecord): Api | undefined {
	const endpoints = Array.isArray(entry.supported_endpoints) ? entry.supported_endpoints : undefined;
	if (endpoints?.includes("/v1/decisions")) return "openai-decisions";
	if (endpoints?.includes("/v1/systemone")) return "typesafe";
	return undefined;
}

/**
 * One Copilot decision row (`capabilities.type: "decisions"`) as a judge on the judgment API its
 * `supported_endpoints` names, or `null` on a route no judgment wire speaks. The row keeps the
 * path-less Copilot host discovery used, like chat rows, so provider overrides and per-credential plan hosts apply
 * unchanged; the `judgment-base-path` rule supplies any route prefix below it.
 */
function mapCopilotDecisionModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<Api>,
	requestBaseUrl: string,
): ModelSpec<Api> | null {
	const api = copilotJudgmentApi(entry);
	if (!api) return null;
	const limits = nestedRecord(entry, "capabilities", "limits");
	const supports = nestedRecord(entry, "capabilities", "supports");
	const tokenPrices = nestedRecord(entry, "billing", "token_prices");
	const listCost = copilotTierCost(tokenPrices.default, defaults.cost, false, toNumber(tokenPrices.batch_size));
	const promo = isRecord(entry.billing) ? entry.billing.promo : undefined;
	return {
		...defaults,
		name: typeof entry.name === "string" && entry.name.trim().length > 0 ? entry.name : defaults.name,
		api,
		baseUrl: requestBaseUrl,
		headers: mergeCopilotApiHeaders(),
		input: toBoolean(supports.vision) === true ? ["text", "image"] : ["text"],
		contextWindow: toPositiveNumber(limits.max_context_window_tokens, defaults.contextWindow),
		cost: listCost && promo ? applyCopilotPromo(listCost, promo) : (listCost ?? defaults.cost),
		kind: "judge",
		reasoning: false,
		supportsTools: false,
	};
}

function copilotLongContextLabel(tokens: number): string {
	return tokens >= 1_000_000 ? `${Math.floor(tokens / 1_000_000)}M` : `${Math.round(tokens / 1_000)}K`;
}

/**
 * Synthesize the opt-in `-1m` sibling for a model reporting a long-context price tier. It keeps the
 * upstream id on the wire via `requestModelId`; the base row stays on the default tier.
 */
function createCopilotLongContextVariant(
	base: ModelSpec<Api>,
	fullContextWindow: number | null,
	maxTokens: number | null,
	longContext: unknown,
	batchSize: number | undefined,
): ModelSpec<Api> | undefined {
	const longContextMax = copilotTierContextMax(longContext);
	if (longContextMax === undefined || longContextMax <= 0 || fullContextWindow === null || maxTokens === null) {
		return undefined;
	}
	const variantWindow = Math.min(fullContextWindow, longContextMax + maxTokens);
	if (base.contextWindow === null || variantWindow <= base.contextWindow) return undefined;
	const variant: ModelSpec<Api> = {
		...base,
		id: `${base.id}-1m`,
		requestModelId: base.id,
		name: `${base.name} (${copilotLongContextLabel(variantWindow)})`,
		contextWindow: variantWindow,
		contextPromotionTarget: undefined,
	};
	let scaleCache: boolean;
	try {
		scaleCache = resolveCatalogAxes(variant).tierCacheFollowsInput === true;
	} catch (error) {
		// Rows the rule tree cannot place are skipped instead of failing every live row, so the base promotes nowhere.
		if (!(error instanceof AmbiguousOverlapError || error instanceof AmbiguousIdentityError)) throw error;
		logger.warn("Copilot discovery skipped a long-context tier the rules cannot place", {
			model: variant.id,
			error: error.message,
		});
		return undefined;
	}
	const longCost = copilotTierCost(longContext, base.cost, scaleCache, batchSize);
	if (longCost) variant.cost = longCost;
	return variant;
}

/** One selectable Copilot `/models` row, capped to its default price tier; its long-context sibling goes to `variants`. */
function mapCopilotModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<Api>,
	reference: ModelSpec<Api> | undefined,
	providerReference: ModelSpec<Api> | undefined,
	requestBaseUrl: string,
	variants: ModelSpec<Api>[],
): ModelSpec<Api> {
	const limits = nestedRecord(entry, "capabilities", "limits");
	const supports = nestedRecord(entry, "capabilities", "supports");
	const maxPromptTokens = toNumber(limits.max_prompt_tokens);
	// The total window wins; max_prompt_tokens is only Copilot's prompt budget.
	const contextWindow =
		toPositiveNumber(limits.max_context_window_tokens, null) ??
		toPositiveNumber(entry.context_length, null) ??
		toPositiveNumber(maxPromptTokens, reference?.contextWindow ?? defaults.contextWindow);
	const maxTokens =
		toPositiveNumber(limits.max_output_tokens, null) ??
		toPositiveNumber(entry.max_completion_tokens, null) ??
		toPositiveNumber(limits.max_non_streaming_output_tokens, reference?.maxTokens ?? defaults.maxTokens);
	const name =
		typeof entry.name === "string" && entry.name.trim().length > 0 ? entry.name : (reference?.name ?? defaults.name);
	// Reviewed KDL routes own known Copilot model families; live `supported_endpoints` applies only when no explicit route matched.
	const route = apiRouteFor("github-copilot", defaults.id);
	const routedApi = route && !route.isDefault ? route.api : (copilotEndpointApi(entry) ?? route?.api);
	const api: Api =
		routedApi === "anthropic-messages" || routedApi === "openai-responses" ? routedApi : "openai-completions";
	const supportsVision = toBoolean(supports.vision);
	const input: ModelSpec<Api>["input"] =
		supportsVision === true
			? ["text", "image"]
			: supportsVision === false || !isPersonalGitHubCopilotBaseUrl(requestBaseUrl)
				? ["text"]
				: reference
					? inheritReferenceInput(reference, "github-copilot")
					: defaults.input;
	const adaptiveThinking = toBoolean(supports.adaptive_thinking);
	const maxThinkingBudget = toNumber(supports.max_thinking_budget);
	const discoveredEfforts = parseWireEfforts(supports.reasoning_effort);
	const advertisesReasoning =
		adaptiveThinking === true ||
		(maxThinkingBudget !== undefined && maxThinkingBudget > 0) ||
		discoveredEfforts.length > 0;
	// Real Copilot `/models` rows always include `streaming` or `tool_calls` in `capabilities.supports`;
	// only unreferenced rows without reasoning flags are marked non-reasoning so reviewed/bundled reasoning
	// models never lose their KDL thinking ladders when an account omits capability flags.
	const advertisesCapabilities = supports.streaming !== undefined || supports.tool_calls !== undefined;
	// Cap the base row to the default price tier (the long tier is the `-1m` sibling); on
	// tiered legacy rows max_prompt_tokens may be tighter than the billed default (#13912).
	const billing = isRecord(entry.billing) ? entry.billing : undefined;
	const tokenPrices = nestedRecord(entry, "billing", "token_prices");
	const batchSize = toNumber(tokenPrices.batch_size);
	const { default: defaultTier, long_context: longContext } = tokenPrices;
	const multiplier = billing ? toNumber(billing.multiplier) : undefined;
	const billedDefaultMax = copilotTierContextMax(defaultTier);
	const tieredPromptBudget = (copilotTierContextMax(longContext) ?? 0) > 0 ? (maxPromptTokens ?? 0) : 0;
	const defaultContextMax =
		tieredPromptBudget > 0 &&
		(billedDefaultMax === undefined || billedDefaultMax <= 0 || tieredPromptBudget < billedDefaultMax)
			? tieredPromptBudget
			: billedDefaultMax;
	const defaultTierWindow =
		defaultContextMax !== undefined && defaultContextMax > 0 && contextWindow !== null && maxTokens !== null
			? Math.min(contextWindow, defaultContextMax + maxTokens)
			: contextWindow;
	const completionsCompat =
		api === "openai-completions"
			? { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false }
			: undefined;
	const served = {
		api,
		baseUrl: requestBaseUrl,
		name,
		input,
		contextWindow: defaultTierWindow,
		maxTokens,
		// Re-derived only if the synthesized `-1m` sibling resolves below.
		contextPromotionTarget: undefined,
		...(multiplier !== undefined && multiplier >= 0 && { premiumMultiplier: multiplier }),
	};
	const unreferencedIdentity =
		reference === undefined && api === "anthropic-messages"
			? classifyModel("github-copilot", defaults.id, { lenient: true })
			: undefined;
	const base: ModelSpec<Api> = reference
		? {
				...reference,
				...served,
				provider: "github-copilot",
				headers: mergeCopilotApiHeaders(providerReference?.headers),
				// Compat is transport-scoped: a bundled chat-completions block must not
				// suppress the effort dial once the route moved (#12901).
				compat: completionsCompat,
			}
		: {
				...defaults,
				...served,
				headers: mergeCopilotApiHeaders(),
				// Reviewed Claude generations get their native ladder; pre-thinking Claude (<= 3.5) none.
				...(unreferencedIdentity?.class === "anthropic" &&
					unreferencedIdentity.revision !== undefined && {
						reasoning: revisionAtLeast(unreferencedIdentity.revision, "3.7"),
					}),
				...(completionsCompat && { compat: completionsCompat }),
			};
	if (advertisesReasoning) {
		base.reasoning = true;
	} else if (advertisesCapabilities && reference === undefined) {
		base.reasoning = false;
	}
	if (discoveredEfforts.length > 0) {
		const identity = classifyModel("github-copilot", defaults.id, { lenient: true });
		const reviewedMode =
			(reference?.provider === "github-copilot" ? base.thinking?.mode : undefined) ??
			(identity.class !== "unknown"
				? resolveModelPolicy({ ...base, thinking: undefined }).thinking?.mode
				: undefined);
		const mode =
			reviewedMode ?? (api === "anthropic-messages" && adaptiveThinking === true ? "anthropic-adaptive" : "effort");
		// Metadata baked for the reference's transport (effort map, routing, budgets) stays only on the
		// same transport; a different mode starts bare so `buildModel` re-derives it from KDL.
		base.thinking = { ...(base.thinking?.mode === mode && base.thinking), mode, efforts: discoveredEfforts };
	}
	// Cross-provider references carry wire routing (`requestModelId`, effort routing) that
	// must not transfer; clone `thinking` so the shared reference keeps its routing.
	if (reference && reference.provider !== "github-copilot") {
		delete base.requestModelId;
		if (base.thinking) {
			base.thinking = { ...base.thinking };
			delete base.thinking.effortRouting;
		}
	}
	// Price both tiers from undiscounted list prices first so inherited cache legs are never discounted twice.
	const defaultCost = copilotTierCost(defaultTier, base.cost, false, batchSize);
	if (defaultCost) {
		base.cost = defaultCost;
	} else if (batchSize !== undefined && batchSize <= 0 && reference?.provider !== "github-copilot") {
		// An unpriced sentinel keeps only Copilot's own bundled price; another host's list price is not a Copilot charge.
		base.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	}
	const variant = createCopilotLongContextVariant(base, contextWindow, maxTokens, longContext, batchSize);
	const promo = billing?.promo;
	if (defaultCost && promo) {
		base.cost = applyCopilotPromo(defaultCost, promo);
	}
	if (variant) {
		if (defaultCost && promo) variant.cost = applyCopilotPromo(variant.cost, promo);
		variants.push(variant);
		base.contextPromotionTarget = `github-copilot/${variant.id}`;
	}
	return base;
}

export function githubCopilotModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	const rawApiKey = config?.apiKey;
	const configuredBaseUrl = config?.baseUrl ?? "https://api.githubcopilot.com";
	const parsedApiKey = rawApiKey ? parseGitHubCopilotApiKey(rawApiKey) : undefined;
	const apiKey = parsedApiKey?.accessToken;
	const baseUrl =
		parsedApiKey?.apiEndpoint && configuredBaseUrl.includes("githubcopilot.com")
			? parsedApiKey.apiEndpoint
			: parsedApiKey?.enterpriseUrl && configuredBaseUrl.includes("githubcopilot.com")
				? getGitHubCopilotBaseUrl(parsedApiKey.enterpriseUrl)
				: configuredBaseUrl;
	let providerReferences: Map<string, ModelSpec<Api>> | undefined;
	const getProviderReferences = () => (providerReferences ??= createBundledReferenceMap<Api>("github-copilot"));
	const resolveReference = createReferenceResolver(getProviderReferences);
	return {
		providerId: "github-copilot",
		cacheProviderId: resolveModelCacheProviderId("github-copilot", { apiKey: rawApiKey, baseUrl }),
		dynamicModelsAuthoritative: providerEntry("github-copilot")?.dynamicModelsAuthoritative === true,
		// Discovery pre-applies the image fallback for omitted `supports.vision`.
		dynamicInputAuthoritative: true,
		dropCachedModelIdsOnStaticMismatch: COPILOT_CACHE_INVALIDATED_MODEL_IDS,
		// Wire identity constants, not credentials: lets the cache restore headers for unbundled ids.
		restorableHeaderFallback: { ...COPILOT_API_HEADERS },
		...(apiKey && {
			fetchDynamicModels: async () => {
				const fetchImpl = discoveryFetch(config?.fetch);
				const requestBaseUrl = isPersonalGitHubCopilotBaseUrl(baseUrl)
					? ((await withOpenAICompatibleDiscoveryTimeout(DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS, signal =>
							discoverGitHubCopilotApiEndpoint(apiKey, fetchImpl, signal),
						)) ?? baseUrl)
					: baseUrl;
				const longContextVariants: ModelSpec<Api>[] = [];
				const models = await fetchOpenAICompatibleModels<Api>({
					api: "openai-completions",
					provider: "github-copilot",
					baseUrl: requestBaseUrl,
					apiKey,
					headers: COPILOT_DISCOVERY_HEADERS,
					mapModel: (entry, defaults) => {
						switch (copilotModelKind(entry)) {
							case "chat":
								return mapCopilotModel(
									entry,
									defaults,
									resolveReference(defaults.id),
									getProviderReferences().get(defaults.id),
									requestBaseUrl,
									longContextVariants,
								);
							case "judge":
								return mapCopilotDecisionModel(entry, defaults, requestBaseUrl);
							default:
								return null;
						}
					},
					fetch: fetchImpl,
				});
				if (models === null) return null;
				// A real upstream id always wins over a synthesized variant with the same id.
				const takenIds = new Set(models.map(model => model.id));
				for (const variant of longContextVariants) {
					if (!takenIds.has(variant.id)) {
						takenIds.add(variant.id);
						models.push(variant);
					}
				}
				return models.sort((left, right) => left.id.localeCompare(right.id));
			},
		}),
	};
}

export function anthropicModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"anthropic-messages"> {
	const apiKey = config?.apiKey;
	// Bundled rows use both `https://api.anthropic.com` and `.../v1`: discovery always hits `/v1/models`
	// while model rows keep the provider base (#6563).
	const baseUrl = normalizeAnthropicBaseUrl(config?.baseUrl, ANTHROPIC_BASE_URL);
	const discoveryBaseUrl = toAnthropicDiscoveryBaseUrl(baseUrl);
	return {
		providerId: "anthropic",
		modelsDev: {
			fetch: () => fetchRevalidatedWellKnownModelsWithTimeout(catalogFetchOf(config)),
			map: payload => mapAnthropicModelsDev(payload, baseUrl),
		},
		...(apiKey && {
			fetchDynamicModels: async () => {
				const modelsDevModels = await fetchWellKnownModels(catalogFetchOf(config))
					.then(payload => mapAnthropicModelsDev(payload, baseUrl))
					.catch(() => []);
				const references = buildAnthropicReferenceMap(modelsDevModels);
				const bundledIds = new Set(getBundledModels("anthropic").map(model => model.id));
				return fetchOpenAICompatibleModels({
					api: "anthropic-messages",
					provider: "anthropic",
					baseUrl: discoveryBaseUrl,
					headers: buildAnthropicDiscoveryHeaders(apiKey, discoveryBaseUrl),
					mapModel: (entry, defaults) => {
						// A model released after this build has no reference row, or a partial one, until models.dev completes it.
						const known = references.get(defaults.id) ?? defaults;
						return {
							...known,
							id: defaults.id,
							name: typeof entry.display_name === "string" ? entry.display_name : defaults.name,
							api: "anthropic-messages",
							provider: "anthropic",
							baseUrl,
							// A bundled row states its modalities; models.dev may have left them out.
							input:
								bundledIds.has(defaults.id) || known.input.includes("image")
									? known.input
									: anthropicInputCapabilities(entry.capabilities),
							contextWindow: known.contextWindow ?? toPositiveNumber(entry.max_input_tokens, null),
							maxTokens: known.maxTokens ?? toPositiveNumber(entry.max_tokens, null),
						};
					},
					fetch: config?.fetch,
				});
			},
		}),
	};
}
/** Describes how to map models.dev API data for a single provider. */
export interface ModelsDevProviderDescriptor {
	/** Key in the models.dev API response JSON (e.g., "anthropic", "amazon-bedrock") */
	modelsDevKey: string;
	providerId: string;
	api: Api;
	baseUrl: string;
	defaultContextWindow?: number;
	defaultMaxTokens?: number;
	/** Compat overrides applied to every model from this provider */
	compat?: ModelSpec<Api>["compat"];
	/** Static headers applied to every model */
	headers?: Record<string, string>;
	/** Return false to skip a chat model. Default: skip if tool_call !== true. */
	filterModel?: (modelId: string, model: ModelsDevModel) => boolean;
	/** Modify a mapped chat model; null skips it, an array emits several. */
	transformModel?: (
		model: ModelSpec<Api>,
		modelId: string,
		raw: ModelsDevModel,
	) => ModelSpec<Api> | ModelSpec<Api>[] | null;
	/** Per-model API and base URL; defaults to `api`/`baseUrl`. */
	resolveApi?: (modelId: string, raw: ModelsDevModel) => { api: Api; baseUrl: string } | null;
}

/** Generic mapper that converts models.dev data using provider descriptors. */
export function mapModelsDevToModels(
	data: Record<string, unknown>,
	descriptors: readonly ModelsDevProviderDescriptor[],
): ModelSpec<Api>[] {
	const models: ModelSpec<Api>[] = [];
	const providers = providerEntries();
	for (const desc of descriptors) {
		const providerData = data[desc.modelsDevKey];
		if (!isRecord(providerData) || !isRecord(providerData.models)) continue;

		for (const modelId in providerData.models) {
			const rawModel = providerData.models[modelId];
			if (!isRecord(rawModel)) continue;
			const m = rawModel as ModelsDevModel;
			const name = toModelName(m.name, modelId);
			let kind: ModelKind | undefined;
			let resolved: { api: Api; baseUrl: string } | undefined;

			if (m.kind !== undefined) {
				const policy = resolveModelPolicy({
					id: modelId,
					name,
					api: desc.api,
					provider: desc.providerId,
					baseUrl: desc.baseUrl,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: null,
					maxTokens: null,
				});
				const normalizedKind = policy.catalog.kind ?? m.kind;
				if (typeof normalizedKind !== "string" || !MODEL_KINDS.some(value => value === normalizedKind)) continue;
				if (normalizedKind !== "chat") {
					// Non-chat rows run on the provider-authored runner API.
					kind = KIND_API_KINDS.find(value => value === normalizedKind);
					const kindApi = kind && providers[desc.providerId]?.kindApis?.[kind];
					if (!kindApi) continue;
					resolved = { api: kindApi, baseUrl: desc.baseUrl };
				}
			}

			if (!resolved) {
				if (desc.filterModel ? !desc.filterModel(modelId, m) : m.tool_call !== true) continue;
				resolved = desc.resolveApi?.(modelId, m) ?? { api: desc.api, baseUrl: desc.baseUrl };
			}

			const mapped: ModelSpec<Api> = {
				id: modelId,
				name,
				api: resolved.api,
				provider: desc.providerId,
				baseUrl: resolved.baseUrl,
				reasoning: kind === undefined ? m.reasoning : false,
				input: toInputCapabilities(m.modalities?.input),
				cost: {
					input: toNumber(m.cost?.input) ?? 0,
					output: toNumber(m.cost?.output) ?? 0,
					cacheRead: toNumber(m.cost?.cache_read) ?? 0,
					cacheWrite: toNumber(m.cost?.cache_write) ?? 0,
				},
				contextWindow: toPositiveNumber(m.limit?.context, desc.defaultContextWindow ?? null),
				maxTokens: toPositiveNumber(m.limit?.output, desc.defaultMaxTokens ?? null),
				...(kind !== undefined ? { kind, supportsTools: false } : {}),
				...(m.int != null ? { int: m.int } : {}),
				...(m.tps != null ? { tps: m.tps } : {}),
				...(kind === undefined && m.tool_call === false ? { supportsTools: false } : {}),
				...(desc.compat && { compat: desc.compat }),
				...(desc.headers && { headers: { ...desc.headers } }),
			};

			// Provider transforms are chat-specific.
			if (kind !== undefined || !desc.transformModel) {
				models.push(mapped);
				continue;
			}
			const result = desc.transformModel(mapped, modelId, m);
			if (Array.isArray(result)) {
				models.push(...result);
			} else if (result) {
				models.push(result);
			}
		}
	}
	return models;
}

const BEDROCK_GLOBAL_PREFIXES = [
	"anthropic.claude-fable-5",
	"anthropic.claude-mythos-5",
	"anthropic.claude-haiku-4-5",
	"anthropic.claude-sonnet-4",
	"anthropic.claude-opus-4-5",
	"amazon.nova-2-lite",
	"cohere.embed-v4",
	"twelvelabs.pegasus-1-2",
];

const BEDROCK_US_PREFIXES = [
	"amazon.nova-lite",
	"amazon.nova-micro",
	"amazon.nova-premier",
	"amazon.nova-pro",
	"anthropic.claude-3-7-sonnet",
	"anthropic.claude-opus-4-1",
	"anthropic.claude-opus-4-20250514",
	"deepseek.r1",
	"meta.llama3-2",
	"meta.llama3-3",
	"meta.llama4",
];

function bedrockCrossRegionId(id: string): string {
	if (BEDROCK_GLOBAL_PREFIXES.some(p => id.startsWith(p))) return `global.${id}`;
	if (BEDROCK_US_PREFIXES.some(p => id.startsWith(p))) return `us.${id}`;
	return id;
}

/** The model's `api-routes` pin when it is one of `apis`. */
function routedApi<T extends Api>(providerId: string, modelId: string, apis: readonly T[]): T | undefined {
	const api = apiRouteFor(providerId, modelId)?.api;
	return apis.find(candidate => candidate === api);
}

const OPENCODE_ROUTED_APIS = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generative-ai",
] as const;

function openCodeModelsDevDescriptor(
	modelsDevKey: string,
	providerId: "opencode-zen" | "opencode-go",
	basePath: string,
): ModelsDevProviderDescriptor {
	const baseUrl = `${basePath}/v1`;
	return openAiCompletionsDescriptor(modelsDevKey, providerId, baseUrl, {
		filterModel: filterActiveToolCallModels,
		resolveApi: (modelId, raw) => {
			// Per-id route pins win over npm heuristics to correct upstream metadata mismatches.
			const pinned = routedApi(providerId, modelId, OPENCODE_ROUTED_APIS);
			if (pinned) return { api: pinned, baseUrl: openCodeBaseUrlForApi(pinned, basePath) };
			switch (raw.provider?.npm) {
				case "@ai-sdk/openai":
					return { api: "openai-responses", baseUrl };
				case "@ai-sdk/anthropic":
					return { api: "anthropic-messages", baseUrl: basePath };
				case "@ai-sdk/google":
					return { api: "google-generative-ai", baseUrl };
				default:
					return { api: "openai-completions", baseUrl };
			}
		},
	});
}

const OPENCODE_GO_BASE_PATH = "https://opencode.ai/inference/go";

/** OpenCode Go or Console endpoint for one request API; the generator re-bases retained rows with it. */
export function openCodeProviderBaseUrlForApi(providerId: "opencode-go" | "opencode-zen", api: Api): string {
	return openCodeBaseUrlForApi(api, providerId === "opencode-go" ? OPENCODE_GO_BASE_PATH : OPENCODE_ZEN_BASE_PATH);
}

const COPILOT_BASE_URL = "https://api.githubcopilot.com";

const ZAI_ANTHROPIC_BASE_URL = "https://api.z.ai/api/anthropic";
// `zai` is the GLM Coding Plan (see auth/zai.kdl): the OpenAI transport must use the
// coding-plan base, not PAYG `/api/paas/v4`, which bypasses plan quota or fails auth.
const ZAI_OPENAI_BASE_URL = "https://api.z.ai/api/coding/paas/v4";

type ZaiApi = "anthropic-messages" | "openai-completions";

function resolveZaiApi(modelId: string): { api: ZaiApi; baseUrl: string } {
	const api = apiRouteFor("zai", modelId)?.api ?? "anthropic-messages";
	switch (api) {
		case "anthropic-messages":
			return { api, baseUrl: ZAI_ANTHROPIC_BASE_URL };
		case "openai-completions":
			return { api, baseUrl: ZAI_OPENAI_BASE_URL };
		default:
			throw new Error(`Unsupported Z.AI API route: ${api}`);
	}
}

/** `zai` GLM Coding Plan; the ids-only roster omits live SKUs (e.g. `glm-5v-turbo`), so it is not authoritative. */
export function zaiModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<ZaiApi> {
	return createOpenAICompatibleModelManagerOptions<ZaiApi>({
		api: "anthropic-messages",
		providerId: "zai",
		baseUrl: ZAI_OPENAI_BASE_URL,
		apiKey: config?.apiKey,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		mapModel: (entry, defaults, reference) => {
			const model = mapWithBundledReference(entry, { ...defaults, ...resolveZaiApi(defaults.id) }, reference);
			return model.reasoning === undefined && isGlmReasoningIdentity("zai", model.id, "4.5")
				? { ...model, reasoning: true }
				: model;
		},
	});
}

type ModelsDevDescriptorOptions = Omit<ModelsDevProviderDescriptor, "modelsDevKey" | "providerId" | "api" | "baseUrl">;

function modelsDevDescriptor(
	api: Api,
	modelsDevKey: string,
	providerId: string,
	baseUrl: string,
	options: ModelsDevDescriptorOptions = {},
): ModelsDevProviderDescriptor {
	return { modelsDevKey, providerId, api, baseUrl, ...options };
}

function openAiCompletionsDescriptor(
	modelsDevKey: string,
	providerId: string,
	baseUrl: string,
	options?: ModelsDevDescriptorOptions,
): ModelsDevProviderDescriptor {
	return modelsDevDescriptor("openai-completions", modelsDevKey, providerId, baseUrl, options);
}

function anthropicMessagesDescriptor(
	modelsDevKey: string,
	providerId: string,
	baseUrl: string,
	options?: ModelsDevDescriptorOptions,
): ModelsDevProviderDescriptor {
	return modelsDevDescriptor("anthropic-messages", modelsDevKey, providerId, baseUrl, options);
}

const GOOGLE_VERTEX_BASE_URL = "https://{location}-aiplatform.googleapis.com";
const GOOGLE_VERTEX_PROJECT_URL = `${GOOGLE_VERTEX_BASE_URL}/v1/projects/{project}/locations/{location}`;

function resolveGoogleVertexApi(modelId: string, raw: ModelsDevModel): { api: Api; baseUrl: string } {
	// Partner models live on publisher-scoped raw-predict endpoints; the Mistral
	// publisher speaks OpenAI chat completions, the Anthropic one Messages.
	if (raw.provider?.npm === "@ai-sdk/mistral") {
		return {
			api: "openai-completions",
			baseUrl: `${GOOGLE_VERTEX_PROJECT_URL}/publishers/mistralai/models/${modelId}:streamRawPredict`,
		};
	}
	if (raw.provider?.npm === "@ai-sdk/google-vertex/anthropic") {
		return {
			api: "anthropic-messages",
			baseUrl: `${GOOGLE_VERTEX_PROJECT_URL}/publishers/anthropic/models/${modelId}:streamRawPredict`,
		};
	}
	if (modelId.includes("/") || raw.provider?.npm === "@ai-sdk/openai-compatible") {
		return { api: "openai-completions", baseUrl: `${GOOGLE_VERTEX_PROJECT_URL}/endpoints/openapi` };
	}
	return { api: "google-vertex", baseUrl: GOOGLE_VERTEX_BASE_URL };
}

const CLINEPASS_REASONING_BUDGET_RATIOS: Readonly<Record<StandardEffort, number>> = {
	[Effort.Minimal]: 0.1,
	[Effort.Low]: 0.2,
	[Effort.Medium]: 0.5,
	[Effort.High]: 0.8,
	[Effort.XHigh]: 0.95,
	[Effort.Max]: 1,
};

function buildClinePassThinking(raw: ModelsDevModel, model: ModelSpec<Api>): ThinkingConfig | undefined {
	const effortValues = raw.reasoning_options?.find(option => option.type === "effort")?.values;
	if (effortValues) {
		const efforts = knownEffortLadder(effortValues);
		return efforts && { mode: "effort", efforts };
	}

	const budget = raw.reasoning_options?.find(option => option.type === "budget_tokens");
	if (!budget) return undefined;
	const modelMaxTokens = model.maxTokens ?? CLINEPASS_FALLBACK_MAX_TOKENS;
	const maximum = toPositiveNumber(budget.max, modelMaxTokens) ?? modelMaxTokens;
	const minimum = toPositiveNumber(budget.min, 1) ?? 1;
	const scale = Math.min(modelMaxTokens, maximum);
	return {
		mode: "budget",
		efforts: STANDARD_EFFORTS,
		effortBudgets: Object.fromEntries(
			STANDARD_EFFORTS.map(effort => [
				effort,
				Math.min(Math.max(Math.floor(scale * CLINEPASS_REASONING_BUDGET_RATIOS[effort]), minimum), maximum),
			]),
		),
	};
}

/** DeepSeek's V4-generation lineage (`v4`, `v4-flash`, `v4.1-pro`) by structured family. */
function isDeepseekV4Generation(providerId: string, modelId: string): boolean {
	const identity = classifyModel(providerId, modelId, { lenient: true });
	if (identity.class !== "deepseek") return false;
	return identity.family === "v4" || identity.family === "flash" || identity.family === "pro";
}

function filterActiveToolCallModels(_id: string, m: ModelsDevModel): boolean {
	return m.tool_call === true && m.status !== "deprecated";
}

const OPENCODE_MODELS_DEV_DESCRIPTORS: readonly ModelsDevProviderDescriptor[] = [
	openCodeModelsDevDescriptor("opencode", "opencode-zen", OPENCODE_ZEN_BASE_PATH),
	openCodeModelsDevDescriptor("opencode-go", "opencode-go", OPENCODE_GO_BASE_PATH),
];

/** All provider descriptors for models.dev data mapping in generate-models.ts. */
export const MODELS_DEV_PROVIDER_DESCRIPTORS: readonly ModelsDevProviderDescriptor[] = [
	modelsDevDescriptor(
		"bedrock-converse-stream",
		"amazon-bedrock",
		"amazon-bedrock",
		"https://bedrock-runtime.us-east-1.amazonaws.com",
		{
			// Undrivable SKUs are rule-owned (`runtime/behavior.kdl` exclude-models).
			filterModel: (id, m) => m.tool_call === true && !isExcludedModel("amazon-bedrock", id),
			transformModel: (model, modelId) => {
				const profile = (id: string): ModelSpec<Api> => ({
					...model,
					id,
					name: bedrockProfileName(id, model.name),
				});
				const bedrockModel = profile(bedrockCrossRegionId(modelId));
				// Bare `anthropic.` ids also get EU and GovCloud (`us-gov.`) geo profiles; without
				// them GovCloud ids are rejected or misrouted onto commercial geos.
				if (modelId.split(".", 1)[0] !== "anthropic") return bedrockModel;
				return [bedrockModel, profile(`eu.${modelId}`), profile(`us-gov.${modelId}`)];
			},
		},
	),
	modelsDevDescriptor("google-vertex", "google-vertex", "google-vertex", GOOGLE_VERTEX_BASE_URL, {
		filterModel: filterActiveToolCallModels,
		resolveApi: resolveGoogleVertexApi,
	}),
	anthropicMessagesDescriptor("anthropic", "anthropic", "https://api.anthropic.com", {
		filterModel: (id, m) => m.tool_call === true && !isExcludedModel("anthropic", id),
	}),
	modelsDevDescriptor("google-generative-ai", "google", "google", "https://generativelanguage.googleapis.com/v1beta"),
	modelsDevDescriptor("openai-responses", "openai", "openai", "https://api.openai.com/v1"),
	openAiCompletionsDescriptor("groq", "groq", "https://api.groq.com/openai/v1"),
	openAiCompletionsDescriptor("cerebras", "cerebras", "https://api.cerebras.ai/v1"),
	// The live roster owns membership; this snapshot pins Cline's exact limits,
	// pricing, modalities, and per-model reasoning controls for known ids.
	openAiCompletionsDescriptor("cline-pass", "cline-pass", "https://api.cline.bot/api/v1", {
		transformModel: (model, modelId, raw) => {
			const id = toClinePassPublicModelId(modelId);
			const metadata = getClinePassModelMetadata(id);
			if (!metadata) {
				return {
					...model,
					id,
					name: id,
					thinking: model.reasoning ? buildClinePassThinking(raw, model) : undefined,
				};
			}
			return {
				...model,
				id,
				name: metadata.name,
				contextWindow: metadata.contextWindow,
				maxTokens: metadata.maxTokens,
				input: metadata.input,
				cost: metadata.cost,
				reasoning: metadata.reasoning,
				thinking: metadata.thinking,
				compat:
					metadata.thinking === undefined ? { ...model.compat, supportsReasoningEffort: false } : model.compat,
			};
		},
	}),
	openAiCompletionsDescriptor("togetherai", "together", "https://api.together.xyz/v1"),
	openAiCompletionsDescriptor("wandb", "coreweave", "https://api.inference.wandb.ai/v1", {
		// The roster omits the reasoning bit for gpt-oss; class rules own its effort ladder.
		transformModel: model =>
			classifyModel("coreweave", model.id, { lenient: true }).class === "gpt-oss"
				? { ...model, reasoning: true }
				: model,
	}),
	openAiCompletionsDescriptor("nvidia", "nvidia", "https://integrate.api.nvidia.com/v1", {
		defaultContextWindow: 131072,
	}),
	modelsDevDescriptor("openai-responses", "xai", "xai", "https://api.x.ai/v1", {
		transformModel: model => applyXaiResponsesThinkingPolicy(model as ModelSpec<"openai-responses">),
	}),
	openAiCompletionsDescriptor("deepseek", "deepseek", "https://api.deepseek.com", {
		// Only the v4 family ships as built-ins.
		filterModel: (id, m) => m.tool_call === true && isDeepseekV4Generation("deepseek", id),
		compat: {
			supportsDeveloperRole: false,
			supportsReasoningEffort: true,
			maxTokensField: "max_tokens",
			// V4 thinking mode rejects `tool_choice`; the API defaults to auto when tools exist.
			supportsToolChoice: false,
			extraBody: { thinking: { type: "enabled" } },
			// Chain-of-thought must round-trip on assistant tool-call messages.
			reasoningContentField: "reasoning_content",
			requiresReasoningContentForToolCalls: true,
			requiresAssistantContentForToolCalls: true,
		},
	}),
	// The PAYG `zai` key carries real per-token rates; `zai-coding-plan` reports $0 for
	// every GLM SKU (issue #5598).
	anthropicMessagesDescriptor("zai", "zai", ZAI_ANTHROPIC_BASE_URL, { resolveApi: resolveZaiApi }),
	// PAYG catalog: the coding-plan key prices at zero and `/models/info` omits pricing (issue #5733).
	anthropicMessagesDescriptor("umans-ai", "umans", UMANS_BASE_URL),
	openAiCompletionsDescriptor("xiaomi", "xiaomi", "https://api.xiaomimimo.com/v1", {
		defaultContextWindow: 262144,
		defaultMaxTokens: 8192,
		compat: {
			supportsStore: false,
			thinkingFormat: "zai",
			reasoningContentField: "reasoning_content",
			requiresReasoningContentForToolCalls: true,
			allowsSyntheticReasoningContentForToolCalls: false,
		},
	}),
	// MiniMax recommends its Anthropic-compatible API (signed thinking, effort, cache usage).
	anthropicMessagesDescriptor("minimax-coding-plan", "minimax-code", "https://api.minimax.io/anthropic"),
	anthropicMessagesDescriptor("minimax-cn-coding-plan", "minimax-code-cn", "https://api.minimaxi.com/anthropic"),
	openAiCompletionsDescriptor(
		"alibaba-coding-plan",
		"alibaba-coding-plan",
		"https://coding-intl.dashscope.aliyuncs.com/v1",
		{
			compat: { supportsDeveloperRole: false },
		},
	),
	openAiCompletionsDescriptor(
		"zhipuai-coding-plan",
		"zhipu-coding-plan",
		"https://open.bigmodel.cn/api/coding/paas/v4",
		{
			compat: { thinkingFormat: "zai", reasoningContentField: "reasoning_content", supportsDeveloperRole: false },
		},
	),
	// Azure deployment host is per-resource (resolveAzureConfig), so baseUrl is empty.
	modelsDevDescriptor("azure-openai-responses", "azure", "azure", "", {
		// OpenAI-family only; Azure serves other vendors via non-Responses APIs.
		filterModel: (modelId, m) => m.tool_call === true && /^(gpt-|o1|o3|o4|codex|chatgpt)/.test(modelId),
	}),
	anthropicMessagesDescriptor(
		"cloudflare-ai-gateway",
		"cloudflare-ai-gateway",
		"https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic",
	),
	openAiCompletionsDescriptor(
		"cloudflare-workers-ai",
		"cloudflare-ai-gateway",
		CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL,
		{
			filterModel: filterActiveToolCallModels,
			transformModel: model => ({ ...model, id: `workers-ai/${model.id}` }),
		},
	),
	openAiCompletionsDescriptor("mistral", "mistral", "https://api.mistral.ai/v1"),
	...OPENCODE_MODELS_DEV_DESCRIPTORS,
	openAiCompletionsDescriptor("github-copilot", "github-copilot", COPILOT_BASE_URL, {
		defaultContextWindow: 128000,
		defaultMaxTokens: 8192,
		headers: { ...COPILOT_API_HEADERS },
		filterModel: filterActiveToolCallModels,
		resolveApi: modelId => ({
			api: routedApi("github-copilot", modelId, ["anthropic-messages", "openai-responses"]) ?? "openai-completions",
			baseUrl: COPILOT_BASE_URL,
		}),
		transformModel: model =>
			model.api === "openai-completions"
				? {
						...model,
						compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
					}
				: model,
	}),
	anthropicMessagesDescriptor("minimax", "minimax", "https://api.minimax.io/anthropic"),
	anthropicMessagesDescriptor("minimax-cn", "minimax-cn", "https://api.minimaxi.com/anthropic"),
	openAiCompletionsDescriptor("huggingface", "huggingface", "https://router.huggingface.co/v1"),
	openAiCompletionsDescriptor("kilo", "kilo", "https://api.kilo.ai/api/gateway"),
	openAiCompletionsDescriptor("moonshotai", "moonshot", "https://api.moonshot.ai/v1"),
	openAiCompletionsDescriptor("nano-gpt", "nanogpt", "https://nano-gpt.com/api/v1"),
	openAiCompletionsDescriptor("synthetic", "synthetic", "https://api.synthetic.new/openai/v1"),
	openAiCompletionsDescriptor("venice", "venice", "https://api.venice.ai/api/v1"),
	modelsDevDescriptor("ollama-chat", "ollama-cloud", "ollama-cloud", "https://ollama.com"),
	...["ams", "cn", "sgp"].map(region =>
		openAiCompletionsDescriptor(
			`xiaomi-token-plan-${region}`,
			`xiaomi-token-plan-${region}`,
			`https://token-plan-${region}.xiaomimimo.com/v1`,
		),
	),
	openAiCompletionsDescriptor("qwen-portal", "qwen-portal", "https://portal.qwen.ai/v1", {
		defaultContextWindow: 128000,
		defaultMaxTokens: 8192,
	}),
	openAiCompletionsDescriptor("zenmux", "zenmux", ZENMUX_OPENAI_BASE_URL, {
		filterModel: filterActiveToolCallModels,
		resolveApi: modelId =>
			apiRouteFor("zenmux", modelId)?.api === "anthropic-messages"
				? { api: "anthropic-messages", baseUrl: ZENMUX_ANTHROPIC_BASE_URL }
				: { api: "openai-completions", baseUrl: ZENMUX_OPENAI_BASE_URL },
	}),
	openAiCompletionsDescriptor("modular", "modular", "https://api.modular.com/v1"),
];

const MODELS_DEV_DESCRIPTORS_BY_PROVIDER: Record<string, ModelsDevProviderDescriptor[]> = Object.create(null);
for (const descriptor of MODELS_DEV_PROVIDER_DESCRIPTORS) {
	(MODELS_DEV_DESCRIPTORS_BY_PROVIDER[descriptor.providerId] ??= []).push(descriptor);
}

/** Providers whose bundled catalog can receive additive models.dev updates at runtime. */
export const MODELS_DEV_CATALOG_PROVIDER_IDS: readonly string[] = Object.freeze(
	Object.keys(MODELS_DEV_DESCRIPTORS_BY_PROVIDER),
);

/** Shared models.dev fallback for one known provider; `timeoutMs` bounds the catalog request. */
export function modelsDevCatalogFallback(
	providerId: string,
	fetchImpl?: FetchImpl,
	timeoutMs = DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
): ModelsDevFallback<Api> | undefined {
	const descriptors = MODELS_DEV_DESCRIPTORS_BY_PROVIDER[providerId];
	if (!descriptors) return undefined;
	return {
		additiveOnly: true,
		fetch: () => fetchRevalidatedWellKnownModelsWithTimeout(fetchImpl, timeoutMs),
		map: payload => (isRecord(payload) ? filterModelsDevCatalogRows(mapModelsDevToModels(payload, descriptors)) : []),
	};
}

const COMMAND_CODE_PROVIDER_BASE_PATH = "https://api.commandcode.ai/provider";

/** Command Code: mixed-protocol discovery; `api-routes` pin each row's transport, `commandcode.kdl` its policy. */
export function commandCodeModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	const basePath = withoutV1Suffix((config?.baseUrl ?? COMMAND_CODE_PROVIDER_BASE_PATH).trim().replace(/\/+$/, ""));
	const discoveryBaseUrl = `${basePath}/v1`;
	return {
		providerId: "commandcode",
		cacheProviderId: resolveModelCacheProviderId("commandcode", {
			apiKey: config?.apiKey,
			baseUrl: discoveryBaseUrl,
		}),
		dynamicModelsAuthoritative: true,
		fetchDynamicModels: async () => {
			const discovered = await fetchOpenAICompatibleModels<Api>({
				api: "openai-completions",
				provider: "commandcode",
				baseUrl: discoveryBaseUrl,
				// The catalog is public; a key is forwarded so entitled rows match inference.
				apiKey: config?.apiKey,
				mapModel: (entry, defaults) => {
					const api =
						routedApi("commandcode", defaults.id, ["anthropic-messages", "openai-responses"]) ??
						"openai-completions";
					// Rows carry no reasoning, modality, or reliable limit metadata; KDL opts verified
					// models back in rather than inheriting another host's capabilities.
					return {
						...defaults,
						name: toModelName(entry.name, defaults.name),
						api,
						baseUrl: api === "anthropic-messages" ? basePath : discoveryBaseUrl,
						reasoning: false,
						contextWindow: toPositiveNumber(entry.context_length, null),
						maxTokens: null,
					};
				},
				fetch: config?.fetch,
			});
			if (!discovered) return null;
			// The authoritative snapshot would prune the KDL seed rows, so re-append them.
			const seeds = seedModels("commandcode").map(seed => ({ ...seed, baseUrl: basePath }));
			const seedIds = new Set(seeds.map(seed => seed.id));
			return [...discovered.filter(model => !seedIds.has(model.id)), ...seeds];
		},
	};
}

/** Zero is a legitimate rate (free tiers, `cache_create: 0`); only missing or negative legs become 0. */
function toNonNegativeRate(value: unknown): number {
	const parsed = toNumber(value);
	return parsed !== undefined && parsed >= 0 ? parsed : 0;
}

/** Charm Hyper's public, authoritative gateway catalog; rows carry their own capabilities and per-million tariff. */
export function charmHyperModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	const baseUrl = normalizeCharmHyperBaseUrl(config?.baseUrl);
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "charm-hyper",
		baseUrl,
		apiKey: () => config?.apiKey,
		config,
		skipPublishedEffortLadders: true,
		cacheProviderId: resolveModelCacheProviderId("charm-hyper", { baseUrl }),
		dynamicModelsAuthoritative: true,
		mapModel: (entry, defaults): ModelSpec<"openai-completions"> => {
			const reasoning = isRecord(entry.reasoning) ? entry.reasoning : {};
			const wireEfforts = Array.isArray(reasoning.effort_levels)
				? reasoning.effort_levels.map(level => (isRecord(level) ? level.value : undefined))
				: [];
			// `none` is the disable state, not a rung, so it never joins the ladder.
			const efforts = STANDARD_EFFORTS.filter(effort => wireEfforts.includes(effort));
			const defaultLevel = efforts.find(effort => effort === reasoning.default_effort_level);
			const thinking: ThinkingConfig | undefined =
				efforts.length > 0
					? { mode: "effort", efforts, ...(defaultLevel !== undefined && { defaultLevel }) }
					: undefined;
			const pricing = isRecord(entry.pricing) ? entry.pricing : {};
			return {
				...defaults,
				name: toModelName(entry.display_name, defaults.name),
				// The gateway silently ignores unadvertised efforts, so no vocabulary means no dial.
				reasoning: thinking !== undefined,
				...(thinking && { thinking }),
				input: isRecord(entry.capabilities) && entry.capabilities.vision === true ? ["text", "image"] : ["text"],
				contextWindow: toPositiveNumber(entry.context_window, defaults.contextWindow),
				maxTokens: toPositiveNumber(entry.max_output_tokens, defaults.maxTokens),
				cost: {
					input: toNonNegativeRate(pricing.input),
					output: toNonNegativeRate(pricing.output),
					cacheRead: toNonNegativeRate(pricing.cache_hit),
					cacheWrite: toNonNegativeRate(pricing.cache_create),
				},
				// `reasoning_effort: "none"` truly switches thinking off where advertised.
				...(thinking && wireEfforts.includes("none")
					? { compat: { reasoningDisableMode: "none-effort" as const } }
					: {}),
			};
		},
	});
}

/** Chat rows read limits and tariffs from their chat capability; image-only rows become `openai-images` models. */
function mapSingularityApiModel(entry: OpenAICompatibleModelRecord, defaults: ModelSpec<Api>): ModelSpec<Api> {
	const capabilities = Array.isArray(entry.capabilities) ? entry.capabilities.filter(isRecord) : [];
	const capability = capabilities.find(candidate => candidate.endpoint === "/v1/chat/completions");
	if (capability === undefined && capabilities.some(candidate => candidate.endpoint === "/v1/images/generations")) {
		return {
			...defaults,
			api: "openai-images",
			name: toModelName(entry.name, defaults.name),
			kind: "image",
			reasoning: false,
			input: ["text", "image"],
			supportsTools: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: null,
			maxTokens: null,
		};
	}
	const pricing = isRecord(capability?.pricing) ? capability.pricing : {};
	return {
		...defaults,
		name: toModelName(entry.name, defaults.name),
		contextWindow: toPositiveNumber(capability?.context_window_tokens, defaults.contextWindow),
		maxTokens: toPositiveNumber(capability?.maximum_output_tokens, defaults.maxTokens),
		cost: {
			input: toNonNegativeRate(pricing.input_per_million_usd),
			output: toNonNegativeRate(pricing.output_per_million_usd),
			cacheRead: 0,
			cacheWrite: 0,
		},
	};
}

function singularityApiModelManagerOptions(
	providerId: "singularityapi-dev" | "singularityapi-tech",
	canonical: string,
	mapModel: (entry: OpenAICompatibleModelRecord, defaults: ModelSpec<Api>) => ModelSpec<Api>,
	config: ProviderConfig | undefined,
): ModelManagerOptions<Api> {
	const apiKey = config?.apiKey;
	const baseUrl = normalizeSingularityApiBaseUrl(config?.baseUrl, canonical);
	return createOpenAICompatibleModelManagerOptions<Api>({
		api: "openai-completions",
		providerId,
		baseUrl,
		apiKey,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		cacheProviderId: resolveModelCacheProviderId(providerId, { apiKey, baseUrl }),
		dynamicModelsAuthoritative: true,
		mapModel,
	});
}

/** `singularityapi-dev`: SingularityAPI's pay-as-you-go universal gateway (chat plus image generation). */
export function singularityApiDevModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	return singularityApiModelManagerOptions(
		"singularityapi-dev",
		SINGULARITYAPI_DEV_API_BASE_URL,
		mapSingularityApiModel,
		config,
	);
}

/** `singularityapi-tech`: slot-reserved DeepSeek lanes; bare-id rows keep discovery defaults and KDL owns the rest. */
export function singularityApiTechModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	return singularityApiModelManagerOptions(
		"singularityapi-tech",
		SINGULARITYAPI_TECH_API_BASE_URL,
		(_, defaults) => defaults,
		config,
	);
}

/** Scaleway: bare-id `/v1/models` rows merged onto the authored KDL seed; a successful fetch is the complete roster. */
export function scalewayModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "scaleway",
		defaultBaseUrl: "https://api.scaleway.ai/v1",
		config,
		dynamicModelsAuthoritative: true,
		requireApiKey: true,
		filterModel: (_entry, model) => !isExcludedModel("scaleway", model.id),
		mapModel: mapWithBundledReference,
	});
}

/** Verda: authoritative per-project roster; the KDL seed is each live row's reference. */
export function verdaModelManagerOptions(config?: SimpleProviderConfig): ModelManagerOptions<"openai-completions"> {
	const defaultBaseUrl = getDefaultModelDiscoveryBaseUrl("verda")!;
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "verda",
		defaultBaseUrl,
		config,
		cacheProviderId: resolveModelCacheProviderId("verda", {
			apiKey: config?.apiKey,
			baseUrl: config?.baseUrl ?? defaultBaseUrl,
		}),
		dynamicModelsAuthoritative: true,
		requireApiKey: true,
		mapModel: mapWithBundledReference,
	});
}

/** Otari: the workspace's OpenRouter-style `/models` roster is the whole catalog. */
export function otariModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	const credential = config?.apiKey ? parseOtariCredential(config.apiKey) : undefined;
	const apiKey = credential?.token;
	// A key only authenticates in its issuing region, so the login endpoint wins.
	const baseUrl = credential?.baseUrl ?? config?.baseUrl ?? getDefaultModelDiscoveryBaseUrl("otari")!;
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "otari",
		baseUrl,
		apiKey,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		cacheProviderId: resolveModelCacheProviderId("otari", { apiKey, baseUrl }),
		dynamicModelsAuthoritative: true,
		dynamicCostAuthoritative: true,
		filterModel: (entry, model) => {
			// Rows that write no text are not chat models.
			const output = isRecord(entry.architecture) ? entry.architecture.output_modalities : undefined;
			if (Array.isArray(output) && output.length > 0 && !output.includes("text")) return false;
			return !isExcludedModel("otari", model.id);
		},
		mapModel: (entry, defaults) => {
			const pricing = isRecord(entry.pricing) ? entry.pricing : {};
			return {
				...defaults,
				reasoning: Array.isArray(entry.supported_parameters) && entry.supported_parameters.includes("reasoning"),
				input: toInputCapabilities(isRecord(entry.architecture) ? entry.architecture.input_modalities : undefined),
				cost: {
					input: toNumber(pricing.input_price_per_million) ?? 0,
					output: toNumber(pricing.output_price_per_million) ?? 0,
					cacheRead: toNumber(pricing.cache_read_price_per_million) ?? 0,
					cacheWrite: toNumber(pricing.cache_write_price_per_million) ?? 0,
				},
				contextWindow: toPositiveNumber(entry.context_window, defaults.contextWindow),
				maxTokens: toPositiveNumber(entry.max_output_tokens, defaults.maxTokens),
			};
		},
	});
}

/** Modal effort ladder; `none` is the wire's off value, and endpoints omitting it always think. */
function modalThinkingConfig(entry: OpenAICompatibleModelRecord): ThinkingConfig | undefined {
	if (!Array.isArray(entry.reasoning_options)) return undefined;
	for (const option of entry.reasoning_options) {
		if (!isRecord(option) || option.type !== "effort" || !Array.isArray(option.values)) continue;
		const efforts = option.values.filter((value): value is Effort =>
			STANDARD_EFFORTS.some(effort => effort === value),
		);
		if (efforts.length === 0) continue;
		const thinking: ThinkingConfig = { mode: "effort", efforts };
		if (!option.values.includes("none")) thinking.requiresEffort = true;
		return thinking;
	}
	return undefined;
}

/** Modal: the deployment's `/v1/models` roster is the whole catalog; the gateway prices nothing. */
export function modalModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = normalizeModalBaseUrl(config?.baseUrl ?? Bun.env.MODAL_BASE_URL);
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "modal",
		baseUrl,
		apiKey,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		cacheProviderId: resolveModelCacheProviderId("modal", { apiKey, baseUrl }),
		dynamicModelsAuthoritative: true,
		filterModel: (entry, model) => {
			// Chat models must both accept and produce text.
			if (Array.isArray(entry.output_modalities) && !entry.output_modalities.includes("text")) return false;
			if (Array.isArray(entry.input_modalities) && !entry.input_modalities.includes("text")) return false;
			return !isExcludedModel("modal", model.id);
		},
		mapModel: (entry, defaults) => {
			const features = Array.isArray(entry.supported_features) ? entry.supported_features : undefined;
			const thinking = modalThinkingConfig(entry);
			// Endpoint ids are deployment slugs, so only the row knows the reasoning replay field.
			const field = isRecord(entry.interleaved) ? entry.interleaved.field : undefined;
			const replayField =
				field === "reasoning_content" || field === "reasoning" || field === "reasoning_text" ? field : undefined;
			const compat: OpenAICompat = {
				...(replayField && { reasoningContentField: replayField, requiresReasoningContentForToolCalls: true }),
				// A ladder advertising `none` (no `requiresEffort`) has a real wire off switch.
				...(thinking !== undefined && thinking.requiresEffort !== true && { reasoningDisableMode: "none-effort" }),
			};
			return {
				...defaults,
				...(Object.keys(compat).length > 0 && { compat }),
				name: toModelName(entry.name, defaults.name),
				reasoning: thinking !== undefined || (features?.includes("reasoning") ?? false),
				...(thinking ? { thinking } : {}),
				// An explicit feature list without `tools` means no tool calling.
				...(features !== undefined && !features.includes("tools") ? { supportsTools: false } : {}),
				input: toInputCapabilities(entry.input_modalities),
				pricingStatus: "unknown",
				contextWindow: toPositiveNumber(entry.context_length, defaults.contextWindow),
				maxTokens: toPositiveNumber(entry.max_output_length, defaults.maxTokens),
			};
		},
	});
}

let bundledJudgeModelIds: Set<string> | undefined;

/** Ids of every bundled judge row, under any provider and judge API. */
function getBundledJudgeModelIds(): Set<string> {
	if (bundledJudgeModelIds) return bundledJudgeModelIds;
	bundledJudgeModelIds = new Set();
	for (const provider of getBundledProviders()) {
		for (const model of getBundledModels(provider)) {
			if (runnerApiKind(model.api) === "judge") bundledJudgeModelIds.add(model.id);
		}
	}
	return bundledJudgeModelIds;
}

/** Bifrost's authoritative roster; omitted fields fall back to the upstream's bundled row. */
export function bifrostModelManagerOptions(config?: ProviderConfig): ModelManagerOptions<Api> {
	const baseUrl = config?.baseUrl ?? getDefaultModelDiscoveryBaseUrl("bifrost")!;
	const resolveBareReference = createReferenceResolver<Api>(new Map());
	const apiKey = config?.apiKey;
	return createOpenAICompatibleModelManagerOptions<Api>({
		api: "openai-completions",
		providerId: "bifrost",
		baseUrl,
		apiKey,
		config,
		skipPublishedEffortLadders: true,
		cacheProviderId: resolveModelCacheProviderId("bifrost", { apiKey, baseUrl }),
		dynamicModelsAuthoritative: true,
		filterModel: (entry, model) => {
			const output = isRecord(entry.architecture) ? entry.architecture.output_modalities : undefined;
			if (Array.isArray(output) && output.length > 0 && !output.includes("text") && !output.includes("decisions")) {
				return false;
			}
			return !isExcludedModel("bifrost", model.id);
		},
		mapModel: (entry, defaults): ModelSpec<Api> => {
			// `<bifrost-provider>/<model>`; the model part may itself contain `/`.
			const slash = defaults.id.indexOf("/");
			const modelPart = defaults.id.slice(slash + 1);
			const upstreamRow: Model<Api> | undefined =
				slash > 0 ? getBundledModel(defaults.id.slice(0, slash).toLowerCase(), modelPart) : undefined;
			const reference = upstreamRow
				? toModelSpec(upstreamRow)
				: (resolveBareReference(modelPart) ?? resolveBareReference(defaults.id));
			const architecture = isRecord(entry.architecture) ? entry.architecture : undefined;
			const topProvider = isRecord(entry.top_provider) ? entry.top_provider : undefined;
			const name = toModelName(entry.name, reference?.name ?? defaults.name);
			const input = Array.isArray(architecture?.input_modalities)
				? toInputCapabilities(architecture.input_modalities)
				: (reference?.input ?? defaults.input);
			const contextWindow = toPositiveNumber(
				entry.context_length,
				toPositiveNumber(
					topProvider?.context_length,
					toPositiveNumber(entry.max_input_tokens, reference?.contextWindow ?? defaults.contextWindow),
				),
			);
			// A row that prices itself (even at "0") is authoritative; only absent rates inherit the reference.
			const rates = isRecord(entry.pricing) ? entry.pricing : undefined;
			const priced = rates !== undefined && (rates.prompt != null || rates.completion != null);
			const cost = priced ? perTokenPricingCost(rates) : (reference?.cost ?? perTokenPricingCost(undefined));
			// Rows declare `decisions` output only for OpenRouter's models, so the most specific evidence
			// wins: output modalities, then the upstream's bundled row, then any bundled judge with this id.
			const output = architecture?.output_modalities;
			let decision: boolean;
			if (Array.isArray(output) && output.length > 0) {
				decision = output.includes("decisions");
			} else if (upstreamRow) {
				decision = runnerApiKind(upstreamRow.api) === "judge";
			} else {
				const judges = getBundledJudgeModelIds();
				decision = judges.has(defaults.id) || judges.has(modelPart);
			}
			if (decision) {
				return {
					...defaults,
					name,
					api: "openai-decisions",
					kind: "judge",
					reasoning: false,
					supportsTools: false,
					input,
					cost,
					contextWindow,
					maxTokens: null,
				};
			}
			const params = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : undefined;
			const supportsTools = params ? params.includes("tools") : reference?.supportsTools;
			return {
				...defaults,
				name,
				reasoning:
					isRecord(entry.reasoning) || (params ? params.includes("reasoning") : (reference?.reasoning ?? false)),
				input,
				cost,
				contextWindow,
				maxTokens: toPositiveNumber(
					entry.max_output_tokens,
					toPositiveNumber(topProvider?.max_completion_tokens, reference?.maxTokens ?? defaults.maxTokens),
				),
				...(supportsTools !== undefined ? { supportsTools } : {}),
			};
		},
	});
}

function mapArkaneCloudModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<"openai-completions">,
): ModelSpec<"openai-completions"> | null {
	if (entry.type !== "text") return null;
	const pricing = isRecord(entry.pricing) ? entry.pricing : {};
	const capabilities = isRecord(entry.capabilities) ? entry.capabilities : {};
	// The block is omitted for models that do not reason, so its presence is the signal.
	const reasoning = isRecord(entry.reasoning) ? entry.reasoning : undefined;
	const efforts = knownEffortLadder(reasoning?.supported_efforts);
	const thinking: ThinkingConfig | undefined = efforts && { mode: "effort", efforts };
	// Published both ways so an identity default (e.g. a `-thinking` id) cannot override the row.
	if (thinking && typeof reasoning?.can_disable === "boolean") thinking.requiresEffort = !reasoning.can_disable;
	// Host-wide wire shape lives in arkanecloud.kdl; only per-row facts are mapped here.
	const compat: OpenAICompat | undefined = reasoning
		? {
				// No published ladder: never send an identity-derived `reasoning_effort`.
				...(thinking === undefined && { supportsReasoningEffort: false }),
				// Only explicit `can_disable: true` may send the disable switch.
				...(reasoning.can_disable !== true && { reasoningDisableMode: "lowest-effort" }),
				// Default-off models need an explicit switch-on when a thinking level is picked.
				...(reasoning.enabled_by_default === false && {
					whenThinking: { extraBody: { reasoning: { enabled: true } } },
				}),
			}
		: undefined;
	return {
		...defaults,
		name: toModelName(entry.name, defaults.name),
		reasoning: reasoning !== undefined,
		...(thinking ? { thinking } : {}),
		...(compat ? { compat } : {}),
		input: toInputCapabilities(entry.input_modalities),
		// `tool_calling` defaults to true upstream; only an explicit false is a real signal.
		...(capabilities.tool_calling === false ? { supportsTools: false } : {}),
		cost: {
			input: toPositiveNumber(pricing.input, 0),
			output: toPositiveNumber(pricing.output, 0),
			cacheRead: toPositiveNumber(pricing.cache_read, 0),
			cacheWrite: 0,
		},
		contextWindow: toPositiveNumber(entry.context_length, null),
		maxTokens: toPositiveNumber(entry.max_output_tokens, null),
	};
}

function mapNeuralwattModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<"openai-completions">,
): ModelSpec<"openai-completions"> | null {
	const architecture = isRecord(entry.architecture) ? entry.architecture : {};
	const outputs = architecture.output_modalities;
	if (Array.isArray(outputs) && !outputs.includes("text")) return null;
	const metadata = isRecord(entry.metadata) ? entry.metadata : {};
	const limits = isRecord(metadata.limits) ? metadata.limits : {};
	const pricing = isRecord(metadata.pricing) ? metadata.pricing : {};
	const capabilities = isRecord(metadata.capabilities) ? metadata.capabilities : {};
	const controls = isRecord(metadata.reasoning) ? metadata.reasoning : {};
	const reasoning = capabilities.reasoning === true;
	const efforts = controls.supported_efforts;
	const canDisable = Array.isArray(efforts) && efforts.includes("none");
	const thinking = reasoning ? toAdvertisedEffortThinking(efforts, controls.default_effort, false) : undefined;
	// Published both ways so an identity default cannot override the row.
	if (thinking) thinking.requiresEffort = !canDisable;
	const contextWindow = toPositiveNumber(limits.max_context_length, toPositiveNumber(entry.max_model_len, null));
	const inputCost = toPositiveNumber(pricing.input_per_million, 0);
	return {
		...defaults,
		name: toModelName(metadata.display_name, defaults.name),
		reasoning,
		...(thinking && { thinking }),
		...(reasoning && {
			compat: thinking
				? { reasoningDisableMode: canDisable ? "none-effort" : "lowest-effort" }
				: { supportsReasoningEffort: false, reasoningDisableMode: "omit" },
		}),
		input: toInputCapabilities(architecture.input_modalities),
		...(capabilities.tools === false && { supportsTools: false }),
		cost: {
			input: inputCost,
			output: toPositiveNumber(pricing.output_per_million, 0),
			// Without a published cache rate, cached tokens bill as ordinary input.
			cacheRead: toNumber(pricing.cached_input_per_million) ?? inputCost,
			cacheWrite: 0,
		},
		contextWindow,
		// A null output cap means only the context window bounds the reply.
		maxTokens: toPositiveNumber(limits.max_output_tokens, contextWindow),
	};
}

/** Neuralwatt: `/v1/models` is the whole per-key catalog; decision models (no text output) are dropped. */
export function neuralwattModelManagerOptions(config?: ModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = (config?.baseUrl ?? getDefaultModelDiscoveryBaseUrl("neuralwatt")!).replace(/\/+$/, "");
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "neuralwatt",
		baseUrl,
		apiKey,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		cacheProviderId: resolveModelCacheProviderId("neuralwatt", { apiKey, baseUrl }),
		dynamicCostAuthoritative: true,
		dynamicInputAuthoritative: true,
		dynamicReasoningAuthoritative: true,
		dynamicModelsAuthoritative: true,
		mapModel: mapNeuralwattModel,
	});
}

/** ArkaneCloud: `/api/v2/models` is the whole per-key catalog; only `type: "text"` rows are kept. */
export function arkaneCloudModelManagerOptions(config?: ModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = (config?.baseUrl ?? getDefaultModelDiscoveryBaseUrl("arkanecloud")!).replace(/\/$/, "");
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "arkanecloud",
		baseUrl,
		apiKey,
		config,
		requireApiKey: true,
		skipPublishedEffortLadders: true,
		cacheProviderId: resolveModelCacheProviderId("arkanecloud", { apiKey, baseUrl }),
		dynamicCostAuthoritative: true,
		dynamicInputAuthoritative: true,
		dynamicReasoningAuthoritative: true,
		dynamicModelsAuthoritative: true,
		mapModel: mapArkaneCloudModel,
	});
}

// ---------------------------------------------------------------------------
// Sarvam
// ---------------------------------------------------------------------------

/**
 * Sarvam's `/v2/models` reasoning block: `{ efforts, can_disable, default_effort }`. `none` is
 * the wire off switch rather than a tier, so it never enters the ladder; the
 * row's `can_disable` decides whether thinking-off is allowed. A row that says
 * nothing usable leaves the KDL rules and the generic fallback in charge.
 */
function extractSarvamAdvertisedReasoning(value: unknown): AdvertisedReasoning | undefined {
	if (value === false) return { kind: "none" };
	if (!isRecord(value)) return undefined;
	const efforts = knownEffortLadder(value.efforts);
	if (!efforts) return undefined;
	const defaultLevel = knownEffortLadder([value.default_effort])?.[0];
	return {
		kind: "ladder",
		efforts,
		acceptsNone: Array.isArray(value.efforts) && value.efforts.includes("none"),
		...(defaultLevel ? { defaultLevel } : {}),
		...(typeof value.can_disable === "boolean" ? { requiresEffort: !value.can_disable } : {}),
	};
}

/**
 * Sarvam model manager: OpenAI-compatible chat completions at
 * `api.sarvam.ai/v2` (Sarvam Token Factory). `/v2/models` is public and also
 * lists Provisioned Throughput rows, which need a dedicated deployment, and
 * non-chat rows (decision, embedding); only serverless (`access: "standard"`)
 * chat rows are kept, and rows that omit both fields (a plain OpenAI proxy)
 * are kept too. The kept roster is the whole callable catalog, so a
 * successful fetch is authoritative and prunes retired rows. Each row's
 * `modalities.input` is authoritative for image input; the authored seed in
 * `providers/sarvam.kdl` supplies names, prices, limits and reasoning for the
 * rows it covers. The roster does not vary by key, so its cache is scoped by
 * endpoint only.
 */
export function sarvamModelManagerOptions(config?: SimpleProviderConfig): ModelManagerOptions<"openai-completions"> {
	const defaultBaseUrl = getDefaultModelDiscoveryBaseUrl("sarvam")!;
	return createOpenAICompatibleModelManagerOptions({
		api: "openai-completions",
		providerId: "sarvam",
		defaultBaseUrl,
		config,
		cacheProviderId: resolveModelCacheProviderId("sarvam", { baseUrl: config?.baseUrl ?? defaultBaseUrl }),
		dynamicModelsAuthoritative: true,
		dynamicInputAuthoritative: true,
		requireApiKey: true,
		filterModel: (entry, model) =>
			(entry.type === undefined || entry.type === "chat") &&
			(entry.access === undefined || entry.access === "standard") &&
			!isExcludedModel("sarvam", model.id),
		mapModel: (entry, defaults, reference) => {
			const model = mapWithBundledReference(entry, defaults, reference);
			const modalities = isRecord(entry.modalities) ? entry.modalities : undefined;
			const mapped: ModelSpec<"openai-completions"> = {
				...model,
				name: reference ? model.name : toModelName(entry.display_name, model.name),
				input: modalities ? toInputCapabilities(modalities.input) : model.input,
				// A Sarvam reasoning block marks a reasoning row; otherwise keep the generic
				// parser's flag (`reasoning: true` / `supports_reasoning: true` from a proxy).
				reasoning: reference ? model.reasoning : isRecord(entry.reasoning) || model.reasoning === true,
			};
			// Seeded ids keep the reviewed KDL ladder; a row the rules do not cover
			// publishes its own ladder and off switch, so live discovery does not
			// need a new exact-ID rule for every model.
			if (reference || hasModelScopedEffortLadder(mapped)) return mapped;
			return withAdvertisedEfforts(
				mapped,
				extractSarvamAdvertisedReasoning(entry.reasoning),
				false,
			) as ModelSpec<"openai-completions">;
		},
	});
}

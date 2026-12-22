import { deserialize, serialize } from "bun:jsc";
import * as path from "node:path";
import type { ApiKeyResolver, CredentialSource, FetchImpl, ResolvedApiKey, UsageProvider } from "@oh-my-pi/pi-ai";
import { type AuthApiKeyOptions, type AuthPeekOptions, oauthAccountKey } from "@oh-my-pi/pi-ai/auth-storage";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { getProviderHooks, type ProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { registerOAuthProvider, unregisterOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth/types";
import { setCodexAttestationProvider } from "@oh-my-pi/pi-ai/providers/openai-codex-attestation";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { OAuthRefreshUnavailableError } from "@oh-my-pi/pi-ai/error";
import { serviceTierOffersByAccount } from "@oh-my-pi/pi-ai/types";
import { wrapFetchForProxy } from "@oh-my-pi/pi-ai/utils/proxy";
import type {
	Api,
	Context,
	Model,
	ModelSpec,
	RemoteCompactionConfig,
	SimpleStreamOptions,
	StreamOptions,
	ThinkingConfig,
} from "@oh-my-pi/pi-ai/types";
import type {
	ImageGenerationOptions,
	ImageGenerationRequest,
	ImageGenerationResult,
} from "@oh-my-pi/pi-ai/images/types";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { litellmUsageProvider } from "@oh-my-pi/pi-ai/usage/litellm";
import { buildDiscoveredModel, buildModel, nextBuildPriceChange } from "@oh-my-pi/pi-catalog/build";
import {
	cascadeRulesRevision,
	catalogAxisProviders,
	hasRuntimeProviderRules,
	setRuntimeProviderRule,
} from "@oh-my-pi/pi-catalog/compat/cascade";
import { setFallbackProviderImageBudget } from "@oh-my-pi/snapcompact";
import {
	isCatalogEndpointUrl,
	isProviderCatalogEndpointUrl,
	providerOwnsModelId,
} from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import {
	collapseBuiltVariants,
	collapsedVariantAliasRevision,
	reviewedCollapseTable,
} from "@oh-my-pi/pi-catalog/compat/collapse";
import { readEndpointTypeDetection, writeEndpointTypeDetection } from "@oh-my-pi/pi-catalog/compat/endpoint-detection";
import {
	clampCodexContextWindow,
	clampsContextOverride,
	resolveMaxContextWindow,
} from "@oh-my-pi/pi-catalog/compat/context-window";
import { isFoundryEnabled } from "@oh-my-pi/pi-ai/utils/foundry";
import { providerLocalId, vendorSeedIds } from "@oh-my-pi/pi-catalog/discovery/own-prefix";
import { hasVertexUrlTemplate, vertexUrlTemplateValues } from "@oh-my-pi/pi-catalog/hosts";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { getBundledModelReferenceIndex } from "@oh-my-pi/pi-catalog/identity/bundled";
import { applyCatalogMetrics, CatalogMetricsIndex, catalogMetricsOf } from "@oh-my-pi/pi-catalog/identity/metrics";
import {
	areModelCacheRowsAbsent,
	type CacheEntry,
	claimLocalModelDiscoveryProbe,
	type ComposedCatalogDescriptor,
	getModelCacheWriteStats,
	readComposedCatalog,
	readComposedCatalogDescriptor,
	readModelCache,
	readModelCaches,
	retainModelCacheConnection,
	staticCatalogSources,
	writeComposedCatalog,
} from "@oh-my-pi/pi-catalog/model-cache";
import {
	createModelManager,
	DEFAULT_CACHE_TTL_MS,
	fingerprintStaticModels,
	type ModelManagerOptions,
	type ModelRefreshStrategy,
	type ModelResolutionResult,
	resolveProviderModels,
	shouldFetchRemoteSources,
} from "@oh-my-pi/pi-catalog/model-manager";
import {
	getBundledCatalogHash,
	getBundledModels,
	getBundledModelSlice,
	getBundledProviders,
	isGeneratedProvider,
} from "@oh-my-pi/pi-catalog/models";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import {
	getDefaultModelDiscoveryBaseUrl,
	isCredentialScopedModelCacheProvider,
	kiroModelManagerOptions,
	MODELS_DEV_CATALOG_PROVIDER_IDS,
	modelsDevCatalogFallback,
	openaiCodexModelManagerOptions,
	PROVIDER_DESCRIPTORS,
	piNativeModelManagerOptions,
	type ProviderDescriptor,
	resolveEndpointModelCacheProviderId,
	resolveModelCacheProviderId,
	resolveOllamaModelCacheProviderId,
	resolvePiNativeModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { withThinkingCapability } from "@oh-my-pi/pi-catalog/thinking-capability";
import { apiServesKind, modelKind, type ModelKind } from "@oh-my-pi/pi-catalog/types";
import { isOfficialCodexApiUrl } from "@oh-my-pi/pi-catalog/wire/codex";
import { STENCIL_PROVIDER, stencilCloudOriginOverride } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import {
	getAgentDir,
	isBunTestRuntime,
	logger,
	postmortem,
	untilAborted,
	wrapFetchForExtraCa,
} from "@oh-my-pi/pi-utils";
import { groupModelCandidates, resolveProviderModelReference } from "../config/model-resolver";
import { generateCodexAttestation } from "../live/attestation";
import type { AuthStorage } from "../session/auth-storage";
import { redactUrlForLog } from "../utils/redact-url";
import { END_SLICE, runSlicedWork } from "../utils/sliced-work";
import type { SearchParams } from "../web/search/providers/base";
import type { SearchResponse } from "../web/search/types";
import { type ApiKeyResolverModel, type ApiKeyResolverOptions, createApiKeyResolver } from "./api-key-resolver";
import { ConfigError, type ConfigFile, type LoadResult } from "./config-file";
import {
	buildCustomModelOverlay,
	type CustomModelDefinitionLike,
	type CustomModelOverlay,
	finalizeCustomModel,
	mergeAuthHeaderSources,
	normalizeSuppressedSelector,
	resolveModelOverrideWithAliases,
} from "./custom-models";
import {
	createConfigHeaderResolver,
	invalidateAllCommandConfigs,
	invalidateCommandConfig,
	isCommandConfigValue,
	resolveConfigHeaders,
	resolveConfigValue,
	resolveModelListHeaders,
} from "./resolve-config-value";
import {
	buildLlamaCppModel,
	DISCOVERY_DEFAULT_MAX_TOKENS,
	type DiscoveryContext,
	DiscoveryEndpointUnavailableError,
	type DiscoveryProviderConfig,
	discoverLlamaCppModelRuntimeMetadata,
	discoverLmStudioModelRuntimeMetadata,
	discoverModelsByProviderType,
	getImplicitOllamaBaseUrl,
	getOllamaContextLengthOverride,
	isDiscoveryAuthRejection,
	LLAMA_CPP_DEFAULT_BASE_URLS,
	normalizeBareDiscoveryBaseUrl,
	normalizeLiteLLMDiscoveryBaseUrl,
	VENDOR_LIST_PROTOCOLS,
	type VendorListProtocol,
} from "./model-discovery";
import {
	AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS,
	applyModelOverride,
	applyModelPatch,
	dropProviderModels,
	keepOutputCap,
	type ModelPatch,
	mergeByModelKey,
	mergeCompat,
	mergeDiscoveredModel,
	mergeProviderRemoteCompactionConfig,
	mergeRemoteCompactionConfig,
	type OutputCapRecord,
	outputCapRecord,
	resolveProviderBaseUrl,
	type ProviderOverride,
	providersWithAuthoritativeProjectCatalog,
	rebuildKeepingCapacity,
	restoreOutputCapRecord,
	unservedOverrideKind,
	withContextWindow,
} from "./model-patch";
import {
	type BuiltInDiscoveryResult,
	getOAuthCredentialsForProvider,
	isAuthenticated,
	isDiscoveryBearerApiKey,
	kNoAuth,
	type OAuthDiscoveryAccount,
	type ProviderDiscoveryState,
	RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS,
	resolveOAuthDiscoveryAccounts,
	SPECIAL_MODEL_MANAGER_PROVIDER_IDS,
	STARTUP_MODEL_CACHE_PROVIDER_IDS,
	withModelDiscoveryTimeout,
} from "./model-provider-discovery";

export { mergeDiscoveredModel } from "./model-patch";
export {
	isAuthenticated,
	kNoAuth,
	type OAuthDiscoveryAccount,
	type ProviderDiscoveryState,
	type ProviderDiscoveryStatus,
} from "./model-provider-discovery";

import {
	gatewayProviderApi,
	GATEWAY_PROVIDER_APIS,
	getUnknownCompatKeys,
	ModelsConfigFile,
	type ProviderValidationModel,
	SKIPPED_MODELS_CONFIG_ENTRIES_STAGE,
	skippedModelsConfigEntries,
	validateProviderConfiguration,
} from "./models-config";
import { probeEndpointType } from "./endpoint-type-probe";
import { fetchGatewayModelList } from "./gateway-model-list";
import { endpointTypeProbeBaseUrl, resolveProviderApi, resolveProviderEndpointType } from "./provider-endpoint-type";
import type { ModelOverride, ModelsConfig, ProviderAuthMode } from "./models-config-schema";
import { withTrimmedBaseUrl } from "./models-config-schema-bundle";
import { setConfiguredProviderIcons } from "./provider-icons";
import { type Settings, settings } from "./settings";

import { cfgDisabledProviders } from "./model-settings";
import {
	cfgCompactionModelThresholds,
	cfgCompactionModelThresholdsEnabled,
	cfgExtendedContext,
} from "../session/context-settings";
import { matchModelCompactionThreshold } from "./compaction-threshold";

// DeviceCheck attestation (`x-oai-attestation`) for ChatGPT-OAuth Codex
// requests; the pi-ai provider resolves it just-in-time per request.
setCodexAttestationProvider(generateCodexAttestation);

/** One built-in discovery pass rewriting more payload rows than this is debug-logged. */
const MODEL_CACHE_REWRITE_LOG_THRESHOLD = 5;
/** Minimum spacing of {@link ModelRegistry.retryUnavailableDiscovery} passes. */
const DISCOVERY_RETRY_INTERVAL_MS = 60_000;
/** Let another startup publish its local roster without waiting out a crashed owner's lease. */
const LOCAL_PROBE_JOIN_MS = 750;
const LOCAL_PROBE_POLL_MS = 25;
/** `scheme://user:pass@` in free text (e.g. a fetch error echoing the request URL). */
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const BUILT_IN_MODEL_MANAGER_PROVIDER_IDS: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(
		[...PROVIDER_DESCRIPTORS.map(descriptor => descriptor.providerId), ...SPECIAL_MODEL_MANAGER_PROVIDER_IDS].map(
			providerId => [providerId, true as const],
		),
	),
);
const MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(MODELS_DEV_CATALOG_PROVIDER_IDS.map(providerId => [providerId, true as const])),
);
const SPECIAL_MODEL_MANAGER_PROVIDER_ID_LOOKUP: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(SPECIAL_MODEL_MANAGER_PROVIDER_IDS.map(providerId => [providerId, true as const])),
);
const ADDITIVE_MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(
		MODELS_DEV_CATALOG_PROVIDER_IDS.filter(
			providerId =>
				!PROVIDER_DESCRIPTORS.some(
					descriptor => descriptor.providerId === providerId && descriptor.dynamicModelsAuthoritative,
				),
		).map(providerId => [providerId, true as const]),
	),
);
/**
 * Built-in providers whose catalog entry does not make discovery authoritative.
 * Such a provider configured at an endpoint that is not its vendor's takes that
 * endpoint's model list as its chat roster (`ModelRegistry#takesRosterFromEndpoint`).
 * Credential-scoped providers keep their own key- and endpoint-scoped rules, a
 * provider whose keyed manager is authoritative (TypeSafe,
 * `keyedDiscoveryAuthoritative`) keeps its own cache namespace and roster rules,
 * and a provider whose manager lists no models (Vertex, `listsEndpointModels`)
 * serves its catalog wherever it points.
 */
const ENDPOINT_ROSTER_PROVIDER_IDS: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(
		PROVIDER_DESCRIPTORS.filter(
			({ providerId, keyedDiscoveryAuthoritative, listsEndpointModels }) =>
				!AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS.has(providerId) &&
				!isCredentialScopedModelCacheProvider(providerId) &&
				keyedDiscoveryAuthoritative !== true &&
				listsEndpointModels !== false,
		).map(({ providerId }) => [providerId, true as const]),
	),
);

/**
 * `scheme//host:port` of `url`. `localhost` and the loopback addresses name one
 * host, the machine itself, so a local server reached as `localhost` is the
 * server its default `127.0.0.1` address names.
 */
function endpointKey(url: URL): string {
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const loopback = host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127(\.\d{1,3}){3}$/.test(host);
	return `${url.protocol}//${loopback ? "localhost" : host}:${url.port}`;
}

const vendorEndpointsByProvider = new Map<string, ReadonlySet<string>>();

/**
 * {@link endpointKey}s of a provider's own endpoints: its default discovery
 * address and its bundled rows' addresses. The only templated addresses
 * (Vertex's `{location}-aiplatform`, Bedrock Mantle's `{region}`) belong to
 * providers {@link ENDPOINT_ROSTER_PROVIDER_IDS} leaves out, so none is compared.
 */
function vendorEndpoints(providerId: string): ReadonlySet<string> {
	const known = vendorEndpointsByProvider.get(providerId);
	if (known) return known;
	const endpoints = new Set<string>();
	for (const address of [
		getDefaultModelDiscoveryBaseUrl(providerId),
		...getBundledModelSlice(providerId).map(row => row.baseUrl),
	]) {
		const url = address ? URL.parse(address) : null;
		if (url) endpoints.add(endpointKey(url));
	}
	vendorEndpointsByProvider.set(providerId, endpoints);
	return endpoints;
}

/**
 * Whether `url` reaches one of `providerId`'s own endpoints: a
 * {@link vendorEndpoints} entry, or a host its catalog entry names as its own
 * (`endpoint-hosts`, as {@link isCatalogEndpointUrl} reads it: Moonshot's China
 * host) on HTTPS's own port, since the catalog names hosts, not ports. Another
 * machine on a LAN, a regional host the catalog does not name, another port on
 * a vendor's host, or a gateway is not. Undefined when the provider names no
 * endpoint of its own.
 */
function isVendorEndpoint(providerId: string, url: URL): boolean | undefined {
	const endpoints = vendorEndpoints(providerId);
	if (endpoints.size === 0) return undefined;
	if (endpoints.has(endpointKey(url))) return true;
	const [row] = getBundledModelSlice(providerId);
	return row !== undefined && url.port === "" && isCatalogEndpointUrl(row, url.href);
}

/**
 * How long a redirected endpoint's model list stands: its cache lifetime, and
 * the period at which a running registry asks the endpoint again.
 */
const ENDPOINT_ROSTER_CACHE_TTL_MS = 30 * 60 * 1000;

/** A configured endpoint address as compared for its headers: trimmed, with no trailing slash. */
function endpointAddress(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, "");
}

/**
 * Built-in providers whose endpoint list passes through at another endpoint with no model-family
 * filter, as before: Ollama Cloud serves many vendors' models under tags of its own, and a proxy in
 * front of it lists a team's private tags (`claude-acme:latest`) that no family rule owns.
 */
const FAMILY_UNFILTERED_PROVIDERS: ReadonlySet<string> = new Set(["ollama-cloud"]);

/**
 * `next`'s configured headers over `base`'s, by name whatever its case. Values stay as configured (a
 * `!command` with a line continuation included): they are resolved when a request is sent, and never
 * pass through `Headers`, which rejects a raw value such a command's output would not contain.
 */
function mergeConfiguredHeaders(
	base: Readonly<Record<string, string>> | undefined,
	next: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
	const replaced = new Set(Object.keys(next ?? {}).map(name => name.toLowerCase()));
	const merged: Record<string, string> = {};
	for (const [name, value] of Object.entries(base ?? {})) {
		if (!replaced.has(name.toLowerCase())) merged[name] = value;
	}
	return Object.assign(merged, next);
}

/**
 * `fetchImpl`, following each request's redirect chain itself (up to fetch's own limit of 20 hops).
 * A hop that stays on the request's origin keeps every header; from the first hop to another origin
 * onward the request carries none of its own headers, so neither a configured header (a configured
 * `User-Agent` included) nor a credential (`authorization`, `x-api-key`, `x-goog-api-key`, a cookie)
 * follows it, even if a later hop returns; fetch adds its own defaults. fetch itself strips only
 * `authorization` there.
 */
function withCredentialBoundary(fetchImpl: FetchImpl): FetchImpl {
	const bounded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		let target = input instanceof Request ? input.url : String(input);
		const origin = URL.parse(target)?.origin;
		const headers = new Headers(input instanceof Request ? input.headers : undefined);
		for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
		let options: RequestInit = { ...init, headers, redirect: "manual" };
		let left = false;
		for (let hop = 0; hop <= 20; hop++) {
			const response = await fetchImpl(target, options);
			const { status } = response;
			const location =
				status === 301 || status === 302 || status === 303 || status === 307 || status === 308
					? response.headers.get("location")
					: null;
			if (!location) return response;
			const next = URL.parse(location, target);
			await response.body?.cancel();
			if (!next || (next.protocol !== "http:" && next.protocol !== "https:")) {
				throw new Error("invalid model list redirect");
			}
			if (!left && next.origin !== origin) {
				left = true;
				options = { ...options, headers: new Headers() };
			}
			target = next.toString();
		}
		throw new Error("too many redirects");
	};
	return Object.assign(bounded, { preconnect: fetchImpl.preconnect });
}

/** Gateway list passes still running (`ModelRegistry#atGateway`); a real process exit waits for them. */
const gatewayListPasses = new Set<Promise<void>>();
let gatewayListExitHold: (() => void) | undefined;
/**
 * How long an exit waits for them: well inside the exit cleanup's 10 s deadline, which a list
 * request that never answers would otherwise hold the exit to.
 */
const GATEWAY_LIST_EXIT_WAIT_MS = 5_000;

/**
 * Holds a real process exit until `pass` settles, for at most {@link GATEWAY_LIST_EXIT_WAIT_MS}
 * (`postmortem`): a print run ends right after its turn, and the gateway list its background
 * refresh fetched would otherwise never reach its cache row.
 */
function holdExitForGatewayList(pass: Promise<unknown>): void {
	const settled = pass.then(
		() => {},
		() => {},
	);
	gatewayListPasses.add(settled);
	void settled.then(() => gatewayListPasses.delete(settled));
	gatewayListExitHold ??= postmortem.register(
		"model-registry-gateway-lists",
		async () => {
			await untilAborted(AbortSignal.timeout(GATEWAY_LIST_EXIT_WAIT_MS), Promise.all(gatewayListPasses)).catch(
				() => {},
			);
		},
		{ exitOnly: true },
	);
}

/**
 * Bedrock provider-scoped fields to spread onto a model spec, dropping keys
 * that a provider override left unset so an override never clobbers an
 * existing value with `undefined`.
 */
function bedrockProviderFields(override: ProviderOverride): Partial<ModelSpec<Api>> {
	const fields: Partial<ModelSpec<Api>> = {};
	if (override.guardrailIdentifier !== undefined) fields.guardrailIdentifier = override.guardrailIdentifier;
	if (override.guardrailVersion !== undefined) fields.guardrailVersion = override.guardrailVersion;
	if (override.guardrailTrace !== undefined) fields.guardrailTrace = override.guardrailTrace;
	if (override.requestMetadata !== undefined) fields.requestMetadata = override.requestMetadata;
	return fields;
}

/** Result of loading custom models config. */
interface CustomModelsResult {
	models?: CustomModelOverlay[];
	overrides?: Map<string, ProviderOverride>;
	modelOverrides?: Map<string, Map<string, ModelOverride>>;
	keylessProviders?: Set<string>;
	discoverableProviders?: DiscoveryProviderConfig[];
	configuredProviders?: Set<string>;
	error?: ConfigError;
	found: boolean;
}

/** Hydrate every eligible credential-scoped provider, or only the named providers for this startup. */
export type HydrateStartupModelCaches = (providers?: ReadonlySet<string>) => Promise<void>;

interface StartupModelCacheHit {
	state: ProviderDiscoveryState;
	input: string;
	revision: string;
	runtimeManager: ModelManagerOptions<Api> | undefined;
	fresh: boolean;
}

interface StartupModelCacheLaunch {
	hits: Map<string, StartupModelCacheHit>;
	inFlight: Map<string, Promise<void>>;
}

interface StartupModelCachePass {
	launch: StartupModelCacheLaunch;
	revision: string;
	hits: StartupModelCacheHit[];
}

interface CredentialScopedCacheDiscovery {
	startup?: StartupModelCachePass;
}

/** What answers for a provider's roster (`ModelRegistry#discoveryOwner`). */
interface DiscoveryOwner {
	/** The extension's own runtime model manager, when one lists the provider. */
	manager: unknown;
	/** The redirected endpoint and key whose list is the roster (`#endpointRosterIdentity`). */
	endpoint: string | undefined;
	/** Whether that endpoint is a LiteLLM gateway whose own list is the roster (`#atGateway`). */
	atGateway: boolean;
}

/** The key built-in discovery lists with (`ModelRegistry#resolveBuiltInDiscoveryApiKey`). */
interface BuiltInDiscoveryKey {
	key: string | undefined;
	/**
	 * Whether `key` is a runtime key (`keys.setRuntime`, `--api-key`), read as it was selected:
	 * its list is never stored, never filters what the provider offers and is no roster.
	 */
	runtime: boolean;
}

/** The manager namespace covers the credential and route; no fetch closure or bearer is retained. */
function startupModelCacheInput(options: ModelManagerOptions<Api>): string {
	return JSON.stringify([
		options.cacheProviderId ?? options.providerId,
		options.staticModels === undefined ? undefined : fingerprintStaticModels(options.staticModels),
		options.cacheTtlMs,
		options.dynamicModelsAuthoritative,
		options.dynamicInputAuthoritative,
		options.dynamicReasoningAuthoritative,
		options.dynamicCostAuthoritative,
		options.keepStaticNames,
		options.dropCachedModelIdsOnStaticMismatch,
		options.restorableHeaderFallback && Bun.hash(JSON.stringify(options.restorableHeaderFallback)).toString(36),
		options.modelsDev?.additiveOnly,
		options.modelsDev !== undefined,
		options.fetchDynamicModels !== undefined,
	]);
}

function startupModelCacheFresh(state: ProviderDiscoveryState, options: ModelManagerOptions<Api>): boolean {
	const age = (options.now?.() ?? Date.now()) - (state.fetchedAt ?? Number.NEGATIVE_INFINITY);
	return age >= 0 && age <= (options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
}

interface ConfiguredModelDiscoveryResult {
	models: Model<Api>[];
	replaceRuntimeModels: boolean;
	/** The rows land beside the provider's running rows and remove none (a runtime key's list). */
	additive?: boolean;
}

/** One configured provider's discovery outcome within a discovery pass. */
type ConfiguredDiscoveryPassResult = ConfiguredModelDiscoveryResult & { provider: DiscoveryProviderConfig };

/** What a discovery pass lands against the current configuration. */
interface RuntimeDiscoveryLanding {
	/** Discovered rows in merge order: configured providers still configured, then built-in managers. */
	discovered: Model<Api>[];
	/** Configured providers whose runtime rows the pass replaces. */
	replacedConfiguredProviders: string[];
	/** Every provider whose runtime layer the pass rewrites. */
	touchedProviders: Set<string>;
	/** Touched providers whose running rows stay unless a landed row of the same id replaces them. */
	additiveProviders: Set<string>;
}

/** References resolved during this discovery pass, never shared with another in-flight pass. */
interface PreparedDiscoveryReferences {
	ruleRevision: number;
	pools: Map<string, Model<Api>[]>;
	matches: Map<Model<Api>, Model<Api> | undefined>;
}

const emptyReferencePool: Model<Api>[] = [];

/** Both context-window resolutions of one row, and its tiers when the extended window is larger. */
interface ContextWindowResolution {
	standard: Model<Api>;
	extended: Model<Api>;
	tiers: ContextWindowTiers | undefined;
	/** First instant a rebuild could select another dated price card; the resolution holds until then. */
	validUntil: number;
}

/** Static base before configured discovery, runtime discoveries and live projections. */
interface StoredStaticBase {
	/** A provider name is a slot filled by that provider's live, transport-bearing composition. */
	rows: (Model<Api> | string)[];
	cache: [string, Model<Api>[]][];
	authoritative: string[];
	states: ProviderDiscoveryState[];
	tiers: [Model<Api>, ContextWindowTiers][];
	/** Each row's output-cap record (`outputCapRecord`): serialization drops the symbol that holds it. */
	caps: [Model<Api>, OutputCapRecord][];
}

/** Cache data is optional. Reject unknown formats and never accept stored request headers. */
function decodeStaticBase(payload: Uint8Array): StoredStaticBase | undefined {
	try {
		const base = deserialize(payload) as StoredStaticBase;
		const safe = (model: Model<Api>) =>
			model &&
			typeof model.provider === "string" &&
			typeof model.id === "string" &&
			model.identity !== undefined &&
			model.cost !== undefined &&
			!model.headers &&
			!model.resolveHeaders;
		if (
			!Array.isArray(base.rows) ||
			!base.rows.every(row => typeof row === "string" || safe(row)) ||
			!Array.isArray(base.cache) ||
			!base.cache.every(
				([provider, rows]) =>
					typeof provider === "string" &&
					Array.isArray(rows) &&
					rows.every(row => row.provider === provider && safe(row)),
			) ||
			!Array.isArray(base.authoritative) ||
			!base.authoritative.every(provider => typeof provider === "string") ||
			!Array.isArray(base.states) ||
			!base.states.every(state => typeof state.provider === "string" && Array.isArray(state.models)) ||
			!Array.isArray(base.tiers) ||
			!base.tiers.every(([model, tiers]) => safe(model) && tiers.standard > 0 && tiers.extended > tiers.standard) ||
			!Array.isArray(base.caps) ||
			!base.caps.every(([model, record]) => safe(model) && typeof record?.authored === "boolean")
		)
			return undefined;
		return base;
	} catch {
		return undefined;
	}
}

/** Held only until this launch's first full static composition, never across a runtime update. */
interface StartupCatalog {
	descriptor: ComposedCatalogDescriptor | null;
	providers: string[];
	configHash: string;
	observed: Map<string, string>;
	policyInputs?: string;
	startedAt: number;
	nextPriceChange: number;
}

/** What the hardcoded window policies read besides the row, fixed for one composition. */
interface HardcodedPolicyInputs {
	extendedContext: boolean;
	compactionPoints: unknown;
	now: number;
}

/** A row rebuilt under an override object, valid while that object is the override in force. */
interface OverrideBuild {
	override: object;
	built: Model<Api>;
	ruleRevision: number;
	validUntil: number;
}

/** A replacement row merged onto `existing` with the capacity fields it lacked. */
interface CapacityMerge {
	existing: Model<Api>;
	merged: Model<Api>;
}

/** A discovered row merged over `reference` under `override`, valid until the next dated price card. */
interface DiscoveredMerge {
	reference: Model<Api> | undefined;
	override: ProviderOverride | undefined;
	merged: Model<Api>;
	ruleRevision: number;
	validUntil: number;
}

/** `#contextWindowResolution` of a row; depends on the row alone. */
const kContextWindowResolution = Symbol("model-registry.contextWindowResolution");
/** A bundled row rebuilt under its provider's models.yml override (`#overriddenBuiltInModel`). */
const kProviderOverrideBuild = Symbol("model-registry.providerOverrideBuild");
/** A row rebuilt by `#applyProviderTransportOverrideToModel`. */
const kTransportOverrideBuild = Symbol("model-registry.transportOverrideBuild");
/** A replacement row's capacity merge in `#mergeResolvedModels`. */
const kCapacityMerge = Symbol("model-registry.capacityMerge");
/** A discovered row's `mergeDiscoveredModel` result (`#mergeDiscoveredModelMemoized`). */
const kDiscoveredMerge = Symbol("model-registry.discoveredMerge");

/**
 * Composition results memoized on the row they derive from. Recomposing after
 * a discovery lands re-derives every bundled and cached row; with these, only
 * rows whose inputs changed resolve catalog policy again, and an unchanged row
 * keeps its identity, which the discovered-merge memo keys references on. Each
 * entry records the inputs besides the row it was derived from and is reused
 * only while they hold, so registries sharing a bundled row stay correct.
 */
type TaggedModel = Model<Api> & {
	[kContextWindowResolution]?: ContextWindowResolution;
	[kProviderOverrideBuild]?: OverrideBuild;
	[kTransportOverrideBuild]?: OverrideBuild;
	[kCapacityMerge]?: CapacityMerge;
	[kDiscoveredMerge]?: DiscoveredMerge;
};

/** Age past which a cached provider slice reads as stale. */
const STANDARD_MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Records `state` on `row` under `key`. Non-enumerable: object spreads that
 * derive a new row from `row` must not carry its memo along.
 */
function tagModel<T>(row: Model<Api>, key: symbol, state: T): T {
	Object.defineProperty(row, key, { value: state, writable: true, configurable: true });
	return state;
}

/**
 * Credential-aware model projection supplied by an extension provider. Receives
 * the fully composed catalog and returns the list the host should serve.
 */
type ModifyModelsHook = (models: Model<Api>[], credentials: OAuthCredentials) => Model<Api>[];

function getDisabledProviderIdsFromSettings(settingsInstance?: Settings): Set<string> {
	try {
		return new Set(cfgDisabledProviders.get(settingsInstance ?? settings));
	} catch {
		return new Set();
	}
}

/**
 * Whether extended context windows are enabled: advertised maximum windows
 * plus premium long-context tiers. Matches the schema default (`false`) when
 * no settings source is available (SDK embedding without settings, early
 * boot): callers get default windows until they opt in, never silently
 * elevated ones.
 */
function isExtendedContextEnabledFromSettings(settingsInstance?: Settings): boolean {
	try {
		return cfgExtendedContext.get(settingsInstance ?? settings);
	} catch {
		return false;
	}
}

/** The `compaction.modelThresholds` map in force, or undefined when it is switched off or unreadable. */
function getModelCompactionPointsFromSettings(settingsInstance?: Settings): unknown {
	try {
		const scope = settingsInstance ?? settings;
		return cfgCompactionModelThresholdsEnabled.get(scope) ? cfgCompactionModelThresholds.get(scope) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Whether `model`'s `compaction.modelThresholds` token entry needs more than
 * `window`. A base entry stands in for the window, so it needs a larger one
 * once it exceeds `window`; a fixed trigger (`"f90000"`) needs room above it,
 * so it does at `window` already. Such an entry opts that model into its
 * extended window. Percentage entries scale with the window and never opt in.
 */
function compactionPointReaches(points: unknown, model: Model<Api>, window: number): boolean {
	const threshold = matchModelCompactionThreshold(points, model)?.threshold;
	if (!threshold || threshold.thresholdTokens <= 0) return false;
	return threshold.fixed ? threshold.thresholdTokens >= window : threshold.thresholdTokens > window;
}

function contextWindowKey(model: { provider: string; id: string }): string {
	return `${model.provider}\u0000${model.id}`;
}

/** The context window a model runs with by default, and the larger one extended context opts it into. */
export interface ContextWindowTiers {
	standard: number;
	extended: number;
}

/** Input spellings that can survive composition as a literal ID or register a global wire alias. */
function startupRoleRowCollision(
	rows: readonly Pick<ModelSpec<Api>, "provider" | "id" | "requestModelId" | "thinking">[],
	selectors: ReadonlySet<string>,
	competes?: (provider: string) => boolean,
): string | undefined {
	for (const model of rows) {
		if (competes && !competes(model.provider)) continue;
		if (selectors.has(model.id.trim().toLowerCase())) return `collision:literal-id:${model.provider}`;
		if (model.requestModelId && selectors.has(model.requestModelId.toLowerCase())) {
			return `collision:wire-alias:${model.provider}`;
		}
		const routes: Readonly<Record<string, string | undefined>> | undefined = model.thinking?.effortRouting;
		if (routes) {
			for (const effort in routes) {
				const id = routes[effort];
				if (id && selectors.has(id.toLowerCase())) return `collision:wire-alias:${model.provider}`;
			}
		}
	}
}

/** Rows of a registry layer owned by `providerFilter`, or the whole layer when unfiltered. */
function selectProviderModels<T extends { provider: string }>(models: T[], providerFilter?: ReadonlySet<string>): T[] {
	return providerFilter ? models.filter(model => providerFilter.has(model.provider)) : models;
}

/**
 * Extra knobs for {@link ModelRegistry.refresh} / {@link ModelRegistry.refreshProvider}.
 * Online discovery (`strategy: "online"`) is independent of credential minting:
 * opening `/models` and hovering a provider fetch catalogs without re-running
 * `!command` helpers. Pass `refreshCommandCredentials` only for explicit user
 * refresh (`omp models refresh`, TUI F5).
 */
/** A provider whose endpoint type may be fingerprinted (see {@link endpointTypeProbeBaseUrl}). */
interface EndpointProbeTarget {
	baseUrl: string;
	/** Raw configured headers (`!command` values intact), resolved per probe like discovery's. */
	headers: Record<string, string> | undefined;
	/** The provider config {@link resolveProviderEndpointType} reads. */
	config: { type?: string; discovery?: { type: string } };
}

export interface ModelRegistryRefreshOptions {
	/** Explicit user refresh: re-mint command credentials and bypass implicit local discovery cooldowns. */
	refreshCommandCredentials?: boolean;
	/** Keep the cooldowns {@link ModelRegistry.suppressSelector} recorded instead of clearing them. */
	keepSuppressedSelectors?: boolean;
}

/** Authentication material returned to legacy extensions for one model request. */
export type ResolvedRequestAuth =
	| {
			ok: true;
			apiKey?: string;
			headers?: Record<string, string>;
			env?: Record<string, string>;
	  }
	| { ok: false; error: string };

const kAvailability = Symbol("modelRegistry.fullAvailability");
interface FullCatalog extends Array<Model<Api>> {
	[kAvailability]?: { known: readonly string[]; providers: Map<string, boolean> };
}

/**
 * Model registry - loads and manages models, resolves API keys via AuthStorage.
 */
export class ModelRegistry {
	#models: FullCatalog = [];
	#unprojectedModels: Model<Api>[] = [];
	/**
	 * Full-snapshot input to `#projectBaseModels`: resolved built-in, cached, and
	 * discovered models before custom overlays, overrides, and transport
	 * projections. Refreshes merge onto this, never onto `#unprojectedModels`,
	 * so each projection wraps header resolvers exactly once per refresh.
	 */
	#baseModels: Model<Api>[] = [];
	#hasFullSnapshot = false;
	// A previously materialized mirror keeps full-catalog lookup semantics but
	// pays for the rebuilt snapshot on its next model read, not in the RPC handler.
	#mirrorFullSnapshotPending = false;
	#startupCatalog?: StartupCatalog;
	#cachedStandardModelsByProvider: Map<string, Model<Api>[]> = new Map();
	#pendingStandardCacheProviders: Set<string> = new Set();
	#cachedDiscoverableModels: Model<Api>[] = [];
	#cachedAuthoritativeProviders: Set<string> = new Set();
	#runtimeDiscoveredModels: Model<Api>[] = [];
	#runtimeAuthoritativeProviders: Set<string> = new Set();
	// Providers whose cache-backed rows a discovery pass replaced since the last static reload.
	#replacedCacheProviders: Set<string> = new Set();
	#catalogMetrics = new CatalogMetricsIndex();
	// The scored rows `#catalogMetrics` was built from, in order, so a mirror rebuilds the same index.
	// A row whose id and metrics an earlier row already carried adds nothing to the index and is skipped,
	// so repeated discovery passes neither grow the list nor change its identity.
	#catalogMetricRows: Model<Api>[] = [];
	#catalogMetricRowKeys = new Set<string>();
	#internedStaticModels: Map<string, Model<Api>> = new Map();
	#knownProviderNames?: readonly string[];
	// Keep the last lazy scope, not every possible combination of available providers.
	#staticProjection?: {
		providers: Set<string> | undefined;
		models: Model<Api>[];
		policyKey: string;
		rulesRevision: number;
		aliasRevision: number;
		validUntil: number;
	};
	#providerLookupSnapshots: Map<string, Model<Api>[]> = new Map();
	#fullKindSnapshots = new WeakMap<Model<Api>[], Partial<Record<ModelKind, Model<Api>[]>>>();
	#customProviderApiKeys: Map<string, string> = new Map();
	// Every command-backed (`!cmd`) config value a provider carries — apiKey plus
	// provider/model-override header values — keyed by provider. The 401 auth
	// retry invalidates these command caches so the request-boundary resolver
	// re-materializes refreshed headers, not just the apiKey (#9760).
	#commandConfigsByProvider: Map<string, Set<string>> = new Map();
	#keylessProviders: Set<string> = new Set();
	#discoverableProviders: DiscoveryProviderConfig[] = [];
	/** Configured discovery passes in flight, each with the test that it still asks its entry's route. */
	readonly #configuredPasses = new Set<{ onRoute: () => boolean; route: AbortController }>();
	/** models.yml providers whose endpoint type may be fingerprinted, keyed by provider; rebuilt per load. */
	#configEndpointProbes: Map<string, EndpointProbeTarget> = new Map();
	/** Runtime-registered providers likewise; they survive static reloads. */
	#runtimeEndpointProbes: Map<string, EndpointProbeTarget> = new Map();
	/** Cached detections of probe targets: the last fallback of {@link resolveProviderEndpointType}. */
	#detectedEndpointTypes: Map<string, string> = new Map();
	/** The in-flight probe pass, shared by overlapping refreshes; resolves whether a type changed. */
	#endpointProbePass: Promise<boolean> | undefined;
	/**
	 * Local providers registered without a models.yml entry (ollama, llama.cpp,
	 * lm-studio, apple). Their models sort after every other provider's, so a
	 * bare id the user also defined in models.yml resolves to the configured one.
	 */
	#implicitLocalProviders: Set<string> = new Set();
	/** Implicit local provider → env var that set its discovery endpoint. */
	#implicitProviderEndpointEnv: Map<string, string> = new Map();
	#customModelOverlays: CustomModelOverlay[] = [];
	#providerOverrides: Map<string, ProviderOverride> = new Map();
	// Provider overrides as last loaded; a reload keeps the object of every entry that reads the same,
	// so memos keyed on override identity survive reloads that left the entry alone.
	#loadedProviderOverrides: Map<string, ProviderOverride> = new Map();
	// The latest discovery pass still preparing its land. A later pass lands after it, so
	// passes land in the order their fetches finished.
	#discoveryLandingTail: Promise<void> | undefined;
	#modelOverrides: Map<string, Map<string, ModelOverride>> = new Map();
	// `provider/id:kind` of modelOverrides kinds already reported as unserved, so
	// every rebuild does not log the same ignored override again.
	#warnedUnservedOverrideKinds: Set<string> = new Set();
	#configError: ConfigError | undefined = undefined;
	#warnedCompatKeys = new Set<string>();
	#configWarnings: string[] = [];
	/** Cached models.yml load last copied into {@link #configWarnings}. */
	#publishedModelsLoad?: LoadResult<ModelsConfig>;
	/** Findings copied from {@link #publishedModelsLoad}, replaced when a new load is published. */
	#publishedModelsFileWarnings: string[] = [];
	#modelsConfigFile: ConfigFile<ModelsConfig>;
	/** `null` means no config file; `undefined` invalidates the static snapshot. */
	#lastStaticLoadMtime: number | null | undefined;
	#registeredProviderSources: Set<string> = new Set();
	#providerDiscoveryStates: Map<string, ProviderDiscoveryState> = new Map();
	#cacheDbPath?: string;
	#suppressedSelectors: Map<string, number> = new Map();
	#backgroundRefresh?: Promise<void>;
	/** When the last catalog refresh that may reach the network started; undefined until one runs. */
	#lastOnlineRefreshAt?: number;
	#discoveryRetry?: Promise<void>;
	#lastDiscoveryRetryAt = Number.NEGATIVE_INFINITY;
	/** Account-coverage discovery passes in flight, by provider; see {@link #checkDiscoveryAccountCoverage}. */
	readonly #accountCoveragePasses = new Map<string, Promise<void>>();
	/** Account keys a coverage pass fetched that discovery still does not tag (denied, or listing nothing), by provider. */
	readonly #undiscoverableAccounts = new Map<string, Set<string>>();
	#accountCoverageCheckQueued = false;
	/** Whether the first background discovery has settled; latches once so a late-armed waiter still resolves. */
	#initialRefreshSettled = false;
	/** Waiter armed before the initial background refresh starts (CLI kicks it off after the session is built, #10048). */
	#initialRefreshWaiters = new Set<() => void>();
	/** Next refresh of the endpoint rosters (`#scheduleEndpointRosterRefresh`). */
	#endpointRosterRefreshTimer?: NodeJS.Timeout;
	/**
	 * Since the endpoint rosters' refresh came due, the rosters whose current
	 * endpoint answered; undefined while no refresh is due (`#refreshEndpointRosters`).
	 */
	#answeredSinceDue?: Set<string>;
	/** An online pass has run; a restored endpoint roster can resume periodic refresh. */
	#onlineDiscoverySeen = false;
	/** The owner is done with this registry ({@link dispose}): no endpoint-roster refresh is armed again. */
	#disposed = false;
	/** Stops following the auth store's logins ({@link dispose}). */
	#unsubscribeCredentials?: () => void;
	/**
	 * Per provider, how many times the discovery that answers for its roster changed
	 * (`#discoveryOwner`); a pass from before asks, writes and lands nothing.
	 */
	readonly #endpointGenerations = new Map<string, number>();
	/** Per provider, the abort of its current roster owner's requests and writes (`#ownerSignal`). */
	readonly #ownerAborts = new Map<string, AbortController>();
	/** `#readFoundryBaseUrl` as the last static load read it. */
	#foundryBaseUrl: string | undefined;
	readonly #credentialScopedCacheHydrations = new Map<string, Promise<void>>();
	readonly #landedStartupCacheStates = new WeakSet<ProviderDiscoveryState>();
	#startupCacheResetEpoch = 0;
	#credentialScopedCacheAuthPoll?: Promise<boolean | undefined>;
	#configuredDiscoveryInFlight: Map<
		DiscoveryProviderConfig,
		Map<ModelRefreshStrategy | "forced-online", Promise<ConfiguredModelDiscoveryResult>>
	> = new Map();
	#policyReapply?: Promise<void>;
	// Window tiers of models whose extended window is larger: per row as the
	// hardcoded policies produced it (custom overlays replacing that row never
	// inherit them), and per `contextWindowKey` as composition finalized them.
	#policyWindowTiers = new WeakMap<Model<Api>, ContextWindowTiers>();
	#windowTiers = new Map<string, ContextWindowTiers>();
	// A catalog row refitted to the other tier by `fitContextWindow`; a row has only one other tier.
	#refittedRows = new WeakMap<Model<Api>, Model<Api>>();
	#lastDiscoveryWarnings: Map<string, string> = new Map();
	// Runtime extension model overlays — persist across refresh() cycles so that
	// models registered by extensions survive the model selector's offline reload.
	#runtimeModelOverlays: CustomModelOverlay[] = [];
	// `fallback` ranks the key below stored login credentials (see registerProvider).
	#runtimeProviderApiKeys: Map<string, { keyConfig: string; fallback: boolean }> = new Map();
	#runtimeProviderOverrides: Map<string, ProviderOverride> = new Map();
	/**
	 * Per provider, the address its runtime registrations set (none when none set one) and the headers
	 * registered **for that address**, merged by name across registrations that keep it, as configured.
	 * A list request to that address carries these and no header a registration set for an address the
	 * provider has left (`#endpointListHeaders`).
	 */
	#runtimeAddressHeaders = new Map<string, { baseUrl?: string; headers: Record<string, string> }>();
	// An endpoint override registered without models survives replacement of the
	// fixed models; a gateway URL supplied by those models' registration does not.
	#independentRuntimeRoutes = new Map<string, Pick<ProviderOverride, "baseUrl" | "transport">>();
	// Command-backed values from registerProvider (apiKey + provider/model
	// headers). Separate from #commandConfigsByProvider because static reload
	// rebuilds that map from models.yml only; runtime entries must survive.
	#runtimeCommandConfigsByProvider: Map<string, Set<string>> = new Map();
	// Credential-aware model projections registered via
	// `registerProvider({ oauth: { modifyModels } })`. Persisted for the same
	// reason as #runtimeModelOverlays: the overlays hold the *pre-projection*
	// definitions, so without re-applying the projection every static reload
	// would silently revert the provider to its unprojected catalog.
	#runtimeModelModifiers: Map<string, ModifyModelsHook> = new Map();
	#lastModelModifierWarnings: Map<string, string> = new Map();
	/** Extension web searches by provider ({@link ProviderConfigInput.webSearch}). */
	#runtimeWebSearches = new Map<string, NonNullable<ProviderConfigInput["webSearch"]>>();
	/** Extension discovery by built-in provider ({@link ProviderConfigInput.discoverModels}). */
	#runtimeDiscoveries = new Map<string, NonNullable<ProviderConfigInput["discoverModels"]>>();
	#runtimeProvidersBySource: Map<string, Set<string>> = new Map();
	#runtimeProviderSourceByName: Map<string, string> = new Map();
	// Runtime model managers registered by extensions via fetchDynamicModels.
	// Keyed by provider name; use the same SQLite cache path as builtins.
	#runtimeModelManagers: Map<string, { options: ModelManagerOptions<Api>; sourceId: string }> = new Map();
	// The options of every extension manager: its rows, fetched or restored from its cache, take
	// their root from `#runtimeRowBaseUrl`.
	readonly #runtimeManagerOptions = new WeakSet<ModelManagerOptions<Api>>();
	/** Built-in managers whose list asks with a runtime key: their rows remove none of the provider's. */
	readonly #runtimeKeyManagerOptions = new WeakSet<ModelManagerOptions<Api>>();
	#ignoreLocalModelConfig: boolean;
	#fetch: FetchImpl;
	#settings: Settings | undefined;
	/** Registry this one mirrors (on another thread); see the constructor option. */
	#owner: ModelRegistryOwner | undefined;
	#mirrorInputs: ModelRegistryMirrorInputs;
	// Every `registerProvider` call whose provider has not been cleared since, in call order:
	// replaying them over the same disk inputs reproduces this registry's runtime providers.
	#runtimeRegistrations: ModelRegistryRegisterChange[] = [];
	#mirrorListeners = new Set<(batch: ModelRegistryMirrorBatch) => void>();
	#pendingMirrorChanges: ModelRegistryMirrorChange[] = [];
	#mirrorFlushQueued = false;
	// Sequence number of the latest runtime change (owner) or the latest applied one (mirror).
	#mirrorSeq = 0;
	// Nesting depth of runtime-change entry points; only the outermost records a change.
	#mirrorChangeDepth = 0;
	// Shared baseline for deltas: last sent by the owner, or last received by a mirror.
	// Keep it separate from layers a mirror's replayed reload/registration may reset.
	#mirroredDiscovery: ModelRegistryDiscoverySnapshot | undefined;
	// Mirror only: the providers the owner lists at a gateway, as its last discovery layer sent them.
	#mirroredGatewayProviders: ReadonlySet<string> = new Set();

	#captureCatalogMetrics(models: readonly Model<Api>[], replace: boolean): void {
		const scored = models.filter(model => catalogMetricsOf(model) !== undefined);
		if (replace) {
			if (scored.length > 0) {
				this.#catalogMetrics = new CatalogMetricsIndex(scored);
				this.#catalogMetricRows = [];
				this.#catalogMetricRowKeys.clear();
				this.#recordCatalogMetricRows(scored);
			}
			return;
		}
		this.#catalogMetrics.add(scored);
		this.#recordCatalogMetricRows(scored);
	}

	#recordCatalogMetricRows(scored: readonly Model<Api>[]): void {
		const fresh = scored.filter(model => {
			// The metrics index keeps one entry per classified identity, so two models sharing an id and metrics both survive.
			const { class: kind, family, revision, effort, thinkingVariant } = model.identity;
			const key = `${model.id.toLowerCase()}\u0000${model.int}\u0000${model.tps}\u0000${kind}\u0000${family}\u0000${revision}\u0000${effort}\u0000${thinkingVariant ?? false}`;
			if (this.#catalogMetricRowKeys.has(key)) return false;
			this.#catalogMetricRowKeys.add(key);
			return true;
		});
		if (fresh.length > 0) this.#catalogMetricRows = [...this.#catalogMetricRows, ...fresh];
	}

	/** Final pass: learned thinking capabilities, catalog metrics, then implicit local providers last. */
	#finalizeModels(models: Model<Api>[]): Model<Api>[] {
		let learned = models;
		for (let index = 0; index < models.length; index++) {
			const model = models[index];
			if (!model.thinking?.unverified && !model.thinking?.dialectUnverified) continue;
			const projected = withThinkingCapability(model, this.#cacheDbPath);
			if (projected === model) continue;
			if (learned === models) learned = models.slice();
			learned[index] = projected;
		}
		return this.#orderImplicitProvidersLast(
			this.#dropUnaddressableModels(applyCatalogMetrics(learned, this.#catalogMetrics)),
		);
	}

	/**
	 * Rows no request can address. A Vertex partner-model row carries its address
	 * as a template (`https://{location}-aiplatform.googleapis.com/v1/projects/{project}/…`),
	 * and only `GOOGLE_CLOUD_PROJECT`, `GCP_PROJECT` or `GCLOUD_PROJECT` with
	 * `GOOGLE_VERTEX_LOCATION`, `GOOGLE_CLOUD_LOCATION` or `VERTEX_LOCATION` fill
	 * it (`resolveVertexRequest`). With either unset the request goes to the host
	 * `{location}-aiplatform.googleapis.com`, which resolves to nothing, so the
	 * row cannot be used and is not offered.
	 *
	 * A row whose api composes its own URL from the same values (`google-vertex`,
	 * which raises a configuration error naming what is missing, and serves an
	 * API key without a project at all) is addressed without the template and
	 * stays.
	 */
	#dropUnaddressableModels(models: Model<Api>[]): Model<Api>[] {
		if (vertexUrlTemplateValues()) return models;
		const kept = models.filter(model => model.api === "google-vertex" || !hasVertexUrlTemplate(model.baseUrl));
		return kept.length === models.length ? models : kept;
	}

	/**
	 * Stable-partition implicit local provider models after all others. Model
	 * resolution breaks ties between equally ranked candidates by list order, so
	 * this keeps an auto-discovered endpoint (e.g. `OLLAMA_BASE_URL`) from
	 * shadowing a same-named model the user configured explicitly.
	 */
	#orderImplicitProvidersLast(models: Model<Api>[]): Model<Api>[] {
		const implicit = this.#implicitLocalProviders;
		if (implicit.size === 0) return models;
		let sawImplicit = false;
		for (const model of models) {
			if (implicit.has(model.provider)) {
				sawImplicit = true;
			} else if (sawImplicit) {
				const explicit: Model<Api>[] = [];
				const deferred: Model<Api>[] = [];
				for (const candidate of models) (implicit.has(candidate.provider) ? deferred : explicit).push(candidate);
				return explicit.concat(deferred);
			}
		}
		return models;
	}

	/**
	 * Accumulate every command-backed (`!cmd`) config value from an apiKey and a
	 * header record into `target`. Used at load time to record which commands a
	 * provider depends on so the 401 refresh path can invalidate all of them.
	 */
	#collectCommandConfigValues(
		target: Set<string>,
		apiKey: string | undefined,
		headers: Record<string, string> | undefined,
	): void {
		if (isCommandConfigValue(apiKey)) target.add(apiKey);
		if (!headers) return;
		for (const key in headers) {
			const value = headers[key];
			if (isCommandConfigValue(value)) target.add(value);
		}
	}

	/**
	 * Drop the process-cached results of every command-backed config value a
	 * provider carries (apiKey plus provider/model-override header commands) so
	 * the next resolve re-runs them. Invoked on the 401 force-refresh path: the
	 * apiKey alone was refreshed before, leaving command-backed header
	 * credentials pinned to their stale value across the retry (#9760).
	 */
	#invalidateProviderCommandConfigs(provider: string): void {
		this.#owner?.invalidateCommandConfigs(provider);
		this.#invalidateLocalProviderCommandConfigs(provider);
		this.#recordMirrorChange({ kind: "invalidateCommands", provider });
	}

	/** Drop only this process's cached results for `provider`'s command-backed values. */
	#invalidateLocalProviderCommandConfigs(provider: string): void {
		invalidateCommandConfig(this.#customProviderApiKeys.get(provider));
		const configs = this.#commandConfigsByProvider.get(provider);
		if (configs) {
			for (const config of configs) invalidateCommandConfig(config);
		}
		const runtimeConfigs = this.#runtimeCommandConfigsByProvider.get(provider);
		if (!runtimeConfigs) return;
		for (const config of runtimeConfigs) invalidateCommandConfig(config);
	}

	#recordRuntimeCommandConfigs(providerName: string, config: ProviderConfigInput): void {
		const target = this.#runtimeCommandConfigsByProvider.get(providerName) ?? new Set<string>();
		this.#collectCommandConfigValues(target, config.apiKey, config.headers);
		for (const modelDef of config.models ?? []) {
			this.#collectCommandConfigValues(target, undefined, modelDef.headers);
		}
		if (target.size > 0) this.#runtimeCommandConfigsByProvider.set(providerName, target);
		else this.#runtimeCommandConfigsByProvider.delete(providerName);
	}

	/** Fold `!command` headers from a live `fetchDynamicModels` payload into the runtime tracker. */
	#recordRuntimeModelHeaderCommands(
		providerName: string,
		models: readonly { headers?: Record<string, string> }[],
	): void {
		if (models.length === 0) return;
		const target = this.#runtimeCommandConfigsByProvider.get(providerName) ?? new Set<string>();
		for (const modelDef of models) {
			this.#collectCommandConfigValues(target, undefined, modelDef.headers);
		}
		if (target.size > 0) this.#runtimeCommandConfigsByProvider.set(providerName, target);
	}

	#reloadStaticModelsForRefresh(options?: ModelRegistryRefreshOptions, providerId?: string): void {
		if (options?.refreshCommandCredentials) {
			if (providerId) this.#invalidateProviderCommandConfigs(providerId);
			else this.#invalidateAllCommandConfigs();
			this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
			return;
		}
		this.#reloadStaticModels();
	}

	#installProviderApiKey(provider: string, keyConfig: string, options?: { fallback?: boolean }): void {
		this.#customProviderApiKeys.set(provider, keyConfig);
		if (!this.#owner) this.authStorage.keys.setConfig(provider, keyConfig, options);
	}

	#invalidateAllCommandConfigs(): void {
		this.#owner?.invalidateCommandConfigs();
		invalidateAllCommandConfigs();
		this.#recordMirrorChange({ kind: "invalidateCommands", provider: undefined });
	}

	/**
	 * Drop this process's cached `!command` results (one provider's, or all) so
	 * the next key or header resolve re-runs them. A mirror registry forwards
	 * this to its {@link ModelRegistryOwner}, whose resolver mints the keys.
	 */
	invalidateCommandConfigs(provider?: string): void {
		if (provider === undefined) this.#invalidateAllCommandConfigs();
		else this.#invalidateProviderCommandConfigs(provider);
	}

	/**
	 * @param authStorage - Auth storage for API key resolution
	 *
	 * Sync constructor — eagerly loads config (including migrations), cache
	 * metadata, and custom models. Bundled providers are enriched selectively
	 * when synchronous callers query them. Production boot paths SHOULD prefer
	 * {@link ModelRegistry.create} so the YAML/JSONC migration step lands off the
	 * event loop's hot path before the first `tryLoad()` runs.
	 */
	constructor(
		readonly authStorage: AuthStorage,
		modelsPath?: string,
		options?: {
			/**
			 * Gateway mode: ignore local `models.yml` entirely (provider overrides,
			 * config API keys, custom models, custom discovery). A broker-backed
			 * gateway serves only bundled + broker-discovered catalog metadata and
			 * must never apply client-side credential or routing overrides.
			 */
			ignoreLocalModelConfig?: boolean;
			/** Settings source for availability and context-window policies. */
			settings?: Settings;
			/** Model discovery cache database. Defaults beside an explicit models config. */
			cacheDbPath?: string;
			fetch?: FetchImpl;
			/**
			 * Make this registry a mirror of `owner` (a worker thread's replica of a
			 * main-thread registry built from its {@link mirrorInputs}). `authStorage`
			 * is shared with the owner: read it, but never install the config-value
			 * resolver, models.yml / runtime API keys, or runtime usage providers into
			 * it — the owner already did. Runtime providers and discovery results come
			 * only from the owner through {@link applyMirrorBatch}: local runtime
			 * registration calls are ignored, and discovery and refresh calls run on
			 * the owner. Command-cache invalidations are forwarded to the owner.
			 */
			owner?: ModelRegistryOwner;
		},
	) {
		this.#ignoreLocalModelConfig = options?.ignoreLocalModelConfig ?? false;
		this.#owner = options?.owner;
		this.#mirrorInputs = {
			modelsPath,
			ignoreLocalModelConfig: this.#ignoreLocalModelConfig,
			cacheDbPath: options?.cacheDbPath,
			settings: options?.settings,
		};
		this.#settings = options?.settings;
		this.#fetch =
			options?.fetch ??
			(isBunTestRuntime()
				? () => Promise.reject(new Error("network disabled in model-registry runtime test"))
				: wrapFetchForExtraCa(fetch));
		this.#modelsConfigFile = ModelsConfigFile.relocate(modelsPath ?? path.join(getAgentDir(), "models.yml"));
		this.#cacheDbPath =
			options?.cacheDbPath ?? (modelsPath ? path.join(path.dirname(modelsPath), "models.db") : undefined);
		if (!this.#owner) {
			this.authStorage.keys.setResolver(resolveConfigValue);
			// Logins join the pool after discovery ran: a new `/login`, or the logins an
			// extension's credential source lends, which list seconds after startup discovery.
			this.#unsubscribeCredentials = this.authStorage.credentials.onGeneration(() =>
				this.#queueAccountCoverageCheck(),
			);
		}
		// Load config and cache-backed layers synchronously in the constructor.
		this.#loadModels();
		if (!hasRuntimeProviderRules()) {
			this.#startupCatalog = {
				descriptor: readComposedCatalogDescriptor(this.#cacheDbPath),
				providers: [...this.#pendingStandardCacheProviders],
				configHash: Bun.hash(
					JSON.stringify(this.#ignoreLocalModelConfig ? false : (this.#publishedModelsLoad?.value ?? null)),
				).toString(36),
				observed: new Map(),
				startedAt: Date.now(),
				nextPriceChange: Number.POSITIVE_INFINITY,
			};
		}
	}

	/**
	 * Construction inputs another thread needs to build an equivalent registry
	 * over the same {@link authStorage} (catalog read from the same disk sources).
	 */
	mirrorInputs(): ModelRegistryMirrorInputs {
		return this.#mirrorInputs;
	}

	/** Database shared by model discovery and request-time thinking capability probes. */
	get modelsDbPath(): string | undefined {
		return this.#cacheDbPath;
	}

	/**
	 * Follow this registry's runtime state from a mirror: `snapshot` reproduces
	 * it now (every live runtime registration plus the discovery layer), and
	 * `listener` then receives each later change batch in order, coalesced per
	 * microtask, until `unsubscribe`.
	 */
	subscribeMirror(listener: (batch: ModelRegistryMirrorBatch) => void): {
		snapshot: ModelRegistryMirrorBatch;
		unsubscribe: () => void;
	} {
		// Mirrors share one last-sent layer, which row deltas are relative to:
		// bring the subscribed ones up to date so this snapshot starts from that layer.
		if (this.#mirrorListeners.size > 0) this.#flushMirror();
		const discovery = this.#discoveryLayer();
		if (this.#mirrorListeners.size === 0) this.#mirroredDiscovery = discovery;
		this.#mirrorListeners.add(listener);
		return {
			snapshot: { seq: this.#mirrorSeq, changes: [...this.#runtimeRegistrations], discovery },
			unsubscribe: () => {
				this.#mirrorListeners.delete(listener);
			},
		};
	}

	/**
	 * Mirror only: apply a batch from the owner's {@link subscribeMirror} — the
	 * snapshot first, then each change batch in order. Changes the mirror
	 * already applied (by sequence number) are skipped.
	 */
	applyMirrorBatch(batch: ModelRegistryMirrorBatch): void {
		if (!this.#owner) throw new Error("applyMirrorBatch: this registry is not a mirror");
		let restoreDiscovery = false;
		for (const change of batch.changes) {
			if (change.seq <= this.#mirrorSeq) continue;
			if (change.kind !== "invalidateProjections" && change.kind !== "invalidateCommands") restoreDiscovery = true;
			try {
				if (change.kind === "register" && this.#hasFullSnapshot) this.#deferMirrorComposition();
				this.#applyMirrorChange(change);
			} catch (error) {
				// The owner hit the same failure applying it; its partial effect is mirrored.
				logger.warn("model registry mirror: owner change failed to apply", {
					change: change.kind,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		this.#mirrorSeq = Math.max(this.#mirrorSeq, batch.seq);
		if (batch.discovery || (restoreDiscovery && this.#mirroredDiscovery)) {
			this.#installDiscoveryLayer(batch.discovery, restoreDiscovery);
		}
	}

	#applyMirrorChange(change: ModelRegistryMirrorChange): void {
		switch (change.kind) {
			case "register":
				this.#registerProvider(change.name, change.config, change.sourceId);
				return;
			case "unregister":
				this.#unregisterProvider(change.name);
				return;
			case "clearSources":
				this.#clearSourceRegistrations(change.sourceIds);
				return;
			case "syncSources":
				this.#syncExtensionSources(change.activeSourceIds);
				return;
			case "reload":
				this.#reloadStaticModels({ force: true });
				return;
			case "invalidateProjections":
				this.#dropComposedCatalog();
				return;
			case "invalidateCommands":
				// Local caches only: forwarding to the owner would echo the invalidation back.
				if (change.provider === undefined) invalidateAllCommandConfigs();
				else this.#invalidateLocalProviderCommandConfigs(change.provider);
				return;
		}
	}

	/**
	 * Run one public runtime-change entry point; only the outermost one is
	 * recorded for mirrors, and only when it completed.
	 */
	#runtimeChange(change: ModelRegistryMirrorChangeInput, apply: () => void): void {
		const outermost = this.#mirrorChangeDepth === 0;
		this.#mirrorChangeDepth++;
		try {
			apply();
		} finally {
			this.#mirrorChangeDepth--;
		}
		if (outermost) this.#recordMirrorChange(change);
	}

	/** Owner only: number `change` and queue it for subscribed mirrors. A mirror's own sequence tracks its owner's. */
	#recordMirrorChange(change: ModelRegistryMirrorChangeInput): void {
		if (this.#owner) return;
		const recorded: ModelRegistryMirrorChange = { ...change, seq: ++this.#mirrorSeq };
		// After the registration ran: a source handoff inside it already dropped the provider's older entries.
		if (recorded.kind === "register") this.#runtimeRegistrations.push(recorded);
		if (this.#mirrorListeners.size === 0) return;
		this.#pendingMirrorChanges.push(recorded);
		this.#scheduleMirrorFlush();
	}

	#scheduleMirrorFlush(): void {
		if (this.#mirrorFlushQueued || this.#mirrorListeners.size === 0) return;
		this.#mirrorFlushQueued = true;
		queueMicrotask(() => this.#flushMirror());
	}

	#flushMirror(): void {
		this.#mirrorFlushQueued = false;
		const changes = this.#pendingMirrorChanges;
		this.#pendingMirrorChanges = [];
		if (this.#mirrorListeners.size === 0) return;
		const current = this.#discoveryLayer();
		const previous = this.#mirroredDiscovery;
		this.#mirroredDiscovery = current;
		const discovery = previous ? diffDiscovery(previous, current, changes) : current;
		if (!discovery && changes.length === 0) return;
		const batch: ModelRegistryMirrorBatch = { seq: this.#mirrorSeq, changes, discovery };
		for (const listener of this.#mirrorListeners) {
			try {
				listener(batch);
			} catch (error) {
				logger.warn("model registry mirror listener failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	#discoveryLayer(): ModelRegistryDiscoverySnapshot {
		return {
			states: [...this.#providerDiscoveryStates.values()],
			catalog: {
				models: this.#runtimeDiscoveredModels,
				authoritativeProviders: [...this.#runtimeAuthoritativeProviders],
				replacedCacheProviders: [...this.#replacedCacheProviders],
				metricRows: this.#catalogMetricRows,
			},
			gatewayProviders: Object.keys(GATEWAY_PROVIDER_APIS).filter(providerId => this.#atGateway(providerId)),
		};
	}

	/** Restore the owner's layer after replay, not the disk/cache layer the replay happened to leave behind. */
	#installDiscoveryLayer(layer: ModelRegistryDiscoveryLayer | undefined, restore: boolean): void {
		const previous = this.#mirroredDiscovery;
		const snapshot = layer && "catalog" in layer ? layer : applyDiscoveryDelta(previous, layer);
		this.#mirroredDiscovery = snapshot;
		this.#startupCatalog = undefined;
		this.#providerDiscoveryStates = new Map(snapshot.states.map(state => [state.provider, state]));
		// A delta without the field keeps the providers installed before (`applyDiscoveryDelta`).
		const gatewayMoved = this.#installGatewayProviders(snapshot.gatewayProviders);
		const catalog = snapshot.catalog;
		if (!restore && catalog === previous?.catalog) {
			if (gatewayMoved) {
				this.#deferMirrorComposition();
			}
			return;
		}
		if (catalog.replacedCacheProviders.length > 0) {
			const replaced = new Set(catalog.replacedCacheProviders);
			for (const provider of replaced) {
				this.#cachedStandardModelsByProvider.delete(provider);
				this.#pendingStandardCacheProviders.delete(provider);
				this.#cachedAuthoritativeProviders.delete(provider);
			}
			this.#cachedDiscoverableModels = this.#cachedDiscoverableModels.filter(model => !replaced.has(model.provider));
		}
		this.#replacedCacheProviders = new Set(catalog.replacedCacheProviders);
		this.#runtimeDiscoveredModels = catalog.models;
		this.#runtimeAuthoritativeProviders = new Set(catalog.authoritativeProviders);
		if (this.#catalogMetricRows !== catalog.metricRows) {
			this.#catalogMetrics = new CatalogMetricsIndex(catalog.metricRows);
			this.#catalogMetricRows = catalog.metricRows;
		}
		this.#deferMirrorComposition();
	}

	/**
	 * Mirror only: adopt the owner's gateway providers. Each provider that joined or left them
	 * loaded its cached slice from the other row (`#resolveStartupModelCacheProviderId`), so that
	 * slice and its authority are forgotten and read again before the catalog recomposes.
	 * Returns whether any provider moved.
	 */
	#installGatewayProviders(providers: readonly string[]): boolean {
		const installed = this.#mirroredGatewayProviders;
		const next = new Set(providers);
		let moved = false;
		for (const providerId of new Set([...installed, ...next])) {
			if (installed.has(providerId) === next.has(providerId)) continue;
			moved = true;
			this.#cachedStandardModelsByProvider.delete(providerId);
			this.#cachedAuthoritativeProviders.delete(providerId);
			if (STARTUP_MODEL_CACHE_PROVIDER_IDS.includes(providerId)) this.#pendingStandardCacheProviders.add(providerId);
			this.#invalidateProviderModelCache(providerId);
		}
		this.#mirroredGatewayProviders = next;
		return moved;
	}

	#deferMirrorComposition(): void {
		const full = this.#hasFullSnapshot || this.#mirrorFullSnapshotPending;
		this.#dropComposedCatalog();
		this.#mirrorFullSnapshotPending = full;
	}

	#fullSnapshotForRead(): Model<Api>[] | undefined {
		if (this.#mirrorFullSnapshotPending) return this.#ensureFullSnapshot();
		return this.#hasFullSnapshot ? this.#models : undefined;
	}

	/**
	 * Reload models from disk (built-in + custom config).
	 */
	async refresh(
		strategy: ModelRefreshStrategy = "online-if-uncached",
		options?: ModelRegistryRefreshOptions,
	): Promise<void> {
		if (this.#owner) return this.#owner.refresh(strategy, options);
		// Credential minting is opt-in. `strategy: "online"` only means "hit the
		// network for catalogs" — the unscoped model hub opens with that strategy
		// as a background reconcile, and must not spawn `!command` helpers.
		this.#reloadStaticModelsForRefresh(options);
		if (!options?.keepSuppressedSelectors) this.#suppressedSelectors.clear();
		if (strategy !== "offline") this.#lastOnlineRefreshAt = Date.now();
		const probes = strategy === "offline" ? undefined : this.#probeEndpointTypes();
		await this.#refreshRuntimeDiscoveries(
			strategy,
			undefined,
			undefined,
			options?.refreshCommandCredentials === true,
		);
		// New detections re-type static overlays; discovered rows re-type at projection.
		if (probes && (await probes)) this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
	}

	/** Fingerprint every probe target without a fresh cached detection. */
	#probeEndpointTypes(): Promise<boolean> {
		this.#endpointProbePass ??= this.#runEndpointProbes().finally(() => {
			this.#endpointProbePass = undefined;
		});
		return this.#endpointProbePass;
	}

	async #runEndpointProbes(): Promise<boolean> {
		const pending: Promise<boolean>[] = [];
		for (const targets of [this.#configEndpointProbes, this.#runtimeEndpointProbes]) {
			for (const [provider, target] of targets) {
				if (this.#isProviderDisabled(provider)) continue;
				if (readEndpointTypeDetection(provider, target.baseUrl, this.#cacheDbPath)) continue;
				pending.push(this.#probeEndpointType(provider, target));
			}
		}
		if (pending.length === 0) return false;
		return (await Promise.all(pending)).includes(true);
	}

	/** Probe one target with discovery's request auth and cache the outcome; resolves whether its type changed. */
	async #probeEndpointType(provider: string, target: EndpointProbeTarget): Promise<boolean> {
		try {
			const headers: Record<string, string> = { ...(await resolveConfigHeaders(target.headers)) };
			const apiKey = await this.getApiKeyForProvider(provider);
			if (isDiscoveryBearerApiKey(apiKey)) headers.Authorization = `Bearer ${apiKey}`;
			const detection = await probeEndpointType(this.#discoveryFetch(provider), target.baseUrl, headers);
			if (!detection) return false;
			writeEndpointTypeDetection(provider, target.baseUrl, detection, this.#cacheDbPath);
			if (detection.type === undefined) return false;
			logger.debug("detected provider endpoint type", {
				provider,
				type: detection.type,
				evidence: detection.evidence,
			});
			return this.#detectedEndpointTypes.get(provider) !== detection.type;
		} catch (error) {
			logger.debug("provider endpoint type probe failed", { provider, error: String(error) });
			return false;
		}
	}

	/**
	 * Read every probe target's cached detection, then re-type the overlays of
	 * those providers; static reloads call this so a mirror learns detections too.
	 */
	#loadDetectedEndpointTypes(): void {
		this.#detectedEndpointTypes.clear();
		for (const targets of [this.#configEndpointProbes, this.#runtimeEndpointProbes]) {
			for (const [provider, target] of targets) {
				const type = readEndpointTypeDetection(provider, target.baseUrl, this.#cacheDbPath)?.type;
				if (type !== undefined) this.#detectedEndpointTypes.set(provider, type);
			}
		}
		this.#customModelOverlays = this.#withDetectedEndpointTypes(
			this.#customModelOverlays,
			this.#configEndpointProbes,
		);
		this.#runtimeModelOverlays = this.#withDetectedEndpointTypes(
			this.#runtimeModelOverlays,
			this.#runtimeEndpointProbes,
		);
	}

	#withDetectedEndpointTypes(
		overlays: CustomModelOverlay[],
		targets: ReadonlyMap<string, EndpointProbeTarget>,
	): CustomModelOverlay[] {
		if (targets.size === 0) return overlays;
		let typed = overlays;
		for (let index = 0; index < overlays.length; index++) {
			const overlay = overlays[index];
			const target = targets.get(overlay.provider);
			if (!target) continue;
			const providerType = resolveProviderEndpointType(
				overlay.provider,
				target.config,
				this.#detectedEndpointTypes.get(overlay.provider),
			);
			if (overlay.providerType === providerType) continue;
			if (typed === overlays) typed = overlays.slice();
			typed[index] = { ...overlay, providerType };
		}
		return typed;
	}

	/**
	 * Hydrate credential-scoped built-in catalogs from their exact cache rows.
	 *
	 * The synchronous constructor cannot resolve credentials, so session startup
	 * awaits this local-only, best-effort pass before validating model selectors.
	 * An omitted scope loads every eligible provider; an empty scope does no work.
	 * Only in-flight reads are shared: a later call must see cache rows written
	 * by other registries or processes even when its auth/config hasn't changed.
	 */
	hydrateCredentialScopedModelCaches(providers?: ReadonlySet<string>): Promise<void> {
		return this.#hydrateCredentialScopedModelCaches(providers);
	}

	/**
	 * Share successful offline cache reads within one launch, re-resolving the
	 * current credential and manager options on every call. Do not retain this
	 * callback for later sessions or explicitly requested refreshes.
	 */
	createStartupModelCacheHydrator(): HydrateStartupModelCaches {
		const launch: StartupModelCacheLaunch = { hits: new Map(), inFlight: new Map() };
		return providers => this.#hydrateCredentialScopedModelCaches(providers, launch);
	}

	async #hydrateCredentialScopedModelCaches(
		providers?: ReadonlySet<string>,
		launch?: StartupModelCacheLaunch,
	): Promise<void> {
		if (providers?.size === 0) return;
		if (this.#owner) {
			const owner = this.#owner;
			return launch
				? logger.time("hydrateCredentialScopedModelCaches", () =>
						owner.hydrateCredentialScopedModelCaches(providers),
					)
				: owner.hydrateCredentialScopedModelCaches(providers);
		}
		const filter = providers && new Set(Array.from(providers, provider => provider.toLowerCase()));
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const configuredDiscoveryProviders = new Set(this.#discoverableProviders.map(p => p.provider));
		const pending = new Set<string>();
		const hydrations = new Set<Promise<void>>();
		// A plain call must not join a launch pass that may skip a model-cache read.
		const inFlight = launch?.inFlight ?? this.#credentialScopedCacheHydrations;
		for (const providerId of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (filter && !filter.has(providerId)) continue;
			if (!isCredentialScopedModelCacheProvider(providerId)) continue;
			if (
				disabledProviders.has(providerId) ||
				configuredDiscoveryProviders.has(providerId) ||
				(providerId !== STENCIL_PROVIDER &&
					(this.#runtimeProviderOverrides.get(providerId)?.transport ??
						this.#providerOverrides.get(providerId)?.transport) === "pi-native")
			) {
				launch?.hits.delete(providerId);
				continue;
			}
			const hydration = inFlight.get(providerId);
			if (hydration) hydrations.add(hydration);
			else pending.add(providerId);
		}
		if (pending.size > 0) {
			const authPoll = this.#pollStartupCacheCredentials();
			const refresh = () =>
				authPoll.then(() =>
					this.#refreshRuntimeDiscoveries("offline", pending, {
						startup: launch && { launch, revision: this.#startupCacheRevision(), hits: [] },
					}),
				);
			const hydration = (launch ? logger.time("hydrateCredentialScopedModelCaches", refresh) : refresh())
				.catch(error => {
					logger.debug("credential-scoped model cache hydration failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				})
				.finally(() => {
					for (const providerId of pending) inFlight.delete(providerId);
				});
			for (const providerId of pending) inFlight.set(providerId, hydration);
			hydrations.add(hydration);
		}
		if (hydrations.size > 0) await Promise.all(hydrations);
	}

	/** `peek` may be skipped for missing keys. Adopt external logins before checking the live pool. */
	#pollStartupCacheCredentials(): Promise<boolean | undefined> {
		return (this.#credentialScopedCacheAuthPoll ??= Promise.resolve()
			.then(() => this.authStorage.credentials.poll())
			.catch(error => {
				logger.debug("External credential poll failed", { error: String(error) });
				return undefined;
			})
			.finally(() => {
				this.#credentialScopedCacheAuthPoll = undefined;
			}));
	}

	/**
	 * Rebuild the catalog after a policy-affecting setting change (e.g.
	 * `extendedContext`). Forces the static reload past the models.yml mtime
	 * gate, then restores runtime-discovered models from the SQLite cache —
	 * offline, a settings flip must never hit the network. Concurrent calls
	 * coalesce onto one rebuild.
	 */
	reapplyModelPolicies(): Promise<void> {
		if (this.#owner) return this.#owner.reapplyModelPolicies();
		this.#policyReapply ??= this.#runPolicyReapply();
		return this.#policyReapply;
	}

	async #runPolicyReapply(): Promise<void> {
		try {
			this.#lastStaticLoadMtime = undefined;
			await this.refresh("offline");
		} finally {
			this.#policyReapply = undefined;
		}
	}

	refreshInBackground(strategy: ModelRefreshStrategy = "online-if-uncached"): void {
		if (this.#owner) {
			this.#owner.refreshInBackground(strategy);
			return;
		}
		this.#startBackgroundRefresh(() => this.refresh(strategy));
	}

	/** Track the local CLI's deferred offline replay together with its normal background refresh. */
	refreshInBackgroundAfterStartup(hydrateOffline: () => Promise<void>): void {
		if (this.#owner) throw new Error("Deferred startup cache hydration belongs to the catalog owner");
		this.#startBackgroundRefresh(() => this.refresh("online-if-uncached"), hydrateOffline);
	}

	/**
	 * Runs `refresh` as the background refresh. Only a startup refresh (`settlesInitial`) settles
	 * `awaitInitialBackgroundRefresh`: the session's one startup refinement waits on it, and a later
	 * pass, such as the endpoint roster's periodic refresh, must not release it into a running session.
	 */
	#startBackgroundRefresh(
		refresh: () => Promise<void>,
		hydrateOffline?: () => Promise<void>,
		settlesInitial = true,
	): void {
		const previousRefresh = this.#backgroundRefresh;
		if (previousRefresh && !hydrateOffline) return;
		// `refresh()` synchronously reloads static config, which can reset startup
		// discovery states. Start it on a microtask so a caller can validate
		// against the hydrated startup catalog right after kicking the refresh off.
		const refreshPromise = (previousRefresh ?? Promise.resolve())
			.then(
				hydrateOffline
					? async () => {
							try {
								await hydrateOffline();
							} catch (error) {
								logger.debug("Deferred startup model cache hydration failed", { error: String(error) });
							}
							await refresh();
						}
					: refresh,
			)
			.catch(error => {
				logger.warn("background model refresh failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				if (this.#backgroundRefresh === refreshPromise) {
					this.#backgroundRefresh = undefined;
					if (settlesInitial) this.#markInitialRefreshSettled();
				}
			});
		this.#backgroundRefresh = refreshPromise;
	}

	/** Whether background discovery started by {@link refreshInBackground} is still running and may add models. */
	isBackgroundRefreshPending(): boolean {
		if (this.#owner) return this.#owner.isBackgroundRefreshPending();
		return this.#backgroundRefresh !== undefined;
	}

	/**
	 * Wait for any in-flight background model discovery to settle.
	 *
	 * Background discovery started by {@link refreshInBackground} is
	 * fire-and-forget; RPC consumers (e.g. `get_available_models`,
	 * `set_model`) and deferred `--model` resolution that read the registry
	 * immediately after session creation can otherwise observe a partial
	 * catalog before discovery-backed providers have populated `#models`.
	 * Awaiting the tracked promise ensures the response reflects every
	 * configured provider once the initial background refresh resolves.
	 *
	 * No-op when no refresh is in flight (`#backgroundRefresh` cleared in the
	 * `finally` of `refreshInBackground` on completion). Resolves immediately
	 * in that case so already-warm sessions are unaffected. Discovery errors
	 * remain swallowed by `refreshInBackground`'s existing `.catch`.
	 */
	async awaitBackgroundRefresh(): Promise<void> {
		if (this.#owner) return this.#owner.awaitBackgroundRefresh();
		if (this.#backgroundRefresh) {
			await this.#backgroundRefresh;
		}
	}

	/**
	 * Catch the catalog up for a view that just read it, rebuilding only when it
	 * is actually stale: waits out an in-flight background refresh, then
	 * re-runs discovery once the last online refresh is older than the
	 * built-in discovery cache TTL (keeping {@link suppressSelector}
	 * cooldowns; providers on a longer TTL replay rows another process
	 * refreshed), or runs an offline {@link refresh} if models.yml
	 * changed on disk since the last load. A registry that never refreshed
	 * online stays offline. Resolves `true` when any of these may have changed
	 * the catalog (the view should re-read it), `false` without any rebuild
	 * when the in-memory catalog is already current. Rejects when the offline
	 * rebuild fails.
	 */
	async refreshIfStale(): Promise<boolean> {
		if (this.#owner) return this.#owner.refreshIfStale();
		let changed = false;
		if (this.#backgroundRefresh) {
			await this.#backgroundRefresh;
			changed = true;
		}
		if (this.#lastOnlineRefreshAt !== undefined && Date.now() - this.#lastOnlineRefreshAt >= DEFAULT_CACHE_TTL_MS) {
			// Providers whose cache is still fresh (another process refreshed them)
			// replay it; only expired ones fetch. Opening a picker lifts no
			// retry-fallback cooldown.
			this.#startBackgroundRefresh(() => this.refresh("online-if-uncached", { keepSuppressedSelectors: true }));
			await this.#backgroundRefresh;
			changed = true;
		}
		if (this.#modelsConfigFile.getMtimeMs() !== this.#lastStaticLoadMtime) {
			await this.refresh("offline");
			changed = true;
		}
		return changed;
	}

	/**
	 * Resolve once the initial background discovery has settled, arming a waiter
	 * even when the refresh has not started yet. In the CLI path
	 * {@link refreshInBackground} runs after the session is constructed
	 * (`main.ts`; interactive mode waits for the first frame), so a consumer
	 * created in the constructor cannot rely on an
	 * in-flight snapshot — it must observe the settle whenever it happens.
	 * Resolves immediately once any background refresh has completed; never
	 * rejects (discovery errors are swallowed by `refreshInBackground`). Stays
	 * pending when no background refresh is ever started (e.g. an embedder that
	 * manages discovery itself), which leaves startup suppression in place.
	 * An optional abort signal releases a waiter when its owning session is
	 * disposed before an embedder starts discovery.
	 */
	awaitInitialBackgroundRefresh(signal?: AbortSignal): Promise<void> {
		if (this.#owner) return this.#owner.awaitInitialBackgroundRefresh(signal);
		if (this.#initialRefreshSettled) return Promise.resolve();
		if (signal?.aborted) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		const settle = () => {
			signal?.removeEventListener("abort", settle);
			this.#initialRefreshWaiters.delete(settle);
			resolve();
		};
		this.#initialRefreshWaiters.add(settle);
		signal?.addEventListener("abort", settle, { once: true });
		// Close the race with a refresh or abort settling between the guards
		// above and listener registration.
		if (this.#initialRefreshSettled || signal?.aborted) settle();
		return promise;
	}

	#markInitialRefreshSettled(): void {
		if (this.#initialRefreshSettled) return;
		this.#initialRefreshSettled = true;
		for (const settle of this.#initialRefreshWaiters) settle();
	}

	async refreshProvider(
		providerId: string,
		strategy: ModelRefreshStrategy = "online",
		options?: ModelRegistryRefreshOptions,
	): Promise<void> {
		if (this.#owner) return this.#owner.refreshProvider(providerId, strategy, options);
		// Hover / auto-refresh uses `"online"` for a live catalog. Only F5 (and
		// other explicit callers) pass refreshCommandCredentials to re-mint
		// `!command` keys and headers for this provider.
		this.#reloadStaticModelsForRefresh(options, providerId);
		for (const selector of this.#suppressedSelectors.keys()) {
			if (selector.startsWith(`${providerId}/`)) {
				this.#suppressedSelectors.delete(selector);
			}
		}
		await this.#refreshRuntimeDiscoveries(
			strategy,
			new Set([providerId]),
			undefined,
			options?.refreshCommandCredentials === true,
		);
		// #reloadStaticModels above may have rebuilt #models from static sources,
		// dropping models previously discovered by OTHER runtime providers (their
		// fetchDynamicModels results live only in #models + the SQLite cache, not
		// in #loadModels' static inputs). Restore them from cache with the default
		// online-if-uncached strategy: no network while their cached row is
		// fresh, so the scoped refresh above stays the only forced fetch.
		const otherRuntimeProviderIds = new Set(
			[...this.#runtimeModelManagers.keys()].filter(runtimeId => runtimeId !== providerId),
		);
		if (otherRuntimeProviderIds.size > 0) {
			await this.#refreshRuntimeDiscoveries("online-if-uncached", otherRuntimeProviderIds);
		}
	}

	/**
	 * Refresh only named discovery providers (built-in managers, configured
	 * `models.yml` providers, or extension `fetchDynamicModels` managers). Unlike
	 * {@link refreshProvider}, this avoids a static reload and leaves unrelated
	 * runtime discovery alone. Unknown ids have no effect.
	 */
	async refreshDiscoverableProviders(
		providerIds: Iterable<string>,
		strategy: ModelRefreshStrategy = "online-if-uncached",
	): Promise<void> {
		if (this.#owner) return this.#owner.refreshDiscoverableProviders([...providerIds], strategy);
		const filter = new Set(providerIds);
		if (filter.size === 0) return;
		await this.#refreshRuntimeDiscoveries(strategy, filter);
	}

	/**
	 * Re-run discovery for providers whose last attempt left them `unavailable`,
	 * so a long-lived session recovers discovered models (Codex rosters, local
	 * servers) after a startup failure instead of serving the bundled catalog
	 * until restart. Views that list models (`^` mentions) call this as they
	 * read the catalog. Single-flight and spaced by
	 * {@link DISCOVERY_RETRY_INTERVAL_MS}; while the initial background refresh
	 * runs it stands in for the retry.
	 *
	 * Returns the pass to wait for before re-reading the catalog, or `undefined`
	 * when none is due. The pass never rejects.
	 */
	retryUnavailableDiscovery(): Promise<void> | undefined {
		if (this.#discoveryRetry) return this.#discoveryRetry;
		const now = Date.now();
		if (now - this.#lastDiscoveryRetryAt < DISCOVERY_RETRY_INTERVAL_MS) return undefined;
		const providers: string[] = [];
		for (const state of this.#providerDiscoveryStates.values()) {
			if (state.status === "unavailable") providers.push(state.provider);
		}
		if (providers.length === 0) return undefined;
		this.#lastDiscoveryRetryAt = now;
		const pass = this.isBackgroundRefreshPending()
			? this.awaitBackgroundRefresh()
			: this.refreshDiscoverableProviders(providers);
		const retry = pass
			.catch(error => {
				logger.debug("model discovery retry failed", {
					providers,
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				this.#discoveryRetry = undefined;
			});
		this.#discoveryRetry = retry;
		return retry;
	}

	/**
	 * True when the provider's models expose context metadata that only appears
	 * after a lazy load — llama.cpp's `meta.n_ctx` once a cold instance spins up
	 * (#3310/#3311), LM Studio's `loaded_context_length` once it JIT-loads the
	 * model on the first inference (#9001). Callers use this to decide whether a
	 * post-first-response refresh is worth a native probe.
	 */
	hasLazyRuntimeMetadata(provider: string): boolean {
		return this.#findLazyRuntimeDiscovery(provider) !== undefined;
	}

	#findLazyRuntimeDiscovery(provider: string): DiscoveryProviderConfig | undefined {
		return this.#discoverableProviders.find(
			providerConfig =>
				providerConfig.provider === provider &&
				(providerConfig.discovery.type === "llama.cpp" || providerConfig.discovery.type === "lm-studio"),
		);
	}

	/**
	 * Refresh dynamic metadata that can appear only after a local model loads.
	 *
	 * llama.cpp exposes `meta.n_ctx` once a lazy-loaded instance is up
	 * (#3310/#3311); LM Studio exposes `loaded_context_length` once it JIT-loads
	 * the model on first inference (#9001). Both are captured only as a snapshot
	 * at discovery time, so re-probe the selected model's native runtime metadata
	 * and patch its context window to what the backend actually serves.
	 */
	async refreshSelectedModelMetadata(model: Model<Api>): Promise<Model<Api>> {
		const discoveryConfig = this.#findLazyRuntimeDiscovery(model.provider);
		if (!discoveryConfig) {
			return model;
		}
		this.#ensureFullSnapshot();
		const headers = await this.resolveModelHeaders(model);
		const { resolveHeaders: _resolveHeaders, ...plainModel } = model;
		const requestModel = { ...plainModel, headers };
		const runtimeMetadata =
			discoveryConfig.discovery.type === "lm-studio"
				? await discoverLmStudioModelRuntimeMetadata(
						requestModel,
						this.#nonResolvingDiscoveryContext(model.provider),
						discoveryConfig.discovery.timeoutMs,
					)
				: await discoverLlamaCppModelRuntimeMetadata(
						requestModel,
						this.#nonResolvingDiscoveryContext(model.provider),
						discoveryConfig.discovery.timeoutMs,
					);
		if (runtimeMetadata === undefined) {
			return this.find(model.provider, model.id) ?? model;
		}
		const { contextWindow, maxTokens, input } = runtimeMetadata;
		const current = this.find(model.provider, model.id) ?? model;
		const override = this.#resolveLiveModelOverride(current);
		const customModel = this.#resolveLiveCustomModelOverlay(current);
		const patch: ModelPatch = {};
		if (
			contextWindow !== undefined &&
			override?.contextWindow === undefined &&
			customModel?.contextWindow === undefined &&
			current.contextWindow !== contextWindow
		) {
			patch.contextWindow = contextWindow;
		}
		const effectiveContextWindow =
			override?.contextWindow ??
			customModel?.contextWindow ??
			patch.contextWindow ??
			current.contextWindow ??
			contextWindow;
		if (maxTokens !== undefined && effectiveContextWindow !== undefined) {
			const effectiveMaxTokens = Math.min(maxTokens, effectiveContextWindow);
			if (
				override?.maxTokens === undefined &&
				customModel?.maxTokens === undefined &&
				current.maxTokens !== effectiveMaxTokens
			) {
				patch.maxTokens = effectiveMaxTokens;
			}
		}
		if (
			input !== undefined &&
			override?.input === undefined &&
			customModel?.input === undefined &&
			(current.input.length !== input.length || current.input.some((value, index) => value !== input[index]))
		) {
			patch.input = input;
		}
		if (patch.contextWindow === undefined && patch.maxTokens === undefined && patch.input === undefined) {
			return current;
		}
		const unprojected = resolveProviderModelReference(current.provider, current.id, this.#unprojectedModels);
		if (unprojected) {
			const patchedBase = applyModelPatch(unprojected, patch, "merge");
			this.#unprojectedModels = this.#unprojectedModels.map(candidate =>
				candidate.provider === unprojected.provider && candidate.id === unprojected.id ? patchedBase : candidate,
			);
			// Later refreshes rebuild from the base snapshot; carry the patch there too.
			const base = resolveProviderModelReference(current.provider, current.id, this.#baseModels);
			if (base) {
				const patchedResolved = applyModelPatch(base, patch, "merge");
				this.#baseModels = this.#baseModels.map(candidate =>
					candidate.provider === base.provider && candidate.id === base.id ? patchedResolved : candidate,
				);
			}
			this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
			return resolveProviderModelReference(current.provider, current.id, this.#models) ?? patchedBase;
		}
		const patched = applyModelPatch(current, patch, "merge");
		this.#models = this.#models.map(candidate =>
			candidate.provider === current.provider && candidate.id === current.id ? patched : candidate,
		);
		return patched;
	}

	/**
	 * Discover models for providers registered at runtime via `fetchDynamicModels`
	 * (extension providers). Merges the discovered catalog into the existing model
	 * set without reloading static models, so dynamically-discovered models from
	 * other providers are preserved. No-op when no runtime providers are registered.
	 *
	 * Drives the same SQLite model cache as built-in providers, so under the default
	 * `online-if-uncached` strategy a fresh authoritative roster is reused for the
	 * cache TTL (2 h); a non-authoritative one is retried after five minutes.
	 */
	async refreshRuntimeProviders(strategy: ModelRefreshStrategy = "online-if-uncached"): Promise<void> {
		if (this.#owner) return this.#owner.refreshRuntimeProviders(strategy);
		if (this.#runtimeModelManagers.size === 0) {
			return;
		}
		await this.#refreshRuntimeDiscoveries(strategy, new Set(this.#runtimeModelManagers.keys()));
	}

	#reloadStaticModels(options?: { force?: boolean; preserveRuntimeDiscovery?: boolean }): void {
		const currentMtime = this.#modelsConfigFile.getMtimeMs();
		const staticConfigUnchanged = currentMtime === this.#lastStaticLoadMtime;
		if (!options?.force && staticConfigUnchanged) {
			// The loaded inputs still hold, but whole-catalog modifiers read live OAuth
			// credentials (a login since the last composition, a rotated account).
			// Recompose lazily so the next lookup reruns them, as a reload would.
			if (this.#runtimeModelModifiers.size > 0) {
				this.#dropComposedCatalog();
				this.#recordMirrorChange({ kind: "invalidateProjections" });
			}
			return;
		}
		// Inside a runtime-change entry point the mirror replays the reload with the change itself.
		if (this.#mirrorChangeDepth === 0) this.#recordMirrorChange({ kind: "reload" });
		// A reload can move a provider to another endpoint, key reference or gateway, or change the
		// environment its eligibility reads (`#supersedeMovedOwners`).
		const owners = new Map<string, DiscoveryOwner>(
			[...new Set([...Object.keys(ENDPOINT_ROSTER_PROVIDER_IDS), ...Object.keys(GATEWAY_PROVIDER_APIS)])].map(
				providerId => [providerId, this.#discoveryOwner(providerId)],
			),
		);
		let preservedRuntimeState:
			| {
					models: Model<Api>[];
					authoritativeProviders: Set<string>;
					discoveryStates: Map<string, ProviderDiscoveryState>;
					runtimeProviderIds: Set<string>;
					configuredProviders: Map<string, DiscoveryProviderConfig>;
					providerOverrides: Map<string, ProviderOverride>;
					modelOverrides: Map<string, Map<string, ModelOverride>>;
					keylessProviders: Set<string>;
			  }
			| undefined;
		if (options?.preserveRuntimeDiscovery) {
			preservedRuntimeState = {
				models: this.#runtimeDiscoveredModels,
				authoritativeProviders: new Set(this.#runtimeAuthoritativeProviders),
				discoveryStates: new Map(this.#providerDiscoveryStates),
				runtimeProviderIds: new Set(this.#runtimeModelManagers.keys()),
				configuredProviders: new Map(this.#discoverableProviders.map(config => [config.provider, config])),
				providerOverrides: new Map(this.#providerOverrides),
				modelOverrides: new Map(this.#modelOverrides),
				keylessProviders: new Set(this.#keylessProviders),
			};
		}
		this.#modelsConfigFile.invalidate();
		this.#customProviderApiKeys.clear();
		this.#keylessProviders.clear();
		this.#discoverableProviders = [];
		// Drop config-sourced apiKeys from AuthStorage before reload; entries
		// removed from models.yml must actually disappear from the resolver, not
		// linger from the previous parse. The post-load setters below repopulate.
		if (!this.#owner) this.authStorage.keys.clearConfig();
		// Restore runtime API keys before #loadModels — survives because
		// #loadModels only calls .set() on #customProviderApiKeys, never reassigns it.
		for (const [provider, { keyConfig, fallback }] of this.#runtimeProviderApiKeys) {
			this.#installProviderApiKey(provider, keyConfig, { fallback });
		}
		this.#providerOverrides.clear();
		this.#modelOverrides.clear();
		this.#configError = undefined;
		this.#providerDiscoveryStates.clear();
		this.#loadModels();
		if (!preservedRuntimeState) {
			this.#supersedeMovedOwners(owners);
			return;
		}

		const preservedProviderIds = preservedRuntimeState.runtimeProviderIds;
		const candidateProviderIds = new Set(preservedRuntimeState.models.map(model => model.provider));
		for (const providerId of preservedRuntimeState.authoritativeProviders) candidateProviderIds.add(providerId);
		for (const providerId of preservedRuntimeState.discoveryStates.keys()) candidateProviderIds.add(providerId);
		if (staticConfigUnchanged) {
			for (const providerId of candidateProviderIds) preservedProviderIds.add(providerId);
		} else {
			const configuredProviders = new Map(this.#discoverableProviders.map(config => [config.provider, config]));
			const startupProviderIds = new Set(STARTUP_MODEL_CACHE_PROVIDER_IDS);
			for (const providerId of candidateProviderIds) {
				const previousConfig = preservedRuntimeState.configuredProviders.get(providerId);
				const currentConfig = configuredProviders.get(providerId);
				const providerSettingsUnchanged =
					Bun.deepEquals(
						preservedRuntimeState.providerOverrides.get(providerId),
						this.#providerOverrides.get(providerId),
					) &&
					Bun.deepEquals(
						preservedRuntimeState.modelOverrides.get(providerId),
						this.#modelOverrides.get(providerId),
					) &&
					preservedRuntimeState.keylessProviders.has(providerId) === this.#keylessProviders.has(providerId);
				const discoveryIdentityUnchanged =
					(previousConfig !== undefined &&
						currentConfig !== undefined &&
						Bun.deepEquals(previousConfig, currentConfig)) ||
					(previousConfig === undefined && currentConfig === undefined && startupProviderIds.has(providerId));
				if (providerSettingsUnchanged && discoveryIdentityUnchanged) {
					preservedProviderIds.add(providerId);
				}
			}
		}
		this.#runtimeDiscoveredModels = preservedRuntimeState.models.filter(model =>
			preservedProviderIds.has(model.provider),
		);
		this.#runtimeAuthoritativeProviders = new Set(
			[...preservedRuntimeState.authoritativeProviders].filter(providerId => preservedProviderIds.has(providerId)),
		);
		for (const [providerId, state] of preservedRuntimeState.discoveryStates) {
			if (preservedProviderIds.has(providerId)) this.#providerDiscoveryStates.set(providerId, state);
		}
		this.#supersedeMovedOwners(owners);
	}

	/**
	 * After a static load: each provider whose roster owner changed (another endpoint, key reference
	 * or gateway) moves to a new discovery generation, so a pass still running for the old owner asks,
	 * writes and lands nothing, and forgets the roster it held, the preserved one included, so the new
	 * owner's row is read. A session already running keeps the route its model was picked with.
	 */
	#supersedeMovedOwners(before: ReadonlyMap<string, DiscoveryOwner>): void {
		for (const [providerId, owner] of before) {
			if (this.#supersedeMovedDiscovery(providerId, owner)) this.#dropDiscoveredRoster(providerId);
		}
		this.#abortMovedConfiguredPasses();
		this.#resumeEndpointRosterRefresh();
	}

	/**
	 * Get any error from loading custom models config (undefined if no error).
	 */
	getError(): ConfigError | undefined {
		return this.#configError;
	}

	/**
	 * Drain non-fatal diagnostics: models.yml key problems (once per key path)
	 * and discovery failures of env-redirected built-in providers (once per
	 * distinct error).
	 */
	drainConfigWarnings(): string[] {
		const warnings = this.#configWarnings;
		this.#configWarnings = [];
		return warnings;
	}

	#publishModelsFileWarnings(result: LoadResult<ModelsConfig>): void {
		// The same cached load is what every registry in the process reads.
		// Publish when that object changes, and replace the findings copied
		// from the previous one: `omp models refresh` force-reparses before
		// anything drains #configWarnings, and a second registry must still
		// see the modality warning the first one already published.
		if (result === this.#publishedModelsLoad) return;
		this.#publishedModelsLoad = result;
		if (this.#publishedModelsFileWarnings.length > 0) {
			const published = new Set(this.#publishedModelsFileWarnings);
			this.#configWarnings = this.#configWarnings.filter(warning => !published.has(warning));
			this.#publishedModelsFileWarnings = [];
		}
		if (result.status !== "ok") return;
		const prefix = `${this.#modelsConfigFile.path()}: `;
		for (const warning of result.warnings) {
			const message = `${prefix}${warning}`;
			this.#publishedModelsFileWarnings.push(message);
			this.#configWarnings.push(message);
		}
	}

	#loadModels() {
		this.#resetStaticComposition();
		// Load custom config first (to know which providers to override).
		const {
			models: customModels = [],
			overrides = new Map(),
			modelOverrides = new Map(),
			keylessProviders = new Set<string>(),
			discoverableProviders = [],
			configuredProviders = new Set<string>(),
			error: configError,
		} = logger.time("modelRegistry:loadCustomModels", () => this.#loadCustomModels());
		this.#configError = configError;
		this.#keylessProviders = keylessProviders;
		this.#discoverableProviders = discoverableProviders;
		this.#customModelOverlays = customModels;
		// Cold startup can select bundled rows before Stencil discovery runs.
		const stencilOrigin = stencilCloudOriginOverride();
		const stencilOverride = overrides.get(STENCIL_PROVIDER);
		if (stencilOrigin && !stencilOverride?.baseUrl) {
			overrides.set(STENCIL_PROVIDER, { ...stencilOverride, baseUrl: stencilOrigin, baseUrlApis: undefined });
		}
		this.#providerOverrides = this.#internProviderOverrides(overrides);
		this.#modelOverrides = modelOverrides;
		this.#foundryBaseUrl = this.#readFoundryBaseUrl();

		this.#addImplicitDiscoverableProviders(configuredProviders);
		const configuredDiscoveryProviders = new Set(
			this.#activeConfiguredDiscoveries().map(provider => provider.provider),
		);
		this.#pendingStandardCacheProviders = new Set(
			STARTUP_MODEL_CACHE_PROVIDER_IDS.filter(
				providerId =>
					!configuredDiscoveryProviders.has(providerId) && !isCredentialScopedModelCacheProvider(providerId),
			),
		);
		this.#cachedDiscoverableModels = logger.time("modelRegistry:loadDiscoverableModels", () =>
			this.#applyHardcodedModelPolicies(this.#loadCachedDiscoverableModels()),
		);
		this.#loadDetectedEndpointTypes();
		this.#lastStaticLoadMtime = this.#modelsConfigFile.getMtimeMs();
		this.#syncLiteLLMUsage();
	}

	/**
	 * Swap each loaded provider override that reads the same as the previous
	 * load's for that object: rows built under an override are memoized on its
	 * identity, and a reload that left the entry alone must not rebuild them.
	 */
	#internProviderOverrides(overrides: Map<string, ProviderOverride>): Map<string, ProviderOverride> {
		for (const [provider, override] of overrides) {
			const previous = this.#loadedProviderOverrides.get(provider);
			if (previous !== undefined && Bun.deepEquals(previous, override, true)) overrides.set(provider, previous);
		}
		this.#loadedProviderOverrides = new Map(overrides);
		return overrides;
	}

	/**
	 * Register LiteLLM budget usage for `litellm` and every `discovery.type: litellm`
	 * provider not in `disabledProviders`. A mirror's owner already did this.
	 */
	#syncLiteLLMUsage(): void {
		if (this.#owner) return;
		const disabled = getDisabledProviderIdsFromSettings(this.#settings);
		const providers = new Map<string, UsageProvider>();
		for (const provider of [
			"litellm",
			...this.#discoverableProviders.filter(c => c.discovery.type === "litellm").map(c => c.provider),
		]) {
			if (!disabled.has(provider)) providers.set(provider, litellmUsageProvider);
		}
		this.authStorage.usage.replaceConfiguredProviders(providers);
	}

	/** Discard the composed catalog and its lookup memos; the next reader recomposes from the loaded inputs. */
	#dropComposedCatalog(): void {
		this.#mirrorFullSnapshotPending = false;
		this.#knownProviderNames = undefined;
		this.#staticProjection = undefined;
		this.#models = [];
		this.#unprojectedModels = [];
		this.#baseModels = [];
		this.#hasFullSnapshot = false;
		this.#internedStaticModels.clear();
		this.#providerLookupSnapshots.clear();
	}

	#resetStaticComposition(): void {
		this.#startupCatalog = undefined;
		this.#dropComposedCatalog();
		this.#cachedStandardModelsByProvider.clear();
		this.#pendingStandardCacheProviders.clear();
		this.#cachedAuthoritativeProviders.clear();
		this.#replacedCacheProviders.clear();
		this.#runtimeDiscoveredModels = [];
		this.#runtimeAuthoritativeProviders.clear();
		this.#commandConfigsByProvider.clear();
		this.#startupCacheResetEpoch++;
	}

	#knownStaticProviders(): readonly string[] {
		if (this.#knownProviderNames) return this.#knownProviderNames;
		const providers = new Set<string>(getBundledProviders());
		for (const provider of this.#pendingStandardCacheProviders) providers.add(provider);
		for (const provider of this.#cachedStandardModelsByProvider.keys()) providers.add(provider);
		for (const model of this.#cachedDiscoverableModels) providers.add(model.provider);
		for (const model of this.#runtimeDiscoveredModels) providers.add(model.provider);
		for (const model of this.#customModelOverlays) providers.add(model.provider);
		for (const model of this.#runtimeModelOverlays) providers.add(model.provider);
		this.#knownProviderNames = [...providers];
		return this.#knownProviderNames;
	}

	#internStaticModels(models: Model<Api>[]): Model<Api>[] {
		return models.map(model => {
			const key = `${model.provider}\u0000${model.id}`;
			const interned = this.#internedStaticModels.get(key);
			if (interned) return interned;
			this.#internedStaticModels.set(key, model);
			return model;
		});
	}

	#invalidateProviderModelCache(providerName: string): void {
		this.#knownProviderNames = undefined;
		if (this.#staticProjection?.providers?.has(providerName) !== false) this.#staticProjection = undefined;
		const prefix = `${providerName}\u0000`;
		for (const key of this.#internedStaticModels.keys()) {
			if (key.startsWith(prefix)) {
				this.#internedStaticModels.delete(key);
			}
		}
		this.#providerLookupSnapshots.delete(providerName);
	}

	/** A modifier runs only for a provider holding OAuth credentials; without one it cannot touch the catalog. */
	#modelModifierCanApply(): boolean {
		for (const providerName of this.#runtimeModelModifiers.keys()) {
			if (this.authStorage.credentials.getOAuth(providerName)) return true;
		}
		return false;
	}

	/**
	 * Re-apply the credential-aware projections registered by extension providers.
	 *
	 * Runtime overlays hold the pre-projection definitions, so the registry keeps
	 * those definitions separate from `#models` and reruns the ordered hooks after
	 * every catalog rebuild. Otherwise an offline refresh silently restores the
	 * provider's placeholder catalog.
	 *
	 * A throwing hook falls back to the catalog produced by earlier hooks instead
	 * of failing the whole composition; one bad extension must not empty the
	 * registry. The failure is logged (deduped per provider) so it is not silent.
	 * Each hook receives a deep clone because the public contract permits
	 * mutation of both the array and its model records before returning, and the
	 * rows it returns for its own provider are re-materialized through
	 * `buildModel` so the registry keeps its "every model is built" invariant;
	 * a built row it hands back keeps its window, output, input and price.
	 */
	#applyRuntimeModelModifiers(models: Model<Api>[]): Model<Api>[] {
		if (this.#runtimeModelModifiers.size === 0) return models;
		let projected = models;
		for (const [providerName, modifyModels] of this.#runtimeModelModifiers) {
			const credential = this.authStorage.credentials.getOAuth(providerName);
			if (!credential) continue;
			try {
				// Clone mutable catalog data, retaining resolver functions as opaque
				// capabilities. Hooks can then rename models without losing their
				// request-time credentials or resolving them during catalog reads.
				const snapshot: Model<Api>[] = structuredClone(
					projected.map(({ resolveHeaders: _resolveHeaders, ...model }) => model),
				);
				for (let index = 0; index < snapshot.length; index++) {
					if (projected[index].resolveHeaders) snapshot[index].resolveHeaders = projected[index].resolveHeaders;
					// `structuredClone` drops the symbol-keyed record of a cap the row's window lowered.
					keepOutputCap(projected[index], snapshot[index]);
				}
				// A hook owns its provider's rows and may synthesize them outright
				// (a credential-scoped catalog replacing the registered bootstrap)
				// or respell the ones it was handed. Extensions author `ModelSpec`s
				// — `identity`, `compat`, `thinking` and the rest of the resolved
				// surface are `Omit`ted from that type and only `buildModel`
				// produces them — so those rows are rebuilt rather than trusted:
				// otherwise the registry serves half-built models whose first
				// reader crashes, or an identity left over from a different id.
				// Rows of other providers pass through untouched; rebuilding a
				// full catalog on every projection costs more than it can fix.
				projected = modifyModels(snapshot, credential).map(model => {
					const withHeaders =
						model.resolveHeaders && model.headers
							? {
									...model,
									headers: undefined,
									resolveHeaders: createConfigHeaderResolver([model.resolveHeaders, model.headers]),
								}
							: model;
					if (withHeaders.provider !== providerName) return withHeaders as Model<Api>;
					// `identity` exists only on built rows. Without it the hook
					// authored a spec, where `compat` already is the sparse
					// override `toModelSpec` would drop while reading the absent
					// `compatConfig`; built rows keep resolving from that field
					// instead of feeding the resolved view back in as an override.
					if (withHeaders.identity === undefined) return buildModel(withHeaders as ModelSpec<Api>);
					// A built row keeps the window, output, input and price it carries: the configured
					// overrides it was handed with, or the hook's own. The catalog's corrections do not
					// come back over them, and its output cap stops at its window.
					return rebuildKeepingCapacity(withHeaders as Model<Api>, toModelSpec(withHeaders as Model<Api>));
				});
			} catch (error) {
				this.#warnModelModifierFailure(providerName, error instanceof Error ? error.message : String(error));
			}
		}
		return projected;
	}

	/**
	 * Dedup key is separate from `#lastDiscoveryWarnings` so a repeated modifier
	 * failure cannot mask a subsequent discovery failure for the same provider.
	 */
	#warnModelModifierFailure(provider: string, error: string): void {
		if (this.#lastModelModifierWarnings.get(provider) === error) return;
		this.#lastModelModifierWarnings.set(provider, error);
		logger.warn("extension model projection failed; serving unprojected catalog", { provider, error });
	}

	/** Built-in and cached models, before runtime discoveries and every projection. */
	#composeCachedBaseModels(providerFilter?: ReadonlySet<string>): Model<Api>[] {
		const startup = providerFilter ? undefined : this.#startupCatalog;
		const standard =
			(startup && this.#startupStandardBase(startup, false)) ?? this.#composeStandardBase(providerFilter);
		return this.#mergeResolvedModels(standard, selectProviderModels(this.#cachedDiscoverableModels, providerFilter));
	}

	#composeStandardBase(providerFilter?: ReadonlySet<string>): Model<Api>[] {
		const cachedStandardModels = this.#getCachedStandardModels(providerFilter);
		let bundled = this.#applyHardcodedModelPolicies(this.#loadBuiltInModels(this.#providerOverrides, providerFilter));
		if (this.#cachedAuthoritativeProviders.size > 0) {
			bundled = dropProviderModels(
				bundled,
				this.#dropsUnlistedChatRows(this.#cachedAuthoritativeProviders),
				"roster",
			);
		}
		return this.#mergeResolvedModels(bundled, cachedStandardModels);
	}

	/**
	 * Keep lazy, provider-only lookups cheap. The constructor reads the descriptor;
	 * the first full reader validates it and consumes the blob. All later runtime
	 * projections/refreshes use the ordinary layers, not a saved final getAll().
	 */
	#startupStandardBase(startup: StartupCatalog, hitOnly: boolean): Model<Api>[] | undefined {
		try {
			if (hasRuntimeProviderRules() || this.#runtimeRegistrations.length) return undefined;
			using _connection = retainModelCacheConnection(this.#cacheDbPath);
			const namespaces = startup.providers.map(provider => this.#resolveStartupModelCacheProviderId(provider));
			const now = Date.now();
			const sources = staticCatalogSources(
				namespaces.concat(
					this.#discoverableProviders.map(config => this.#configuredDiscoveryCacheProviderId(config)),
				),
				STANDARD_MODEL_CACHE_TTL_MS,
				now,
				this.#cacheDbPath,
			);
			if (!sources) return undefined;
			const policyInputs = this.#staticPolicyKey();
			const disabled = getDisabledProviderIdsFromSettings(this.#settings);
			const auth = startup.providers.map((provider, index) =>
				this.#startupDiscoveryHasKey(provider, sources.members.has(namespaces[index]), disabled),
			);
			const inputs = [
				"base-v1",
				sources.identity,
				`bundle-${getBundledCatalogHash()}`,
				`config-${startup.configHash}`,
				`settings-${Bun.hash(policyInputs).toString(36)}`,
				`providers-${Bun.hash(JSON.stringify([startup.providers, auth])).toString(36)}`,
			].join("/");
			const observedMatch = () => {
				if (
					this.#startupCatalog !== startup ||
					(startup.policyInputs !== undefined && startup.policyInputs !== policyInputs)
				)
					return false;
				for (let index = 0; index < namespaces.length; index++) {
					const observed = startup.observed.get(startup.providers[index]);
					if (observed === undefined) continue;
					if (observed !== `${namespaces[index]}:${sources.members.get(namespaces[index])}:${auth[index]}`)
						return false;
				}
				return true;
			};
			const descriptor = startup.descriptor;
			if (
				descriptor?.inputs === inputs &&
				descriptor.created_at <= now &&
				now < descriptor.expires_at &&
				observedMatch()
			) {
				const payload = readComposedCatalog(inputs, now, this.#cacheDbPath);
				if (payload) {
					const stored = decodeStaticBase(payload);
					if (stored)
						return this.#restoreStandardBase(
							stored,
							startup.providers,
							namespaces,
							sources.updatedAt,
							observedMatch,
						);
				}
			}
			if (hitOnly) return undefined;
			const rows = this.#composeStandardBase();
			// Scoped readers may have observed older payloads. Never publish a mixed
			// snapshot as if it came from the metadata we just read.
			if (observedMatch()) this.#storeStandardBase(rows, startup, inputs);
			return rows;
		} finally {
			if (!hitOnly) this.#startupCatalog = undefined;
		}
	}

	#staticPolicyKey(): string {
		const { extendedContext, compactionPoints } = this.#hardcodedPolicyInputs();
		return JSON.stringify([
			extendedContext,
			compactionPoints,
			[...getDisabledProviderIdsFromSettings(this.#settings)].sort(),
		]);
	}

	#storeStandardBase(rows: Model<Api>[], startup: StartupCatalog, inputs: string): void {
		// Never serialize transport-bearing/configured providers. An arbitrary header,
		// request metadata field or custom base URL can contain credentials.
		const live = new Set([...this.#providerOverrides.keys(), ...this.#modelOverrides.keys()]);
		let expires = startup.nextPriceChange;
		const inspect = (row: Model<Api>) => {
			if (row.headers || row.resolveHeaders) live.add(row.provider);
			expires = Math.min(expires, nextBuildPriceChange(row.cost, startup.startedAt));
		};
		for (const row of rows) inspect(row);
		for (const models of this.#cachedStandardModelsByProvider.values()) for (const row of models) inspect(row);
		if (expires <= Date.now()) return;
		const cache = [...this.#cachedStandardModelsByProvider].filter(([provider]) => !live.has(provider));
		const tiers = new Map<Model<Api>, ContextWindowTiers>();
		const caps = new Map<Model<Api>, OutputCapRecord>();
		const recordPolicy = (model: Model<Api>) => {
			const pair = this.#policyWindowTiers.get(model);
			if (pair) tiers.set(model, pair);
			const cap = outputCapRecord(model);
			if (cap) caps.set(model, cap);
		};
		for (const [, models] of cache) for (const model of models) recordPolicy(model);
		const stored: StoredStaticBase = {
			cache,
			rows: rows.map(model => {
				if (live.has(model.provider)) return model.provider;
				recordPolicy(model);
				return model;
			}),
			tiers: [...tiers],
			caps: [...caps],
			authoritative: [...this.#cachedAuthoritativeProviders].filter(provider => !live.has(provider)),
			states: startup.providers.flatMap(provider => {
				const state = this.#providerDiscoveryStates.get(provider);
				return !live.has(provider) && state ? [state] : [];
			}),
		};
		try {
			writeComposedCatalog(
				inputs,
				startup.startedAt,
				expires,
				serialize(stored, { binaryType: "nodebuffer" }),
				this.#cacheDbPath,
			);
		} catch {
			// A model supplied by an embedder may not be structured-cloneable.
		}
	}

	#restoreStandardBase(
		stored: StoredStaticBase,
		providers: string[],
		namespaces: string[],
		updatedAt: Map<string, number>,
		observedMatch: () => boolean,
	): Model<Api>[] {
		const live = new Set([...this.#providerOverrides.keys(), ...this.#modelOverrides.keys()]);
		for (const row of stored.rows) if (typeof row === "string") live.add(row);
		const byProvider = new Map<string, Model<Api>[]>();
		for (const model of this.#composeStandardBase(live)) {
			const group = byProvider.get(model.provider);
			if (group) group.push(model);
			else byProvider.set(model.provider, [model]);
		}
		if (!observedMatch()) return this.#composeStandardBase();
		const offsets = new Map<string, number>();
		const base: Model<Api>[] = [];
		for (const row of stored.rows) {
			if (typeof row !== "string") {
				base.push(row);
				continue;
			}
			const offset = offsets.get(row) ?? 0;
			const model = byProvider.get(row)?.[offset];
			if (!model) return this.#composeStandardBase();
			base.push(model);
			offsets.set(row, offset + 1);
		}
		for (const [provider, group] of byProvider) {
			if (group.length !== offsets.get(provider)) return this.#composeStandardBase();
		}
		this.#knownProviderNames = undefined;
		for (const [provider, models] of stored.cache) this.#cachedStandardModelsByProvider.set(provider, models);
		for (const provider of providers) this.#pendingStandardCacheProviders.delete(provider);
		for (const provider of stored.authoritative) this.#cachedAuthoritativeProviders.add(provider);
		for (const [model, tiers] of stored.tiers) this.#policyWindowTiers.set(model, tiers);
		for (const [model, record] of stored.caps) restoreOutputCapRecord(model, record);
		for (const state of stored.states) {
			if (state.fetchedAt !== undefined)
				state.fetchedAt = updatedAt.get(namespaces[providers.indexOf(state.provider)]);
			this.#providerDiscoveryStates.set(state.provider, state);
		}
		return base;
	}

	/** The `#baseModels` stage: cached base models plus runtime discoveries. */
	#composeBaseModels(providerFilter?: ReadonlySet<string>, prewarmedStandard?: Model<Api>[]): Model<Api>[] {
		let resolvedDefaults = prewarmedStandard
			? this.#mergeResolvedModels(prewarmedStandard, this.#cachedDiscoverableModels)
			: this.#composeCachedBaseModels(providerFilter);
		if (this.#runtimeAuthoritativeProviders.size > 0) {
			resolvedDefaults = dropProviderModels(
				resolvedDefaults,
				this.#dropsUnlistedChatRows(this.#runtimeAuthoritativeProviders),
				"roster",
			);
		}
		return this.#mergeResolvedModels(
			resolvedDefaults,
			selectProviderModels(this.#runtimeDiscoveredModels, providerFilter),
		);
	}

	/**
	 * Entries a discovered model inherits headers and transport from: cached
	 * base models with custom overlays, without earlier discoveries or override
	 * projections. Referencing a projected or previously discovered row would
	 * nest its header resolver one level deeper on every refresh.
	 */
	#composeDiscoveryReferencePools(providerFilter: ReadonlySet<string>): Map<string, Model<Api>[]> {
		const rows = this.#mergeCustomModels(
			this.#mergeCustomModels(
				this.#composeCachedBaseModels(providerFilter),
				selectProviderModels(this.#customModelOverlays, providerFilter),
			),
			selectProviderModels(this.#runtimeModelOverlays, providerFilter),
		);
		return groupModelCandidates(rows, "provider");
	}

	/** Applies custom overlays and every override projection to a `#baseModels` stage. */
	#projectBaseModels(baseModels: Model<Api>[], providerFilter?: ReadonlySet<string>): Model<Api>[] {
		const withConfigModels = this.#mergeCustomModels(
			baseModels,
			selectProviderModels(this.#customModelOverlays, providerFilter),
		);
		const combined = this.#mergeCustomModels(
			withConfigModels,
			selectProviderModels(this.#runtimeModelOverlays, providerFilter),
		);
		const withModelOverrides = this.#applyModelOverrides(collapseBuiltVariants(combined), this.#modelOverrides);
		const withProviderBedrock = this.#applyProviderBedrockOverrides(withModelOverrides);
		return this.#applyDiscoveryPolicies(this.#applyRuntimeProviderOverrides(withProviderBedrock));
	}

	#staticProjectionFor(providers: Set<string> | undefined): Model<Api>[] {
		// Singleton lookups have their own provider snapshots. Don't evict the hot
		// multi-provider projection just because find() visited another provider.
		if (providers && providers.size <= 1) {
			return this.#projectBaseModels(this.#composeBaseModels(providers), providers);
		}
		const now = Date.now();
		const rulesRevision = cascadeRulesRevision();
		const policyKey = this.#staticPolicyKey();
		const snapshot = this.#staticProjection;
		if (
			snapshot &&
			now < snapshot.validUntil &&
			policyKey === snapshot.policyKey &&
			rulesRevision === snapshot.rulesRevision &&
			collapsedVariantAliasRevision() === snapshot.aliasRevision &&
			(snapshot.providers === providers ||
				(providers && snapshot.providers && sameMembers(providers, snapshot.providers)))
		) {
			return snapshot.models;
		}
		const base = this.#composeBaseModels(providers);
		const models = this.#projectBaseModels(base, providers);
		let validUntil = Number.POSITIVE_INFINITY;
		for (const row of base) validUntil = Math.min(validUntil, nextBuildPriceChange(row.cost, now));
		for (const row of models) validUntil = Math.min(validUntil, nextBuildPriceChange(row.cost, now));
		// A collapsed overlay may carry a dated price that the surviving row does
		// not. Different prices can make the pair ineligible for collapse.
		for (const overlays of [this.#customModelOverlays, this.#runtimeModelOverlays]) {
			for (const overlay of overlays) {
				if (overlay.cost?.timeBased?.effectiveRates && (!providers || providers.has(overlay.provider))) {
					validUntil = Math.min(validUntil, nextBuildPriceChange(overlay.cost, now));
				}
			}
		}
		this.#staticProjection = {
			providers,
			models,
			policyKey,
			rulesRevision,
			aliasRevision: collapsedVariantAliasRevision(),
			validUntil,
		};
		return models;
	}

	#composeStaticModels(providerFilter: Set<string>): Model<Api>[] {
		// A modifier is a whole-catalog transform. Build and project the full catalog
		// before narrowing a lazy lookup, matching getAll() followed by filtering.
		const projectFullCatalog = this.#modelModifierCanApply();
		// Finalization reads learned thinking capabilities and Vertex environment,
		// and extension hooks can read live credentials. Cache only their static input.
		const unprojected = this.#staticProjectionFor(projectFullCatalog ? undefined : providerFilter);
		const projected = this.#finalizeModels(this.#applyRuntimeModelModifiers(unprojected));
		const selected = projectFullCatalog ? projected.filter(model => providerFilter.has(model.provider)) : projected;
		return this.#internStaticModels(selected);
	}

	#ensureFullSnapshot(prewarmedStandard?: Model<Api>[]): Model<Api>[] {
		this.#mirrorFullSnapshotPending = false;
		if (!this.#hasFullSnapshot) {
			this.#baseModels = this.#composeBaseModels(undefined, prewarmedStandard);
			this.#unprojectedModels = this.#projectBaseModels(this.#baseModels);
			this.#models = this.#internStaticModels(
				this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels)),
			);
			this.#hasFullSnapshot = true;
			this.#staticProjection = undefined;
			this.#providerLookupSnapshots.clear();
		}
		return this.#models;
	}

	/** Load built-in models, applying provider-level overrides only.
	 *  Per-model overrides are applied later by #applyModelOverrides. */
	#loadBuiltInModels(overrides: Map<string, ProviderOverride>, providerFilter?: ReadonlySet<string>): Model<Api>[] {
		const now = Date.now();
		return getBundledProviders().flatMap(provider => {
			if (providerFilter && !providerFilter.has(provider)) return [];
			const models = getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[];
			const providerOverride = overrides.get(provider);
			if (!providerOverride) return models;
			return models.map(model => this.#overriddenBuiltInModel(model, providerOverride, now));
		});
	}

	/** `model`, a bundled row, rebuilt under its provider's models.yml override; memoized on the row. */
	#overriddenBuiltInModel(model: Model<Api>, providerOverride: ProviderOverride, now: number): Model<Api> {
		const ruleRevision = cascadeRulesRevision();
		const memo = (model as TaggedModel)[kProviderOverrideBuild];
		if (memo && memo.override === providerOverride && memo.ruleRevision === ruleRevision && now < memo.validUntil) {
			return memo.built;
		}
		// Measured before the build: a card falling due mid-build expires the memo at once.
		const validUntil = nextBuildPriceChange(model.cost, now);
		const spec = toModelSpec(model);
		this.#setProviderTransportOverride(spec, providerOverride);
		spec.compat = mergeCompat(spec.compat, providerOverride.compat);
		const built = buildModel(spec);
		tagModel(model, kProviderOverrideBuild, { override: providerOverride, built, ruleRevision, validUntil });
		return built;
	}

	#mergeResolvedModels(baseModels: Model<Api>[], replacementModels: Model<Api>[]): Model<Api>[] {
		return mergeByModelKey(baseModels, replacementModels, (existing, replacementModel) => {
			if (!existing) return replacementModel;
			const contextWindow = replacementModel.contextWindow ?? existing.contextWindow;
			const maxTokens = replacementModel.maxTokens ?? existing.maxTokens;
			const omitMaxOutputTokens = replacementModel.omitMaxOutputTokens ?? existing.omitMaxOutputTokens;
			const supportsTools = replacementModel.supportsTools ?? existing.supportsTools;
			if (
				contextWindow === replacementModel.contextWindow &&
				maxTokens === replacementModel.maxTokens &&
				omitMaxOutputTokens === replacementModel.omitMaxOutputTokens &&
				supportsTools === replacementModel.supportsTools
			) {
				return replacementModel;
			}
			// Same pair, same row: a recomposition hands it on unchanged.
			const memo = (replacementModel as TaggedModel)[kCapacityMerge];
			if (memo?.existing === existing) return memo.merged;
			const merged: Model<Api> = {
				...replacementModel,
				contextWindow,
				maxTokens,
				omitMaxOutputTokens,
				...(supportsTools !== undefined ? { supportsTools } : {}),
			};
			return tagModel(replacementModel, kCapacityMerge, { existing, merged }).merged;
		});
	}

	/** Merge custom models with built-in, replacing by provider+id match */
	#mergeCustomModels(builtInModels: Model<Api>[], customModels: CustomModelOverlay[]): Model<Api>[] {
		return mergeByModelKey(builtInModels, customModels, (existingModel, customModel) => {
			// Same-id custom definitions replace bundled transport behavior, so the
			// patch is applied with the `replace` transport policy.
			const model = existingModel
				? applyModelPatch(
						{
							...existingModel,
							id: customModel.id,
							provider: customModel.provider,
							providerType: customModel.providerType ?? existingModel.providerType,
							api: customModel.api,
							baseUrl: customModel.baseUrl,
						},
						customModel,
						"replace",
					)
				: finalizeCustomModel(customModel, { useDefaults: true });
			const override = this.#providerOverrides.get(model.provider);
			// Custom composition already resolved headers and metadata. Reapply only
			// the provider transport and its gateway URL, without rebuilding the model.
			if (override?.transport) {
				this.#setProviderTransportOverride(model, { baseUrl: override.baseUrl, transport: override.transport });
			}
			// An overlay that authors no window keeps the bundled row's window, so it
			// keeps that row's policy tiers too; one that authors a window owns its own.
			const inheritedTiers =
				existingModel && customModel.contextWindow === undefined && customModel.maxContextWindow === undefined
					? this.#policyWindowTiers.get(existingModel)
					: undefined;
			if (inheritedTiers) this.#policyWindowTiers.set(model, inheritedTiers);
			return model;
		});
	}

	#descriptorBaseUrl(providerId: string): string | undefined {
		return (
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ??
			this.#providerOverrides.get(providerId)?.baseUrl ??
			(this.#hasFullSnapshot ? this.getProviderBaseUrl(providerId) : undefined)
		);
	}

	/**
	 * The APIs whose requests `provider`'s configured URL moves, as `resolveProviderBaseUrl`
	 * applies it; undefined when it moves every API. A runtime registration's URL and the
	 * `pi-native` transport move every API; a models.yml `api` scope moves only its own.
	 */
	#endpointApis(provider: string, override: ProviderOverride | undefined): readonly Api[] | undefined {
		if (this.#runtimeProviderOverrides.get(provider)?.baseUrl !== undefined) return undefined;
		return override?.transport === "pi-native" ? undefined : override?.baseUrlApis;
	}

	/**
	 * The authored seeds `providerId`'s current scope leaves at their vendor root while its
	 * configured URL moves other APIs to another endpoint (`vendorSeedIds`). A scope change alone
	 * does not change the cache key, so a row cached while that API went to the endpoint still
	 * holds the endpoint's root: the bundled vendor row wins over it until a list lands.
	 */
	#vendorRootSeedIds(providerId: string): ReadonlySet<string> | undefined {
		const providerOverride = this.#providerOverrides.get(providerId);
		return vendorSeedIds(
			providerId,
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ?? providerOverride?.baseUrl,
			this.#endpointApis(providerId, providerOverride),
		);
	}

	/**
	 * Credential-less cache namespace. Wrong for credential-scoped providers
	 * (`isCredentialScopedModelCacheProvider`), whose discovery writes hash the
	 * credential in; those load only through their model manager.
	 */
	#resolveStartupModelCacheProviderId(providerId: string): string {
		// An extension that lists the provider itself reads the row its runtime model manager writes.
		const runtimeCacheProviderId = this.#runtimeModelManagers.get(providerId)?.options.cacheProviderId;
		if (runtimeCacheProviderId) return runtimeCacheProviderId;
		const gateway = this.#piNativeGateway(providerId);
		if (gateway) return resolvePiNativeModelCacheProviderId(providerId, gateway);
		const baseUrl =
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ??
			this.#providerOverrides.get(providerId)?.baseUrl ??
			(this.#hasFullSnapshot ? this.getProviderBaseUrl(providerId) : undefined);
		const namespace = resolveModelCacheProviderId(providerId, { baseUrl });
		// A gateway's list has its own row, which nothing but the gateway's manager writes or reads.
		if (this.#atGateway(providerId)) return this.#gatewayRosterCacheProviderId(providerId, namespace);
		return this.#takesRosterFromEndpoint(providerId)
			? this.#endpointRosterCacheProviderId(providerId, namespace)
			: namespace;
	}

	/**
	 * Whether `providerId` is a built-in provider configured at an endpoint that
	 * is not its vendor's. That endpoint's model list, once it answers, is the
	 * provider's roster: the endpoint serves what it lists, whatever the vendor's
	 * catalog holds. At the vendor's endpoint, or before the endpoint has ever
	 * answered, the catalog stays as before.
	 */
	#takesRosterFromEndpoint(providerId: string): boolean {
		return this.#atRedirectedEndpoint(providerId) && !this.#runtimeModelManagers.has(providerId);
	}

	/**
	 * Whether `providerId` is a built-in provider configured at an endpoint that
	 * is not its vendor's, whoever supplies its model list. A pi-native gateway, a
	 * `discovery:` entry, a provider whose own discovery is authoritative
	 * (TypeSafe; {@link ENDPOINT_ROSTER_PROVIDER_IDS}) and a provider whose requests go to
	 * another address (Anthropic with Foundry at another origin or path, `#foundryBaseUrl`) never count.
	 */
	#atRedirectedEndpoint(providerId: string): boolean {
		if (ENDPOINT_ROSTER_PROVIDER_IDS[providerId] !== true) return false;
		const runtime = this.#runtimeProviderOverrides.get(providerId);
		const config = this.#providerOverrides.get(providerId);
		const baseUrl = runtime?.baseUrl ?? config?.baseUrl;
		// A pi-native gateway and a `discovery:` entry have their own roster rules.
		if (!baseUrl || (runtime?.transport ?? config?.transport) === "pi-native") return false;
		if (this.#discoverableProviders.some(discovery => discovery.provider === providerId)) return false;
		const url = URL.parse(baseUrl);
		if (url === null) return false;
		// Foundry mode sends Anthropic's requests to `FOUNDRY_BASE_URL`: another address's list is not
		// theirs, also at the same origin (one proxy, two tenants under different paths).
		if (providerId === "anthropic" && this.#foundryBaseUrl !== undefined) {
			const foundry = URL.parse(this.#foundryBaseUrl);
			const route = (address: URL) => `${address.origin}${address.pathname.replace(/\/+$/, "")}`;
			if (foundry === null || route(foundry) !== route(url)) return false;
		}
		return isVendorEndpoint(providerId, url) === false;
	}

	/**
	 * Whether `providerId` lists its models at a LiteLLM gateway: a built-in `anthropic`,
	 * `openai` or `google` entry of models config that sets `gateway: litellm` with a
	 * `baseUrl` and an `apiKey`, at an address that is not its vendor's
	 * (`#atRedirectedEndpoint`), with no runtime registration that changes its list, address
	 * or key, and with an environment that sends its requests there (not Anthropic in
	 * Foundry mode, `#foundryBaseUrl`). Every other provider keeps its own discovery.
	 *
	 * A mirror takes its owner's answer (`#mirroredGatewayProviders`): the wire leaves an
	 * extension's `discoverModels` hook on the owner, so a mirror cannot judge it, and its
	 * cache row and picker scope must be the owner's.
	 */
	#atGateway(providerId: string): boolean {
		if (this.#owner) return this.#mirroredGatewayProviders.has(providerId);
		const config = this.#providerOverrides.get(providerId);
		return (
			config?.gateway === "litellm" &&
			config.baseUrl !== undefined &&
			config.apiKey !== undefined &&
			gatewayProviderApi(providerId) !== undefined &&
			!this.#runtimeModelManagers.has(providerId) &&
			!this.#runtimeDiscoveries.has(providerId) &&
			!this.#runtimeProviderApiKeys.has(providerId) &&
			!this.#independentRuntimeRoutes.has(providerId) &&
			!(providerId === "anthropic" && this.#foundryBaseUrl !== undefined) &&
			this.#atRedirectedEndpoint(providerId)
		);
	}

	/**
	 * `FOUNDRY_BASE_URL` while Foundry mode sends Anthropic's requests there
	 * (`resolveDirectAnthropicBaseUrl`). Read once per static load, so an environment change
	 * takes effect at the next one.
	 */
	#readFoundryBaseUrl(): string | undefined {
		const foundry = Bun.env.FOUNDRY_BASE_URL?.trim();
		return isFoundryEnabled() && foundry ? foundry : undefined;
	}

	/**
	 * Cache namespace of a provider that takes its roster from its endpoint. Its
	 * discovery is authoritative, so a fresh roster answers for the whole cache
	 * lifetime without a new request; the namespace therefore follows the
	 * endpoint, configured key and configured header sources, rather than answering for another
	 * account at the same address. `v3`: a stored list holds only what the endpoint listed
	 * to the configured key, of every kind. A list a runtime key fetched is never
	 * stored (`#createDescriptorModelManagerOptions`), and a `v2` row, which an
	 * earlier build could write with one, is never read.
	 */
	#endpointRosterCacheProviderId(providerId: string, namespace: string): string {
		// A Google row's root follows the scope (`fetchGeminiModels`' `apis`), so a scope change reads none
		// of the rows an earlier scope stored.
		const apis =
			providerId === "google" ? this.#endpointApis(providerId, this.#providerOverrides.get(providerId)) : undefined;
		const baseUrl =
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ??
			this.#providerOverrides.get(providerId)?.baseUrl ??
			"";
		const headers = this.#endpointListHeaders(providerId, endpointAddress(baseUrl));
		let tag = apis === undefined ? "endpoint-v3" : `endpoint-v3:apis=${[...apis].sort().join(",")}`;
		if (headers) {
			tag += `:headers=${Bun.hash(JSON.stringify(headers)).toString(36)}`;
		}
		return resolveEndpointModelCacheProviderId(namespace, tag, {
			baseUrl,
			apiKey: this.#configuredApiKey(providerId),
		});
	}

	/**
	 * Cache namespace of a provider at a LiteLLM gateway (`#atGateway`): the gateway's own
	 * chat list for the configured key, a row apart from the endpoint's (`endpoint-v3`), so
	 * neither path ever reads what the other wrote.
	 */
	#gatewayRosterCacheProviderId(providerId: string, namespace: string): string {
		return resolveEndpointModelCacheProviderId(namespace, "gateway-litellm-v1", {
			baseUrl: this.#providerOverrides.get(providerId)?.baseUrl ?? "",
			apiKey: this.#configuredApiKey(providerId),
		});
	}

	/** The key `providerId` is configured with (a literal, env name or `!command`, never resolved). */
	#configuredApiKey(providerId: string): string {
		return (
			this.#runtimeProviderApiKeys.get(providerId)?.keyConfig ??
			this.#providerOverrides.get(providerId)?.apiKey ??
			""
		);
	}

	/**
	 * The providers among `authoritative` whose unlisted bundled chat rows leave
	 * the catalog. A provider that takes its roster from its endpoint keeps them,
	 * so an exact selector that a person types or a saved session names still
	 * resolves and reaches that endpoint; `getAvailableForProviders` does not
	 * offer them.
	 */
	#dropsUnlistedChatRows(authoritative: ReadonlySet<string>): ReadonlySet<string> {
		let dropping: Set<string> | undefined;
		for (const providerId of authoritative) {
			if (!this.#takesRosterFromEndpoint(providerId)) continue;
			dropping ??= new Set(authoritative);
			dropping.delete(providerId);
		}
		return dropping ?? authoritative;
	}

	/**
	 * Ids offered by a provider that takes its roster from its endpoint, of every
	 * kind: the ids its endpoint listed in the discovery pass or fresh cache that
	 * made it authoritative, plus every model that models config or an extension
	 * declares for it. Undefined while no such answer stands, or while a runtime
	 * key is in use away from a gateway, so the catalog is offered.
	 */
	#endpointRoster(providerId: string): ReadonlySet<string> | undefined {
		const listed = this.#runtimeAuthoritativeProviders.has(providerId)
			? this.#runtimeDiscoveredModels
			: this.#cachedAuthoritativeProviders.has(providerId)
				? this.#cachedStandardModelsByProvider.get(providerId)
				: undefined;
		if (!listed || !this.#takesRosterFromEndpoint(providerId)) return undefined;
		// The roster is the configured key's list, which says nothing of what a runtime key (`--api-key`)
		// reaches, and a runtime key's own list is never a roster (`#createDescriptorModelManagerOptions`).
		// A gateway's list always asks with the configured key.
		if (!this.#atGateway(providerId) && this.#runtimeKeyInUse(providerId)) return undefined;
		const ids = new Set<string>();
		for (const rows of [listed, this.#customModelOverlays, this.#runtimeModelOverlays]) {
			for (const row of rows) if (row.provider === providerId) ids.add(row.id);
		}
		return ids;
	}

	/**
	 * Whether a key selected for `providerId` now is a runtime key (`keys.setRuntime`, `--api-key`).
	 * An empty override is none: `currentSource`, unlike `source`, counts only an override that a
	 * selection takes. A worker reads the owner's answer.
	 */
	#runtimeKeyInUse(providerId: string): boolean {
		return this.authStorage.keys.currentSource(providerId)?.kind === "runtime";
	}

	/**
	 * Keeps the rows of `kind` that are offered, dropping rows of any kind that
	 * an endpoint roster does not hold: the endpoint's list is the authority for
	 * every kind it serves. A row of an API that an override scoped to other APIs
	 * (`baseUrlApis`) leaves at its own root is not sent there, so that list does
	 * not decide it; a gateway's list (`#atGateway`, the decision that also chose
	 * the row it came from) decides every row of its provider. Undefined when it
	 * would keep every row. Build it after the composition it filters, which loads
	 * the cached rosters it reads.
	 */
	#createAvailabilityFilter(kind: ModelKind | "all"): ((model: Model<Api>) => boolean) | undefined {
		let found: Map<string, { roster: ReadonlySet<string>; apis: readonly Api[] | undefined }> | undefined;
		for (const overrides of [this.#providerOverrides, this.#runtimeProviderOverrides]) {
			for (const providerId of overrides.keys()) {
				const roster = this.#endpointRoster(providerId);
				if (!roster) continue;
				const apis = this.#atGateway(providerId)
					? undefined
					: this.#endpointApis(providerId, this.#providerOverrides.get(providerId));
				(found ??= new Map()).set(providerId, { roster, apis });
			}
		}
		if (!found) return kind === "all" ? undefined : model => modelKind(model) === kind;
		const endpoints = found;
		return model => {
			if (kind !== "all" && modelKind(model) !== kind) return false;
			const endpoint = endpoints.get(model.provider);
			return (
				endpoint === undefined ||
				endpoint.roster.has(model.id) ||
				(endpoint.apis !== undefined && !endpoint.apis.includes(model.api))
			);
		};
	}

	/**
	 * Explicit discovery wins over extensions; inferred vendor discovery does not: it yields to an
	 * extension that supplies the provider's models, by its own `fetchDynamicModels` or as a list, and
	 * to a runtime registration that moves the provider to another address (`#vendorEntryMoved`). A
	 * registration that only sets the key keeps it: the entry then lists its own address with that key,
	 * as its model requests do.
	 */
	#activeConfiguredDiscoveries(): DiscoveryProviderConfig[] {
		return this.#discoverableProviders.filter(provider => {
			if (!provider.vendorProtocol) return true;
			return (
				!this.#vendorEntryMoved(provider) &&
				!this.#runtimeModelManagers.has(provider.provider) &&
				!this.#runtimeModelOverlays.some(overlay => overlay.provider === provider.provider)
			);
		});
	}

	/**
	 * Whether a runtime registration moved a vendor-protocol entry away from its models.yml address. Its
	 * list asks that address with the provider's current key, so after such a move it would send the
	 * registration's key to the old address.
	 */
	#vendorEntryMoved(provider: DiscoveryProviderConfig): boolean {
		const runtimeAddress = this.#runtimeProviderOverrides.get(provider.provider)?.baseUrl;
		return (
			provider.vendorProtocol !== undefined &&
			runtimeAddress !== undefined &&
			endpointAddress(runtimeAddress) !== endpointAddress(provider.baseUrl ?? "")
		);
	}

	/**
	 * Providers whose roster is their endpoint's list: built-in providers at
	 * another endpoint, and models.yml entries that name a vendor protocol and an
	 * address but no list (`vendorProtocol`). Only those discovery asks count: a
	 * disabled provider, or an entry that needs a key and has none, is never fetched,
	 * so counting it would keep every pass from moving the refresh deadline.
	 */
	#endpointRosterProviders(): string[] {
		const disabled = getDisabledProviderIdsFromSettings(this.#settings);
		const providers = new Set([...this.#providerOverrides.keys(), ...this.#runtimeProviderOverrides.keys()]);
		const rosters = [...providers].filter(
			providerId => !disabled.has(providerId) && this.#takesRosterFromEndpoint(providerId),
		);
		for (const discovery of this.#activeConfiguredDiscoveries()) {
			if (!discovery.vendorProtocol || disabled.has(discovery.provider)) continue;
			const keyed =
				this.#keylessProviders.has(discovery.provider) ||
				this.authStorage.keys.source(discovery.provider) !== undefined;
			if (keyed) rosters.push(discovery.provider);
		}
		return rosters;
	}

	/**
	 * Ask every endpoint roster again one period after this online pass, so the
	 * next model pick, and the next session, see what each endpoint lists now.
	 * Only a pass that got every endpoint roster's list from its
	 * endpoint (`fetched`) moves the deadline already set; a pass that left one
	 * out (one provider's refresh, a model mention's retry of an unavailable
	 * local server, a fresh cache that answered, a failed request) keeps it. It
	 * never holds the process open.
	 */
	#scheduleEndpointRosterRefresh(fetched?: ReadonlySet<string>): void {
		if (this.#disposed) return;
		const rosters = this.#endpointRosterProviders();
		// A pass that fetched a roster answers that roster's refresh if it came due while the pass ran.
		for (const providerId of fetched ?? []) this.#answeredSinceDue?.add(providerId);
		if (this.#endpointRosterRefreshTimer && fetched && rosters.some(providerId => !fetched.has(providerId))) return;
		clearTimeout(this.#endpointRosterRefreshTimer);
		this.#endpointRosterRefreshTimer = undefined;
		if (rosters.length === 0) return;
		this.#endpointRosterRefreshTimer = setTimeout(() => {
			this.#endpointRosterRefreshTimer = undefined;
			this.#answeredSinceDue = new Set();
			this.#refreshEndpointRosters();
		}, ENDPOINT_ROSTER_CACHE_TTL_MS);
		this.#endpointRosterRefreshTimer.unref();
	}

	/**
	 * Ask the endpoint rosters whose refresh is due now or, while another
	 * background pass runs, as soon as it ends: the rosters configured then that
	 * have not answered since, so a roster that pass fetched is not asked again
	 * and one added meanwhile is. That pass may answer them from their cache,
	 * and `#startBackgroundRefresh` would decline this one beside it.
	 */
	#refreshEndpointRosters(): void {
		const answered = this.#answeredSinceDue;
		if (this.#disposed || answered === undefined) return;
		const running = this.#backgroundRefresh;
		if (running) {
			void running.then(() => this.#refreshEndpointRosters());
			return;
		}
		this.#answeredSinceDue = undefined;
		const providers = this.#endpointRosterProviders().filter(providerId => !answered.has(providerId));
		if (providers.length > 0) {
			// Not a startup refresh: it must not release the session's startup refinement (`settlesInitial`).
			this.#startBackgroundRefresh(() => this.refreshDiscoverableProviders(providers, "online"), undefined, false);
		}
	}

	/**
	 * Arm the endpoint-roster refresh when an online pass has run and none is pending:
	 * after a reload or a registration adds the first roster, or after an extension stops
	 * supplying a provider's list. A pending refresh keeps its deadline. A mirror runs no
	 * discovery.
	 */
	#resumeEndpointRosterRefresh(): void {
		if (this.#owner || !this.#onlineDiscoverySeen || this.#endpointRosterRefreshTimer) return;
		this.#scheduleEndpointRosterRefresh();
	}

	/**
	 * The owner is done with this registry (the SDK session that built it was
	 * disposed): stop the endpoint-roster refresh for good, so a pass still in
	 * flight lands but arms nothing, and stop following the auth store's logins,
	 * so a store that outlives the registry no longer holds it. A registry the
	 * caller supplied is the caller's to dispose.
	 */
	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#endpointRosterRefreshTimer);
		this.#endpointRosterRefreshTimer = undefined;
		this.#unsubscribeCredentials?.();
		this.#unsubscribeCredentials = undefined;
	}

	/**
	 * The auth gateway `providerId` rides under `transport: "pi-native"`, with its
	 * configured (unresolved) bearer; undefined for a provider called directly.
	 */
	#piNativeGateway(providerId: string): { baseUrl: string; apiKey?: string } | undefined {
		const runtime = this.#runtimeProviderOverrides.get(providerId);
		const config = this.#providerOverrides.get(providerId);
		if ((runtime?.transport ?? config?.transport) !== "pi-native") return undefined;
		const baseUrl = runtime?.baseUrl ?? config?.baseUrl;
		return baseUrl
			? { baseUrl, apiKey: this.#runtimeProviderApiKeys.get(providerId)?.keyConfig ?? config?.apiKey }
			: undefined;
	}

	/** Only probe auth when it contributes to a startup discovery state, not for every cache hit. */
	#startupDiscoveryHasKey(provider: string, cached: boolean, disabled: ReadonlySet<string>): boolean {
		return (
			!disabled.has(provider) &&
			(SPECIAL_MODEL_MANAGER_PROVIDER_ID_LOOKUP[provider] === true ||
				(!cached &&
					MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[provider] !== true &&
					BUILT_IN_MODEL_MANAGER_PROVIDER_IDS[provider] === true)) &&
			this.authStorage.keys.source(provider) !== undefined
		);
	}

	#loadCachedStandardProviderModels(providerIds: readonly string[]): {
		modelsByProvider: Map<string, Model<Api>[]>;
		authoritativeProviders: Set<string>;
	} {
		const modelsByProvider = new Map<string, Model<Api>[]>();
		const authoritativeProviders = new Set<string>();
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
		const startup = this.#startupCatalog;
		if (startup) {
			const policy = this.#staticPolicyKey();
			if (startup.policyInputs !== undefined && startup.policyInputs !== policy) this.#startupCatalog = undefined;
			else startup.policyInputs = policy;
		}
		const namespaces = providerIds.map(id => this.#resolveStartupModelCacheProviderId(id));
		const caches = readModelCaches<Api>(namespaces, STANDARD_MODEL_CACHE_TTL_MS, Date.now, this.#cacheDbPath);
		for (const [index, providerId] of providerIds.entries()) {
			const cacheProviderId = namespaces[index];
			const cache = caches.get(cacheProviderId);
			const hasKey = this.#startupDiscoveryHasKey(providerId, cache !== undefined, disabledProviders);
			if (startup) {
				for (const model of cache?.models ?? []) {
					if (model.cost.timeBased?.effectiveRates?.length) {
						startup.nextPriceChange = Math.min(
							startup.nextPriceChange,
							nextBuildPriceChange(model.cost, startup.startedAt),
						);
					}
				}
				const member = cache ? `${cache.payloadIdentity}:${cache.authoritative}:${cache.fresh}` : undefined;
				startup.observed.set(providerId, `${cacheProviderId}:${member}:${hasKey}`);
			}
			const sharedCatalogProvider = MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[providerId] === true;
			// A pi-native provider's cache holds its gateway's authoritative roster
			// (`piNativeModelManagerOptions`), and a redirected endpoint's cache its own
			// (`#collectBuiltInModelManagerOptions`), never an additive models.dev layer.
			const piNativeGateway = this.#piNativeGateway(providerId) !== undefined;
			const additiveSharedCatalogProvider =
				!piNativeGateway &&
				!this.#takesRosterFromEndpoint(providerId) &&
				ADDITIVE_MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[providerId] === true;
			// An enabled, authenticated special provider runs its own discovery after startup.
			const specialDiscovery =
				SPECIAL_MODEL_MANAGER_PROVIDER_ID_LOOKUP[providerId] === true &&
				!disabledProviders.has(providerId) &&
				hasKey;
			if (!cache) {
				const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === providerId);
				const discoveryExpected =
					!disabledProviders.has(providerId) &&
					(sharedCatalogProvider ||
						(descriptor !== undefined &&
							(hasKey || descriptor.allowUnauthenticated === true || this.#keylessProviders.has(providerId))) ||
						specialDiscovery);
				if (discoveryExpected && !this.#providerDiscoveryStates.has(providerId)) {
					this.#providerDiscoveryStates.set(providerId, {
						provider: providerId,
						status: "idle",
						optional: false,
						stale: false,
						source: "bundled",
						models: [],
					});
				}
				continue;
			}
			// A redirected endpoint's last listed roster stands, however old, until the
			// endpoint answers again (`ModelResolutionResult.retainedRoster`).
			if (
				this.#takesRosterFromEndpoint(providerId) ? cache.payloadAuthoritative : cache.fresh && cache.authoritative
			) {
				authoritativeProviders.add(providerId);
			}
			// The model cache never persists request headers (#5780): restore
			// them from the bundled static catalog, and drop cached rows whose
			// headers cannot be rebuilt so the bundled fallback (which still
			// carries its headers) wins the startup merge instead of a cached
			// model with required transport headers missing.
			const omittedHeaderIds = new Set(cache.headerOmittedModelIds);
			const unrestorableHeaderIds = new Set(cache.unrestorableHeaderModelIds);
			const bundledModels =
				omittedHeaderIds.size > 0 || sharedCatalogProvider ? getBundledModelSlice(providerId) : undefined;
			// The fingerprint is read as it was written: no part of it records where a seed's requests went.
			const vendorRootSeeds = this.#vendorRootSeedIds(providerId);
			// Mirror the writer's cache policy: a direct shared-catalog manager
			// layers the catalog additively (`#collectBuiltInModelManagerOptions`),
			// authoritative or not; a pi-native gateway manager is authoritative
			// without a models.dev layer. Only compute the bundled fingerprint for
			// shared-catalog providers (not header-only restoration, which never reads it).
			const bundledFingerprint =
				sharedCatalogProvider && bundledModels
					? fingerprintStaticModels(bundledModels, {
							authoritative: !additiveSharedCatalogProvider,
							additive: !piNativeGateway,
						})
					: undefined;
			// A matching cache may contain provider-endpoint overrides. Strip
			// same-id rows only across a bundled-catalog upgrade, where the
			// additive shared catalog must not replace the new bundled metadata.
			const additiveCacheStaticMismatch =
				additiveSharedCatalogProvider &&
				bundledFingerprint !== undefined &&
				cache.staticFingerprint !== bundledFingerprint &&
				!cache.staticFingerprint.startsWith(`${bundledFingerprint}:drop:`);
			const bundledById =
				bundledModels && (omittedHeaderIds.size > 0 || additiveSharedCatalogProvider)
					? new Map(bundledModels.map(bundledModel => [bundledModel.id, bundledModel]))
					: undefined;
			const models: Model<Api>[] = [];
			for (const cachedModel of cache.models) {
				// A seed whose API this provider's scope no longer sends to the endpoint is served at its
				// vendor root, while its cached row still holds the endpoint's: the bundled row wins.
				if (vendorRootSeeds?.has(cachedModel.id)) continue;
				// Shared catalog rows can be projected under another provider id.
				// That changes policy inputs, so only this projection is rebuilt;
				// same-provider materialized cache rows stay on the zero-build path.
				const model =
					cachedModel.provider === providerId
						? cachedModel
						: buildModel({ ...toModelSpec(cachedModel), provider: providerId });
				if (additiveCacheStaticMismatch && bundledById?.has(model.id)) continue;
				if (!omittedHeaderIds.has(model.id)) {
					models.push(model);
					continue;
				}
				// Current unrestorable markers prove that neither same-id nor
				// request-model bundled headers matched the live model. Only markers
				// from the old id-only writer may recover through `requestModelId`.
				const unrestorable = unrestorableHeaderIds.has(model.id);
				const bundledHeaders = (
					unrestorable
						? cache.legacyHeaderRestoreMarkers && model.requestModelId
							? bundledById?.get(model.requestModelId)
							: undefined
						: (bundledById?.get(model.id) ??
							(model.requestModelId ? bundledById?.get(model.requestModelId) : undefined))
				)?.headers;
				if (!bundledHeaders) continue;
				models.push({ ...model, headers: bundledHeaders });
			}
			const providerOverride = this.#providerOverrides.get(providerId);
			const withCompat = providerOverride
				? models.map(model => {
						const spec = toModelSpec(model);
						this.#setProviderTransportOverride(spec, providerOverride);
						spec.compat = mergeCompat(spec.compat, providerOverride.compat);
						return buildModel(spec);
					})
				: models;
			const resolved = this.#applyProviderModelOverrides(providerId, withCompat);
			const cachedModels = this.#applyHardcodedModelPolicies(resolved);
			modelsByProvider.set(providerId, cachedModels);
			if (sharedCatalogProvider) {
				let cacheContributed: boolean;
				if (additiveSharedCatalogProvider) {
					cacheContributed = cachedModels.some(model => bundledById?.has(model.id) !== true);
				} else {
					const cacheMatchesBundledFingerprint =
						bundledFingerprint !== undefined &&
						(cache.staticFingerprint === bundledFingerprint ||
							cache.staticFingerprint.startsWith(`${bundledFingerprint}:drop:`));
					const cachedSnapshotMatchesBundled =
						cacheMatchesBundledFingerprint &&
						bundledModels !== undefined &&
						cache.models.length === bundledModels.length &&
						fingerprintStaticModels(cache.models) === fingerprintStaticModels(bundledModels);
					cacheContributed = !(cacheMatchesBundledFingerprint && cachedSnapshotMatchesBundled);
				}
				// A redirected endpoint's list goes stale after its own, shorter period.
				const fresh = this.#takesRosterFromEndpoint(providerId)
					? Date.now() - cache.updatedAt <= ENDPOINT_ROSTER_CACHE_TTL_MS
					: cache.fresh;
				const stale = !fresh || !cache.authoritative;
				this.#providerDiscoveryStates.set(providerId, {
					provider: providerId,
					status: cacheContributed ? "cached" : stale ? "unavailable" : "idle",
					optional: false,
					stale,
					...(cacheContributed ? { fetchedAt: cache.updatedAt } : {}),
					source: cacheContributed ? "cache" : "bundled",
					models: cachedModels.map(model => model.id),
				});
			} else if (specialDiscovery && !this.#providerDiscoveryStates.has(providerId)) {
				const hasCachedModels = cachedModels.length > 0;
				const stale = !cache.fresh || !cache.authoritative || !hasCachedModels;
				this.#providerDiscoveryStates.set(providerId, {
					provider: providerId,
					status: hasCachedModels ? "cached" : "unavailable",
					optional: false,
					stale,
					...(hasCachedModels ? { fetchedAt: cache.updatedAt } : {}),
					source: hasCachedModels ? "cache" : "bundled",
					models: cachedModels.map(model => model.id),
				});
			}
		}
		return { modelsByProvider, authoritativeProviders };
	}

	/**
	 * Materialize only the cached provider slices needed by this composition.
	 * A full snapshot (`providerFilter` omitted) drains every pending provider in
	 * descriptor order; provider-scoped lookups leave unrelated JSON rows
	 * unparsed until their own first read.
	 */
	#getCachedStandardModels(providerFilter?: ReadonlySet<string>): Model<Api>[] {
		const providerIds = STARTUP_MODEL_CACHE_PROVIDER_IDS.filter(
			providerId =>
				this.#pendingStandardCacheProviders.has(providerId) &&
				(providerFilter === undefined || providerFilter.has(providerId)),
		);
		if (providerIds.length > 0) {
			this.#knownProviderNames = undefined;
			for (const providerId of providerIds) this.#pendingStandardCacheProviders.delete(providerId);
			const loaded = logger.time("modelRegistry:loadCachedStandardModels", () =>
				this.#loadCachedStandardProviderModels(providerIds),
			);
			for (const [providerId, models] of loaded.modelsByProvider) {
				this.#cachedStandardModelsByProvider.set(providerId, models);
			}
			for (const providerId of loaded.authoritativeProviders) {
				const models = loaded.modelsByProvider.get(providerId) ?? [];
				if (
					providersWithAuthoritativeProjectCatalog(models).has(providerId) ||
					AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS.has(providerId) ||
					this.#piNativeGateway(providerId) !== undefined ||
					this.#takesRosterFromEndpoint(providerId)
				) {
					this.#cachedAuthoritativeProviders.add(providerId);
				}
			}
		}

		const models: Model<Api>[] = [];
		for (const providerId of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (providerFilter && !providerFilter.has(providerId)) continue;
			const providerModels = this.#cachedStandardModelsByProvider.get(providerId);
			if (providerModels) models.push(...providerModels);
		}
		return models;
	}

	#canRestoreConfiguredDiscoveryHeaders(providerId: string): boolean {
		const override = this.#providerOverrides.get(providerId);
		return override?.authHeader === true && override.apiKey !== undefined;
	}

	#loadCachedDiscoverableModels(): Model<Api>[] {
		const cachedModels: Model<Api>[] = [];
		using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
		const configs = this.#activeConfiguredDiscoveries();
		const namespaces = configs.map(config => this.#configuredDiscoveryCacheProviderId(config));
		const caches = readModelCaches<Api>(namespaces, STANDARD_MODEL_CACHE_TTL_MS, Date.now, this.#cacheDbPath);
		for (const [index, providerConfig] of configs.entries()) {
			const cache = caches.get(namespaces[index]);
			if (!cache) {
				this.#providerDiscoveryStates.set(providerConfig.provider, {
					provider: providerConfig.provider,
					status: "idle",
					optional: providerConfig.optional ?? false,
					stale: false,
					models: [],
				});
				continue;
			}
			const configStale = this.#isDiscoveryCacheOlderThanModelsConfig(cache.updatedAt);
			// Cached rows never persist headers (#5780). A configured authHeader
			// is re-derived asynchronously at the request boundary, so its rows are
			// safe to retain without baking a credential snapshot into the cache.
			const canRestoreHeaders = this.#canRestoreConfiguredDiscoveryHeaders(providerConfig.provider);
			const omittedHeaderIds = new Set(cache.headerOmittedModelIds);
			const hasUnrestoredHeaders = omittedHeaderIds.size > 0 && !canRestoreHeaders;
			const usableCacheModels =
				omittedHeaderIds.size === 0 || canRestoreHeaders
					? cache.models
					: cache.models.filter(model => !omittedHeaderIds.has(model.id));
			const providerOverride = this.#providerOverrides.get(providerConfig.provider);
			const restoredCacheModels = providerOverride
				? usableCacheModels.map(model => this.#applyProviderTransportOverrideToModel(model, providerOverride))
				: usableCacheModels;
			const models = this.#applyProviderModelOverrides(
				providerConfig.provider,
				this.#normalizeDiscoverableModels(
					providerConfig,
					this.#applyProviderCompat(providerConfig.compat, restoredCacheModels),
				),
			);
			cachedModels.push(...models);
			this.#providerDiscoveryStates.set(providerConfig.provider, {
				provider: providerConfig.provider,
				status: "cached",
				optional: providerConfig.optional ?? false,
				stale:
					providerConfig.discovery.type === "llama.cpp" ||
					!cache.fresh ||
					!cache.authoritative ||
					configStale ||
					hasUnrestoredHeaders,
				fetchedAt: cache.updatedAt,
				models: models.map(model => model.id),
			});
		}
		return cachedModels;
	}

	#applyProviderCompat(compat: ModelSpec<Api>["compat"] | undefined, models: Model<Api>[]): Model<Api>[] {
		if (!compat) return models;
		return models.map(model =>
			buildModel({ ...model, compat: mergeCompat(model.compatConfig, compat) } as ModelSpec<Api>),
		);
	}

	#normalizeDiscoverableModels(providerConfig: DiscoveryProviderConfig, models: Model<Api>[]): Model<Api>[] {
		const withDecoderMetadata =
			providerConfig.discovery.type === "ollama" ||
			providerConfig.discovery.type === "llama.cpp" ||
			providerConfig.discovery.type === "lm-studio"
				? models.map(model =>
						buildModel({ ...model, imageInputDecoder: "stb", compat: model.compatConfig } as ModelSpec<Api>),
					)
				: models;

		const withRemoteCompaction = providerConfig.remoteCompaction
			? withDecoderMetadata.map(model =>
					buildModel({
						...model,
						remoteCompaction: mergeProviderRemoteCompactionConfig(
							model.remoteCompaction,
							providerConfig.remoteCompaction,
						),
						compat: model.compatConfig,
					} as ModelSpec<Api>),
				)
			: withDecoderMetadata;

		// User config plumbing, not catalog policy: an ollama provider configured
		// for Responses moves its completions-discovered rows onto that API.
		// KDL `api-routes` key on model ids and cannot see the provider config.
		if (providerConfig.provider !== "ollama" || providerConfig.api !== "openai-responses") {
			return withRemoteCompaction;
		}

		const contextLengthOverride = getOllamaContextLengthOverride();
		return withRemoteCompaction.map(model => {
			const normalized =
				model.api === "openai-completions"
					? buildModel({
							...model,
							api: "openai-responses" as const,
							compat: model.compatConfig,
						} as ModelSpec<Api>)
					: model;
			if (contextLengthOverride === undefined) {
				return normalized;
			}
			return {
				...normalized,
				contextWindow: contextLengthOverride,
				maxTokens: Math.min(contextLengthOverride, DISCOVERY_DEFAULT_MAX_TOKENS),
			};
		});
	}

	#addImplicitDiscoverableProviders(configuredProviders: Set<string>): void {
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		this.#implicitLocalProviders.clear();
		this.#implicitProviderEndpointEnv.clear();
		for (const provider of ["local", "web"]) {
			if (!disabledProviders.has(provider)) this.#keylessProviders.add(provider);
		}
		const ollamaEndpointEnv = Bun.env.OLLAMA_BASE_URL?.trim()
			? "OLLAMA_BASE_URL"
			: Bun.env.OLLAMA_HOST?.trim()
				? "OLLAMA_HOST"
				: undefined;
		if (!configuredProviders.has("ollama") && !disabledProviders.has("ollama")) {
			this.#discoverableProviders.push({
				provider: "ollama",
				api: "openai-responses",
				baseUrl: getImplicitOllamaBaseUrl(),
				discovery: { type: "ollama" },
				optional: ollamaEndpointEnv === undefined,
			});
			this.#keylessProviders.add("ollama");
			this.#implicitLocalProviders.add("ollama");
			if (ollamaEndpointEnv) this.#implicitProviderEndpointEnv.set("ollama", ollamaEndpointEnv);
		}
		if (!configuredProviders.has("llama.cpp") && !disabledProviders.has("llama.cpp")) {
			this.#discoverableProviders.push({
				provider: "llama.cpp",
				api: "openai-responses",
				baseUrl: Bun.env.LLAMA_CPP_BASE_URL || LLAMA_CPP_DEFAULT_BASE_URLS[0],
				discovery: { type: "llama.cpp" },
				optional: !Bun.env.LLAMA_CPP_BASE_URL,
				fallbackBaseUrls: Bun.env.LLAMA_CPP_BASE_URL ? undefined : LLAMA_CPP_DEFAULT_BASE_URLS.slice(1),
			});
			// Only mark as keyless if no API key is configured
			if (this.authStorage.keys.source("llama.cpp") === undefined) {
				this.#keylessProviders.add("llama.cpp");
			}
			this.#implicitLocalProviders.add("llama.cpp");
			if (Bun.env.LLAMA_CPP_BASE_URL) this.#implicitProviderEndpointEnv.set("llama.cpp", "LLAMA_CPP_BASE_URL");
		}
		if (
			process.platform === "darwin" &&
			process.arch === "arm64" &&
			!configuredProviders.has("apple") &&
			!disabledProviders.has("apple")
		) {
			this.#discoverableProviders.push({
				provider: "apple",
				api: "apple-foundation-models",
				baseUrl: "local://apple-foundation-models",
				discovery: { type: "apple-foundation-models" },
				optional: true,
			});
			this.#keylessProviders.add("apple");
			this.#implicitLocalProviders.add("apple");
		}
		if (!configuredProviders.has("lm-studio") && !disabledProviders.has("lm-studio")) {
			this.#discoverableProviders.push({
				provider: "lm-studio",
				api: "openai-completions",
				baseUrl: Bun.env.LM_STUDIO_BASE_URL || "http://127.0.0.1:1234/v1",
				discovery: { type: "lm-studio" },
				optional: !Bun.env.LM_STUDIO_BASE_URL,
			});
			this.#keylessProviders.add("lm-studio");
			this.#implicitLocalProviders.add("lm-studio");
			if (Bun.env.LM_STUDIO_BASE_URL) this.#implicitProviderEndpointEnv.set("lm-studio", "LM_STUDIO_BASE_URL");
		}
	}

	#loadCustomModels(): CustomModelsResult {
		this.#configEndpointProbes = new Map();
		// Gateway mode: serve bundled + broker-discovered catalog metadata only.
		// Local models.yml provider overrides (baseUrl/apiKey/headers/transport),
		// custom models, custom discovery, and config API keys are all client-side
		// routing that MUST NOT reach a broker-backed gateway — applying them would
		// send broker bearers to a configured endpoint, install config keys that
		// shadow broker credentials (bypassing account pooling/refresh/accounting),
		// or route a pi-native gateway back into itself.
		if (this.#ignoreLocalModelConfig) {
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				found: false,
			};
		}
		const loaded = this.#modelsConfigFile.tryLoad();
		this.#publishModelsFileWarnings(loaded);
		const { value, error, status } = loaded;

		if (status === "error") {
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				error,
				found: true,
			};
		} else if (status === "not-found") {
			setConfiguredProviderIcons(this.#modelsConfigFile.path(), {});
			setFallbackProviderImageBudget(undefined);
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				found: false,
			};
		}

		for (const keyPath of getUnknownCompatKeys(value)) {
			if (this.#warnedCompatKeys.has(keyPath)) continue;
			this.#warnedCompatKeys.add(keyPath);
			this.#configWarnings.push(
				`Unknown compat key in ${this.#modelsConfigFile.path()}: ${keyPath} (configuration still loaded).`,
			);
		}

		const overrides = new Map<string, ProviderOverride>();
		const allModelOverrides = new Map<string, Map<string, ModelOverride>>();
		const keylessProviders = new Set<string>();
		const discoverableProviders: DiscoveryProviderConfig[] = [];
		setConfiguredProviderIcons(this.#modelsConfigFile.path(), value.providerIcons ?? {});
		setFallbackProviderImageBudget(value.fallbackImageCountBudget);
		const providerEntries = Object.entries(value.providers ?? {});
		const configuredProviders = new Set(Object.keys(value.providers ?? {}));
		for (const [providerName, providerConfig] of providerEntries) {
			const commandConfigs = new Set<string>();
			this.#collectCommandConfigValues(commandConfigs, providerConfig.apiKey, providerConfig.headers);
			for (const modelDef of providerConfig.models ?? []) {
				this.#collectCommandConfigValues(commandConfigs, undefined, modelDef.headers);
			}
			// Scope: effective APIs of models inheriting the provider URL; a
			// provider-level api covers the override-only case; none is wide.
			const providerApi = resolveProviderApi(providerConfig);
			const baseUrlApis = new Set<Api>();
			for (const modelDef of providerConfig.models ?? []) {
				if (modelDef.baseUrl) continue;
				const modelApi = modelDef.api ?? providerApi;
				if (modelApi) baseUrlApis.add(modelApi);
			}
			if (providerApi && (providerConfig.models?.length ?? 0) === 0) {
				baseUrlApis.add(providerApi);
			}
			const baseUrlScope = baseUrlApis.size > 0 ? [...baseUrlApis] : undefined;
			// Always set overrides when baseUrl/headers/apiKey/authHeader/compat/disableStrictTools/guardrail*/transport are present
			if (
				providerConfig.baseUrl ||
				providerConfig.headers ||
				providerConfig.apiKey ||
				providerConfig.authHeader !== undefined ||
				providerConfig.compat ||
				providerConfig.disableStrictTools ||
				providerConfig.guardrailIdentifier ||
				providerConfig.requestMetadata ||
				providerConfig.remoteCompaction ||
				providerConfig.transport
			) {
				const disableStrictCompat = providerConfig.disableStrictTools ? { disableStrictTools: true } : undefined;
				overrides.set(providerName, {
					baseUrlApis: baseUrlScope,
					baseUrl:
						providerConfig.discovery?.type === "litellm"
							? normalizeLiteLLMDiscoveryBaseUrl(providerConfig.baseUrl)
							: providerConfig.discovery?.type === "openai-models-list" &&
								  providerConfig.discovery.injectV1 === false
								? normalizeBareDiscoveryBaseUrl(providerConfig.baseUrl)
								: providerConfig.baseUrl,
					headers: providerConfig.headers,
					apiKey: providerConfig.apiKey,
					authHeader: providerConfig.authHeader,
					compat: mergeCompat(providerConfig.compat, disableStrictCompat),
					remoteCompaction: providerConfig.remoteCompaction,
					transport: providerConfig.transport,
					guardrailIdentifier: providerConfig.guardrailIdentifier,
					guardrailVersion: providerConfig.guardrailVersion,
					guardrailTrace: providerConfig.guardrailTrace,
					requestMetadata: providerConfig.requestMetadata,
					// Set only when present, so an entry without it reads exactly as before.
					...(providerConfig.gateway !== undefined && { gateway: providerConfig.gateway }),
				});
			}

			const authMode = (providerConfig.auth ?? "apiKey") as ProviderAuthMode;
			if (authMode === "none") {
				keylessProviders.add(providerName);
			}

			const probeBaseUrl =
				providerConfig.models?.length || providerConfig.discovery
					? endpointTypeProbeBaseUrl(providerName, providerConfig)
					: undefined;
			if (probeBaseUrl) {
				this.#configEndpointProbes.set(providerName, {
					baseUrl: probeBaseUrl,
					headers: providerConfig.headers,
					config: providerConfig,
				});
			}

			// An entry that names a vendor protocol and an address but no list of its
			// own lists as that protocol's built-in provider does (`vendorProtocol`).
			const vendorProtocol =
				!providerConfig.discovery &&
				!providerConfig.models?.length &&
				providerConfig.transport !== "pi-native" &&
				providerConfig.baseUrl &&
				providerEntry(providerName) === undefined
					? VENDOR_LIST_PROTOCOLS.find(protocol => protocol === providerConfig.api)
					: undefined;
			// Anthropic's list is `{baseUrl}/v1/models`; OpenAI's is `{baseUrl}/models`, as the built-in manager asks it.
			const discovery =
				providerConfig.discovery ??
				(vendorProtocol && {
					type: "openai-models-list" as const,
					...(vendorProtocol === "anthropic-messages" ? {} : { injectV1: false }),
				});
			if (discovery && (providerApi || discovery.type === "proxy")) {
				const disableStrictCompat = providerConfig.disableStrictTools ? { disableStrictTools: true } : undefined;
				discoverableProviders.push({
					provider: providerName,
					// Proxy discovery derives per-model api from /v1/models's
					// supported_endpoint_types; the provider-level api is only a
					// fallback for entries that don't advertise one.
					api: providerApi ?? "openai-completions",
					baseUrl: providerConfig.baseUrl,
					headers: providerConfig.headers,
					compat: mergeCompat(providerConfig.compat, disableStrictCompat),
					remoteCompaction: providerConfig.remoteCompaction,
					discovery,
					type: providerConfig.type,
					optional: false,
					...(vendorProtocol && { vendorProtocol: vendorProtocol satisfies VendorListProtocol }),
				});
			}

			// Store API key for fallback resolver AND register as config override
			// so it wins over OAuth tokens from the broker — when the user pins a
			// bearer in models.yml (e.g. for an auth-gateway baseUrl), that bearer
			// must authenticate the outbound request.
			if (providerConfig.apiKey) {
				this.#installProviderApiKey(providerName, providerConfig.apiKey);
			}

			// Parse per-model overrides. Header values stay raw (`!cmd` intact)
			// until the async request boundary, letting a 401 refresh reach
			// header-carried credentials (#9760).
			if (providerConfig.modelOverrides) {
				const perModel = new Map<string, ModelOverride>();
				for (const [modelId, override] of Object.entries(providerConfig.modelOverrides)) {
					this.#collectCommandConfigValues(commandConfigs, undefined, override.headers);
					perModel.set(modelId, override);
				}
				allModelOverrides.set(providerName, perModel);
			}
			if (commandConfigs.size > 0) this.#commandConfigsByProvider.set(providerName, commandConfigs);
		}

		// Skipped entries stay an error, so it reaches the user where a rejected file's does;
		// the entries that passed still load.
		const skipped = skippedModelsConfigEntries(value);
		let skippedError: ConfigError | undefined;
		if (skipped.length > 0) {
			const err = new Error(skipped.join("\n"));
			const stage = SKIPPED_MODELS_CONFIG_ENTRIES_STAGE;
			skippedError = new ConfigError(this.#modelsConfigFile.id, undefined, { err, stage });
		}
		return {
			models: this.#parseModels(value),
			overrides,
			modelOverrides: allModelOverrides,
			keylessProviders,
			discoverableProviders,
			configuredProviders,
			error: skippedError,
			found: true,
		};
	}

	async #refreshRuntimeDiscoveries(
		strategy: ModelRefreshStrategy,
		providerFilter?: ReadonlySet<string>,
		credentialScoped?: CredentialScopedCacheDiscovery,
		forceLocalProbe = false,
	): Promise<void> {
		// A pass that throws got no list it could land.
		let fetched: ReadonlySet<string> = new Set();
		try {
			fetched = await this.#runRuntimeDiscoveries(strategy, providerFilter, credentialScoped, forceLocalProbe);
		} finally {
			// Mirrors follow every discovery-layer change the pass made, including failure states.
			this.#scheduleMirrorFlush();
			// A pass may land a roster that misses accounts the pool already holds.
			this.#queueAccountCoverageCheck();
			if (strategy !== "offline") {
				this.#onlineDiscoverySeen = true;
				this.#scheduleEndpointRosterRefresh(fetched);
			}
		}
	}

	#queueAccountCoverageCheck(): void {
		if (this.#accountCoverageCheckQueued) return;
		this.#accountCoverageCheckQueued = true;
		queueMicrotask(() => {
			this.#accountCoverageCheckQueued = false;
			this.#checkDiscoveryAccountCoverage();
		});
	}

	/**
	 * Re-discover each account-scoped provider (Codex, Kiro) whose OAuth pool
	 * holds accounts its landed roster does not tag. Their discovery lists every
	 * account's own catalog into `Model.accountAccess`, and credential selection
	 * prefers the tagged accounts for a model and judges service tiers
	 * (Ultrafast) by their tags, so an untagged account only serves once every
	 * tagged one is blocked. Each account is fetched once per process: one that
	 * discovery still does not tag afterwards (denied, listing nothing) stays
	 * untagged until the next regular refresh.
	 */
	#checkDiscoveryAccountCoverage(): void {
		const accountsByProvider = new Map<string, Set<string>>();
		for (const { provider, credential } of this.authStorage.credentials.list()) {
			const key = credential.type === "oauth" ? oauthAccountKey(credential) : undefined;
			if (key === undefined) continue;
			const accounts = accountsByProvider.get(provider);
			if (accounts) accounts.add(key);
			else accountsByProvider.set(provider, new Set([key]));
		}
		for (const [provider, accounts] of accountsByProvider) {
			if (this.#accountCoveragePasses.has(provider)) continue;
			// Only a landed discovery tags this machine's accounts; bundled rows carry none of them.
			const source = this.#providerDiscoveryStates.get(provider)?.source;
			if (source !== "provider" && source !== "cache") continue;
			const undiscoverable = this.#undiscoverableAccounts.get(provider);
			const missing = this.#untaggedAccounts(provider, accounts).filter(key => !undiscoverable?.has(key));
			if (missing.length === 0) continue;
			const pass = (async () => {
				// A refresh still fetching without these accounts would land after this pass and untag them again.
				await this.awaitBackgroundRefresh();
				if (this.#untaggedAccounts(provider, missing).length === 0) return;
				await this.refreshDiscoverableProviders([provider], "online");
			})()
				.catch(error => {
					logger.warn("Discovery for newly pooled accounts failed", { provider, error: String(error) });
				})
				.finally(() => {
					const untagged = this.#untaggedAccounts(provider, missing);
					if (untagged.length > 0) {
						const skipped = this.#undiscoverableAccounts.get(provider) ?? new Set<string>();
						for (const key of untagged) skipped.add(key);
						this.#undiscoverableAccounts.set(provider, skipped);
					}
					this.#accountCoveragePasses.delete(provider);
					// Accounts pooled while this pass ran were skipped above.
					this.#queueAccountCoverageCheck();
				});
			this.#accountCoveragePasses.set(provider, pass);
		}
	}

	/**
	 * The `accounts` no model of `provider` tags in `accountAccess`; none when no
	 * model carries tags, as discovery for that provider is not account-scoped.
	 */
	#untaggedAccounts(provider: string, accounts: Iterable<string>): string[] {
		const tagged = new Set<string>();
		for (const model of this.getProviderModels(provider)) {
			for (const key in model.accountAccess) tagged.add(key);
		}
		if (tagged.size === 0) return [];
		return Array.from(accounts).filter(key => !tagged.has(key));
	}

	/** Runs one discovery pass and lands it. Returns the providers whose endpoint gave this pass their list. */
	async #runRuntimeDiscoveries(
		strategy: ModelRefreshStrategy,
		providerFilter: ReadonlySet<string> | undefined,
		credentialScoped: CredentialScopedCacheDiscovery | undefined,
		forceLocalProbe: boolean,
	): Promise<ReadonlySet<string>> {
		// Credential-scoped hydration composes a separate runtime layer. It may
		// precede getAll(), but cannot replace a synchronous standard-cache input.
		if (!providerFilter || this.#startupCatalog?.providers.some(provider => providerFilter.has(provider))) {
			this.#startupCatalog = undefined;
		}
		// One cache connection for the whole pass: every provider manager reads
		// (and may write) its row, which would otherwise reopen the database each time.
		using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const selectedDiscoverableProviders = this.#activeConfiguredDiscoveries().filter(
			provider =>
				(!providerFilter || providerFilter.has(provider.provider)) && !disabledProviders.has(provider.provider),
		);
		const configuredDiscoveriesPromise =
			selectedDiscoverableProviders.length === 0
				? Promise.resolve<Array<ConfiguredModelDiscoveryResult & { provider: DiscoveryProviderConfig }>>([])
				: Promise.all(
						selectedDiscoverableProviders.map(async provider => ({
							provider,
							...(await this.#discoverProviderModelsCoalesced(provider, strategy, forceLocalProbe)),
						})),
					);
		const startup = credentialScoped?.startup;
		const generations = new Map(this.#endpointGenerations);
		const [configuredDiscoveryResults, landedBuiltInDiscovery] = await Promise.all([
			configuredDiscoveriesPromise,
			this.#discoverBuiltInProviderModels(strategy, providerFilter, credentialScoped, generations),
		]);
		const builtInDiscovery = this.#withoutSupersededProviders(landedBuiltInDiscovery, generations);
		// A provider's list came from its endpoint, not its cache, when its manager's source is
		// `provider`; read when the pass ends, so an answer from an endpoint that moved meanwhile is not one.
		const fetched = () => {
			const current = new Set(this.#activeConfiguredDiscoveries());
			const providers = new Set(
				this.#withoutSupersededProviders(landedBuiltInDiscovery, generations).replaceRuntimeProviders,
			);
			for (const result of configuredDiscoveryResults) {
				if (result.replaceRuntimeModels && current.has(result.provider)) providers.add(result.provider.provider);
			}
			return providers;
		};
		if (
			startup &&
			configuredDiscoveryResults.length === 0 &&
			builtInDiscovery.models.length === 0 &&
			builtInDiscovery.authoritativeProviders.size === 0 &&
			builtInDiscovery.replaceRuntimeProviders.size === 0
		) {
			return fetched();
		}
		// A pass whose fetch finished while an earlier one still prepares lands after it,
		// preserving the land order of fetch completion.
		const precedingLanding = this.#discoveryLandingTail;
		const references: PreparedDiscoveryReferences = { ruleRevision: -1, pools: new Map(), matches: new Map() };
		const preparing = precedingLanding
			? undefined
			: this.#prepareRuntimeDiscoveryLanding(configuredDiscoveryResults, builtInDiscovery, references);
		if (!precedingLanding && !preparing) {
			this.#landRuntimeDiscoveries(
				configuredDiscoveryResults,
				builtInDiscovery,
				generations,
				providerFilter,
				references,
				startup,
			);
			return fetched();
		}
		const { promise: landing, resolve: landed } = Promise.withResolvers<void>();
		this.#discoveryLandingTail = landing;
		try {
			if (precedingLanding) {
				await precedingLanding;
				await this.#prepareRuntimeDiscoveryLanding(configuredDiscoveryResults, builtInDiscovery, references);
			} else {
				await preparing;
			}
			this.#landRuntimeDiscoveries(
				configuredDiscoveryResults,
				builtInDiscovery,
				generations,
				providerFilter,
				references,
				startup,
			);
		} finally {
			if (this.#discoveryLandingTail === landing) this.#discoveryLandingTail = undefined;
			landed();
		}
		return fetched();
	}

	/**
	 * What a discovery pass lands against the current configuration. Results of
	 * configured providers dropped from models.yml while the pass ran are left out.
	 */
	#runtimeDiscoveryLanding(
		configuredDiscoveryResults: readonly ConfiguredDiscoveryPassResult[],
		builtInDiscovery: BuiltInDiscoveryResult,
	): RuntimeDiscoveryLanding {
		const currentDiscoverableProviders = new Set(this.#activeConfiguredDiscoveries());
		const currentConfiguredDiscoveryResults = configuredDiscoveryResults.filter(result =>
			currentDiscoverableProviders.has(result.provider),
		);
		const configuredDiscovered = currentConfiguredDiscoveryResults.flatMap(result => result.models);
		const replacedConfiguredProviders = currentConfiguredDiscoveryResults.flatMap(result =>
			result.replaceRuntimeModels ? [result.provider.provider] : [],
		);
		const discovered = [...configuredDiscovered, ...builtInDiscovery.models];
		const touchedProviders = new Set(discovered.map(model => model.provider));
		for (const provider of replacedConfiguredProviders) touchedProviders.add(provider);
		for (const provider of builtInDiscovery.replaceRuntimeProviders) touchedProviders.add(provider);
		for (const provider of builtInDiscovery.authoritativeProviders) touchedProviders.add(provider);
		const additiveProviders = new Set([
			...currentConfiguredDiscoveryResults.flatMap(result => (result.additive ? [result.provider.provider] : [])),
			...(builtInDiscovery.additiveProviders ?? []),
		]);
		return { discovered, replacedConfiguredProviders, touchedProviders, additiveProviders };
	}

	/**
	 * Builds, ahead of a discovery pass's land, everything the land would: the
	 * touched providers' cached slices, their bundled rows with window policies,
	 * and every discovered row merged onto its reference. The results stay in
	 * the row memos, so the land repeats none of it while its inputs hold and
	 * runs as one short synchronous step. The work runs in slices
	 * ({@link runSlicedWork}) without touching the composed catalog: until the
	 * pass lands, readers get the last landed catalog, as while the pass
	 * fetched. Returns undefined when the work fit in the first slice.
	 */
	#prepareRuntimeDiscoveryLanding(
		configuredDiscoveryResults: readonly ConfiguredDiscoveryPassResult[],
		builtInDiscovery: BuiltInDiscoveryResult,
		references: PreparedDiscoveryReferences,
	): Promise<void> | undefined {
		const { discovered, touchedProviders } = this.#runtimeDiscoveryLanding(
			configuredDiscoveryResults,
			builtInDiscovery,
		);
		if (touchedProviders.size === 0) return undefined;
		return runSlicedWork(this.#runtimeDiscoveryMergeWork(discovered, touchedProviders, references));
	}

	/** The work of {@link #prepareRuntimeDiscoveryLanding}; it may pause at every `yield`. */
	*#runtimeDiscoveryMergeWork(
		discovered: readonly Model<Api>[],
		touchedProviders: ReadonlySet<string>,
		references: PreparedDiscoveryReferences,
	): Generator<void, void, undefined> {
		// Loaded before the first pause, where the unsliced land loaded them: loading
		// a slice records its provider's discovery state, which must not overwrite a
		// state another pass records while this one is paused.
		this.#getCachedStandardModels(touchedProviders);
		yield;
		const now = Date.now();
		for (const provider of getBundledProviders()) {
			if (!touchedProviders.has(provider)) continue;
			const providerOverride = this.#providerOverrides.get(provider);
			for (const bundled of getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[]) {
				const model = providerOverride ? this.#overriddenBuiltInModel(bundled, providerOverride, now) : bundled;
				if (!model.contextWindowAuthoritative) this.#contextWindowResolution(model, now);
				yield;
			}
		}
		references.pools = this.#composeDiscoveryReferencePools(touchedProviders);
		references.ruleRevision = cascadeRulesRevision();
		yield;
		for (const model of discovered) {
			const pool = references.pools.get(model.provider.trim().toLowerCase()) ?? emptyReferencePool;
			const reference = resolveProviderModelReference(model.provider, model.id, pool);
			references.matches.set(model, reference);
			const merged = this.#mergeDiscoveredModelMemoized(
				model,
				reference,
				this.#providerOverrides.get(model.provider),
			);
			if (!merged.contextWindowAuthoritative) this.#contextWindowResolution(merged, now);
			yield;
		}
	}

	/**
	 * Lands a discovery pass: replaces the runtime layer of every provider it
	 * touched and recomposes the catalog, in one synchronous step. The pass may
	 * have waited for its preparation or an earlier landing since it read
	 * `generations`: a provider whose discovery moved meanwhile lands nothing.
	 */
	#landRuntimeDiscoveries(
		configuredDiscoveryResults: readonly ConfiguredDiscoveryPassResult[],
		passBuiltInDiscovery: BuiltInDiscoveryResult,
		generations: ReadonlyMap<string, number>,
		providerFilter: ReadonlySet<string> | undefined,
		references: PreparedDiscoveryReferences,
		startup: StartupModelCachePass | undefined,
	): void {
		const builtInDiscovery = this.#withoutSupersededProviders(passBuiltInDiscovery, generations);
		this.#captureCatalogMetrics(builtInDiscovery.models, providerFilter === undefined);
		const { discovered, replacedConfiguredProviders, touchedProviders, additiveProviders } =
			this.#runtimeDiscoveryLanding(configuredDiscoveryResults, builtInDiscovery);
		if (
			discovered.length === 0 &&
			builtInDiscovery.authoritativeProviders.size === 0 &&
			builtInDiscovery.replaceRuntimeProviders.size === 0 &&
			replacedConfiguredProviders.length === 0
		) {
			return;
		}
		// Recomposition sees live overrides, settings and dated price cards after a
		// yield. Only providers whose ordered candidate rows changed need fresh lookups.
		const pools = this.#composeDiscoveryReferencePools(touchedProviders);
		const reusable = new Set<string>();
		if (references.ruleRevision === cascadeRulesRevision()) {
			for (const provider of touchedProviders) {
				const key = provider.trim().toLowerCase();
				const before = references.pools.get(key) ?? emptyReferencePool;
				const after = pools.get(key) ?? emptyReferencePool;
				if (before.length === after.length && before.every((model, i) => model === after[i])) reusable.add(key);
			}
		}
		const discoveredModels = this.#applyHardcodedModelPolicies(
			discovered.map(model => {
				const key = model.provider.trim().toLowerCase();
				const reference =
					reusable.has(key) && references.matches.has(model)
						? references.matches.get(model)
						: resolveProviderModelReference(model.provider, model.id, pools.get(key) ?? emptyReferencePool);
				return this.#mergeDiscoveredModelMemoized(model, reference, this.#providerOverrides.get(model.provider));
			}),
		);
		const authoritativeProviders = providersWithAuthoritativeProjectCatalog(discoveredModels);
		for (const provider of builtInDiscovery.authoritativeProviders) {
			authoritativeProviders.add(provider);
		}

		// A runtime key's list adds models without replacing the configured key's cached rows.
		const replacedProviderSet = new Set<string>();
		for (const provider of replacedConfiguredProviders) {
			if (!additiveProviders.has(provider)) replacedProviderSet.add(provider);
		}
		for (const provider of builtInDiscovery.replaceRuntimeProviders) {
			if (additiveProviders.has(provider)) continue;
			replacedProviderSet.add(provider);
			this.#replacedCacheProviders.add(provider);
			this.#cachedStandardModelsByProvider.delete(provider);
			this.#pendingStandardCacheProviders.delete(provider);
			this.#cachedAuthoritativeProviders.delete(provider);
		}
		if (replacedProviderSet.size > 0) {
			this.#cachedDiscoverableModels = this.#cachedDiscoverableModels.filter(
				model => !replacedProviderSet.has(model.provider),
			);
		}
		// An additive provider's running rows stay, except one a landed row of the same id replaces.
		const landed = new Set(discoveredModels.map(model => `${model.provider}\0${model.id}`));
		this.#runtimeDiscoveredModels = this.#runtimeDiscoveredModels.filter(
			model =>
				!touchedProviders.has(model.provider) ||
				(additiveProviders.has(model.provider) && !landed.has(`${model.provider}\0${model.id}`)),
		);
		this.#runtimeDiscoveredModels.push(...discoveredModels);
		for (const provider of touchedProviders) {
			// An older pass can land after a newer pass recorded its discovery
			// state. Invalidate the state's landing witness even in that order.
			const state = this.#providerDiscoveryStates.get(provider);
			if (state) this.#landedStartupCacheStates.delete(state);
			if (authoritativeProviders.has(provider)) {
				this.#runtimeAuthoritativeProviders.add(provider);
			} else {
				this.#runtimeAuthoritativeProviders.delete(provider);
			}
			this.#invalidateProviderModelCache(provider);
		}
		if (!this.#hasFullSnapshot) {
			this.#rememberStartupCacheHits(startup);
			return;
		}

		let baseModels = this.#baseModels;
		if (replacedProviderSet.size > 0) {
			baseModels = this.#mergeResolvedModels(
				dropProviderModels(baseModels, replacedProviderSet),
				this.#composeBaseModels(replacedProviderSet),
			);
		}
		if (authoritativeProviders.size > 0) {
			baseModels = dropProviderModels(baseModels, this.#dropsUnlistedChatRows(authoritativeProviders), "roster");
		}
		this.#baseModels = this.#mergeResolvedModels(baseModels, discoveredModels);
		this.#unprojectedModels = this.#projectBaseModels(this.#baseModels);
		this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
		this.#rememberStartupCacheHits(startup);
	}

	/**
	 * `discovery` without the providers whose endpoint or key changed since the
	 * pass read `generations`: their answers are their old endpoint's.
	 */
	#withoutSupersededProviders(
		discovery: BuiltInDiscoveryResult,
		generations: ReadonlyMap<string, number>,
	): BuiltInDiscoveryResult {
		const superseded = new Set<string>();
		for (const [provider, generation] of this.#endpointGenerations) {
			if (generation !== (generations.get(provider) ?? 0)) superseded.add(provider);
		}
		if (superseded.size === 0) return discovery;
		const current = (provider: string) => !superseded.has(provider);
		return {
			models: discovery.models.filter(model => current(model.provider)),
			authoritativeProviders: new Set([...discovery.authoritativeProviders].filter(current)),
			replaceRuntimeProviders: new Set([...discovery.replaceRuntimeProviders].filter(current)),
			additiveProviders: new Set([...(discovery.additiveProviders ?? [])].filter(current)),
		};
	}

	#startupCacheRevision(): string {
		return JSON.stringify([
			this.#startupCacheResetEpoch,
			this.#mirrorSeq,
			cascadeRulesRevision(),
			isExtendedContextEnabledFromSettings(this.#settings),
			getModelCompactionPointsFromSettings(this.#settings),
		]);
	}

	#rememberStartupCacheHits(startup: StartupModelCachePass | undefined): void {
		if (!startup?.hits.length || startup.revision !== this.#startupCacheRevision()) return;
		for (const hit of startup.hits) {
			if (this.#providerDiscoveryStates.get(hit.state.provider) !== hit.state) continue;
			this.#landedStartupCacheStates.add(hit.state);
			startup.launch.hits.set(hit.state.provider, hit);
		}
	}

	/**
	 * `mergeDiscoveredModel`, memoized on the discovered row. Every refresh
	 * re-resolves each built-in provider, and offline (or unchanged online)
	 * passes hand back the same bundled/cached row objects against the same
	 * references, so re-running the full model build for thousands of rows is
	 * pure repetition. A changed reference or provider override misses, and so
	 * does reaching the next dated price card the build would select.
	 *
	 * Tagged on the row rather than held per registry, so every registry in the
	 * process reading the same bundled rows or the same cache payload (parsed
	 * once per payload hash in `model-cache.ts`) shares the build. The cost: a
	 * row pins its latest merge, reference and override for as long as it lives,
	 * which for a bundled row is the process.
	 */
	#mergeDiscoveredModelMemoized(
		model: Model<Api>,
		reference: Model<Api> | undefined,
		override: ProviderOverride | undefined,
	): Model<Api> {
		const now = Date.now();
		const ruleRevision = cascadeRulesRevision();
		const memo = (model as TaggedModel)[kDiscoveredMerge];
		if (
			memo &&
			memo.reference === reference &&
			memo.override === override &&
			memo.ruleRevision === ruleRevision &&
			now < memo.validUntil
		) {
			return memo.merged;
		}
		const merged = mergeDiscoveredModel(model, reference, override);
		// Measured before the build: a card falling due mid-build expires the memo at once.
		const validUntil = nextBuildPriceChange(model.cost, now);
		return tagModel(model, kDiscoveredMerge, { reference, override, merged, ruleRevision, validUntil }).merged;
	}

	/**
	 * Share a configured provider's discovery request between concurrent full
	 * and provider-scoped refreshes using the same cache/network strategy.
	 */
	#discoverProviderModelsCoalesced(
		providerConfig: DiscoveryProviderConfig,
		strategy: ModelRefreshStrategy,
		forceLocalProbe: boolean,
	): Promise<ConfiguredModelDiscoveryResult> {
		const force = forceLocalProbe && strategy === "online" && providerConfig.optional === true;
		const key = force ? "forced-online" : strategy;
		let providerInFlight = this.#configuredDiscoveryInFlight.get(providerConfig);
		const inFlight = providerInFlight?.get(key);
		if (inFlight) return inFlight;

		providerInFlight ??= new Map();
		const discovery = this.#discoverProviderModels(providerConfig, strategy, force).finally(() => {
			if (providerInFlight.get(key) === discovery) {
				providerInFlight.delete(key);
				if (providerInFlight.size === 0) {
					this.#configuredDiscoveryInFlight.delete(providerConfig);
				}
			}
		});
		providerInFlight.set(key, discovery);
		this.#configuredDiscoveryInFlight.set(providerConfig, providerInFlight);
		return discovery;
	}

	#configuredDiscoveryCacheProviderId(providerConfig: DiscoveryProviderConfig): string {
		if (providerConfig.discovery.type === "ollama") {
			return resolveOllamaModelCacheProviderId(providerConfig.provider, providerConfig.baseUrl);
		}
		const reasoning = providerConfig.discovery.advertisedReasoning === false ? "advertised-off-" : "";
		if (providerConfig.discovery.type === "openai-models-list") {
			// context-v3 invalidates rows cached before server-advertised input
			// modalities were parsed from `/v1/models`; warm v2 rows pinned
			// vision-capable ids at `input: ["text"]` until a forced refresh.
			// context-v4 invalidates rows cached before
			// `top_provider.max_completion_tokens` was read; warm v3 rows kept
			// the bundled reference's larger output limit and the provider
			// rejected every request.
			// context-v5 invalidates rows cached before a row's advertised
			// reasoning ladder outranked the bundled reference; warm v4 rows kept
			// `reasoning: false` (ids absent from the catalog) or an inherited
			// `omitReasoningEffort`, so no effort dial appeared until a refresh.
			// context-v6 invalidates rows cached before a row's advertised
			// `reasoning_effort_map` / `reasoning_required` were kept on the
			// model; warm v5 rows stayed without the aliases, so an unsupported
			// requested effort kept clamping to the tier below and a thinking-off
			// request could reach a route that rejects it.
			// context-v7 invalidates rows cached before a row's OpenRouter-style
			// `pricing` was read; warm v6 rows reported $0 cost (issue #15655).
			// context-v8 respects explicit price units and embedding input rates.
			// context-v9 invalidates rows cached before the OpenRouter-style
			// `reasoning: { supported_efforts, default_effort, mandatory }` object
			// was read; warm v8 rows kept the guessed ladder and no `none` off-switch.
			// context-v10 invalidates rows cached before a row's flat `context_window`
			// was read (warm v9 rows kept the 128K default for ids absent from the
			// bundled catalog) and rows that borrowed another provider's
			// `supportsReasoningEffort` pin.
			// `injectV1: false` additionally splits off its own namespace: rows
			// cached from the `/v1`-injected URL can hold a different (smaller)
			// model set and must never satisfy a bare provider's cache read.
			const bare = providerConfig.discovery.injectV1 === false ? "bare-" : "";
			const namespace = `${providerConfig.provider}:openai-models-list-${bare}${reasoning}context-v10`;
			// A vendor-protocol entry's list is one endpoint's answer, in its protocol's
			// shape, to its configured key: another of any of these never reads it.
			return providerConfig.vendorProtocol
				? resolveEndpointModelCacheProviderId(namespace, `vendor-${providerConfig.vendorProtocol}-v1`, {
						baseUrl: providerConfig.baseUrl ?? "",
						apiKey: this.#configuredApiKey(providerConfig.provider),
					})
				: namespace;
		}
		if (providerConfig.discovery.type === "proxy") {
			// proxy-v2 invalidates rows cached before a proxy row's advertised
			// reasoning ladder was read; warm v1 rows (stored under the bare
			// provider id) pinned gateway ids at `reasoning: false`. The opt-out
			// gets its own namespace for the same reason it does above: under the
			// `offline` strategy nothing else would refetch the other mode's rows.
			// context-v7 invalidates rows cached before the `reasoning` object
			// ladder was read, as context-v9 does for openai-models-list above.
			// context-v8 invalidates rows cached before a row's flat
			// `context_window` was read or that borrowed another provider's
			// effort pin, as context-v10 does for openai-models-list above.
			return `${providerConfig.provider}:proxy-v2-${reasoning}context-v8`;
		}
		if (providerConfig.discovery.type === "lm-studio") {
			// LM Studio rows go through the openai-models-list parser. context-v2
			// invalidates rows cached before a row's flat `context_window` was
			// read or that borrowed another provider's effort pin; the opt-out
			// splits off as above.
			return `${providerConfig.provider}:lm-studio-${reasoning}context-v2`;
		}
		if (providerConfig.discovery.type === "litellm") {
			// rich-v11 invalidates rows that borrowed another provider's
			// reasoning-effort pin, and `/v1/models` fallback rows cached before a
			// flat `context_window` was read or that borrowed its effort map.
			// rich-v10 invalidates rows that took `/model_group/info`'s defaulted
			// `supports_function_calling: false` as `supportsTools: false` (#21061).
			// rich-v9 invalidates rows cached before `reasoning_effort_levels` was
			// read from per-deployment `model_info`.
			// rich-v8 invalidates rosters the `/v1/models` fallback cached before the
			// `reasoning` object ladder was read. The namespace follows the config,
			// not the path that answered, so rich rosters refetch once as well.
			// rich-v7 invalidates incomplete /v2/model/info rosters cached before
			// pagination. rich-v6 moved decisions-mode groups to the Decisions
			// runner; rich-v5 filtered known non-conversational modes. Bump this
			// namespace alongside the catalog package's `litellm:rich-vN` when
			// discovery behavior changes.
			return `${providerConfig.provider}:litellm-rich-v11`;
		}
		return providerConfig.provider;
	}

	#isDiscoveryCacheOlderThanModelsConfig(cacheUpdatedAt: number): boolean {
		const configMtime = this.#modelsConfigFile.getMtimeMs();
		return configMtime !== null && cacheUpdatedAt < Math.floor(configMtime);
	}

	async #discoverProviderModels(
		providerConfig: DiscoveryProviderConfig,
		strategy: ModelRefreshStrategy,
		forceLocalProbe: boolean,
	): Promise<ConfiguredModelDiscoveryResult> {
		// A vendor entry under a runtime key (`--api-key`) reads a namespace nothing writes, since a runtime
		// key's list is never stored: neither a fresh row nor a failed refresh's fallback is the configured
		// key's list, which says nothing of what the runtime key reaches.
		const configuredCacheProviderId = this.#configuredDiscoveryCacheProviderId(providerConfig);
		const cacheProviderId =
			providerConfig.vendorProtocol !== undefined && this.#runtimeKeyInUse(providerConfig.provider)
				? `${configuredCacheProviderId}:runtime-key`
				: configuredCacheProviderId;
		// A vendor-protocol entry's list stands as long as a redirected built-in provider's does.
		const cacheTtlMs = providerConfig.vendorProtocol ? ENDPOINT_ROSTER_CACHE_TTL_MS : DEFAULT_CACHE_TTL_MS;
		const cached = readModelCache<Api>(cacheProviderId, cacheTtlMs, Date.now, this.#cacheDbPath);
		const cacheOlderThanConfig = cached !== null && this.#isDiscoveryCacheOlderThanModelsConfig(cached.updatedAt);
		const bypassFreshCache = strategy === "online-if-uncached" && providerConfig.discovery.type === "llama.cpp";
		let effectiveStrategy =
			strategy === "online-if-uncached" && (cacheOlderThanConfig || bypassFreshCache) ? "online" : strategy;
		// The manager's own rule: an expired row, or a non-authoritative one past its retry interval, is refetched.
		const willFetch = shouldFetchRemoteSources(
			effectiveStrategy,
			cached?.fresh === true,
			cached?.authoritative === true,
			cached ? Date.now() - cached.updatedAt : Number.POSITIVE_INFINITY,
		);
		const startKey = this.#configuredApiKey(providerConfig.provider);
		const providerId = providerConfig.provider;
		// The pass registers its address and key before the auth preflight. If either changes,
		// #abortMovedConfiguredPasses aborts the pass, including its fetch and pending cache write.
		// Aborting does not undo a request already sent or a cache write already committed.
		const pass = {
			onRoute: () =>
				this.#discoverableProviders.some(p => p.provider === providerId && p.baseUrl === providerConfig.baseUrl) &&
				!this.#vendorEntryMoved(providerConfig) &&
				this.#configuredApiKey(providerId) === startKey,
			route: new AbortController(),
		};
		this.#configuredPasses.add(pass);
		const requiresAuth = !this.#keylessProviders.has(providerConfig.provider);
		if (requiresAuth && willFetch) {
			let apiKey: string | undefined;
			try {
				apiKey = await this.#peekApiKeyForProvider(providerConfig.provider);
			} catch (error) {
				this.#configuredPasses.delete(pass);
				throw error;
			}
			if (!isAuthenticated(apiKey)) {
				this.#providerDiscoveryStates.set(providerConfig.provider, {
					provider: providerConfig.provider,
					status: "unauthenticated",
					optional: providerConfig.optional ?? false,
					stale: cached !== null,
					fetchedAt: cached?.updatedAt,
					models: cached?.models.map(model => model.id) ?? [],
				});
				this.#lastDiscoveryWarnings.delete(providerConfig.provider);
				this.#configuredPasses.delete(pass);
				return {
					models: cached ? this.#normalizeDiscoverableModels(providerConfig, cached.models) : [],
					replaceRuntimeModels: false,
				};
			}
		}

		const discoveryType = providerConfig.discovery.type;
		const optionalLocal =
			providerConfig.optional &&
			(discoveryType === "ollama" || discoveryType === "llama.cpp" || discoveryType === "lm-studio");
		let finishLocalProbe: ((cooldownMs: number) => void) | undefined;
		let skipLocalProbe = false;
		if (optionalLocal && willFetch) {
			const key = JSON.stringify([
				providerId,
				discoveryType,
				providerConfig.baseUrl,
				providerConfig.fallbackBaseUrls,
			]);
			let reservation = claimLocalModelDiscoveryProbe(key, forceLocalProbe, this.#cacheDbPath);
			if (reservation === "running") {
				const deadline = performance.now() + LOCAL_PROBE_JOIN_MS;
				do {
					await Bun.sleep(LOCAL_PROBE_POLL_MS);
					reservation = claimLocalModelDiscoveryProbe(key, false, this.#cacheDbPath);
				} while (reservation === "running" && performance.now() < deadline);

				if (typeof reservation === "function") {
					// The leader releases only after the positive row lands. Replay it
					// even for llama.cpp, whose normal refresh rechecks a warm roster.
					const latest = readModelCache<Api>(cacheProviderId, DEFAULT_CACHE_TTL_MS, Date.now, this.#cacheDbPath);
					if (
						latest?.fresh &&
						latest.authoritative &&
						!this.#isDiscoveryCacheOlderThanModelsConfig(latest.updatedAt)
					) {
						effectiveStrategy = "online-if-uncached";
					}
				}
			}
			if (typeof reservation === "function") finishLocalProbe = reservation;
			else skipLocalProbe = reservation !== undefined;
		}
		let localProbeUnavailable = false;
		let discoveryError: string | undefined;
		let discoveryAuthRejected = false;
		// Whether the list asked with a runtime key (`--api-key`) at any attempt, the first or a retry. It is
		// read where each attempt selects its bearer (`#discoveryContext`), not at the preflight above: the
		// list resolves its own key after that, and again on a retry.
		let runtimeKeyList = false;
		const discoveryContext = this.#discoveryContext(providerId, () => {
			runtimeKeyList = true;
		});
		// A vendor-protocol entry checks its route before each list request. Redirect hops
		// share that request's abort signal and carry no headers to another origin.
		const routed = this.#sendForOwner(
			providerConfig.vendorProtocol ? withCredentialBoundary(discoveryContext.fetch) : discoveryContext.fetch,
			pass.route.signal,
		);
		const sendOnRoute: FetchImpl = Object.assign(
			async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				if (!pass.onRoute()) pass.route.abort(new DOMException("the provider entry moved", "AbortError"));
				return routed(input, init);
			},
			{ preconnect: routed.preconnect },
		);
		const fetchDynamicModels = async (): Promise<readonly ModelSpec<Api>[] | null> => {
			try {
				// A vendor entry's list carries only the entry's own configured headers, as before: a
				// registration's headers are bound to no address there, so they never reach it.
				const resolvedHeaders = await resolveConfigHeaders(providerConfig.headers);
				const requestConfig = { ...providerConfig, headers: resolvedHeaders };
				// The manager caches what the endpoint said; `modelOverrides` apply to the
				// rows it returns, so a removed override leaves nothing behind in the cache.
				const models = await discoverModelsByProviderType(requestConfig, {
					...discoveryContext,
					fetch: sendOnRoute,
				});
				this.#lastDiscoveryWarnings.delete(providerId);
				return models.map(toModelSpec);
			} catch (error) {
				// An entry that moved is no failure of its new route's.
				if (pass.route.signal.aborted) return null;
				if (optionalLocal && error instanceof DiscoveryEndpointUnavailableError) {
					localProbeUnavailable = true;
					this.#lastDiscoveryWarnings.delete(providerId);
					return null;
				}
				discoveryError = error instanceof Error ? error.message : String(error);
				// A 401/403 means the endpoint is reachable but rejected the
				// request's credentials (or the keyless assumption). Surface it
				// as an auth failure instead of a generic outage so the hub can
				// tell the user to sign in (issue #12281).
				discoveryAuthRejected = isDiscoveryAuthRejection(error);
				return null;
			}
		};

		const providerOverride = this.#providerOverrides.get(providerId);
		const cachedHeaderResolver = this.#canRestoreConfiguredDiscoveryHeaders(providerId)
			? createConfigHeaderResolver([providerOverride?.headers], {
					authHeader: providerOverride?.authHeader,
					apiKeyConfig: providerOverride?.apiKey,
				})
			: undefined;
		const manager = createModelManager<Api>({
			providerId,
			staticModels: [],
			restoreCachedHeaders: cachedHeaderResolver ? () => ({ resolveHeaders: cachedHeaderResolver }) : undefined,
			cacheDbPath: this.#cacheDbPath,
			cacheProviderId,
			cacheTtlMs,
			fetchDynamicModels,
			// An inferred entry's row is named by its address and configured key: a list fetched with a
			// runtime key (`--api-key`) is that key's and is never stored there.
			// Nothing is ever stored under the `:runtime-key` name, also when the runtime key is removed after
			// the pass chose that name and the list then asks with the configured key.
			shouldWriteCache: () =>
				pass.onRoute() &&
				!(providerConfig.vendorProtocol && runtimeKeyList) &&
				cacheProviderId === configuredCacheProviderId,
		});
		let result: ModelResolutionResult<Api>;
		try {
			result = await manager.refresh(skipLocalProbe ? "offline" : effectiveStrategy, pass.route.signal);
		} catch (error) {
			// An aborted pass returns no models. Landing checks that the entry is still active,
			// but does not recheck a key-only registration made after this pass returns.
			if (pass.route.signal.aborted) return { models: [], replaceRuntimeModels: false };
			throw error;
		} finally {
			this.#configuredPasses.delete(pass);
			finishLocalProbe?.(localProbeUnavailable ? DISCOVERY_RETRY_INTERVAL_MS : 0);
		}
		if (pass.route.signal.aborted) return { models: [], replaceRuntimeModels: false };
		const status =
			discoveryError || localProbeUnavailable || skipLocalProbe
				? result.models.length > 0
					? "cached"
					: discoveryAuthRejected
						? "unauthenticated"
						: "unavailable"
				: effectiveStrategy === "offline"
					? cached
						? "cached"
						: "idle"
					: result.models.length > 0
						? "ok"
						: "empty";
		this.#providerDiscoveryStates.set(providerId, {
			provider: providerId,
			status,
			optional: providerConfig.optional ?? false,
			stale: result.stale || status === "cached" || ((cacheOlderThanConfig || bypassFreshCache) && status !== "ok"),
			fetchedAt:
				discoveryError || localProbeUnavailable || skipLocalProbe
					? (result.updatedAt ?? cached?.updatedAt)
					: Date.now(),
			models: result.models.map(model => model.id),
			error: discoveryError,
		});
		if (discoveryError) {
			this.#warnProviderDiscoveryFailure(providerConfig, discoveryError);
		}
		return {
			models: this.#applyProviderModelOverrides(
				providerId,
				this.#normalizeDiscoverableModels(
					providerConfig,
					this.#applyProviderCompat(providerConfig.compat, result.models),
				),
			),
			replaceRuntimeModels: result.source === "provider",
			// A vendor entry's list fetched with a runtime key removes none of the rows it has: it adds its own.
			...(providerConfig.vendorProtocol !== undefined && runtimeKeyList ? { additive: true } : {}),
		};
	}

	/**
	 * Fetch for one provider's discovery requests: honors `PI_PROXY_<PROVIDER>` (then
	 * `PI_PROXY`) the same way the provider's inference transport does.
	 */
	#discoveryFetch(provider: string): FetchImpl {
		return wrapFetchForProxy(this.#fetch, provider);
	}

	/**
	 * `onRuntimeKey` runs when a list attempt, the first or a retry, selects a runtime key
	 * (`keys.setRuntime`, `--api-key`) as its bearer. It is read as that attempt's key is selected,
	 * so a key set or removed at another moment does not change the answer.
	 */
	#discoveryContext(provider: string, onRuntimeKey: () => void): DiscoveryContext {
		return {
			fetch: this.#discoveryFetch(provider),
			getBearerApiKeyResolver: async provider => {
				const apiKey = await this.getApiKeyForProvider(provider);
				if (!isDiscoveryBearerApiKey(apiKey)) {
					return undefined;
				}
				return createApiKeyResolver(
					{
						authStorage: this.authStorage,
						getApiKeyWithCredentialForProvider: (provider, sessionId, options) => {
							if (this.#runtimeKeyInUse(provider)) onRuntimeKey();
							return this.getApiKeyWithCredentialForProvider(provider, sessionId, options);
						},
					},
					provider,
				);
			},
		};
	}

	#nonResolvingDiscoveryContext(provider: string): DiscoveryContext {
		return {
			fetch: this.#discoveryFetch(provider),
			getBearerApiKeyResolver: async () => undefined,
		};
	}

	#warnProviderDiscoveryFailure(providerConfig: DiscoveryProviderConfig, error: string): void {
		const previous = this.#lastDiscoveryWarnings.get(providerConfig.provider);
		if (previous === error) {
			return;
		}
		this.#lastDiscoveryWarnings.set(providerConfig.provider, error);
		const { baseUrl } = providerConfig;
		const url = baseUrl && redactUrlForLog(baseUrl);
		logger.warn("model discovery failed for provider", {
			provider: providerConfig.provider,
			url,
			error,
		});
		// An env var silently redirected a built-in provider the user never
		// configured; a log line alone leaves its failures untraceable.
		const endpointEnv = this.#implicitProviderEndpointEnv.get(providerConfig.provider);
		if (endpointEnv && baseUrl && url) {
			const provider = providerConfig.provider;
			// The endpoint env var may embed `user:pass@`, and fetch errors can echo it.
			const detail = error.replaceAll(baseUrl, url).replace(URL_USERINFO_RE, "$1").replace(/\s+/g, " ").trim();
			this.#configWarnings.push(
				`Built-in ${provider} provider: model discovery at ${url} (from ${endpointEnv}) failed. Fix or unset ${endpointEnv}, or add "${provider}" to disabledProviders. Error: ${detail}`,
			);
		}
	}

	async #discoverBuiltInProviderModels(
		strategy: ModelRefreshStrategy,
		providerFilter: ReadonlySet<string> | undefined,
		credentialScoped: CredentialScopedCacheDiscovery | undefined,
		generations: ReadonlyMap<string, number>,
	): Promise<BuiltInDiscoveryResult> {
		// Skip providers already handled by configured discovery (e.g. user-configured ollama with discovery.type)
		const configuredDiscoveryProviders = new Set(this.#activeConfiguredDiscoveries().map(p => p.provider));
		const managerOptions = await this.#collectBuiltInModelManagerOptions(
			strategy,
			providerFilter,
			configuredDiscoveryProviders,
			credentialScoped,
			generations,
		);
		const replaceRuntimeProviders = new Set<string>();
		// With the last pass credential gone, there is no manager to return a
		// replacement roster. Drop the old workspace's layer rather than keeping Max.
		if (
			(!providerFilter || providerFilter.has(STENCIL_PROVIDER)) &&
			!configuredDiscoveryProviders.has(STENCIL_PROVIDER) &&
			this.#providerDiscoveryStates.has(STENCIL_PROVIDER) &&
			!managerOptions.some(options => options.providerId === STENCIL_PROVIDER)
		) {
			this.#providerDiscoveryStates.delete(STENCIL_PROVIDER);
			replaceRuntimeProviders.add(STENCIL_PROVIDER);
		}
		if (managerOptions.length === 0) {
			return { models: [], authoritativeProviders: new Set(), replaceRuntimeProviders };
		}
		const writesBefore = getModelCacheWriteStats();
		// A provider with multiple managers (e.g. special discovery plus an
		// extension override) lands a composite; no single cache hit proves it.
		const startup = credentialScoped?.startup;
		const launchPass = startup && startup.revision === this.#startupCacheRevision() ? startup : undefined;
		const managerCounts = launchPass ? new Map<string, number>() : undefined;
		if (managerCounts) {
			for (const { providerId } of managerOptions) {
				managerCounts.set(providerId, (managerCounts.get(providerId) ?? 0) + 1);
			}
		}
		const tracksLaunchHit = (options: ModelManagerOptions<Api>) =>
			Boolean(options.cacheProviderId) &&
			managerCounts?.get(options.providerId) === 1 &&
			!options.restoreCachedHeaders;
		const pending = launchPass
			? managerOptions.filter(
					options => !tracksLaunchHit(options) || !this.#reuseStartupModelCache(options, launchPass),
				)
			: managerOptions;
		// Read this pass's exact credential namespaces together. An absent member is a
		// confirmed miss, not an instruction for its manager to query SQLite again.
		const snapshots =
			strategy === "offline" && pending.length > 1
				? readModelCaches<Api>(
						pending.map(options => options.cacheProviderId ?? options.providerId),
						DEFAULT_CACHE_TTL_MS,
						Date.now,
						this.#cacheDbPath,
					)
				: undefined;
		const discoveries = await Promise.all(
			pending.map(options =>
				this.#discoverWithModelManager(
					options,
					strategy,
					generations.get(options.providerId) ?? 0,
					snapshots,
					launchPass && tracksLaunchHit(options) ? launchPass : undefined,
				),
			),
		);
		const writesAfter = getModelCacheWriteStats();
		const rewrittenRows = writesAfter.payloadWrites - writesBefore.payloadWrites;
		if (rewrittenRows > MODEL_CACHE_REWRITE_LOG_THRESHOLD) {
			// Unchanged snapshots only advance a small freshness row; a burst of
			// full payload rewrites means catalogs really changed (or a cache
			// policy switch replaced them) and is worth seeing in debug logs.
			logger.debug("model refresh rewrote many model cache rows", {
				rows: rewrittenRows,
				bytes: writesAfter.payloadBytes - writesBefore.payloadBytes,
				providers: writesAfter.recentPayloadProviders.slice(-rewrittenRows),
				strategy,
			});
		}
		const authoritativeProviders = new Set<string>();
		const additiveProviders = new Set<string>();
		const models: Model<Api>[] = [];
		for (const discovery of discoveries) {
			models.push(...discovery.models);
			for (const provider of discovery.authoritativeProviders) {
				authoritativeProviders.add(provider);
			}
			for (const provider of discovery.replaceRuntimeProviders) {
				replaceRuntimeProviders.add(provider);
			}
			for (const provider of discovery.additiveProviders ?? []) additiveProviders.add(provider);
		}
		return { models, authoritativeProviders, replaceRuntimeProviders, additiveProviders };
	}

	/**
	 * Resolve the key built-in discovery uses for `providerId`, and whether it is a
	 * runtime key. `cacheProviderId` is the namespace probed to skip an OAuth refresh
	 * while its cache is fresh; `undefined` for a credential-scoped catalog, whose
	 * namespace only the account's credential determines (the write side hashes it in).
	 */
	async #resolveBuiltInDiscoveryApiKey(
		providerId: string,
		strategy: ModelRefreshStrategy,
		cacheProviderId: string | undefined,
		authoritative: boolean,
	): Promise<BuiltInDiscoveryKey> {
		// Each `runtime` is read immediately before the call that selects its key, so both see one
		// runtime override: one set or removed while a peek or refresh waits does not relabel the key.
		const peekedRuntime = this.#runtimeKeyInUse(providerId);
		const peekedKey = await this.#peekApiKeyForProvider(providerId);
		const peeked: BuiltInDiscoveryKey = { key: peekedKey, runtime: peekedRuntime };
		if (isAuthenticated(peekedKey)) {
			return peeked;
		}
		if (strategy === "offline") {
			// Offline discovery only reads the cache. An expired access token still
			// names its account (Cursor scopes rows on the JWT subject), so it keys
			// the same row the last online pass wrote with the then-live token.
			if (cacheProviderId !== undefined) return peeked;
			const expiredRuntime = this.#runtimeKeyInUse(providerId);
			const expiredKey = await this.#peekApiKeyForProvider(providerId, { includeExpired: true });
			return expiredKey === undefined ? peeked : { key: expiredKey, runtime: expiredRuntime };
		}
		const oauthCredentials = getOAuthCredentialsForProvider(this.authStorage, providerId);
		if (oauthCredentials.length === 0) {
			return peeked;
		}
		// Authoritative providers prune bundled models only when their manager is
		// actually constructed, which needs an authenticated key. A fresh cache does
		// not let us skip the refresh here: with an expired OAuth token peekedKey is
		// undefined, the manager is never added, and stale bundled models survive the
		// full cache TTL. So only take the no-refresh shortcut for non-authoritative
		// providers, whose bundled models stay visible regardless.
		// A credential-scoped catalog has no credential-less namespace to probe,
		// and only its manager can load the account's rows, so it always refreshes.
		if (strategy === "online-if-uncached" && !authoritative && cacheProviderId !== undefined) {
			// Built-in managers use the catalog's default TTL: only refresh when the manager will actually fetch.
			const cache = readModelCache<Api>(cacheProviderId, DEFAULT_CACHE_TTL_MS, Date.now, this.#cacheDbPath);
			const cacheAgeMs = cache ? Date.now() - cache.updatedAt : Number.POSITIVE_INFINITY;
			if (!shouldFetchRemoteSources(strategy, cache?.fresh === true, cache?.authoritative === true, cacheAgeMs)) {
				return peeked;
			}
		}
		try {
			const runtime = this.#runtimeKeyInUse(providerId);
			return { key: await this.getApiKeyForProvider(providerId), runtime };
		} catch (error) {
			logger.debug("OAuth refresh failed during model discovery preflight", {
				provider: providerId,
				error: error instanceof Error ? error.message : String(error),
			});
			return peeked;
		}
	}

	#hasStartupDiscoveryAuth(provider: string): boolean {
		return (
			this.#keylessProviders.has(provider) ||
			this.authStorage.keys.source(provider, { env: "aliases" }) !== undefined ||
			this.authStorage.keys.keyless(provider) ||
			this.authStorage.credentials.hasOAuth(provider)
		);
	}

	#canUseDescriptorWithoutAuth(descriptor: ProviderDescriptor): boolean {
		const { providerId } = descriptor;
		return (
			descriptor.allowUnauthenticated === true ||
			(MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[providerId] === true && !descriptor.dynamicModelsAuthoritative) ||
			(providerId === "vllm" &&
				(this.#runtimeProviderOverrides.has(providerId) ||
					this.#providerOverrides.has(providerId) ||
					this.#keylessProviders.has(providerId)))
		);
	}

	/**
	 * `generation`: the discovery generation of the pass these options serve
	 * (`#endpointGenerations`); the current one when no pass will run them.
	 * `runtime`: `apiKey` is a runtime key (`#resolveBuiltInDiscoveryApiKey`).
	 */
	#createDescriptorModelManagerOptions(
		descriptor: ProviderDescriptor,
		apiKey: string | undefined,
		generation = this.#endpointGenerations.get(descriptor.providerId) ?? 0,
		runtime = false,
	): ModelManagerOptions<Api> {
		const providerBaseUrl = this.#descriptorBaseUrl(descriptor.providerId);
		const redirected = this.#takesRosterFromEndpoint(descriptor.providerId);
		// Check the owner before each list request (including pages and retries). An owner
		// change aborts the transport but cannot undo a request it already sent.
		const owner = this.#ownerSignal(descriptor.providerId, generation);
		const discoveryConfig = {
			apiKey: isDiscoveryBearerApiKey(apiKey) ? apiKey : undefined,
			baseUrl: providerBaseUrl,
			baseUrlApis: this.#endpointApis(descriptor.providerId, this.#providerOverrides.get(descriptor.providerId)),
			fetch: this.#sendForOwner(
				redirected
					? this.#withEndpointHeaders(descriptor.providerId, providerBaseUrl)
					: this.#discoveryFetch(descriptor.providerId),
				owner,
			),
			// The models.dev catalog is shared across providers: one provider's proxy must not carry it.
			catalogFetch: this.#fetch,
			redirected,
		};
		const preparedConfig =
			getProviderDefinition(descriptor.providerId)?.prepareModelDiscovery?.(discoveryConfig) ?? discoveryConfig;
		let managerOptions = this.#withRuntimeDiscovery(descriptor.createModelManagerOptions(preparedConfig), apiKey);
		const fetchVendorModels = managerOptions.fetchDynamicModels;
		// A redirected built-in caches under the endpoint-scoped id the startup read names
		// (`#resolveStartupModelCacheProviderId`), whether its rows come from a dynamic fetch
		// or only from the shared catalog. Managers with an explicit namespace (aggregators and
		// local servers) keep their own. A redirected vendor that lists the endpoint's models
		// keeps only its own model classes, by the endpoint test the roster uses
		// (`isVendorEndpoint`); an endpoint whose list is the provider's roster
		// (`#takesRosterFromEndpoint`) also keeps an id in no known class. Ollama Cloud keeps
		// what its manager lists, as before (`FAMILY_UNFILTERED_PROVIDERS`).
		const ownsCacheScope =
			providerBaseUrl !== undefined &&
			managerOptions.cacheProviderId === undefined &&
			isGeneratedProvider(descriptor.providerId);
		const scopesCache = ownsCacheScope && !isProviderCatalogEndpointUrl(descriptor.providerId, providerBaseUrl);
		const endpointUrl = providerBaseUrl !== undefined ? URL.parse(providerBaseUrl) : null;
		const filtersFamilies =
			ownsCacheScope &&
			!FAMILY_UNFILTERED_PROVIDERS.has(descriptor.providerId) &&
			fetchVendorModels !== undefined &&
			descriptor.listsEndpointModels !== false &&
			endpointUrl !== null &&
			isVendorEndpoint(descriptor.providerId, endpointUrl) === false;
		if (scopesCache || filtersFamilies) {
			managerOptions = {
				...managerOptions,
				...(scopesCache && {
					cacheProviderId: resolveModelCacheProviderId(descriptor.providerId, { baseUrl: providerBaseUrl }),
				}),
				...(filtersFamilies &&
					fetchVendorModels && {
						fetchDynamicModels: async (signal?: AbortSignal) => {
							const models = await fetchVendorModels(signal);
							if (!models) return null;
							// An id of another vendor's family is never offered, also where the endpoint's
							// list is the roster. Ownership and class read the id with the provider's own
							// prefix stripped (`openai/gpt-4o-mini` is OpenAI's); the row keeps the id the
							// endpoint listed, and sends it.
							return models.filter(model => {
								const localId = providerLocalId(descriptor.providerId, model.id);
								return (
									providerOwnsModelId(descriptor.providerId, localId) ||
									(redirected &&
										classifyModel(descriptor.providerId, localId, { lenient: true }).class === "unknown")
								);
							});
						},
					}),
			};
		}
		// At a LiteLLM gateway the gateway's own list is the roster: only the list request changes.
		const atGateway = this.#atGateway(descriptor.providerId);
		if (atGateway) {
			managerOptions = this.#withGatewayModelList(
				managerOptions,
				descriptor.providerId,
				this.#sendForOwner(withCredentialBoundary(this.#discoveryFetch(descriptor.providerId)), owner),
			);
		}
		const modelsDev = managerOptions.modelsDev
			? { ...managerOptions.modelsDev, additiveOnly: true }
			: modelsDevCatalogFallback(descriptor.providerId, this.#fetch);
		const shouldWriteCache = managerOptions.shouldWriteCache;
		// A redirected roster's row is named by the configured key; a list fetched with a runtime key
		// (`--api-key`) is that key's, so it is used for the session, never stored under the configured
		// key's row and never the roster. `runtime` was read as the key was selected: a key set or removed
		// while the list is in flight does not change it. A gateway's list always asks with the configured key.
		const runtimeKeyList = redirected && !atGateway && runtime;
		const withModelsDev: ModelManagerOptions<Api> = {
			...managerOptions,
			...(modelsDev && { modelsDev }),
			// Skip starting a cache write if the provider has changed owners.
			shouldWriteCache: () =>
				!owner.aborted &&
				(this.#endpointGenerations.get(descriptor.providerId) ?? 0) === generation &&
				!runtimeKeyList &&
				(shouldWriteCache?.() ?? true),
		};
		if (!redirected) return withModelsDev;
		// A redirected endpoint's model list is the roster: a successful fetch prunes
		// the bundled slice to what it listed, of every kind, in its own namespace
		// (the one startup reads), and what it says about a listed model replaces the
		// catalog's. Every built-in manager that lists models records each row's
		// description there (`"described"`), so a field the endpoint omits keeps the
		// catalog's value, the shared catalog's included; other managers replace the catalog's rows.
		// The manager projects every successful list to its listed IDs, including for a runtime
		// key: bundled and shared catalog data can enrich those rows but cannot replace rows
		// the runtime key did not list. The registry adds those rows without giving them roster
		// authority. The runtime-key manager reads a namespace nothing writes.
		const cacheProviderId = this.#resolveStartupModelCacheProviderId(descriptor.providerId);
		const options: ModelManagerOptions<Api> = {
			...withModelsDev,
			cacheProviderId: runtimeKeyList ? `${cacheProviderId}:runtime-key` : cacheProviderId,
			dynamicModelsAuthoritative:
				withModelsDev.dynamicModelsAuthoritative || withModelsDev.fetchDynamicModels !== undefined,
			dynamicInputAuthoritative: withModelsDev.dynamicInputAuthoritative === "described" ? "described" : true,
			dynamicReasoningAuthoritative:
				withModelsDev.dynamicReasoningAuthoritative === "described" ? "described" : true,
			retainedRowsAuthoritative: true,
			dynamicKindsAuthoritative: true,
			cacheTtlMs: ENDPOINT_ROSTER_CACHE_TTL_MS,
		};
		// Its rows land beside the provider's running rows (`#discoverWithModelManager`).
		if (runtimeKeyList) this.#runtimeKeyManagerOptions.add(options);
		return options;
	}

	/**
	 * `#discoveryFetch`, adding to each request bound for the origin of `baseUrl` the headers
	 * configured **for that address**: that endpoint may answer its model list by
	 * them (an account tag), as it answers the model requests that carry them. A layer configured for
	 * another address, such as a models.yml entry a runtime registration moved away from, contributes
	 * none of its headers. A header the request sets itself (its credential) wins.
	 *
	 * Every request, with configured headers or none, follows its redirects through
	 * `withCredentialBoundary`.
	 */
	#withEndpointHeaders(providerId: string, baseUrl: string | undefined): FetchImpl {
		const address = baseUrl === undefined ? undefined : endpointAddress(baseUrl);
		const origin = address ? URL.parse(address)?.origin : undefined;
		const fetchImpl = this.#discoveryFetch(providerId);
		if (!address || !origin) return withCredentialBoundary(fetchImpl);
		const bounded = withCredentialBoundary(fetchImpl);
		const withHeaders = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = input instanceof Request ? input.url : String(input);
			if (URL.parse(url)?.origin !== origin) return bounded(input, init);
			const headers = new Headers(input instanceof Request ? input.headers : undefined);
			for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
			await resolveModelListHeaders(
				headers,
				this.#endpointListHeaders(providerId, address),
				init?.signal ?? undefined,
			);
			return await bounded(url, { ...init, headers });
		};
		return Object.assign(withHeaders, { preconnect: fetchImpl.preconnect });
	}

	/**
	 * The configured headers of every layer whose address is `address` (compared as configured, path
	 * included, so `/team-a/v1` and `/team-b/v1` on one host are two addresses): the models.yml
	 * override's when it names that address, the runtime registrations' when they do, and both when
	 * both do. Registrations that set no address of their own add their headers to the override's, as
	 * before. A later layer's value wins over an earlier one's whatever the name's case.
	 */
	#endpointListHeaders(providerId: string, address: string): Record<string, string> | undefined {
		const file = this.#providerOverrides.get(providerId);
		const at = (candidate: string | undefined): boolean =>
			candidate !== undefined && endpointAddress(candidate) === address;
		const recorded = this.#runtimeAddressHeaders.get(providerId);
		const sources =
			recorded?.baseUrl === undefined
				? [file?.headers, recorded?.headers]
				: [at(file?.baseUrl) ? file?.headers : undefined, at(recorded.baseUrl) ? recorded.headers : undefined];
		let headers: Record<string, string> | undefined;
		for (const source of sources) {
			if (!source) continue;
			for (const [name, value] of Object.entries(source)) {
				(headers ??= Object.create(null))[name.toLowerCase()] = value;
			}
		}
		return headers;
	}

	async #collectBuiltInModelManagerOptions(
		strategy: ModelRefreshStrategy,
		providerFilter: ReadonlySet<string> | undefined,
		configuredDiscoveryProviders: ReadonlySet<string>,
		credentialScoped: CredentialScopedCacheDiscovery | undefined,
		generations: ReadonlyMap<string, number>,
	): Promise<ModelManagerOptions<Api>[]> {
		const specialProviderDescriptors: Array<{
			providerId: string;
			resolveKey: (value: string | undefined) => string | undefined;
			createOptions: (key: string, raw: string | undefined) => ModelManagerOptions<Api>;
		}> = [
			{
				providerId: "kiro",
				resolveKey: value => value,
				createOptions: apiKey =>
					kiroModelManagerOptions({
						apiKey,
						resolveAccounts: async () => {
							const accounts = await resolveOAuthDiscoveryAccounts(this.authStorage, "kiro", apiKey);
							return (
								accounts?.map(account => ({
									apiKey: account.apiKey,
									accountKey: oauthAccountKey(account),
								})) ?? null
							);
						},
						fetch: this.#discoveryFetch("kiro"),
					}),
			},
			{
				providerId: "openai-codex",
				resolveKey: value => value,
				createOptions: accessToken => {
					// A custom endpoint (models.yml `baseUrl`) receives only a configured,
					// runtime, or command key. Official credentials (stored ChatGPT OAuth or
					// the provider env token) keep discovering against chatgpt.com, as on a
					// relay setup chat still works with them. The check looks at the token
					// actually being sent: a runtime provider's command key is only a
					// fallback behind a live OAuth token, which `peek` returns first.
					const configuredBaseUrl = this.#descriptorBaseUrl("openai-codex");
					const officialCredential =
						accessToken === getEnvApiKey("openai-codex") ||
						getOAuthCredentialsForProvider(this.authStorage, "openai-codex").some(
							credential => credential.access === accessToken,
						);
					if (officialCredential || isOfficialCodexApiUrl(configuredBaseUrl)) {
						return openaiCodexModelManagerOptions({
							baseUrl: officialCredential ? undefined : configuredBaseUrl,
							resolveAccounts: () =>
								resolveOAuthDiscoveryAccounts(this.authStorage, "openai-codex", accessToken),
							fetch: this.#discoveryFetch("openai-codex"),
						});
					}
					return openaiCodexModelManagerOptions({
						baseUrl: configuredBaseUrl,
						resolveAccounts: async () => [{ accessToken }],
						fetch: this.#discoveryFetch("openai-codex"),
					});
				},
			},
		];
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		// A pi-native override routes the provider through a gateway, which is not
		// the provider's listing API. Descriptors that ignore the override's base
		// URL would also send the gateway key to the provider itself.
		const discoverable = (providerId: string): boolean =>
			!disabledProviders.has(providerId) &&
			(this.#runtimeProviderOverrides.get(providerId)?.transport ??
				this.#providerOverrides.get(providerId)?.transport) !== "pi-native" &&
			!configuredDiscoveryProviders.has(providerId) &&
			(providerFilter?.has(providerId) ?? true);
		const standardProviderDescriptors = PROVIDER_DESCRIPTORS.filter(
			descriptor => discoverable(descriptor.providerId) && !this.#runtimeModelManagers.has(descriptor.providerId),
		);
		const enabledSpecialProviderDescriptors = specialProviderDescriptors.filter(descriptor =>
			discoverable(descriptor.providerId),
		);
		const resolveKey = (provider: string, cacheProviderId: string | undefined, authoritative: boolean) => {
			// No credential-scoped key to look up. Still let unauthenticated
			// descriptors and shared/runtime catalogs build their offline options.
			if (credentialScoped && !this.#hasStartupDiscoveryAuth(provider)) return undefined;
			return this.#resolveBuiltInDiscoveryApiKey(provider, strategy, cacheProviderId, authoritative);
		};
		const standardProviderKeys = await Promise.all(
			standardProviderDescriptors.map(descriptor => {
				const cacheProviderId = isCredentialScopedModelCacheProvider(descriptor.providerId)
					? undefined
					: this.#resolveStartupModelCacheProviderId(descriptor.providerId);
				// A redirected endpoint's discovery is authoritative: its manager must be built to prune.
				return resolveKey(
					descriptor.providerId,
					cacheProviderId,
					descriptor.dynamicModelsAuthoritative === true || this.#takesRosterFromEndpoint(descriptor.providerId),
				);
			}),
		);
		const specialKeys = await Promise.all(
			enabledSpecialProviderDescriptors.map(descriptor =>
				resolveKey(
					descriptor.providerId,
					isCredentialScopedModelCacheProvider(descriptor.providerId) ? undefined : descriptor.providerId,
					AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS.has(descriptor.providerId),
				),
			),
		);
		const options: ModelManagerOptions<Api>[] = [];
		for (let i = 0; i < standardProviderDescriptors.length; i++) {
			const descriptor = standardProviderDescriptors[i];
			const resolved = standardProviderKeys[i];
			const apiKey = resolved?.key;
			const generation = generations.get(descriptor.providerId) ?? 0;
			// A pass an owner change superseded while it waited (another endpoint, key or gateway) asks
			// nothing: its list would be the old owner's, sent with the old owner's key.
			if ((this.#endpointGenerations.get(descriptor.providerId) ?? 0) > generation) continue;
			if (isAuthenticated(apiKey) || this.#canUseDescriptorWithoutAuth(descriptor)) {
				options.push(
					this.#createDescriptorModelManagerOptions(descriptor, apiKey, generation, resolved?.runtime === true),
				);
			}
		}

		for (let i = 0; i < enabledSpecialProviderDescriptors.length; i++) {
			const descriptor = enabledSpecialProviderDescriptors[i];
			const raw = specialKeys[i]?.key;
			const key = descriptor.resolveKey(raw);
			if (!isAuthenticated(key)) {
				continue;
			}
			options.push(this.#withRuntimeDiscovery(descriptor.createOptions(key, raw), key));
		}

		// A pi-native provider's roster is its gateway's: the gateway lists what it
		// routes, including models it discovered that this install does not bundle.
		for (const providerId of new Set([...this.#providerOverrides.keys(), ...this.#runtimeProviderOverrides.keys()])) {
			const gateway = this.#piNativeGateway(providerId);
			if (!gateway || disabledProviders.has(providerId) || configuredDiscoveryProviders.has(providerId)) continue;
			if ((providerFilter && !providerFilter.has(providerId)) || this.#runtimeModelManagers.has(providerId))
				continue;
			const configuredScope =
				providerId === STENCIL_PROVIDER ? undefined : resolvePiNativeModelCacheProviderId(providerId, gateway);
			// Stencil's gateway roster includes workspace entitlements. Resolve the
			// bearer before naming its cache, just like direct pass discovery.
			const apiKey = (await this.#resolveBuiltInDiscoveryApiKey(providerId, strategy, configuredScope, true)).key;
			options.push(
				piNativeModelManagerOptions({
					providerId,
					baseUrl: gateway.baseUrl,
					apiKey: isAuthenticated(apiKey) ? apiKey : undefined,
					cacheProviderId:
						configuredScope ??
						resolvePiNativeModelCacheProviderId(providerId, { baseUrl: gateway.baseUrl, apiKey }),
					fetch: this.#discoveryFetch(providerId),
				}),
			);
		}

		// Catalog-only providers have no endpoint manager. Give their bundled
		// slices the same shared remote layer without requiring credentials.
		const bundledProviderIds: Record<string, true> = Object.create(null);
		for (const providerId of getBundledProviders()) bundledProviderIds[providerId] = true;
		for (const providerId of MODELS_DEV_CATALOG_PROVIDER_IDS) {
			if (BUILT_IN_MODEL_MANAGER_PROVIDER_IDS[providerId] === true) continue;
			if (bundledProviderIds[providerId] !== true) continue;
			if (!discoverable(providerId) || this.#runtimeModelManagers.has(providerId)) continue;
			const modelsDev = modelsDevCatalogFallback(providerId, this.#fetch);
			if (!modelsDev) continue;
			options.push({
				providerId,
				cacheProviderId: resolveModelCacheProviderId(providerId, {
					baseUrl: this.#descriptorBaseUrl(providerId),
				}),
				modelsDev,
			});
		}

		// Append runtime model managers registered by extensions via fetchDynamicModels.
		for (const { options: managerOpts } of this.#runtimeModelManagers.values()) {
			if (
				!configuredDiscoveryProviders.has(managerOpts.providerId) &&
				(!providerFilter || providerFilter.has(managerOpts.providerId))
			) {
				options.push(managerOpts);
			}
		}
		return options;
	}

	/**
	 * A built-in provider's discovery with an extension's `discoverModels` in place of its
	 * roster fetch; caching, merging, and authority stay the built-in manager's.
	 */
	#withRuntimeDiscovery(options: ModelManagerOptions<Api>, apiKey: string | undefined): ModelManagerOptions<Api> {
		const discover = this.#runtimeDiscoveries.get(options.providerId);
		if (!discover) return options;
		const providerId = options.providerId;
		return {
			...options,
			fetchDynamicModels: async () => {
				const accounts = isAuthenticated(apiKey)
					? await resolveOAuthDiscoveryAccounts(this.authStorage, providerId, apiKey)
					: [];
				if (!accounts) return null;
				const models = await discover({
					accounts,
					baseUrl: this.#descriptorBaseUrl(providerId),
					fetch: this.#discoveryFetch(providerId),
				});
				return models && [...models];
			},
		};
	}

	/**
	 * A built-in provider's discovery with its gateway's list request (`fetchGatewayModelList`)
	 * in place of its own; caching, merging and authority stay with the built-in manager.
	 * The manager checks ownership before starting a cache write and passes the owner's
	 * abort signal to the writer. A change of owner cannot undo a committed write.
	 * The request resolves the provider's configured key reference itself, so a runtime,
	 * stored or other cascade credential never reaches it. The cache row uses that same reference.
	 */
	#withGatewayModelList(
		options: ModelManagerOptions<Api>,
		providerId: string,
		fetch: FetchImpl,
	): ModelManagerOptions<Api> {
		const config = this.#providerOverrides.get(providerId);
		// `#atGateway` holds both.
		if (config?.baseUrl === undefined || config.apiKey === undefined) return options;
		const { baseUrl, apiKey: keyReference } = config;
		// `fetch` is the provider's own proxy (`PI_PROXY_<PROVIDER>`), as its model requests use, bound to the
		// current roster owner; no configured headers.
		return {
			...options,
			fetchDynamicModels: signal => fetchGatewayModelList({ providerId, baseUrl, keyReference, fetch, signal }),
		};
	}

	#reuseStartupModelCache(options: ModelManagerOptions<Api>, startup: StartupModelCachePass): boolean {
		const { providerId } = options;
		const runtimeManager = this.#runtimeModelManagers.get(providerId)?.options;
		const previous = startup.launch.hits.get(providerId);
		if (
			previous &&
			previous.revision === startup.revision &&
			previous.runtimeManager === runtimeManager &&
			this.#providerDiscoveryStates.get(providerId) === previous.state &&
			this.#landedStartupCacheStates.has(previous.state) &&
			previous.fresh === startupModelCacheFresh(previous.state, options) &&
			previous.input === startupModelCacheInput(options)
		)
			return true;
		startup.launch.hits.delete(providerId);
		return false;
	}

	async #discoverWithModelManager(
		options: ModelManagerOptions<Api>,
		strategy: ModelRefreshStrategy,
		generation: number,
		snapshots: ReadonlyMap<string, CacheEntry<Api>> | undefined,
		startup: StartupModelCachePass | undefined,
	): Promise<BuiltInDiscoveryResult> {
		const runtimeManager = startup ? this.#runtimeModelManagers.get(options.providerId)?.options : undefined;
		// The provider moved to another endpoint or key while this pass ran: its answer is the old endpoint's.
		const superseded = () => (this.#endpointGenerations.get(options.providerId) ?? 0) !== generation;
		const nothing: BuiltInDiscoveryResult = {
			models: [],
			authoritativeProviders: new Set(),
			replaceRuntimeProviders: new Set(),
		};
		let failure: string | undefined;
		try {
			// The owner's abort reaches the pass's cache write too: a write still serializing or queued
			// behind another connection's lock is never stored once the provider has moved.
			const owner = this.#ownerSignal(options.providerId, generation);
			const resolving = withModelDiscoveryTimeout(RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS, signal =>
				resolveProviderModels(
					{ ...options, cacheDbPath: this.#cacheDbPath },
					strategy,
					snapshots,
					AbortSignal.any([signal, owner]),
				),
			);
			// A gateway's list reaches its own row only as the pass ends: an exit waits for it.
			if (this.#atGateway(options.providerId)) holdExitForGatewayList(resolving);
			const result = await resolving;
			// An extension's rows, fetched or restored from its cache, meet one root rule, row by row.
			const runtimeRows = this.#runtimeManagerOptions.has(options);
			const models = result.models.map(model => {
				const baseUrl = runtimeRows ? this.#runtimeRowBaseUrl(options.providerId, model, model.api) : model.baseUrl;
				return model.provider === options.providerId && baseUrl === model.baseUrl
					? model
					: { ...model, baseUrl, provider: options.providerId };
			});
			if (superseded()) return nothing;
			// An offline pass only reads the cache: a missing row means "not fetched
			// yet" (a cold, credential-scoped namespace), not an unreachable provider.
			const status =
				result.source === "cache"
					? "cached"
					: result.source === "bundled" && result.stale && strategy !== "offline"
						? "unavailable"
						: result.source === "bundled"
							? "idle"
							: models.length > 0
								? "ok"
								: "empty";
			// A throwing fetcher still resolves (cache or bundled), but the failure must reach the state and the log.
			failure = result.fetchError;
			const state: ProviderDiscoveryState = {
				provider: options.providerId,
				status,
				optional: false,
				stale: result.stale,
				fetchedAt: result.updatedAt,
				source: result.source,
				models: models.map(model => model.id),
				...(failure !== undefined ? { error: failure } : {}),
			};
			this.#providerDiscoveryStates.set(options.providerId, state);
			const runtimeKeyList = this.#runtimeKeyManagerOptions.has(options);
			// A fallback is not the runtime key's list. Keep the rows and descriptions already offered.
			if (runtimeKeyList && result.source !== "provider") return nothing;
			const authoritativeProviders = new Set<string>();
			// A redirected endpoint that did not answer keeps offering the roster it last listed.
			const listed =
				!result.stale || (result.retainedRoster === true && this.#takesRosterFromEndpoint(options.providerId));
			if (!runtimeKeyList && options.dynamicModelsAuthoritative && listed) {
				authoritativeProviders.add(options.providerId);
			}
			const replaceRuntimeProviders = new Set<string>();
			if (result.source === "provider") {
				replaceRuntimeProviders.add(options.providerId);
			}
			if (startup && result.source === "cache" && failure === undefined) {
				startup.hits.push({
					state,
					input: startupModelCacheInput(options),
					revision: startup.revision,
					runtimeManager,
					fresh: startupModelCacheFresh(state, options),
				});
			}
			const additiveProviders = new Set<string>(runtimeKeyList ? [options.providerId] : []);
			return { models, authoritativeProviders, replaceRuntimeProviders, additiveProviders };
		} catch (error) {
			// A pass the owner's move aborted is no failure of the new owner's.
			if (superseded()) return nothing;
			failure = error instanceof Error ? error.message : String(error);
			const previous = this.#providerDiscoveryStates.get(options.providerId);
			// Same auth-rejection surfacing as the configured-discovery path: a
			// 401/403 with nothing to serve is a credential problem, not an
			// outage (issue #12281).
			const authRejected = (previous?.models.length ?? 0) === 0 && isDiscoveryAuthRejection(error);
			this.#providerDiscoveryStates.set(options.providerId, {
				provider: options.providerId,
				status: authRejected ? "unauthenticated" : "unavailable",
				optional: previous?.optional ?? false,
				stale: true,
				...(previous?.fetchedAt !== undefined ? { fetchedAt: previous.fetchedAt } : {}),
				...(previous?.source !== undefined ? { source: previous.source } : {}),
				models: previous?.models ?? [],
				error: failure,
			});
			return { models: [], authoritativeProviders: new Set(), replaceRuntimeProviders: new Set() };
		} finally {
			if (failure !== undefined) {
				logger.warn("model discovery failed for provider", { provider: options.providerId, error: failure });
			}
		}
	}

	#applyProviderModelOverrides(provider: string, models: Model<Api>[]): Model<Api>[] {
		const overrides = this.#modelOverrides.get(provider);
		if (!overrides || overrides.size === 0) return models;
		let liveIds: Set<string> | null = null;
		const hasLiveModel = (_provider: string, id: string) => {
			liveIds ??= new Set(models.map(m => m.id));
			return liveIds.has(id);
		};
		return models.map(model => {
			const override = resolveModelOverrideWithAliases(overrides, model, hasLiveModel);
			if (!override) return model;
			return this.#applyModelOverrideWithClamp(model, override);
		});
	}

	// Reapply backend policy after cache/config merges so discovery roots do not
	// overwrite the URLs required by each transport.
	#applyDiscoveryPolicies(models: Model<Api>[]): Model<Api>[] {
		const providers = new Map<string, { providerType: string; llamaCpp: boolean }>();
		for (const config of this.#discoverableProviders) {
			const providerType = resolveProviderEndpointType(
				config.provider,
				config,
				this.#detectedEndpointTypes.get(config.provider),
			);
			if (providerType === undefined) continue;
			providers.set(config.provider, { providerType, llamaCpp: config.discovery.type === "llama.cpp" });
		}
		// Detected types also re-type rows fetched or cached before the detection (e.g. `fetchDynamicModels`).
		for (const [provider, providerType] of this.#detectedEndpointTypes) {
			if (!providers.has(provider)) providers.set(provider, { providerType, llamaCpp: false });
		}
		if (providers.size === 0) return models;
		return models.map(model => {
			const policy = providers.get(model.provider);
			if (!policy) return model;
			// llama.cpp discovery also owns its request URL shape, so it rebuilds every time.
			if (policy.llamaCpp) return buildLlamaCppModel(toModelSpec(model));
			if (model.providerType === policy.providerType) return model;
			return buildDiscoveredModel(toModelSpec(model), policy.providerType);
		});
	}

	#mergeProviderOverride(baseOverride: ProviderOverride | undefined, override: ProviderOverride): ProviderOverride {
		return {
			baseUrl: override.baseUrl ?? baseOverride?.baseUrl,
			baseUrlApis: override.baseUrlApis ?? baseOverride?.baseUrlApis,
			apiKey: override.apiKey ?? baseOverride?.apiKey,
			authHeader: override.authHeader ?? baseOverride?.authHeader,
			headers:
				override.headers || baseOverride?.headers ? { ...baseOverride?.headers, ...override.headers } : undefined,
			compat: override.compat ? mergeCompat(baseOverride?.compat, override.compat) : baseOverride?.compat,
			remoteCompaction: mergeRemoteCompactionConfig(baseOverride?.remoteCompaction, override.remoteCompaction),
			transport: override.transport ?? baseOverride?.transport,
		};
	}

	/**
	 * The root an extension's row is offered with, fetched or restored from its cache: its own
	 * trimmed `baseUrl`, else the provider's effective URL for the row's API now, as
	 * `resolveProviderBaseUrl` applies it: a runtime registration's URL (with what earlier
	 * registrations of the same provider set, `#mergeProviderOverride`), then models.yml's, which
	 * moves only the APIs its `api` scopes. A row with neither stays unset: whether its request has
	 * a root is known only at request time, where the transport resolves one from the environment,
	 * a credential or its own endpoint, and refuses when it cannot.
	 */
	#runtimeRowBaseUrl(provider: string, row: { baseUrl?: string }, api: Api): string {
		return (
			withTrimmedBaseUrl(row).baseUrl ??
			resolveProviderBaseUrl({ provider, api }, undefined, this.#runtimeProviderOverrides.get(provider)) ??
			resolveProviderBaseUrl({ provider, api }, undefined, this.#providerOverrides.get(provider)) ??
			""
		);
	}

	/** Apply to a fresh spec or custom row owned by this composition, never its source model. */
	#setProviderTransportOverride(
		entry: ModelSpec<Api> | Model<Api>,
		override: Pick<
			ProviderOverride,
			"baseUrl" | "baseUrlApis" | "headers" | "authHeader" | "apiKey" | "remoteCompaction" | "transport"
		>,
	): void {
		const changesHeaders =
			override.headers !== undefined || (override.authHeader === true && override.apiKey !== undefined);
		const resolveHeaders = changesHeaders
			? mergeAuthHeaderSources(
					override.headers
						? [entry.resolveHeaders ?? entry.headers, override.headers]
						: [entry.resolveHeaders ?? entry.headers],
					override.authHeader,
					override.apiKey,
				)
			: entry.resolveHeaders;
		entry.baseUrl = resolveProviderBaseUrl(entry, entry.baseUrl, override);
		entry.headers = changesHeaders || entry.resolveHeaders ? undefined : entry.headers;
		entry.resolveHeaders = resolveHeaders;
		if (override.transport !== undefined) entry.transport = override.transport;
		entry.remoteCompaction = mergeProviderRemoteCompactionConfig(entry.remoteCompaction, override.remoteCompaction);
	}
	#applyProviderTransportOverrideToModel(
		model: Model<Api>,
		override: Pick<
			ProviderOverride,
			"baseUrl" | "baseUrlApis" | "headers" | "authHeader" | "apiKey" | "remoteCompaction" | "transport"
		>,
	): Model<Api> {
		// Every projection rebuilds the rows of runtime-overridden providers; an
		// unchanged row under the same override object reuses its last build.
		const now = Date.now();
		const ruleRevision = cascadeRulesRevision();
		const memo = (model as TaggedModel)[kTransportOverrideBuild];
		if (memo && memo.override === override && memo.ruleRevision === ruleRevision && now < memo.validUntil) {
			return memo.built;
		}
		// Measured before the build: a card falling due mid-build expires the memo at once.
		const validUntil = nextBuildPriceChange(model.cost, now);
		const spec = toModelSpec(model);
		this.#setProviderTransportOverride(spec, override);
		const built = rebuildKeepingCapacity(model, spec);
		tagModel(model, kTransportOverrideBuild, { override, built, ruleRevision, validUntil });
		return built;
	}

	#applyProviderBedrockOverrides(models: Model<Api>[]): Model<Api>[] {
		if (this.#providerOverrides.size === 0) return models;
		return models.map(model => {
			const override = this.#providerOverrides.get(model.provider);
			if (!override) return model;
			const bedrockFields = bedrockProviderFields(override);
			if (
				bedrockFields.guardrailIdentifier === undefined &&
				bedrockFields.guardrailVersion === undefined &&
				bedrockFields.guardrailTrace === undefined &&
				bedrockFields.requestMetadata === undefined
			) {
				return model;
			}
			return rebuildKeepingCapacity(model, { ...toModelSpec(model), ...bedrockFields } as ModelSpec<Api>);
		});
	}

	#applyRuntimeProviderOverrides(models: Model<Api>[]): Model<Api>[] {
		if (this.#runtimeProviderOverrides.size === 0) return models;
		return models.map(model => {
			const override = this.#runtimeProviderOverrides.get(model.provider);
			if (!override) return model;
			return this.#applyProviderTransportOverrideToModel(model, override);
		});
	}
	#resolveLiveModelOverride(model: Model<Api>): ModelOverride | undefined {
		const providerOverrides = this.#modelOverrides.get(model.provider);
		if (!providerOverrides) return undefined;
		return resolveModelOverrideWithAliases(
			providerOverrides,
			model,
			(provider, id) => this.find(provider, id) !== undefined,
		);
	}

	#resolveLiveCustomModelOverlay(model: Model<Api>): CustomModelOverlay | undefined {
		return (
			this.#customModelOverlays.find(overlay => overlay.provider === model.provider && overlay.id === model.id) ??
			this.#runtimeModelOverlays.find(overlay => overlay.provider === model.provider && overlay.id === model.id)
		);
	}

	#applyModelOverrides(models: Model<Api>[], overrides: Map<string, Map<string, ModelOverride>>): Model<Api>[] {
		const customWindows = new Map<string, number>();
		for (const overlays of [this.#customModelOverlays, this.#runtimeModelOverlays]) {
			for (const overlay of overlays) {
				if (overlay.maxContextWindow !== undefined) {
					customWindows.set(`${overlay.provider}\u0000${overlay.id}`, overlay.maxContextWindow);
				}
			}
		}
		if (overrides.size === 0 && customWindows.size === 0) {
			for (const model of models) this.#recordWindowTiers(model, this.#policyWindowTiers.get(model));
			return models;
		}
		const extendedContext = isExtendedContextEnabledFromSettings(this.#settings);
		const compactionPoints = getModelCompactionPointsFromSettings(this.#settings);
		let liveKeys: Set<string> | null = null;
		const hasLiveModel = (provider: string, id: string) => {
			liveKeys ??= new Set(models.map(m => `${m.provider}\u0000${m.id}`));
			return liveKeys.has(`${provider}\u0000${id}`);
		};
		return models.map(model => {
			const providerOverrides = overrides.get(model.provider);
			const override = providerOverrides
				? resolveModelOverrideWithAliases(providerOverrides, model, hasLiveModel)
				: undefined;
			const overridden = override ? this.#applyModelOverrideWithClamp(model, override) : model;
			// Resolve configuration before selecting a window. A context-only
			// override remains fixed; an unrelated override preserves the custom pair.
			const maximum =
				override?.maxContextWindow ??
				(override?.contextWindow === undefined ? customWindows.get(contextWindowKey(model)) : undefined);
			if (override?.contextWindow === undefined && maximum === undefined) {
				this.#recordWindowTiers(model, this.#policyWindowTiers.get(model));
				return overridden;
			}
			return this.#applyConfiguredExtendedWindow(overridden, maximum, model, {
				pinned: override?.contextWindow !== undefined,
				extendedContext,
				compactionPoints,
			});
		});
	}

	#recordWindowTiers(model: Model<Api>, tiers: ContextWindowTiers | undefined): void {
		if (tiers) this.#windowTiers.set(contextWindowKey(model), tiers);
		else this.#windowTiers.delete(contextWindowKey(model));
	}

	/**
	 * Finalizes the window of a row carrying an explicit `contextWindow` override
	 * (`pinned`: the policy tiers no longer apply) and/or a configured maximum,
	 * which extends from the policy's standard window when extended context is
	 * on or the model's compaction point reaches past that window. Policy tiers
	 * apply only to the row the hardcoded policies produced (`baseline`); a
	 * custom overlay replacing it never went through them.
	 */
	#applyConfiguredExtendedWindow(
		model: Model<Api>,
		maximum: number | undefined,
		baseline: Model<Api>,
		options: { pinned: boolean; extendedContext: boolean; compactionPoints: unknown },
	): Model<Api> {
		const current = model.contextWindow;
		const policy = options.pinned ? undefined : this.#policyWindowTiers.get(baseline);
		const standard = policy?.standard ?? current;
		if (current === null || standard === null) {
			this.#recordWindowTiers(baseline, undefined);
			return model;
		}
		const window =
			maximum === undefined
				? undefined
				: clampsContextOverride(baseline)
					? clampCodexContextWindow(baseline, maximum)
					: maximum;
		// The window an opt-in actually runs with: the policy's extended row
		// (already applied upstream when opted in), widened by the configured maximum.
		const extended = Math.max(policy?.extended ?? current, window ?? 0);
		this.#recordWindowTiers(baseline, extended > standard ? { standard, extended } : undefined);
		if (window === undefined || window <= current) return model;
		if (!options.extendedContext && !compactionPointReaches(options.compactionPoints, baseline, standard)) {
			return model;
		}
		return applyModelOverride(model, { contextWindow: window });
	}

	/**
	 * Standard and extended windows of `model` when opting it into extended
	 * context (globally, or through a compaction point past its standard window)
	 * widens it; undefined when no larger window exists or an explicit
	 * `contextWindow` override pins it.
	 */
	contextWindowTiers(model: { provider: string; id: string }): ContextWindowTiers | undefined {
		// Tiers are recorded as the provider's rows compose; compose them first.
		this.#modelsForProviderLookup(model.provider);
		return this.#windowTiers.get(contextWindowKey(model));
	}

	/**
	 * `model` with the tier `scope`'s own settings select: extended when its
	 * `extendedContext` is on or its `compaction.modelThresholds` entry for the
	 * model reaches past the standard window, else standard. Catalog rows follow
	 * the registry's settings; a session whose settings differ (a subagent with a
	 * `task.agentCompactionThresholdOverrides` entry runs with model entries off)
	 * adopts rows through this so it never inherits another scope's opt-in.
	 * Returns `model` itself when it already has that window.
	 */
	fitContextWindow(model: Model<Api>, scope: Settings): Model<Api> {
		const tiers = this.contextWindowTiers(model);
		if (!tiers || (model.contextWindow !== tiers.standard && model.contextWindow !== tiers.extended)) return model;
		const window =
			isExtendedContextEnabledFromSettings(scope) ||
			compactionPointReaches(getModelCompactionPointsFromSettings(scope), model, tiers.standard)
				? tiers.extended
				: tiers.standard;
		if (model.contextWindow === window) return model;
		const cached = this.#refittedRows.get(model);
		if (cached?.contextWindow === window) return cached;
		const refitted = applyModelOverride(model, { contextWindow: window });
		this.#refittedRows.set(model, refitted);
		return refitted;
	}

	/**
	 * Applies one explicit model override, clamping KDL-governed
	 * (`clamp-context-override`) context windows to the server-honored maximum
	 * instead of widening without bound — mirroring openai/codex
	 * `with_config_overrides`. `model` is the pre-override row, so the ceiling
	 * never shrinks the request below the window that already works. Shared by
	 * every override pass (cache load and composition): overrides apply on
	 * both, so the clamp must hold on both.
	 */
	#applyModelOverrideWithClamp(model: Model<Api>, override: ModelOverride): Model<Api> {
		this.#warnUnservedOverrideKind(model, override);
		const overridden = applyModelOverride(model, override);
		if (
			override.contextWindow === undefined ||
			overridden.contextWindow === null ||
			!clampsContextOverride(overridden)
		) {
			return overridden;
		}
		const clamped = clampCodexContextWindow(model, overridden.contextWindow);
		if (clamped === overridden.contextWindow) return overridden;
		return applyModelOverride(overridden, { contextWindow: clamped });
	}

	/** Logs, once per model and kind, a `modelOverrides` kind that `applyModelOverride` ignores. */
	#warnUnservedOverrideKind(model: Model<Api>, override: ModelOverride): void {
		const unservedKind = unservedOverrideKind(model, override);
		if (unservedKind === undefined) return;
		const warningKey = `${model.provider}/${model.id}:${unservedKind}`;
		if (this.#warnedUnservedOverrideKinds.has(warningKey)) return;
		this.#warnedUnservedOverrideKinds.add(warningKey);
		logger.warn("modelOverrides kind ignored: the model's api does not serve it", {
			provider: model.provider,
			model: model.id,
			kind: unservedKind,
			api: override.api ?? model.api,
		});
	}

	#applyHardcodedModelPolicies(models: Model<Api>[]): Model<Api>[] {
		const inputs = this.#hardcodedPolicyInputs();
		return models.map(model => this.#applyHardcodedModelPolicy(model, inputs));
	}

	/** The settings and clock {@link #applyHardcodedModelPolicy} reads, captured once per composition. */
	#hardcodedPolicyInputs(): HardcodedPolicyInputs {
		return {
			extendedContext: isExtendedContextEnabledFromSettings(this.#settings),
			compactionPoints: getModelCompactionPointsFromSettings(this.#settings),
			now: Date.now(),
		};
	}

	/**
	 * Picks one of the row's window tiers: extended when the setting is on or
	 * the model's own compaction point reaches past its standard window (an
	 * explicit per-model opt-in, confirmed in the model hub). Records the tiers
	 * of the picked row when a larger window exists.
	 */
	#applyHardcodedModelPolicy(model: Model<Api>, inputs: HardcodedPolicyInputs): Model<Api> {
		// Hosts whose context window is authoritative (subscription limits that
		// carry public price tiers only as estimates) skip every inferred
		// window policy.
		if (model.contextWindowAuthoritative) return model;
		const { standard, extended, tiers } = this.#contextWindowResolution(model, inputs.now);
		if (!tiers) return inputs.extendedContext ? extended : standard;
		const optedIn = inputs.extendedContext || compactionPointReaches(inputs.compactionPoints, model, tiers.standard);
		const resolved = optedIn ? extended : standard;
		this.#policyWindowTiers.set(resolved, tiers);
		return resolved;
	}

	/**
	 * Both window resolutions of `model` and its tiers (absent when no larger
	 * window exists), memoized on the row: they depend on the row alone, so a
	 * recomposition re-resolves catalog policy only for rows that changed.
	 * Expires when a rebuild could select another dated price card.
	 */
	#contextWindowResolution(model: Model<Api>, now: number): ContextWindowResolution {
		const memo = (model as TaggedModel)[kContextWindowResolution];
		if (memo && now < memo.validUntil) return memo;
		// Without a maximum or a long-context tier both resolutions are the row
		// itself; nothing is built, so the resolution never expires.
		const maximum = resolveMaxContextWindow(model);
		const longContextThreshold = model.cost.longContext?.inputThreshold;
		if (maximum === undefined && longContextThreshold === undefined) {
			return tagModel(model, kContextWindowResolution, {
				standard: model,
				extended: model,
				tiers: undefined,
				validUntil: Number.POSITIVE_INFINITY,
			});
		}
		// Measured before the builds: a card falling due mid-build expires the memo at once.
		const validUntil = nextBuildPriceChange(model.cost, now);
		const standardBaseline =
			maximum !== undefined && model.contextWindow !== null
				? (buildModel(toModelSpec(model)).contextWindow ?? model.contextWindow)
				: undefined;
		const standard = this.#resolveContextWindowPolicies(model, false, maximum, standardBaseline);
		const extended = this.#resolveContextWindowPolicies(model, true, maximum, standardBaseline);
		const standardWindow = standard.contextWindow;
		const extendedWindow = extended.contextWindow;
		const tiers =
			standardWindow === null || extendedWindow === null || extendedWindow <= standardWindow
				? undefined
				: { standard: standardWindow, extended: extendedWindow };
		return tagModel(model, kContextWindowResolution, { standard, extended, tiers, validUntil });
	}

	#resolveContextWindowPolicies(
		model: Model<Api>,
		extendedContext: boolean,
		maximum = resolveMaxContextWindow(model),
		standardBaseline?: number,
	): Model<Api> {
		if (maximum !== undefined && model.contextWindow !== null) {
			// Only extended-window models need a fresh policy baseline: a
			// materialized cache row may carry an earlier applied window.
			// Preserve valid standard capacity when an advertised maximum is
			// smaller, without retaining an obsolete extended window.
			const standardWindow = standardBaseline ?? buildModel(toModelSpec(model)).contextWindow ?? model.contextWindow;
			if (extendedContext) {
				const window = Math.max(standardWindow, maximum);
				if (window !== model.contextWindow) {
					model = applyModelOverride(model, { contextWindow: window });
				}
			} else if (standardWindow < model.contextWindow) {
				model = withContextWindow(model, standardWindow);
			}
		}
		// Extended context off: cap models with a premium long-context price
		// tier (e.g. GPT-5.6 bills 2x input above 272K) at the standard-pricing
		// threshold so compaction fires before a request crosses into the tier.
		// Rows flagged `longContextWindowUncapped` (catalog
		// `long-context-window-uncapped`, e.g. subscription-backed hosts whose
		// tier prices are estimates) keep their full window. Explicit per-model
		// `contextWindow` overrides reapply later in composition and win over
		// this cap.
		if (!extendedContext && model.longContextWindowUncapped !== true) {
			const threshold = model.cost.longContext?.inputThreshold;
			if (threshold !== undefined && model.contextWindow !== null && model.contextWindow > threshold) {
				model = applyModelOverride(model, { contextWindow: threshold });
			}
		}
		return model;
	}

	#parseModels(config: ModelsConfig): CustomModelOverlay[] {
		const models: CustomModelOverlay[] = [];
		for (const [providerName, providerConfig] of Object.entries(config.providers ?? {})) {
			const modelDefs = providerConfig.models ?? [];
			if (modelDefs.length === 0) continue; // Override-only, no custom models
			if (providerConfig.apiKey) {
				this.#installProviderApiKey(providerName, providerConfig.apiKey);
			}
			for (const modelDef of modelDefs) {
				const providerCompat = providerConfig.disableStrictTools
					? mergeCompat(providerConfig.compat, { disableStrictTools: true })
					: providerConfig.compat;
				const model = buildCustomModelOverlay(
					providerName,
					providerConfig.baseUrl!,
					resolveProviderApi(providerConfig),
					providerConfig.headers,
					providerConfig.apiKey,
					providerConfig.authHeader,
					providerCompat,
					(providerConfig.auth as ProviderAuthMode | undefined) ?? undefined,
					providerConfig.remoteCompaction,
					modelDef as CustomModelDefinitionLike,
					resolveProviderEndpointType(providerName, providerConfig),
				);
				if (!model) continue;
				models.push(model);
			}
		}
		return models;
	}

	#modelsForProviderLookup(provider: string): Model<Api>[] {
		const full = this.#fullSnapshotForRead();
		if (full) return full;
		const normalizedProvider = provider.trim().toLowerCase();
		if (!normalizedProvider) return [];
		const cached = this.#providerLookupSnapshots.get(normalizedProvider);
		if (cached) return cached;
		const matchingProviders = new Set(
			this.#knownStaticProviders().filter(candidate => candidate.toLowerCase() === normalizedProvider),
		);
		const models = this.#composeStaticModels(matchingProviders);
		this.#providerLookupSnapshots.set(normalizedProvider, models);
		return models;
	}

	/**
	 * Composes the full catalog ahead of its first reader (the model picker),
	 * in slices ({@link runSlicedWork}) that yield the event loop: the cached
	 * provider slices, then every bundled row's window policies (memoized on
	 * the row), then the snapshot itself, which then reuses all of it. A reader
	 * arriving first just does the rest. Undefined when the catalog is already
	 * composed or the work fit in the first slice.
	 */
	prewarmCatalog(): Promise<void> | undefined {
		if (this.#hasFullSnapshot) return undefined;
		return runSlicedWork(this.#catalogPrewarmWork());
	}

	/** The work of {@link prewarmCatalog}; it may pause at every `yield` and stops once a reader composed the catalog. */
	*#catalogPrewarmWork(): Generator<void | typeof END_SLICE, void, undefined> {
		if (this.#startupCatalog?.descriptor) {
			yield END_SLICE;
			if (this.#hasFullSnapshot) return;
			const standard = this.#startupCatalog && this.#startupStandardBase(this.#startupCatalog, true);
			if (standard) {
				this.#startupCatalog = undefined;
				this.#ensureFullSnapshot(standard);
				return;
			}
		}
		const now = Date.now();
		for (const providerId of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (!this.#pendingStandardCacheProviders.has(providerId)) continue;
			// The parse is memoized per payload, so the slice load below reads the same
			// rows: their window policies are resolved here a row per step.
			const cache = readModelCache<Api>(
				this.#resolveStartupModelCacheProviderId(providerId),
				STANDARD_MODEL_CACHE_TTL_MS,
				Date.now,
				this.#cacheDbPath,
			);
			yield;
			for (const row of cache?.models ?? []) {
				if (row.provider !== providerId) continue;
				this.#prewarmModel(row, now);
				yield;
			}
			if (this.#hasFullSnapshot) return;
			if (this.#pendingStandardCacheProviders.has(providerId)) this.#getCachedStandardModels(new Set([providerId]));
			yield;
		}
		for (const provider of getBundledProviders()) {
			const providerOverride = this.#providerOverrides.get(provider);
			for (const bundled of getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[]) {
				this.#prewarmModel(
					providerOverride ? this.#overriddenBuiltInModel(bundled, providerOverride, now) : bundled,
					now,
				);
				yield;
			}
		}
		for (const discovered of [...this.#cachedDiscoverableModels, ...this.#runtimeDiscoveredModels]) {
			this.#prewarmModel(discovered, now);
			yield;
		}
		getBundledModelReferenceIndex();
		// The composition reuses all of the above but still runs as one step: let it start a slice.
		yield END_SLICE;
		if (!this.#hasFullSnapshot) this.#ensureFullSnapshot();
	}

	/** The memoized per-row work a composition does for `model`: its window policies and metric lookup keys. */
	#prewarmModel(model: Model<Api>, now: number): void {
		if (!model.contextWindowAuthoritative) this.#contextWindowResolution(model, now);
		if (!this.#catalogMetrics.isEmpty) this.#catalogMetrics.resolve(model);
	}

	/** Identity of the current full catalog snapshot. Credential availability is checked separately. */
	get catalogRevision(): object {
		return this.#models;
	}

	/**
	 * Identity of the full snapshot's available rows, including live credential, environment,
	 * keyless and disabled-provider state. Lazy projections can run arbitrary model modifiers;
	 * readers must compare the actual available rows there.
	 */
	get availableCatalogRevision(): object | undefined {
		if (!this.#hasFullSnapshot) return undefined;
		const known = this.#knownStaticProviders();
		const available = this.#createProviderAvailabilityCheck();
		const previous = this.#models[kAvailability];
		let providers: Map<string, boolean>;
		if (previous && previous.known === known) {
			providers = previous.providers;
			let changed = false;
			for (const [provider, wasAvailable] of providers) {
				const nowAvailable = available(provider);
				if (wasAvailable === nowAvailable) continue;
				providers.set(provider, nowAvailable);
				changed = true;
			}
			if (!changed) return previous;
		} else {
			// getAvailableForProviders matches requested names case-insensitively, but
			// checks credentials against the spelling on each model, including projected rows.
			const requested = new Set(known.map(provider => provider.trim().toLowerCase()).filter(Boolean));
			providers = new Map();
			for (const { provider } of this.#models) {
				if (!providers.has(provider) && requested.has(provider.toLowerCase())) {
					providers.set(provider, available(provider));
				}
			}
		}
		return (this.#models[kAvailability] = { known, providers });
	}

	/** The models.yml this registry reads (its YAML fallback when only that exists). */
	modelsConfigPath(): string {
		return this.#modelsConfigFile.path();
	}

	/**
	 * Get all models (built-in + custom) of one catalog kind.
	 * If custom config had errors, returns only built-in models. The default
	 * excludes role-specific runners so existing session callers remain chat-only.
	 * Pass `"all"` to retrieve the complete catalog.
	 */
	getAll(kind: ModelKind | "all" = "chat"): Model<Api>[] {
		const models = this.#ensureFullSnapshot();
		if (kind === "all") return models;
		let snapshots = this.#fullKindSnapshots.get(models);
		if (!snapshots) {
			snapshots = {};
			this.#fullKindSnapshots.set(models, snapshots);
		}
		const cached = snapshots[kind];
		if (cached) return cached;
		const filtered = models.filter(model => modelKind(model) === kind);
		snapshots[kind] = filtered;
		return filtered;
	}

	/**
	 * Availability predicate with per-provider memoization. Auth lookups
	 * (`authStorage.hasAuth`) and the disabled-provider set are resolved once
	 * per provider instead of once per model, which matters when filtering the
	 * full bundled catalog (thousands of models, ~50 providers).
	 */
	#createProviderAvailabilityCheck(): (provider: string) => boolean {
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const byProvider = new Map<string, boolean>();
		return provider => {
			let available = byProvider.get(provider);
			if (available === undefined) {
				// A provider whose only credential is a keyless-fallback marker
				// (empty paste at an optional-key login, e.g. `vllm-local`) is
				// configured-but-keyless: `hasAuth` no longer counts it, but its
				// models stay usable exactly like an `auth: none` endpoint's
				// (issue #12281). Implicit local providers are already covered
				// by `#keylessProviders`.
				available =
					!disabledProviders.has(provider) &&
					(this.#keylessProviders.has(provider) ||
						this.authStorage.keys.source(provider) !== undefined ||
						this.authStorage.keys.keyless(provider));
				byProvider.set(provider, available);
			}
			return available;
		};
	}

	/**
	 * True only if the offline startup catalog cannot contain an available
	 * native judge. An uninspected cache, opaque projection, or possible
	 * native row needs the authoritative startup matcher instead.
	 * @internal
	 */
	async canRuleOutNativeJudgeAtStartup(isNativeApi: (api: Api) => boolean): Promise<boolean> {
		if (
			this.#owner ||
			(await this.#pollStartupCacheCredentials()) !== false ||
			this.#backgroundRefresh ||
			this.#configuredDiscoveryInFlight.size > 0 ||
			this.#discoveryLandingTail ||
			this.#configError ||
			hasRuntimeProviderRules() ||
			this.#modelModifierCanApply()
		) {
			return false;
		}

		const isAvailable = this.#createProviderAvailabilityCheck();
		const foldedAvailable = new Set<string>();
		for (const provider of this.#knownStaticProviders()) {
			if (isAvailable(provider)) foldedAvailable.add(provider.toLowerCase());
		}
		// A single-provider lookup can group differently cased provider names.
		// Including them here can only make us fall back to the real matcher.
		const mayBeAvailable = (provider: string) => isAvailable(provider) || foldedAvailable.has(provider.toLowerCase());
		const pending: string[] = [];
		const configured = new Set<string>();
		const apiProjections = new Set<string>();
		const discoveryApiProviders = catalogAxisProviders("discoveryApi");
		for (const config of this.#discoverableProviders) {
			const { provider } = config;
			configured.add(provider);
			if (!mayBeAvailable(provider)) continue;
			if (discoveryApiProviders === null || discoveryApiProviders.has(config.discovery.type)) {
				apiProjections.add(provider);
			}
			// A configured cache already loaded by the constructor is covered
			// by the rows below. An unread (including failed) load isn't proof
			// of an absent payload.
			if (this.#providerDiscoveryStates.get(provider)?.status !== "cached") {
				pending.push(this.#configuredDiscoveryCacheProviderId(config));
			}
		}
		for (const provider of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (!mayBeAvailable(provider) || configured.has(provider)) continue;
			if (isCredentialScopedModelCacheProvider(provider)) {
				// The provider can be absent from #knownStaticProviders until
				// its current account's roster lands. Without peeking the key
				// we cannot name that namespace or prove it has no judge.
				const transport =
					this.#runtimeProviderOverrides.get(provider)?.transport ??
					this.#providerOverrides.get(provider)?.transport;
				if (transport !== "pi-native") return false;
			} else if (
				!this.#hasFullSnapshot &&
				!this.#cachedStandardModelsByProvider.has(provider) &&
				!this.#replacedCacheProviders.has(provider)
			) {
				pending.push(this.#resolveStartupModelCacheProviderId(provider));
			}
		}
		for (const provider of this.#runtimeModelManagers.keys()) {
			if (mayBeAvailable(provider)) return false;
		}
		for (const [provider, overrides] of this.#modelOverrides) {
			if (!mayBeAvailable(provider)) continue;
			for (const { api } of overrides.values()) if (api !== undefined && isNativeApi(api)) return false;
		}
		if (!areModelCacheRowsAbsent(pending, this.#cacheDbPath)) return false;

		if (this.#hasFullSnapshot) {
			return !this.#models.some(model => isNativeApi(model.api) && mayBeAvailable(model.provider));
		}

		const couldBeNative = ({ provider, api }: Pick<Model<Api>, "provider" | "api">) =>
			(isNativeApi(api) || apiProjections.has(provider)) && mayBeAvailable(provider);
		// Over-approximate: merges, header restoration, kind checks and
		// authoritative rosters can remove candidates but cannot invent a
		// native API outside the overrides and projections checked above.
		for (const rows of [
			this.#cachedDiscoverableModels,
			this.#runtimeDiscoveredModels,
			this.#customModelOverlays,
			this.#runtimeModelOverlays,
		]) {
			if (rows.some(couldBeNative)) return false;
		}
		for (const [provider, rows] of this.#cachedStandardModelsByProvider) {
			if (mayBeAvailable(provider) && rows.some(couldBeNative)) return false;
		}
		for (const provider of getBundledProviders()) {
			if (mayBeAvailable(provider) && getBundledModelSlice(provider).some(couldBeNative)) return false;
		}
		return true;
	}

	/**
	 * Read a startup role's provider-local pool when no other available roster
	 * can contribute a literal ID. Even an unavailable roster can register a
	 * global bare variant alias; inspect its unkeyed sources without composing
	 * them. A string identifies the first check requiring broader hydration.
	 * @internal
	 */
	async withStartupModelRoleCatalog<T extends object>(
		provider: string,
		selectorIds: ReadonlySet<string>,
		resolve: (models: Model<Api>[]) => T,
	): Promise<T | string> {
		// A newly adopted login could also have invalidated the startup cache
		// scope that landed the named provider; let the full pass revalidate it.
		if (this.#owner) return "conservative:mirror";
		const changed = await this.#pollStartupCacheCredentials();
		if (changed !== false)
			return changed ? "conservative:credentials-changed" : "conservative:credential-poll-failed";
		if (this.#runtimeRegistrations.length) return `conservative:registration:${this.#runtimeRegistrations[0].name}`;
		if (this.#hasFullSnapshot) return "conservative:full-snapshot";
		const isAvailable = this.#createProviderAvailabilityCheck();
		const otherAvailable = new Set<string>();
		for (const other of this.#knownStaticProviders()) {
			if (other.toLowerCase() === provider || !isAvailable(other)) continue;
			if (getBundledModelSlice(other).some(model => modelKind(model) === "chat")) {
				return `conservative:available-roster:${other}`;
			}
			otherAvailable.add(other);
		}

		const disabled = getDisabledProviderIdsFromSettings(this.#settings);
		using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
		for (const other of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (other === provider || !isCredentialScopedModelCacheProvider(other) || disabled.has(other)) continue;
			if (
				this.#providerOverrides.get(other)?.transport === "pi-native" ||
				this.#discoverableProviders.some(config => config.provider === other)
			) {
				continue;
			}
			if (isAvailable(other) || this.#hasStartupDiscoveryAuth(other))
				return `conservative:credential-scoped:${other}`;
			const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === other);
			if (!descriptor) {
				// Special managers require a key. Catalog-only managers may
				// still have an offline source.
				if (!BUILT_IN_MODEL_MANAGER_PROVIDER_IDS[other] && MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[other]) {
					return `conservative:offline-catalog:${other}`;
				}
				continue;
			}
			if (!this.#canUseDescriptorWithoutAuth(descriptor)) continue;
			const table = reviewedCollapseTable(other);
			if (table && (table.families.length > 0 || table.templates?.length))
				return `conservative:reviewed-table:${other}`;
			const options = this.#createDescriptorModelManagerOptions(descriptor, undefined);
			// Without a reviewed collapse table the offline roster contributes
			// only input IDs and recorded wire IDs as aliases. Read persisted
			// rows directly, not the manager's merge, policies, or landing.
			const staticCollision = startupRoleRowCollision(
				options.staticModels ?? getBundledModelSlice(other),
				selectorIds,
			);
			if (staticCollision) return staticCollision;
			const cache = readModelCache(
				options.cacheProviderId ?? other,
				options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
				Date.now,
				this.#cacheDbPath,
			);
			const cachedCollision = cache && startupRoleRowCollision(cache.models, selectorIds);
			if (cachedCollision) return cachedCollision;
		}

		// Keyless built-ins include runners and optional local endpoints with
		// no bundled chat rows. Their cached/configured rows can still be chat.
		const other = otherAvailable.size ? this.getAvailableForProviders(otherAvailable)[0] : undefined;
		if (other) return `conservative:available-roster:${other.provider}`;
		return resolve(this.getAvailableForProviders(new Set([provider])));
	}

	/**
	 * After full credential-cache hydration, unavailable providers have already
	 * contributed their discovery aliases. Check the inputs of the *available*
	 * composition for remaining literal/alias shadows without projecting their
	 * windows, overrides and metrics merely to select a role in another provider.
	 * Undefined proves absence; otherwise return the first collision or conservative
	 * rejection for the startup trace. Never log a selector, cache namespace or key.
	 * @internal
	 */
	hydratedStartupRoleBlocker(provider: string, selectors: ReadonlySet<string>): string | undefined {
		if (this.#owner) return "conservative:mirror";
		if (this.#runtimeRegistrations.length) return `conservative:registration:${this.#runtimeRegistrations[0].name}`;
		if (this.#hasFullSnapshot) return "conservative:full-snapshot";
		if (hasRuntimeProviderRules()) return "conservative:runtime-provider-rules";
		const isAvailable = this.#createProviderAvailabilityCheck();
		const competes = (other: string) => other.toLowerCase() !== provider && isAvailable(other);
		for (const rows of [
			this.#customModelOverlays,
			this.#runtimeModelOverlays,
			this.#cachedDiscoverableModels,
			this.#runtimeDiscoveredModels,
		]) {
			const collision = startupRoleRowCollision(rows, selectors, competes);
			if (collision) return collision;
		}
		const pending: string[] = [];
		for (const other of this.#knownStaticProviders()) {
			if (other.toLowerCase() === provider) {
				// A lookup snapshot groups case variants, while availability is
				// keyed by the registered spelling. Let the full pool separate them.
				if (!isAvailable(other)) return `conservative:provider-spelling:${other}`;
				continue;
			}
			if (!isAvailable(other)) continue;
			// Reviewed renames, Cursor's synthesized families and per-model
			// overrides can contribute spellings beyond those on the input rows.
			// Ordinary derived thinking pairs only combine two existing IDs.
			const table = reviewedCollapseTable(other);
			if (
				other === "cursor" ||
				table?.families.length ||
				table?.templates?.length ||
				this.#modelOverrides.has(other)
			) {
				const collision = startupRoleRowCollision(this.#modelsForProviderLookup(other), selectors);
				if (collision) return collision;
				continue;
			}
			const bundledCollision = startupRoleRowCollision(getBundledModelSlice(other), selectors);
			if (bundledCollision) return bundledCollision;
			const cached = this.#cachedStandardModelsByProvider.get(other);
			const cachedCollision = cached && startupRoleRowCollision(cached, selectors);
			if (cachedCollision) return cachedCollision;
			if (this.#pendingStandardCacheProviders.has(other)) {
				pending.push(this.#resolveStartupModelCacheProviderId(other));
			}
		}
		const caches = readModelCaches<Api>(pending, STANDARD_MODEL_CACHE_TTL_MS, Date.now, this.#cacheDbPath);
		for (const cache of caches.values()) {
			const collision = startupRoleRowCollision(cache.models, selectors);
			if (collision) return collision;
		}
	}

	/**
	 * Get available models for an explicit provider set without materializing
	 * unrelated cached catalogs. Startup role resolution uses this before the
	 * full model picker is needed. The default excludes role-specific runners;
	 * pass `"all"` when the caller is intentionally selecting across kinds.
	 */
	getAvailableForProviders(providers: ReadonlySet<string>, kind: ModelKind | "all" = "chat"): Model<Api>[] {
		const requested = new Set([...providers].map(provider => provider.trim().toLowerCase()).filter(Boolean));
		const isProviderAvailable = this.#createProviderAvailabilityCheck();
		const full = this.#fullSnapshotForRead();
		if (full) {
			// Both provider checks once per provider, not per model.
			const listed = new Map<string, boolean>();
			const include = this.#createAvailabilityFilter(kind);
			return full.filter(model => {
				let keep = listed.get(model.provider);
				if (keep === undefined) {
					keep = requested.has(model.provider.toLowerCase()) && isProviderAvailable(model.provider);
					listed.set(model.provider, keep);
				}
				return keep && (include?.(model) ?? true);
			});
		}
		const availableProviders = new Set(
			this.#knownStaticProviders().filter(
				provider => requested.has(provider.toLowerCase()) && isProviderAvailable(provider),
			),
		);
		// Reuse the same provider snapshot as find()/getProviderModels(). The
		// availability gate above stays live, while catalog invalidation remains
		// owned by refresh, discovery and runtime provider registration. Whole-
		// catalog modifiers can inspect live credentials, so keep reprojecting
		// those rather than extending the lifetime of their output.
		if (availableProviders.size <= 1 && !this.#modelModifierCanApply()) {
			if (!availableProviders.size) return [];
			const models = this.#modelsForProviderLookup(availableProviders.values().next().value!);
			const include = this.#createAvailabilityFilter(kind);
			return include ? models.filter(include) : models.slice();
		}
		const models = this.#composeStaticModels(availableProviders);
		const include = this.#createAvailabilityFilter(kind);
		return include ? models.filter(include) : models;
	}

	/**
	 * Get available models of one catalog kind.
	 * This is a fast auth check that doesn't refresh OAuth tokens. The default
	 * is chat-only; pass `"all"` to include authenticated and keyless runners.
	 */
	getAvailable(kind: ModelKind | "all" = "chat"): Model<Api>[] {
		if (this.#mirrorFullSnapshotPending) this.#ensureFullSnapshot();
		return this.getAvailableForProviders(new Set(this.#knownStaticProviders()), kind);
	}

	/**
	 * Check whether auth is configured for a model's provider.
	 *
	 * Mirrors the upstream `@mariozechner/pi-coding-agent` API surface so that
	 * external plugins/extensions and downstream wrappers (e.g. subagent launch
	 * paths that pre-flight auth before model resolution) can probe a model
	 * without resolving an API key. Returns true for keyless providers as well
	 * as providers with stored credentials. See issue #993.
	 *
	 * Side-effect-free and synchronous: a command-backed key (`!cmd`) counts as
	 * configured by its presence alone — the program is NOT executed — and OAuth
	 * tokens are NOT refreshed (`authStorage.hasResolvableAuth`). This is what keeps the
	 * model-switch pre-flight off the event loop's hot path; the real key
	 * (command execution + OAuth refresh) is resolved lazily per request via
	 * {@link ModelRegistry.resolver}.
	 *
	 * Cross-provider env aliases count here (`xai-oauth` can borrow `XAI_API_KEY`)
	 * so an explicit `xai-oauth/…` selector does not fail with "No API key".
	 * Default-model availability still uses {@link AuthStorage.keys.source}, which
	 * ignores that alias so SuperGrok is not auto-selected from a paid key.
	 */
	hasConfiguredAuth(model: Model<Api>): boolean {
		const keyConfig = this.#customProviderApiKeys.get(model.provider);
		return (
			keyConfig !== undefined ||
			this.#keylessProviders.has(model.provider) ||
			this.authStorage.keys.source(model.provider, { env: "aliases" }) !== undefined ||
			this.authStorage.keys.keyless(model.provider)
		);
	}

	/**
	 * Whether `provider` has a *concrete* credential — a stored login, a
	 * command/config/runtime key, or a keyless local endpoint — as opposed to a
	 * self-resolving AWS/Vertex sentinel that only signals an ambient credential
	 * *source* exists. Default-model auto-selection prefers concretely-authed
	 * providers so an ambiently-available Bedrock/Vertex provider never displaces
	 * the provider the user actually signed into. See {@link AuthStorage.keys.source}
	 * and issue #9967.
	 */
	hasConcreteAuth(provider: string): boolean {
		const keyConfig = this.#customProviderApiKeys.get(provider);
		return (
			keyConfig !== undefined ||
			this.#keylessProviders.has(provider) ||
			this.authStorage.keys.source(provider)?.concrete === true ||
			this.authStorage.keys.keyless(provider)
		);
	}

	/**
	 * Whether the provider's configured API key is resolved from a command.
	 *
	 * Callers use this to distinguish the registry's command-first resolver
	 * path from lower-priority credentials in {@link authStorage}.
	 */
	hasCommandBackedApiKey(provider: string): boolean {
		const keyConfig = this.#customProviderApiKeys.get(provider);
		return isCommandConfigValue(keyConfig);
	}

	getDiscoverableProviders(): string[] {
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		return this.#discoverableProviders
			.filter(provider => !disabledProviders.has(provider.provider))
			.map(provider => provider.provider);
	}

	/** Canonical id of a configured or extension-backed discovery provider. */
	getDiscoveryProviderId(requestedId: string): string | undefined {
		const normalized = requestedId.toLowerCase();
		for (const { provider } of this.#discoverableProviders) {
			if (provider.toLowerCase() === normalized) return provider;
		}
		for (const provider of this.#runtimeModelManagers.keys()) {
			if (provider.toLowerCase() === normalized) return provider;
		}
		return undefined;
	}

	/**
	 * Canonical id of `requestedId` when it is a built-in provider at a LiteLLM gateway
	 * (`#atGateway`), whose gateway list is the only account of some of its models. Only a cold
	 * startup resume asks for it (`sessionModelDiscoveryProviders` with `gatewayProviders`): such
	 * a resume would otherwise raise `SessionModelRestoreError` without asking the gateway for its
	 * list. `getDiscoveryProviderId`, which the startup prewalk, the retired-selector migration and
	 * a running session's switch use, does not name it.
	 */
	getGatewayProviderId(requestedId: string): string | undefined {
		const normalized = requestedId.toLowerCase();
		return Object.keys(GATEWAY_PROVIDER_APIS).find(
			providerId => providerId === normalized && this.#atGateway(providerId),
		);
	}

	/**
	 * Whether `providerId` is known to the registry: it has at least one live
	 * model, or it is configured for dynamic discovery (models.yml `discovery:`
	 * or a runtime extension provider) and is not disabled. Discovery-only
	 * providers can hold zero models at startup — cached rows never persist
	 * live auth headers (#5780), so a provider whose discovered models all
	 * carry config headers (`authHeader: true`) only materializes models after
	 * the online refresh completes.
	 */
	hasProvider(providerId: string): boolean {
		const providerModels = this.#fullSnapshotForRead() ?? this.#composeStaticModels(new Set([providerId]));
		if (providerModels.some(model => model.provider === providerId)) return true;
		if (getDisabledProviderIdsFromSettings(this.#settings).has(providerId)) return false;
		return (
			this.#discoverableProviders.some(provider => provider.provider === providerId) ||
			this.#runtimeModelManagers.has(providerId)
		);
	}

	getProviderDiscoveryState(provider: string): ProviderDiscoveryState | undefined {
		return this.#providerDiscoveryStates.get(provider);
	}

	/**
	 * Failed discovery attempts. Regular model listings report extension provider
	 * errors; an explicit refresh also reports built-in and configured providers.
	 */
	getDiscoveryFailures({ runtimeOnly }: { runtimeOnly: boolean }): ProviderDiscoveryState[] {
		const failures: ProviderDiscoveryState[] = [];
		for (const state of this.#providerDiscoveryStates.values()) {
			if (state.error !== undefined && (!runtimeOnly || this.#runtimeModelManagers.has(state.provider))) {
				failures.push(state);
			}
		}
		return failures;
	}

	/**
	 * Whether an unresolved selector on `provider` may still be supplied by
	 * discovery this process has not finished. Two states qualify:
	 * - `idle`: a config-declared provider with a cold cache has no catalog yet
	 *   (e.g. after `omp update` bumps the cache namespace, #10048).
	 * - `cached`/`unavailable` while the initial background refresh is in
	 *   flight: startup replayed a cache row or fell back to the bundled
	 *   catalog, and that refresh may still add ids (a cold namespace after an
	 *   upgrade, or a cache row keyed to another credential). With no refresh
	 *   running (an embedder that manages discovery itself) these states are
	 *   final, so unresolved selectors warn immediately.
	 */
	isProviderDiscoveryPending(provider: string): boolean {
		const status = this.#providerDiscoveryStates.get(provider)?.status;
		if (status === "idle") return true;
		if (status !== "cached" && status !== "unavailable") return false;
		return this.#backgroundRefresh !== undefined && !this.#initialRefreshSettled;
	}

	/**
	 * Find a model by provider and ID. A provider disabled in settings has no
	 * models to find: every caller that falls back to a literal lookup when
	 * availability-filtered resolution misses (retry fallback candidates,
	 * advisors, restored and CLI models) would otherwise reach it anyway.
	 */
	find(provider: string, modelId: string): Model<Api> | undefined {
		if (this.#isProviderDisabled(provider)) return undefined;
		return resolveProviderModelReference(provider, modelId, this.#modelsForProviderLookup(provider));
	}

	/** Whether settings disable `provider` (`disabledProviders`). */
	#isProviderDisabled(provider: string): boolean {
		return getDisabledProviderIdsFromSettings(this.#settings).has(provider);
	}

	/**
	 * One provider's full catalog (every kind, credentials ignored) without
	 * materializing the whole bundled catalog. Startup validation of
	 * provider-qualified selectors uses this: `getAll()` composes ~5k models
	 * through the compat classifier, which costs ~80ms on the first paint path.
	 */
	getProviderModels(provider: string): Model<Api>[] {
		const normalizedProvider = provider.trim().toLowerCase();
		return this.#modelsForProviderLookup(provider).filter(
			model => model.provider.toLowerCase() === normalizedProvider,
		);
	}

	/**
	 * Provider-level base URL: explicit runtime/config overrides first, then the
	 * first chat model that defines one, then any model that does.
	 *
	 * The overrides lead because a model-derived answer is only available once
	 * discovery has populated the registry. `omp usage` builds a `ModelRegistry`
	 * and probes credentials immediately, and providers whose roster is
	 * discovery-only (no bundled rows) have no model to read a URL from at that
	 * point — so deriving solely from models returned `undefined` cache-cold and
	 * let a usage probe send a proxy-scoped key to the provider's canonical host.
	 *
	 * Chat rows lead the model fallback because non-chat rows may live on their
	 * own endpoint: OpenCode Go seeds its Jev judge on `/inference/systemone`,
	 * which serves no `/v1/usage` (#20581). Judge-only providers still resolve
	 * through their judge rows.
	 */
	getProviderBaseUrl(provider: string): string | undefined {
		const override =
			this.#runtimeProviderOverrides.get(provider)?.baseUrl ?? this.#providerOverrides.get(provider)?.baseUrl;
		if (override !== undefined) return override;
		let fallback: string | undefined;
		for (const model of this.#modelsForProviderLookup(provider)) {
			if (model.provider !== provider || !model.baseUrl) continue;
			if (modelKind(model) === "chat") return model.baseUrl;
			fallback ??= model.baseUrl;
		}
		return fallback;
	}

	/**
	 * Materialize provider-level config headers for one outbound request.
	 * Catalog inspection never executes command-backed values.
	 */
	async getProviderHeaders(provider: string): Promise<Record<string, string> | undefined> {
		const resolver = createConfigHeaderResolver([
			this.#providerOverrides.get(provider)?.headers,
			this.#runtimeProviderOverrides.get(provider)?.headers,
		]);
		return await resolver?.();
	}

	/** Materialize a model's complete configured header chain for one request. */
	async resolveModelHeaders(model: Model<Api>, signal?: AbortSignal): Promise<Record<string, string> | undefined> {
		if (model.resolveHeaders) return await model.resolveHeaders(signal);
		return model.headers ? { ...model.headers } : undefined;
	}

	#isKeylessProvider(provider: string): boolean {
		return (
			(this.#keylessProviders.has(provider) || this.authStorage.keys.keyless(provider)) &&
			this.authStorage.keys.source(provider) === undefined
		);
	}

	/** Resolve a model's request credential or the no-auth sentinel. */
	async getApiKey(
		model: Model<Api>,
		sessionId?: string,
		options?: { signal?: AbortSignal },
	): Promise<string | undefined> {
		// A disabled provider gets no credential, so no request reaches it however
		// its model was obtained.
		if (this.#isProviderDisabled(model.provider)) return undefined;
		if (this.#isKeylessProvider(model.provider)) {
			return kNoAuth;
		}
		return this.authStorage.keys.get(model.provider, sessionId, {
			baseUrl: model.baseUrl,
			modelId: model.id,
			accountIds: model.accountAccess && Object.keys(model.accountAccess),
			signal: options?.signal,
		});
	}

	/** Resolve request authentication through the historical Pi extension facade. */
	async getApiKeyAndHeaders(model: Model<Api>): Promise<ResolvedRequestAuth> {
		try {
			const apiKey = await this.getApiKey(model);
			if (apiKey === undefined) {
				return { ok: false, error: `No API key found for "${model.provider}"` };
			}
			const headers = await this.getProviderHeaders(model.provider);
			return { ok: true, apiKey, headers };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	/**
	 * Resolve a provider's credential or the no-auth sentinel, for availability
	 * checks. A transient OAuth refresh failure resolves `undefined` (like
	 * `authStorage.keys.get`); request paths use
	 * {@link getApiKeyWithCredentialForProvider}, which surfaces it.
	 *
	 * `options.forceRefresh` re-mints the session-sticky OAuth token even when
	 * the cached copy still looks valid. `options.signal` is threaded into any
	 * broker-bound refresh.
	 */
	async getApiKeyForProvider(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<string | undefined> {
		try {
			return (await this.getApiKeyWithCredentialForProvider(provider, sessionId, options))?.apiKey;
		} catch (error) {
			if (error instanceof OAuthRefreshUnavailableError) return undefined;
			throw error;
		}
	}

	/**
	 * Resolve a provider's request credential or the no-auth sentinel.
	 *
	 * `options.forceRefresh` powers step (b) of the auth-retry policy. Rejects
	 * with `OAuthRefreshUnavailableError` (transient, retryable) when OAuth
	 * refresh failed with a retryable error and nothing else can serve.
	 */
	async getApiKeyWithCredentialForProvider(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<ResolvedApiKey | undefined> {
		if (this.#isProviderDisabled(provider)) return undefined;
		if (options?.forceRefresh) this.#invalidateProviderCommandConfigs(provider);
		if (this.#isKeylessProvider(provider)) {
			return { apiKey: kNoAuth };
		}
		const model = options?.modelId ? this.find(provider, options.modelId) : undefined;
		const accountAccess = model?.accountAccess;
		return this.authStorage.keys.getWithCredential(provider, sessionId, {
			baseUrl: options?.baseUrl,
			modelId: options?.modelId,
			accountIds: accountAccess && Object.keys(accountAccess),
			serviceTier: options?.serviceTier,
			serviceTierAccounts: model && serviceTierOffersByAccount(model, options?.serviceTier),
			forceRefresh: options?.forceRefresh,
			refreshReason: options?.refreshReason,
			rejectedAccessToken: options?.rejectedAccessToken,
			signal: options?.signal,
		});
	}

	/**
	 * Build an {@link ApiKeyResolver} implementing the central a/b/c auth-retry
	 * policy. Accepts a provider id with options, or a model with an optional
	 * session id (`resolver(model, sessionId)`) which derives `baseUrl`/`modelId`
	 * from the model. Callers that need the initial key for a guard can call
	 * `resolveApiKeyOnce(resolver)`.
	 */
	resolver(provider: string, options?: ApiKeyResolverOptions): ApiKeyResolver;
	resolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver;
	resolver(target: string | ApiKeyResolverModel, optionsOrSessionId?: ApiKeyResolverOptions | string): ApiKeyResolver {
		const options = typeof optionsOrSessionId === "string" ? { sessionId: optionsOrSessionId } : optionsOrSessionId;
		if (typeof target === "string") {
			return createApiKeyResolver(this, target, options);
		}
		return createApiKeyResolver(this, target.provider, {
			...options,
			baseUrl: target.baseUrl,
			modelId: target.id,
		});
	}

	async #peekApiKeyForProvider(provider: string, options?: AuthPeekOptions): Promise<string | undefined> {
		if (this.#keylessProviders.has(provider) && this.authStorage.keys.source(provider) === undefined) {
			return kNoAuth;
		}
		return this.authStorage.keys.peek(provider, options);
	}

	/** The extension web search registered for `provider`'s models, which the web search tool runs in place of their grounding backend. */
	getProviderWebSearch(provider: string): ProviderConfigInput["webSearch"] {
		return this.#runtimeWebSearches.get(provider);
	}

	/** Whether a model uses OAuth credentials. Kept separate from subscription billing for cache-tier decisions. */
	isUsingOAuth(model: Model<Api>): boolean {
		return this.authStorage.credentials.hasOAuth(model.provider);
	}

	/** Whether a model's credentials represent subscription billing. */
	isUsingSubscription(model: Model<Api>): boolean {
		return this.authStorage.credentials.hasSubscription(model.provider);
	}

	#clearRuntimeProviderState(providerName: string): void {
		const owner = this.#discoveryOwner(providerName);
		this.#runtimeProviderApiKeys.delete(providerName);
		this.#runtimeProviderOverrides.delete(providerName);
		this.#runtimeAddressHeaders.delete(providerName);
		this.#independentRuntimeRoutes.delete(providerName);
		this.#runtimeCommandConfigsByProvider.delete(providerName);
		this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(overlay => overlay.provider !== providerName);
		this.#runtimeEndpointProbes.delete(providerName);
		if (!this.#configEndpointProbes.has(providerName)) this.#detectedEndpointTypes.delete(providerName);
		this.#runtimeModelManagers.delete(providerName);
		this.#runtimeModelModifiers.delete(providerName);
		this.#lastModelModifierWarnings.delete(providerName);
		// A credential-scoped built-in provider (e.g. opencode-go) populates its
		// slice of #runtimeDiscoveredModels from startup cache hydration, not from
		// this extension. #reloadStaticModels excludes credential-scoped providers
		// from synchronous cache loading and refreshRuntimeProviders only refetches
		// registered managers, so neither restores that slice — discarding it here
		// makes account-specific models vanish until a full refresh. Keep it for
		// credential-scoped providers; discard for everyone else, where the slice is
		// the extension's own discovery (or a non-credential-scoped built-in slice
		// that baked this provider's now-removed override and must be recomposed).
		if (!isCredentialScopedModelCacheProvider(providerName)) {
			this.#runtimeDiscoveredModels = this.#runtimeDiscoveredModels.filter(model => model.provider !== providerName);
			this.#runtimeAuthoritativeProviders.delete(providerName);
			this.#providerDiscoveryStates.delete(providerName);
		}
		this.#invalidateProviderModelCache(providerName);
		this.#runtimeRegistrations = this.#runtimeRegistrations.filter(change => change.name !== providerName);
		// Hooks and rules are per-thread module state: a mirror drops its own copies too.
		setProviderHooks(providerName, undefined);
		this.#runtimeWebSearches.delete(providerName);
		this.#runtimeDiscoveries.delete(providerName);
		setRuntimeProviderRule(providerName, undefined);
		// A pass still running for the removed endpoint or extension fetcher lands nothing. Compared
		// once every runtime part is gone: removing a `discoverModels` hook can move the provider onto
		// its gateway (`#atGateway`), and the hook's held answer must not land there.
		this.#supersedeMovedDiscovery(providerName, owner);
		this.#abortMovedConfiguredPasses();
		if (this.#owner) return;
		this.authStorage.keys.removeConfig(providerName);
		this.authStorage.usage.removeProvider(providerName);
		this.authStorage.credentials.removeSource(providerName);
	}

	/**
	 * Remove custom API/OAuth registrations for one or more extension sources.
	 * The model catalog is rebuilt once, however many sources are cleared.
	 */
	clearSourceRegistrations(sourceIds: string | Iterable<string>): void {
		if (this.#ignoreMirrorLocalChange("clearSourceRegistrations")) return;
		const ids = typeof sourceIds === "string" ? [sourceIds] : [...sourceIds];
		this.#runtimeChange({ kind: "clearSources", sourceIds: ids }, () => this.#clearSourceRegistrations(ids));
	}

	#clearSourceRegistrations(sourceIds: readonly string[]): void {
		let cleared = false;
		for (const sourceId of sourceIds) {
			unregisterCustomApis(sourceId);
			unregisterOAuthProviders(sourceId);
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId);
			if (!sourceProviders || sourceProviders.size === 0) {
				continue;
			}
			// A mirror restores the owner's already-landed discovery layer after replay.
			// Don't read every startup cache (and ask main for keys) just to discard it.
			if (!this.#owner) this.#ensureFullSnapshot();
			this.#runtimeProvidersBySource.delete(sourceId);
			for (const providerName of sourceProviders) {
				if (this.#runtimeProviderSourceByName.get(providerName) !== sourceId) {
					continue;
				}
				this.#runtimeProviderSourceByName.delete(providerName);
				this.#clearRuntimeProviderState(providerName);
			}
			cleared = true;
		}
		if (cleared) {
			this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
			this.#resumeEndpointRosterRefresh();
		}
	}

	/**
	 * Remove one extension-registered provider and restore its static models.
	 */
	unregisterProvider(providerName: string): void {
		if (this.#ignoreMirrorLocalChange("unregisterProvider")) return;
		this.#runtimeChange({ kind: "unregister", name: providerName }, () => this.#unregisterProvider(providerName));
	}

	#unregisterProvider(providerName: string): void {
		const sourceId = this.#runtimeProviderSourceByName.get(providerName);
		if (sourceId) {
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId);
			sourceProviders?.delete(providerName);
			if (sourceProviders?.size === 0) {
				this.#runtimeProvidersBySource.delete(sourceId);
			}
			this.#runtimeProviderSourceByName.delete(providerName);
		}
		unregisterOAuthProvider(providerName);
		if (!this.#owner) this.#ensureFullSnapshot();
		this.#clearRuntimeProviderState(providerName);
		this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
		this.#resumeEndpointRosterRefresh();
	}

	/**
	 * Remove registrations for extension sources that are no longer active.
	 */
	syncExtensionSources(activeSourceIds: string[]): void {
		if (this.#ignoreMirrorLocalChange("syncExtensionSources")) return;
		const ids = [...activeSourceIds];
		this.#runtimeChange({ kind: "syncSources", activeSourceIds: ids }, () => this.#syncExtensionSources(ids));
	}

	#syncExtensionSources(activeSourceIds: readonly string[]): void {
		const activeSources = new Set(activeSourceIds);
		const inactiveSources = [...this.#registeredProviderSources].filter(sourceId => !activeSources.has(sourceId));
		this.#clearSourceRegistrations(inactiveSources);
		for (const sourceId of inactiveSources) {
			this.#registeredProviderSources.delete(sourceId);
		}
	}

	/**
	 * Register a provider dynamically (from extensions).
	 *
	 * If provider has models: replaces all existing models for this provider.
	 * If provider has only baseUrl/headers: overrides existing models' URLs.
	 * If provider has streamSimple: registers a custom API streaming function.
	 * If provider has oauth: registers OAuth provider for /login support.
	 */
	registerProvider(providerName: string, config: ProviderConfigInput, sourceId?: string): void {
		if (this.#ignoreMirrorLocalChange("registerProvider")) return;
		this.#runtimeChange({ kind: "register", name: providerName, config, sourceId }, () =>
			this.#registerProvider(providerName, config, sourceId),
		);
	}

	/**
	 * Whether a runtime registration call on this registry is dropped because it
	 * is a mirror: its owner holds every runtime registration (worker-side
	 * extension instances re-bound from the owner's prepared extensions repeat
	 * what the owner already registered) and pushes them through
	 * {@link applyMirrorBatch}, so the owner stays the single source of truth.
	 */
	#ignoreMirrorLocalChange(method: string): boolean {
		if (!this.#owner) return false;
		logger.debug(`ModelRegistry.${method} ignored on a mirror registry; its owner holds runtime registrations`);
		return true;
	}

	#registerProvider(providerName: string, input: ProviderConfigInput, sourceId: string | undefined): void {
		// A baseUrl loses surrounding space, and a blank one means unset, as in models.yml.
		const config = withTrimmedBaseUrl({ ...input, models: input.models?.map(withTrimmedBaseUrl) });
		const endpoint = this.#endpointRosterIdentity(providerName);
		const owner = this.#discoveryOwner(providerName);
		const previousSource = this.#runtimeModelManagers.get(providerName)?.sourceId;
		const inferredBefore = this.#activeConfiguredDiscoveries().some(p => p.provider === providerName);
		this.#applyProviderRegistration(providerName, config, sourceId);
		this.#resumeEndpointRosterRefresh();
		this.#supersedeMovedDiscovery(providerName, owner);
		this.#abortMovedConfiguredPasses();
		// An extension that supplies the provider's models, by its own fetcher or as a list, replaces its
		// inferred discovery (a models.yml entry with a vendor protocol and an address but no list) even at
		// the same endpoint: the inferred rows, cached and live, go with it. So does a fetcher from a new
		// source over an inferred entry; re-registering a fetcher from the same source keeps its listed
		// models until the next refresh.
		const inferredEntry =
			this.#discoverableProviders.some(p => p.provider === providerName && p.vendorProtocol) &&
			!this.#discoverableProviders.some(p => p.provider === providerName && !p.vendorProtocol);
		const inferredReplaced =
			(inferredBefore && !this.#activeConfiguredDiscoveries().some(p => p.provider === providerName)) ||
			(inferredEntry &&
				this.#runtimeModelManagers.has(providerName) &&
				previousSource !== this.#runtimeModelManagers.get(providerName)?.sourceId);
		if (this.#endpointRosterIdentity(providerName) === endpoint && !inferredReplaced) return;
		this.#dropDiscoveredRoster(providerName);
		// A move onto or off a gateway changes the cache row that holds the roster
		// (`#resolveStartupModelCacheProviderId`): read that row again, as a reload and a worker do.
		const gatewayMove = owner.atGateway || this.#atGateway(providerName);
		if (gatewayMove && STARTUP_MODEL_CACHE_PROVIDER_IDS.includes(providerName)) {
			this.#pendingStandardCacheProviders.add(providerName);
		}
		if (this.#hasFullSnapshot) {
			const providers = new Set([providerName]);
			this.#baseModels = this.#mergeResolvedModels(
				dropProviderModels(this.#baseModels, providers),
				this.#composeBaseModels(providers),
			);
			this.#unprojectedModels = this.#projectBaseModels(this.#baseModels);
			this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
		}
		this.#invalidateProviderModelCache(providerName);
	}

	/**
	 * Endpoint and key of a redirected provider, whether its list comes from the vendor manager or an
	 * extension; at a LiteLLM gateway, the gateway's own row (`#gatewayRosterCacheProviderId`).
	 */
	#endpointRosterIdentity(providerId: string): string | undefined {
		if (this.#atGateway(providerId)) return this.#gatewayRosterCacheProviderId(providerId, providerId);
		return this.#atRedirectedEndpoint(providerId)
			? this.#endpointRosterCacheProviderId(providerId, providerId)
			: undefined;
	}

	/**
	 * What answers for a provider's roster: its extension's own `fetchDynamicModels` (a runtime model
	 * manager), else the endpoint and key it takes its roster from, else (undefined) its vendor's catalog;
	 * and whether that endpoint is a LiteLLM gateway whose own list it takes (`#atGateway`).
	 */
	#discoveryOwner(providerId: string): DiscoveryOwner {
		return {
			manager: this.#runtimeModelManagers.get(providerId),
			endpoint: this.#endpointRosterIdentity(providerId),
			atGateway: this.#atGateway(providerId),
		};
	}

	/**
	 * Moves `providerId` to a new discovery generation when what answers for its roster is no longer
	 * `before`: a pass still running for the old owner (the built-in manager, an earlier fetcher, an
	 * endpoint now left) asks, writes and lands nothing. Its requests still in flight and its cache
	 * writes still queued are aborted (`#ownerSignal`). Returns whether it moved.
	 */
	#supersedeMovedDiscovery(providerId: string, before: DiscoveryOwner): boolean {
		const after = this.#discoveryOwner(providerId);
		if (
			after.manager === before.manager &&
			after.endpoint === before.endpoint &&
			after.atGateway === before.atGateway
		) {
			return false;
		}
		const generation = (this.#endpointGenerations.get(providerId) ?? 0) + 1;
		this.#endpointGenerations.set(providerId, generation);
		this.#ownerAborts.get(providerId)?.abort(new DOMException("the provider's roster owner moved", "AbortError"));
		this.#ownerAborts.delete(providerId);
		return true;
	}

	/**
	 * Aborts each configured discovery pass whose entry left the address or key it started with.
	 * The abort stops later list requests and cancels a cache write still waiting to commit.
	 */
	#abortMovedConfiguredPasses(): void {
		for (const pass of this.#configuredPasses) {
			if (!pass.onRoute()) pass.route.abort(new DOMException("the provider entry moved", "AbortError"));
		}
	}

	/**
	 * Aborts once `providerId`'s roster owner moves past `generation` (`#supersedeMovedDiscovery`).
	 * The pass shares the signal with its requests and cache writer.
	 */
	#ownerSignal(providerId: string, generation: number): AbortSignal {
		if ((this.#endpointGenerations.get(providerId) ?? 0) !== generation) {
			return AbortSignal.abort(new DOMException("the provider's roster owner moved", "AbortError"));
		}
		let controller = this.#ownerAborts.get(providerId);
		if (!controller) {
			controller = new AbortController();
			this.#ownerAborts.set(providerId, controller);
		}
		return controller.signal;
	}

	/** `fetchImpl`, sending nothing once `owner` aborts: a request for a roster owner the provider has left. */
	#sendForOwner(fetchImpl: FetchImpl, owner: AbortSignal): FetchImpl {
		const send = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			owner.throwIfAborted();
			return fetchImpl(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, owner]) : owner });
		};
		return Object.assign(send, { preconnect: fetchImpl.preconnect });
	}

	/** Forgets the provider's discovered roster, so its catalog is offered until its discovery answers again. */
	#dropDiscoveredRoster(providerName: string): void {
		if (this.#discoverableProviders.some(p => p.provider === providerName && p.vendorProtocol)) {
			this.#cachedDiscoverableModels = this.#cachedDiscoverableModels.filter(
				model => model.provider !== providerName,
			);
		}
		this.#runtimeDiscoveredModels = this.#runtimeDiscoveredModels.filter(model => model.provider !== providerName);
		this.#runtimeAuthoritativeProviders.delete(providerName);
		this.#cachedStandardModelsByProvider.delete(providerName);
		this.#cachedAuthoritativeProviders.delete(providerName);
		this.#providerDiscoveryStates.delete(providerName);
	}

	#applyProviderRegistration(providerName: string, config: ProviderConfigInput, sourceId: string | undefined): void {
		if (config.streamSimple && !config.api) {
			throw new Error(`Provider ${providerName}: "api" is required when registering streamSimple.`);
		}

		validateProviderConfiguration(
			providerName,
			{
				baseUrl: config.baseUrl,
				headers: config.headers,
				apiKey: config.apiKey,
				api: config.api,
				type: config.type,
				oauthConfigured: Boolean(config.oauth),
				models: (config.models ?? []) as ProviderValidationModel[],
			},
			"runtime-register",
		);

		if (config.streamSimple && config.api) {
			const streamSimple = config.streamSimple;
			registerCustomApi(config.api, streamSimple, sourceId, (model, context, options) =>
				streamSimple(model, context, options as SimpleStreamOptions),
			);
		}

		if (config.oauth) {
			registerOAuthProvider({
				...config.oauth,
				id: providerName,
				sourceId,
			});
		}

		if (config.stream || config.generateImage) {
			const hooks: ProviderHooks = { ...getProviderHooks(providerName) };
			if (config.stream) hooks.stream = config.stream;
			if (config.generateImage) hooks.generateImage = config.generateImage;
			setProviderHooks(providerName, hooks);
		}
		if (config.webSearch) this.#runtimeWebSearches.set(providerName, config.webSearch);
		if (config.discoverModels) this.#runtimeDiscoveries.set(providerName, config.discoverModels);
		// Rules change how every model of the provider builds; the rebuild below re-resolves them.
		if (config.rules) setRuntimeProviderRule(providerName, config.rules);

		let sourceHandoff = false;
		if (sourceId) {
			this.#registeredProviderSources.add(sourceId);
			const previousSourceId = this.#runtimeProviderSourceByName.get(providerName);
			if (previousSourceId && previousSourceId !== sourceId) {
				const previousProviders = this.#runtimeProvidersBySource.get(previousSourceId);
				previousProviders?.delete(providerName);
				if (previousProviders && previousProviders.size === 0) {
					this.#runtimeProvidersBySource.delete(previousSourceId);
				}
				this.#clearRuntimeProviderState(providerName);
				sourceHandoff = true;
			}
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId) ?? new Set<string>();
			sourceProviders.add(providerName);
			this.#runtimeProvidersBySource.set(sourceId, sourceProviders);
			this.#runtimeProviderSourceByName.set(providerName, sourceId);
		}
		if (sourceHandoff || config.rules) {
			this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
		}

		// Extension usage providers override built-ins/configured resolvers for the
		// provider lifetime. #clearRuntimeProviderState removes this override when
		// the owning extension is unregistered or replaced.
		if (config.usage && !this.#owner) {
			this.authStorage.usage.setProvider(providerName, config.usage, config.apiKey);
		}
		// Lent logins live in the owner's AuthStorage, which mirrors resolve keys through.
		if (config.credentials && !this.#owner) {
			this.authStorage.credentials.setSource(providerName, config.credentials);
		}
		const previousGateway = config.models?.length ? this.#piNativeGateway(providerName) : undefined;
		if (config.apiKey) {
			// A provider that owns a /login flow must not let its default key
			// reference shadow the credential that login stores. Its apiKey is
			// typically an env-var name; unset, it resolves to its literal text
			// and would otherwise be sent (and passed to fetchDynamicModels)
			// instead of the saved key.
			const fallback = config.oauth !== undefined;
			this.#installProviderApiKey(providerName, config.apiKey, { fallback });
			// Persist runtime API keys so they survive #reloadStaticModels() cycles
			this.#runtimeProviderApiKeys.set(providerName, { keyConfig: config.apiKey, fallback });
		}
		this.#recordRuntimeCommandConfigs(providerName, config);
		const probeBaseUrl = endpointTypeProbeBaseUrl(providerName, config);
		if (probeBaseUrl) {
			this.#runtimeEndpointProbes.set(providerName, { baseUrl: probeBaseUrl, headers: config.headers, config });
			const detected = readEndpointTypeDetection(providerName, probeBaseUrl, this.#cacheDbPath)?.type;
			if (detected === undefined) this.#detectedEndpointTypes.delete(providerName);
			else this.#detectedEndpointTypes.set(providerName, detected);
		} else if (this.#runtimeEndpointProbes.delete(providerName) && !this.#configEndpointProbes.has(providerName)) {
			this.#detectedEndpointTypes.delete(providerName);
		}
		let { baseUrl, transport } = config;
		const independent = this.#independentRuntimeRoutes.get(providerName);
		if (config.models?.length) {
			// Keep ordinary per-model URLs on the overlays. Only a pi-native
			// transport (provider-wide), or an independent override, replaces them.
			const existing = this.#runtimeProviderOverrides.get(providerName);
			transport ??= independent?.transport;
			baseUrl = independent?.baseUrl ?? (transport ? baseUrl : undefined);
			if (existing || transport) {
				this.#runtimeProviderOverrides.set(providerName, {
					...existing,
					baseUrl,
					transport,
					apiKey: config.apiKey ?? existing?.apiKey,
				});
			}
			const gateway = this.#piNativeGateway(providerName);
			if (previousGateway?.baseUrl !== gateway?.baseUrl || previousGateway?.apiKey !== gateway?.apiKey) {
				// An offline refresh may find no row for the new bearer. Don't keep
				// the old gateway's authoritative roster in memory in that case.
				this.#runtimeDiscoveredModels = this.#runtimeDiscoveredModels.filter(
					model => model.provider !== providerName,
				);
				this.#runtimeAuthoritativeProviders.delete(providerName);
				this.#cachedStandardModelsByProvider.delete(providerName);
				this.#cachedAuthoritativeProviders.delete(providerName);
				this.#providerDiscoveryStates.delete(providerName);
			}
		} else if (baseUrl !== undefined || transport !== undefined) {
			this.#independentRuntimeRoutes.set(providerName, {
				baseUrl: baseUrl ?? independent?.baseUrl,
				transport: transport ?? independent?.transport,
			});
		}

		if (config.models && config.models.length > 0) {
			// Build model overlays that persist across refresh() cycles
			const newOverlays: CustomModelOverlay[] = [];
			for (const modelDef of config.models) {
				const overlay = buildCustomModelOverlay(
					providerName,
					config.baseUrl!,
					resolveProviderApi(config),
					config.headers,
					config.apiKey,
					config.authHeader,
					config.compat,
					undefined,
					config.remoteCompaction,
					modelDef as CustomModelDefinitionLike,
					resolveProviderEndpointType(providerName, config, this.#detectedEndpointTypes.get(providerName)),
				);
				if (!overlay) {
					throw new Error(`Provider ${providerName}, model ${modelDef.id}: no "api" specified.`);
				}
				newOverlays.push(overlay);
			}
			// Store as runtime overlays so they survive #reloadStaticModels()
			this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(m => m.provider !== providerName);
			this.#runtimeModelOverlays.push(...newOverlays);

			// A modifier is explicitly a whole-catalog transform and may throw
			// based on another provider's models. Preserve registration-time
			// execution/error reporting by materializing only for this case, and
			// only once a credential lets the hook run at all.
			if (
				config.oauth?.modifyModels &&
				!this.#hasFullSnapshot &&
				!this.#mirrorFullSnapshotPending &&
				this.authStorage.credentials.getOAuth(providerName)
			) {
				if (this.#owner) this.#mirrorFullSnapshotPending = true;
				else logger.time(`modelRegistry:materializeModifier:${providerName}`, () => this.#ensureFullSnapshot());
			}
			if (config.oauth?.modifyModels) {
				this.#runtimeModelModifiers.set(providerName, config.oauth.modifyModels);
			} else {
				this.#runtimeModelModifiers.delete(providerName);
			}
			if (!this.#hasFullSnapshot) {
				// Lazy compositions read runtime overlays directly. A whole-catalog
				// modifier can affect providers beyond its owner, so discard every
				// provider slice; an ordinary overlay only invalidates its provider.
				if (config.oauth?.modifyModels) {
					this.#knownProviderNames = undefined;
					this.#staticProjection = undefined;
					this.#providerLookupSnapshots.clear();
					this.#internedStaticModels.clear();
				} else {
					this.#invalidateProviderModelCache(providerName);
				}
			} else {
				// Update the unprojected snapshot, then rerun every whole-catalog
				// projection exactly once. A hook may inspect or suppress another provider's models.
				// The snapshot is projected as a refresh projects it, re-adding this
				// provider's runtime overlays to the base, so its configured overrides
				// apply from the moment it registers.
				this.#baseModels = this.#baseModels.filter(model => model.provider !== providerName);
				this.#unprojectedModels = this.#projectBaseModels(this.#baseModels);
				this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
				this.#invalidateProviderModelCache(providerName);
			}
			if (!config.fetchDynamicModels) return;
		}

		if (config.fetchDynamicModels) {
			const fetcher = config.fetchDynamicModels;
			// The registration's own address, part of the cache's identity; rows take their root at each read.
			const providerBaseUrl = config.baseUrl ?? "";
			const providerApi = resolveProviderApi(config);
			const providerCompat = config.compat;
			const keyConfig =
				config.apiKey ??
				this.#runtimeProviderApiKeys.get(providerName)?.keyConfig ??
				this.#providerOverrides.get(providerName)?.apiKey ??
				"";
			const managerOptions: ModelManagerOptions<Api> = {
				providerId: providerName as Parameters<typeof createModelManager>[0]["providerId"],
				staticModels: [],
				cacheDbPath: this.#cacheDbPath,
				// A runtime discovery owns its cache by extension source, endpoint and configured key.
				cacheProviderId: resolveEndpointModelCacheProviderId(providerName, "runtime-v3", {
					baseUrl: providerBaseUrl,
					apiKey: keyConfig,
					source: sourceId ?? "",
				}),
				shouldWriteCache: () => this.#runtimeModelManagers.get(providerName)?.options === managerOptions,
				dynamicModelsAuthoritative: true,
				fetchDynamicModels: async () => {
					const apiKey = await this.#peekApiKeyForProvider(providerName);
					const resolvedKey = isAuthenticated(apiKey) ? apiKey : undefined;
					const modelDefs = await withModelDiscoveryTimeout(RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS, () =>
						fetcher(resolvedKey),
					);
					// Dynamic rows can carry `!command` headers that are not on the
					// registerProvider() config; track them so F5 / 401 can evict the cache.
					this.#recordRuntimeModelHeaderCommands(providerName, modelDefs);
					const results: Model<Api>[] = [];
					for (const row of modelDefs) {
						// A row with no API of its own or the registration's builds no model.
						const api = row.api ?? providerApi;
						if (!api) continue;
						// A row with no root of its own takes the registration's address, as before; it is
						// part of this cache's identity, so a cached row cannot outlive it. A models.yml URL is
						// applied to every fetched and restored row as it is published (`#discoverWithModelManager`),
						// so one since scoped away or removed cannot survive in the cache.
						const modelDef = { ...row, baseUrl: withTrimmedBaseUrl(row).baseUrl ?? providerBaseUrl };
						// Provider-level headers/authHeader stay off live rows: this
						// registration's #runtimeProviderOverrides entry applies them at
						// projection. Baked in, every row would be header-bearing, which the
						// model cache cannot persist, so a failed refresh would find no
						// restorable rows and empty the catalog (#18227).
						const overlay = buildCustomModelOverlay(
							providerName,
							modelDef.baseUrl,
							api,
							undefined,
							undefined,
							undefined,
							providerCompat,
							undefined,
							config.remoteCompaction,
							modelDef as CustomModelDefinitionLike,
							resolveProviderEndpointType(providerName, config, this.#detectedEndpointTypes.get(providerName)),
						);
						if (!overlay) continue;
						// Static registrations fail validation on this mismatch; a live row is dropped instead.
						if (overlay.kind !== undefined && !apiServesKind(overlay.api, overlay.kind)) {
							logger.warn("fetchDynamicModels row dropped: its api does not serve its kind", {
								provider: providerName,
								model: overlay.id,
								kind: overlay.kind,
								api: overlay.api,
							});
							continue;
						}
						results.push(finalizeCustomModel(overlay, { useDefaults: true }));
					}
					return results.map(toModelSpec);
				},
			};
			this.#runtimeManagerOptions.add(managerOptions);
			this.#runtimeModelManagers.set(providerName, { options: managerOptions, sourceId: sourceId ?? "" });
			// Discovery is driven by refreshRuntimeProviders() after the drain — not
			// here, so registration has no network side effect and callers can await.
		}

		if (
			config.baseUrl ||
			config.headers ||
			config.apiKey ||
			config.authHeader !== undefined ||
			config.remoteCompaction !== undefined ||
			config.transport !== undefined
		) {
			const transportOverride = {
				baseUrl,
				headers: config.headers,
				apiKey: config.apiKey,
				authHeader: config.authHeader,
				remoteCompaction: config.remoteCompaction,
				transport,
			};
			const nextRuntimeOverride = this.#mergeProviderOverride(
				this.#runtimeProviderOverrides.get(providerName),
				transportOverride,
			);
			this.#runtimeProviderOverrides.set(providerName, nextRuntimeOverride);
			// Headers belong to the address they were registered with. A registration that changes the
			// address starts a new record, so a list sent there carries none of the headers an earlier
			// registration set for the address it left; one at the same address, or one that sets no
			// address, merges into it. Values are kept as configured (a `!command` included) and resolved
			// when a list is sent, as the provider's other configured headers are.
			const recorded = this.#runtimeAddressHeaders.get(providerName);
			const sameAddress =
				recorded !== undefined &&
				(recorded.baseUrl === undefined || nextRuntimeOverride.baseUrl === undefined
					? recorded.baseUrl === nextRuntimeOverride.baseUrl
					: endpointAddress(recorded.baseUrl) === endpointAddress(nextRuntimeOverride.baseUrl));
			this.#runtimeAddressHeaders.set(providerName, {
				baseUrl: nextRuntimeOverride.baseUrl,
				headers: mergeConfiguredHeaders(sameAddress ? recorded?.headers : undefined, config.headers),
			});
			if (this.#hasFullSnapshot) {
				this.#unprojectedModels = this.#applyDiscoveryPolicies(
					this.#unprojectedModels.map(model => {
						if (model.provider !== providerName) return model;
						return this.#applyProviderTransportOverrideToModel(model, transportOverride);
					}),
				);
				this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
			}
			this.#invalidateProviderModelCache(providerName);
		}
	}

	/**
	 * Suppress a specific model selector (e.g., "provider/id") until a specific timestamp.
	 */
	suppressSelector(selector: string, untilMs: number): void {
		this.#suppressedSelectors.set(
			normalizeSuppressedSelector(selector, (provider, id) => this.find(provider, id) !== undefined),
			untilMs,
		);
	}

	/**
	 * Check if a model selector is currently suppressed due to rate limits.
	 */
	isSelectorSuppressed(selector: string): boolean {
		const normalizedSelector = normalizeSuppressedSelector(
			selector,
			(provider, id) => this.find(provider, id) !== undefined,
		);
		const suppressedUntil = this.#suppressedSelectors.get(normalizedSelector);
		if (!suppressedUntil) return false;
		if (suppressedUntil <= Date.now()) {
			this.#suppressedSelectors.delete(normalizedSelector);
			return false;
		}
		return true;
	}

	/**
	 * Clear the cooldown suppression for one selector after an explicit user selection.
	 */
	clearSuppressedSelector(selector: string): void {
		this.#suppressedSelectors.delete(
			normalizeSuppressedSelector(selector, (provider, id) => this.find(provider, id) !== undefined),
		);
	}

	/**
	 * Clear all cooldown suppressions recorded via {@link suppressSelector}.
	 * Used to reset retry-fallback cooldown state without a full {@link refresh}.
	 */
	clearSuppressedSelectors(): void {
		this.#suppressedSelectors.clear();
	}
}

/**
 * The registry a mirror reflects (on another thread), as the mirror sees it:
 * it owns the shared AuthStorage's key config and runs every discovery and
 * refresh, whose results reach the mirror through change batches.
 */
export interface ModelRegistryOwner {
	/** Drop the owner's cached `!command` results for `provider` (every provider when omitted). */
	invalidateCommandConfigs(provider?: string): void;
	/** {@link ModelRegistry.refresh} on the owner. */
	refresh(strategy: ModelRefreshStrategy, options?: ModelRegistryRefreshOptions): Promise<void>;
	/** {@link ModelRegistry.refreshProvider} on the owner. */
	refreshProvider(
		providerId: string,
		strategy: ModelRefreshStrategy,
		options?: ModelRegistryRefreshOptions,
	): Promise<void>;
	/** {@link ModelRegistry.refreshDiscoverableProviders} on the owner. */
	refreshDiscoverableProviders(providerIds: string[], strategy: ModelRefreshStrategy): Promise<void>;
	/** {@link ModelRegistry.refreshRuntimeProviders} on the owner. */
	refreshRuntimeProviders(strategy: ModelRefreshStrategy): Promise<void>;
	/** {@link ModelRegistry.hydrateCredentialScopedModelCaches} on the owner. */
	hydrateCredentialScopedModelCaches(providers?: ReadonlySet<string>): Promise<void>;
	/** {@link ModelRegistry.reapplyModelPolicies} on the owner. */
	reapplyModelPolicies(): Promise<void>;
	/** {@link ModelRegistry.refreshInBackground} on the owner. */
	refreshInBackground(strategy: ModelRefreshStrategy): void;
	/** {@link ModelRegistry.isBackgroundRefreshPending} on the owner. */
	isBackgroundRefreshPending(): boolean;
	/** {@link ModelRegistry.awaitBackgroundRefresh} on the owner. */
	awaitBackgroundRefresh(): Promise<void>;
	/** {@link ModelRegistry.refreshIfStale} on the owner. */
	refreshIfStale(): Promise<boolean>;
	/** {@link ModelRegistry.awaitInitialBackgroundRefresh} on the owner. */
	awaitInitialBackgroundRefresh(signal?: AbortSignal): Promise<void>;
}

/** What {@link ModelRegistry.mirrorInputs} reports: the construction inputs a mirror reuses. */
export interface ModelRegistryMirrorInputs {
	/** Explicit models.yml path, or undefined for the agent-dir default. */
	readonly modelsPath: string | undefined;
	readonly ignoreLocalModelConfig: boolean;
	/** Explicit model cache database, or undefined for the default beside `modelsPath`. */
	readonly cacheDbPath: string | undefined;
	/** Explicit settings source, or undefined for the process settings. */
	readonly settings: Settings | undefined;
}

/** A runtime change of an owner registry before it is numbered. */
type ModelRegistryMirrorChangeInput =
	| {
			readonly kind: "register";
			readonly name: string;
			readonly config: ProviderConfigInput;
			readonly sourceId: string | undefined;
	  }
	| { readonly kind: "unregister"; readonly name: string }
	| { readonly kind: "clearSources"; readonly sourceIds: readonly string[] }
	| { readonly kind: "syncSources"; readonly activeSourceIds: readonly string[] }
	/** A static (models.yml + cache) reload outside the other changes. */
	| { readonly kind: "reload" }
	/** A refresh invalidated credential-dependent projections without reloading the static or discovery inputs. */
	| { readonly kind: "invalidateProjections" }
	/** Owner dropped cached `!command` results (one provider's, or all when `provider` is undefined). */
	| { readonly kind: "invalidateCommands"; readonly provider: string | undefined };

/** A runtime change of an owner registry, as {@link ModelRegistry.applyMirrorBatch} replays it. */
export type ModelRegistryMirrorChange = ModelRegistryMirrorChangeInput & { readonly seq: number };

/** A recorded `registerProvider` call. */
type ModelRegistryRegisterChange = Extract<ModelRegistryMirrorChange, { kind: "register" }>;

/** An owner registry's full discovery baseline, sent only on subscription. */
interface ModelRegistryDiscoverySnapshot {
	readonly states: readonly ProviderDiscoveryState[];
	readonly catalog: {
		/** Runtime-discovered models, merged and policy-applied. */
		readonly models: Model<Api>[];
		/** Providers whose discovered catalog replaces their cached and bundled chat models. */
		readonly authoritativeProviders: readonly string[];
		/** Providers whose cache-backed rows discovery replaced since the last static reload. */
		readonly replacedCacheProviders: readonly string[];
		/** Scored rows the catalog metrics index was built from, in order. */
		readonly metricRows: Model<Api>[];
	};
	/**
	 * The providers the owner lists at a LiteLLM gateway (`#atGateway`): a mirror reads each
	 * one's gateway row and scopes its picker by that list, as the owner does.
	 */
	readonly gatewayProviders: readonly string[];
}

interface MirrorRowsDelta {
	/** Unchanged leading rows. */
	readonly prefix: number;
	/** Positions after the prefix, indexing the previous roster followed by `added`. Absent for a fresh tail. */
	readonly order?: Uint32Array;
	readonly added?: Model<Api>[];
}

interface ModelRegistryDiscoveryDelta {
	readonly states?: readonly ProviderDiscoveryState[];
	readonly models?: MirrorRowsDelta;
	readonly metricRows?: MirrorRowsDelta;
	readonly authoritativeProviders?: readonly string[];
	readonly replacedCacheProviders?: readonly string[];
	/** Present only when the owner's gateway providers moved. */
	readonly gatewayProviders?: readonly string[];
}

export type ModelRegistryDiscoveryLayer = ModelRegistryDiscoverySnapshot | ModelRegistryDiscoveryDelta;

/** One delivery to a mirror: changes in order, then the discovery layer when it moved. */
export interface ModelRegistryMirrorBatch {
	/** Owner sequence number of the latest change this batch reflects. */
	readonly seq: number;
	readonly changes: readonly ModelRegistryMirrorChange[];
	readonly discovery?: ModelRegistryDiscoveryLayer;
}

/** Same length and pairwise identical or deeply equal (functions by identity). */
function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
	return (
		a === b ||
		(a.length === b.length && a.every((item, index) => item === b[index] || Bun.deepEquals(item, b[index])))
	);
}

/** Whether two sets hold the same members. */
function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	if (a.size !== b.size) return false;
	for (const member of a) if (!b.has(member)) return false;
	return true;
}

/**
 * {@link sameItems} for discovered rows, except `resolveHeaders` compares by presence: every
 * discovery pass re-merges its rows and rebuilds those closures from the same inputs (reference
 * rows and provider overrides), and what changes those inputs reaches mirrors as a change of its
 * own (`reload`, `register`). Comparing them by identity made each pass recompose every mirror.
 */
function sameDiscoveredRow(row: Model<Api>, other: Model<Api>): boolean {
	if (row === other) return true;
	if (row.resolveHeaders === other.resolveHeaders) return Bun.deepEquals(row, other);
	if ((row.resolveHeaders === undefined) !== (other.resolveHeaders === undefined)) return false;
	const { resolveHeaders: _rowResolver, ...rowData } = row;
	const { resolveHeaders: _otherResolver, ...otherData } = other;
	return Bun.deepEquals(rowData, otherData);
}

/** Keep existing row identities across additions, removals and permutations, including duplicate provider/id pairs. */
function diffMirrorRows(
	previous: Model<Api>[],
	current: Model<Api>[],
	equal: (a: Model<Api>, b: Model<Api>) => boolean,
): MirrorRowsDelta | undefined {
	if (previous === current) return undefined;
	let prefix = 0;
	while (prefix < previous.length && prefix < current.length && equal(previous[prefix], current[prefix])) prefix++;
	if (prefix === current.length) return prefix === previous.length ? undefined : { prefix };
	if (prefix === previous.length) return { prefix, added: current.slice(prefix) };

	const positions = new Map<string, number[]>();
	for (let i = prefix; i < previous.length; i++) {
		const key = contextWindowKey(previous[i]);
		const slots = positions.get(key);
		if (slots) slots.push(i);
		else positions.set(key, [i]);
	}
	let order: Uint32Array | undefined;
	let added: Model<Api>[] | undefined;
	for (let i = prefix; i < current.length; i++) {
		const row = current[i];
		const slots = positions.get(contextWindowKey(row));
		const match = slots?.findIndex(position => equal(previous[position], row)) ?? -1;
		if (slots && match >= 0) {
			if (!order) {
				order = new Uint32Array(current.length - prefix);
				for (let j = 0; j < i - prefix; j++) order[j] = previous.length + j;
			}
			order[i - prefix] = slots[match];
			slots.splice(match, 1);
		} else {
			added ??= [];
			if (order) order[i - prefix] = previous.length + added.length;
			added.push(row);
		}
	}
	return { prefix, order, added };
}

function applyMirrorRows(previous: Model<Api>[], delta?: MirrorRowsDelta): Model<Api>[] {
	if (!delta) return previous;
	if (delta.prefix === 0 && !delta.order) return delta.added ?? [];
	const rows = previous.slice(0, delta.prefix);
	if (delta.order) {
		for (const i of delta.order) rows.push(i < previous.length ? previous[i] : delta.added![i - previous.length]);
	} else if (delta.added) {
		for (const row of delta.added) rows.push(row);
	}
	return rows;
}

function diffDiscovery(
	previous: ModelRegistryDiscoverySnapshot,
	current: ModelRegistryDiscoverySnapshot,
	changes: readonly ModelRegistryMirrorChange[],
): ModelRegistryDiscoveryDelta | undefined {
	const before = previous.catalog;
	const after = current.catalog;
	// On a discovery-only pass, new header closures have the same inputs. A
	// registration or reload can change them: send the replacement capability.
	const replayedConfig = changes.some(
		change => change.kind !== "invalidateProjections" && change.kind !== "invalidateCommands",
	);
	const equal = replayedConfig ? Bun.deepEquals : sameDiscoveredRow;
	const models = diffMirrorRows(before.models, after.models, equal);
	const metricRows = diffMirrorRows(before.metricRows, after.metricRows, Bun.deepEquals);
	const states = sameItems(previous.states, current.states) ? undefined : current.states;
	const authoritativeProviders = sameItems(before.authoritativeProviders, after.authoritativeProviders)
		? undefined
		: after.authoritativeProviders;
	const replacedCacheProviders = sameItems(before.replacedCacheProviders, after.replacedCacheProviders)
		? undefined
		: after.replacedCacheProviders;
	const gatewayProviders = sameItems(previous.gatewayProviders, current.gatewayProviders)
		? undefined
		: current.gatewayProviders;
	return models || metricRows || states || authoritativeProviders || replacedCacheProviders || gatewayProviders
		? { models, metricRows, states, authoritativeProviders, replacedCacheProviders, gatewayProviders }
		: undefined;
}

function applyDiscoveryDelta(
	previous: ModelRegistryDiscoverySnapshot | undefined,
	delta: ModelRegistryDiscoveryDelta | undefined,
): ModelRegistryDiscoverySnapshot {
	if (!previous) throw new Error("model registry mirror: discovery delta before snapshot");
	if (!delta) return previous;
	const before = previous.catalog;
	return {
		states: delta.states ?? previous.states,
		catalog:
			delta.models || delta.metricRows || delta.authoritativeProviders || delta.replacedCacheProviders
				? {
						models: applyMirrorRows(before.models, delta.models),
						metricRows: applyMirrorRows(before.metricRows, delta.metricRows),
						authoritativeProviders: delta.authoritativeProviders ?? before.authoritativeProviders,
						replacedCacheProviders: delta.replacedCacheProviders ?? before.replacedCacheProviders,
					}
				: before,
		gatewayProviders: delta.gatewayProviders ?? previous.gatewayProviders,
	};
}

/** What an extension's {@link ProviderConfigInput.discoverModels} receives. */
export interface ProviderDiscoveryContext {
	/** Signed-in accounts for the provider; a configured key appears as one account. */
	accounts: OAuthDiscoveryAccount[];
	/** Base URL configured for the provider, if any. */
	baseUrl?: string;
	fetch: FetchImpl;
}

/**
 * Input type for registerProvider API (from extensions).
 */
export interface ProviderConfigInput {
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	/** Serving engine or gateway whose catalog rules this provider's models resolve; `api` defaults to `openai-completions`. */
	type?: string;
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	headers?: Record<string, string>;
	compat?: ModelSpec<Api>["compat"];
	remoteCompaction?: RemoteCompactionConfig<Api>;
	authHeader?: boolean;
	/** Streaming transport override — see {@link Model.transport}. */
	transport?: Model<Api>["transport"];
	/** Optional normalized usage fetcher; takes precedence over built-in usage providers. */
	usage?: UsageProvider;
	/** Lends this provider's pool OAuth logins kept fresh elsewhere, beside the stored ones ({@link CredentialSource}). */
	credentials?: CredentialSource;
	/** Streams every request to this provider's models in place of their api's adapter ({@link ProviderHooks.stream}). */
	stream?(model: Model<Api>, context: Context, options: StreamOptions): AssistantMessageEventStream;
	/** Generates images with this provider's image models ({@link ProviderHooks.generateImage}). */
	generateImage?(
		model: Model<Api>,
		request: ImageGenerationRequest,
		options: ImageGenerationOptions,
	): Promise<ImageGenerationResult>;
	/**
	 * Fetches a built-in provider's model roster in place of its own discovery request, for every
	 * signed-in account (or the configured key as one account). Resolves `null` to keep the cached
	 * catalog. The built-in manager still caches, merges, and applies policy to the rows.
	 */
	discoverModels?(context: ProviderDiscoveryContext): Promise<readonly ModelSpec<Api>[] | null>;
	/** Runs grounded web searches for this provider's models in place of their grounding backend's request. */
	webSearch?(params: SearchParams): Promise<SearchResponse>;
	/** Rule directives for every model of this provider, as a KDL `provider` block sets them (`{ "requires-native-tools": true }`). */
	rules?: Readonly<Record<string, unknown>>;
	oauth?: {
		name: string;
		login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials | string>;
		refreshToken?(credentials: OAuthCredentials): Promise<OAuthCredentials>;
		getApiKey?(credentials: OAuthCredentials): string;
		modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
	};
	/**
	 * Async factory that fetches the live model list from the provider endpoint.
	 * When present, the result is run through the same SQLite model-cache as
	 * built-in providers (keyed by provider name): a successful roster is reused
	 * for two hours, a failed or partial one is retried after five minutes.
	 * The factory receives the resolved API key (undefined when unauthenticated).
	 */
	fetchDynamicModels?: (
		apiKey: string | undefined,
	) => Promise<readonly NonNullable<ProviderConfigInput["models"]>[number][]>;
	models?: Array<{
		id: string;
		name: string;
		api?: Api;
		kind?: ModelKind;
		baseUrl?: string;
		/** Reviewed capability; omitted when request-time discovery should determine support. */
		reasoning?: boolean;
		thinking?: ThinkingConfig;
		input: ("text" | "image" | "audio")[];
		supportsTools?: boolean;
		/** Snapcompact frame shape, replacing the model line's default (see `Model.snapcompactShape`). */
		snapcompactShape?: Model<Api>["snapcompactShape"];
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		contextWindow: number;
		/** Optional larger window selected by the extended-context policy. */
		maxContextWindow?: number;
		maxTokens: number;
		promptCache?: Model<Api>["promptCache"];
		/** WebSocket preference within catalog policy; explicit false disables transport selection. */
		preferWebsockets?: boolean;
		headers?: Record<string, string>;
		compat?: ModelSpec<Api>["compat"];
		contextPromotionTarget?: string;
		compactionModel?: string;
		remoteCompaction?: RemoteCompactionConfig<Api>;
		premiumMultiplier?: number;
	}>;
}

import { type } from "@oh-my-pi/omptype";
import { logger, VERSION } from "@oh-my-pi/pi-utils";
import { buildModel } from "./build";
import { collapseBuiltVariants } from "./compat/collapse";
import { isRosterManagedModel, seedModels } from "./compat/providers";
import { applyCatalogMetrics, CatalogMetricsIndex } from "./identity/metrics";
import { type CacheEntry, forEachInSlices, readCacheForHeaderRestore, writeModelCacheAsync } from "./model-cache";
import {
	getBundledModelSlice,
	getBundledModelSliceHash,
	getBundledProviderModelHash,
	isBundledModelSlice,
} from "./models";
import { TimeBasedCostShape } from "./pricing";
import { toModelSpec } from "./provider-models/bundled-references";
import { type Api, type Model, type ModelCost, modelKind, type ModelSpec, type Provider } from "./types";
import { isRecord } from "./utils";

/** Cache age after which a discovered roster is stale, unless a manager sets `cacheTtlMs`. */
export const DEFAULT_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const NON_AUTHORITATIVE_RETRY_MS = 5 * 60 * 1000;

/**
 * Controls when dynamic endpoint models should be fetched.
 */
export type ModelRefreshStrategy = "online" | "offline" | "online-if-uncached";

/**
 * Hook for loading and mapping stencil.so fallback data into canonical model objects.
 */
export interface ModelsDevFallback<TApi extends Api = Api, TPayload = unknown> {
	/** Fetches raw fallback payload (for example from stencil.so). */
	fetch(signal?: AbortSignal): Promise<TPayload>;
	/** Maps payload into provider models. */
	map(payload: TPayload, providerId: Provider): readonly ModelSpec<TApi>[];
	/** When true, mapped rows can add model ids but cannot replace static metadata. */
	additiveOnly?: boolean;
}

/**
 * Configuration for provider model resolution.
 */
export interface ModelManagerOptions<TApi extends Api = Api, TModelsDevPayload = unknown> {
	/** Provider id used for static lookup and cache namespacing. */
	providerId: Provider;
	/**
	 * Optional static override. Raw ModelSpec rows are materialized with
	 * `buildModel`; explicitly prebuilt Model rows are consumed as trusted
	 * materializations. When omitted, generator-materialized models.json rows
	 * are consumed directly.
	 */
	staticModels?: readonly (ModelSpec<TApi> | Model<TApi>)[];
	/** Optional override for the cache database path. Default: <agent-dir>/models.db. */
	cacheDbPath?: string;
	/** Optional provider id override for cache namespacing. Defaults to providerId. */
	cacheProviderId?: string;
	/** Maximum cache age in milliseconds before considered stale. Default: 2h (`DEFAULT_CACHE_TTL_MS`). */
	cacheTtlMs?: number;
	/** When true, a successful dynamic fetch is the complete provider catalog and prunes static-only models. */
	dynamicModelsAuthoritative?: boolean;
	/**
	 * When true, a provider's dynamic rows are the deployment's whole truth
	 * for input modality: a live text-only row strips the bundled reference's
	 * image support instead of OR-merging it back. Declared by providers whose
	 * capability flags are authoritative and whose endpoints reject
	 * unsupported content (`github-copilot`, `deepinfra`, `coralbricks`).
	 *
	 * `"described"`: a row's input replaces the fallback only where the row's
	 * `endpointDescription` names it; where it does not, the fallback's image
	 * support merges in additively. For a manager whose rows at a redirected
	 * endpoint all record their description (`DESCRIBED_ENDPOINT_ROWS`).
	 */
	dynamicInputAuthoritative?: DynamicFieldAuthority;
	/**
	 * When true, live reasoning capability replaces the fallback, including an explicit false.
	 *
	 * `"described"`: only a lack of reasoning the row's `endpointDescription`
	 * states replaces the fallback; otherwise reasoning merges additively, as
	 * with `false`. A live effort ladder that states no lock
	 * (`thinking.requiresEffort` unset) keeps the fallback's lock.
	 */
	dynamicReasoningAuthoritative?: DynamicFieldAuthority;
	/**
	 * When true, a live per-million price replaces the fallback even when it is
	 * an explicit `0` (a free model or a dropped cache-write charge). Without it,
	 * a zero discovery price is treated as unknown and the bundled rate is kept.
	 */
	dynamicCostAuthoritative?: boolean;
	/**
	 * When true, a retained roster's rows are the endpoint's own last answer and
	 * stay whole across a static catalog upgrade (limits, input, reasoning,
	 * effort ladder, compat), also for an id the provider migrates
	 * (`dropCachedModelIdsOnStaticMismatch`). Set for an endpoint whose
	 * description of each listed model wins over the catalog.
	 */
	retainedRowsAuthoritative?: boolean;
	/**
	 * When true, an authoritative list (`dynamicModelsAuthoritative`) prunes
	 * static rows of every kind it does not name, not only chat rows: the
	 * endpoint's list is the authority for every kind it serves. Set for an
	 * endpoint whose list is the provider's whole roster.
	 */
	dynamicKindsAuthoritative?: boolean;
	/**
	 * When true, a static row's display name wins over the cached or live row
	 * for the same id, so a model keeps one name before and after discovery.
	 * Set from the provider's `keep-bundled-names` catalog entry.
	 */
	keepStaticNames?: boolean;
	/** Cached model ids whose presence forces refresh when the static or migration-policy fingerprint changes. */
	dropCachedModelIdsOnStaticMismatch?: readonly string[];
	/**
	 * Ids offered only when the endpoint lists them: authored seeds whose API is routed to
	 * the redirected endpoint (`listedOnlySeedIds`). After the static, cache and
	 * dynamic merge such a row stays only when this cycle's listing holds it or, with no
	 * successful fetch, a cached row written while its requests went to that endpoint does
	 * (`incompatibleSeedIds`); the static catalog alone never keeps it.
	 */
	listedOnlyModelIds?: ReadonlySet<string>;
	/**
	 * Trusted, provider-wide request headers that can be safely re-derived at
	 * cache-read time. The cache never persists their values. Models whose live
	 * headers matched this record at write time can survive offline reads without
	 * a bundled static source, including configured discovery providers whose
	 * bearer header comes from the current local config.
	 */
	restorableHeaderFallback?: Record<string, string>;
	/**
	 * Reconstruct omitted request headers from authoritative local configuration
	 * when no trusted static source remains. Return undefined to keep the row
	 * unavailable. This hook must not perform I/O; attach `resolveHeaders` for
	 * command-backed credentials that must wait until an actual request.
	 */
	restoreCachedHeaders?: (model: Readonly<Model>) => Pick<Model, "headers" | "resolveHeaders"> | undefined;
	/** Optional dynamic endpoint fetcher. */
	fetchDynamicModels?: (signal?: AbortSignal) => Promise<readonly ModelSpec<TApi>[] | null>;
	/** Whether this discovery still owns its cache row when its fetch completes. */
	shouldWriteCache?: () => boolean;
	/** Optional stencil.so fallback hook. */
	modelsDev?: ModelsDevFallback<TApi, TModelsDevPayload>;
	/** Clock override for deterministic tests. */
	now?: () => number;
}

/**
 * Catalog source that most recently refreshed the resolved provider snapshot.
 */
export type ModelResolutionSource = "bundled" | "cache" | "models.dev" | "provider";

/**
 * Resolution result.
 *
 * `stale` is false when the resolved catalog is authoritative for the selected provider:
 * - a provider endpoint fetch succeeded in this call (an empty catalog is still
 *   authoritative for the cycle, so downstream pruning of removed models runs),
 * - a models.dev fetch succeeded for a provider without endpoint discovery,
 * - a still-fresh authoritative cache was reused in `online-if-uncached` mode, or
 * - the provider has no remote fetcher configured.
 */
export interface ModelResolutionResult<TApi extends Api = Api> {
	models: Model<TApi>[];
	stale: boolean;
	source: ModelResolutionSource;
	updatedAt?: number;
	/** Why the provider's endpoint fetcher threw this call; the models then come from cache, models.dev or bundled data. */
	fetchError?: string;
	/**
	 * True when the endpoint did not answer this call and `models` keep only the
	 * chat ids of the roster an authoritative fetch last stored in the cache
	 * (`dynamicModelsAuthoritative`). The result stays `stale`.
	 */
	retainedRoster?: boolean;
}

/**
 * Stateful facade over provider model resolution.
 */
export interface ModelManager<TApi extends Api = Api> {
	refresh(strategy?: ModelRefreshStrategy, signal?: AbortSignal): Promise<ModelResolutionResult<TApi>>;
}

/**
 * Creates a reusable provider model manager.
 */
export function createModelManager<TApi extends Api = Api, TModelsDevPayload = unknown>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
): ModelManager<TApi> {
	return {
		refresh(strategy: ModelRefreshStrategy = "online-if-uncached", signal?: AbortSignal) {
			return resolveProviderModels(options, strategy, undefined, signal);
		},
	};
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (!signal?.aborted) return;
	throw signal.reason instanceof Error ? signal.reason : new DOMException("Model discovery aborted", "AbortError");
}

function isBuiltModel<TApi extends Api>(value: ModelSpec<TApi> | Model<TApi>): value is Model<TApi> {
	return isRecord(value) && isRecord(value.identity) && typeof value.identity.class === "string";
}

/**
 * Materialize caller-provided raw static specs while preserving explicitly
 * prebuilt override rows. Cache and bundled rows use separate trusted paths.
 */
function materializeStaticModels<TApi extends Api>(
	value: readonly (ModelSpec<TApi> | Model<TApi>)[],
): readonly Model<TApi>[] {
	if (!Array.isArray(value)) {
		return [];
	}
	if (isBundledModelSlice(value)) return value as readonly Model<TApi>[];
	const out: Model<TApi>[] = [];
	for (let index = 0; index < value.length; index++) {
		const item: ModelSpec<TApi> | Model<TApi> = value[index];
		if (item === null || typeof item !== "object" || typeof item.id !== "string") continue;
		out.push(isBuiltModel<TApi>(item) ? item : buildModel(item));
	}
	return out;
}
interface CachedHeaderRestoreResult<TApi extends Api> {
	models: readonly Model<TApi>[];
	unresolvedModelIds: ReadonlySet<string>;
}

/**
 * Restore cache-omitted headers from the current static source.
 *
 * A same-id static match is trusted only when the row did not flag the model
 * unrestorable (its live headers matched static when cached). Request-model
 * fallback also honors that marker for current rows. Only legacy rows written
 * before request-model header matching may bypass it: their id-only writer
 * necessarily marked every synthesized variant unrestorable (#6037, #6284).
 * Header-bearing models without a trusted source cannot be reconstructed
 * safely without persisting arbitrary credential values; callers must refetch
 * them online or omit them rather than return a broken model.
 */
function restoreCachedModelHeaders<TApi extends Api>(
	cachedModels: readonly Model<TApi>[],
	staticModels: readonly Model<TApi>[],
	headerOmittedModelIds: readonly string[],
	unrestorableHeaderModelIds: readonly string[],
	legacyHeaderRestoreMarkers: boolean,
	restorableHeaderFallback: Record<string, string> | undefined,
	restoreCachedHeaders: ModelManagerOptions<TApi>["restoreCachedHeaders"],
): CachedHeaderRestoreResult<TApi> {
	if (headerOmittedModelIds.length === 0) {
		return { models: cachedModels, unresolvedModelIds: new Set() };
	}
	const omittedIds = new Set(headerOmittedModelIds);
	const unrestorableIds = new Set(unrestorableHeaderModelIds);
	const staticById = new Map(staticModels.map(model => [model.id, model]));
	const unresolvedModelIds = new Set<string>();
	for (const model of cachedModels) {
		if (!omittedIds.has(model.id)) continue;
		const unrestorable = unrestorableIds.has(model.id);
		// Current unrestorable markers prove that neither same-id nor request-model
		// static headers matched the live model. Only the old id-only writer's
		// markers may recover a synthesized variant through `requestModelId`.
		const staticModel = unrestorable
			? legacyHeaderRestoreMarkers && model.requestModelId
				? staticById.get(model.requestModelId)
				: undefined
			: (staticById.get(model.id) ?? (model.requestModelId ? staticById.get(model.requestModelId) : undefined));
		if (!staticModel?.headers && !staticModel?.resolveHeaders) {
			// A non-unrestorable row whose static source is gone was cached with
			// headers matching the provider's trusted constant (e.g. a Copilot
			// model with no bundled entry). Reattach the constant by value instead
			// of dropping the model on this offline read.
			if (!unrestorable && restorableHeaderFallback) {
				model.headers = { ...restorableHeaderFallback };
				continue;
			}
			const configured = restoreCachedHeaders?.(model);
			if (configured?.headers || configured?.resolveHeaders) {
				model.headers = configured.headers;
				model.resolveHeaders = configured.resolveHeaders;
			} else {
				unresolvedModelIds.add(model.id);
			}
			continue;
		}
		model.headers = staticModel.headers;
		model.resolveHeaders = staticModel.resolveHeaders;
	}
	return { models: cachedModels, unresolvedModelIds };
}

/**
 * Resolves provider models with source precedence:
 * static -> cached fallback -> stencil.so -> dynamic.
 *
 * Later sources override earlier ones by model id. Cached rows participate only
 * when at least one configured remote source did not refresh successfully.
 * After a network fetch, models are built, merged and persisted in
 * time-budgeted slices across event-loop turns; the returned promise settles
 * once the cache row is stored. An offline batch can supply shared snapshots from
 * the same cache database, keyed by the requested cache namespaces (unlisted rows
 * are misses); live refreshes always read their own current row. Aborting
 * `signal` cancels the in-flight fetches and any cache write not yet stored, and
 * rejects with its reason (an `AbortError` when the reason is not an `Error`).
 */
export async function resolveProviderModels<TApi extends Api = Api, TModelsDevPayload = unknown>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
	strategy: ModelRefreshStrategy = "online-if-uncached",
	offlineSnapshots?: ReadonlyMap<string, CacheEntry<TApi>>,
	signal?: AbortSignal,
): Promise<ModelResolutionResult<TApi>> {
	throwIfAborted(signal);
	const cacheProviderId = options.cacheProviderId ?? options.providerId;
	const now = options.now ?? Date.now;
	const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const dbPath = options.cacheDbPath;
	const restorableHeaderFallback = options.restorableHeaderFallback;
	const staticOverride = options.staticModels ? materializeStaticModels<TApi>(options.staticModels) : undefined;
	const cache = readCacheForHeaderRestore<TApi>(
		cacheProviderId,
		ttlMs,
		now,
		dbPath,
		strategy === "offline" ? offlineSnapshots : undefined,
	);
	// A matching cache needs bundled rows only to restore omitted headers. Use
	// the generator's digest for the comparison; decode on the merge path instead.
	const bundledHash =
		staticOverride === undefined && strategy !== "online" && cache?.fresh && cache.headerOmittedModelIds.length === 0
			? getBundledProviderModelHash(options.providerId)
			: undefined;
	const cacheStaticModels =
		staticOverride ??
		(bundledHash === undefined ? (getBundledModelSlice(options.providerId) as readonly Model<TApi>[]) : []);
	const additiveStatic =
		Boolean(options.modelsDev?.additiveOnly) && (bundledHash !== undefined || cacheStaticModels.length > 0);
	const dynamicModelsAuthoritative = options.dynamicModelsAuthoritative ?? false;
	const listingTag = listedModelCacheTag(options.providerId, options.listedOnlyModelIds);
	const isAuthoritativeDynamicCache = dynamicModelsAuthoritative && (cache?.payloadAuthoritative ?? false);
	const restoredCache = restoreCachedModelHeaders(
		cache?.models ?? [],
		cacheStaticModels,
		cache?.headerOmittedModelIds ?? [],
		cache?.unrestorableHeaderModelIds ?? [],
		cache?.legacyHeaderRestoreMarkers ?? false,
		restorableHeaderFallback,
		options.restoreCachedHeaders,
	);
	const cacheHasUnresolvedHeaders = restoredCache.unresolvedModelIds.size > 0;
	const incompatibleSeeds = incompatibleSeedIds(
		options.providerId,
		options.listedOnlyModelIds,
		cache?.staticFingerprint,
	);
	const usableCachedModels =
		cacheHasUnresolvedHeaders || incompatibleSeeds
			? restoredCache.models.filter(
					model => !restoredCache.unresolvedModelIds.has(model.id) && !incompatibleSeeds?.has(model.id),
				)
			: restoredCache.models;
	const cacheDropIds = options.dropCachedModelIdsOnStaticMismatch;
	// Additive mode is cache identity: a snapshot written while shared-catalog
	// rows could replace bundled metadata must not match an additive resolver.
	const policy = { authoritative: dynamicModelsAuthoritative, additive: additiveStatic };
	const staticCatalogFingerprint =
		bundledHash === undefined
			? fingerprintStaticModels(cacheStaticModels, policy)
			: staticFingerprintForHash(bundledHash, policy);
	// Endpoint-migration policy is cache identity: adding an id must invalidate
	// matching-static-catalog caches written by the prior resolver.
	const staticPolicyFingerprint =
		cacheDropIds && cacheDropIds.length > 0
			? `${staticCatalogFingerprint}:drop:${Bun.hash(cacheDropIds.join("\0")).toString(36)}`
			: staticCatalogFingerprint;
	// The listing tag records where seeds were sent, not the static catalog: a snapshot from
	// another API scope still matches it, and `incompatibleSeeds` names the seeds it leaves
	// unproven.
	const staticFingerprint = staticPolicyFingerprint + listingTag;
	const cacheFingerprintMatches =
		withoutListedModelCacheTag(cache?.staticFingerprint ?? "") === staticPolicyFingerprint &&
		staticPolicyFingerprint.length > 0;
	const cacheNeedsModelMigration =
		!cacheFingerprintMatches &&
		cacheDropIds !== undefined &&
		usableCachedModels.some(model => cacheDropIds.includes(model.id));
	const hasUsableFreshCache =
		(cache?.fresh ?? false) &&
		!cacheHasUnresolvedHeaders &&
		!incompatibleSeeds &&
		!cacheNeedsModelMigration &&
		(!dynamicModelsAuthoritative || cacheFingerprintMatches);
	const dynamicFetcher = options.fetchDynamicModels;
	const hasDynamicFetcher = typeof dynamicFetcher === "function";
	const hasModelsDevFetcher = options.modelsDev !== undefined;
	const hasRemoteFetcher = hasDynamicFetcher || hasModelsDevFetcher;
	const hasAuthoritativeCache = ((cache?.authoritative ?? false) && hasUsableFreshCache) || !hasRemoteFetcher;
	const cacheAgeMs = cache ? now() - cache.updatedAt : Number.POSITIVE_INFINITY;
	const shouldFetchFromNetwork =
		hasRemoteFetcher && shouldFetchRemoteSources(strategy, hasUsableFreshCache, hasAuthoritativeCache, cacheAgeMs);

	// Cold-start fast path: when a fresh, authoritative cache exists, the network
	// fetch is skipped, AND the static catalog slice is byte-identical to what
	// was merged in last time, the cache row IS the authoritative merge result.
	// A mismatched additive cache never reaches here; its same-id rows are
	// stripped below.
	if (
		!shouldFetchFromNetwork &&
		cache?.fresh &&
		hasAuthoritativeCache &&
		cacheFingerprintMatches &&
		!cacheHasUnresolvedHeaders &&
		!incompatibleSeeds
	) {
		const source: ModelResolutionSource = restoredCache.models.length > 0 ? "cache" : "bundled";
		return {
			models: collapseBuiltVariants(restoredCache.models),
			stale: false,
			source,
			...(source === "cache" ? { updatedAt: cache.updatedAt } : {}),
		};
	}

	const staticModels =
		bundledHash === undefined
			? cacheStaticModels
			: (getBundledModelSlice(options.providerId) as readonly Model<TApi>[]);
	const modelsDevAdditiveStaticModelIds = additiveStatic ? new Set(staticModels.map(model => model.id)) : undefined;
	// Same-id rows of a matching cache are live discovery merged over bundled
	// rows, not shared-catalog overrides. Strip them only for a static mismatch.
	const cacheAdditiveStaticModelIds =
		isAuthoritativeDynamicCache || cacheFingerprintMatches ? undefined : modelsDevAdditiveStaticModelIds;
	const mergeAuthority: DynamicMergeAuthority = {
		input: options.dynamicInputAuthoritative ?? false,
		reasoning: options.dynamicReasoningAuthoritative ?? false,
		cost: options.dynamicCostAuthoritative ?? false,
		staticNames: options.keepStaticNames ? new Map(staticModels.map(model => [model.id, model.name])) : undefined,
	};
	const [fetchedModelsDevModels, dynamicFetch] = shouldFetchFromNetwork
		? await Promise.all([
				fetchModelsDev(options, signal),
				dynamicFetcher ? fetchDynamicModels(dynamicFetcher, signal) : undefined,
			])
		: [null, undefined];
	throwIfAborted(signal);
	const fetchedDynamicModels = dynamicFetch?.models ?? null;
	const modelsDevFetchSucceeded = fetchedModelsDevModels !== null;
	const normalizedModelsDevModels = fetchedModelsDevModels?.models ?? [];
	const modelsDevModels = modelsDevAdditiveStaticModelIds
		? normalizedModelsDevModels.filter(model => !modelsDevAdditiveStaticModelIds.has(model.id))
		: normalizedModelsDevModels;
	const shouldUseFreshCacheAsAuthoritative =
		strategy === "online-if-uncached" && hasUsableFreshCache && hasAuthoritativeCache;
	const dynamicFetchSucceeded = fetchedDynamicModels !== null;
	const anyRemoteFetchSucceeded = modelsDevFetchSucceeded || dynamicFetchSucceeded;
	const allConfiguredRemoteFetchesSucceeded =
		hasRemoteFetcher &&
		(!hasModelsDevFetcher || modelsDevFetchSucceeded) &&
		(!hasDynamicFetcher || dynamicFetchSucceeded);
	const authoritativeDynamicFetchSucceeded = dynamicModelsAuthoritative && dynamicFetchSucceeded;
	const remoteResolutionComplete = authoritativeDynamicFetchSucceeded || allConfiguredRemoteFetchesSucceeded;
	// The roster an authoritative fetch last stored is the endpoint's last answer.
	// Like a live answer it sits over the shared catalog, so it is laid on last,
	// and its limits are the endpoint's even across a catalog upgrade.
	const retainedRoster = !dynamicFetchSucceeded && isAuthoritativeDynamicCache && usableCachedModels.length > 0;
	const preparedCacheModels = remoteResolutionComplete
		? []
		: prepareCacheModelsForStaticMismatch(
				usableCachedModels,
				staticModels,
				cacheFingerprintMatches,
				options.dropCachedModelIdsOnStaticMismatch,
				retainedRoster && (options.retainedRowsAuthoritative ?? false),
			);
	const cacheModels = cacheAdditiveStaticModelIds
		? preparedCacheModels.filter(model => !cacheAdditiveStaticModelIds.has(model.id))
		: preparedCacheModels;
	const dynamicModels = fetchedDynamicModels?.models ?? [];
	// A successful empty endpoint result stays authoritative for THIS cycle (so an
	// intentional catalog emptying still prunes removed models downstream), but
	// is NOT pinned into the cache as authoritative — that would suppress the
	// short retry that recovers a transient empty response (#6620). Shared
	// models.dev snapshots may be empty for one provider and remain authoritative.
	const cacheAuthoritative = hasDynamicFetcher
		? dynamicFetchSucceeded &&
			dynamicModels.length > 0 &&
			(dynamicModelsAuthoritative || !hasModelsDevFetcher || modelsDevFetchSucceeded)
		: modelsDevFetchSucceeded;
	const mergedWithCache = await mergeCachedModels(staticModels, retainedRoster ? [] : cacheModels, {
		authority: mergeAuthority,
		matchesStatic: cacheFingerprintMatches,
	});
	const mergedWithModelsDev = await mergeDynamicModels(
		mergedWithCache,
		modelsDevModels,
		mergeAuthority,
		fetchedModelsDevModels ?? undefined,
	);
	const catalogMetricsSource = modelsDevFetchSucceeded ? normalizedModelsDevModels : preparedCacheModels;
	const mergedWithCatalogMetrics = (
		modelsDevFetchSucceeded ? modelsDevAdditiveStaticModelIds : cacheAdditiveStaticModelIds
	)
		? mergeCatalogMetrics(mergedWithModelsDev, catalogMetricsSource)
		: mergedWithModelsDev;
	const mergedModels = retainedRoster
		? await mergeCachedModels(mergedWithCatalogMetrics, cacheModels, {
				authority: mergeAuthority,
				matchesStatic: cacheFingerprintMatches,
			})
		: await mergeDynamicModels(
				mergedWithCatalogMetrics,
				dynamicModels,
				mergeAuthority,
				fetchedDynamicModels ?? undefined,
				true,
			);
	// A listed-only row (a seed at a redirected endpoint) stays only when this cycle's listing,
	// or with no successful fetch the cache, holds it; a static or shared-catalog row does not.
	const offeredModels = withoutUnlistedModels(
		mergedModels,
		dynamicFetchSucceeded ? dynamicModels : preparedCacheModels,
		options.listedOnlyModelIds,
	);
	const models = collapseBuiltVariants(
		authoritativeDynamicFetchSucceeded
			? retainModelIds(offeredModels, dynamicModels, options.dynamicKindsAuthoritative)
			: retainedRoster
				? retainModelIds(offeredModels, usableCachedModels, options.dynamicKindsAuthoritative)
				: offeredModels,
	);
	const resolutionAuthoritative = !hasRemoteFetcher || remoteResolutionComplete || shouldUseFreshCacheAsAuthoritative;
	const remoteUpdatedAt = anyRemoteFetchSucceeded ? now() : undefined;
	if (shouldFetchFromNetwork && (options.shouldWriteCache?.() ?? true)) {
		throwIfAborted(signal);
		const persist = (updatedAt: number, snapshot: readonly Model<TApi>[], authoritative: boolean) =>
			writeModelCacheAsync(
				cacheProviderId,
				updatedAt,
				snapshot,
				authoritative,
				staticFingerprint,
				dbPath,
				staticModels,
				restorableHeaderFallback,
				signal,
			);
		// A retained roster is still the endpoint's last authoritative answer, also
		// where re-merging it with today's static catalog changed its payload: the
		// payload keeps that authority (`CacheEntry.payloadAuthoritative`) and only
		// the freshness side row records the failed refresh.
		const persistRetained = async (snapshot: readonly Model<TApi>[], storedAt: number, failedAt: number) => {
			await persist(storedAt, snapshot, true);
			await persist(failedAt, snapshot, false);
		};
		if (anyRemoteFetchSucceeded) {
			if (retainedRoster) await persistRetained(models, cache!.updatedAt, remoteUpdatedAt!);
			else await persist(remoteUpdatedAt!, models, cacheAuthoritative);
		} else {
			// Remote fetch failed. Re-persist any prior catalog as a
			// non-authoritative snapshot so stale state stays visible while the
			// retry backoff applies. When there is no prior cache and nothing to
			// preserve (a discovery-only provider on its first failed fetch), leave
			// the row absent rather than writing an empty snapshot: an empty
			// non-authoritative row reads back as a fresh catalog and suppresses
			// refetch for NON_AUTHORITATIVE_RETRY_MS, hiding every discovery-only
			// model until it ages out. Writing nothing lets the next launch retry
			// immediately (#10964). Likewise keep a prior row whose header-bearing
			// models cannot be restored offline: rewriting it would drop them and
			// mark the remainder fresh, while the untouched row keeps forcing a
			// refetch that recovers them (#18227).
			const latestCache = readCacheForHeaderRestore<TApi>(cacheProviderId, ttlMs, now, dbPath);
			const latestRestoredCache = latestCache
				? restoreCachedModelHeaders(
						latestCache.models,
						staticModels,
						latestCache.headerOmittedModelIds,
						latestCache.unrestorableHeaderModelIds,
						latestCache.legacyHeaderRestoreMarkers,
						restorableHeaderFallback,
						options.restoreCachedHeaders,
					)
				: restoredCache;
			const latestIncompatibleSeeds = incompatibleSeedIds(
				options.providerId,
				options.listedOnlyModelIds,
				(latestCache ?? cache)?.staticFingerprint,
			);
			const latestUsableCacheModels = latestRestoredCache.models.filter(
				model => !latestRestoredCache.unresolvedModelIds.has(model.id) && !latestIncompatibleSeeds?.has(model.id),
			);
			const retainsLatestRoster = isAuthoritativeDynamicCache && latestUsableCacheModels.length > 0;
			const preparedLatestCacheModels = prepareCacheModelsForStaticMismatch(
				latestUsableCacheModels,
				staticModels,
				cacheFingerprintMatches,
				options.dropCachedModelIdsOnStaticMismatch,
				retainsLatestRoster && (options.retainedRowsAuthoritative ?? false),
			);
			const latestCacheModels = cacheAdditiveStaticModelIds
				? preparedLatestCacheModels.filter(model => !cacheAdditiveStaticModelIds.has(model.id))
				: preparedLatestCacheModels;
			const mergedFallbackModels = await mergeDynamicModels(
				await mergeCachedModels(staticModels, latestCacheModels, {
					authority: mergeAuthority,
					matchesStatic: cacheFingerprintMatches,
				}),
				modelsDevModels,
				mergeAuthority,
			);
			const offeredFallbackModels = withoutUnlistedModels(
				mergedFallbackModels,
				preparedLatestCacheModels,
				options.listedOnlyModelIds,
			);
			const fallbackSnapshotModels = collapseBuiltVariants(
				retainsLatestRoster
					? retainModelIds(offeredFallbackModels, latestUsableCacheModels, options.dynamicKindsAuthoritative)
					: offeredFallbackModels,
			);
			if (
				latestRestoredCache.unresolvedModelIds.size === 0 &&
				(fallbackSnapshotModels.length > 0 || latestCache !== null || cache !== null)
			) {
				if (retainsLatestRoster) {
					await persistRetained(fallbackSnapshotModels, (latestCache ?? cache)!.updatedAt, now());
				} else {
					await persist(now(), fallbackSnapshotModels, false);
				}
			}
		}
		// A write the signal cancelled stored nothing; the caller has already given up.
		throwIfAborted(signal);
	}
	const cacheContributed = cacheModels.length > 0;
	const source: ModelResolutionSource = dynamicFetchSucceeded
		? "provider"
		: modelsDevFetchSucceeded
			? "models.dev"
			: cacheContributed
				? "cache"
				: "bundled";
	return {
		models,
		stale: !resolutionAuthoritative,
		source,
		...(remoteUpdatedAt !== undefined
			? { updatedAt: remoteUpdatedAt }
			: cacheContributed && cache
				? { updatedAt: cache.updatedAt }
				: {}),
		...(dynamicFetch?.error !== undefined ? { fetchError: dynamicFetch.error } : {}),
		...(retainedRoster ? { retainedRoster } : {}),
	};
}

/**
 * Materialized discovery rows plus provenance captured from their specs: a kind present
 * before policy can supply a KDL kind, and a row its listing left unnamed (`unnamedListing`),
 * which `buildModel` does not carry.
 */
type DiscoveredModelSet<TApi extends Api> = DiscoveredProvenance<TApi> & { models: Model<TApi>[] };

/** What a discovery source said about its rows beyond the rows themselves. */
interface DiscoveredProvenance<TApi extends Api> {
	explicitKindModels: ReadonlySet<Model<TApi>>;
	unnamedModels: ReadonlySet<Model<TApi>>;
}

async function fetchModelsDev<TApi extends Api, TModelsDevPayload>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
	signal?: AbortSignal,
): Promise<DiscoveredModelSet<TApi> | null> {
	if (!options.modelsDev) {
		return null;
	}

	try {
		const payload = await options.modelsDev.fetch(signal);
		return await buildDiscoveredModelSpecs<TApi>(options.modelsDev.map(payload, options.providerId));
	} catch {
		return null;
	}
}

/** The endpoint's catalog (`models: null` when it answered none), and why it threw, if it did. */
async function fetchDynamicModels<TApi extends Api>(
	fetcher: (signal?: AbortSignal) => Promise<readonly ModelSpec<TApi>[] | null>,
	signal?: AbortSignal,
): Promise<{ models: DiscoveredModelSet<TApi> | null; error?: string }> {
	try {
		const models = await fetcher(signal);
		return { models: models === null ? null : await buildDiscoveredModelSpecs<TApi>(models) };
	} catch (error) {
		return { models: null, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Whether a refresh under `strategy` fetches remote sources given the cached roster's state. */
export function shouldFetchRemoteSources(
	strategy: ModelRefreshStrategy,
	hasFreshCache: boolean,
	hasAuthoritativeCache: boolean,
	cacheAgeMs: number,
): boolean {
	if (strategy === "offline") {
		return false;
	}
	if (strategy === "online") {
		return true;
	}
	// online-if-uncached: skip fetch if cache is fresh.
	// For non-authoritative caches (dynamic fetch previously failed),
	// use a shorter retry interval instead of retrying every startup.
	if (!hasFreshCache) {
		return true;
	}
	if (!hasAuthoritativeCache) {
		return cacheAgeMs >= NON_AUTHORITATIVE_RETRY_MS;
	}
	return false;
}

function prepareCacheModelsForStaticMismatch<TApi extends Api>(
	models: readonly Model<TApi>[],
	staticModels: readonly Model<TApi>[],
	cacheFingerprintMatches: boolean,
	ids: readonly string[] | undefined,
	endpointRoster = false,
): readonly Model<TApi>[] {
	// A retained roster of an endpoint whose description wins is that endpoint's
	// last answer: its rows stay whole across a catalog upgrade (limits, input,
	// reasoning, effort ladder and wire overrides) and merge over the new catalog
	// row, until the endpoint answers again.
	if (models.length === 0 || cacheFingerprintMatches || endpointRoster) return models;

	const droppedIds = ids && ids.length > 0 ? new Set(ids) : undefined;
	const staticIds = staticModels.length > 0 ? new Set(staticModels.map(model => model.id)) : undefined;
	const sanitizedModels: Model<TApi>[] = [];
	for (const model of models) {
		if (droppedIds?.has(model.id)) {
			continue;
		}
		sanitizedModels.push(staticIds?.has(model.id) ? { ...model, contextWindow: null, maxTokens: null } : model);
	}
	return sanitizedModels;
}

function mergeCatalogMetrics<TApi extends Api>(
	models: readonly Model<TApi>[],
	catalogModels: readonly Model<TApi>[],
): readonly Model<TApi>[] {
	if (models.length === 0 || catalogModels.length === 0) return models;
	return applyCatalogMetrics(models, new CatalogMetricsIndex(catalogModels));
}

/**
 * Whether a dynamic-row field replaces the fallback: never (`false`, merged
 * additively), always (`true`), or where the row's endpoint described it
 * (`"described"`).
 */
export type DynamicFieldAuthority = boolean | "described";

/**
 * Which dynamic-row fields replace the existing row outright instead of
 * merging additively. Set per provider by `ModelManagerOptions`.
 */
interface DynamicMergeAuthority {
	readonly input: DynamicFieldAuthority;
	readonly reasoning: DynamicFieldAuthority;
	readonly cost: boolean;
	/** Static display names by id that override dynamic rows (`keepStaticNames`). */
	readonly staticNames: ReadonlyMap<string, string> | undefined;
}

/**
 * `dynamicModels` laid over `baseModels` by id. `takesWireIds` says the dynamic
 * rows name the ids the provider's endpoint listed (a discovery result, or a
 * cached one), so an authored runner they keep takes its wire ids from them.
 * Same-id rows are rebuilt merged, in slices.
 */
async function mergeDynamicModels<TApi extends Api>(
	baseModels: readonly Model<TApi>[],
	dynamicModels: readonly Model<TApi>[],
	authority: DynamicMergeAuthority,
	provenance?: DiscoveredProvenance<TApi>,
	takesWireIds = false,
): Promise<readonly Model<TApi>[]> {
	// Empty-side fast paths: `mergeDynamicModels(base, [])` is the common shape
	// after we've already merged the first pair, and `(...)` with no base
	// happens for providers without static catalogs.
	if (dynamicModels.length === 0) return baseModels;
	if (baseModels.length === 0) return dynamicModels;
	const merged = new Map<string, Model<TApi>>(baseModels.map(model => [model.id, model]));
	await forEachInSlices(dynamicModels, dynamicModel => {
		if (!dynamicModel?.id) return;
		const existingModel = merged.get(dynamicModel.id);
		if (!existingModel) {
			merged.set(dynamicModel.id, dynamicModel);
			return;
		}
		// A policy-derived kind on a chat row is not permission to replace an
		// authored runner. Only a kind present before materialization can do so.
		if (modelKind(existingModel) !== "chat" && !provenance?.explicitKindModels.has(dynamicModel)) {
			// The runner keeps its route and fields, but it is sent under the ids the
			// endpoint listed: the discovered row's wire id and routed effort ids, which
			// replace a cached runner's earlier ones in either direction.
			if (takesWireIds) merged.set(dynamicModel.id, sentAsListed(existingModel, dynamicModel));
			return;
		}
		merged.set(
			dynamicModel.id,
			mergeDynamicModel(
				existingModel,
				dynamicModel,
				authority,
				provenance?.unnamedModels.has(dynamicModel) === true,
			),
		);
	});
	return Array.from(merged.values());
}

/**
 * `runner` sent under the wire ids of `listed`, the row its endpoint listed: its
 * own id or an alias's target, and each routed effort id when `listed` carries
 * routes. `runner` itself when they already match.
 */
function sentAsListed<TApi extends Api>(runner: Model<TApi>, listed: Model<TApi>): Model<TApi> {
	const requestModelId = listed.requestModelId === runner.id ? undefined : listed.requestModelId;
	const routing = listed.thinking?.effortRouting;
	const runnerRouting = runner.thinking?.effortRouting;
	const wireChanged = (runner.requestModelId ?? runner.id) !== (requestModelId ?? runner.id);
	const routingChanged =
		routing !== undefined &&
		runner.thinking !== undefined &&
		(Object.keys(routing).length !== Object.keys(runnerRouting ?? {}).length ||
			Object.entries(routing).some(
				([effort, wireId]) => runnerRouting?.[effort as keyof typeof routing] !== wireId,
			));
	if (!wireChanged && !routingChanged) return runner;
	// Rebuilt from spec stage, so the sparse authored compat stays sparse.
	const spec = toModelSpec(runner);
	return buildModel({
		...spec,
		requestModelId,
		...(routingChanged && spec.thinking && { thinking: { ...spec.thinking, effortRouting: routing } }),
	});
}

/**
 * Lays cached rows over the static catalog. A snapshot written against this
 * static catalog (`matchesStatic`) is already that catalog merged with live
 * discovery, so its rows replace same-id static rows verbatim; re-merging would
 * only rebuild them and churn the persisted payload. A snapshot from another
 * static catalog re-merges so upgraded bundled metadata applies.
 */
async function mergeCachedModels<TApi extends Api>(
	staticModels: readonly Model<TApi>[],
	cacheModels: readonly Model<TApi>[],
	options: { authority: DynamicMergeAuthority; matchesStatic: boolean },
): Promise<readonly Model<TApi>[]> {
	if (!options.matchesStatic) {
		return await mergeDynamicModels(staticModels, cacheModels, options.authority, undefined, true);
	}
	const merged = new Map<string, Model<TApi>>(staticModels.map(model => [model.id, model]));
	for (const cachedModel of cacheModels) merged.set(cachedModel.id, cachedModel);
	return Array.from(merged.values());
}

function retainModelIds<TApi extends Api>(
	models: readonly Model<TApi>[],
	retainedModels: readonly Model<TApi>[],
	allKinds = false,
): Model<TApi>[] {
	if (models.length === 0) return [];
	const retainedIds = new Set(retainedModels.map(model => model.id));
	return models.filter(model => retainedIds.has(model.id) || (!allKinds && !isRosterManagedModel(model)));
}

/**
 * `models` without each row `listedOnlyIds` names that `listedModels`, the endpoint's
 * listing or the cached snapshot of one, does not hold.
 */
function withoutUnlistedModels<TApi extends Api>(
	models: readonly Model<TApi>[],
	listedModels: readonly Model<TApi>[],
	listedOnlyIds: ReadonlySet<string> | undefined,
): readonly Model<TApi>[] {
	if (!listedOnlyIds?.size || models.length === 0) return models;
	const listedIds = new Set(listedModels.map(model => model.id));
	return models.filter(model => !listedOnlyIds.has(model.id) || listedIds.has(model.id));
}

const LISTED_MODEL_CACHE_TAG = ":listed:";

/** The listing tag's prefix for these seeds, the list whose indices a scoped tag counts. */
function seedListingTagPrefix(seeds: readonly ModelSpec<Api>[]): string {
	return `${LISTED_MODEL_CACHE_TAG}${Bun.hash(seeds.map(seed => seed.id).join("\0")).toString(36)}`;
}

/**
 * The cache tag of a snapshot written under the listing gate, at an endpoint redirected away from
 * the provider's own (where `required` is defined, also when empty). It records the seeds whose
 * requests went to that endpoint, so that its listing gated them: every seed, or the indices of
 * those an API-scoped override sent there. An untagged snapshot predates the gate.
 */
export function listedModelCacheTag(provider: string, required: ReadonlySet<string> | undefined): string {
	if (!required) return "";
	const seeds = seedModels(provider);
	const prefix = seedListingTagPrefix(seeds);
	if (seeds.every(seed => required.has(seed.id))) return prefix;
	const sent = seeds.flatMap((seed, index) => (required.has(seed.id) ? [index.toString(36)] : []));
	return `${prefix}:${sent.join(".")}`;
}

/** `fingerprint` without its listing tag: the static catalog and merge policy it was written against. */
export function withoutListedModelCacheTag(fingerprint: string): string {
	const at = fingerprint.indexOf(LISTED_MODEL_CACHE_TAG);
	return at < 0 ? fingerprint : fingerprint.slice(0, at);
}

/** The seeds a snapshot's listing tag records as sent to its endpoint; undefined without a record of these seeds. */
function taggedSeedIds(seeds: readonly ModelSpec<Api>[], fingerprint: string): ReadonlySet<string> | undefined {
	const prefix = seedListingTagPrefix(seeds);
	const at = fingerprint.indexOf(LISTED_MODEL_CACHE_TAG);
	if (at < 0 || !fingerprint.startsWith(prefix, at)) return undefined;
	const indices = fingerprint.slice(at + prefix.length);
	if (indices === "") return new Set(seeds.map(seed => seed.id));
	if (!indices.startsWith(":")) return undefined;
	const ids = new Set<string>();
	if (indices === ":") return ids;
	for (const index of indices.slice(1).split(".")) {
		const seed = /^[0-9a-z]+$/.test(index) ? seeds[Number.parseInt(index, 36)] : undefined;
		if (!seed) return undefined;
		ids.add(seed.id);
	}
	return ids;
}

/**
 * The seeds whose cached rows prove nothing where their requests go now. A seed whose requests
 * still go where the snapshot's tag records keeps its row, also after an API-scope change. One
 * the change moved does not: a vendor row does not show that the endpoint lists the seed, and an
 * endpoint row does not show how the vendor serves it. A snapshot with no record of the current
 * seeds (untagged, or tagged for another seed list) proves no seed's listing.
 */
export function incompatibleSeedIds(
	provider: string,
	required: ReadonlySet<string> | undefined,
	fingerprint: string | undefined,
): ReadonlySet<string> | undefined {
	if (!required || fingerprint === undefined) return undefined;
	const seeds = seedModels(provider);
	const sent = taggedSeedIds(seeds, fingerprint);
	const moved = seeds.filter(seed => !sent || sent.has(seed.id) !== required.has(seed.id));
	return moved.length ? new Set(moved.map(seed => seed.id)) : undefined;
}

const MODEL_CACHE_FINGERPRINT_VERSION = `merge-v5:${VERSION}`;

/**
 * Merge policy that is part of a cache's identity in
 * {@link fingerprintStaticModels}: `authoritative` when dynamic discovery owns
 * the catalog, `additive` when the shared catalog may only add ids. The flags
 * compose; snapshots written under different policies never match.
 */
export interface StaticFingerprintPolicy {
	authoritative?: boolean;
	additive?: boolean;
}

/** Return the versioned identity, always observing current content for caller-owned models. */
export function fingerprintStaticModels<TApi extends Api>(
	models: readonly (ModelSpec<TApi> | Model<TApi>)[],
	policy: StaticFingerprintPolicy = {},
): string {
	const hash =
		models.length === 0
			? "empty"
			: (getBundledModelSliceHash(models) ?? Bun.hash(JSON.stringify(models)).toString(36));
	return staticFingerprintForHash(hash, policy);
}

function staticFingerprintForHash(hash: string, policy: StaticFingerprintPolicy): string {
	const policyKey = `${policy.authoritative ? ":authoritative" : ""}${policy.additive ? ":additive" : ""}`;
	return `${MODEL_CACHE_FINGERPRINT_VERSION}${policyKey}:${hash}`;
}

/**
 * `dynamicModel` laid over `existingModel`. `unnamed`: the dynamic row's listing left it unnamed,
 * so it carries its listed id as its name only until the existing row names it.
 */
function mergeDynamicModel<TApi extends Api>(
	existingModel: Model<TApi>,
	dynamicModel: Model<TApi>,
	authority: DynamicMergeAuthority,
	unnamed: boolean,
): Model<TApi> {
	// When discovery resolves the same model id to a different endpoint (e.g.
	// a GitHub Copilot business/enterprise host), the bundled reference's
	// capabilities are pinned to another endpoint and no longer apply.
	// `authority.input` carries the descriptor's declaration that a
	// provider's discovery rows are the deployment's whole truth for input
	// modality (Copilot's pre-applied `supports.vision` fallback, DeepInfra's
	// `vision`/`vlm` tags, CoralBricks' authoritative `supports_image_input`
	// flag): without it, a live row that dropped image support would keep the
	// bundled reference's image support and the agent would go on sending
	// images to a now text-only route.
	const endpointChanged = existingModel.baseUrl !== dynamicModel.baseUrl;
	// `"described"` replaces the fallback's input only where the row's endpoint described it. A
	// description names text and image only, so the fallback's audio support merges in there.
	const describedInput = authority.input === "described" ? dynamicModel.endpointDescription?.input : undefined;
	const dynamicInputAuthoritative = authority.input !== "described" && (endpointChanged || authority.input);
	const supportsImage =
		describedInput !== undefined
			? describedInput.includes("image")
			: dynamicInputAuthoritative
				? dynamicModel.input.includes("image")
				: existingModel.input.includes("image") || dynamicModel.input.includes("image");
	const supportsAudio = dynamicInputAuthoritative
		? dynamicModel.input.includes("audio")
		: existingModel.input.includes("audio") || dynamicModel.input.includes("audio");
	const mergedInput: ("text" | "image" | "audio")[] = ["text"];
	if (supportsImage) mergedInput.push("image");
	if (supportsAudio) mergedInput.push("audio");
	// A live row that trusts only its own thinking (e.g. CoralBricks' advertised
	// ladder, or a row whose every effort variant its endpoint does not list) must
	// not inherit the fallback's dial. Cached rows lose an explicit
	// `thinking: undefined` to JSON, so the spread alone would.
	const liveCompat = dynamicModel.compatConfig;
	const trustsOwnThinking =
		dynamicModel.effortsUnlisted === true ||
		(liveCompat !== undefined &&
			"trustExplicitThinkingOnly" in liveCompat &&
			liveCompat.trustExplicitThinkingOnly === true);
	// Providers with authoritative reasoning metadata, and a row that trusts only its
	// own thinking, must not regain a stale bundled dial after explicitly reporting no
	// reasoning. A described row keeps the fallback's reasoning unless its endpoint
	// stated none. Others retain the additive fallback for discovery that omits capabilities.
	// A provisional ladder's derived `reasoning: true` is missing evidence,
	// not capability, so it neither overrides nor joins the other side.
	const liveReasoning = dynamicModel.thinking?.unverified ? undefined : dynamicModel.reasoning;
	const fallbackReasoning = existingModel.thinking?.unverified ? undefined : existingModel.reasoning;
	const additiveReasoning =
		liveReasoning === true || fallbackReasoning === true ? true : (liveReasoning ?? fallbackReasoning);
	const reasoning =
		authority.reasoning === true || trustsOwnThinking
			? (liveReasoning ?? fallbackReasoning)
			: authority.reasoning === "described"
				? dynamicModel.endpointDescription?.reasoning !== false && additiveReasoning
				: additiveReasoning;
	const existingHeaders = existingModel.resolveHeaders ?? existingModel.headers;
	const dynamicHeaders = dynamicModel.resolveHeaders ?? dynamicModel.headers;
	let resolveHeaders = dynamicModel.resolveHeaders ?? existingModel.resolveHeaders;
	if (resolveHeaders && existingHeaders && dynamicHeaders && existingHeaders !== dynamicHeaders) {
		resolveHeaders = async signal => {
			const previous = typeof existingHeaders === "function" ? await existingHeaders(signal) : existingHeaders;
			const next = typeof dynamicHeaders === "function" ? await dynamicHeaders(signal) : dynamicHeaders;
			return { ...previous, ...next };
		};
	}
	// Re-build from spec stage: sparse compat comes from `compatConfig` (the
	// verbatim override vocabulary), never the resolved `compat` record. The
	// override is transport-scoped, so a bundled row authored for one API must
	// not follow an id whose discovered route moved: Copilot's chat-completions
	// rows carry `supportsReasoningEffort: false`, which would silently strip
	// the effort dial once the id is pinned to Responses (#12901). On the same
	// transport the live keys win key by key, so a static-only override such as
	// `openRouterRouting` survives discovery that reports other facts.
	const staticCompat = dynamicModel.api === existingModel.api ? existingModel.compatConfig : undefined;
	const compat =
		staticCompat && dynamicModel.compatConfig
			? { ...staticCompat, ...dynamicModel.compatConfig }
			: (dynamicModel.compatConfig ?? staticCompat);
	// A ladder an endpoint lists without a word on the lock keeps the fallback's
	// lock. Its word is `reasoning_required`, `mandatory: true` or, on a row
	// that sends it as the off-switch, a listed `none`; withAdvertisedEfforts
	// records each as the live row's `requiresEffort`.
	const liveThinking = dynamicModel.thinking;
	const fallbackLock = existingModel.thinking?.requiresEffort;
	const keepsFallbackLock =
		authority.reasoning === "described" &&
		!trustsOwnThinking &&
		liveThinking !== undefined &&
		liveThinking.requiresEffort === undefined &&
		fallbackLock !== undefined;
	const thinking = keepsFallbackLock
		? { ...liveThinking, requiresEffort: fallbackLock }
		: trustsOwnThinking || "thinking" in dynamicModel
			? dynamicModel.thinking
			: existingModel.thinking;
	return buildModel({
		...existingModel,
		...dynamicModel,
		name:
			authority.staticNames?.get(dynamicModel.id) ??
			(unnamed ? existingModel.name : preferDiscoveryName(dynamicModel.name, existingModel.name, dynamicModel.id)),
		reasoning,
		// `buildModel` re-derives a provisional ladder from the merged evidence;
		// carried over, it would erase that evidence (see `resolveModelPolicy`).
		thinking: thinking?.unverified ? undefined : thinking,
		input: mergedInput,
		// Explicitly free rows must not inherit any part of a paid fallback card.
		cost:
			dynamicModel.pricingStatus === "free"
				? dynamicModel.cost
				: mergeDiscoveryCost(dynamicModel.cost, existingModel.cost, authority.cost),
		contextWindow: preferDiscoveryLimit(dynamicModel.contextWindow, existingModel.contextWindow),
		maxTokens: preferDiscoveryLimit(dynamicModel.maxTokens, existingModel.maxTokens),
		headers: resolveHeaders
			? undefined
			: dynamicModel.headers
				? { ...existingModel.headers, ...dynamicModel.headers }
				: existingModel.headers,
		resolveHeaders,
		compat,
		contextPromotionTarget: dynamicModel.contextPromotionTarget ?? existingModel.contextPromotionTarget,
	} as ModelSpec<TApi>);
}

function mergeDiscoveryCost(live: ModelCost, fallback: ModelCost, zeroIsPrice: boolean): ModelCost {
	const longContext = live.longContext ?? fallback.longContext;
	const timeBased = live.timeBased ?? fallback.timeBased;
	return {
		input: preferDiscoveryCost(live.input, fallback.input, zeroIsPrice),
		output: preferDiscoveryCost(live.output, fallback.output, zeroIsPrice),
		cacheRead: preferDiscoveryCost(live.cacheRead, fallback.cacheRead, zeroIsPrice),
		cacheWrite: preferDiscoveryCost(live.cacheWrite, fallback.cacheWrite, zeroIsPrice),
		...(longContext && { longContext }),
		...(timeBased && { timeBased }),
	};
}

/**
 * A zero discovery price usually means "not reported", so the fallback wins
 * unless the provider declared its live prices authoritative (`zeroIsPrice`).
 */
function preferDiscoveryCost(discoveryCost: number, fallbackCost: number, zeroIsPrice: boolean): number {
	if (Number.isFinite(discoveryCost) && (discoveryCost > 0 || (zeroIsPrice && discoveryCost === 0))) {
		return discoveryCost;
	}
	return fallbackCost;
}

function preferDiscoveryName(discoveryName: string, fallbackName: string, modelId: string): string {
	const normalizedDiscoveryName = discoveryName.trim();
	if (normalizedDiscoveryName.length === 0) {
		return fallbackName;
	}
	if (normalizedDiscoveryName === modelId && fallbackName !== modelId) {
		return fallbackName;
	}
	return normalizedDiscoveryName;
}

function preferDiscoveryLimit(discoveryLimit: number, fallbackLimit: number): number;
function preferDiscoveryLimit(discoveryLimit: number | null, fallbackLimit: number | null): number | null;
function preferDiscoveryLimit(discoveryLimit: number | null, fallbackLimit: number | null): number | null {
	if (discoveryLimit === null || !Number.isFinite(discoveryLimit) || discoveryLimit <= 0) {
		return fallbackLimit;
	}
	if (discoveryLimit === 4096 && fallbackLimit !== null && fallbackLimit > discoveryLimit) {
		return fallbackLimit;
	}
	return discoveryLimit;
}

/**
 * Materializes a remote source's rows. A row `buildModel` rejects (an id newer
 * than this build's rule tree that lands on an equal-rank overlap) is skipped
 * with a warning instead of discarding the source's other rows.
 *
 * Rows are built in time-budgeted slices across event-loop turns.
 *
 * @throws the first build error when rows were present but none built, so the
 * caller treats the source as failed (cache/static fallback) rather than as an
 * intentionally empty catalog that an authoritative provider would prune to.
 */
async function buildDiscoveredModelSpecs<TApi extends Api>(values: unknown): Promise<DiscoveredModelSet<TApi>> {
	const models: Model<TApi>[] = [];
	const explicitKindModels = new Set<Model<TApi>>();
	const unnamedModels = new Set<Model<TApi>>();
	if (!Array.isArray(values)) {
		return { models, explicitKindModels, unnamedModels };
	}
	const failures: unknown[] = [];
	await forEachInSlices<unknown>(values, value => {
		if (!ModelSpecShape.allows(value)) return;
		const item = value as ModelSpec<TApi>;
		let model: Model<TApi>;
		try {
			model = buildModel(item);
		} catch (error) {
			failures.push(error);
			logger.warn("model discovery skipped a model that failed to build", {
				provider: item.provider,
				model: item.id,
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		models.push(model);
		if (item.kind !== undefined) explicitKindModels.add(model);
		if (item.unnamedListing === true) unnamedModels.add(model);
	});
	if (models.length === 0 && failures.length > 0) throw failures[0];
	return { models, explicitKindModels, unnamedModels };
}

/** Finite rates; 0 and negatives stay valid. */
const FiniteTokenCost = type({ input: "number", output: "number", cacheRead: "number", cacheWrite: "number" });
/** Discovery output is built in memory, so optional fields may be present as `undefined`. */
const ModelSpecShape = type({
	id: "string > 0",
	name: "string > 0",
	api: "string > 0",
	provider: "string > 0",
	// Providers such as Azure resolve the deployment endpoint at request time.
	baseUrl: "string",
	"reasoning?": "boolean | undefined",
	input: "('text' | 'image' | 'audio')[] > 0",
	cost: FiniteTokenCost.and({
		"timeBased?": TimeBasedCostShape.or("undefined"),
		"longContext?": FiniteTokenCost.and({ inputThreshold: "number > 0" }).or("undefined"),
	}),
	contextWindow: "number > 0 | null",
	maxTokens: "number > 0 | null",
});

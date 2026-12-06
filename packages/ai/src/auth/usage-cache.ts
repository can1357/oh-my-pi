import type { AuthCredentialStore } from "./store";
import type { AuthCredential, OAuthCredential } from "./types";
import type { CredentialPool } from "./pool";
import type { Provider } from "../types";
import type { UsageCredential, UsageProvider, UsageReport } from "../usage";
import { DEFAULT_CLAUDE_API_BASE_URL, normalizeClaudeApiBaseUrl } from "../usage/claude-api";
import { isRecord } from "../utils";

const USAGE_CACHE_PREFIX = "usage_cache:";
const USAGE_FORCE_REFRESH_CACHE_PREFIX = "force-refresh:";
const USAGE_REPORT_KEY_PREFIX = "report:";
/** Minimum interval between non-exhausted header snapshots; used by UsageService. */
export const USAGE_HEADER_INGEST_INTERVAL_MS = 60_000;
const USAGE_LAST_GOOD_RETENTION_MS = 24 * 60 * 60_000;
/**
 * Per-credential cool-down after a usage fetch fails. While this window is
 * active we serve the last successful value to avoid dropping the credential
 * from the report; without a previous value we return null until the
 * cooldown expires. Report invalidation does not bypass this cooldown.
 */
export const USAGE_FAILURE_BACKOFF_MS = 10_000;
/**
 * A manual invalidation persists across the next CLI process and serializes
 * same-provider probes, avoiding a cold-account burst against IP-limited
 * upstream usage endpoints.
 */
const USAGE_FORCE_REFRESH_TTL_MS = 5 * 60_000;
// Bumped from 3s — Claude usage retries up to 3 times with exponential backoff
// (~3.5s total worst case); a tight per-request budget aborts retries mid-cycle.
/** Default usage fetch timeout; used by the AuthStorage facade. */
export const DEFAULT_USAGE_REQUEST_TIMEOUT_MS = 10_000;

/** A single usage fetch target; used by usage probes and the cache. */
export type UsageRequestDescriptor = {
	provider: Provider;
	credential: UsageCredential;
	baseUrl?: string;
	/**
	 * Durable storage row id of the credential this probe runs as, when the
	 * request came from a stored row. Attribution metadata only: deliberately
	 * excluded from {@link UsageCache.reportKey}/{@link UsageCache.reportsKey},
	 * which key by credential material so cached reports stay shared across
	 * row-id changes.
	 */
	credentialId?: number;
};
/** Forced-refresh markers active for one reports pass; used by UsageService. */
export type ForcedUsageRefresh = { all: boolean; providers: Set<Provider> };
/**
 * A point in one {@link UsageCache} lifetime's order of usage fetches and
 * saved-reset spends; used by UsageService and ResetCredits. Wall-clock
 * milliseconds cannot order a fetch against a spend in the same millisecond.
 */
export type UsageCacheOrder = { lifetimeId: string; sequence: number };
/**
 * Cached value and its logical expiry; used by UsageService. `fetchOrder` is
 * the point at which the cached report's fetch began; a cleared snapshot, or a
 * report built from headers alone, records none. `headerLimitIds` lists the
 * limit rows header merges have written over that fetched report since: their
 * requests cannot be ordered against a saved-reset spend.
 */
export type UsageCacheEntry<T> = {
	value: T;
	expiresAt: number;
	fetchOrder?: UsageCacheOrder;
	headerLimitIds?: readonly string[];
};
/**
 * A confirmed saved-reset spend; used by ResetCredits to invalidate the spent
 * account's snapshot. Without `credentialId` no snapshot is rewritten: the call
 * is a plain invalidate. `cleared` holds the restored limit ids when the
 * provider named them. `spentOrder` is the point at which the spend's request
 * ended: a report whose fetch began after it may already show the spend.
 */
export type SpentReset = { credentialId?: number; cleared?: readonly string[]; spentOrder?: UsageCacheOrder };

function parseUsageCacheOrder(value: unknown): UsageCacheOrder | undefined {
	if (!isRecord(value)) return undefined;
	const { lifetimeId, sequence } = value;
	return typeof lifetimeId === "string" && typeof sequence === "number" && Number.isFinite(sequence)
		? { lifetimeId, sequence }
		: undefined;
}

function parseUsageCacheEntry<T>(raw: string): UsageCacheEntry<T> | undefined {
	try {
		const parsed = JSON.parse(raw) as {
			value?: T;
			expiresAt?: unknown;
			fetchOrder?: unknown;
			headerLimitIds?: unknown;
		};
		const expiresAt = typeof parsed.expiresAt === "number" ? parsed.expiresAt : undefined;
		if (!expiresAt || !Number.isFinite(expiresAt)) return undefined;
		const { headerLimitIds } = parsed;
		if (headerLimitIds === undefined) {
			return { value: parsed.value as T, expiresAt, fetchOrder: parseUsageCacheOrder(parsed.fetchOrder) };
		}
		// Header rows that cannot be read leave the report unordered against a spend.
		if (!Array.isArray(headerLimitIds) || !headerLimitIds.every((id): id is string => typeof id === "string")) {
			return { value: parsed.value as T, expiresAt };
		}
		return {
			value: parsed.value as T,
			expiresAt,
			fetchOrder: parseUsageCacheOrder(parsed.fetchOrder),
			headerLimitIds,
		};
	} catch {
		return undefined;
	}
}

/** Cached reports drop the provider's upstream `raw` payload; only a fresh fetch carries it. */
function withoutRawPayload(value: unknown): unknown {
	if (value === null || typeof value !== "object" || !("raw" in value)) return value;
	const { raw: _raw, ...rest } = value;
	return rest;
}

/**
 * What survives of a report once its account spends a saved reset: the spent
 * inventory and the restored limits go. Without the restored limit ids no
 * quota value is known to still hold, so nothing survives. A report whose
 * fetch began after the spend's request ended is kept whole: its limits may
 * already be used up again. A row a header merge wrote is not ordered by that
 * fetch, so a report is not kept whole when one of its header rows is a
 * restored limit, or when it has header rows and the restored ids are unknown.
 * Orders compare only within one cache lifetime, so a report with no order,
 * or one another process or an earlier lifetime cached, cannot be placed
 * after the spend and loses what the spend restored.
 */
function withoutSpentReset(
	report: UsageReport,
	{ cleared, spentOrder }: SpentReset,
	fetchOrder: UsageCacheOrder | undefined,
	headerLimitIds: readonly string[] | undefined,
): UsageReport | null {
	if (
		spentOrder &&
		fetchOrder?.lifetimeId === spentOrder.lifetimeId &&
		fetchOrder.sequence > spentOrder.sequence &&
		!headerLimitIds?.some(id => !cleared || cleared.includes(id))
	) {
		return report;
	}
	if (!cleared) return null;
	const { resetCredits: _spent, ...rest } = report;
	return { ...rest, limits: report.limits.filter(limit => !cleared.includes(limit.id)) };
}

/**
 * End of a cached value's durable retention. A report is retained for 24h past
 * its last successful fetch, so re-storing it as a failure fallback never
 * extends that window; other values are retained for 24h from now.
 */
function retentionDeadline(value: unknown): number {
	const fetchedAt = isRecord(value) ? value.fetchedAt : undefined;
	const start = typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && fetchedAt > 0 ? fetchedAt : Date.now();
	return start + USAGE_LAST_GOOD_RETENTION_MS;
}

/** Convert a stored credential for usage providers; used by usage and health services. */
export function buildUsageCredential(credential: AuthCredential): UsageCredential {
	if (credential.type === "api_key") {
		return {
			type: "api_key",
			apiKey: credential.key,
		};
	}
	return {
		type: "oauth",
		accessToken: credential.access,
		refreshToken: credential.refresh,
		expiresAt: credential.expires,
		accountId: credential.accountId,
		projectId: credential.projectId,
		email: credential.email,
		orgId: credential.orgId,
		orgName: credential.orgName,
		enterpriseUrl: credential.enterpriseUrl,
		apiEndpoint: credential.apiEndpoint,
		kiroProfileArn: credential.kiroProfileArn,
		region: credential.region,
		inferenceRegion: credential.inferenceRegion,
		activeOrganizationId: credential.activeOrganizationId,
	};
}

/** Build a stable usage account key; used by cache and usage probes. */
export function usageCacheIdentity(credential: UsageCredential): string {
	const parts: string[] = [credential.type];
	const accountId = credential.accountId?.trim();
	if (accountId) parts.push(`account:${accountId}`);
	const email = credential.email?.trim().toLowerCase();
	if (email) parts.push(`email:${email}`);
	const orgId = credential.orgId?.trim();
	if (orgId) parts.push(`org:${orgId}`);
	const projectId = credential.projectId?.trim();
	if (projectId) parts.push(`project:${projectId}`);
	const enterpriseUrl = credential.enterpriseUrl?.trim().toLowerCase();
	if (enterpriseUrl) parts.push(`enterprise:${enterpriseUrl}`);
	if (credential.region) parts.push(`region:${credential.region}`);
	if (credential.inferenceRegion) parts.push(`inference:${credential.inferenceRegion}`);
	if (credential.activeOrganizationId) parts.push(`selected-org:${credential.activeOrganizationId}`);
	// Only fall back to a secret-derived key when a stable account identifier is
	// unavailable. Including the token hash when accountId/email/orgId are present
	// causes cache misses on every OAuth refresh — usage data is per-account (or
	// per-org for org-only OAuth rows), not per-token.
	const hasStableIdentifier = Boolean(accountId || email || orgId);
	if (!hasStableIdentifier) {
		const secret = credential.apiKey?.trim() || credential.refreshToken?.trim() || credential.accessToken?.trim();
		if (secret) {
			parts.push(`secret:${Bun.hash(secret).toString(16)}`);
		} else {
			parts.push("anonymous");
		}
	}
	return parts.join("|");
}

/** Build one provider usage request; used by usage and health services. */
export function usageRequest(
	provider: Provider,
	credential: UsageCredential,
	baseUrl?: string,
): UsageRequestDescriptor {
	return { provider, credential, baseUrl };
}

/** Build an OAuth usage request; used by cache and usage services. */
export function oauthUsageRequest(
	provider: Provider,
	credential: OAuthCredential,
	baseUrl?: string,
): UsageRequestDescriptor {
	return usageRequest(provider, buildUsageCredential(credential), baseUrl);
}

/** Store-backed usage report cache: keys, epoch, force-refresh markers, invalidation; used by AuthStorage. */
export class UsageCache {
	#epoch = 0;
	#recoveryEpochs: Map<Provider, number> = new Map();
	#refreshEpochs: Map<Provider, number> = new Map();
	#allRefreshEpoch = 0;
	/** Orders from another process, or from this one before a restart, never compare with this lifetime's. */
	#lifetimeId = crypto.randomUUID();
	#sequence = 0;
	#usageReportCacheKeysByProvider: Map<Provider, Set<string>> = new Map();
	#store: AuthCredentialStore;
	#pool: CredentialPool;
	#usageProviders: (provider: Provider) => UsageProvider | undefined;
	constructor(
		store: AuthCredentialStore,
		pool: CredentialPool,
		usageProviders: (provider: Provider) => UsageProvider | undefined,
	) {
		this.#store = store;
		this.#pool = pool;
		this.#usageProviders = usageProviders;
		// Opportunistic hygiene, once per AuthStorage lifetime: drop expired
		// cache rows (24h last-good retention). A cheap indexed DELETE;
		// failures must never block construction.
		try {
			this.#store.cleanExpiredCache();
		} catch {
			// Best-effort.
		}
	}

	get epoch(): number {
		return this.#epoch;
	}

	/** Identifies confirmed recoveries that supersede an in-flight failed probe. */
	recoveryEpoch(provider: Provider): number {
		return this.#recoveryEpochs.get(provider) ?? 0;
	}

	/**
	 * Changes when a user refresh, confirmed reset, or usage-implementation swap
	 * makes an in-flight probe too old to answer. Block marks do not change it:
	 * they stop a racing report from being cached, never trigger a re-probe.
	 */
	refreshEpoch(provider: Provider): number {
		return this.#allRefreshEpoch + (this.#refreshEpochs.get(provider) ?? 0);
	}

	#bumpRefreshEpoch(provider: Provider | undefined): void {
		if (provider === undefined) this.#allRefreshEpoch += 1;
		else this.#refreshEpochs.set(provider, (this.#refreshEpochs.get(provider) ?? 0) + 1);
	}

	/** The next point in this lifetime's order of usage fetches and saved-reset spends. */
	nextOrder(): UsageCacheOrder {
		this.#sequence += 1;
		return { lifetimeId: this.#lifetimeId, sequence: this.#sequence };
	}

	/** Failure cooldowns survive report invalidation and process restarts. */
	failureKey(reportKey: string): string {
		return `failure:${reportKey}`;
	}

	get<T>(key: string): UsageCacheEntry<T> | undefined {
		const raw = this.#store.getCache(`${USAGE_CACHE_PREFIX}${key}`);
		if (!raw) return undefined;
		return parseUsageCacheEntry<T>(raw);
	}

	getStale<T>(key: string): UsageCacheEntry<T> | undefined {
		const raw = this.#store.getCache(`${USAGE_CACHE_PREFIX}${key}`, {
			includeExpired: true,
		});
		if (!raw) return undefined;
		return parseUsageCacheEntry<T>(raw);
	}

	/** Last successful report under `key`, with its fetch order, while inside its retention window. */
	lastGoodEntry(key: string): UsageCacheEntry<UsageReport | null> | undefined {
		const entry = this.getStale<UsageReport | null>(key);
		if (!entry?.value || Date.now() >= retentionDeadline(entry.value)) return undefined;
		return entry;
	}

	/** Last successful report under `key` while inside its retention window; the failure-path fallback. */
	lastGood(key: string): UsageReport | null {
		return this.lastGoodEntry(key)?.value ?? null;
	}

	set<T>(key: string, entry: UsageCacheEntry<T>): void {
		const value = withoutRawPayload(entry.value);
		const deadline = value === null ? undefined : retentionDeadline(value);
		// Failure cooldowns must not make a last-good report fresh beyond retention.
		const expiresAt = deadline === undefined ? entry.expiresAt : Math.min(entry.expiresAt, deadline);
		const payload = JSON.stringify({
			value,
			expiresAt,
			fetchOrder: entry.fetchOrder,
			headerLimitIds: entry.headerLimitIds,
		});
		this.#store.setCache(`${USAGE_CACHE_PREFIX}${key}`, payload, Math.floor((deadline ?? expiresAt) / 1000));
	}

	deletePrefix(prefix: string): boolean {
		if (!this.#store.deleteCachePrefix) return false;
		this.#store.deleteCachePrefix(`${USAGE_CACHE_PREFIX}${prefix}`);
		return true;
	}

	/**
	 * Claude serves usage from its API root, so `/v1` and `/api/oauth` base URLs share one report.
	 * The default root keeps the `default` key reports were cached under before this normalization.
	 */
	#reportBaseUrl(request: Pick<UsageRequestDescriptor, "provider" | "baseUrl">): string {
		if (request.provider !== "anthropic") return request.baseUrl?.trim().replace(/\/+$/, "") || "default";
		const root = normalizeClaudeApiBaseUrl(request.baseUrl);
		return root === DEFAULT_CLAUDE_API_BASE_URL ? "default" : root;
	}

	/** Endpoint-wide 429 cooldown: the usage endpoint limits per source IP, not per account. */
	throttleKey(request: Pick<UsageRequestDescriptor, "provider" | "baseUrl">): string {
		return `usage-throttle:${this.#usageCacheProviderKey(request.provider)}:${this.#reportBaseUrl(request)}`;
	}

	#usageCacheProviderKey(provider: Provider): string {
		const cacheVersion = this.#usageProviders(provider)?.cacheVersion;
		return cacheVersion === undefined ? provider : `${cacheVersion}:${provider}`;
	}

	#usageForceRefreshCacheKey(provider?: Provider): string {
		return provider
			? `${USAGE_FORCE_REFRESH_CACHE_PREFIX}provider:${provider}`
			: `${USAGE_FORCE_REFRESH_CACHE_PREFIX}all`;
	}

	markForceRefresh(provider?: Provider): void {
		this.set(this.#usageForceRefreshCacheKey(provider), {
			value: true,
			expiresAt: Date.now() + USAGE_FORCE_REFRESH_TTL_MS,
		});
	}

	#hasUsageForceRefresh(provider?: Provider): boolean {
		const key = this.#usageForceRefreshCacheKey(provider);
		const entry = this.get<boolean>(key);
		if (entry?.value !== true) return false;
		if (entry.expiresAt > Date.now()) return true;
		this.set(key, { value: null, expiresAt: 0 });
		return false;
	}

	forcedRefresh(requests: readonly UsageRequestDescriptor[]): ForcedUsageRefresh {
		const all = this.#hasUsageForceRefresh();
		const providers = new Set<Provider>();
		for (const request of requests) providers.add(request.provider);
		if (!all) {
			for (const provider of providers) {
				if (!this.#hasUsageForceRefresh(provider)) providers.delete(provider);
			}
		}
		return { all, providers };
	}

	clearForceRefresh(refresh: ForcedUsageRefresh): void {
		if (refresh.all)
			this.set(this.#usageForceRefreshCacheKey(), {
				value: null,
				expiresAt: 0,
			});
		for (const provider of refresh.providers) {
			this.set(this.#usageForceRefreshCacheKey(provider), {
				value: null,
				expiresAt: 0,
			});
		}
	}

	reportKey(request: UsageRequestDescriptor): string {
		const baseUrl = this.#reportBaseUrl(request);
		const identity = usageCacheIdentity(request.credential);
		const providerKey = this.#usageCacheProviderKey(request.provider);
		const cacheKey = `${USAGE_REPORT_KEY_PREFIX}${providerKey}:${baseUrl}:${identity}`;
		const cacheKeys = this.#usageReportCacheKeysByProvider.get(request.provider) ?? new Set<string>();
		cacheKeys.add(cacheKey);
		this.#usageReportCacheKeysByProvider.set(request.provider, cacheKeys);
		return cacheKey;
	}

	reportsKey(requests: readonly UsageRequestDescriptor[]): string {
		const snapshot = requests
			.map(request => {
				const providerKey = this.#usageCacheProviderKey(request.provider);
				return `${providerKey}:${this.#reportBaseUrl(request)}:${usageCacheIdentity(request.credential)}`;
			})
			.sort()
			.join("\n");
		return `reports:${Bun.hash(snapshot).toString(16)}`;
	}

	/**
	 * Force the next usage fetch for `provider` to bypass the 5-min cache, so
	 * `/usage` reflects a freshly-redeemed reset instead of stale numbers.
	 * `spentReset` also rewrites that credential's snapshot with
	 * {@link withoutSpentReset}, so a failed follow-up probe can neither carry
	 * the pre-spend inventory forward nor keep selection gating on the limits
	 * the reset restored.
	 */
	invalidate(provider: string, baseUrl?: string, spentReset?: SpentReset): void {
		this.#epoch += 1;
		const expired = Date.now() - 1;
		for (const entry of this.#pool.entries(provider)) {
			if (entry.credential.type !== "oauth") continue;
			const cacheKey = this.reportKey(oauthUsageRequest(provider, entry.credential, baseUrl));
			const cached = this.getStale<UsageReport | null>(cacheKey);
			let value = cached?.value ?? null;
			if (value && entry.id === spentReset?.credentialId) {
				value = withoutSpentReset(value, spentReset, cached?.fetchOrder, cached?.headerLimitIds);
			}
			this.set(cacheKey, {
				value,
				expiresAt: expired,
				fetchOrder: cached?.fetchOrder,
				headerLimitIds: cached?.headerLimitIds,
			});
		}
	}

	/** A confirmed reset permits one fresh probe even during a pre-reset failure cooldown. */
	invalidateAfterReset(provider: Provider, baseUrl: string | undefined, spentReset: SpentReset): void {
		this.#recoveryEpochs.set(provider, this.recoveryEpoch(provider) + 1);
		this.#bumpRefreshEpoch(provider);
		if (!this.deletePrefix(`failure:report:${this.#usageCacheProviderKey(provider)}:`)) {
			const keys = new Set(this.#usageReportCacheKeysByProvider.get(provider));
			for (const entry of this.#pool.entries(provider)) {
				keys.add(this.reportKey(usageRequest(provider, buildUsageCredential(entry.credential), baseUrl)));
			}
			for (const key of keys) this.set(this.failureKey(key), { value: null, expiresAt: 0 });
		}
		if (!this.deletePrefix(`usage-throttle:${this.#usageCacheProviderKey(provider)}:`)) {
			this.set(this.throttleKey({ provider, baseUrl }), { value: null, expiresAt: 0 });
		}
		this.invalidate(provider, baseUrl, spentReset);
	}

	/**
	 * Expire cached reports for a provider after its runtime usage implementation changes.
	 * This keeps a newly installed extension provider from serving a built-in snapshot.
	 */
	invalidateForProvider(provider: Provider): void {
		this.#epoch += 1;
		this.#bumpRefreshEpoch(provider);
		const expired = Date.now() - 1;
		const prefix = `${USAGE_REPORT_KEY_PREFIX}${this.#usageCacheProviderKey(provider)}:`;
		if (this.deletePrefix(prefix)) return;
		const cacheKeys = new Set(this.#usageReportCacheKeysByProvider.get(provider));
		for (const entry of this.#pool.entries(provider)) {
			cacheKeys.add(
				this.reportKey({
					provider,
					credential: buildUsageCredential(entry.credential),
				}),
			);
		}
		for (const cacheKey of cacheKeys) {
			this.set(cacheKey, { value: null, expiresAt: expired });
		}
	}

	/**
	 * Drop report snapshots for a user-requested refresh so a failed probe
	 * cannot replay the pre-invalidation last-good value. The persisted marker
	 * makes the next same-provider refresh serial rather than a cold fan-out.
	 */
	async clearReports(
		provider: string | undefined,
		collectRequests: () => Promise<UsageRequestDescriptor[]>,
	): Promise<void> {
		this.#epoch += 1;
		this.#bumpRefreshEpoch(provider);
		const prefix = provider
			? `${USAGE_REPORT_KEY_PREFIX}${this.#usageCacheProviderKey(provider)}:`
			: USAGE_REPORT_KEY_PREFIX;
		if (!this.deletePrefix(prefix)) {
			// Third-party stores may not support prefix deletion. Clear every active
			// request key instead, including API-key and environment credentials.
			const requests = await collectRequests();
			for (const request of requests) {
				if (provider && request.provider !== provider) continue;
				this.set(this.reportKey(request), {
					value: null,
					expiresAt: 0,
				});
			}
		}
		if (!this.#store.fetchUsageReports) this.markForceRefresh(provider);
	}

	invalidateProviderKey(providerKey: string): void {
		const oauthSuffix = ":oauth";
		if (!providerKey.endsWith(oauthSuffix)) return;
		this.invalidate(providerKey.slice(0, -oauthSuffix.length));
	}
}

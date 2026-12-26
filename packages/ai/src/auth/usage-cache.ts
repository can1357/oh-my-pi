import { normalizeStencilCloudOrigin, STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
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
const USAGE_THROTTLE_KEY_PREFIX = "usage-throttle:";
const USAGE_HELD_REFRESH_KEY_PREFIX = "held-refresh:";
// A user refresh may delete ordinary reports in bulk, but not bypass a provider's minimum TTL.
const GUARDED_REPORT_KEY_PREFIX = "guarded-report:";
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
 * Shortest cool-down after a usage endpoint rejects a credential (401/403);
 * jitter only lengthens it, by up to a quarter. The same token is refused again
 * on every poll, so it is asked once per window; a re-login or token refresh
 * changes the token and probes at once.
 */
export const USAGE_AUTH_REJECTION_BACKOFF_MS = 60 * 60_000;
/** A rejected usage read and the token the probe sent; used by UsageService. */
export type UsageAuthRejection = { status: 401 | 403; secret: string };
/** What a failure cooldown remembers: a rejection, or nothing for a transient failure. */
export type UsageFailure = UsageAuthRejection | null;

/** Fingerprint of the secret a usage probe sends, to tell a replaced token from a rejected one. */
export function usageSecretFingerprint(credential: UsageCredential): string {
	return Bun.hash(credential.apiKey ?? credential.accessToken ?? "").toString(16);
}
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
/** Cached value and its logical expiry; used by UsageService. */
export type UsageCacheEntry<T> = { value: T; expiresAt: number; refreshNotBefore?: number };
/**
 * A confirmed saved-reset spend; used by ResetCredits to invalidate the spent
 * account's snapshot. Without `credentialId` no snapshot is rewritten: the call
 * is a plain invalidate. `cleared` holds the restored limit ids when the
 * provider named them. `spentAt` bounds when a spend that was confirmed late
 * happened: a report fetched after it may already show the spend.
 */
export type SpentReset = { credentialId?: number; cleared?: readonly string[]; spentAt?: number };

function parseUsageCacheEntry<T>(raw: string): UsageCacheEntry<T> | undefined {
	try {
		const parsed = JSON.parse(raw) as { value?: T; expiresAt?: unknown; refreshNotBefore?: unknown };
		const expiresAt = typeof parsed.expiresAt === "number" ? parsed.expiresAt : undefined;
		if (!expiresAt || !Number.isFinite(expiresAt)) return undefined;
		const refreshNotBefore = typeof parsed.refreshNotBefore === "number" ? parsed.refreshNotBefore : undefined;
		return { value: parsed.value as T, expiresAt, refreshNotBefore };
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
 * quota value is known to still hold, so nothing survives. A report fetched
 * after the spend is kept: its limits may already be used up again. Both stamps
 * have millisecond resolution, and a report fetched in the millisecond the
 * claim was sent cannot reflect it, so a tie counts as pre-spend.
 */
function withoutSpentReset(report: UsageReport, { cleared, spentAt }: SpentReset): UsageReport | null {
	if (spentAt !== undefined && report.fetchedAt > spentAt) return report;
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
	#manualEpoch = 0;
	#recoveryEpochs: Map<Provider, number> = new Map();
	#refreshEpochs: Map<Provider, number> = new Map();
	#allRefreshEpoch = 0;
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
		return this.#epoch + this.#manualEpoch;
	}

	/** A manual refresh cannot supersede a protected probe, but a block write or adapter swap can. */
	probeEpoch(guarded: boolean): number {
		return guarded ? this.#epoch : this.epoch;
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

	/** Last successful report under `key` while inside its retention window; the failure-path fallback. */
	lastGood(key: string): UsageReport | null {
		const report = this.getStale<UsageReport | null>(key)?.value;
		return report && Date.now() < retentionDeadline(report) ? report : null;
	}

	set<T>(key: string, entry: UsageCacheEntry<T>): void {
		const value = withoutRawPayload(entry.value);
		const deadline = value === null ? undefined : retentionDeadline(value);
		// Failure cooldowns must not make a last-good report fresh beyond retention.
		const expiresAt = deadline === undefined ? entry.expiresAt : Math.min(entry.expiresAt, deadline);
		const payload = JSON.stringify({ value, expiresAt, refreshNotBefore: entry.refreshNotBefore });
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
		if (request.provider === STENCIL_PROVIDER) return normalizeStencilCloudOrigin(request.baseUrl);
		// Ultra's account endpoint uses the origin only, including when inference specifies /v1beta.
		if (request.provider === "google-ai-ultra") {
			const origin = request.baseUrl && URL.parse(request.baseUrl)?.origin;
			return !origin || origin === "https://generativelanguage.googleapis.com" ? "default" : origin;
		}
		if (request.provider !== "anthropic") return request.baseUrl?.trim().replace(/\/+$/, "") || "default";
		const root = normalizeClaudeApiBaseUrl(request.baseUrl);
		return root === DEFAULT_CLAUDE_API_BASE_URL ? "default" : root;
	}

	#endpointKey(request: Pick<UsageRequestDescriptor, "provider" | "baseUrl">): string {
		return `${this.#usageCacheProviderKey(request.provider)}:${this.#reportBaseUrl(request)}`;
	}

	/** Endpoint-wide 429 cooldown: the usage endpoint limits per source IP, not per account. */
	throttleKey(request: Pick<UsageRequestDescriptor, "provider" | "baseUrl">): string {
		return `${USAGE_THROTTLE_KEY_PREFIX}${this.#endpointKey(request)}`;
	}

	/**
	 * When a user refresh last found this endpoint held by a 429, else 0. A
	 * report fetched no later than that is still owed the refresh: it stands in
	 * while the hold lasts and is neither fresh nor a failure fallback after it.
	 */
	heldRefreshAt(request: Pick<UsageRequestDescriptor, "provider" | "baseUrl">): number {
		return this.get<number>(`${USAGE_HELD_REFRESH_KEY_PREFIX}${this.#endpointKey(request)}`)?.value ?? 0;
	}

	/** Record a user refresh against `endpoint` when a 429 holds it; whether one does. */
	#holdRefresh(endpoint: string, now: number): boolean {
		if ((this.get<null>(`${USAGE_THROTTLE_KEY_PREFIX}${endpoint}`)?.expiresAt ?? 0) <= now) return false;
		this.set(`${USAGE_HELD_REFRESH_KEY_PREFIX}${endpoint}`, {
			value: now,
			expiresAt: now + USAGE_LAST_GOOD_RETENTION_MS,
		});
		return true;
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

	#reportPrefix(provider: Provider): string {
		const prefix = this.#usageProviders(provider)?.minRefreshIntervalMs
			? GUARDED_REPORT_KEY_PREFIX
			: USAGE_REPORT_KEY_PREFIX;
		return `${prefix}${this.#usageCacheProviderKey(provider)}:`;
	}

	reportKey(request: UsageRequestDescriptor): string {
		const baseUrl = this.#reportBaseUrl(request);
		const identity = usageCacheIdentity(request.credential);
		const cacheKey = `${this.#reportPrefix(request.provider)}${baseUrl}:${identity}`;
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
			const floor = this.#usageProviders(provider)?.minRefreshIntervalMs;
			if (floor && !spentReset) {
				// A 429 supersedes the old success without permitting an early probe.
				const refreshNotBefore = cached?.refreshNotBefore;
				const expiresAt =
					refreshNotBefore ?? (cached?.value ? cached.value.fetchedAt + floor : (cached?.expiresAt ?? expired));
				this.set(cacheKey, { value: null, expiresAt, refreshNotBefore });
				continue;
			}
			let value = cached?.value ?? null;
			if (value && entry.id === spentReset?.credentialId) value = withoutSpentReset(value, spentReset);
			this.set(cacheKey, { value, expiresAt: expired });
		}
	}

	/** A confirmed reset permits one fresh probe even during a pre-reset failure cooldown. */
	invalidateAfterReset(provider: Provider, baseUrl: string | undefined, spentReset: SpentReset): void {
		this.#recoveryEpochs.set(provider, this.recoveryEpoch(provider) + 1);
		this.#bumpRefreshEpoch(provider);
		if (!this.deletePrefix(`failure:${this.#reportPrefix(provider)}`)) {
			const keys = new Set(this.#usageReportCacheKeysByProvider.get(provider));
			for (const entry of this.#pool.entries(provider)) {
				keys.add(this.reportKey(usageRequest(provider, buildUsageCredential(entry.credential), baseUrl)));
			}
			for (const key of keys) this.set(this.failureKey(key), { value: null, expiresAt: 0 });
		}
		if (!this.deletePrefix(`${USAGE_THROTTLE_KEY_PREFIX}${this.#usageCacheProviderKey(provider)}:`)) {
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
		const prefix = this.#reportPrefix(provider);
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
	 *
	 * An endpoint held by a 429 keeps its snapshots: no probe can run until the
	 * hold ends, so dropping them would only leave its accounts without a report
	 * until then. The refresh is recorded against the endpoint instead (see
	 * {@link heldRefreshAt}), so the first read after the hold probes.
	 */
	async clearReports(
		provider: string | undefined,
		collectRequests: () => Promise<UsageRequestDescriptor[]>,
	): Promise<void> {
		this.#manualEpoch += 1;
		this.#bumpRefreshEpoch(provider);
		const now = Date.now();
		if (this.#store.deleteCachePrefix) {
			// Held endpoints come from the holds the store has, so a configured base
			// URL counts and no credential is resolved. The store spares their rows
			// in the delete itself: nothing is copied back over a concurrent write.
			const scope = provider ? `${this.#usageCacheProviderKey(provider)}:` : "";
			const throttles = `${USAGE_CACHE_PREFIX}${USAGE_THROTTLE_KEY_PREFIX}`;
			const reports = `${USAGE_CACHE_PREFIX}${USAGE_REPORT_KEY_PREFIX}`;
			const spared: string[] = [];
			for (const key of this.#store.listCacheKeys?.(`${throttles}${scope}`) ?? []) {
				const endpoint = key.slice(throttles.length);
				if (!this.#holdRefresh(endpoint, now)) continue;
				// The account identity opens with the credential type; naming it keeps
				// `host:port` endpoints from matching a hold on `host`.
				spared.push(`${reports}${endpoint}:oauth|`, `${reports}${endpoint}:api_key|`);
			}
			this.#store.deleteCachePrefix(`${reports}${scope}`, spared);
		} else {
			// Third-party stores may not support prefix deletion. Clear every active
			// request key instead, including API-key and environment credentials.
			for (const request of await collectRequests()) {
				if (provider && request.provider !== provider) continue;
				if (this.#usageProviders(request.provider)?.minRefreshIntervalMs) continue;
				if (this.#holdRefresh(this.#endpointKey(request), now)) continue;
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

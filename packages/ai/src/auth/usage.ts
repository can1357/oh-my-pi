import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import {
	discoverGitHubCopilotAccount,
	parseGitHubCopilotApiKey,
	rememberCopilotTokenBilling,
	resolveCopilotTokenBilling,
} from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { $pickenv, logger } from "@oh-my-pi/pi-utils";
import { getEnvApiKey } from "../env-api-key";
import * as AIError from "../error";
import type { OAuthCredentials } from "../registry/oauth/types";
import { providerPauseReason } from "../registry/oauth";
import type { Provider } from "../types";
import { resolveUsedFraction } from "../usage";
import type {
	ClientUsageReport,
	ClientUsageSummary,
	CredentialRankingContext,
	UsageCredential,
	UsageFetchParams,
	UsageHistoryEntry,
	UsageHistoryQuery,
	UsageLimit,
	UsageLogger,
	UsageProvider,
	UsageReport,
} from "../usage";
import { githubApiBaseUrlFor } from "../usage/github-copilot";
import { DEFAULT_USAGE_PROVIDERS } from "../usage/registry";
import { wrapFetchForProxy } from "../utils/proxy";
import { raceSignal } from "./abort";
import type { SessionAffinity } from "./affinity";
import type { CredentialBlocks } from "./blocks";
import type { KeyOverrides } from "./cascade";
import {
	buildUsageCredential,
	oauthUsageRequest,
	USAGE_FAILURE_BACKOFF_MS,
	USAGE_HEADER_INGEST_INTERVAL_MS,
	usageCacheIdentity,
	usageRequest,
} from "./usage-cache";
import type { UsageCache, UsageRequestDescriptor } from "./usage-cache";
import type { CredentialPool } from "./pool";
import type { RankingStrategyResolver } from "../usage/registry";
import { mergeRefreshedOrganizationScope, oauthRefreshSkewMs } from "./refresh";
import type { OAuthRefresher } from "./refresh";
import { USAGE_REPORT_TTL_MS } from "./sqlite-credential-store";
import type { AuthCredentialStore } from "./store";
import type { AuthCredential, OAuthCredential, ObservedUsageInput, UsageApi, UsageHeaderIngestOptions } from "./types";
import {
	blockUsageReports,
	dedupeUsageReports,
	isBlockDerivedReport,
	isCurrentUsageLimit,
	isUsageLimitExhausted,
	scopedUsageLimits,
	usageReportMetadataValue,
	usageReportScopeAccountId,
} from "./usage-report";

/** Reject stale evidence before block reconciliation can remove a cooldown. */
export function reportPassesUsageCutoff(report: UsageReport, usageAfter: number | undefined): boolean {
	if (usageAfter === undefined) return true;
	if (!(Number.isFinite(report.fetchedAt) && report.fetchedAt > usageAfter)) return false;
	// A merged report can carry limits retained from an older snapshot even though
	// the report-wide `fetchedAt` reflects only the newest overlay. Require the
	// retained data itself to be newer than the cutoff before it can heal blocks,
	// otherwise a stale healthy row can reconcile a block whose quota never reset.
	for (const limit of report.limits) {
		if (typeof limit.fetchedAt === "number" && Number.isFinite(limit.fetchedAt) && limit.fetchedAt <= usageAfter) {
			return false;
		}
	}
	return true;
}

/** Convert an OAuth usage credential into a refreshable stored shape; used by probes and health. */
export function buildRefreshableOauthCredential(credential: UsageCredential): OAuthCredential | null {
	if (!credential.accessToken || !credential.refreshToken || credential.expiresAt === undefined) {
		return null;
	}
	return {
		type: "oauth",
		access: credential.accessToken,
		refresh: credential.refreshToken,
		expires: credential.expiresAt,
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

/** Merge refreshed OAuth tokens and identity into a usage credential; used by probes and health. */
export function mergeRefreshedUsageCredential(
	credential: UsageCredential,
	refreshed: OAuthCredentials,
): UsageCredential {
	return {
		...credential,
		accessToken: refreshed.access,
		refreshToken: refreshed.refresh,
		expiresAt: refreshed.expires,
		accountId: refreshed.accountId ?? credential.accountId,
		projectId: refreshed.projectId ?? credential.projectId,
		email: refreshed.email ?? credential.email,
		enterpriseUrl: refreshed.enterpriseUrl ?? credential.enterpriseUrl,
		apiEndpoint: refreshed.apiEndpoint ?? credential.apiEndpoint,
		kiroProfileArn: refreshed.kiroProfileArn ?? credential.kiroProfileArn,
		...mergeRefreshedOrganizationScope(credential, refreshed),
	};
}

/**
 * `pending`'s value when it settles within the current microtask drain, i.e.
 * without waiting on I/O or timers; otherwise `fallback()`, leaving `pending`
 * running. `pending` must not reject.
 */
async function settledWithoutIo<T>(pending: Promise<T>, fallback: () => T): Promise<T> {
	const tick = Promise.withResolvers<undefined>();
	const immediate = setImmediate(tick.resolve);
	const settled = await Promise.race([pending.then(value => ({ value })), tick.promise]);
	clearImmediate(immediate);
	return settled ? settled.value : fallback();
}

/** Request scope for a known usage read, with a bounded wait when routing depends on fresh metadata. */
export interface KnownUsageOptions {
	baseUrl?: string;
	signal?: AbortSignal;
	waitForRefresh?: boolean;
	/** Only a report fetched strictly after this cutoff may heal stale blocks; stale evidence is still returned. */
	usageAfter?: number;
}

/** Dependencies for usage fetching and cache coordination; supplied by AuthStorage. */
export interface UsageServiceDeps {
	store: AuthCredentialStore;
	pool: CredentialPool;
	overrides: KeyOverrides;
	refresher: OAuthRefresher;
	cache: UsageCache;
	blocks: CredentialBlocks;
	affinity: SessionAffinity;
	strategies: RankingStrategyResolver;
	usageProviders: (provider: Provider) => UsageProvider | undefined;
	fetch: typeof fetch;
	requestTimeoutMs: number;
	/** The key inference would send (the auth cascade); `usesRequestKey` adapters probe with it. */
	requestKey: (provider: Provider) => Promise<string | undefined>;
	logger: UsageLogger;
}

type UsageReportsOptions = NonNullable<Parameters<UsageApi["reports"]>[0]>;

/**
 * Copy of `report` carrying the durable row id of the stored credential the
 * probe ran as (`metadata.credentialId`). API-key accounts have no OAuth
 * identity, so the row id is the only attribute that ties a report to the
 * account the session router actually serves from; consumers that don't read
 * it are unaffected. Returns cached objects untouched for unattributed
 * requests (env/runtime keys, broker aggregates).
 */
function tagReportCredentialId(report: UsageReport | null, request: UsageRequestDescriptor): UsageReport | null {
	if (!report || request.credentialId === undefined) return report;
	if (report.metadata?.credentialId === request.credentialId) return report;
	return { ...report, metadata: { ...report.metadata, credentialId: request.credentialId } };
}

/** Usage reports: per-credential cached fetches, aggregate reports, header ingestion, history. */
export class UsageService implements UsageApi {
	#deps: UsageServiceDeps;
	/** Runtime extension providers take precedence over configured and resolver providers. */
	#runtimeUsageProviderOverrides: Map<Provider, { provider: UsageProvider; apiKey?: string }> = new Map();
	/** Configuration-sourced providers (models.yml gateways); above the resolver, below runtime overrides. */
	#configuredUsageProviders: Map<Provider, UsageProvider> = new Map();
	/** One probe per credential report key, tagged with the refresh epoch it can answer. */
	#usageRequestInFlight: Map<string, { refreshEpoch: number; promise: Promise<UsageReport | null> }> = new Map();
	#usageHeaderIngestAt: Map<string, number> = new Map();
	#usageReportsInFlight: Map<string, Promise<UsageReport[] | null>> = new Map();
	/** Background Copilot billing-mode probes, one per token hash for the life of the process. */
	#billingModeProbes: Map<string, Promise<void>> = new Map();
	/** Resolved failure-cache key for each stored row in the latest poll, including cache hits. */
	#rowFailureKeys = new Map<string, string>();
	/** Usage providers already warned about by {@link supports}. */
	readonly #throwingSupports = new WeakSet<UsageProvider>();
	/** How long a fetched report stays fresh; `null` turns polling off (see {@link #offProbeDue}). */
	#refreshIntervalMs: number | null = USAGE_REPORT_TTL_MS;
	/** Polling off: the cache refresh epoch each report key last probed under. */
	#offProbedEpochs = new Map<string, number>();
	readonly fetch: typeof fetch;
	readonly logger: UsageLogger;
	readonly requestTimeoutMs: number;

	constructor(deps: UsageServiceDeps) {
		this.#deps = deps;
		this.fetch = deps.fetch;
		this.logger = deps.logger;
		this.requestTimeoutMs = deps.requestTimeoutMs;
	}

	authRejection(provider: Provider, credentialId: number): number | undefined {
		const key = this.#rowFailureKeys.get(`${provider}:${credentialId}`);
		if (!key) return undefined;
		const failure = this.#deps.cache.get<number | null>(key);
		return failure && failure.expiresAt > Date.now() && (failure.value === 401 || failure.value === 403)
			? failure.value
			: undefined;
	}

	/** Whether OAuth usage can be fetched via a provider or the store hook. */
	canFetchOAuthUsage(provider: Provider): boolean {
		return this.providerFor(provider) !== undefined || this.#deps.store.getUsageReport !== undefined;
	}

	/**
	 * The {@link UsageProvider} registered for `provider`, or undefined when the
	 * provider has no usage endpoint at all. Lets callers tell "a credential we
	 * could have fetched usage for but didn't" apart from "a provider with no
	 * usage concept" (web-search keys, local/keyless servers, inference
	 * providers without a usage API) — the latter never warrants a usage row.
	 * A provider paused by its auth rules (`disabled "<reason>"`) has none, so
	 * no usage collection or probe ever calls it.
	 */
	providerFor(provider: Provider): UsageProvider | undefined {
		if (providerPauseReason(provider) !== undefined) return undefined;
		return (
			this.#runtimeUsageProviderOverrides.get(provider)?.provider ??
			this.#configuredUsageProviders.get(provider) ??
			this.#deps.usageProviders(provider)
		);
	}

	/** Whether `usageProvider` can report for `params`. One that throws cannot, so it fails no other provider's usage. */
	supports(usageProvider: UsageProvider, params: UsageFetchParams): boolean {
		try {
			return !usageProvider.supports || usageProvider.supports(params);
		} catch {
			if (!this.#throwingSupports.has(usageProvider)) {
				this.#throwingSupports.add(usageProvider);
				// Not the error's text, which may hold the credential.
				logger.warn("Usage provider threw while checking for support; skipping it", { provider: params.provider });
			}
			return false;
		}
	}

	/**
	 * Install a runtime usage provider override (not persisted to disk).
	 *
	 * Runtime overrides are checked before the configured resolver, including its
	 * built-in fallback. Removing the override restores that resolver unchanged.
	 *
	 * Cached reports are invalidated when the override replaces another adapter,
	 * like {@link replaceConfiguredProviders}. A provider gaining its first
	 * adapter keeps them: an extension registers on every startup, and the
	 * persisted reports were written by another process with that same
	 * registration, under the same cache version.
	 */
	setProvider(provider: Provider, usageProvider: UsageProvider, apiKey?: string): void {
		const before =
			this.#runtimeUsageProviderOverrides.get(provider)?.provider ??
			this.#configuredUsageProviders.get(provider) ??
			this.#deps.usageProviders(provider);
		this.#runtimeUsageProviderOverrides.set(provider, {
			provider: usageProvider,
			apiKey,
		});
		if (before !== undefined && before !== usageProvider) this.#deps.cache.invalidateForProvider(provider);
	}
	/** Carry runtime and configured registrations over from the service this one replaces (store swap). */
	adoptRegistrations(previous: UsageService): void {
		this.#runtimeUsageProviderOverrides = previous.#runtimeUsageProviderOverrides;
		this.#configuredUsageProviders = previous.#configuredUsageProviders;
		this.#refreshIntervalMs = previous.#refreshIntervalMs;
	}

	setRefreshInterval(intervalMs: number | null): void {
		this.#refreshIntervalMs = intervalMs;
	}

	/**
	 * Replace every configuration-sourced usage provider. A provider whose
	 * effective adapter changes has its cached reports invalidated, like
	 * {@link setProvider}; one shadowed by a runtime override keeps them, and so
	 * does one gaining its first adapter, whose persisted reports another process
	 * wrote with that same configuration.
	 */
	replaceConfiguredProviders(providers: ReadonlyMap<Provider, UsageProvider>): void {
		const previous = this.#configuredUsageProviders;
		for (const provider of new Set([...previous.keys(), ...providers.keys()])) {
			if (this.#runtimeUsageProviderOverrides.has(provider)) continue;
			const before = previous.get(provider) ?? this.#deps.usageProviders(provider);
			const after = providers.get(provider) ?? this.#deps.usageProviders(provider);
			if (before !== undefined && before !== after) this.#deps.cache.invalidateForProvider(provider);
		}
		this.#configuredUsageProviders = new Map(providers);
	}

	/** Remove a runtime usage provider override and restore configured/default resolution. */
	removeProvider(provider: Provider): void {
		if (!this.#runtimeUsageProviderOverrides.has(provider)) return;
		this.#deps.cache.invalidateForProvider(provider);
		this.#runtimeUsageProviderOverrides.delete(provider);
	}

	/** Preserve the persisted OAuth row's login anchor and subtype metadata on usage-path refresh. */
	persistRefreshedCredential(
		provider: Provider,
		previous: UsageCredential,
		next: UsageCredential,
		credentialId = this.#deps.pool.findIdForUsageCredential(provider, previous),
	): void {
		if (credentialId === undefined) return;
		const entry = this.#deps.pool.entries(provider).find(candidate => candidate.id === credentialId);
		if (entry?.credential.type !== "oauth") return;
		this.#deps.pool.replaceById(provider, credentialId, {
			...entry.credential,
			access: next.accessToken ?? entry.credential.access,
			refresh: next.refreshToken ?? entry.credential.refresh,
			expires: next.expiresAt ?? entry.credential.expires,
			accountId: next.accountId ?? entry.credential.accountId,
			projectId: next.projectId ?? entry.credential.projectId,
			email: next.email ?? entry.credential.email,
			enterpriseUrl: next.enterpriseUrl ?? entry.credential.enterpriseUrl,
			apiEndpoint: next.apiEndpoint ?? entry.credential.apiEndpoint,
			kiroProfileArn: next.kiroProfileArn ?? entry.credential.kiroProfileArn,
			orgId: next.orgId,
			orgName: next.orgName,
			region: next.region,
		});
	}

	/**
	 * Copy a report's account billing mode (`metadata.tokenBasedBilling`) onto
	 * the stored OAuth row, so request keys built from it carry the mode. Writes
	 * only when the mode changes. A report without the flag leaves a recorded
	 * mode alone: GitHub omitting it says nothing, so it never clears a `true`.
	 * Env and API-key Copilot tokens have no row; their mode is remembered for
	 * this process instead.
	 */
	#recordBillingMode(provider: Provider, credential: UsageCredential, report: UsageReport): void {
		const tokenBasedBilling = report.metadata?.tokenBasedBilling;
		if (typeof tokenBasedBilling !== "boolean") return;
		const token = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
		if (provider === "github-copilot" && token) {
			rememberCopilotTokenBilling(parseGitHubCopilotApiKey(token).accessToken, tokenBasedBilling);
		}
		if (credential.type !== "oauth") return;
		const credentialId = this.#deps.pool.findIdForUsageCredential(provider, credential);
		if (credentialId === undefined) return;
		const entry = this.#deps.pool.entries(provider).find(candidate => candidate.id === credentialId);
		if (entry?.credential.type !== "oauth" || entry.credential.tokenBasedBilling === tokenBasedBilling) return;
		this.#deps.pool.replaceById(provider, credentialId, { ...entry.credential, tokenBasedBilling });
	}

	/**
	 * Learn a GitHub Copilot request key's unknown billing mode in the background,
	 * once per token per process. Logins from before the mode was recorded and raw
	 * `COPILOT_GITHUB_TOKEN`s otherwise keep the premium-request estimate until a
	 * quota fetch happens to run, which a lone login in print/RPC/SDK runs never
	 * triggers. A stored login's row keeps the result. Never fails: a failed probe
	 * leaves the mode unknown. GitHub Enterprise logins are probed on their own
	 * API host (as the usage provider does), never on public github.com.
	 */
	learnCopilotBillingMode(provider: string, resolved: { apiKey: string; credentialId?: number }): Promise<void> {
		if (provider !== "github-copilot") return Promise.resolve();
		const apiKey = parseGitHubCopilotApiKey(resolved.apiKey);
		if (!apiKey.accessToken || resolveCopilotTokenBilling(apiKey) !== undefined) return Promise.resolve();
		const probeKey = Bun.hash(apiKey.accessToken).toString(36);
		const existing = this.#billingModeProbes.get(probeKey);
		if (existing) return existing;
		const { credentialId } = resolved;
		const probe = (async () => {
			const signal = AbortSignal.timeout(this.requestTimeoutMs);
			const { tokenBasedBilling } = await discoverGitHubCopilotAccount(
				apiKey.accessToken,
				wrapFetchForProxy(this.fetch, provider),
				signal,
				githubApiBaseUrlFor(apiKey.enterpriseUrl),
			);
			if (tokenBasedBilling === undefined || credentialId === undefined) return;
			const entry = this.#deps.pool.entries(provider).find(candidate => candidate.id === credentialId);
			// The row may have been re-logged into another account while the probe ran.
			if (
				entry?.credential.type !== "oauth" ||
				entry.credential.access !== apiKey.accessToken ||
				entry.credential.tokenBasedBilling !== undefined
			) {
				return;
			}
			this.#deps.pool.replaceById(provider, credentialId, { ...entry.credential, tokenBasedBilling });
		})().catch(error => this.logger.debug("Copilot billing mode probe failed", { error: String(error) }));
		this.#billingModeProbes.set(probeKey, probe);
		return probe;
	}

	/** Probe a provider endpoint, refreshing near-expiry OAuth tokens when possible. */
	async #fetchUsageUncached(
		request: UsageRequestDescriptor,
		timeoutMs?: number,
	): Promise<UsageReport | 401 | 403 | null> {
		const providerImpl = this.providerFor(request.provider);
		if (!providerImpl) return null;

		const timeoutSignal =
			typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
				? AbortSignal.timeout(timeoutMs)
				: undefined;
		let params: UsageFetchParams = {
			...request,
			accountKey: usageCacheIdentity(request.credential),
			signal: timeoutSignal,
		};

		if (
			request.credential.type === "oauth" &&
			request.credential.expiresAt !== undefined &&
			Date.now() + oauthRefreshSkewMs(request.provider) >= request.credential.expiresAt
		) {
			const refreshableCredential = buildRefreshableOauthCredential(request.credential);
			if (refreshableCredential) {
				try {
					const refreshableCredentialId = this.#deps.pool.findIdForUsageCredential(
						request.provider,
						request.credential,
					);
					const refreshed = await this.#deps.refresher.refresh(
						request.provider,
						refreshableCredential,
						refreshableCredentialId,
						timeoutSignal,
						"usage-probe",
					);
					const refreshedCredential = mergeRefreshedUsageCredential(request.credential, refreshed);
					this.persistRefreshedCredential(
						request.provider,
						request.credential,
						refreshedCredential,
						refreshableCredentialId,
					);
					params = {
						...request,
						credential: refreshedCredential,
						accountKey: usageCacheIdentity(refreshedCredential),
						signal: timeoutSignal,
					};
				} catch (error) {
					const errorMsg = String(error);
					if (request.credential.expiresAt <= Date.now() && AIError.isDefinitiveOAuthFailure(error)) {
						// The current access token is unusable, so don't replay an
						// old usage report after its rotating refresh token is revoked.
						// This changes cache state only; usage polling remains
						// non-authoritative about the credential lifecycle.
						this.#deps.cache.set(this.#deps.cache.reportKey(request), {
							value: null,
							expiresAt: 0,
						});
					}
					// Usage polling is advisory. A refresh can fail while the current
					// access token remains valid inside the refresh skew, so probe with
					// that token and never mutate credential state from this path.
					this.logger?.debug("Usage credential refresh failed, using original credential", {
						provider: request.provider,
						error: errorMsg,
					});
				}
			}
		}

		if (!this.supports(providerImpl, params)) return null;

		try {
			const previousReport = this.#deps.cache.getStale<UsageReport | null>(
				this.#deps.cache.reportKey(request),
			)?.value;
			const report = await providerImpl.fetchUsage(params, {
				fetch: wrapFetchForProxy(this.fetch, params.provider),
				history: sinceMs => {
					const accountKey = usageCacheIdentity(request.credential);
					return this.history({ provider: request.provider, sinceMs }).filter(
						entry => entry.accountKey === accountKey,
					);
				},
				logger: this.logger,
				onRateLimit: retryAfter => this.#recordRateLimit(request, retryAfter),
				...(previousReport ? { previousReport } : {}),
			});
			// Attribute the report to the credential's organization. The orgId and
			// orgName fallbacks apply independently: Claude's usage endpoint stamps
			// orgId from the `anthropic-organization-id` response header but never
			// carries a display name, so the stored name must still be attached.
			// Never attach the stored name over a DIFFERENT org's report.
			if (report && params.credential.orgId !== undefined) {
				const metadata = report.metadata ?? {};
				const sameOrg = metadata.orgId === undefined || metadata.orgId === params.credential.orgId;
				const needsOrgId = metadata.orgId === undefined;
				const needsOrgName = sameOrg && params.credential.orgName !== undefined && metadata.orgName === undefined;
				if (needsOrgId || needsOrgName) {
					report.metadata = {
						...metadata,
						...(needsOrgId ? { orgId: params.credential.orgId } : {}),
						...(needsOrgName ? { orgName: params.credential.orgName } : {}),
					};
				}
			}
			if (report) this.#recordBillingMode(request.provider, params.credential, report);
			return report;
		} catch (error) {
			logger.debug("AuthStorage usage fetch failed", {
				provider: request.provider,
				error: String(error),
			});
			if (error instanceof AIError.ProviderHttpError && (error.status === 401 || error.status === 403)) {
				// Definitive auth failure (revoked key, lapsed subscription): purge
				// the last-good report so #fetchUsageCached's failure branch can't
				// keep rendering and ranking from stale quota the way it does for
				// transient failures. Mirrors the definitive-OAuth-refresh path.
				this.#deps.cache.set(this.#deps.cache.reportKey(request), {
					value: null,
					expiresAt: 0,
				});
				return error.status;
			}
			return null;
		}
	}

	/**
	 * Hold every account on the endpoint for the provider's failure backoff, or the server's
	 * `Retry-After` when longer. The hold lives in the shared cache, so other sessions stop probing too.
	 */
	#recordRateLimit(request: UsageRequestDescriptor, retryAfter: string | null): void {
		const key = this.#deps.cache.throttleKey(request);
		const now = Date.now();
		const seconds = Number(retryAfter ?? Number.NaN);
		const headerUntil = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(retryAfter ?? "");
		const expiresAt = Math.max(
			now + (this.providerFor(request.provider)?.failureBackoffMs ?? USAGE_FAILURE_BACKOFF_MS),
			Number.isFinite(headerUntil) ? headerUntil : 0,
			this.#deps.cache.get<null>(key)?.expiresAt ?? 0,
		);
		this.#deps.cache.set(key, { value: null, expiresAt });
	}

	/**
	 * Polling off: whether this read may still reach the endpoint. It may once per report key after
	 * each cache refresh epoch bump (user refresh, confirmed reset, adapter swap), when a probe is
	 * already in flight, and when the last report holds an exhausted window whose reset has passed —
	 * that report would keep blocking the account, which gets no fresher headers while blocked.
	 */
	#offProbeDue(provider: Provider, cacheKey: string, lastGood: UsageReport | null, now: number): boolean {
		if (this.#usageRequestInFlight.has(cacheKey)) return true;
		if (lastGood?.limits.some(limit => isUsageLimitExhausted(limit) && (limit.window?.resetsAt ?? now) < now)) {
			return true;
		}
		const epoch = this.#deps.cache.refreshEpoch(provider);
		if ((this.#offProbedEpochs.get(cacheKey) ?? 0) >= epoch) return false;
		this.#offProbedEpochs.set(cacheKey, epoch);
		return true;
	}

	/** Cache a credential report with jitter and failure cooldown. */
	async #fetchUsageCached(
		request: UsageRequestDescriptor,
		options: { timeoutMs?: number; usageAfter?: number; background?: boolean } = {},
	): Promise<UsageReport | null> {
		const timeoutMs = options.timeoutMs;
		const cacheKey = this.#deps.cache.reportKey(request);
		const failureKey = this.#deps.cache.failureKey(cacheKey);
		if (request.credentialId !== undefined) {
			this.#rowFailureKeys.set(`${request.provider}:${request.credentialId}`, failureKey);
		}
		const now = Date.now();
		const cached = this.#deps.cache.get<UsageReport | null>(cacheKey);
		// Fresh cache hit: return whatever's there (success or null fallback). An entry
		// written under a longer interval than the current one counts as stale.
		const providerImpl = this.providerFor(request.provider);
		const floor = providerImpl?.minRefreshIntervalMs ?? 0;
		const interval = this.#refreshIntervalMs;
		// A refresh asked while a 429 held the endpoint is still owed to reports fetched before it.
		const owedRefresh = (report: UsageReport | null | undefined): boolean =>
			!!report && report.fetchedAt <= this.#deps.cache.heldRefreshAt(request);
		if (
			cached &&
			cached.expiresAt > now &&
			(interval === null ||
				cached.expiresAt - now <= Math.max(interval, floor) ||
				(cached.refreshNotBefore ?? 0) > now) &&
			!owedRefresh(cached.value)
		) {
			return cached.value;
		}
		// Status polling and credential selection never start or await an on-demand probe.
		if (options.background && providerImpl?.onDemandOnly) return null;

		const failure = this.#deps.cache.get<number | null>(failureKey);
		const throttle = this.#deps.cache.get<null>(this.#deps.cache.throttleKey(request));
		const held = throttle !== undefined && throttle.expiresAt > now;
		if (held || (failure && failure.expiresAt > now)) {
			const lastGood = this.#deps.cache.lastGood(cacheKey);
			// Only the hold lets a report stand in for the refresh it is owed.
			return held || !owedRefresh(lastGood) ? lastGood : null;
		}

		// Polling off spends its one probe per refresh only once a probe can run.
		if (interval === null) {
			const lastGood = this.#deps.cache.lastGood(cacheKey);
			if (!this.#offProbeDue(request.provider, cacheKey, lastGood, now)) return lastGood;
		}

		// Invalidation must not fork an already-running credential probe. Share it;
		// only a refresh that postdates its start (user refresh, confirmed reset)
		// earns one successor probe.
		const inFlight = this.#usageRequestInFlight.get(cacheKey);
		if (inFlight) {
			const report = await inFlight.promise;
			return inFlight.refreshEpoch === this.#deps.cache.refreshEpoch(request.provider)
				? report
				: this.#fetchUsageCached(request, options);
		}
		const usageCacheEpoch = this.#deps.cache.probeEpoch(floor > 0);
		const refreshEpoch = this.#deps.cache.refreshEpoch(request.provider);
		const recoveryEpoch = this.#deps.cache.recoveryEpoch(request.provider);
		const promise = (async () => {
			const result = await this.#fetchUsageUncached(request, timeoutMs);
			// Block marks bump the generation too: a report racing a fresh 429 may
			// predate it, so it answers this probe but is neither cached nor used
			// to heal blocks.
			const invalidated = usageCacheEpoch !== this.#deps.cache.probeEpoch(floor > 0);
			if (result !== null && typeof result !== "number") {
				const report = result;
				if (invalidated) return floor > 0 ? null : report;
				if (reportPassesUsageCutoff(report, options.usageAfter)) {
					this.#deps.blocks.reconcileRequest(request, report);
				}
				// Success: stagger per-credential cache expiry so all accounts don't
				// refresh in the same window — Anthropic / OpenAI rate-limit `/usage`
				// per source IP regardless of account, and synchronized 5-credential
				// fan-out trips 429s every cycle. Expiry falls in the last quarter
				// before the interval, so refresh times decorrelate within a few cycles
				// and a poller on that interval always finds the report stale.
				const ttlMs = this.#refreshIntervalMs ?? USAGE_REPORT_TTL_MS;
				const hint = report.metadata?.pollAfterMs;
				const pollFloor = typeof hint === "number" && Number.isFinite(hint) ? Math.max(floor, hint) : floor;
				const completedAt = Date.now();
				this.#deps.cache.set(cacheKey, {
					value: report,
					expiresAt: completedAt + Math.max(pollFloor, ttlMs * (1 - Math.random() * 0.25)),
					refreshNotBefore: pollFloor > 0 ? completedAt + pollFloor : undefined,
				});
				this.#recordUsageHistory(request, report);
				return report;
			}
			// Failure: apply a short jittered cool-down so the credential doesn't
			// re-hit the endpoint on every poll. Most providers serve the last good
			// value through transient failures. Session-cookie providers can opt out
			// so an expired login does not display stale quota indefinitely.
			// Read the current cache, not the snapshot at probe start. A reset
			// can preserve unaffected windows while another account gets blocked.
			const retainLastGood = providerImpl?.retainLastGoodOnFailure !== false;
			const retained = retainLastGood ? this.#deps.cache.lastGood(cacheKey) : null;
			const lastGood = owedRefresh(retained) ? null : retained;
			const failureBackoffMs = providerImpl?.failureBackoffMs ?? USAGE_FAILURE_BACKOFF_MS;
			const backoffJitter = failureBackoffMs * (Math.random() * 0.5 - 0.25);
			const coolDown = Date.now() + failureBackoffMs + backoffJitter;
			// Dropping snapshots is not recovery from a failed endpoint. Persist its
			// cooldown even if a manual refresh or block update raced this probe.
			// A confirmed reset is the exception: the old failure cannot suppress
			// the first post-reset probe.
			if (recoveryEpoch === this.#deps.cache.recoveryEpoch(request.provider)) {
				// The cooldown owns its reason. A subsequent process can explain a cached
				// rejection without resolving the stored reference again for display.
				this.#deps.cache.set(failureKey, { value: result, expiresAt: coolDown });
			}
			if (!invalidated) this.#deps.cache.set(cacheKey, { value: lastGood, expiresAt: coolDown });
			return lastGood;
		})().finally(() => {
			this.#usageRequestInFlight.delete(cacheKey);
		});

		this.#usageRequestInFlight.set(cacheKey, { refreshEpoch, promise });
		const report = await promise;
		return refreshEpoch === this.#deps.cache.refreshEpoch(request.provider)
			? report
			: this.#fetchUsageCached(request, options);
	}

	/**
	 * Append a freshly fetched report to durable usage history (when the store
	 * supports it). The usage cache is latest-snapshot-only — these rows are
	 * the only place limit utilization is kept over time.
	 */
	#recordUsageHistory(request: UsageRequestDescriptor, report: UsageReport): void {
		const record = this.#deps.store.recordUsageSnapshots;
		if (!record || report.limits.length === 0) return;
		const recordedAt = Number.isFinite(report.fetchedAt) && report.fetchedAt > 0 ? report.fetchedAt : Date.now();
		const accountKey = usageCacheIdentity(request.credential);
		const metadata = report.metadata ?? {};
		const metaEmail = typeof metadata.email === "string" ? metadata.email : undefined;
		const metaAccountId = typeof metadata.accountId === "string" ? metadata.accountId : undefined;
		const entries: UsageHistoryEntry[] = report.limits.map(limit => ({
			recordedAt,
			provider: request.provider,
			accountKey,
			email: request.credential.email ?? metaEmail,
			accountId: request.credential.accountId ?? limit.scope.accountId ?? metaAccountId,
			limitId: limit.id,
			label: limit.label,
			windowLabel: limit.window?.label ?? limit.scope.windowId,
			usedFraction: resolveUsedFraction(limit),
			status: limit.status,
			resetsAt: limit.window?.resetsAt,
		}));
		try {
			record.call(this.#deps.store, entries);
		} catch (error) {
			this.logger?.debug("usage history record failed", {
				provider: request.provider,
				error: String(error),
			});
		}
	}

	/**
	 * Recorded usage-limit snapshots, oldest first. Empty when the underlying
	 * store has no durable history (e.g. a broker-backed remote store).
	 */
	history(query?: UsageHistoryQuery): UsageHistoryEntry[] {
		return this.#deps.store.listUsageHistory?.(query) ?? [];
	}

	/**
	 * Forward one completed request's usage to the store's observer hook.
	 * Broker-backed stores batch these into per-install reports so the broker
	 * can track actual token burn per client; local stores have no hook and
	 * the call is a no-op.
	 */
	observe(entry: ObservedUsageInput): void {
		const record = this.#deps.store.recordObservedUsage;
		if (!record) return;
		try {
			record.call(
				this.#deps.store,
				[
					{
						at: entry.at ?? Date.now(),
						provider: entry.provider,
						model: entry.model,
						requests: 1,
						inputTokens: entry.usage.input,
						outputTokens: entry.usage.output,
						cacheReadTokens: entry.usage.cacheRead,
						cacheWriteTokens: entry.usage.cacheWrite,
						costUsd: Number.isFinite(entry.costUsd) ? (entry.costUsd ?? 0) : 0,
					},
				],
				entry.client,
			);
		} catch (error) {
			this.logger?.debug("observed usage record failed", {
				provider: entry.provider,
				error: String(error),
			});
		}
	}

	/** Broker host: persist one client's observed-usage report (per-install token burn). */
	recordClient(report: ClientUsageReport): boolean {
		const record = this.#deps.store.recordClientUsage;
		if (!record) return false;
		record.call(this.#deps.store, report);
		return true;
	}

	/** Broker host: aggregate recorded per-client usage since `sinceMs`. */
	clientSummary(sinceMs: number): ClientUsageSummary {
		return this.#deps.store.getClientUsageSummary?.(sinceMs) ?? { clients: [] };
	}

	/** Merge rate-limit headers into the latest account report. */
	ingestHeaders(provider: Provider, headers: Record<string, string>, options?: UsageHeaderIngestOptions): boolean {
		const parseHeaders = this.providerFor(provider)?.parseRateLimitHeaders;
		if (!parseHeaders) return false;

		const credential = this.#signingOAuth(provider, options);
		if (!credential) return false;

		const cacheKey = this.#deps.cache.reportKey(oauthUsageRequest(provider, credential, options?.baseUrl));
		const now = Date.now();
		const parsedReport = parseHeaders(headers, now, { responseStatus: options?.responseStatus });
		if (!parsedReport) return false;
		// Throttled to one ingest per interval — except when a window reads
		// exhausted: persist that snapshot immediately. A full-backed cache can
		// then block the next getApiKey; a cold header-only snapshot first probes
		// the usage endpoint.
		const exhausted = parsedReport.limits.some(limit => isUsageLimitExhausted(limit));
		const last = this.#usageHeaderIngestAt.get(cacheKey);
		if (!exhausted && last !== undefined && now - last < USAGE_HEADER_INGEST_INTERVAL_MS) return false;
		const metadata: Record<string, unknown> = { ...parsedReport.metadata };
		if (credential.accountId && metadata.accountId === undefined) metadata.accountId = credential.accountId;
		if (credential.email && metadata.email === undefined) metadata.email = credential.email;
		if (credential.projectId && metadata.projectId === undefined) metadata.projectId = credential.projectId;
		if (credential.orgId && metadata.orgId === undefined) metadata.orgId = credential.orgId;
		if (credential.orgName && metadata.orgName === undefined) metadata.orgName = credential.orgName;
		const report: UsageReport = { ...parsedReport, metadata };

		// A login the store lends rather than holds keeps its reports in this cache.
		if (this.#deps.store.coversUsage?.(provider, credential) ?? true) {
			const storeIngest = this.#deps.store.ingestUsageReport?.bind(this.#deps.store);
			if (storeIngest) {
				const ingested = storeIngest(provider, credential, report);
				if (ingested) this.#usageHeaderIngestAt.set(cacheKey, now);
				return ingested;
			}
			if (this.#deps.store.fetchUsageReports) return false;
		}
		const priorEntry = this.#deps.cache.getStale<UsageReport | null>(cacheKey);
		const prior = priorEntry?.value;
		let merged = report;
		if (prior && Array.isArray(prior.limits)) {
			const headerLimitsById = new Map(report.limits.map(limit => [limit.id, limit]));
			const limits: UsageLimit[] = [];
			for (const limit of prior.limits) {
				const replacement = headerLimitsById.get(limit.id);
				if (replacement) {
					limits.push({ ...replacement, fetchedAt: now });
					headerLimitsById.delete(limit.id);
				} else {
					// Retained from the older full snapshot: keep its own fetch time so
					// cutoff checks cannot treat it as fresh via the report-wide stamp.
					// A prior entry that is itself a merge already carries a per-limit
					// stamp newer than the snapshot time; preserve it instead of
					// ratcheting the row back on every merge.
					limits.push({
						...limit,
						fetchedAt:
							typeof limit.fetchedAt === "number" && Number.isFinite(limit.fetchedAt)
								? limit.fetchedAt
								: prior.fetchedAt,
					});
				}
			}
			for (const limit of headerLimitsById.values()) {
				limits.push({ ...limit, fetchedAt: now });
			}
			merged = {
				...prior,
				fetchedAt: now,
				limits,
				metadata: {
					...report.metadata,
					...prior.metadata,
					source: prior.metadata?.source,
					headersUpdatedAt: now,
				},
			};
		}

		// Header ingestion merges values but never extends a cache entry's lifetime.
		// Preserve the existing expiry (including active failure cooldowns) so full
		// reports refetch on their original 5-minute schedule and full-payload-only
		// rows such as extra usage stay current; headers only refresh window rows
		// between fetches. A newly minted header-only report is durable but stale.
		const expiresAt = Math.max(priorEntry?.expiresAt ?? now - 1, now - 1);
		this.#deps.cache.set(cacheKey, { value: merged, expiresAt, refreshNotBefore: priorEntry?.refreshNotBefore });
		this.#usageHeaderIngestAt.set(cacheKey, now);
		return true;
	}

	/**
	 * The OAuth credential whose headers a response carries: the row that signed
	 * the request when known, else the session's sticky credential. The sticky
	 * pin can move while a request is in flight, so a known row never falls back.
	 */
	#signingOAuth(provider: Provider, options: UsageHeaderIngestOptions | undefined): OAuthCredential | undefined {
		if (options?.credentialId === undefined) return this.#deps.affinity.activeOAuth(provider, options?.sessionId);
		const credential = this.#deps.pool.entries(provider).find(entry => entry.id === options.credentialId)?.credential;
		return credential?.type === "oauth" ? credential : undefined;
	}

	/** Collect resolved account requests, restricted to runtime providers when the store owns aggregate reports. */
	async #collectUsageRequests(
		options?: UsageReportsOptions,
		providerFilter?: ReadonlySet<Provider>,
	): Promise<UsageRequestDescriptor[]> {
		const requests: UsageRequestDescriptor[] = [];
		const providers =
			providerFilter ??
			new Set<string>([
				...this.#deps.pool.providers(),
				...this.#runtimeUsageProviderOverrides.keys(),
				...this.#configuredUsageProviders.keys(),
				...DEFAULT_USAGE_PROVIDERS.map(provider => provider.id),
			]);

		for (const providerId of providers) {
			const provider = providerId as Provider;
			const providerImpl = this.providerFor(provider);
			if (!providerImpl) continue;
			const baseUrl = options?.baseUrlResolver?.(provider);
			if (providerImpl.usesRequestKey === true) {
				// Probe with exactly the key inference would send, never every stored row.
				let apiKey: string | undefined;
				try {
					apiKey = await this.#deps.requestKey(provider);
				} catch {
					this.logger?.debug("Usage request key resolution failed", { provider });
					continue;
				}
				if (!apiKey) continue;
				const request = usageRequest(provider, { type: "api_key", apiKey }, baseUrl);
				// Attribute the probe to the stored row the resolved key belongs
				// to (literal material or a resolved reference), so a session
				// pinned to that row can match its report. Runtime, config, and
				// env keys match no row and stay untagged — the sticky gate
				// already treats those as unknown attribution.
				for (const entry of this.#deps.pool.entries(providerId)) {
					if (entry.credential.type !== "api_key") continue;
					const storedMaterial = await this.#deps.overrides.resolve(entry.credential.key);
					if (entry.credential.key === apiKey || storedMaterial === apiKey) {
						request.credentialId = entry.id;
						break;
					}
				}
				if (this.supports(providerImpl, request)) requests.push(request);
				continue;
			}
			// Probe with the key requests send (KeyCascade): a runtime or models.yml
			// key outranks stored rows, extension keys and env keys, and an
			// unresolvable one fails closed instead of exposing an ambient env key.
			const runtimeKey = this.#deps.overrides.runtimeKey(providerId);
			const configKey = this.#deps.overrides.configKey(providerId);
			const oauthTokenEnv = authPolicyFor(providerId)?.oauthTokenEnv;
			let entries = this.#deps.pool.entries(providerId);
			if (entries.length > 0 && !runtimeKey && configKey === undefined) {
				const dedupedEntries = await this.#deps.pool.pruneDuplicates(providerId, entries);
				if (dedupedEntries.length !== entries.length) {
					this.#deps.pool.replace(providerId, dedupedEntries);
				}
				entries = dedupedEntries;
			}

			if (runtimeKey || configKey !== undefined || (!oauthTokenEnv && entries.length === 0)) {
				// A models.yml key belongs to its gateway, not necessarily to the public
				// provider sharing its id. Only use it with an explicitly registered usage
				// adapter. Built-in adapters can ignore baseUrl and call a fixed public host.
				if (
					configKey !== undefined &&
					!this.#runtimeUsageProviderOverrides.has(provider) &&
					!this.#configuredUsageProviders.has(provider)
				)
					continue;
				let apiKey: string | undefined;
				if (runtimeKey) {
					apiKey = runtimeKey;
				} else if (configKey !== undefined) {
					apiKey = await this.#deps.overrides.resolve(configKey);
				} else {
					const extensionUsageKeyConfig = this.#runtimeUsageProviderOverrides.get(provider)?.apiKey;
					const extensionUsageKey = extensionUsageKeyConfig
						? await this.#deps.overrides.resolve(extensionUsageKeyConfig)
						: undefined;
					apiKey = extensionUsageKey ?? getEnvApiKey(providerId);
				}
				if (!apiKey) continue;
				const request = usageRequest(provider, { type: "api_key", apiKey }, baseUrl);
				if (!this.supports(providerImpl, request)) continue;
				requests.push(request);
				continue;
			}

			// A declared OAuth bearer env list means usage probes must ignore stored
			// API keys and borrowed API-key env aliases. Even when an API-key row
			// exists, fall back to the provider's own OAuth env bearer.
			if (oauthTokenEnv) {
				let hasUsableStoredOAuthCredential = false;
				for (const entry of entries) {
					if (entry.credential.type !== "oauth") continue;
					const request = oauthUsageRequest(provider, entry.credential, baseUrl);
					if (!this.supports(providerImpl, request)) continue;
					// Same stored-row attribution contract as the generic loop
					// below (e.g. xai-oauth probes take this path).
					request.credentialId = entry.id;
					requests.push(request);
					hasUsableStoredOAuthCredential = true;
				}
				const oauthToken = $pickenv(...oauthTokenEnv);
				if (!hasUsableStoredOAuthCredential && oauthToken) {
					const request = usageRequest(provider, { type: "oauth", accessToken: oauthToken }, baseUrl);
					if (this.supports(providerImpl, request)) requests.push(request);
				}
				continue;
			}

			for (const entry of entries) {
				const credential = entry.credential;
				let request: UsageRequestDescriptor;
				if (credential.type === "api_key") {
					// Stored keys may be references (env var name, "!command") —
					// resolve to the actual secret before it reaches a provider
					// fetcher's Authorization header. Unresolvable references are
					// skipped: probing with the literal reference string would
					// 401 and flag a working credential as bad.
					const apiKey = await this.#deps.overrides.resolve(credential.key);
					if (!apiKey) continue;
					request = usageRequest(provider, { type: "api_key", apiKey }, baseUrl);
				} else {
					request = oauthUsageRequest(provider, credential, baseUrl);
				}
				if (!this.supports(providerImpl, request)) continue;
				request.credentialId = entry.id;
				requests.push(request);
			}
		}

		return requests;
	}

	/**
	 * Re-check a blocked credential against live usage when a healthy report
	 * could lift its block; the fetch reconciles the block. Returns the report,
	 * or `undefined` when nothing was probed: the credential is not blocked
	 * under `blockScopes`, or no usage report can lift what blocks it.
	 */
	async probeBlocked(
		provider: Provider,
		providerKey: string,
		credentialIndex: number,
		credential: AuthCredential,
		blockScopes: string | readonly string[] | undefined,
		options?: { baseUrl?: string; signal?: AbortSignal },
	): Promise<UsageReport | null | undefined> {
		if (!this.#deps.blocks.canHeal(provider, providerKey, credentialIndex, blockScopes)) return undefined;
		return this.report(provider, credential, { ...options, timeoutMs: this.requestTimeoutMs });
	}

	/**
	 * Fetch the best available report for one stored credential, waiting at most
	 * `timeoutMs` (default {@link requestTimeoutMs}) on the probe or the broker.
	 * A broker answer past the deadline still lands in the store for later reads.
	 *
	 * When `options.usageAfter` is set, only a report with finite `fetchedAt`
	 * strictly newer than the cutoff may reconcile blocks on this lookup; stale
	 * evidence is still returned (default report semantics are unchanged) but
	 * never heals.
	 */
	async report(
		provider: Provider,
		credential: AuthCredential,
		options?: { baseUrl?: string; timeoutMs?: number; signal?: AbortSignal; usageAfter?: number },
	): Promise<UsageReport | null> {
		// A paused provider is never probed, not even through the broker's per-credential hook.
		if (providerPauseReason(provider) !== undefined) return null;
		if (this.#storeCoversUsage(provider, credential)) {
			const deadline = AbortSignal.timeout(options?.timeoutMs ?? this.requestTimeoutMs);
			try {
				return await this.#storeReport(
					provider,
					credential,
					options?.baseUrl,
					options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
					options?.usageAfter,
				);
			} catch (error) {
				if (deadline.aborted && !options?.signal?.aborted) return null;
				throw error;
			}
		}
		const request = await this.#localUsageRequest(provider, credential, options?.baseUrl);
		if (!request) return null;
		return this.#fetchUsageCached(request, {
			timeoutMs: options?.timeoutMs ?? this.requestTimeoutMs,
			background: true,
		});
	}

	/**
	 * One stored credential's usage without waiting on a usage endpoint or the
	 * auth broker, minus limits whose window reset after it was fetched. Starts a
	 * {@link report} (cached, coalesced, cooled down) and takes its answer when
	 * that needs no I/O (a fresh cache entry, an in-process provider); otherwise
	 * the last known report, while the fetch finishes in the background to serve
	 * later reads and heal stale blocks. Credential selection and model usage
	 * health read usage through this. Only callers opting into `waitForRefresh`
	 * wait for I/O, up to the usage timeout.
	 */
	async known(
		provider: Provider,
		credential: AuthCredential,
		options?: KnownUsageOptions,
	): Promise<UsageReport | null> {
		if (providerPauseReason(provider) !== undefined) return null;
		let lastKnown: () => UsageReport | null;
		let refresh: Promise<UsageReport | null>;
		if (this.#storeCoversUsage(provider, credential)) {
			lastKnown = () => this.#deps.store.knownUsageReport?.(provider, credential) ?? null;
			refresh = this.#storeReport(provider, credential, options?.baseUrl, undefined, options?.usageAfter);
		} else {
			const request = await this.#localUsageRequest(provider, credential, options?.baseUrl);
			if (!request) return null;
			const cacheKey = this.#deps.cache.reportKey(request);
			lastKnown = () => this.#deps.cache.lastGood(cacheKey);
			refresh = this.#fetchUsageCached(request, {
				timeoutMs: this.requestTimeoutMs,
				background: true,
				usageAfter: options?.usageAfter,
			});
		}
		const pending = refresh.catch(error => {
			logger.debug("Background usage refresh failed", { provider, error: String(error) });
			return lastKnown();
		});
		let report: UsageReport | null;
		if (options?.waitForRefresh) {
			const deadline = AbortSignal.timeout(this.requestTimeoutMs);
			const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
			try {
				report = await raceSignal(pending, signal, "usage lookup aborted");
			} catch (error) {
				if (!deadline.aborted || options.signal?.aborted) throw error;
				report = lastKnown();
			}
		} else {
			report = await settledWithoutIo(pending, lastKnown);
		}
		if (!report) return null;
		const nowMs = Date.now();
		const limits = report.limits.filter(limit => isCurrentUsageLimit(report, limit, nowMs));
		return limits.length === report.limits.length ? report : { ...report, limits };
	}

	/**
	 * Whether the store's hooks (the auth broker) answer `credential`'s usage. Authoritative
	 * when they do: the broker aggregates usage from a less-throttled IP, and a local fetch
	 * would defeat routing through it. API keys, on-demand providers, providers the store
	 * keeps on this machine, and logins it lends rather than holds are probed locally.
	 */
	#storeCoversUsage(provider: Provider, credential: AuthCredential): credential is OAuthCredential {
		return (
			credential.type === "oauth" &&
			this.#deps.store.getUsageReport !== undefined &&
			!this.providerFor(provider)?.onDemandOnly &&
			!this.#deps.store.localUsageProviders?.().has(provider) &&
			(this.#deps.store.coversUsage?.(provider, credential) ?? true)
		);
	}

	/**
	 * The store's report for a credential it covers; a report heals the blocks it proves stale.
	 * When `usageAfter` is set, only a report with finite `fetchedAt` strictly newer than the
	 * cutoff may reconcile blocks: stale evidence is still returned (default report semantics
	 * are unchanged) but never heals.
	 */
	async #storeReport(
		provider: Provider,
		credential: OAuthCredential,
		baseUrl: string | undefined,
		signal?: AbortSignal,
		usageAfter?: number,
	): Promise<UsageReport | null> {
		const report = (await this.#deps.store.getUsageReport?.(provider, credential, signal)) ?? null;
		if (report && reportPassesUsageCutoff(report, usageAfter)) {
			this.#deps.blocks.reconcileRequest(oauthUsageRequest(provider, credential, baseUrl), report);
		}
		return report;
	}

	/** The probe request for a credential whose usage this machine fetches; null for an API key that does not resolve. */
	async #localUsageRequest(
		provider: Provider,
		credential: AuthCredential,
		baseUrl: string | undefined,
	): Promise<UsageRequestDescriptor | null> {
		const usageCredential = buildUsageCredential(credential);
		if (credential.type === "api_key") {
			const resolvedApiKey = await this.#deps.overrides.resolve(credential.key);
			if (!resolvedApiKey) return null;
			usageCredential.apiKey = resolvedApiKey;
		}
		return usageRequest(provider, usageCredential, baseUrl);
	}

	/**
	 * Return model ids whose live reports map to a quantitative usage scope.
	 * Provider strategies supply model/tier mapping when available; otherwise
	 * only explicitly matching model ids and account-wide shared limits count.
	 * Label-only or ambiguous tier limits are excluded rather than guessed.
	 */
	reportingModelIds(provider: Provider, modelIds: readonly string[], reports: readonly UsageReport[]): string[] {
		const strategy = this.#deps.strategies(provider);
		const providerReports = reports.filter(report => report.provider === provider);
		if (providerReports.length === 0) return [];
		const seen = new Set<string>();
		const reporting: string[] = [];
		for (const modelId of modelIds) {
			if (seen.has(modelId)) continue;
			seen.add(modelId);
			const context: CredentialRankingContext = { modelId };
			const hasUsage = providerReports.some(report => {
				const limits = strategy
					? scopedUsageLimits(strategy, report, context)
					: report.limits.filter(limit => limit.scope.shared === true || limit.scope.modelId === modelId);
				return limits.some(limit => isUsageLimitExhausted(limit) || resolveUsedFraction(limit) !== undefined);
			});
			if (hasUsage) reporting.push(modelId);
		}
		return reporting;
	}

	/**
	 * Fetch every requested report, keeping normal polls parallel while a
	 * manually invalidated provider probes accounts one at a time.
	 */
	#fetchUsageRequests(
		requests: readonly UsageRequestDescriptor[],
		serializedProviders: ReadonlySet<Provider>,
		background: boolean | undefined,
	): Promise<Array<UsageReport | null>> {
		const tails = new Map<Provider, Promise<void>>();
		const options = { timeoutMs: this.requestTimeoutMs, background };
		return Promise.all(
			requests.map(request => {
				if (!serializedProviders.has(request.provider)) return this.#fetchUsageCached(request, options);
				const tail = tails.get(request.provider) ?? Promise.resolve();
				const current = tail.then(() => this.#fetchUsageCached(request, options));
				tails.set(
					request.provider,
					current.then(
						() => undefined,
						() => undefined,
					),
				);
				return current;
			}),
		).then(reports => reports.map((report, index) => tagReportCredentialId(report, requests[index])));
	}

	/**
	 * Fetch all providers’ current usage reports, sharing concurrent polls.
	 * Stored providers without a usage endpoint report what their retry-after
	 * blocks say ({@link blockUsageReports}).
	 */
	async reports(options?: UsageReportsOptions): Promise<UsageReport[] | null> {
		const reports = await this.#fetchReports(options);
		const derived = this.#blockReports(reports, options?.provider);
		return derived.length === 0 ? reports : [...(reports ?? []), ...derived];
	}

	/**
	 * Block-derived reports for stored providers with no usage provider. A
	 * provider already in `reports` is skipped: a broker derives its own.
	 */
	#blockReports(reports: readonly UsageReport[] | null, only: Provider | undefined): UsageReport[] {
		const reported = new Set(reports?.map(report => report.provider));
		const nowMs = Date.now();
		const derived: UsageReport[] = [];
		for (const provider of this.#deps.pool.providers()) {
			if ((only !== undefined && provider !== only) || reported.has(provider) || this.providerFor(provider))
				continue;
			const blocks = this.#deps.blocks.usageLimitBlocks(provider);
			derived.push(...blockUsageReports(provider, this.#deps.pool.entries(provider), blocks, nowMs));
		}
		return derived;
	}

	async #fetchReports(options?: UsageReportsOptions): Promise<UsageReport[] | null> {
		// The broker owns its providers' reports; runtime providers registered
		// only in this process still need local per-credential probes.
		const storeOverride = this.#deps.store.fetchUsageReports?.bind(this.#deps.store);
		if (storeOverride) {
			// Reuse the in-flight map so concurrent callers (widget poll + format
			// dispatch + credential selection) coalesce into one upstream call.
			// Each caller's `signal` only cancels THAT caller's await; the
			// shared upstream fetch runs to completion so peers aren't punished.
			const scope = options?.provider === undefined ? "*" : `provider:${options.provider}`;
			const overrideKey = `__override__\0${this.#deps.cache.epoch}\0${scope}`;
			let shared = this.#usageReportsInFlight.get(overrideKey);
			if (!shared) {
				// Don't forward the caller signal into the shared fetch — first caller's
				// abort would otherwise cancel the upstream for every peer.
				shared = storeOverride(undefined, options?.provider).finally(() => {
					this.#usageReportsInFlight.delete(overrideKey);
				});
				this.#usageReportsInFlight.set(overrideKey, shared);
			}
			const fetched = await raceSignal(shared, options?.signal, "usage fetch aborted");
			if (fetched === null) options?.onStoreFetchFailed?.();
			const reports =
				fetched && options?.provider !== undefined
					? fetched.filter(report => report.provider === options.provider)
					: fetched;
			if (reports) this.#deps.blocks.reconcileReports(reports);
			// Logins the store lends rather than holds get a local probe beside the broker's reports.
			const uncovered = this.#uncoveredUsageRequests(options);
			const lent = uncovered.length > 0 ? ((await this.#fetchRequestedReports(uncovered, options)) ?? []) : [];
			const combined = lent.length > 0 ? [...(reports ?? []), ...lent] : reports;
			const ownLocal = [
				...this.#runtimeUsageProviderOverrides.keys(),
				...this.#configuredUsageProviders.keys(),
				...(this.#deps.store.localUsageProviders?.() ?? []),
			];
			if (!reports || ownLocal.length === 0) return combined;

			// The broker owns the providers it probed; extension and configured providers
			// it only knows from retry-after blocks, and providers the store keeps on this
			// machine, still get a local probe, whose report wins.
			const brokerProviders = new Set(
				reports.filter(report => !isBlockDerivedReport(report)).map(report => report.provider),
			);
			const localProviders = new Set<Provider>();
			for (const provider of ownLocal) {
				if (options?.provider !== undefined && provider !== options.provider) continue;
				if (!brokerProviders.has(provider)) localProviders.add(provider);
			}
			if (localProviders.size === 0) return combined;
			const localReports = await this.#fetchLocalReports(options, localProviders);
			if (!localReports?.length) return combined;
			// A local provider probe covers its lent logins too.
			const probed = new Set(localReports.map(report => report.provider));
			const unprobed = (report: UsageReport) => !probed.has(report.provider);
			return [...reports.filter(unprobed), ...lent.filter(unprobed), ...localReports];
		}
		return this.#fetchLocalReports(
			options,
			options?.provider !== undefined ? new Set([options.provider]) : undefined,
		);
	}

	/** Probe only the selected providers locally, preserving per-credential caching and cooldowns. */
	async #fetchLocalReports(
		options?: UsageReportsOptions,
		providerFilter?: ReadonlySet<Provider>,
	): Promise<UsageReport[] | null> {
		return this.#fetchRequestedReports(await this.#collectUsageRequests(options, providerFilter), options);
	}

	/** Probe requests for the pool's OAuth logins whose usage the store's hooks do not cover. */
	#uncoveredUsageRequests(options?: UsageReportsOptions): UsageRequestDescriptor[] {
		const store = this.#deps.store;
		if (!store.coversUsage) return [];
		const requests: UsageRequestDescriptor[] = [];
		for (const provider of options?.provider !== undefined ? [options.provider] : this.#deps.pool.providers()) {
			const providerImpl = this.providerFor(provider);
			if (!providerImpl) continue;
			const baseUrl = options?.baseUrlResolver?.(provider);
			for (const entry of this.#deps.pool.entries(provider)) {
				if (entry.credential.type !== "oauth" || store.coversUsage(provider, entry.credential)) continue;
				const request = oauthUsageRequest(provider, entry.credential, baseUrl);
				if (!this.supports(providerImpl, request)) continue;
				request.credentialId = entry.id;
				requests.push(request);
			}
		}
		return requests;
	}

	/** Fetch `requests` with per-credential caching, sharing an identical in-flight batch. */
	async #fetchRequestedReports(
		requests: UsageRequestDescriptor[],
		options?: UsageReportsOptions,
	): Promise<UsageReport[] | null> {
		if (requests.length === 0) return [];

		this.logger?.debug("Usage fetch requested", {
			providers: [...new Set(requests.map(request => request.provider))].sort(),
		});

		// Per-credential caching with jitter lives in #fetchUsageCached, so we
		// don't store the aggregated result here — doing so locks the widget to
		// a single decorrelation snapshot for 30s, defeating the jitter (some
		// accounts can be missing from one fetch and present in the next; the
		// aggregate cache freezes whichever set landed first).
		const forcedRefresh = this.#deps.cache.forcedRefresh(requests);
		const usageCacheEpoch = this.#deps.cache.epoch;
		const cacheKey = `${this.#deps.cache.reportsKey(requests)}\0${usageCacheEpoch}\0${options?.background === true}`;

		const inFlight = this.#usageReportsInFlight.get(cacheKey);
		if (inFlight) return raceSignal(inFlight, options?.signal, "usage fetch aborted");

		const promise = (async () => {
			for (const request of requests) {
				this.logger?.debug("Usage fetch queued", {
					provider: request.provider,
					credentialType: request.credential.type,
					baseUrl: request.baseUrl,
					accountId: request.credential.accountId,
					email: request.credential.email,
				});
			}

			const results = await this.#fetchUsageRequests(requests, forcedRefresh.providers, options?.background);
			const reports = results.filter((report): report is UsageReport => report !== null);
			const deduped = dedupeUsageReports(reports, this.logger);
			// no outer cache write — see comment above.
			const resolved = deduped;
			this.logger?.debug("Usage fetch resolved", {
				reports: resolved.map(report => {
					const accountLabel =
						usageReportMetadataValue(report, "email") ??
						usageReportMetadataValue(report, "accountId") ??
						usageReportMetadataValue(report, "account") ??
						usageReportMetadataValue(report, "user") ??
						usageReportMetadataValue(report, "username") ??
						usageReportScopeAccountId(report);
					return {
						provider: report.provider,
						limits: report.limits.length,
						account: accountLabel,
					};
				}),
			});
			if (usageCacheEpoch === this.#deps.cache.epoch) this.#deps.cache.clearForceRefresh(forcedRefresh);
			return resolved;
		})().finally(() => {
			this.#usageReportsInFlight.delete(cacheKey);
		});

		this.#usageReportsInFlight.set(cacheKey, promise);
		return raceSignal(promise, options?.signal, "usage fetch aborted");
	}

	/**
	 * Discard cached usage reports before a user-requested refresh. The next
	 * read probes upstream serially per provider unless a failure cooldown is
	 * active. Failed probes never replay an invalidated last-good snapshot. An
	 * endpoint a 429 is holding keeps its reports until the hold ends, since
	 * nothing can probe it before then; the first read after it probes.
	 */
	async invalidate(provider?: string, signal?: AbortSignal): Promise<void> {
		await this.#deps.cache.clearReports(provider, () => this.#collectUsageRequests());

		if (this.#deps.store.invalidateUsageCache) {
			await this.#deps.store.invalidateUsageCache(provider, signal).catch(err => {
				logger.debug("Failed to notify store of stale usage", { err });
			});
		}
	}
}

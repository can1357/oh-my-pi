/**
 * Usage reporting types for provider quota/limit endpoints.
 *
 * Provides a normalized schema to represent multiple limit windows, model tiers,
 * and shared quotas across providers.
 */
import { type } from "@oh-my-pi/omptype";
import type { FetchImpl, Provider, ServiceTier } from "./types";
import type { UsagePace } from "./usage/pace";

export type UsageUnit = "percent" | "tokens" | "requests" | "credits" | "usd" | "kwh" | "minutes" | "bytes" | "unknown";

export type UsageStatus = "ok" | "warning" | "exhausted" | "unknown";

/** Time window for a limit (e.g. 5h, 7d, monthly). */
export interface UsageWindow {
	/** Stable identifier (e.g. "5h", "7d", "monthly"). */
	id: string;
	/** Human label (e.g. "5 Hour", "7 Day"). */
	label: string;
	/** Window duration in milliseconds, when known. */
	durationMs?: number;
	/** Absolute reset timestamp in milliseconds since epoch. */
	resetsAt?: number;
	/**
	 * Verb rendered before the {@link resetsAt} countdown (e.g. "tick", "regen").
	 * Defaults to "resets" — override for rolling windows where the timestamp is
	 * an incremental regeneration step rather than a full window reset.
	 */
	resetLabel?: string;
}

/**
 * {@link UsageWindow.id} of limits read off a provider's retry-after refusals
 * instead of a usage endpoint. All-or-nothing: a blocked account reads
 * exhausted until the stated reset, its unblocked siblings read 0%.
 */
export const RETRY_AFTER_WINDOW_ID = "retry-after";

/** Quantitative usage data. */
export interface UsageAmount {
	/** Amount used in the given unit. */
	used?: number;
	/** Maximum limit in the given unit. */
	limit?: number;
	/** Remaining amount in the given unit. */
	remaining?: number;
	/** Fraction used (0..1). */
	usedFraction?: number;
	/** Fraction remaining (0..1). */
	remainingFraction?: number;
	/** Unit for the amounts (percent, tokens, etc.). */
	unit: UsageUnit;
}

/** `UsageScope.tier` of a budget that meters only media (image, speech, video…) requests; it never gates chat. */
export const MEDIA_USAGE_TIER = "media";

/** Scope metadata describing what the limit applies to. */
export interface UsageScope {
	provider: Provider;
	accountId?: string;
	projectId?: string;
	orgId?: string;
	modelId?: string;
	tier?: string;
	windowId?: string;
	shared?: boolean;
	/** Stable identity shared by routing-specific copies of one upstream quota. */
	sharedGroup?: string;
}

/** A model's share of usage so far, not a limit or a fraction of the full allowance. */
export interface UsageModelShare {
	modelId: string;
	usedPercentage: number;
}

/** Normalized limit entry for a single window or quota bucket. */
export interface UsageLimit {
	/** Stable identifier for this limit entry. */
	id: string;
	/** Human label for display. */
	label: string;
	scope: UsageScope;
	window?: UsageWindow;
	amount: UsageAmount;
	status?: UsageStatus;
	/** Informational breakdown of this limit's consumption, excluded from quota decisions. */
	modelUsages?: UsageModelShare[];
	notes?: string[];
	/** When this row was last measured, if older than the report's `fetchedAt` (rows a header merge kept). */
	sampledAt?: number;
	/** Linear pace projection; providers leave it unset, display layers attach it via `enrichReportWithPace`. */
	pace?: UsagePace;
}

/**
 * Per-credit detail for a saved/banked rate-limit reset.
 *
 * Populated when the provider's listing endpoint returns individual credit
 * metadata (e.g. OpenAI Codex credits or Claude Cedar grants). Callers that
 * only need the count can ignore this; display layers use `expiresAt` to show
 * when banked resets expire ([#3339](https://github.com/can1357/oh-my-pi/issues/3339)).
 */
export interface UsageResetCreditDetail {
	/** Opaque provider credit/grant identifier. */
	id?: string;
	/** Human-facing name for the reset. */
	title?: string;
	/** Provider reset program/family. */
	program?: string;
	/** Resets still banked in this credit/grant. */
	remainingCount?: number;
	/** Whether the provider says this credit can be redeemed now. */
	usable?: boolean;
	/** Whether redemption requires an exhausted covered limit. */
	requiresLimit?: boolean;
	/** Normalized {@link UsageLimit.id}s this credit resets. */
	clears?: string[];
	/** Normalized limit ids currently preventing redemption. */
	blocking?: string[];
	/** Used fractions for covered limits, keyed by normalized limit id. */
	usedFractions?: Record<string, number>;
	/** ISO timestamp when the credit was granted. */
	grantedAt?: string;
	/** ISO timestamp when the credit expires and can no longer be redeemed. */
	expiresAt?: string;
	/** Backend status, e.g. `available`, `redeemed`. */
	status?: string;
}

/** Reset credit carrying the provider id required by its consume endpoint. */
export interface UsageResetCredit extends UsageResetCreditDetail {
	id: string;
}

/**
 * Saved/banked rate-limit resets an account can redeem on demand.
 *
 * Surfaced by providers that let users defer a usage-window reset and spend it
 * later (OpenAI Codex and Claude Cedar resets). The redeem itself is a
 * separate, provider-specific action; this is the read-only state for display.
 */
export interface UsageResetCredits {
	/** Number of banked resets, including grants that are not currently usable. */
	availableCount: number;
	/** Number of resets the provider says can be redeemed now. */
	redeemableCount?: number;
	/** Provider-selected credit/grant eligible for the next redemption. */
	nextCreditId?: string;
	/** Whether this account is eligible for the reset program. */
	eligible?: boolean;
	/** Provider reason the program or its credits are unavailable. */
	reason?: string;
	/** ISO timestamp until which redemption is cooling down. */
	cooldownUntil?: string;
	/** Individual credit details (expiry dates, coverage, etc.) when exposed. */
	credits?: UsageResetCreditDetail[];
}

/**
 * Purchased usage credits an account can spend once its included allowance is
 * gone. Provider credit units, not USD, and separate from saved resets
 * ({@link UsageResetCredits}). Optional flags are absent when the provider did
 * not decide them; `false` is a decided value.
 */
export interface UsageCredits {
	/** Provider's exact decimal balance; `null` when the provider sent none or a non-decimal value (unknown, not zero). */
	balance: string | null;
	unit: "credits";
	/** The account holds credits it can spend. */
	hasCredits?: boolean;
	/** Credits never run out for this account. */
	unlimited?: boolean;
	/** The account's credit overage cap is reached; credits cannot fund more requests. */
	overageLimitReached?: boolean;
	/**
	 * The workspace spend control is reached; credits cannot fund more requests. The provider's
	 * flag wins in both directions; when it omits one, counters with no headroom still set `true`.
	 */
	spendCapReached?: boolean;
	/** Provider verdict on included plan usage alone, before credits fund any overage. */
	includedUsageAllowed?: boolean;
	/** Where the account's next ordinary request is paid from, as the provider's own quota decision has it. */
	funding: UsageCreditFunding;
}

/**
 * Where an account's next ordinary request is paid from:
 * - `included`: the plan allowance covers it
 * - `credits`: the plan allowance is spent and purchased credits pay
 * - `blocked`: the request is refused and credits cannot pay for it (none to spend, a cap,
 *   or a refusal that is not allowance exhaustion)
 * - `unknown`: the provider gave no verdict
 */
export type UsageCreditFunding = "included" | "credits" | "blocked" | "unknown";

/** Aggregated usage report for a provider. */
export interface UsageReport {
	provider: Provider;
	fetchedAt: number;
	limits: UsageLimit[];
	/** Saved rate-limit resets the account can redeem, when the provider reports them. */
	resetCredits?: UsageResetCredits;
	/** Purchased credit balance and spend state, when the provider reports them. */
	credits?: UsageCredits;
	/**
	 * Provider-wide disclaimers shown once above per-account sections.
	 * Use this for caveats that apply to every limit (e.g. "OMP-observed
	 * spend only"). Per-limit notes that differ per window (e.g. "Overage
	 * requests: N") stay on {@link UsageLimit.notes}.
	 */
	notes?: string[];
	/**
	 * Provider-specific attributes. `subscriptionPlan` names the account's paid
	 * plan (e.g. "Max 20x"); read it with {@link usageSubscriptionPlan}.
	 */
	metadata?: Record<string, unknown>;
	raw?: unknown;
}

/** Subscription plan label a report carries in `metadata.subscriptionPlan`, when the provider resolved one. */
export function usageSubscriptionPlan(report: Pick<UsageReport, "metadata"> | null | undefined): string | undefined {
	const plan = report?.metadata?.subscriptionPlan;
	return typeof plan === "string" && plan.trim() ? plan.trim() : undefined;
}

/**
 * Resolve a limit's used fraction (0..1; >1 means overage) from whichever
 * amount fields the provider populated. Precedence mirrors the usage UIs:
 * explicit fraction > used/limit > percent-unit used > inverted remaining.
 */
export function resolveUsedFraction(limit: UsageLimit): number | undefined {
	const amount = limit.amount;
	if (amount.usedFraction !== undefined) return amount.usedFraction;
	if (amount.used !== undefined && amount.limit !== undefined && amount.limit > 0) {
		return amount.used / amount.limit;
	}
	if (amount.unit === "percent" && amount.used !== undefined) return amount.used / 100;
	if (amount.remainingFraction !== undefined) return Math.max(0, 1 - amount.remainingFraction);
	return undefined;
}

/**
 * `limit` as measured at `sampledAt`, for merging into a report fetched at `mergedAt`:
 * a row older than that report keeps its own measurement time in `sampledAt`.
 */
export function retainSampleTime(limit: UsageLimit, sampledAt: number, mergedAt: number): UsageLimit {
	return sampledAt < mergedAt ? { ...limit, sampledAt: limit.sampledAt ?? sampledAt } : limit;
}

/** Float slack so a remaining fraction derived as `1 - used` still matches a reserve it sits exactly on. */
const RESERVE_BOUNDARY_EPSILON = 1e-9;

/** Whether remaining quota is at or below the reserve (both 0..1 fractions). */
export function isWithinUsageReserve(remainingFraction: number, reserveFraction: number): boolean {
	return remainingFraction <= reserveFraction + RESERVE_BOUNDARY_EPSILON;
}

/** Whether a banked reset credit is still unspent and unexpired at `nowMs`. */
export function isSpendableResetCredit(credit: UsageResetCreditDetail, nowMs = Date.now()): boolean {
	if (credit.status === "expired" || credit.status === "redeemed" || credit.remainingCount === 0) return false;
	const expiresAtMs = credit.expiresAt === undefined ? undefined : Date.parse(credit.expiresAt);
	return expiresAtMs === undefined || !Number.isFinite(expiresAtMs) || expiresAtMs > nowMs;
}

/**
 * Banked credits that can still be spent, grouped by the exact limits each clears, in
 * listing order. Expired, redeemed and empty credits are left out. More than one group
 * means the account holds different kinds of reset, so which one to spend is a choice.
 */
export function groupResetCreditsByClears<T extends UsageResetCreditDetail>(
	credits: readonly T[],
	nowMs = Date.now(),
): T[][] {
	const groups = new Map<string, T[]>();
	for (const credit of credits) {
		if (!isSpendableResetCredit(credit, nowMs)) continue;
		const key = [...new Set(credit.clears ?? [])].sort().join(",");
		const group = groups.get(key);
		if (group) group.push(credit);
		else groups.set(key, [credit]);
	}
	return [...groups.values()];
}

/**
 * One recorded usage-limit snapshot: a single limit window of one account at
 * a point in time. The usage cache itself is latest-snapshot-only; history
 * rows are appended by the auth storage layer whenever a fresh report is
 * fetched, so limit utilization stays inspectable over time.
 */
export interface UsageHistoryEntry {
	/** Epoch ms the report was fetched. */
	recordedAt: number;
	provider: Provider;
	/** Stable credential identity key (account/email/project derived). */
	accountKey: string;
	email?: string;
	accountId?: string;
	/** {@link UsageLimit.id} of the recorded window. */
	limitId: string;
	/** Human label of the limit. */
	label: string;
	windowLabel?: string;
	/** Used fraction (0..1) when resolvable. */
	usedFraction?: number;
	status?: UsageStatus;
	/** Epoch ms the window resets, when known. */
	resetsAt?: number;
}

/** Filter for reading recorded usage history. */
export interface UsageHistoryQuery {
	provider?: string;
	/** Inclusive lower bound on {@link UsageHistoryEntry.recordedAt} (epoch ms). */
	sinceMs?: number;
}

/**
 * Aggregated request usage a client observed for one (provider, model) pair.
 * Clients fold every completed request into per-pair buckets and flush them to
 * the auth broker on a short cadence, so the broker can attribute token burn
 * to the install that produced it.
 */
export interface ObservedUsageEntry {
	/** Epoch ms of the newest request folded into this bucket. */
	at: number;
	provider: Provider;
	model: string;
	/** Completed requests folded into this bucket. */
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** Estimated USD cost of the folded requests (0 when unknown). */
	costUsd: number;
}

/** One client's observed-usage report, keyed by its stable install id. */
export interface ClientUsageReport {
	/** Stable per-machine install id — the client primary key. */
	installId: string;
	/** Human-readable machine name for display surfaces. */
	hostname?: string;
	/** Application label for the process that burned the tokens (e.g. `omp`, `robomp`). */
	app?: string;
	/**
	 * omp version of the process that sent its own report (never a gateway-relayed one). Stored
	 * per install, so apps sharing a config root leave the last version any of them reported.
	 */
	version?: string;
	entries: ObservedUsageEntry[];
}

/**
 * Identity a client presents for usage attribution. Defaults to this
 * process's install id / hostname / app label; the auth-gateway overrides it
 * with the identity its caller sent so token burn lands on the originating
 * machine and application instead of the gateway host.
 */
export interface ClientUsageIdentity {
	installId: string;
	hostname?: string;
	app?: string;
}

/** Per-provider aggregate of one client's recorded usage. */
export interface ClientProviderUsage {
	/** Application label the usage was reported under; absent for legacy rows. */
	app?: string;
	provider: string;
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
}

/** One known client with its usage aggregates over the queried window. */
export interface ClientUsageClientSummary {
	installId: string;
	hostname?: string;
	firstSeen: number;
	lastSeen: number;
	providers: ClientProviderUsage[];
}

/** Aggregated per-client usage recorded by the broker host. */
export interface ClientUsageSummary {
	clients: ClientUsageClientSummary[];
}

// ─── Zod schemas (wire-shape validation for the broker `/v1/usage` endpoint) ─

export const usageUnitSchema = type(
	"'percent' | 'tokens' | 'requests' | 'credits' | 'usd' | 'kwh' | 'minutes' | 'bytes' | 'unknown'",
);
export const usageStatusSchema = type("'ok' | 'warning' | 'exhausted' | 'unknown'");
export const usageCreditFundingSchema = type("'included' | 'credits' | 'blocked' | 'unknown'");

export const usageWindowSchema = type({
	id: "string",
	label: "string",
	"durationMs?": "number",
	"resetsAt?": "number",
	"resetLabel?": "string",
});

export const usageAmountSchema = type({
	"used?": "number",
	"limit?": "number",
	"remaining?": "number",
	"usedFraction?": "number",
	"remainingFraction?": "number",
	unit: usageUnitSchema,
});

export const usageScopeSchema = type({
	provider: "string",
	"accountId?": "string",
	"projectId?": "string",
	"orgId?": "string",
	"modelId?": "string",
	"tier?": "string",
	"windowId?": "string",
	"shared?": "boolean",
	"sharedGroup?": "string",
});

/** Validates the optional model breakdown on local and brokered quota reports. */
export const usageModelSharesSchema = type({ modelId: "string", usedPercentage: "number" }).array();

export const usageLimitSchema = type({
	id: "string",
	label: "string",
	scope: usageScopeSchema,
	"window?": usageWindowSchema,
	amount: usageAmountSchema,
	"status?": usageStatusSchema,
	"modelUsages?": usageModelSharesSchema,
	"notes?": "string[]",
	"sampledAt?": "number",
});

export const usageResetCreditDetailSchema = type({
	"id?": "string",
	"title?": "string",
	"program?": "string",
	"remainingCount?": "number",
	"usable?": "boolean",
	"requiresLimit?": "boolean",
	"clears?": "string[]",
	"blocking?": "string[]",
	"usedFractions?": { "[string]": "number" },
	"grantedAt?": "string",
	"expiresAt?": "string",
	"status?": "string",
});

export const usageResetCreditsSchema = type({
	availableCount: "number",
	"redeemableCount?": "number",
	"nextCreditId?": "string",
	"eligible?": "boolean",
	"reason?": "string",
	"cooldownUntil?": "string",
	"credits?": usageResetCreditDetailSchema.array(),
});

export const usageCreditsSchema = type({
	balance: "string | null",
	unit: "'credits'",
	"hasCredits?": "boolean",
	"unlimited?": "boolean",
	"overageLimitReached?": "boolean",
	"spendCapReached?": "boolean",
	"includedUsageAllowed?": "boolean",
	funding: usageCreditFundingSchema,
});

export const usageReportSchema = type({
	provider: "string",
	fetchedAt: "number",
	limits: usageLimitSchema.array(),
	"resetCredits?": usageResetCreditsSchema,
	"credits?": usageCreditsSchema,
	"notes?": "string[]",
	// A provider can include `pollAfterMs` in metadata to extend its minimum refresh interval.
	"metadata?": { "[string]": "unknown" },
	// `raw` is provider-specific and may be anything; the broker strips it before
	// sending the report over the wire, so accept-but-ignore here.
	"raw?": "unknown",
});

/** Optional logger for usage fetchers. */
export interface UsageLogger {
	debug(message: string, meta?: Record<string, unknown>): void;
	warn(message: string, meta?: Record<string, unknown>): void;
}

/** Credential bundle for usage endpoints. */
export interface UsageCredential {
	type: "api_key" | "oauth";
	apiKey?: string;
	accessToken?: string;
	refreshToken?: string;
	expiresAt?: number;
	accountId?: string;
	projectId?: string;
	email?: string;
	/** Organization/workspace the credential is scoped to (see OAuthCredentials.orgId). */
	orgId?: string;
	/** Human-readable organization name for display. */
	orgName?: string;
	enterpriseUrl?: string;
	/** Account residency used for region-aware provider routing. */
	region?: string;
	metadata?: Record<string, unknown>;
	apiEndpoint?: string;
	/** Kiro profile ARN the login routes by (see OAuthCredentials.kiroProfileArn). */
	kiroProfileArn?: string;
}

/** Parameters provided to a usage fetcher. */
export interface UsageFetchParams {
	provider: Provider;
	credential: UsageCredential;
	/** Stable credential identity key derived by the auth storage layer. */
	accountKey?: string;
	baseUrl?: string;
	signal?: AbortSignal;
}

/** Shared runtime utilities for fetchers. */
export interface UsageFetchContext {
	fetch: FetchImpl;
	/** This credential's recorded limits since `sinceMs`, oldest first. */
	history?: (sinceMs: number) => UsageHistoryEntry[];
	logger?: UsageLogger;
	retryWait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
	/** Report an endpoint-wide 429 and the server's `Retry-After`, so every account on the endpoint backs off. */
	onRateLimit?: (retryAfter: string | null) => void;
	/**
	 * Last report cached for this exact credential cache key, when one exists.
	 * Lets a fetcher keep a field it could not re-read this time (a failed
	 * secondary probe) instead of reporting it as absent.
	 */
	previousReport?: UsageReport;
}

/** Provider implementation for fetching usage information. */
export interface UsageProvider {
	id: Provider;
	/** Bump to retire cached reports of an older shape during last-good retention. */
	cacheVersion?: number;
	/** Minimum time between successful usage queries for the same account. */
	minRefreshIntervalMs?: number;
	/** Only probe on user actions or after turns, never on idle polls or during credential selection. */
	onDemandOnly?: boolean;
	fetchUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null>;
	/** Parse provider rate-limit response headers (lowercased keys) into a usage report, if supported. */
	parseRateLimitHeaders?(
		headers: Record<string, string>,
		now?: number,
		context?: { responseStatus?: number },
	): UsageReport | null;
	supports?(params: UsageFetchParams): boolean;
	/** True when fetchUsage contacts upstream and can authenticate the credential for health checks. */
	validatesCredentials?: boolean;
	/** Whether a failed refresh may serve the previous successful report. Defaults to true. */
	retainLastGoodOnFailure?: boolean;
	/** Provider-specific cool-down after a failed refresh. Defaults to the shared short backoff. */
	failureBackoffMs?: number;
	/**
	 * Aggregate collection probes only the API key inference would send (the
	 * auth cascade) instead of every stored credential.
	 */
	usesRequestKey?: boolean;
}

/** Request context used when ranking usage for a specific model. */
export interface CredentialRankingContext {
	/** Provider model id, when the caller is selecting a credential for one model. */
	modelId?: string;
	/** Service tier the request will ask for, when selection should prefer accounts that offer it. */
	serviceTier?: ServiceTier;
}

/** Classify an account report as eligible, ineligible, or unknown for a model's plan gate. */
export type PlanGate = (report: UsageReport | null) => boolean | undefined;

/** Strategy for usage-based credential ranking. Providers implement this to opt into smart credential selection. */
export interface CredentialRankingStrategy {
	/**
	 * Account-plan gate for `context.modelId`: a classifier for the account behind a usage report —
	 * eligible (`true`), ineligible (`false`), or unknown (`undefined`, plan not reported) — or
	 * `undefined` when every plan may serve the model.
	 */
	planGate?(context: CredentialRankingContext): PlanGate | undefined;
	/**
	 * Account gate for `context.serviceTier`: a classifier for whether the account behind a usage
	 * report offers that tier — yes (`true`), no (`false`), or unknown (`undefined`, not reported) —
	 * or `undefined` when the provider cannot tell accounts apart for it. Unlike {@link planGate}
	 * this only biases selection: an account without the tier still serves once those with it are
	 * blocked or spent.
	 */
	tierGate?(context: CredentialRankingContext): PlanGate | undefined;
	/** Idle window after which a session pin stops suppressing usage re-ranking because the provider's prompt cache cannot still be warm; omit for indefinite stickiness. */
	stickyWarmMs?: number;
	/** Extract the primary (short) and secondary (long) window limits from a usage report. */
	findWindowLimits(
		report: UsageReport,
		context?: CredentialRankingContext,
	): {
		primary?: UsageLimit;
		secondary?: UsageLimit;
	};
	/**
	 * Restrict limits to the ones relevant for the requested model before
	 * credential-wide exhaustion checks and ranking. Providers with shared
	 * account-wide quotas can omit this and use all limits.
	 */
	scopeLimits?(report: UsageReport, context?: CredentialRankingContext): UsageLimit[];
	/**
	 * Restrict limits for the opt-in, non-destructive usage-reserve health
	 * check ({@link AuthStorage.health.model}). Distinct from
	 * {@link scopeLimits}, which gates credential-wide hard blocks: a provider
	 * whose model/tier counters are trusted only at confirmed exhaustion for
	 * hard-blocking can still expose them here so the reserve margin protects
	 * the mapped quota before it hits the cap. Falls back to {@link scopeLimits}
	 * when omitted.
	 */
	scopeLimitsForReserve?(report: UsageReport, context?: CredentialRankingContext): UsageLimit[];
	/**
	 * Return a provider-local backoff scope for the requested model. Providers
	 * with backend-specific quotas use this so one exhausted model family does
	 * not block unrelated families on the same OAuth credential.
	 */
	blockScope?(context?: CredentialRankingContext): string | undefined;
	/**
	 * Scopes that apply to a request, most specific first. With a context, the
	 * request's own scope plus any legacy catch-all scope whose blocks still
	 * apply to everything. Without one — reconciliation runs with no request —
	 * every scope whose blocks must be healed.
	 *
	 * A provider that scopes backoff by model family must implement this, or a
	 * block written under one scope is invisible to requests and to healing.
	 */
	blockScopes?(context?: CredentialRankingContext): string[];
	/**
	 * Backoff scope for a usage-limit refusal whose fresh report shows the
	 * requested model's own limits ({@link scopeLimits}) spent, overriding
	 * {@link blockScope}; `undefined` keeps it. Lets a provider confine a spent
	 * quota to the models that draw on it once the report confirms the cause;
	 * the returned scope must be among {@link blockScopes} for those models.
	 */
	usageLimitBlockScope?(report: UsageReport, context: CredentialRankingContext): string | undefined;
	/**
	 * Backoff scopes a fresh usage report can vouch for, each with the limits
	 * gating it. {@link AuthStorage} clears a stale block under a returned scope
	 * once every listed limit is below exhaustion, so a 429 whose retry-after
	 * overstated the real reset does not sideline a recovered account until the
	 * clock runs out. Scopes not returned expire by clock only.
	 *
	 * `healthy` is the provider's own verdict for the scope (e.g. meter metadata):
	 * false never heals; true heals even with empty limits; absent requires
	 * non-empty limits with none exhausted.
	 */
	healableBlockScopes?(report: UsageReport): {
		blockScope: string;
		limits: UsageLimit[];
		healthy?: boolean;
		/** Allow an incomplete report only when a shared (`scope.shared`) limit reset matches the stored block deadline. */
		resetMatchRequired?: boolean;
		/**
		 * Longest wait the listed limits can impose. A block with more time than
		 * this left came from a limit the report does not show, so it is kept.
		 */
		maxBlockMs?: number;
	}[];
	/** Whether fresh reports can heal legacy account-wide quota backoffs. */
	healsGlobalBlocks?: boolean;
	/** Fallback window durations (ms) when limits don't specify durationMs. */
	windowDefaults: {
		primaryMs: number;
		secondaryMs: number;
	};
	/**
	 * Optional: priority boost for specific credential states (e.g., fresh 5h
	 * ticker start, or a plan that serves the model outside its quota).
	 * `primaryUncapped` is true only when the fetched report has an applicable
	 * secondary window but no applicable primary window.
	 */
	hasPriorityBoost?(
		primary: UsageLimit | undefined,
		primaryUncapped?: boolean,
		context?: CredentialRankingContext,
		report?: UsageReport | null,
	): boolean;
}

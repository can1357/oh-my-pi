import { isSqliteBusyError, logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { getOAuthApiKey, getOAuthProvider } from "../registry/oauth";
import type { Provider } from "../types";
import type { CredentialRankingContext, CredentialRankingStrategy, PlanGate, UsageLimit, UsageReport } from "../usage";
import { isWithinUsageReserve } from "../usage";
import type { RankingStrategyResolver } from "../usage/registry";
import type { SessionAffinity, SessionCredential } from "./affinity";
import { raceSignal } from "./abort";
import {
	credentialBlockScopesForRequest,
	DEFAULT_BLOCK_MS,
	OAUTH_ORG_POLICY_BLOCK_SCOPE,
	OAUTH_REFRESH_FAILURE_BLOCK_SCOPE,
	providerTypeKey,
	serviceTierBlockScope,
	type CredentialBlocks,
} from "./blocks";
import type { AccountPolicies } from "./policy";
import { authCredentialEquals, type CredentialPool } from "./pool";
import {
	orderUsageRankedCandidates,
	planPriority,
	type ApiKeyCandidate,
	type ApiKeySelection,
	type OAuthCandidate,
	type OAuthSelection,
	type RankedApiKeyCandidate,
	type RankedOAuthCandidate,
	type UsageRankingResult,
} from "./rank";
import { mergeRefreshedCredential, type OAuthRefresher, oauthRefreshSkewMs } from "./refresh";
import { resolveCredentialIdentityKey } from "./sqlite-credential-store";
import type { AuthCredentialStore } from "./store";
import {
	type ApiKeyCredential,
	type AuthApiKeyOptions,
	type AuthCredential,
	type OAuthCredential,
	oauthAccountKey,
	type StoredAuthCredential,
} from "./types";
import type { KnownUsageOptions, UsageService } from "./usage";
import {
	isUsageLimitReached,
	normalizeUsageFraction,
	remainingUsageFraction,
	reserveResetAtMs,
	scopedUsageLimits,
	usageResetAtMs,
	windowRequiredDrain,
} from "./usage-report";

/** Temporary block after a transient OAuth refresh failure. */
export const OAUTH_REFRESH_FAILURE_BACKOFF_MS = 5 * 60 * 1000;

/**
 * A refresh abandoned by this process (caller cancel or shutdown) says nothing
 * about the credential, so it must not record a failure or a shared block.
 */
function isAbandonedRefresh(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

/** OAuth bearer and credential chosen for a request, with its durable row id when available. */
export type OAuthResolutionResult = {
	apiKey: string;
	credential: OAuthCredential;
	credentialId?: number;
	/** Whether the chosen account offers the request's service tier, when the request named one and something reports it. */
	serviceTierOffered?: boolean;
};

/** What decides whether a credential offers the service tier a request asked for. */
type ServiceTierPreference = {
	/** Block scope holding refusals of this tier on this model. */
	blockScope: string;
	/** Discovery verdicts by {@link oauthAccountKey}. */
	accounts: Readonly<Record<string, boolean>> | undefined;
	/** The provider's usage-report classifier for the tier. */
	gate: PlanGate | undefined;
};

/** Options for CredentialSelector.tryOAuth when evaluating one OAuth credential. */
export type TryOAuthOptions = {
	checkUsage: boolean;
	allowBlocked: boolean;
	prefetchedUsage?: UsageReport | null;
	usagePrechecked?: boolean;
	planGate?: PlanGate;
	enforcePlanRequirement?: boolean;
	strategy?: CredentialRankingStrategy;
	rankingContext?: CredentialRankingContext;
	blockScope?: string;
	blockScopes?: readonly string[];
	/** When false, a definitive failure of THIS credential returns undefined instead of falling back to the ranked/round-robin selector (target-only resolution). */
	allowFallback?: boolean;
	/** Receives a non-definitive refresh failure that left this credential unusable; the caller filters for retryable ones. */
	onTransientRefreshFailure?: (error: unknown) => void;
	/** The session's sticky when selection began; see {@link SessionAffinity.recordSelection}. */
	sessionBasis?: SessionCredential;
	/** The only identity key this attempt may serve: the account a hard reserve measured. */
	measuredIdentity?: string | null;
};

/** Services consulted by CredentialSelector for policy, usage, blocks, refresh, and session affinity. */
export interface CredentialSelectorDeps {
	store: AuthCredentialStore;
	pool: CredentialPool;
	policies: AccountPolicies;
	blocks: CredentialBlocks;
	affinity: SessionAffinity;
	usage: UsageService;
	refresher: OAuthRefresher;
	strategies: RankingStrategyResolver;
}

/**
 * A session pin keeps serving while the provider's warm window holds. A provider with no
 * `stickyWarmMs` keeps it indefinitely; a pin predating `lastUsedAtMs` counts as warm.
 */
function isSessionPinWarm(strategy: CredentialRankingStrategy | undefined, lastUsedAtMs: number | undefined): boolean {
	return (
		strategy?.stickyWarmMs === undefined ||
		lastUsedAtMs === undefined ||
		Date.now() - lastUsedAtMs < strategy.stickyWarmMs
	);
}

/**
 * Picks which stored credential serves a request: ordering, usage ranking, OAuth refresh ladder.
 * Ranking reads usage already known (`UsageService.known`): a request waits on a quota fetch only when a
 * service tier lacks the data to route it, or a hard reserve would decide on a missing or expired report.
 */
export class CredentialSelector {
	/** Tracks next credential index per provider:type key for round-robin distribution (non-session use). */
	#providerRoundRobinIndex: Map<string, number> = new Map();
	#deps: CredentialSelectorDeps;

	constructor(deps: CredentialSelectorDeps) {
		this.#deps = deps;
	}

	/** Restart round-robin assignments after a provider's credential set changes. */
	resetRoundRobin(provider: string): void {
		for (const key of this.#providerRoundRobinIndex.keys()) {
			if (key.startsWith(`${provider}:`)) {
				this.#providerRoundRobinIndex.delete(key);
			}
		}
	}

	/**
	 * Returns next index in round-robin sequence for load distribution.
	 * Increments stored counter and wraps at total.
	 */
	#getNextRoundRobinIndex(providerKey: string, total: number): number {
		if (total <= 1) return 0;
		const current = this.#providerRoundRobinIndex.get(providerKey) ?? -1;
		const next = (current + 1) % total;
		this.#providerRoundRobinIndex.set(providerKey, next);
		return next;
	}

	/**
	 * FNV-1a hash for deterministic session-to-credential mapping.
	 * Ensures the same session always starts with the same credential.
	 */
	#getHashedIndex(sessionId: string, total: number): number {
		if (total <= 1) return 0;
		return Bun.hash.xxHash32(sessionId) % total;
	}

	/**
	 * Returns credential indices in priority order for selection.
	 * With sessionId: starts from hashed index (consistent per session).
	 * Without sessionId: starts from round-robin index (load balancing).
	 * Order wraps around so all credentials are tried if earlier ones are blocked.
	 */
	#getCredentialOrder(providerKey: string, sessionId: string | undefined, total: number): number[] {
		if (total <= 1) return [0];
		const start = sessionId
			? this.#getHashedIndex(sessionId, total)
			: this.#getNextRoundRobinIndex(providerKey, total);
		const order: number[] = [];
		for (let i = 0; i < total; i++) {
			order.push((start + i) % total);
		}
		return order;
	}

	/**
	 * Selects a credential of the specified type for a provider.
	 * Returns both the credential and its index in the original array (for updates/removal).
	 * With `sessionId` the scan starts at the session's hashed index; without one it starts at the
	 * first stored credential and never advances round-robin. Model discovery peeks through this,
	 * and credential-scoped catalogs (e.g. GitHub Copilot) key their cache rows on the credential
	 * picked, so a rotating pick would read another account's cache namespace on every pass.
	 * Blocked credentials are skipped when possible.
	 */
	selectByType<T extends AuthCredential["type"]>(
		provider: string,
		type: T,
		sessionId?: string,
		filter?: (credential: AuthCredential) => boolean,
	): { credential: Extract<AuthCredential, { type: T }>; index: number } | undefined {
		const credentials = this.#deps.pool
			.credentials(provider)
			.map((credential, index) => ({ credential, index }))
			.filter(
				(
					entry,
				): entry is {
					credential: Extract<AuthCredential, { type: T }>;
					index: number;
				} => {
					if (entry.credential.type !== type) return false;
					return filter?.(entry.credential) ?? true;
				},
			);

		if (credentials.length === 0) return undefined;
		if (credentials.length === 1) return credentials[0];

		const providerKey = providerTypeKey(provider, type);
		const order = sessionId
			? this.#getCredentialOrder(providerKey, sessionId, credentials.length)
			: credentials.map((_, index) => index);
		const fallback = credentials[order[0]];

		for (const idx of order) {
			const candidate = credentials[idx];
			if (!this.#deps.blocks.isBlocked(provider, providerKey, candidate.index)) {
				return candidate;
			}
		}

		return fallback;
	}

	async #rankApiKeySelections(args: {
		providerKey: string;
		provider: string;
		order: number[];
		credentials: ApiKeySelection[];
		options?: AuthApiKeyOptions;
		strategy: CredentialRankingStrategy;
		rankingContext: CredentialRankingContext;
		blockScope?: string;
		/** Scopes a block may live under for this request; reads honour all of them. */
		blockScopes?: readonly string[];
	}): Promise<ApiKeyCandidate[]> {
		const nowMs = Date.now();
		const { strategy } = args;
		const ranked: RankedApiKeyCandidate[] = [];
		const usageResults: Array<UsageRankingResult<ApiKeyCredential> | null> = await Promise.all(
			args.order.map(async idx => {
				const selection = args.credentials[idx];
				if (!selection) return null;
				const blockedUntil = this.#deps.blocks.blockedUntil(
					args.provider,
					args.providerKey,
					selection.index,
					args.blockScopes ?? args.blockScope,
				);
				if (blockedUntil !== undefined) {
					return { selection, usage: null, usageChecked: false, blockedUntil };
				}
				const usage = await this.#deps.usage.known(args.provider, selection.credential, args.options);
				return { selection, usage, usageChecked: true, blockedUntil: undefined };
			}),
		);

		for (let orderPos = 0; orderPos < usageResults.length; orderPos += 1) {
			const result = usageResults[orderPos];
			if (!result) continue;
			const { selection, usage, usageChecked } = result;
			const { blockedUntil, primary, secondary } = this.#gateOnUsage(args, result, strategy, nowMs);
			const blocked = blockedUntil !== undefined;
			const usageMeasured = primary !== undefined || secondary !== undefined;
			const primaryUncapped = primary === undefined && secondary !== undefined;
			ranked.push({
				selection,
				usage,
				usageChecked,
				blocked,
				blockedUntil,
				inReserve: false,
				accountPriority: 0,
				allowanceSpent: remainingUsageFraction(strategy, usage, args.rankingContext, nowMs) === 0,
				usageMeasured,
				hasPriorityBoost:
					strategy.hasPriorityBoost?.(primary, primaryUncapped, args.rankingContext, usage) ?? false,
				planPriority: 0,
				secondaryUsed: normalizeUsageFraction(secondary),
				secondaryRequiredDrain: windowRequiredDrain(secondary, nowMs, strategy.windowDefaults.secondaryMs),
				primaryUsed: normalizeUsageFraction(primary),
				primaryRequiredDrain: windowRequiredDrain(primary, nowMs, strategy.windowDefaults.primaryMs),
				orderPos,
			});
		}
		return orderUsageRankedCandidates(ranked, false);
	}

	async selectApiKey(
		provider: string,
		sessionId: string | undefined,
		options: AuthApiKeyOptions | undefined,
		filter?: (credential: ApiKeyCredential) => boolean,
	): Promise<ApiKeySelection | undefined> {
		const credentials = this.#deps.pool
			.credentials(provider)
			.map((credential, index) => ({ credential, index }))
			.filter((entry): entry is ApiKeySelection => {
				if (entry.credential.type !== "api_key") return false;
				return filter?.(entry.credential) ?? true;
			});

		if (credentials.length === 0) return undefined;
		if (credentials.length === 1) return credentials[0];

		const providerKey = providerTypeKey(provider, "api_key");
		const order = this.#getCredentialOrder(providerKey, sessionId, credentials.length);
		const fallback = credentials[order[0]];
		const strategy = this.#deps.strategies(provider);
		if (!strategy) {
			for (const idx of order) {
				const candidate = credentials[idx];
				if (!this.#deps.blocks.isBlocked(provider, providerKey, candidate.index)) {
					return candidate;
				}
			}
			return fallback;
		}

		const rankingContext: CredentialRankingContext = {
			modelId: options?.modelId,
		};
		const blockScope = strategy.blockScope?.(rankingContext);
		const blockScopes = credentialBlockScopesForRequest(strategy, rankingContext, blockScope);
		const pinned = this.#pinnedApiKeySelection(provider, sessionId, credentials, providerKey, strategy, blockScopes);
		if (pinned) return pinned;

		const candidates = await this.#rankApiKeySelections({
			providerKey,
			provider,
			order,
			credentials,
			options,
			strategy,
			rankingContext,
			blockScope,
			blockScopes,
		});
		return candidates[0]?.selection ?? fallback;
	}

	/**
	 * The session's pinned API key while it is still a candidate, unblocked, and inside the
	 * provider's warm window. Usage ranking runs only when this returns undefined, so a session
	 * keeps its key until a real failure blocks it. Called only for a provider with a ranking
	 * strategy: a provider without one keeps its hashed per-session order.
	 */
	#pinnedApiKeySelection(
		provider: string,
		sessionId: string | undefined,
		credentials: readonly ApiKeySelection[],
		providerKey: string,
		strategy: CredentialRankingStrategy,
		blockScopes: readonly string[],
	): ApiKeySelection | undefined {
		const pin = this.#deps.affinity.get(provider, sessionId);
		if (pin?.type !== "api_key") return undefined;
		const selection = credentials.find(entry => entry.index === pin.index);
		if (!selection || this.#deps.blocks.isBlocked(provider, providerKey, pin.index, blockScopes)) return undefined;
		return isSessionPinWarm(strategy, pin.lastUsedAtMs) ? selection : undefined;
	}

	/**
	 * A stored API key that can take a request at `options.serviceTier` now:
	 * unblocked and not refused that tier on `options.modelId`. `undefined` when
	 * the request names no tier or no such key exists; the caller then falls
	 * back to {@link selectApiKey}.
	 */
	async selectServiceTierApiKey(
		provider: string,
		sessionId: string | undefined,
		options: AuthApiKeyOptions | undefined,
		filter?: (credential: ApiKeyCredential) => boolean,
	): Promise<ApiKeySelection | undefined> {
		const tierScope = serviceTierBlockScope(options?.serviceTier, options?.modelId);
		if (tierScope === undefined) return undefined;
		const providerKey = providerTypeKey(provider, "api_key");
		const strategy = this.#deps.strategies(provider);
		const rankingContext: CredentialRankingContext = { modelId: options?.modelId };
		const blockScopes = credentialBlockScopesForRequest(
			strategy,
			rankingContext,
			strategy?.blockScope?.(rankingContext),
		);
		const offering = new Set<ApiKeyCredential>();
		this.#deps.pool.credentials(provider).forEach((credential, index) => {
			if (credential.type !== "api_key" || filter?.(credential) === false) return;
			if (this.#deps.blocks.isBlocked(provider, providerKey, index, blockScopes)) return;
			if (this.#deps.blocks.isScopeBlocked(provider, providerKey, index, tierScope)) return;
			offering.add(credential);
		});
		if (offering.size === 0) return undefined;
		return this.selectApiKey(provider, sessionId, options, credential => offering.has(credential));
	}

	#serviceTierPreference(
		strategy: CredentialRankingStrategy | undefined,
		rankingContext: CredentialRankingContext,
		options: AuthApiKeyOptions | undefined,
	): ServiceTierPreference | undefined {
		const blockScope = serviceTierBlockScope(options?.serviceTier, options?.modelId);
		if (blockScope === undefined) return undefined;
		return { blockScope, accounts: options?.serviceTierAccounts, gate: strategy?.tierGate?.(rankingContext) };
	}

	/**
	 * Whether an OAuth account offers the preferred tier: a live refusal says
	 * no, then discovery's verdict for the account, then the provider's reading
	 * of its usage report. `undefined` when none of them speaks.
	 */
	#offersServiceTier(
		provider: string,
		providerKey: string,
		selection: OAuthSelection,
		usage: UsageReport | null,
		tier: ServiceTierPreference,
		credentialIndex: number,
	): boolean | undefined {
		if (this.#deps.blocks.isScopeBlocked(provider, providerKey, credentialIndex, tier.blockScope)) return false;
		const accountKey = oauthAccountKey(selection.credential);
		const verdict = accountKey === undefined ? undefined : tier.accounts?.[accountKey];
		return verdict ?? tier.gate?.(usage);
	}

	#oauthUsagePolicy(
		provider: string,
		credentials: readonly OAuthSelection[],
		strategy: CredentialRankingStrategy | undefined,
		/** A plan or service-tier gate reads each account's report, so even a lone account is checked. */
		gatesOnAccountReport: boolean,
	): { policyReserveEnabled: boolean; checkUsage: boolean } {
		const hasAccountPolicy = credentials.some(
			({ credential }) => this.#deps.policies.forCredential(provider, credential) !== undefined,
		);
		const canFetchPolicyUsage = strategy !== undefined || this.#deps.usage.canFetchOAuthUsage(provider);
		const policyReserveEnabled = hasAccountPolicy && canFetchPolicyUsage;
		return {
			policyReserveEnabled,
			checkUsage:
				(strategy !== undefined || policyReserveEnabled) && (credentials.length > 1 || gatesOnAccountReport),
		};
	}

	/**
	 * A ranked candidate's usage gate: its existing block, else a block recorded now when its scoped
	 * limits are exhausted, plus the primary/secondary windows ranking reads. Without a strategy or a
	 * usage report there is nothing to gate on.
	 */
	#gateOnUsage(
		scope: {
			provider: string;
			providerKey: string;
			rankingContext: CredentialRankingContext;
			blockScope?: string;
			/** False measures without writing usage blocks. */
			recordBlocks?: boolean;
		},
		result: { selection: { index: number }; usage: UsageReport | null; blockedUntil: number | undefined },
		strategy: CredentialRankingStrategy | undefined,
		nowMs: number,
		credentialIndex = result.selection.index,
	): { blockedUntil: number | undefined; primary: UsageLimit | undefined; secondary: UsageLimit | undefined } {
		const { usage } = result;
		const scopedLimits = usage && strategy ? scopedUsageLimits(strategy, usage, scope.rankingContext) : undefined;
		const blockedUntil =
			result.blockedUntil ??
			(scope.recordBlocks !== false && scopedLimits
				? this.#blockIfUsageExhausted(
						scope.provider,
						scope.providerKey,
						credentialIndex,
						scopedLimits,
						scope.blockScope,
						nowMs,
					)
				: undefined);
		const windows = usage && strategy ? strategy.findWindowLimits(usage, scope.rankingContext) : undefined;
		return { blockedUntil, primary: windows?.primary, secondary: windows?.secondary };
	}

	/**
	 * Block a credential until its usage resets when its scoped limits are exhausted.
	 * Returns the block expiry, or undefined when the limits still allow requests.
	 */
	#blockIfUsageExhausted(
		provider: string,
		providerKey: string,
		credentialIndex: number,
		scopedLimits: UsageLimit[],
		blockScope: string | undefined,
		nowMs: number,
	): number | undefined {
		if (!isUsageLimitReached(scopedLimits)) return undefined;
		const resetAtMs = usageResetAtMs(scopedLimits, nowMs);
		const blockedUntil = resetAtMs ?? Date.now() + DEFAULT_BLOCK_MS;
		this.#deps.blocks.mark(provider, providerKey, credentialIndex, blockedUntil, blockScope, resetAtMs !== undefined);
		return blockedUntil;
	}

	/**
	 * One OAuth candidate's known usage for ranking. A blocked candidate is read only when a live
	 * report could lift its block; the refresh that read starts lifts it for a later request.
	 */
	async #knownOAuthSelectionUsage(
		provider: string,
		providerKey: string,
		credentialIds: readonly number[],
		selection: OAuthSelection,
		blockScopes: string | readonly string[] | undefined,
		options?: KnownUsageOptions,
	): Promise<UsageRankingResult<OAuthCredential> | null> {
		const credentialId = credentialIds[selection.index];
		if (credentialId === undefined) return null;
		const initialIndex = this.#credentialIndexById(provider, credentialId, selection.index);
		if (initialIndex === -1) return null;
		const blockedUntil = this.#deps.blocks.blockedUntil(provider, providerKey, initialIndex, blockScopes);
		if (blockedUntil !== undefined && !this.#deps.blocks.canHeal(provider, providerKey, initialIndex, blockScopes)) {
			return { selection, usage: null, usageChecked: false, blockedUntil };
		}
		const usage = await this.#deps.usage.known(provider, selection.credential, options);
		// The await can lift a healable block or record a new one, and the row may
		// have moved. Re-read at the current position so a Fast wait and the usage
		// gate see this account, not a neighbor or a block that is already gone.
		const currentIndex = this.#credentialIndexById(provider, credentialId, initialIndex);
		if (currentIndex === -1) return null;
		return {
			selection,
			usage,
			usageChecked: true,
			blockedUntil: this.#deps.blocks.blockedUntil(provider, providerKey, currentIndex, blockScopes),
		};
	}

	/** Fetch the report one candidate's ranking reads: a heal probe when blocked, else its plain report. */
	async #fetchOAuthSelectionUsage(
		provider: string,
		providerKey: string,
		selection: OAuthSelection,
		blockScopes: string | readonly string[] | undefined,
		options?: AuthApiKeyOptions,
	): Promise<void> {
		const probed = await this.#deps.usage.probeBlocked(
			provider,
			providerKey,
			selection.index,
			selection.credential,
			blockScopes,
			options,
		);
		if (
			probed !== undefined ||
			this.#deps.blocks.blockedUntil(provider, providerKey, selection.index, blockScopes) !== undefined
		) {
			return;
		}
		await this.#deps.usage.report(provider, selection.credential, {
			...options,
			timeoutMs: this.#deps.usage.requestTimeoutMs,
		});
	}

	/** Warm exactly the usage fetches a fresh, unpinned OAuth ranking pass needs. */
	async prefetchUsage(provider: string, sessionId?: string, options?: AuthApiKeyOptions): Promise<void> {
		options?.signal?.throwIfAborted();
		await this.#deps.pool.adoptExternalChanges();
		options?.signal?.throwIfAborted();
		// A working pin needs only its own report; leave that path to resolution
		// rather than introducing sibling probes during resumed-session startup.
		if (this.#deps.affinity.get(provider, sessionId) !== undefined) return;
		const credentials = this.#deps.pool
			.credentials(provider)
			.map((credential, index) => ({ credential, index }))
			.filter(
				(entry): entry is OAuthSelection =>
					entry.credential.type === "oauth" && this.#deps.affinity.allows(provider, sessionId, entry.credential),
			);
		const strategy = this.#deps.strategies(provider);
		const rankingContext: CredentialRankingContext = {
			modelId: options?.modelId,
			serviceTier: options?.serviceTier,
		};
		const gatesOnAccountReport =
			strategy?.planGate?.(rankingContext) !== undefined ||
			this.#serviceTierPreference(strategy, rankingContext, options)?.gate !== undefined;
		if (!this.#oauthUsagePolicy(provider, credentials, strategy, gatesOnAccountReport).checkUsage) return;
		const blockScope = strategy?.blockScope?.(rankingContext);
		const blockScopes = credentialBlockScopesForRequest(strategy, rankingContext, blockScope);
		const providerKey = providerTypeKey(provider, "oauth");
		await raceSignal(
			Promise.all(
				credentials.map(selection =>
					this.#fetchOAuthSelectionUsage(provider, providerKey, selection, blockScopes, options),
				),
			),
			options?.signal,
			"usage prefetch aborted",
		);
	}

	async #rankOAuthSelections(args: {
		providerKey: string;
		provider: string;
		order: number[];
		planGate: PlanGate | undefined;
		tier: ServiceTierPreference | undefined;
		waitForTierUsage: boolean;
		credentials: OAuthSelection[];
		credentialIds: readonly number[];
		options?: AuthApiKeyOptions;
		strategy?: CredentialRankingStrategy;
		defaultReservePct?: number;
		/**
		 * The session's hard reserve (`sessions.restrict` `reservePct`): an account
		 * not measured above the larger of it and its own reserve is dropped, and
		 * {@link AIError.UsageReserveError} is thrown when none is left.
		 */
		hardReservePct?: number;
		/** False when ranking runs only for the hard reserve: measuring then writes no usage blocks. */
		recordBlocks: boolean;
		rankingContext: CredentialRankingContext;
		blockScope?: string;
		/** Scopes a block may live under for this request; reads honour all of them. */
		blockScopes?: readonly string[];
	}): Promise<OAuthCandidate[]> {
		const nowMs = Date.now();
		const { strategy } = args;
		const ranked: RankedOAuthCandidate[] = [];
		// Earliest reset of a window holding a candidate inside the hard reserve, by its report,
		// or the lift of a block on a candidate that could not be measured.
		let heldUntil: number | undefined;
		// Stays "unmeasured" when no candidate was measured or blocked, so none is known to be out of quota.
		let refusal: "held" | "unmeasured" = "unmeasured";
		// A hard reserve refuses on what it reads, so a missing or expired report is refreshed first, up
		// to the usage timeout; the last known one stands in only when that fails.
		const usageOptions = args.hardReservePct === undefined ? args.options : { ...args.options, waitForRefresh: true };
		const usageResults = await Promise.all(
			args.order.map(idx => {
				const selection = args.credentials[idx];
				return selection
					? this.#knownOAuthSelectionUsage(
							args.provider,
							args.providerKey,
							args.credentialIds,
							selection,
							args.blockScopes ?? args.blockScope,
							usageOptions,
						)
					: null;
			}),
		);

		// Ordinary routing never waits for quota I/O. For a selected service tier,
		// join pending reports only when missing entitlement/plan data could
		// otherwise send this request to an account that can't serve the tier.
		const { tier, planGate } = args;
		if (args.waitForTierUsage && tier && (tier.gate || planGate)) {
			let pending: number[] | undefined;
			for (const [index, result] of usageResults.entries()) {
				if (!result || result.blockedUntil !== undefined) continue;
				const currentIndex = this.#currentCredentialIndex(
					args.provider,
					args.credentialIds,
					result.selection.index,
				);
				if (currentIndex === -1) continue;
				const plan = planGate ? planGate(result.usage) : true;
				if (plan === false) continue;
				const offers = this.#offersServiceTier(
					args.provider,
					args.providerKey,
					result.selection,
					result.usage,
					tier,
					currentIndex,
				);
				if (offers === false) continue;
				if (this.#gateOnUsage(args, result, strategy, nowMs, currentIndex).blockedUntil !== undefined) continue;
				if (offers === true && plan === true) {
					pending = undefined;
					break;
				}
				if (offers === true || tier.gate) (pending ??= []).push(index);
			}
			if (pending) {
				const options = { ...args.options, waitForRefresh: true };
				await Promise.all(
					pending.map(async index => {
						const selection = usageResults[index]!.selection;
						usageResults[index] = await this.#knownOAuthSelectionUsage(
							args.provider,
							args.providerKey,
							args.credentialIds,
							selection,
							args.blockScopes ?? args.blockScope,
							options,
						);
					}),
				);
			}
		}

		for (let orderPos = 0; orderPos < usageResults.length; orderPos += 1) {
			const result = usageResults[orderPos];
			if (!result) continue;
			const { selection, usage, usageChecked } = result;
			const currentIndex = this.#currentCredentialIndex(args.provider, args.credentialIds, selection.index);
			if (currentIndex === -1) continue;
			const { blockedUntil, primary, secondary } = this.#gateOnUsage(args, result, strategy, nowMs, currentIndex);
			const blocked = blockedUntil !== undefined;
			const remainingFraction = remainingUsageFraction(strategy, usage, args.rankingContext, nowMs);
			const usageMeasured =
				strategy === undefined ? remainingFraction !== undefined : primary !== undefined || secondary !== undefined;
			const primaryUncapped = primary === undefined && secondary !== undefined;
			const policy = this.#deps.policies.forCredential(args.provider, selection.credential);
			const accountReservePct = policy?.reservePct ?? args.defaultReservePct;
			const reservePct =
				args.hardReservePct === undefined
					? accountReservePct
					: Math.max(args.hardReservePct, accountReservePct ?? 0);
			const reserveFraction =
				reservePct === undefined || !Number.isFinite(reservePct)
					? undefined
					: Math.max(0, Math.min(1, reservePct / 100));
			if (
				args.hardReservePct !== undefined &&
				(reserveFraction === undefined ||
					remainingFraction === undefined ||
					!Number.isFinite(remainingFraction) ||
					isWithinUsageReserve(remainingFraction, reserveFraction))
			) {
				// Nothing above a 100% reserve can ever be measured, so no reset or lifted block releases it.
				if (reserveFraction !== undefined && reserveFraction < 1) {
					// A blocked account is never measured; it can serve again once its block lifts.
					const releaseAtMs = usage
						? reserveResetAtMs(strategy, usage, args.rankingContext, reserveFraction, nowMs)
						: blockedUntil;
					if (releaseAtMs !== undefined) heldUntil = Math.min(heldUntil ?? releaseAtMs, releaseAtMs);
				}
				if (remainingFraction !== undefined || blocked) refusal = "held";
				continue;
			}
			const serviceTierOffered = args.tier
				? this.#offersServiceTier(args.provider, args.providerKey, selection, usage, args.tier, currentIndex)
				: undefined;
			ranked.push({
				selection,
				usage,
				usageChecked,
				blocked,
				blockedUntil,
				inReserve:
					reserveFraction !== undefined &&
					remainingFraction !== undefined &&
					isWithinUsageReserve(remainingFraction, reserveFraction),
				reserveMeasured: reserveFraction !== undefined && remainingFraction !== undefined,
				accountPriority: policy?.priority === undefined || !Number.isFinite(policy.priority) ? 0 : policy.priority,
				allowanceSpent: remainingFraction === 0,
				reclaimReady:
					!blocked &&
					policy?.reclaimAbovePct !== undefined &&
					remainingFraction !== undefined &&
					remainingFraction * 100 >= policy.reclaimAbovePct,
				usageMeasured,
				hasPriorityBoost:
					strategy?.hasPriorityBoost?.(primary, primaryUncapped, args.rankingContext, usage) ?? false,
				planPriority: planPriority(args.planGate, usage),
				serviceTierOffered,
				secondaryUsed: strategy ? normalizeUsageFraction(secondary) : 0,
				secondaryRequiredDrain:
					strategy === undefined ? 0 : windowRequiredDrain(secondary, nowMs, strategy.windowDefaults.secondaryMs),
				primaryUsed: strategy ? normalizeUsageFraction(primary) : 0,
				primaryRequiredDrain:
					strategy === undefined ? 0 : windowRequiredDrain(primary, nowMs, strategy.windowDefaults.primaryMs),
				orderPos,
			});
		}
		if (args.hardReservePct !== undefined && ranked.length === 0) {
			throw new AIError.UsageReserveError(args.provider, args.hardReservePct, heldUntil, refusal);
		}
		return orderUsageRankedCandidates(ranked, args.planGate !== undefined);
	}

	/**
	 * Resolves an OAuth credential, trying credentials in priority order.
	 *
	 * Resolution ladder — a request in hand always beats "no API key":
	 * 1. strict: unblocked credentials only, usage limits respected, plan
	 *    filter enforced (when any account is confirmed eligible);
	 * 2. plan-fitting last resort: same plan filter, but blocked/exhausted
	 *    accounts are allowed (an explicit session pin first, then blocked
	 *    candidates earliest-unblocking first) so the caller gets real
	 *    usage-limit semantics from the wire instead of a missing key;
	 * 3. unfiltered last resort: the plan filter matched nothing usable —
	 *    skip it and try every account once; the server is the final arbiter
	 *    of model access.
	 *
	 * Returns both the API key bytes for outbound requests AND the refreshed
	 * {@link OAuthCredential} so callers needing identity metadata (account id,
	 * project id, etc.) do not have to dereference the snapshot themselves.
	 */
	async resolveOAuth(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<OAuthResolutionResult | undefined> {
		await this.#deps.pool.adoptExternalChanges(provider);
		const stored = this.#deps.pool
			.credentials(provider)
			.map((credential, index) => ({ credential, index }))
			.filter((entry): entry is { credential: OAuthCredential; index: number } => entry.credential.type === "oauth");
		this.#deps.policies.validateFor(
			provider,
			stored.map(entry => entry.credential),
		);
		// A session restriction drops every other account before ranking, pins,
		// and the fallback passes below, so none of them can route back to it.
		const credentials = stored.filter(entry => this.#deps.affinity.allows(provider, sessionId, entry.credential));

		if (credentials.length === 0) return undefined;
		// Ranking and preflight both await provider work; preserve the row each
		// selection started with even if a peer reorders the live pool.
		const credentialIds = this.#deps.pool.entries(provider).map(entry => entry.id);
		this.#deps.policies.validateUsageCapability(provider, this.#deps.usage.canFetchOAuthUsage(provider));

		const providerKey = providerTypeKey(provider, "oauth");
		const order = this.#getCredentialOrder(providerKey, sessionId, credentials.length);
		const strategy = this.#deps.strategies(provider);
		const rankingContext: CredentialRankingContext = {
			modelId: options?.modelId,
			serviceTier: options?.serviceTier,
		};
		const blockScope = strategy?.blockScope?.(rankingContext);
		// Reads honour every scope that applies; the scalar above is for args that persist.
		const blockScopes = credentialBlockScopesForRequest(strategy, rankingContext, blockScope);
		const planGate = strategy?.planGate?.(rankingContext);
		const hasPlanRequirement = planGate !== undefined;
		const tier = this.#serviceTierPreference(strategy, rankingContext, options);
		// The tier can only steer selection when something tells the accounts apart.
		const tierDiscriminates =
			tier !== undefined &&
			(tier.gate !== undefined ||
				tier.accounts !== undefined ||
				credentials.some(({ index }) =>
					this.#deps.blocks.isScopeBlocked(provider, providerKey, index, tier.blockScope),
				));
		const accountIds = options?.accountIds?.length ? new Set(options.accountIds) : undefined;
		const enforceAccounts =
			accountIds !== undefined &&
			credentials.some(({ credential }) => {
				const accountKey = oauthAccountKey(credential);
				return accountKey !== undefined && accountIds.has(accountKey);
			});
		const hasPriorityPolicy = credentials.some(
			({ credential }) => this.#deps.policies.forCredential(provider, credential)?.priority !== undefined,
		);
		const { policyReserveEnabled, checkUsage } = this.#oauthUsagePolicy(
			provider,
			credentials,
			strategy,
			hasPlanRequirement || tier?.gate !== undefined,
		);
		// A hard reserve measures every account on every resolve, pins and a lone account included.
		const hardReservePct = this.#deps.affinity.reservePct(provider, sessionId);
		const sessionCredential = this.#deps.affinity.get(provider, sessionId);
		const sessionPreferredIndex = sessionCredential?.type === "oauth" ? sessionCredential.index : undefined;
		const sessionPreferredCredential =
			sessionPreferredIndex !== undefined
				? credentials.find(entry => entry.index === sessionPreferredIndex)?.credential
				: undefined;
		const sessionPreferredCanRefreshOrUse =
			sessionPreferredCredential !== undefined &&
			((sessionPreferredCredential.refresh ?? "").trim().length > 0 ||
				Date.now() + oauthRefreshSkewMs(provider) < sessionPreferredCredential.expires);
		// Skip ranking when the session already has a working preferred credential and its prompt
		// cache may still be warm. Providers without a verified idle boundary retain indefinite
		// stickiness rather than risk switching while their prompt cache remains warm. New sessions
		// (no preference), blocked pins, and sessions idle past the provider's sticky window still
		// rank. Legacy pins predating `lastUsedAtMs` count as warm until the next resolve rewrites the row.
		const sessionPreferredLastUsedAtMs =
			sessionCredential?.type === "oauth" ? sessionCredential.lastUsedAtMs : undefined;
		const sessionPreferredIsWarm = isSessionPinWarm(strategy, sessionPreferredLastUsedAtMs);
		const sessionPreferredIsAvailable =
			sessionPreferredIndex !== undefined &&
			sessionPreferredCanRefreshOrUse &&
			!this.#deps.blocks.isBlocked(provider, providerKey, sessionPreferredIndex, blockScopes);
		const sessionPinIsExplicit = sessionCredential?.type === "oauth" && sessionCredential.explicit === true;
		const rankDespitePin =
			!sessionPreferredIsAvailable ||
			!sessionPreferredIsWarm ||
			hasPlanRequirement ||
			((policyReserveEnabled || tierDiscriminates) && !sessionPinIsExplicit);
		// A warm automatic pin whose allowance is spent keeps serving on paid overage
		// (Codex credits) and is never blocked, so check it and rank when spent: a
		// sibling with renewable allowance left must take over (#13889). tryOAuth
		// reads this same report for the pin, so it is handed on below.
		const sessionPreferredUsage =
			checkUsage && !rankDespitePin && !sessionPinIsExplicit && sessionPreferredCredential
				? await this.#deps.usage.known(provider, sessionPreferredCredential, options)
				: undefined;
		const shouldRank =
			hardReservePct !== undefined ||
			(checkUsage &&
				(rankDespitePin ||
					(sessionPreferredUsage !== undefined &&
						remainingUsageFraction(strategy, sessionPreferredUsage, rankingContext, Date.now()) === 0)));
		// When ranking, seed the pinned credential first in the evaluation order so it wins genuine
		// ties (the ranked comparator falls back to `orderPos`) without overriding a strictly-better
		// sibling — this respects the residual value of a same-account shared static prefix that other
		// workspace traffic may have kept warm, while still rotating away from a clearly-worse account.
		const baseRankingOrder = credentials.map((_credential, index) => index);
		const policyOrder = hasPriorityPolicy
			? [...baseRankingOrder].sort((leftIndex, rightIndex) => {
					const leftPriority =
						this.#deps.policies.forCredential(provider, credentials[leftIndex]!.credential)?.priority ?? 0;
					const rightPriority =
						this.#deps.policies.forCredential(provider, credentials[rightIndex]!.credential)?.priority ?? 0;
					return rightPriority - leftPriority || leftIndex - rightIndex;
				})
			: order;
		let rankingOrder = shouldRank && sessionId ? baseRankingOrder : policyOrder;
		const sessionPreferredRankingPos =
			shouldRank && sessionId && sessionPreferredIndex !== undefined && !hasPlanRequirement
				? credentials.findIndex(entry => entry.index === sessionPreferredIndex)
				: -1;
		if (sessionPreferredRankingPos > 0) {
			rankingOrder = [
				sessionPreferredRankingPos,
				...baseRankingOrder.filter(index => index !== sessionPreferredRankingPos),
			];
		}
		const candidates: OAuthCandidate[] = shouldRank
			? await this.#rankOAuthSelections({
					providerKey,
					provider,
					planGate,
					tier,
					waitForTierUsage: !sessionPinIsExplicit,
					order: rankingOrder,
					credentials,
					credentialIds,
					options,
					strategy,
					defaultReservePct:
						policyReserveEnabled || hardReservePct !== undefined
							? this.#deps.policies.defaultReservePct
							: undefined,
					hardReservePct,
					recordBlocks: checkUsage,
					rankingContext,
					blockScope,
					blockScopes,
				})
			: policyOrder
					.map(idx => credentials[idx])
					.filter((selection): selection is { credential: OAuthCredential; index: number } => Boolean(selection))
					.map((selection): OAuthCandidate => {
						const usage = selection.index === sessionPreferredIndex ? (sessionPreferredUsage ?? null) : null;
						const currentIndex = this.#currentCredentialIndex(provider, credentialIds, selection.index);
						return {
							selection,
							usage,
							usageChecked: selection.index === sessionPreferredIndex && sessionPreferredUsage !== undefined,
							serviceTierOffered:
								tier && currentIndex !== -1
									? this.#offersServiceTier(provider, providerKey, selection, usage, tier, currentIndex)
									: undefined,
						};
					});
		// Keep the candidate object: preflight may rebind its positional index
		// after a peer changes the credential pool.
		const explicitPin = sessionPinIsExplicit
			? candidates.find(candidate => candidate.selection.index === sessionPreferredIndex)
			: undefined;
		const preflightFailures = new Set<OAuthCandidate>();
		// Preflight, request preparation and refresh may each rebind a candidate's row; under a
		// hard reserve only the identity whose usage was measured may serve.
		const measuredIdentity =
			hardReservePct === undefined
				? undefined
				: new Map(
						candidates.map(candidate => [
							candidate,
							resolveCredentialIdentityKey(provider, candidate.selection.credential),
						]),
					);
		// The last retryable refresh error (network, timeout, 5xx) that removed a candidate.
		// When no candidate resolves, it is rethrown so callers retry instead of reporting
		// a missing key. Refresher outcomes after a dead grant (row disabled, CAS lost) are
		// classified auth failures and keep resolving to undefined.
		let transientRefreshFailure: unknown;
		const recordTransientRefreshFailure = (error: unknown): void => {
			if (isSqliteBusyError(error) || AIError.retriable(AIError.classify(error))) transientRefreshFailure = error;
		};

		// Ranking awaits usage reads before preflight rebinds `selection.index`.
		// Remember the snapshot id so a block read finds the same account either way.
		const selectionIds = new Map<OAuthSelection, number>();
		for (const candidate of candidates) {
			const credentialId = credentialIds[candidate.selection.index];
			if (credentialId !== undefined) selectionIds.set(candidate.selection, credentialId);
		}
		const blockedNow = (selection: OAuthSelection): boolean => {
			const credentialId = selectionIds.get(selection);
			if (credentialId === undefined) return true;
			const index = this.#credentialIndexById(provider, credentialId, selection.index);
			return index === -1 || this.#deps.blocks.isBlocked(provider, providerKey, index, blockScopes);
		};
		const sessionPreferredCandidate = candidates.findIndex(
			candidate => candidate.selection.index === sessionPreferredIndex && !blockedNow(candidate.selection),
		);
		const preferredCandidate = sessionPreferredCandidate === -1 ? undefined : candidates[sessionPreferredCandidate];
		// A warm automatic pin normally wins. Four policies may evict it, each only
		// while a sibling is confirmed better: service tier (unblocked sibling
		// confirmed to offer the requested tier while the pin is not), reserve
		// (sibling measured outside reserve), spent allowance (unblocked sibling with
		// allowance left), and opt-in reclaim (the sibling ranking picks next has
		// higher priority and is measured at or above its `reclaimAbovePct`). The
		// tier outranks the rest: a pin confirmed to offer it holds against siblings
		// that are not, since only it can serve what the request asked for.
		const automaticPinWouldBeEvicted = (excludePreflightFailures: boolean): boolean => {
			if (sessionPinIsExplicit || preferredCandidate === undefined) return false;
			const rankedWinner = candidates.find(
				candidate =>
					candidate !== preferredCandidate &&
					!(excludePreflightFailures && preflightFailures.has(candidate)) &&
					!blockedNow(candidate.selection),
			);
			const pinOffersTier = preferredCandidate.serviceTierOffered === true;
			if (
				rankedWinner?.reclaimReady === true &&
				(rankedWinner.accountPriority ?? 0) > (preferredCandidate.accountPriority ?? 0) &&
				!(pinOffersTier && rankedWinner.serviceTierOffered !== true)
			) {
				return true;
			}
			return candidates.some(candidate => {
				if (candidate === preferredCandidate) return false;
				if (excludePreflightFailures && preflightFailures.has(candidate)) return false;
				if (candidate.serviceTierOffered !== true) {
					if (pinOffersTier) return false;
				} else if (!pinOffersTier && !blockedNow(candidate.selection)) {
					return true;
				}
				if (
					preferredCandidate.inReserve === true &&
					candidate.reserveMeasured === true &&
					candidate.inReserve === false
				) {
					return true;
				}
				return (
					preferredCandidate.allowanceSpent === true &&
					candidate.usage !== null &&
					candidate.allowanceSpent === false &&
					!blockedNow(candidate.selection)
				);
			});
		};
		const pinEvictedBeforePreflight = automaticPinWouldBeEvicted(false);
		if (
			!hasPlanRequirement &&
			sessionPreferredCandidate > 0 &&
			(!shouldRank || sessionPinIsExplicit || (sessionPreferredIsWarm && !pinEvictedBeforePreflight))
		) {
			const [preferred] = candidates.splice(sessionPreferredCandidate, 1);
			candidates.unshift(preferred);
		}
		// Step (b) of the auth-retry policy: when `forceRefresh` is set, re-mint
		// the session-preferred credential (or the first candidate when no
		// session preference exists yet) even if its cached token still looks
		// valid — a peer/broker may have rotated it out from under us.
		const forceRefreshIndex = options?.forceRefresh
			? (sessionPreferredIndex ?? candidates[0]?.selection.index)
			: undefined;
		// Candidate IDs were captured before ranking. Their synchronous rebinds
		// share one provider re-list; resyncs after refresh await re-read the store.
		let preflightRows: StoredAuthCredential[] | undefined;
		await Promise.all(
			candidates.map(async candidate => {
				const force = forceRefreshIndex !== undefined && candidate.selection.index === forceRefreshIndex;
				const initialCredentialId = credentialIds[candidate.selection.index];
				if (initialCredentialId === undefined) {
					preflightFailures.add(candidate);
					return;
				}
				const beforeSync = candidate.selection.credential;
				preflightRows ??= this.#reloadProviderRows(provider);
				if (!this.#rebindOAuthSelection(preflightRows, candidate.selection, initialCredentialId)) {
					preflightFailures.add(candidate);
					return;
				}
				// A peer row is a replacement only when its access token is not the one the
				// provider rejected: a peer may change just the expiry, metadata or refresh token.
				const rejectedAccess = force ? options?.rejectedAccessToken : undefined;
				const syncedPeerCredential =
					!authCredentialEquals(beforeSync, candidate.selection.credential) &&
					(rejectedAccess === undefined || candidate.selection.credential.access !== rejectedAccess);
				const hasFreshAccess = Date.now() + oauthRefreshSkewMs(provider) < candidate.selection.credential.expires;
				if ((!force || syncedPeerCredential) && hasFreshAccess) return;
				if (
					this.#deps.blocks.isScopeBlocked(
						provider,
						providerKey,
						candidate.selection.index,
						OAUTH_ORG_POLICY_BLOCK_SCOPE,
					)
				)
					return;
				const latestCredential = this.#deps.pool.credentials(provider)[candidate.selection.index];
				if (
					!force &&
					latestCredential?.type === "oauth" &&
					Date.now() + oauthRefreshSkewMs(provider) < latestCredential.expires
				) {
					candidate.selection.credential = latestCredential;
					return;
				}
				const credentialId = this.#deps.pool.entries(provider)[candidate.selection.index]?.id;
				try {
					// Hand the refresher a stale clone (expires:0) so its
					// not-yet-expired short-circuit doesn't suppress the forced
					// re-mint; an in-flight peer refresh is still awaited via the
					// per-credential single-flight.
					const refreshTarget = force
						? { ...candidate.selection.credential, expires: 0 }
						: candidate.selection.credential;
					const refreshedCredentials = await this.#deps.refresher.refresh(
						provider,
						refreshTarget,
						credentialId,
						options?.signal,
						force ? options?.refreshReason : undefined,
						rejectedAccess,
					);
					const beforeRefresh = candidate.selection.credential;
					const updated = mergeRefreshedCredential(beforeRefresh, refreshedCredentials);
					if (credentialId !== undefined && authCredentialEquals(beforeRefresh, updated)) {
						// The await may have allowed a peer to replace/remove this row or
						// compact its index. Rebind by id without writing the cached result.
						if (!this.#syncOAuthSelectionFromStore(provider, candidate.selection, credentialId)) {
							preflightFailures.add(candidate);
						}
						return;
					}
					candidate.selection.credential = updated;
					this.#saveRefreshedSelection(provider, candidate.selection, credentialId, updated);
				} catch (error) {
					// A failed preflight already exercised the provider refresh path.
					// Do not replay the same refresh token in the final candidate pass.
					const errorMsg = String(error);
					const isDefinitiveFailure = AIError.isDefinitiveOAuthFailure(error);
					logger.debug("OAuth preflight refresh failed", {
						provider,
						index: candidate.selection.index,
						error: errorMsg,
						isDefinitiveFailure,
					});
					if (isDefinitiveFailure) {
						// A dead grant discovered during preflight must be disabled here too —
						// the final candidate pass below skips every `preflightFailures` entry,
						// so if this branch only blocked the row (like the transient case), the
						// definitive failure would never reach `tryOAuth`'s own
						// disable logic and the row would be retried forever instead of torn down.
						const outcome = await this.#deps.refresher.disableDefinitiveFailure(
							provider,
							credentialId,
							candidate.selection.credential,
							candidate.selection.index,
							errorMsg,
						);
						if (
							outcome !== "disabled" &&
							credentialId !== undefined &&
							this.#syncOAuthSelectionFromStore(provider, candidate.selection, credentialId)
						) {
							// A peer rotated this row (or won the disable CAS) between our
							// snapshot and the refresh; the helper reloaded storage and the row
							// still exists, so it now holds a valid, freshly rotated credential.
							// Re-sync the candidate onto it and leave it eligible so the final
							// pass retries with the live token instead of stranding it (mirrors
							// tryOAuth's peer-rotated re-resolve). If the peer instead
							// deleted/disabled the row, the re-sync fails and we fall through to
							// preflightFailures — leaving a stale index could rebind the candidate
							// to a sibling account with the wrong prefetched usage/plan.
							return;
						}
					} else if (!isAbandonedRefresh(error)) {
						recordTransientRefreshFailure(error);
						this.#blockFailedRefresh(provider, providerKey, credentialId, error);
					}
					preflightFailures.add(candidate);
				}
			}),
		);

		const pinEvictedAfterPreflight = automaticPinWouldBeEvicted(true);
		if (
			!hasPlanRequirement &&
			preferredCandidate !== undefined &&
			!preflightFailures.has(preferredCandidate) &&
			sessionPreferredIsWarm &&
			!sessionPinIsExplicit &&
			!pinEvictedAfterPreflight
		) {
			const preferredIndex = candidates.indexOf(preferredCandidate);
			if (preferredIndex > 0) {
				candidates.splice(preferredIndex, 1);
				candidates.unshift(preferredCandidate);
			}
		}

		// Enforce a tier only when at least one account is confirmed eligible. If
		// every report is unknown or ineligible, preserve trial/grandfathered access
		// by allowing the normal candidate fallback to attempt the request.
		const enforcePlanRequirement =
			hasPlanRequirement && candidates.some(candidate => planGate?.(candidate.usage) === true);

		// Plan-gated models rank on every resolve to re-verify account tiers,
		// so the drain-urgency order can flip between two eligible accounts as their
		// usage headroom shifts. Promote the session-preferred credential back to the
		// front while it is unblocked and still plan-eligible (or the requirement is
		// unenforced and the pin is not known-ineligible) so an active session never
		// silently migrates accounts mid-conversation; blocked, exhausted, or
		// known-ineligible pins still fall through to the ranked sibling.
		if (hasPlanRequirement && sessionPreferredCandidate > 0 && !pinEvictedAfterPreflight) {
			const preferred = candidates[sessionPreferredCandidate]!;
			const planEligibility = planGate?.(preferred.usage);
			if (planEligibility === true || (!enforcePlanRequirement && planEligibility !== false)) {
				candidates.splice(sessionPreferredCandidate, 1);
				candidates.unshift(preferred);
			}
		}

		const passes = [{ allowBlocked: false, enforcePlanRequirement, enforceAccounts }];
		// Discovery may have observed only part of the pool. Try other unblocked
		// accounts before reusing a blocked discovery match, without relaxing plan gates.
		if (enforceAccounts) passes.push({ allowBlocked: false, enforcePlanRequirement, enforceAccounts: false });
		passes.push({ allowBlocked: true, enforcePlanRequirement, enforceAccounts });
		if (enforcePlanRequirement) passes.push({ allowBlocked: true, enforcePlanRequirement: false, enforceAccounts });
		if (enforceAccounts) passes.push({ allowBlocked: true, enforcePlanRequirement: false, enforceAccounts: false });
		// Blocked candidates rank earliest-unblock first, which would route a
		// blocked explicit pin to an equally blocked sibling. Once the strict
		// pass finds no unblocked account, the user's pin goes first.
		const lastResortCandidates = explicitPin
			? [explicitPin, ...candidates.filter(candidate => candidate !== explicitPin)]
			: candidates;

		let checkPoolExhaustion = this.#deps.affinity.isRestricted(provider, sessionId);
		for (const pass of passes) {
			if (pass.allowBlocked && checkPoolExhaustion) {
				checkPoolExhaustion = false;
				const reason = this.#deps.blocks.describeOrgPolicyPoolExhaustion(
					provider,
					sessionId,
					this.#deps.affinity,
					blockScopes,
				);
				if (reason) throw new AIError.MissingApiKeyError(provider, reason);
			}
			for (const candidate of pass.allowBlocked ? lastResortCandidates : candidates) {
				if (preflightFailures.has(candidate)) continue;
				const candidateAccountKey = oauthAccountKey(candidate.selection.credential);
				if (pass.enforceAccounts && (candidateAccountKey === undefined || !accountIds?.has(candidateAccountKey)))
					continue;
				const resolved = await this.tryOAuth(provider, candidate.selection, providerKey, sessionId, options, {
					checkUsage,
					allowBlocked: pass.allowBlocked,
					prefetchedUsage: candidate.usage,
					usagePrechecked: candidate.usageChecked,
					planGate,
					enforcePlanRequirement: pass.enforcePlanRequirement,
					strategy,
					rankingContext,
					blockScope,
					blockScopes,
					onTransientRefreshFailure: recordTransientRefreshFailure,
					sessionBasis: sessionCredential,
					measuredIdentity: measuredIdentity?.get(candidate),
				});
				if (!resolved) continue;
				// A dead grant makes `tryOAuth` re-resolve onto a sibling, whose own
				// verdict that inner pass already attached.
				const servedByCandidate =
					resolved.credentialId !== undefined &&
					resolved.credentialId === this.#deps.pool.entries(provider)[candidate.selection.index]?.id;
				return servedByCandidate && candidate.serviceTierOffered !== undefined
					? { ...resolved, serviceTierOffered: candidate.serviceTierOffered }
					: resolved;
			}
		}

		if (transientRefreshFailure !== undefined) {
			throw new AIError.OAuthRefreshUnavailableError(provider, transientRefreshFailure);
		}
		return undefined;
	}

	#syncOAuthSelectionFromStore(
		provider: string,
		selection: { credential: OAuthCredential; index: number },
		credentialId: number,
	): boolean {
		return this.#rebindOAuthSelection(this.#reloadProviderRows(provider), selection, credentialId);
	}

	/** Save a refreshed credential to the selection's row and follow the row if its index moved. */
	#saveRefreshedSelection(
		provider: string,
		selection: { index: number },
		credentialId: number | undefined,
		updated: OAuthCredential,
	): void {
		const id = credentialId ?? this.#deps.pool.entries(provider)[selection.index]?.id;
		if (id === undefined) return;
		try {
			const index = this.#deps.pool.replaceById(provider, id, updated);
			if (index !== -1) selection.index = index;
		} catch (error) {
			// The refresher already stored any token it exchanged, so a locked store
			// must not hold back the one in hand. The next request saves again.
			if (!isSqliteBusyError(error)) throw error;
			logger.debug("OAuth credential not saved: store is busy", { provider, credentialId: id });
		}
	}

	/** Re-list one provider's active rows and adopt them in the pool. */
	#reloadProviderRows(provider: string): StoredAuthCredential[] {
		const latestRows = this.#deps.store.listAuthCredentials(provider);
		this.#deps.pool.replace(
			provider,
			latestRows.map(row => ({ id: row.id, credential: row.credential })),
		);
		return latestRows;
	}

	/** Point `selection` at row `credentialId` in `latestRows`; false when it is gone or no longer OAuth. */
	#rebindOAuthSelection(
		latestRows: readonly StoredAuthCredential[],
		selection: { credential: OAuthCredential; index: number },
		credentialId: number,
	): boolean {
		const latestIndex = latestRows.findIndex(row => row.id === credentialId);
		if (latestIndex === -1) return false;
		const latest = latestRows[latestIndex];
		if (latest?.credential.type !== "oauth") return false;
		selection.index = latestIndex;
		selection.credential = latest.credential;
		return true;
	}

	/** Back off the row that failed, even if the pool changed while refresh was in flight. */
	#blockFailedRefresh(
		provider: Provider,
		providerKey: string,
		credentialId: number | undefined,
		error: unknown,
	): void {
		// A locked local store says nothing about the account, and every process shares the block.
		if (credentialId === undefined || isSqliteBusyError(error)) return;
		const index = this.#deps.pool.entries(provider).findIndex(entry => entry.id === credentialId);
		if (index === -1) return;
		this.#deps.blocks.mark(
			provider,
			providerKey,
			index,
			Date.now() + OAUTH_REFRESH_FAILURE_BACKOFF_MS,
			OAUTH_REFRESH_FAILURE_BLOCK_SCOPE,
		);
	}

	/** Resolve a row's current pool position, avoiding a scan when its saved position still holds. */
	#credentialIndexById(provider: Provider, credentialId: number, savedIndex: number): number {
		const entries = this.#deps.pool.entries(provider);
		return entries[savedIndex]?.id === credentialId
			? savedIndex
			: entries.findIndex(entry => entry.id === credentialId);
	}

	/** Current pool index of the snapshot row at `savedIndex`, or -1 when that account is gone. */
	#currentCredentialIndex(provider: Provider, credentialIds: readonly number[], savedIndex: number): number {
		const credentialId = credentialIds[savedIndex];
		return credentialId === undefined ? -1 : this.#credentialIndexById(provider, credentialId, savedIndex);
	}

	async #prepareOAuthCredentialForRequest(
		provider: string,
		selection: { credential: OAuthCredential; index: number },
		options: AuthApiKeyOptions | undefined,
	): Promise<boolean> {
		const stored = this.#deps.pool.entries(provider);
		const selected = stored[selection.index];
		if (selected?.credential.type !== "oauth") return false;

		const prepare = this.#deps.store.prepareForRequest?.bind(this.#deps.store);
		if (prepare) {
			await prepare(selected.id, { signal: options?.signal });
		}
		return this.#syncOAuthSelectionFromStore(provider, selection, selected.id);
	}

	/** Attempts to use a single OAuth credential, checking usage and refreshing token. */
	async tryOAuth(
		provider: Provider,
		selection: OAuthSelection,
		providerKey: string,
		sessionId: string | undefined,
		options: AuthApiKeyOptions | undefined,
		usageOptions: TryOAuthOptions,
	): Promise<OAuthResolutionResult | undefined> {
		const {
			checkUsage,
			allowBlocked,
			prefetchedUsage = null,
			usagePrechecked = false,
			planGate: providedPlanGate,
			enforcePlanRequirement,
			strategy,
			rankingContext,
			blockScope,
			blockScopes,
			allowFallback = true,
			measuredIdentity,
		} = usageOptions;
		if (
			!allowBlocked &&
			this.#deps.blocks.isBlocked(provider, providerKey, selection.index, blockScopes ?? blockScope)
		) {
			return undefined;
		}

		if (!(await this.#prepareOAuthCredentialForRequest(provider, selection, options))) {
			return undefined;
		}
		if (
			measuredIdentity !== undefined &&
			resolveCredentialIdentityKey(provider, selection.credential) !== measuredIdentity
		) {
			return undefined;
		}
		if (
			allowBlocked &&
			this.#deps.blocks.isScopeBlocked(provider, providerKey, selection.index, OAUTH_ORG_POLICY_BLOCK_SCOPE)
		) {
			return undefined;
		}
		// Capture the row id once, immediately after #prepareOAuthCredentialForRequest
		// resynced selection.index from the store. A concurrent disable during the
		// usage/refresh awaits below can shift positional indices, so every later
		// refresh / persist / CAS-disable addresses the row by this stable id.
		const credentialId = this.#deps.pool.entries(provider)[selection.index]?.id;

		const planGate = providedPlanGate ?? this.#deps.strategies(provider)?.planGate?.({ modelId: options?.modelId });
		const hasPlanRequirement = planGate !== undefined;
		const applyPlanFilter = enforcePlanRequirement ?? hasPlanRequirement;
		let usage: UsageReport | null = null;
		let usageChecked = false;
		// A usage report disqualifies the credential when it fails the plan gate or, once checked,
		// exhausts its scoped limits (which also blocks the credential until they reset).
		const rejectsUsage = (report: UsageReport | null): boolean =>
			(applyPlanFilter && planGate?.(report) !== true) ||
			(checkUsage &&
				!allowBlocked &&
				report !== null &&
				strategy !== undefined &&
				rankingContext !== undefined &&
				this.#blockIfUsageExhausted(
					provider,
					providerKey,
					selection.index,
					scopedUsageLimits(strategy, report, rankingContext),
					blockScope,
					Date.now(),
				) !== undefined);

		if ((checkUsage && !allowBlocked) || hasPlanRequirement) {
			if (usagePrechecked) {
				usage = prefetchedUsage;
				usageChecked = true;
			} else {
				usage = await this.#deps.usage.known(provider, selection.credential, options);
				usageChecked = true;
			}
			if (rejectsUsage(usage)) return undefined;
		}

		try {
			// Refresh first through the broker-aware single-flighted machinery
			// so transient failures surface as network errors (5-min temp block)
			// instead of `getOAuthApiKey`'s "expired" precondition error, which
			// the definitive-failure regex below would otherwise classify as
			// auth failure and soft-disable a still-valid credential. A broker
			// refresh returns only token/identity fields, so the key is built
			// from the merged row, which keeps provider routing metadata.
			const refreshed = mergeRefreshedCredential(
				selection.credential,
				await this.#deps.refresher.refresh(provider, selection.credential, credentialId, options?.signal),
			);
			const customProvider = getOAuthProvider(provider);
			const result = customProvider
				? {
						newCredentials: refreshed,
						apiKey: customProvider.getApiKey ? customProvider.getApiKey(refreshed) : refreshed.access,
					}
				: await getOAuthApiKey(provider, { [provider]: refreshed });
			if (!result) return undefined;
			const updated = mergeRefreshedCredential(selection.credential, result.newCredentials);
			this.#saveRefreshedSelection(provider, selection, credentialId, updated);
			if ((checkUsage && !allowBlocked) || hasPlanRequirement) {
				const sameAccount = selection.credential.accountId === updated.accountId;
				if (!usageChecked || !sameAccount) {
					usage = await this.#deps.usage.known(provider, updated, options);
					usageChecked = true;
				}
				if (rejectsUsage(usage)) return undefined;
			}
			if (measuredIdentity !== undefined && resolveCredentialIdentityKey(provider, updated) !== measuredIdentity) {
				return undefined;
			}
			this.#deps.pool.noteBearer(provider, result.apiKey, credentialId);
			if (options?.recordAffinity !== false) {
				this.#deps.affinity.recordSelection(
					provider,
					sessionId,
					"oauth",
					selection.index,
					usageOptions.sessionBasis,
				);
			}
			return { apiKey: result.apiKey, credential: updated, credentialId };
		} catch (error) {
			const errorMsg = String(error);
			// Only remove credentials for definitive auth failures
			// Keep credentials for transient errors (network, 5xx) and block temporarily
			const isDefinitiveFailure = AIError.isDefinitiveOAuthFailure(error);

			logger.warn("OAuth token refresh failed", {
				provider,
				index: selection.index,
				error: errorMsg,
				isDefinitiveFailure,
			});

			if (isDefinitiveFailure) {
				const outcome = await this.#deps.refresher.disableDefinitiveFailure(
					provider,
					credentialId,
					selection.credential,
					selection.index,
					errorMsg,
				);
				if (outcome === "peer-rotated") {
					if (allowFallback) return this.resolveOAuth(provider, sessionId, options);
					return undefined;
				}
				if (outcome === "cas-lost") return undefined;
				if (this.#deps.pool.credentials(provider).some(credential => credential.type === "oauth")) {
					if (allowFallback) return this.resolveOAuth(provider, sessionId, options);
				}
			} else if (!isAbandonedRefresh(error)) {
				usageOptions.onTransientRefreshFailure?.(error);
				this.#blockFailedRefresh(provider, providerKey, credentialId, error);
			}
		}

		return undefined;
	}
}

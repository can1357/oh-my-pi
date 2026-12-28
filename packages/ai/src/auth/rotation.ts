import { scheduler } from "node:timers/promises";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { getEnvApiKey } from "../env-api-key";
import { extractHttpStatusFromError } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { isRevokedOAuthBearerError } from "../error/auth-classify";
import { isUsageLimitOutcome } from "../error/rate-limit";
import type { ServiceTier } from "../types";
import { extractProviderRetryHint } from "../utils/retry-after";
import type { CredentialRankingContext, CredentialRankingStrategy } from "../usage";
import type { RankingStrategyResolver } from "../usage/registry";
import { raceSignal } from "./abort";
import {
	ACCOUNT_POLICY_BLOCK_SCOPE,
	AUTH_BLOCK_SCOPE,
	DEFAULT_BLOCK_MS,
	credentialBlockScopesForRequest,
	modelAccountPolicyBlockScope,
	modelUsageLimitBlockScope,
	OAUTH_ORG_POLICY_BLOCK_SCOPE,
	providerTypeKey,
	serviceTierBlockScope,
} from "./blocks";
import type { CredentialBlocks } from "./blocks";
import type { KeyOverrides } from "./cascade";
import type { AccountSwitchReason, SessionAffinity } from "./affinity";
import type { CredentialPool } from "./pool";
import type { AuthCredentialStore } from "./store";
import {
	type AuthCredential,
	type CredentialBlockStatus,
	type CredentialRotation,
	type InvalidateCredentialMatchingOptions,
	type LimitsApi,
	type MarkServiceTierUnavailableOptions,
	type MarkUsageLimitOptions,
	type RotateCredentialOptions,
	SERVICE_TIER_BLOCK_MS,
	type UsageLimitMarkResult,
} from "./types";
import type { UsageService } from "./usage";
import {
	isUsageLimitExhausted,
	isUsageLimitReached,
	scopedUsageLimits,
	usageResetAtMs,
	windowResetAt,
} from "./usage-report";

/**
 * Longest sibling block {@link RateLimits.rotate} sleeps out instead of giving
 * up. Covers capacity 429s ("Resets in 0s", sub-second `retryDelay`) that
 * briefly block every healthy account; longer blocks stay
 * with the caller's own backoff layer.
 */
const SIBLING_UNBLOCK_WAIT_MAX_MS = 5_000;
/** Slack past a sibling's deadline so the post-wait resolve sees the block expired. */
const SIBLING_UNBLOCK_SLACK_MS = 25;
/** Org policy rarely changes during a session; the next request after expiry can probe again. */
const OAUTH_ORG_POLICY_BLOCK_MS = 7 * 24 * 60 * 60_000;

/** Routing scope and strategy for one failed credential. */
export type CredentialBlockRouting = {
	providerKey: string;
	strategy: CredentialRankingStrategy | undefined;
	rankingContext: CredentialRankingContext;
	blockScope: string | undefined;
	siblingBlockScopes: readonly string[];
};

/** Dependencies for rate-limit marking and credential rotation. */
export interface RateLimitsDeps {
	store: AuthCredentialStore;
	pool: CredentialPool;
	overrides: KeyOverrides;
	blocks: CredentialBlocks;
	affinity: SessionAffinity;
	usage: UsageService;
	strategies: RankingStrategyResolver;
}

/** Usage-limit marking, credential rotation after failures, and bearer-matched invalidation. */
export class RateLimits implements LimitsApi {
	#deps: RateLimitsDeps;

	constructor(deps: RateLimitsDeps) {
		this.#deps = deps;
	}

	credentialBlocks(provider: string, sessionId: string | undefined, modelId: string): CredentialBlockStatus[] {
		const { affinity, blocks, overrides, pool } = this.#deps;
		const restricted = affinity.isRestricted(provider, sessionId);
		if (overrides.suppressesOAuth(provider, restricted)) return [];
		const oauthRouting = this.#credentialBlockRouting(provider, "oauth", modelId);
		const apiKeyRouting = this.#credentialBlockRouting(provider, "api_key", modelId);
		const login = authPolicyFor(provider)?.login;
		const keyless = login?.kind === "api-key" ? login.emptyFallback : undefined;
		const entries = pool.entries(provider);
		const result: CredentialBlockStatus[] = [];
		let priority = Infinity;
		for (const [index, { id, credential }] of entries.entries()) {
			if (!affinity.allows(provider, sessionId, credential)) continue;
			let rank: number;
			if (credential.type === "oauth") {
				if (!credential.access && !credential.refresh) continue;
				rank = 0;
			} else {
				if (!credential.key || credential.key === keyless) continue;
				if (credential.source === "login") rank = 1;
				else if (overrides.fallbackKey(provider) !== undefined || getEnvApiKey(provider)) continue;
				else rank = 2;
			}
			if (rank > priority) continue;
			if (rank < priority) {
				// Selection can fall back to a blocked credential from a higher
				// priority auth source before it ever tries a lower one.
				priority = rank;
				result.length = 0;
			}
			const { providerKey, siblingBlockScopes } = credential.type === "oauth" ? oauthRouting : apiKeyRouting;
			const blockedUntilMs = blocks.blockedUntil(provider, providerKey, index, siblingBlockScopes);
			result.push({
				credentialId: id,
				blockedUntilMs,
				providerTimed:
					blockedUntilMs !== undefined && blocks.isTimed(providerKey, siblingBlockScopes, id, blockedUntilMs),
			});
		}
		return result;
	}

	/** Replaces the provider's pool entries with the store's current rows. */
	#resyncPool(provider: string): void {
		const latestRows = this.#deps.store.listAuthCredentials(provider);
		this.#deps.pool.replace(
			provider,
			latestRows.map(row => ({ id: row.id, credential: row.credential })),
		);
	}

	/** Marks a credential suspect through the broker hook (reloading the pool when none is wired), then resyncs the pool. */
	async #markSuspectAndResync(
		provider: string,
		credentialId: number,
		apiKey: string | undefined,
		signal: AbortSignal | undefined,
	): Promise<void> {
		const markSuspect = this.#deps.store.markCredentialSuspect?.bind(this.#deps.store);
		if (markSuspect) {
			const rejectedAccess = apiKey && (this.#extractStructuredApiKeyToken(apiKey) ?? apiKey);
			await markSuspect(credentialId, { signal, rejectedAccess });
		} else {
			await this.#deps.pool.reload();
		}
		this.#resyncPool(provider);
	}

	/** Drops the session's sticky pin when rotation targeted it implicitly or the pin still names the failed credential. */
	#releaseAffinity(
		provider: string,
		sessionId: string | undefined,
		failed: { type: AuthCredential["type"]; index: number; explicit: boolean },
		reason: AccountSwitchReason,
	): void {
		const sticky = this.#deps.affinity.get(provider, sessionId);
		if (!failed.explicit || (sticky?.type === failed.type && sticky.index === failed.index)) {
			this.#deps.affinity.clear(provider, sessionId, reason);
		}
	}

	#hasUsableSibling(
		provider: string,
		providerKey: string,
		sessionId: string | undefined,
		credentialType: AuthCredential["type"],
		excludeId: number,
	): boolean {
		return this.#deps.pool
			.entries(provider)
			.some(
				(entry, index) =>
					entry.id !== excludeId &&
					entry.credential.type === credentialType &&
					!this.#deps.blocks.isBlocked(provider, providerKey, index) &&
					this.#deps.affinity.allows(provider, sessionId, entry.credential),
			);
	}

	#markAuthFailure(
		provider: string,
		providerKey: string,
		sessionId: string | undefined,
		explicit: boolean,
		targetId: number,
		persist = true,
	): void {
		const entries = this.#deps.pool.entries(provider);
		const index = entries.findIndex(entry => entry.id === targetId);
		const entry = index === -1 ? undefined : entries[index];
		if (!entry) {
			if (!explicit) this.#deps.affinity.clear(provider, sessionId, "auth-error");
			return;
		}
		this.#releaseAffinity(provider, sessionId, { type: entry.credential.type, index, explicit }, "auth-error");
		this.#deps.blocks.mark(
			provider,
			providerKey,
			index,
			Date.now() + DEFAULT_BLOCK_MS,
			AUTH_BLOCK_SCOPE,
			false,
			persist,
		);
	}

	async #resolveCredentialTarget(
		provider: string,
		sessionId: string | undefined,
		options?: { credentialId?: number; apiKey?: string; allowStaleOAuthBearer?: boolean },
	): Promise<{ type: AuthCredential["type"]; index: number; explicit: boolean } | undefined> {
		const explicit = options?.credentialId !== undefined || options?.apiKey !== undefined;
		if (explicit) this.#resyncPool(provider);
		if (options?.credentialId !== undefined) {
			const stored = this.#deps.pool.entries(provider);
			const index = stored.findIndex(entry => entry.id === options.credentialId);
			const entry = index === -1 ? undefined : stored[index];
			if (entry) return { type: entry.credential.type, index, explicit: true };
		}
		if (options?.apiKey !== undefined) {
			const stored = this.#deps.pool.entries(provider);
			for (let index = 0; index < stored.length; index++) {
				const entry = stored[index];
				if (entry && (await this.#credentialMatchesApiKey(entry.credential, options.apiKey))) {
					return { type: entry.credential.type, index, explicit: true };
				}
			}
			// Quota and account policy survive token refresh; hard auth failures do not.
			if (options.allowStaleOAuthBearer && options.credentialId === undefined) {
				const credentialId = this.#deps.pool.idForBearer(provider, options.apiKey);
				const index =
					credentialId === undefined
						? -1
						: stored.findIndex(entry => entry.id === credentialId && entry.credential.type === "oauth");
				if (index >= 0) return { type: "oauth", index, explicit: true };
			}
		}
		if (explicit) return undefined;
		const sessionCredential = this.#deps.affinity.get(provider, sessionId);
		return sessionCredential ? { ...sessionCredential, explicit: false } : undefined;
	}
	#credentialBlockRouting(
		provider: string,
		credentialType: AuthCredential["type"],
		modelId: string | undefined,
		blockScopeOverride?: string,
	): CredentialBlockRouting {
		const providerKey = providerTypeKey(provider, credentialType);
		const strategy = this.#deps.strategies(provider);
		const rankingContext: CredentialRankingContext = { modelId };
		const defaultBlockScope = strategy?.blockScope?.(rankingContext);
		const blockScope = blockScopeOverride ?? defaultBlockScope;
		const requestBlockScopes = credentialBlockScopesForRequest(strategy, rankingContext, defaultBlockScope);
		const siblingBlockScopes =
			blockScopeOverride && !requestBlockScopes.includes(blockScopeOverride)
				? [...requestBlockScopes, blockScopeOverride]
				: requestBlockScopes;
		return {
			providerKey,
			strategy,
			rankingContext,
			blockScope,
			siblingBlockScopes,
		};
	}
	async #blockCredentialForRotation(
		provider: string,
		sessionId: string | undefined,
		credentialType: AuthCredential["type"],
		targetIndex: number,
		blockedUntil: number,
		routing: CredentialBlockRouting,
		providerTimed: boolean,
		probe: { baseUrl?: string; signal?: AbortSignal } = {},
	): Promise<UsageLimitMarkResult> {
		// Snapshot the live block deadline BEFORE this call's mark: the merged
		// value below masks a pre-existing block shorter than this call's own
		// request (longest-wins), and recovery that replaces this call's
		// heuristic fallback with an authoritative report window still needs
		// the prior response's provider-stated deadline.
		const priorBlockedUntilMs =
			targetIndex >= 0
				? this.#deps.blocks.blockedUntil(provider, routing.providerKey, targetIndex, routing.blockScope)
				: undefined;
		const targetId = targetIndex >= 0 ? this.#deps.pool.entries(provider)[targetIndex]?.id : undefined;
		const priorBlockedUntilTimed =
			targetId !== undefined && priorBlockedUntilMs !== undefined
				? this.#deps.blocks.isTimed(routing.providerKey, routing.blockScope, targetId, priorBlockedUntilMs)
				: false;
		if (targetIndex >= 0) {
			this.#deps.blocks.mark(
				provider,
				routing.providerKey,
				targetIndex,
				blockedUntil,
				routing.blockScope,
				providerTimed,
			);
		}

		// Report the merged deadline the block map actually stores, not this
		// call's input: a sibling session may have established a longer block
		// for the same credential (out-of-order usage-limit responses), and
		// #markCredentialBlocked keeps the longest. Waiting on the shorter
		// value would retry before the credential is actually usable.
		const mergedBlockedUntil =
			targetIndex >= 0
				? (this.#deps.blocks.blockedUntil(provider, routing.providerKey, targetIndex, routing.blockScope) ??
					blockedUntil)
				: blockedUntil;

		const remainingCredentials = this.#deps.pool
			.credentials(provider)
			.map((credential, index) => ({ credential, index }))
			.filter(
				(entry): entry is { credential: AuthCredential; index: number } =>
					entry.credential.type === credentialType &&
					entry.index !== targetIndex &&
					this.#deps.affinity.allows(provider, sessionId, entry.credential),
			);

		let availability = this.#siblingAvailability(provider, routing, remainingCredentials);
		// Selection re-checks live usage for a blocked account whose block a
		// healthy report may lift; rotation must judge siblings the same way, or
		// a stale block reports "no sibling" while the next resolve would happily
		// serve that account.
		if (!availability.free && (await this.#probeHealableSiblings(provider, routing, remainingCredentials, probe))) {
			availability = this.#siblingAvailability(provider, routing, remainingCredentials);
		}
		return availability.free
			? { switched: true, blockedUntilMs: mergedBlockedUntil, priorBlockedUntilMs, priorBlockedUntilTimed }
			: {
					switched: false,
					retryAtMs: availability.retryAtMs,
					blockedUntilMs: mergedBlockedUntil,
					priorBlockedUntilMs,
					priorBlockedUntilTimed,
				};
	}

	#exhaustedOrgPolicyRotation(
		provider: string,
		sessionId: string | undefined,
		requestScopes: readonly string[],
	): CredentialRotation {
		const poolUnavailableReason = this.#deps.blocks.describeOrgPolicyPoolExhaustion(
			provider,
			sessionId,
			this.#deps.affinity,
			requestScopes,
		);
		return poolUnavailableReason ? { switched: false, poolUnavailableReason } : { switched: false };
	}

	/**
	 * Whether any sibling is unblocked under the scopes selection reads; else the
	 * earliest unblock. A sibling refused by model or organization policy adds
	 * no unblock time a caller could usefully wait for.
	 */
	#siblingAvailability(
		provider: string,
		routing: CredentialBlockRouting,
		siblings: readonly { credential: AuthCredential; index: number }[],
	): { free: boolean; retryAtMs?: number } {
		const modelPolicyScope = modelAccountPolicyBlockScope(routing.rankingContext.modelId);
		let retryAtMs: number | undefined;
		for (const sibling of siblings) {
			// Sibling availability must use the same scope set selection reads, or
			// this reports a sibling as free that selection will then refuse.
			const siblingBlockedUntil = this.#deps.blocks.blockedUntil(
				provider,
				routing.providerKey,
				sibling.index,
				routing.siblingBlockScopes,
			);
			if (siblingBlockedUntil === undefined) return { free: true };
			if (
				this.#deps.blocks.isScopeBlocked(
					provider,
					routing.providerKey,
					sibling.index,
					OAUTH_ORG_POLICY_BLOCK_SCOPE,
				) ||
				(modelPolicyScope !== undefined &&
					this.#deps.blocks.isScopeBlocked(provider, routing.providerKey, sibling.index, modelPolicyScope))
			) {
				continue;
			}
			if (retryAtMs === undefined || siblingBlockedUntil < retryAtMs) retryAtMs = siblingBlockedUntil;
		}
		return { free: false, retryAtMs };
	}

	/**
	 * Re-check blocked OAuth siblings whose block a healthy live report can
	 * lift, exactly as selection does. Returns whether any probe ran.
	 */
	async #probeHealableSiblings(
		provider: string,
		routing: CredentialBlockRouting,
		siblings: readonly { credential: AuthCredential; index: number }[],
		probe: { baseUrl?: string; signal?: AbortSignal },
	): Promise<boolean> {
		const reports = await raceSignal(
			Promise.all(
				siblings
					.filter(
						sibling =>
							sibling.credential.type === "oauth" &&
							this.#deps.blocks.canHeal(
								provider,
								routing.providerKey,
								sibling.index,
								routing.siblingBlockScopes,
							),
					)
					.map(sibling => this.#deps.usage.known(provider, sibling.credential, probe)),
			),
			probe.signal,
			"usage fetch aborted",
		);
		return reports.length > 0;
	}

	/**
	 * Marks the current session's credential as temporarily blocked due to usage limits.
	 * Uses usage reports to determine accurate reset time when available.
	 * Returns whether a sibling credential is available now; when none is, also
	 * reports the earliest time a blocked sibling becomes available again so
	 * callers can wait for the sibling instead of the provider's full window.
	 */
	async markReached(
		provider: string,
		sessionId: string | undefined,
		options?: MarkUsageLimitOptions,
	): Promise<UsageLimitMarkResult> {
		await this.#deps.pool.adoptExternalChanges();
		const sessionCredential = await this.#resolveCredentialTarget(provider, sessionId, {
			credentialId: options?.credentialId,
			apiKey: options?.apiKey,
			allowStaleOAuthBearer: true,
		});
		if (!sessionCredential) return { switched: false };
		const target = this.#deps.pool.entries(provider)[sessionCredential.index];
		if (!target || target.credential.type !== sessionCredential.type) return { switched: false };
		const credentialType = sessionCredential.type;
		const targetCredentialId = target.id;

		// A limit stated for the requested model alone blocks only that model; the
		// account keeps serving its other models and must not read as depleted.
		const modelLimitScope = options?.modelScoped ? modelUsageLimitBlockScope(options.modelId) : undefined;
		const routing = this.#credentialBlockRouting(provider, credentialType, options?.modelId, modelLimitScope);
		const now = Date.now();
		const requestedBlockedUntilMs = now + (options?.retryAfterMs ?? DEFAULT_BLOCK_MS);
		let blockedUntil = requestedBlockedUntilMs;
		// Heuristic/default fallbacks are guesses; provider-stated hints and
		// report-derived extensions are timed.
		let providerTimed = options?.providerTimed === true;

		// Epoch ms of the usage-report-derived reset. Authoritative only when
		// EVERY exhausted window carries a future reset: a permanent cap
		// alongside a timed window must not authorize a wait that can never
		// clear it, and a bare heuristic must not sleep alone. Set
		// independently of whether the report extends the hint so a shorter
		// authoritative window still counts as provider timing.
		let reportResetAtMs: number | undefined;
		// The account's usage report cannot extend a model-only limit: its windows
		// measure the whole account, which this refusal says still has quota.
		if (target && routing.strategy && modelLimitScope === undefined) {
			const report = await raceSignal(
				this.#deps.usage.known(provider, target.credential, options),
				options?.signal,
				"usage fetch aborted",
			);
			if (report) {
				const scopedLimits = scopedUsageLimits(routing.strategy, report, routing.rankingContext);
				if (isUsageLimitReached(scopedLimits)) {
					const reportScope = routing.strategy.usageLimitBlockScope?.(report, routing.rankingContext);
					if (reportScope !== undefined) routing.blockScope = reportScope;
					const resetAtMs = usageResetAtMs(scopedLimits, Date.now());
					if (resetAtMs && resetAtMs > blockedUntil) {
						blockedUntil = resetAtMs;
						providerTimed = true;
					}
					const nowMs = Date.now();
					const exhaustedLimits = scopedLimits.filter(limit => isUsageLimitExhausted(limit));
					const futureResets = exhaustedLimits
						.map(limit => windowResetAt(limit.window))
						.filter((reset): reset is number => reset !== undefined && reset > nowMs);
					if (exhaustedLimits.length > 0 && futureResets.length === exhaustedLimits.length) {
						reportResetAtMs = Math.max(...futureResets);
					}
				}
			}
		}
		options?.signal?.throwIfAborted();

		// Usage lookup may refresh, disable, or remove a row. Re-resolve its
		// durable id before applying positional in-memory and persisted blocks.
		const targetIndex = this.#deps.pool
			.entries(provider)
			.findIndex(entry => entry.id === targetCredentialId && entry.credential.type === credentialType);
		const rotation = await this.#blockCredentialForRotation(
			provider,
			sessionId,
			credentialType,
			targetIndex,
			blockedUntil,
			routing,
			providerTimed,
			{ baseUrl: options?.baseUrl, signal: options?.signal },
		);
		return {
			...rotation,
			requestedBlockedUntilMs,
			...(reportResetAtMs === undefined ? {} : { reportResetAtMs }),
		};
	}
	async markServiceTierUnavailable(provider: string, options: MarkServiceTierUnavailableOptions): Promise<boolean> {
		const blockScope = serviceTierBlockScope(options.serviceTier, options.modelId);
		if (blockScope === undefined) return false;
		const blockedUntilMs = Date.now() + (options.retryAfterMs ?? SERVICE_TIER_BLOCK_MS);
		// Concurrent requests can report the same refusal. The existing block
		// already steers selection; don't extend it or treat it as a failure.
		if (options.credentialId === undefined) {
			if (this.#deps.blocks.isUnstoredKeyRefused(provider, blockScope)) return true;
			this.#deps.blocks.markUnstoredKeyRefused(provider, blockScope, blockedUntilMs);
			return true;
		}
		await this.#deps.pool.adoptExternalChanges();
		const entries = this.#deps.pool.entries(provider);
		const index = entries.findIndex(entry => entry.id === options.credentialId);
		const entry = entries[index];
		if (!entry) return false;
		const providerKey = providerTypeKey(provider, entry.credential.type);
		if (this.#deps.blocks.isScopeBlocked(provider, providerKey, index, blockScope)) return true;
		this.#deps.blocks.mark(
			provider,
			providerKey,
			index,
			blockedUntilMs,
			blockScope,
			options.retryAfterMs !== undefined,
		);
		return true;
	}

	async rearmServiceTier(provider: string, serviceTier: ServiceTier, modelId: string): Promise<void> {
		const blockScope = serviceTierBlockScope(serviceTier, modelId);
		if (blockScope === undefined) return;
		await this.#deps.pool.adoptExternalChanges();
		this.#deps.blocks.clearServiceTierRefusals(provider, blockScope);
	}

	#extractStructuredApiKeyToken(apiKey: string): string | undefined {
		if (!apiKey.startsWith("{")) return undefined;
		try {
			const parsed = JSON.parse(apiKey) as { token?: unknown };
			return typeof parsed.token === "string" ? parsed.token : undefined;
		} catch {
			return undefined;
		}
	}

	async #credentialMatchesApiKey(credential: AuthCredential, apiKey: string): Promise<boolean> {
		if (credential.type === "api_key") {
			return (await this.#deps.overrides.resolve(credential.key)) === apiKey;
		}
		if (credential.access === apiKey) return true;
		return this.#extractStructuredApiKeyToken(apiKey) === credential.access;
	}
	async invalidateMatching(
		provider: string,
		apiKey: string,
		options?: InvalidateCredentialMatchingOptions,
	): Promise<boolean> {
		const signal = options?.signal;
		const sessionId = options?.sessionId;
		const stored = this.#deps.pool.entries(provider);
		let matched: { id: number; type: AuthCredential["type"]; index: number } | undefined;
		for (let index = 0; index < stored.length; index++) {
			const entry = stored[index];
			if (entry && (await this.#credentialMatchesApiKey(entry.credential, apiKey))) {
				matched = { id: entry.id, type: entry.credential.type, index };
				break;
			}
		}

		if (!matched) {
			await this.#deps.pool.reload();
			return false;
		}
		const providerKey = providerTypeKey(provider, matched.type);
		if (matched.type === "oauth") {
			if (this.#deps.store.refreshSnapshot) {
				try {
					await this.#deps.store.refreshSnapshot(matched.id);
				} catch (error) {
					this.#markAuthFailure(provider, providerKey, sessionId, false, matched.id, false);
					throw error;
				}
			}
			this.#resyncPool(provider);
			const current = this.#deps.pool.entries(provider).find(entry => entry.id === matched.id)?.credential;
			if (current?.type === "oauth" && !(await this.#credentialMatchesApiKey(current, apiKey))) return false;
		}

		this.#markAuthFailure(provider, providerKey, sessionId, false, matched.id);

		await this.#markSuspectAndResync(provider, matched.id, apiKey, signal);
		return true;
	}
	/**
	 * Rotate away from the credential that failed after a retryable auth error —
	 * step (c) of the auth-retry policy. Prefer the failed stored row id supplied
	 * in `options.credentialId`, then the failed bearer supplied in
	 * `options.apiKey`, so overlapping requests cannot redirect rotation through
	 * stale session stickiness. Fall back to the session-sticky credential only
	 * when neither explicit target is available. For hard-auth errors, an explicit
	 * target that no longer matches storage returns `false` without mutation.
	 * Delayed usage-limit and account-policy errors may instead recover the durable
	 * OAuth row from the bearer fingerprint recorded when the request resolved.
	 *
	 * - usage-limit / account-rate-limit error → {@link RateLimits.markReached}
	 *   (temporary block via its own backoff — default plus server usage-report
	 *   reset; sticky left intact so the next resolve re-ranks around the block).
	 * - exact model-entitlement denial (Codex ChatGPT account, Cursor plan,
	 *   Anthropic model-not-found 404, agy `Unknown model ID`, or Gemini per-user quota model refusal) → temporarily
	 *   block only that requested model, then rotate. A denial naming another model or provider changes nothing.
	 * - exact OAuth organization denial → persist a longer account-wide block.
	 * - other account-scoped policy denial → temporarily block that account
	 *   without marking its credential suspect, then rotate through siblings.
	 * - otherwise (hard 401 / auth failure) → mark the credential suspect (or
	 *   reload when no broker hook is wired) and block it, then drop matching
	 *   sticky state.
	 *
	 * For usage-limit and account-policy failures with no free sibling, sleeps
	 * until the earliest sibling unblocks when that is at most
	 * {@link SIBLING_UNBLOCK_WAIT_MAX_MS} away, then reports `afterSiblingWait`.
	 * Setting `options.waitForSibling` to false skips that wait without skipping
	 * the failed credential's block. Aborting `options.signal` during the wait rejects.
	 */
	async rotate(
		provider: string,
		sessionId: string | undefined,
		options?: RotateCredentialOptions,
	): Promise<CredentialRotation> {
		await this.#deps.pool.adoptExternalChanges();
		const error = options?.error;
		const status = AIError.status(error);
		const message = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
		// A provider-controlled model id must match the provider and request before any mutation.
		if (AIError.isMismatchedModelEntitlementDenial(error, provider, options?.modelId)) return { switched: false };
		const modelPolicy = AIError.isModelEntitlementDenial(error, provider, options?.modelId);
		const accountPolicy = modelPolicy || AIError.isAccountPolicyError(error);
		if (!accountPolicy && (AIError.isUsageLimit(error) || isUsageLimitOutcome(status, message))) {
			// Thread the provider-specified reset window (e.g. Devin "Your limit
			// will reset in 13 minutes") into the block duration so the credential
			// is not reselected and hammered while the cap remains active.
			const retryAfterMs = extractProviderRetryHint(provider, message, options?.baseUrl);
			const mark = await this.markReached(provider, sessionId, {
				retryAfterMs,
				providerTimed: retryAfterMs !== undefined,
				modelScoped: AIError.isModelScopedLimit(error),
				baseUrl: options?.baseUrl,
				modelId: options?.modelId,
				apiKey: options?.apiKey,
				credentialId: options?.credentialId,
				signal: options?.signal,
			});
			return awaitSiblingUnblock(mark, options?.signal, options?.waitForSibling);
		}

		const sessionCredential = await this.#resolveCredentialTarget(provider, sessionId, {
			credentialId: options?.credentialId,
			apiKey: options?.apiKey,
			allowStaleOAuthBearer: accountPolicy,
		});
		if (accountPolicy) {
			const modelPolicyScope = modelPolicy ? modelAccountPolicyBlockScope(options?.modelId) : undefined;
			if (modelPolicy && modelPolicyScope === undefined) return { switched: false };
			const routing = this.#credentialBlockRouting(
				provider,
				sessionCredential?.type ?? "oauth",
				options?.modelId,
				modelPolicyScope,
			);
			if (!sessionCredential) {
				// A request-layer recovery may have already recorded the refusal and dropped the pin.
				return this.#exhaustedOrgPolicyRotation(provider, sessionId, routing.siblingBlockScopes);
			}
			// Account-wide denials must not inherit a quota scope that healthy usage can heal.
			const orgPolicy =
				!modelPolicy &&
				sessionCredential.type === "oauth" &&
				AIError.isAnthropicOAuthOrganizationDenial(provider, error);
			routing.blockScope =
				modelPolicyScope ?? (orgPolicy ? OAUTH_ORG_POLICY_BLOCK_SCOPE : ACCOUNT_POLICY_BLOCK_SCOPE);
			this.#releaseAffinity(
				provider,
				sessionId,
				sessionCredential,
				modelPolicy ? "model-unavailable" : "account-policy",
			);
			const mark = await this.#blockCredentialForRotation(
				provider,
				sessionId,
				sessionCredential.type,
				sessionCredential.index,
				Date.now() + (orgPolicy ? OAUTH_ORG_POLICY_BLOCK_MS : DEFAULT_BLOCK_MS),
				routing,
				false,
				{ signal: options?.signal },
			);
			const rotation = await awaitSiblingUnblock(mark, options?.signal, options?.waitForSibling);
			if (rotation.switched || sessionCredential.type !== "oauth") return rotation;
			return this.#exhaustedOrgPolicyRotation(provider, sessionId, routing.siblingBlockScopes);
		}
		if (!sessionCredential) return { switched: false };

		const providerKey = providerTypeKey(provider, sessionCredential.type);
		// Snapshot sibling availability before mutating so a soft-deleting
		// suspect hook can't reindex the answer out from under us.
		const hasSibling = this.#deps.pool
			.credentials(provider)
			.some(
				(credential, index) =>
					credential.type === sessionCredential.type &&
					index !== sessionCredential.index &&
					!this.#deps.blocks.isBlocked(provider, providerKey, index) &&
					this.#deps.affinity.allows(provider, sessionId, credential),
			);
		const target = this.#deps.pool.entries(provider)[sessionCredential.index];
		const matchesRejectedBearer =
			target === undefined ||
			options?.apiKey === undefined ||
			(await this.#credentialMatchesApiKey(target.credential, options.apiKey));
		if (!matchesRejectedBearer) {
			const adoptedSuccessor = target?.credential.type === "oauth";
			this.#resyncPool(provider);
			return { switched: hasSibling || adoptedSuccessor, adoptedSuccessor };
		}

		if (target && AIError.isInvalidatedOAuthTokenError(error)) {
			const disabledCause = message ?? "upstream reported invalidated OAuth token";
			let disabled = false;
			try {
				disabled = await this.#deps.pool.disableIfMatchesAwaited(
					provider,
					target.id,
					target.credential,
					disabledCause,
				);
			} catch (error) {
				this.#markAuthFailure(provider, providerKey, sessionId, sessionCredential.explicit, target.id, false);
				throw error;
			}
			if (disabled) {
				this.#releaseAffinity(provider, sessionId, sessionCredential, "auth-error");
				return { switched: hasSibling };
			}
			this.#resyncPool(provider);
			const current = this.#deps.pool.entries(provider).find(entry => entry.id === target.id)?.credential;
			if (!current) {
				return {
					switched: this.#hasUsableSibling(provider, providerKey, sessionId, sessionCredential.type, target.id),
					adoptedSuccessor: false,
				};
			}
			const adoptedSuccessor =
				current.type === "oauth" &&
				options?.apiKey !== undefined &&
				!(await this.#credentialMatchesApiKey(current, options.apiKey));
			if (!adoptedSuccessor) {
				this.#markAuthFailure(provider, providerKey, sessionId, sessionCredential.explicit, target.id);
			}
			return { switched: hasSibling || adoptedSuccessor, adoptedSuccessor };
		}

		if (target?.credential.type === "oauth" && options?.apiKey !== undefined) {
			if (this.#deps.store.refreshSnapshot) {
				try {
					await this.#deps.store.refreshSnapshot(target.id);
				} catch (error) {
					this.#markAuthFailure(provider, providerKey, sessionId, sessionCredential.explicit, target.id, false);
					throw error;
				}
			}
			this.#resyncPool(provider);
			const current = this.#deps.pool.entries(provider).find(entry => entry.id === target.id)?.credential;
			if (!current) {
				return {
					switched: this.#hasUsableSibling(provider, providerKey, sessionId, sessionCredential.type, target.id),
					adoptedSuccessor: false,
				};
			}
			const adoptedSuccessor =
				current.type === "oauth" && !(await this.#credentialMatchesApiKey(current, options.apiKey));
			if (adoptedSuccessor) return { switched: hasSibling || adoptedSuccessor, adoptedSuccessor: true };
			const forbidden =
				status === 403 ||
				(status === undefined && message !== undefined && extractHttpStatusFromError({ message }) === 403);
			if (forbidden && !isRevokedOAuthBearerError(error)) {
				this.#markAuthFailure(provider, providerKey, sessionId, sessionCredential.explicit, target.id);
				await this.#markSuspectAndResync(provider, target.id, options.apiKey, options?.signal);
				return { switched: hasSibling };
			}
			try {
				await this.#markSuspectAndResync(provider, target.id, options.apiKey, options?.signal);
			} catch (error) {
				this.#markAuthFailure(provider, providerKey, sessionId, sessionCredential.explicit, target.id, false);
				throw error;
			}
			const refreshed = this.#deps.pool.entries(provider).find(entry => entry.id === target.id)?.credential;
			if (refreshed?.type === "oauth" && !(await this.#credentialMatchesApiKey(refreshed, options.apiKey))) {
				return { switched: true, adoptedSuccessor: true };
			}
			if (!refreshed) {
				return {
					switched: this.#hasUsableSibling(provider, providerKey, sessionId, sessionCredential.type, target.id),
					adoptedSuccessor: false,
				};
			}
			this.#markAuthFailure(provider, providerKey, sessionId, sessionCredential.explicit, target.id);
			return { switched: hasSibling };
		}

		this.#releaseAffinity(provider, sessionId, sessionCredential, "auth-error");
		this.#deps.blocks.mark(
			provider,
			providerKey,
			sessionCredential.index,
			Date.now() + DEFAULT_BLOCK_MS,
			AUTH_BLOCK_SCOPE,
		);
		if (target) await this.#markSuspectAndResync(provider, target.id, options?.apiKey, options?.signal);

		return { switched: hasSibling };
	}
}

/**
 * Turn a no-sibling mark into a rotation by sleeping out the soonest sibling
 * block when it expires within {@link SIBLING_UNBLOCK_WAIT_MAX_MS}.
 */
async function awaitSiblingUnblock(
	mark: UsageLimitMarkResult,
	signal?: AbortSignal,
	waitForSibling = true,
): Promise<CredentialRotation> {
	if (mark.switched) return { switched: true };
	if (!waitForSibling || mark.retryAtMs === undefined) return { switched: false };
	const waitMs = mark.retryAtMs - Date.now() + SIBLING_UNBLOCK_SLACK_MS;
	if (waitMs > SIBLING_UNBLOCK_WAIT_MAX_MS) return { switched: false, retryAtMs: mark.retryAtMs };
	if (waitMs > 0) await scheduler.wait(waitMs, { signal });
	return { switched: true, afterSiblingWait: true };
}

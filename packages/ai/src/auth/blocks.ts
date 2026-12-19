import { getAgentDbPath, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import type { Provider, ServiceTier } from "../types";
import type { CredentialRankingContext, CredentialRankingStrategy, UsageReport } from "../usage";
import type { RankingStrategyResolver } from "../usage/registry";
import type { SessionAffinity } from "./affinity";
import type { CredentialPool } from "./pool";
import { isSqliteCorruptionError, resolveCredentialIdentityKey, USAGE_REPORT_TTL_MS } from "./sqlite-credential-store";
import type { AuthCredentialStore } from "./store";
import { isUsageLimitReached, matchesUsageAccount } from "./usage-report";
import type { UsageCache, UsageRequestDescriptor } from "./usage-cache";
import type { AuthCredential, BlocksApi, StoredCredentialBlock } from "./types";

/** Default block when no provider reset time is known; used by selectors and rate limits. */
export const DEFAULT_BLOCK_MS = 60_000;
/**
 * Tolerance when matching a stored block deadline to a partial usage report's reset.
 * The block comes from the 429's reset header (epoch seconds) while `/usage`
 * reports `resets_at` as ISO, so seconds of skew between the two are expected.
 */
const BLOCK_RESET_MATCH_TOLERANCE_MS = 60_000;

/** Composite key for round-robin tracking: "<provider>:oauth" or "<provider>:api_key". */
export function providerTypeKey(provider: string, type: AuthCredential["type"]): string {
	return `${provider}:${type}`;
}

/** Scoped backoff map key used by the credential block store. */
export function scopedBackoffKey(providerKey: string, blockScope: string | undefined): string {
	return blockScope ? `${providerKey}\0${blockScope}` : providerKey;
}

/** Authentication backoffs apply to every model and cannot be healed by quota evidence. */
export const AUTH_BLOCK_SCOPE = "auth";
/** Refresh failures block every model until the credential refreshes or the backoff expires. */
export const OAUTH_REFRESH_FAILURE_BLOCK_SCOPE = "oauth-refresh-failure";
/** Account-policy backoffs apply to every model and survive quota resets. */
export const ACCOUNT_POLICY_BLOCK_SCOPE = "account-policy";
/** An organization refused OAuth for this login; even last-resort routing must skip it. */
export const OAUTH_ORG_POLICY_BLOCK_SCOPE = "oauth-org-policy";
const PROTECTED_BLOCK_SCOPES = [
	AUTH_BLOCK_SCOPE,
	OAUTH_REFRESH_FAILURE_BLOCK_SCOPE,
	ACCOUNT_POLICY_BLOCK_SCOPE,
	OAUTH_ORG_POLICY_BLOCK_SCOPE,
] as const;

const MODEL_ACCOUNT_POLICY_BLOCK_SCOPE_PREFIX = "model-policy:";

/**
 * Scope key for one model-specific account-policy block, shared by selectors
 * and rate limits. Keyed by the exact requested id: distinct ids are distinct models.
 */
export function modelAccountPolicyBlockScope(modelId: string | undefined): string | undefined {
	if (!modelId || modelId.includes("\0")) return undefined;
	return `${MODEL_ACCOUNT_POLICY_BLOCK_SCOPE_PREFIX}${modelId}`;
}

const MODEL_USAGE_LIMIT_BLOCK_SCOPE_PREFIX = "model-limit:";

/**
 * Scope key for a usage or rate limit the provider stated for one model only
 * (Devin "rate limit for this model"), keyed like {@link modelAccountPolicyBlockScope}.
 * Unlike a policy refusal it carries a reset, so a sibling blocked under it
 * still offers a retry time.
 */
export function modelUsageLimitBlockScope(modelId: string | undefined): string | undefined {
	if (!modelId || modelId.includes("\0")) return undefined;
	return `${MODEL_USAGE_LIMIT_BLOCK_SCOPE_PREFIX}${modelId}`;
}

const SERVICE_TIER_BLOCK_SCOPE_PREFIX = "service-tier:";

/**
 * Scope key for "this credential was refused `serviceTier` on `modelId`".
 * Read only by tier-preferring selection, never by ordinary block checks: the
 * credential still serves the model at standard speed. Keyed by model because
 * both the entitlement (Codex Ultrafast per model) and the refusal (a Claude
 * model without fast mode) are model-specific.
 */
export function serviceTierBlockScope(
	serviceTier: ServiceTier | undefined,
	modelId: string | undefined,
): string | undefined {
	if (!serviceTier || !modelId || modelId.includes("\0")) return undefined;
	return `${SERVICE_TIER_BLOCK_SCOPE_PREFIX}${serviceTier}:${modelId}`;
}

/** Scope keys that a request must check, including model-policy and model-limit constraints. */
export function credentialBlockScopesForRequest(
	strategy: CredentialRankingStrategy | undefined,
	rankingContext: CredentialRankingContext,
	blockScope: string | undefined,
): readonly string[] {
	const scopes = strategy?.blockScopes?.(rankingContext) ?? (blockScope ? [blockScope] : []);
	const modelScopes = [
		modelAccountPolicyBlockScope(rankingContext.modelId),
		modelUsageLimitBlockScope(rankingContext.modelId),
	].filter((scope): scope is string => scope !== undefined && !scopes.includes(scope));
	return modelScopes.length === 0 ? scopes : [...scopes, ...modelScopes];
}

/**
 * One live in-memory rate-limit block. `timed` is true when `until` came from
 * provider-stated timing (a parsed retry hint or a usage-report reset) rather
 * than a heuristic guess, tracking whichever deadline won the longest-wins
 * merge. `probeAfter` is the earliest time live usage reconciliation may clear it.
 */
type CredentialBackoff = { until: number; timed: boolean; probeAfter: number; persisted?: boolean };

/**
 * One read of a credential's persisted blocks under a providerKey, keyed by
 * scope (`""` is unscoped). `undefined`: the store has no bulk read, so use
 * per-scope point reads. `null`: unreadable (damaged store or failed read), so
 * it neither contributes deadlines nor retires mirrored in-memory blocks.
 */
type PersistedBlockScopes = ReadonlyMap<string, number> | null | undefined;

/** Latch for unrecoverably corrupt persisted block stores, shared with the credential pool. */
export class BlockStoreHealth {
	readonly #sourceLabel: string | undefined;
	#damaged = false;

	constructor(sourceLabel: string | undefined) {
		this.#sourceLabel = sourceLabel;
	}

	get damaged(): boolean {
		return this.#damaged;
	}

	handle(err: unknown): boolean {
		if (!isSqliteCorruptionError(err)) return false;
		this.#reportDamagedBlockStore(err);
		return true;
	}

	assertWritable(): void {
		if (!this.#damaged) return;
		const store = this.#sourceLabel ?? `local ${getAgentDbPath()}`;
		throw new Error(`Persistent credential block store ${store} is unavailable after SQLite corruption`);
	}

	/**
	 * Latches {@link BlockStoreHealth.damaged} on the first
	 * unrecoverable persisted-block store error and surfaces it once at `error`
	 * level with the store location, so an operator can repair or replace it.
	 * Later reads/writes short-circuit silently — the in-memory backoff map keeps
	 * rate-limit blocks applying for the life of the process; only cross-process
	 * persistence is lost.
	 */
	#reportDamagedBlockStore(err: unknown): void {
		if (this.#damaged) return;
		this.#damaged = true;
		const store = this.#sourceLabel ?? `local ${getAgentDbPath()}`;
		logger.error(
			"Persistent credential store is corrupt; cross-process rate-limit persistence is disabled for this process. In-memory backoff still applies. Repair the store with `sqlite3 <path> '.recover'` or delete it to recreate on next login.",
			{ err, store },
		);
	}
}

/** One live usage-limit block of a stored credential, as {@link CredentialBlocks.usageLimitBlocks} lists it. */
export interface UsageLimitBlock {
	credentialId: number;
	/** The one model the provider limited; undefined for an account-wide limit. */
	modelId?: string;
	blockedUntilMs: number;
}

/** Dependencies for persisted rate-limit blocks and usage-report healing. */
export interface CredentialBlocksDeps {
	store: AuthCredentialStore;
	pool: CredentialPool;
	health: BlockStoreHealth;
	usageCache: UsageCache;
	strategies: RankingStrategyResolver;
}

/** Temporary rate-limit blocks: id-keyed in memory, mirrored to the store, healed by live usage. */
export class CredentialBlocks implements BlocksApi {
	readonly #deps: CredentialBlocksDeps;
	/** Backoff key (provider:type, optionally scoped) -> credential row id -> live in-memory block. */
	#credentialBackoff: Map<string, Map<number, CredentialBackoff>> = new Map();
	/** `provider\0serviceTierBlockScope` -> deadline of a tier refusal against a key with no stored row. */
	#unstoredKeyRefusals: Map<string, number> = new Map();

	constructor(deps: CredentialBlocksDeps) {
		this.#deps = deps;
		try {
			this.#deps.store.cleanExpiredCredentialBlocks?.(Date.now());
		} catch (err) {
			// Best-effort, but init-time corruption must latch the block store
			// immediately so the first evaluation doesn't re-query a broken DB.
			this.#deps.health.handle(err);
		}
	}

	/**
	 * Returns in-memory block expiry timestamp for a credential/key pair, cleaning up expired entries.
	 * `persistedScopes` is a bulk read for the key's providerKey; omitted, the store is point-read.
	 */
	#getCredentialBlockedUntilForKey(
		backoffKey: string,
		credentialId: number,
		nowMs: number,
		persistedScopes: PersistedBlockScopes = undefined,
	): number | undefined {
		const block = this.#credentialBackoff.get(backoffKey)?.get(credentialId);
		if (!block) return undefined;
		// Once mirrored successfully, the store is authoritative for cross-process
		// deletion. A reset in a sibling must also retire this process's old map entry.
		// Upserts are longest-wins, so a persisted row shorter than the deadline this
		// process mirrored means the row was deleted and replaced: the old deadline
		// was superseded and must not win the next longest-wins merge.
		if (
			block.persisted &&
			!this.#deps.health.damaged &&
			persistedScopes !== null &&
			(persistedScopes !== undefined || this.#deps.store.getCredentialBlock)
		) {
			const separator = backoffKey.indexOf("\0");
			const providerKey = separator < 0 ? backoffKey : backoffKey.slice(0, separator);
			const scope = separator < 0 ? "" : backoffKey.slice(separator + 1);
			try {
				const persisted = persistedScopes
					? persistedScopes.get(scope)
					: this.#deps.store.getCredentialBlock?.(credentialId, providerKey, scope);
				if (persisted === undefined || persisted < block.until) {
					this.#deleteCredentialBackoff(backoffKey, credentialId);
					return undefined;
				}
			} catch (err) {
				// Failed reads never turn a local backoff into permission to retry.
				this.#deps.health.handle(err);
			}
		}
		if (block.until <= nowMs) {
			this.#deleteCredentialBackoff(backoffKey, credentialId);
			return undefined;
		}
		return block.until;
	}

	#deleteCredentialBackoff(backoffKey: string, credentialId: number): void {
		const backoffMap = this.#credentialBackoff.get(backoffKey);
		backoffMap?.delete(credentialId);
		if (backoffMap?.size === 0) this.#credentialBackoff.delete(backoffKey);
	}

	#readPersistedCredentialBlock(
		credentialId: number,
		providerKey: string,
		blockScope: string | undefined,
		persistedScopes: PersistedBlockScopes = undefined,
	): number | undefined {
		if (persistedScopes !== undefined) return persistedScopes?.get(blockScope ?? "");
		if (this.#deps.health.damaged) return undefined;
		const getCredentialBlock = this.#deps.store.getCredentialBlock?.bind(this.#deps.store);
		if (!getCredentialBlock) return undefined;
		try {
			return getCredentialBlock(credentialId, providerKey, blockScope ?? "");
		} catch (err) {
			if (this.#deps.health.handle(err)) return undefined;
			logger.debug("Failed to read credential block from persistent store", {
				err,
				credentialId,
				providerKey,
				blockScope,
			});
			return undefined;
		}
	}

	/** Every persisted scope of one credential/providerKey in a single store read, when supported. */
	#readPersistedCredentialBlockScopes(credentialId: number, providerKey: string): PersistedBlockScopes {
		const store = this.#deps.store;
		if (!store.getCredentialBlockScopes) return undefined;
		if (this.#deps.health.damaged) return null;
		try {
			return store.getCredentialBlockScopes(credentialId, providerKey);
		} catch (err) {
			if (this.#deps.health.handle(err)) return null;
			logger.debug("Failed to read credential blocks from persistent store", { err, credentialId, providerKey });
			return null;
		}
	}

	#readPersistedCredentialBlockReconcileAfter(credentialId: number, providerKey: string, blockScope: string): number {
		if (this.#deps.health.damaged) return 0;
		const getCredentialBlockReconcileAfter = this.#deps.store.getCredentialBlockReconcileAfter?.bind(
			this.#deps.store,
		);
		if (!getCredentialBlockReconcileAfter) return 0;
		try {
			return getCredentialBlockReconcileAfter(credentialId, providerKey, blockScope) ?? 0;
		} catch (err) {
			if (this.#deps.health.handle(err)) return 0;
			// Advisory read: transient failures (e.g. SQLITE_BUSY) fall back to
			// the in-memory probe window, mirroring #readPersistedCredentialBlock.
			logger.debug("Failed to read credential block reconcile-after time from persistent store", {
				err,
				credentialId,
				providerKey,
				blockScope,
			});
			return 0;
		}
	}

	#exactBlockedUntil(
		credentialId: number,
		providerKey: string,
		scope: string | undefined,
		persistedScopes: PersistedBlockScopes = this.#readPersistedCredentialBlockScopes(credentialId, providerKey),
	): number | undefined {
		const memory = this.#getCredentialBlockedUntilForKey(
			scopedBackoffKey(providerKey, scope),
			credentialId,
			Date.now(),
			persistedScopes,
		);
		const persisted = this.#readPersistedCredentialBlock(credentialId, providerKey, scope, persistedScopes);
		return memory === undefined ? persisted : persisted === undefined ? memory : Math.max(memory, persisted);
	}

	/** Returns block expiry timestamp for a credential, checking unscoped and scoped blocks. */
	blockedUntil(
		provider: string,
		providerKey: string,
		credentialIndex: number,
		blockScopeOrScopes: string | readonly string[] | undefined = undefined,
	): number | undefined {
		const credentialId = this.#deps.pool.entries(provider)[credentialIndex]?.id;
		if (credentialId === undefined) return undefined;
		return this.#blockedUntilById(
			credentialId,
			providerKey,
			blockScopeOrScopes,
			this.#readPersistedCredentialBlockScopes(credentialId, providerKey),
		);
	}

	#blockedUntilById(
		credentialId: number,
		providerKey: string,
		blockScopeOrScopes: string | readonly string[] | undefined,
		persistedScopes: PersistedBlockScopes,
	): number | undefined {
		const nowMs = Date.now();
		// A request honours its own scope plus any legacy catch-all scope, so a
		// block written before backoff was scoped still applies to everything.
		const scopes = [
			...PROTECTED_BLOCK_SCOPES,
			...(typeof blockScopeOrScopes === "string" ? [blockScopeOrScopes] : (blockScopeOrScopes ?? [])),
		].filter(scope => scope.length > 0);
		let blockedUntil = this.#getCredentialBlockedUntilForKey(providerKey, credentialId, nowMs, persistedScopes);
		for (const blockScope of scopes) {
			const scopedBlockedUntil = this.#getCredentialBlockedUntilForKey(
				scopedBackoffKey(providerKey, blockScope),
				credentialId,
				nowMs,
				persistedScopes,
			);
			if (scopedBlockedUntil !== undefined && (blockedUntil === undefined || scopedBlockedUntil > blockedUntil)) {
				blockedUntil = scopedBlockedUntil;
			}
		}

		const persistedGlobalBlockedUntil = this.#readPersistedCredentialBlock(
			credentialId,
			providerKey,
			"",
			persistedScopes,
		);
		if (
			persistedGlobalBlockedUntil !== undefined &&
			(blockedUntil === undefined || persistedGlobalBlockedUntil > blockedUntil)
		) {
			blockedUntil = persistedGlobalBlockedUntil;
		}
		for (const blockScope of scopes) {
			const persistedScopedBlockedUntil = this.#readPersistedCredentialBlock(
				credentialId,
				providerKey,
				blockScope,
				persistedScopes,
			);
			if (
				persistedScopedBlockedUntil !== undefined &&
				(blockedUntil === undefined || persistedScopedBlockedUntil > blockedUntil)
			) {
				blockedUntil = persistedScopedBlockedUntil;
			}
		}
		return blockedUntil;
	}

	/** Checks if a credential is temporarily blocked due to usage limits. */
	isBlocked(
		provider: string,
		providerKey: string,
		credentialIndex: number,
		blockScope: string | readonly string[] | undefined = undefined,
	): boolean {
		return this.blockedUntil(provider, providerKey, credentialIndex, blockScope) !== undefined;
	}

	/**
	 * Whether exactly `blockScope` holds a live block for a credential, without
	 * the protected and unscoped blocks {@link CredentialBlocks.blockedUntil} merges in.
	 */
	isScopeBlocked(provider: string, providerKey: string, credentialIndex: number, blockScope: string): boolean {
		const credentialId = this.#deps.pool.entries(provider)[credentialIndex]?.id;
		return credentialId !== undefined && this.#exactBlockedUntil(credentialId, providerKey, blockScope) !== undefined;
	}

	/**
	 * Live usage-limit blocks of every stored `provider` credential: the
	 * unscoped (account-wide) and {@link modelUsageLimitBlockScope} scopes,
	 * merged across this process and the persisted store. Auth, policy and
	 * service-tier refusals are left out: they say nothing about quota.
	 */
	usageLimitBlocks(provider: string): UsageLimitBlock[] {
		const blocks: UsageLimitBlock[] = [];
		for (const { id, credential } of this.#deps.pool.entries(provider)) {
			const providerKey = providerTypeKey(provider, credential.type);
			const persisted = this.#readPersistedCredentialBlockScopes(id, providerKey);
			const scopes = new Set<string>(persisted?.keys());
			scopes.add("");
			const scopedPrefix = `${providerKey}\0`;
			for (const key of this.#credentialBackoff.keys()) {
				if (key.startsWith(scopedPrefix)) scopes.add(key.slice(scopedPrefix.length));
			}
			for (const scope of scopes) {
				const modelId = scope.startsWith(MODEL_USAGE_LIMIT_BLOCK_SCOPE_PREFIX)
					? scope.slice(MODEL_USAGE_LIMIT_BLOCK_SCOPE_PREFIX.length)
					: undefined;
				if (scope !== "" && modelId === undefined) continue;
				const blockedUntilMs = this.#exactBlockedUntil(id, providerKey, scope, persisted);
				if (blockedUntilMs !== undefined) blocks.push({ credentialId: id, modelId, blockedUntilMs });
			}
		}
		return blocks;
	}

	#isAuthOrPolicyBlocked(
		credentialId: number,
		providerKey: string,
		requestScopes: readonly string[],
		persistedScopes: PersistedBlockScopes,
	): boolean {
		return (
			this.#exactBlockedUntil(credentialId, providerKey, AUTH_BLOCK_SCOPE, persistedScopes) !== undefined ||
			this.#exactBlockedUntil(credentialId, providerKey, OAUTH_REFRESH_FAILURE_BLOCK_SCOPE, persistedScopes) !==
				undefined ||
			this.#exactBlockedUntil(credentialId, providerKey, ACCOUNT_POLICY_BLOCK_SCOPE, persistedScopes) !==
				undefined ||
			requestScopes.some(
				scope =>
					scope.startsWith(MODEL_ACCOUNT_POLICY_BLOCK_SCOPE_PREFIX) &&
					this.#exactBlockedUntil(credentialId, providerKey, scope, persistedScopes) !== undefined,
			)
		);
	}

	/** Explain a blocked pool that includes at least one OAuth organization rejection. */
	describeOrgPolicyPoolExhaustion(
		provider: string,
		sessionId: string | undefined,
		affinity: SessionAffinity,
		requestScopes: readonly string[],
		options?: { includeUnrestricted?: boolean },
	): string | undefined {
		const restricted = affinity.isRestricted(provider, sessionId);
		if (!restricted && !options?.includeUnrestricted) return undefined;
		const providerKey = providerTypeKey(provider, "oauth");
		const reasons: string[] = [];
		let hasOrgRejection = false;
		for (const { id, credential } of this.#deps.pool.entries(provider)) {
			if (credential.type !== "oauth") continue;
			if (!affinity.allows(provider, sessionId, credential)) continue;
			const scopes = this.#readPersistedCredentialBlockScopes(id, providerKey);
			const orgRejection = this.#exactBlockedUntil(id, providerKey, OAUTH_ORG_POLICY_BLOCK_SCOPE, scopes);
			const until = orgRejection ?? this.#blockedUntilById(id, providerKey, requestScopes, scopes);
			if (until === undefined) return undefined;
			const label = sanitizeText(resolveCredentialIdentityKey(provider, credential) ?? `credential ${id}`);
			if (orgRejection !== undefined) {
				hasOrgRejection = true;
				reasons.push(
					restricted
						? `${label} rejected by org policy`
						: `${label} rejected by org policy until ${new Date(orgRejection).toISOString()}`,
				);
				continue;
			}
			const reason = this.#isAuthOrPolicyBlocked(id, providerKey, requestScopes, scopes)
				? "blocked"
				: "usage-limited";
			reasons.push(`${label} ${reason} until ${new Date(until).toISOString()}`);
		}
		if (!hasOrgRejection) return undefined;
		return restricted
			? `All accounts allowed by the session OAuth account pool for ${provider} are unusable: ${reasons.join("; ")}`
			: `All stored OAuth accounts for ${provider} are unusable: ${reasons.join("; ")}. Re-run /login to retry an org-policy-blocked account.`;
	}

	/** Explain an explicit session pin rejected by org policy when no unblocked sibling can serve. */
	describeExplicitPinOrgPolicyExclusion(
		provider: string,
		credentialId: number,
		sessionId: string | undefined,
		affinity: SessionAffinity,
		requestScopes: readonly string[],
	): string | undefined {
		const providerKey = providerTypeKey(provider, "oauth");
		const entry = this.#deps.pool
			.entries(provider)
			.find(candidate => candidate.id === credentialId && candidate.credential.type === "oauth");
		if (!entry) return undefined;
		const pinnedScopes = this.#readPersistedCredentialBlockScopes(entry.id, providerKey);
		const orgRejection = this.#exactBlockedUntil(entry.id, providerKey, OAUTH_ORG_POLICY_BLOCK_SCOPE, pinnedScopes);
		if (orgRejection === undefined) return undefined;
		const pinnedLabel = sanitizeText(
			resolveCredentialIdentityKey(provider, entry.credential) ?? `credential ${entry.id}`,
		);
		const siblingReasons: string[] = [];
		for (const { id, credential } of this.#deps.pool.entries(provider)) {
			if (id === entry.id || credential.type !== "oauth") continue;
			if (!affinity.allows(provider, sessionId, credential)) continue;
			const scopes = this.#readPersistedCredentialBlockScopes(id, providerKey);
			const siblingOrgRejection = this.#exactBlockedUntil(id, providerKey, OAUTH_ORG_POLICY_BLOCK_SCOPE, scopes);
			const until = siblingOrgRejection ?? this.#blockedUntilById(id, providerKey, requestScopes, scopes);
			if (until === undefined) continue;
			const label = sanitizeText(resolveCredentialIdentityKey(provider, credential) ?? `credential ${id}`);
			if (siblingOrgRejection !== undefined) {
				siblingReasons.push(`${label} rejected by org policy until ${new Date(siblingOrgRejection).toISOString()}`);
				continue;
			}
			const reason = this.#isAuthOrPolicyBlocked(id, providerKey, requestScopes, scopes)
				? "blocked"
				: "usage-limited";
			siblingReasons.push(`${label} ${reason} until ${new Date(until).toISOString()}`);
		}
		const siblingSuffix = siblingReasons.length > 0 ? ` Other accounts: ${siblingReasons.join("; ")}.` : "";
		return `Pinned OAuth account ${pinnedLabel} for ${provider} is rejected by org policy until ${new Date(orgRejection).toISOString()}.${siblingSuffix} Re-run /login to retry it or unpin the session.`;
	}

	/**
	 * Whether the in-memory block currently sitting at exactly `deadline` for
	 * this credential was written with provider-stated timing. Mirrors the
	 * scope enumeration of {@link CredentialBlocks.blockedUntil}.
	 * A deadline with no matching in-memory entry came from the persisted
	 * store, which carries no provenance — a stale persisted heuristic guess
	 * (pre-restart hintless response) must not outrank a fresh complete usage
	 * report, so persisted-only deadlines count as untimed. Persisted
	 * deadlines longer than this call's own request still win through the
	 * merged `blockedUntilMs` comparison, which needs no provenance.
	 */
	isTimed(
		providerKey: string,
		blockScopeOrScopes: string | readonly string[] | undefined,
		credentialId: number,
		deadline: number,
	): boolean {
		const scopes = [
			...PROTECTED_BLOCK_SCOPES,
			...(typeof blockScopeOrScopes === "string" ? [blockScopeOrScopes] : (blockScopeOrScopes ?? [])),
		].filter(scope => scope.length > 0);
		for (const key of [providerKey, ...scopes.map(scope => scopedBackoffKey(providerKey, scope))]) {
			const block = this.#credentialBackoff.get(key)?.get(credentialId);
			if (block?.until === deadline && block.timed) return true;
		}
		return false;
	}

	/**
	 * Marks a credential as blocked until the specified time. `providerTimed`
	 * records whether the requested deadline comes from provider-stated
	 * timing (a parsed retry hint or a usage-report reset) rather than a
	 * heuristic/default guess; the stored block keeps the provenance of
	 * whichever deadline wins the longest-wins merge.
	 */
	mark(
		provider: string,
		providerKey: string,
		credentialIndex: number,
		blockedUntilMs: number,
		blockScope: string | undefined = undefined,
		providerTimed = false,
	): void {
		const credentialId = this.#deps.pool.entries(provider)[credentialIndex]?.id;
		if (credentialId === undefined) return;
		const backoffKey = scopedBackoffKey(providerKey, blockScope);
		// Adopt externally deleted rows before longest-wins merging a new failure.
		this.#getCredentialBlockedUntilForKey(backoffKey, credentialId, Date.now());
		const backoffMap = this.#credentialBackoff.get(backoffKey) ?? new Map<number, CredentialBackoff>();
		const existing = backoffMap.get(credentialId);
		const existingUntil = existing?.until ?? 0;
		const nextBlockedUntil = Math.max(existingUntil, blockedUntilMs);
		const existingTimed = existing?.timed ?? false;
		const nextTimed =
			blockedUntilMs > existingUntil
				? providerTimed
				: blockedUntilMs === existingUntil
					? existingTimed || providerTimed
					: existingTimed;
		backoffMap.set(credentialId, {
			until: nextBlockedUntil,
			timed: nextTimed,
			probeAfter: Math.min(nextBlockedUntil, Date.now() + USAGE_REPORT_TTL_MS),
		});
		this.#credentialBackoff.set(backoffKey, backoffMap);
		this.#deps.usageCache.invalidate(provider);

		const upsertCredentialBlock = this.#deps.store.upsertCredentialBlock?.bind(this.#deps.store);
		if (!upsertCredentialBlock || this.#deps.health.damaged) return;
		try {
			upsertCredentialBlock({
				credentialId,
				providerKey,
				blockScope: blockScope ?? "",
				blockedUntilMs: nextBlockedUntil,
			});
			const block = backoffMap.get(credentialId);
			if (block) block.persisted = true;
		} catch (err) {
			if (this.#deps.health.handle(err)) return;
			logger.debug("Failed to persist credential block", {
				err,
				credentialId,
				provider,
				providerKey,
				blockScope,
				blockedUntilMs: nextBlockedUntil,
			});
		}
	}

	/**
	 * Lift any temporary backoff blocks on one credential (across the bare
	 * `provider:oauth` key and its scoped `\0`-suffixed derivatives). Called
	 * after a saved reset is redeemed so the just-reset account is immediately
	 * selectable again instead of being skipped/under-ranked by a stale block
	 * that `markUsageLimitReached` set for the now-obsolete reset time.
	 */
	clearAll(provider: string, credentialId: number): void {
		try {
			this.deleteAll(credentialId);
		} catch (err) {
			logger.debug("Failed to clear persisted credential blocks", {
				err,
				provider,
				credentialId,
			});
		}

		const providerKey = providerTypeKey(provider, "oauth");
		const scopedPrefix = `${providerKey}\0`;
		for (const key of this.#credentialBackoff.keys()) {
			if (key === providerKey || key.startsWith(scopedPrefix)) this.#deleteCredentialBackoff(key, credentialId);
		}
	}

	/** Clear exactly one block scope, preserving unrelated account and model blocks. */
	clearScope(provider: string, credentialId: number, providerKey: string, blockScope: string | undefined): boolean {
		// A damaged store neither holds nor reads persisted rows; memory is the whole block.
		if (this.#deps.health.damaged) {
			this.#deleteCredentialBackoff(scopedBackoffKey(providerKey, blockScope), credentialId);
			return true;
		}
		try {
			this.delete(credentialId, providerKey, blockScope ?? "", false);
			this.#deleteCredentialBackoff(scopedBackoffKey(providerKey, blockScope), credentialId);
			return true;
		} catch (err) {
			logger.debug("Failed to clear persisted credential block", {
				err,
				provider,
				credentialId,
				blockScope,
			});
			return false;
		}
	}

	/**
	 * Whether the provider's unstored key (environment variable, `--api-key`,
	 * `models.yml`) was refused the tier under `blockScope` and is still cooling
	 * down. Such a key has no row to hold a block, so the refusal is
	 * process-local and names the provider rather than the key.
	 */
	isUnstoredKeyRefused(provider: string, blockScope: string): boolean {
		const key = `${provider}\0${blockScope}`;
		const until = this.#unstoredKeyRefusals.get(key);
		if (until === undefined) return false;
		if (until > Date.now()) return true;
		this.#unstoredKeyRefusals.delete(key);
		return false;
	}

	/** Record a tier refusal against the provider's unstored key; see {@link isUnstoredKeyRefused}. */
	markUnstoredKeyRefused(provider: string, blockScope: string, untilMs: number): void {
		this.#unstoredKeyRefusals.set(`${provider}\0${blockScope}`, untilMs);
	}

	/**
	 * Forget every refusal recorded under one {@link serviceTierBlockScope} for
	 * a provider's credentials, and drop its cached usage reports so the next
	 * selection re-reads each account's entitlement.
	 */
	clearServiceTierRefusals(provider: string, blockScope: string): void {
		this.#unstoredKeyRefusals.delete(`${provider}\0${blockScope}`);
		for (const entry of this.#deps.pool.entries(provider)) {
			const providerKey = providerTypeKey(provider, entry.credential.type);
			if (this.#exactBlockedUntil(entry.id, providerKey, blockScope) === undefined) continue;
			this.clearScope(provider, entry.id, providerKey, blockScope);
		}
		this.#deps.usageCache.invalidate(provider);
	}

	/** A successful exchange lifts refresh backoff, not provider rejection or quota blocks. */
	clearOAuthRefreshFailure(provider: string, credentialId: number): void {
		const providerKey = providerTypeKey(provider, "oauth");
		if (this.#exactBlockedUntil(credentialId, providerKey, OAUTH_REFRESH_FAILURE_BLOCK_SCOPE) !== undefined) {
			this.clearScope(provider, credentialId, providerKey, OAUTH_REFRESH_FAILURE_BLOCK_SCOPE);
		}
	}

	/**
	 * A fresh interactive login supersedes the auth and policy verdicts recorded
	 * against the old authorization (auth, refresh-failure, account and org
	 * policy). Quota blocks stay: usage is per account, not per token. A still
	 * denied account is re-blocked by its next refused request.
	 */
	clearForLogin(provider: string, credentialId: number): void {
		const providerKey = providerTypeKey(provider, "oauth");
		const persisted = this.#readPersistedCredentialBlockScopes(credentialId, providerKey);
		for (const scope of PROTECTED_BLOCK_SCOPES) {
			if (this.#exactBlockedUntil(credentialId, providerKey, scope, persisted) === undefined) continue;
			this.clearScope(provider, credentialId, providerKey, scope);
		}
	}

	/** Providers whose stale usage-limit blocks a healthy live report may clear. */
	supportsHealing(provider: Provider): boolean {
		return this.#deps.strategies(provider)?.healableBlockScopes !== undefined;
	}

	/**
	 * Whether a fresh report could lift what currently blocks this credential.
	 *
	 * Claude reports can heal legacy account-wide quota blocks too. Explicit
	 * auth/account-policy blocks never justify a usage probe.
	 */
	canHeal(
		provider: Provider,
		providerKey: string,
		credentialIndex: number,
		blockScopeOrScopes: string | readonly string[] | undefined,
	): boolean {
		if (!this.supportsHealing(provider)) return false;
		const credentialId = this.#deps.pool.entries(provider)[credentialIndex]?.id;
		if (credentialId === undefined) return false;
		// One persisted read serves the protected-scope, global, and requested checks.
		const persistedScopes = this.#readPersistedCredentialBlockScopes(credentialId, providerKey);
		if (
			PROTECTED_BLOCK_SCOPES.some(
				scope => this.#exactBlockedUntil(credentialId, providerKey, scope, persistedScopes) !== undefined,
			)
		)
			return false;
		if (
			!this.#deps.strategies(provider)?.healsGlobalBlocks &&
			this.#blockedUntilById(credentialId, providerKey, undefined, persistedScopes) !== undefined
		)
			return false;
		return this.#blockedUntilById(credentialId, providerKey, blockScopeOrScopes, persistedScopes) !== undefined;
	}

	/**
	 * Self-heal stale usage-limit blocks: when a fresh live usage report says a
	 * scope is below every limit gating it, drop its persisted and in-memory
	 * blocks so credential selection re-includes the recovered account before
	 * the block expires by clock. Providers declare their scopes and any meter
	 * verdicts via {@link CredentialRankingStrategy.healableBlockScopes}.
	 */
	reconcile(provider: Provider, credentialId: number, report: UsageReport): void {
		const providerKey = providerTypeKey(provider, "oauth");
		const credentialIndex = this.#deps.pool.entries(provider).findIndex(entry => entry.id === credentialId);
		if (credentialIndex < 0) return;
		const strategy = this.#deps.strategies(provider);
		// Only a live report proves recovery. A broker can serve its retained
		// last-good report for hours after `/usage` starts failing, and those
		// healthy limits describe the account before the 429 that blocked it.
		if (!Number.isFinite(report.fetchedAt) || Date.now() - report.fetchedAt > USAGE_REPORT_TTL_MS) return;
		for (const { blockScope, limits, healthy, resetMatchRequired } of strategy?.healableBlockScopes?.(report) ?? []) {
			if (healthy === false || isUsageLimitReached(limits) || (healthy === undefined && limits.length === 0))
				continue;
			if (resetMatchRequired) {
				const blockedUntilMs = this.#exactBlockedUntil(credentialId, providerKey, blockScope);
				if (blockedUntilMs === undefined) continue;
				const resetMatchesBlock = limits.some(resetLimit => {
					if (resetLimit.scope.shared !== true) return false;
					const resetsAt = resetLimit.window?.resetsAt;
					return (
						typeof resetsAt === "number" &&
						Number.isFinite(resetsAt) &&
						Math.abs(resetsAt - blockedUntilMs) <= BLOCK_RESET_MATCH_TOLERANCE_MS
					);
				});
				if (!resetMatchesBlock) continue;
			}
			this.#clearHealedBlockScope(provider, providerKey, credentialId, blockScope, report.fetchedAt);
		}
	}

	/**
	 * Drop one scope's block after a healthy report, unless the block is too
	 * fresh: `/usage` can lag the request path that just returned 429, so local
	 * and broker-sourced blocks get one usage-cache window before a healthy
	 * report may clear them.
	 */
	#clearHealedBlockScope(
		provider: Provider,
		providerKey: string,
		credentialId: number,
		blockScope: string | undefined,
		fetchedAt: number,
	): void {
		const blockedUntilMs = this.#exactBlockedUntil(credentialId, providerKey, blockScope);
		if (blockedUntilMs === undefined) return;
		const nowMs = Date.now();
		const scopedKey = scopedBackoffKey(providerKey, blockScope);
		const scopedProbeAfterMs = this.#credentialBackoff.get(scopedKey)?.get(credentialId)?.probeAfter ?? 0;
		const storeScopedProbeAfterMs = this.#readPersistedCredentialBlockReconcileAfter(
			credentialId,
			providerKey,
			blockScope ?? "",
		);
		if (Math.max(scopedProbeAfterMs, storeScopedProbeAfterMs) > Math.min(nowMs, fetchedAt)) {
			return;
		}
		if (!this.clearScope(provider, credentialId, providerKey, blockScope)) return;
		logger.info("Cleared stale usage-limit block after healthy live usage report", {
			credentialId,
			provider,
			blockScope,
			clearedBlockedUntilMs: blockedUntilMs,
		});
	}

	reconcileRequest(request: UsageRequestDescriptor, report: UsageReport): void {
		if (!this.supportsHealing(request.provider)) return;
		const credentialId = this.#deps.pool.findIdForUsageCredential(request.provider, request.credential);
		if (credentialId === undefined) return;
		this.reconcile(request.provider, credentialId, report);
	}

	#findStoredCredentialIdsForUsageReport(report: UsageReport): number[] {
		if (!this.supportsHealing(report.provider)) return [];
		const matches: number[] = [];
		for (const entry of this.#deps.pool.entries(report.provider)) {
			const credential = entry.credential;
			if (credential.type !== "oauth") continue;
			if (!matchesUsageAccount(report, credential, { allowMissingOrg: true })) continue;
			matches.push(entry.id);
		}
		return matches;
	}

	reconcileReports(reports: UsageReport[]): void {
		const reconciled = new Set<number>();
		for (const report of reports) {
			for (const credentialId of this.#findStoredCredentialIdsForUsageReport(report)) {
				if (reconciled.has(credentialId)) continue;
				reconciled.add(credentialId);
				this.reconcile(report.provider, credentialId, report);
			}
		}
	}

	/**
	 * Broker-server seam: list non-expired persisted blocks for snapshot entries.
	 */
	list(credentialIds: readonly number[]): StoredCredentialBlock[] {
		if (this.#deps.health.damaged) return [];
		const listCredentialBlocks = this.#deps.store.listCredentialBlocks?.bind(this.#deps.store);
		if (!listCredentialBlocks) return [];
		try {
			return listCredentialBlocks(credentialIds);
		} catch (err) {
			if (this.#deps.health.handle(err)) return [];
			throw err;
		}
	}

	/**
	 * Broker-server seam: persist one credential block and notify snapshot waiters.
	 */
	upsert(block: StoredCredentialBlock): void {
		this.#deps.health.assertWritable();
		const upsertCredentialBlock = this.#deps.store.upsertCredentialBlock?.bind(this.#deps.store);
		if (!upsertCredentialBlock) return;
		try {
			upsertCredentialBlock(block);
		} catch (err) {
			if (this.#deps.health.handle(err)) this.#deps.health.assertWritable();
			throw err;
		}
		this.#deps.usageCache.invalidateProviderKey(block.providerKey);
		this.#deps.pool.bump("credential-block");
	}

	/** Broker-server seam: clear exactly one persisted and local block and notify snapshot waiters. */
	delete(credentialId: number, providerKey: string, blockScope: string, invalidateUsage = true): void {
		this.#deps.health.assertWritable();
		const deleteCredentialBlock = this.#deps.store.deleteCredentialBlock?.bind(this.#deps.store);
		if (!deleteCredentialBlock) return;
		try {
			deleteCredentialBlock(credentialId, providerKey, blockScope);
			this.#deleteCredentialBackoff(scopedBackoffKey(providerKey, blockScope), credentialId);
		} catch (err) {
			if (this.#deps.health.handle(err)) this.#deps.health.assertWritable();
			throw err;
		}
		if (invalidateUsage) this.#deps.usageCache.invalidateProviderKey(providerKey);
		this.#deps.pool.bump("credential-block");
	}

	deleteAll(credentialId: number): void {
		this.#deps.health.assertWritable();
		const deleteCredentialBlocks = this.#deps.store.deleteCredentialBlocks?.bind(this.#deps.store);
		if (!deleteCredentialBlocks) return;
		try {
			deleteCredentialBlocks(credentialId);
		} catch (err) {
			if (this.#deps.health.handle(err)) this.#deps.health.assertWritable();
			throw err;
		}
		this.#deps.pool.bump("credential-block");
	}
}

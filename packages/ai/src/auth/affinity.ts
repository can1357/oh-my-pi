import { authPolicyFor, authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { logger } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { getEnvApiKey } from "../env-api-key";
import { registrationHookFor } from "../registry/hooks/registration";
import type {
	AuthCredential,
	OAuthCredential,
	SessionPinOptions,
	SessionPinTarget,
	SessionRestrictionLease,
	SessionsApi,
} from "./types";
import type { AuthCredentialStore } from "./store";
import type { CredentialPool } from "./pool";
import type { KeyOverrides } from "./cascade";
import { registrationIdentityHash, resolveCredentialIdentityKey } from "./sqlite-credential-store";

/** Prefix for persisted session-to-credential affinity. */
export const SESSION_STICKY_CACHE_PREFIX = "session:sticky:";
/** Durable registration bindings are not cache preferences and must not expire. */
export const SESSION_BINDING_CACHE_PREFIX = "session:binding:";
const SESSION_BINDING_EXPIRES_AT_SEC = Number.MAX_SAFE_INTEGER;

/** Mandatory registration binding persistence failed; this is not an OAuth failure. */
export class RegistrationBindingStorageError extends Error {
	constructor(cause: unknown) {
		super("Could not persist or read the session registration binding", { cause });
	}
}
/** Persisted sticky rows live this long past their last use. */
const SESSION_STICKY_TTL_SEC = 30 * 24 * 60 * 60;
/**
 * Same-credential re-records rewrite the persisted row at most this often. The
 * in-memory sticky stays exact; only the copy other processes resume from lags.
 */
const SESSION_STICKY_PERSIST_INTERVAL_MS = 60_000;
/**
 * In-memory pins kept per provider. Long-lived gateways mint a session id per
 * conversation; evicted sessions resume from their persisted sticky row.
 */
const SESSION_AFFINITY_MAX_SESSIONS_PER_PROVIDER = 256;

/** What this process last wrote (or read) for one persisted sticky row. */
type PersistedSticky = {
	type: AuthCredential["type"];
	credentialId: number;
	explicit: boolean;
	pinGeneration?: string;
	lastUsedAtMs: number;
};

/** A session's pinned credential (resolved index + durable row id). */
export type SessionCredential = {
	type: AuthCredential["type"];
	index: number;
	credentialId?: number;
	/** Stable registration identity, including across deletion and reconnect. */
	registrationIdentity?: string;
	lastUsedAtMs?: number;
	/** Set only by the public user-facing pin API; automatic warm affinity leaves it absent. */
	explicit?: true;
	/** Identifies one explicit pin: a new pin mints it, re-recording the pinned credential keeps it. */
	readonly pinGeneration?: string;
};

/** One installed restriction: the allowed OAuth identity keys and the lease that lifts it. */
type SessionRestriction = { readonly allowed: ReadonlySet<string>; readonly lease: SessionRestrictionLease };

/**
 * Provider → session id → installed restriction. Owned by `AuthStorage` so
 * restrictions outlive store replacement, which rebuilds every store-bound
 * module (pins included) around the same identities.
 */
export type SessionRestrictions = Map<string, Map<string, SessionRestriction>>;

/** Session → credential affinity (pins), persisted in the store cache. */
export class SessionAffinity implements SessionsApi {
	/** Tracks the last used credential per provider for a session (used for rate-limit switching). */
	#sessionLastCredential: Map<string, LRUCache<string, SessionCredential>> = new Map();
	/** Persisted sticky rows per provider, keyed by session id, so unchanged re-records skip the write. */
	#persistedSticky: Map<string, LRUCache<string, PersistedSticky>> = new Map();
	#store: AuthCredentialStore;
	#pool: CredentialPool;
	#overrides: KeyOverrides;
	#restrictions: SessionRestrictions;
	#agentDir: string | undefined;

	constructor(
		store: AuthCredentialStore,
		pool: CredentialPool,
		overrides: KeyOverrides,
		restrictions: SessionRestrictions,
		agentDir?: string,
	) {
		this.#store = store;
		this.#pool = pool;
		this.#overrides = overrides;
		this.#restrictions = restrictions;
		this.#agentDir = agentDir;
	}

	restrict(provider: string, sessionId: string, identityKeys: readonly string[]): SessionRestrictionLease {
		if (!provider || !sessionId) throw new Error("sessions.restrict requires a provider and a session id");
		const lease = Symbol("sessions.restrict");
		const sessions = this.#restrictions.get(provider) ?? new Map<string, SessionRestriction>();
		sessions.set(sessionId, { allowed: new Set(identityKeys), lease });
		this.#restrictions.set(provider, sessions);
		return lease;
	}

	unrestrict(provider: string, sessionId: string, lease: SessionRestrictionLease): void {
		const sessions = this.#restrictions.get(provider);
		if (sessions?.get(sessionId)?.lease !== lease) return;
		sessions.delete(sessionId);
		if (sessions.size === 0) this.#restrictions.delete(provider);
	}

	/** True when {@link restrict} limits `sessionId` for `provider`. */
	isRestricted(provider: string, sessionId: string | undefined): boolean {
		return (
			authPolicyFor(provider)?.noKeyFallback === true ||
			registrationHookFor(provider, this.#agentDir) !== undefined ||
			(sessionId !== undefined && this.#restrictions.get(provider)?.has(sessionId) === true)
		);
	}

	/**
	 * True when `credential` may serve `sessionId`: always for an unrestricted
	 * session, otherwise only an OAuth credential whose identity key is allowed.
	 */
	allows(provider: string, sessionId: string | undefined, credential: AuthCredential): boolean {
		const registration = registrationHookFor(provider, this.#agentDir);
		if (registration) {
			if (credential.type !== "oauth") return false;
			const pin = sessionId === undefined ? undefined : this.#lookup(provider, sessionId);
			if (pin) {
				if (
					pin.index < 0 ||
					pin.registrationIdentity === undefined ||
					!this.#matchesRegistration(provider, credential, pin.registrationIdentity)
				) {
					return false;
				}
			} else if (!registration.matchesSelected(credential)) {
				return false;
			}
		}
		const allowed = sessionId === undefined ? undefined : this.#restrictions.get(provider)?.get(sessionId)?.allowed;
		if (allowed === undefined) return true;
		if (credential.type !== "oauth") return false;
		const identityKey = resolveCredentialIdentityKey(provider, credential);
		return identityKey !== null && allowed.has(identityKey);
	}

	#readRegistrationBinding(provider: string, sessionId: string): SessionCredential | undefined {
		const live = this.#sessionLastCredential.get(provider)?.get(sessionId);
		if (live) return live;
		const raw =
			this.#bindingRead(`${SESSION_BINDING_CACHE_PREFIX}${provider}:${sessionId}`) ??
			this.#bindingRead(`${SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`);
		if (!raw) return undefined;
		try {
			return JSON.parse(raw) as SessionCredential;
		} catch (error) {
			throw new RegistrationBindingStorageError(error);
		}
	}

	registrationHash(provider: string, sessionId: string): string | undefined {
		if (!registrationHookFor(provider, this.#agentDir)) return undefined;
		// Broker-only and custom stores without strict cache support cannot
		// hold a binding for a provider absent from their credential pool.
		if (!this.#store.getCacheStrict && !this.#pool.credentials(provider).length) return undefined;
		const binding = this.#readRegistrationBinding(provider, sessionId);
		if (!binding) return undefined;
		const identity = binding.registrationIdentity;
		if (!identity) throw new RegistrationBindingStorageError("Missing registration identity");
		const hash = identity.startsWith("hash:") ? identity.slice(5) : registrationIdentityHash(provider, identity);
		if (!hash) throw new RegistrationBindingStorageError("Invalid registration identity");
		return hash;
	}

	/** Check a destination registration without changing any session binding. */
	allowsProspective(
		provider: string,
		sessionId: string | undefined,
		credential: AuthCredential,
		hash?: string,
		allowedIdentityKeys?: readonly string[],
	): boolean {
		const registration = registrationHookFor(provider, this.#agentDir);
		if (!registration) return this.allows(provider, sessionId, credential);
		if (credential.type !== "oauth") return false;
		const pin = sessionId === undefined ? undefined : this.#readRegistrationBinding(provider, sessionId);
		if (pin) {
			if (!pin.registrationIdentity || (hash !== undefined && !this.#bindingMatchesHash(provider, pin, hash))) {
				return false;
			}
			if (!this.#matchesRegistration(provider, credential, pin.registrationIdentity)) return false;
		} else if (hash !== undefined) {
			if (registrationIdentityHash(provider, credential) !== hash) return false;
		} else if (!registration.matchesSelected(credential)) {
			return false;
		}
		const allowed = sessionId === undefined ? undefined : this.#restrictions.get(provider)?.get(sessionId)?.allowed;
		if (allowed === undefined && allowedIdentityKeys === undefined) return true;
		const identityKey = resolveCredentialIdentityKey(provider, credential);
		return (
			identityKey !== null &&
			(allowed === undefined || allowed.has(identityKey)) &&
			(allowedIdentityKeys === undefined || allowedIdentityKeys.includes(identityKey))
		);
	}

	#matchesRegistration(provider: string, credential: AuthCredential, identity: string): boolean {
		return identity.startsWith("hash:")
			? registrationIdentityHash(provider, credential) === identity.slice(5)
			: resolveCredentialIdentityKey(provider, credential) === identity;
	}

	#bindingMatchesHash(provider: string, binding: SessionCredential, hash: string): boolean {
		const identity = binding.registrationIdentity;
		if (identity === undefined) return false;
		return identity.startsWith("hash:")
			? identity.slice(5) === hash
			: registrationIdentityHash(provider, identity) === hash;
	}

	#bindingRead(key: string): string | null {
		try {
			if (!this.#store.getCacheStrict) throw new Error("Strict cache reads are unavailable");
			return this.#store.getCacheStrict(key);
		} catch (error) {
			throw new RegistrationBindingStorageError(error);
		}
	}

	#bindingInsert(provider: string, sessionId: string, pin: SessionCredential): SessionCredential {
		try {
			if (!this.#store.getOrInsertCache) throw new Error("Atomic cache insertion is unavailable");
			const raw = this.#store.getOrInsertCache(
				`${SESSION_BINDING_CACHE_PREFIX}${provider}:${sessionId}`,
				JSON.stringify(pin),
				SESSION_BINDING_EXPIRES_AT_SEC,
			);
			const winner = JSON.parse(raw) as SessionCredential;
			this.#sessionLastCredential.get(provider)?.delete(sessionId);
			SessionAffinity.#sessionsFor(this.#sessionLastCredential, provider).set(sessionId, winner);
			return this.#lookup(provider, sessionId)!;
		} catch (error) {
			if (error instanceof RegistrationBindingStorageError) throw error;
			throw new RegistrationBindingStorageError(error);
		}
	}

	/** Whether the stored row at `index` may serve `sessionId` (see {@link allows}). */
	#permits(provider: string, sessionId: string, index: number): boolean {
		if (!this.isRestricted(provider, sessionId)) return true;
		const credential = this.#pool.credentials(provider)[index];
		return credential !== undefined && this.allows(provider, sessionId, credential);
	}

	permits(provider: string, sessionId: string, credentialId: number): boolean {
		if (!this.isRestricted(provider, sessionId)) return true;
		const entry = this.#pool.entries(provider).find(candidate => candidate.id === credentialId);
		return entry !== undefined && this.allows(provider, sessionId, entry.credential);
	}

	/** Bounded per-provider session map, created on first use. */
	static #sessionsFor<V>(maps: Map<string, LRUCache<string, V>>, provider: string): LRUCache<string, V> {
		let sessions = maps.get(provider);
		if (!sessions) {
			sessions = new LRUCache<string, V>({ max: SESSION_AFFINITY_MAX_SESSIONS_PER_PROVIDER });
			maps.set(provider, sessions);
		}
		return sessions;
	}

	/** Drop every pin for a provider, both in memory and in the persisted cache. */
	clearProvider(provider: string): void {
		if (registrationHookFor(provider, this.#agentDir)) return;
		this.#sessionLastCredential.delete(provider);
		this.#persistedSticky.delete(provider);
		const prefix = `${SESSION_STICKY_CACHE_PREFIX}${provider}:`;
		try {
			this.#store.deleteCachePrefix?.(prefix);
		} catch (err) {
			logger.debug("Failed to clear provider session sticky credentials from persistent store cache", { err });
		}
	}

	/** Drop only this in-memory session pin after OAuth selection falls through. */
	forget(provider: string, sessionId: string): void {
		this.#sessionLastCredential.get(provider)?.delete(sessionId);
	}

	/**
	 * Records which credential was used for a session (for rate-limit switching).
	 * `lastUsedAtMs` backdates the sticky (session-file pin restores on resume);
	 * it defaults to now for live selections. Automatic re-recording of the same
	 * durable row preserves an explicit user pin.
	 *
	 * The in-memory sticky is always exact. The persisted row is rewritten only
	 * when the credential, its type, or explicitness changes, or when the stored
	 * last-use drifts by {@link SESSION_STICKY_PERSIST_INTERVAL_MS} — per-request
	 * rewrites were pure database churn.
	 */
	record(
		provider: string,
		sessionId: string | undefined,
		type: AuthCredential["type"],
		index: number,
		lastUsedAtMs?: number,
		explicit = false,
	): void {
		if (!sessionId || !this.#permits(provider, sessionId, index)) return;
		const nowMs = lastUsedAtMs ?? Date.now();
		const credentialId = this.#pool.entries(provider)[index]?.id;
		const registrationIdentity = registrationHookFor(provider, this.#agentDir)
			? resolveCredentialIdentityKey(provider, this.#pool.credentials(provider)[index]!)
			: null;
		const sessionMap = SessionAffinity.#sessionsFor(this.#sessionLastCredential, provider);
		const previous = sessionMap.get(sessionId);
		const sameCredential =
			previous?.type === type &&
			(credentialId !== undefined ? previous.credentialId === credentialId : previous.index === index);
		const isExplicit = explicit || (sameCredential && previous?.explicit === true);
		const pinGeneration = explicit ? crypto.randomUUID() : isExplicit ? previous?.pinGeneration : undefined;
		const sessionCredential: SessionCredential = {
			type,
			index,
			credentialId,
			...(registrationIdentity === null ? {} : { registrationIdentity }),
			lastUsedAtMs: nowMs,
			...(isExplicit ? { explicit: true as const } : {}),
			...(pinGeneration === undefined ? {} : { pinGeneration }),
		};
		if (registrationHookFor(provider, this.#agentDir)) {
			if (registrationIdentity === null) throw new RegistrationBindingStorageError("Missing registration identity");
			this.#bindingInsert(provider, sessionId, sessionCredential);
			return;
		}
		sessionMap.set(sessionId, sessionCredential);

		if (credentialId === undefined) return;
		const cacheKey = `${SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`;
		const expiresAtSec = Math.floor(nowMs / 1000) + SESSION_STICKY_TTL_SEC;
		const persistedSessions = SessionAffinity.#sessionsFor(this.#persistedSticky, provider);
		const persisted = persistedSessions.get(sessionId);
		if (
			persisted &&
			persisted.type === type &&
			persisted.credentialId === credentialId &&
			persisted.explicit === isExplicit &&
			persisted.pinGeneration === pinGeneration &&
			Math.abs(nowMs - persisted.lastUsedAtMs) < SESSION_STICKY_PERSIST_INTERVAL_MS
		) {
			return;
		}
		try {
			this.#store.setCache(cacheKey, JSON.stringify(sessionCredential), expiresAtSec);
			persistedSessions.set(sessionId, {
				type,
				credentialId,
				explicit: isExplicit,
				pinGeneration,
				lastUsedAtMs: nowMs,
			});
		} catch (err) {
			persistedSessions.delete(sessionId);
			logger.debug("Failed to write session sticky credential to persistent store cache", { err });
		}
	}

	/**
	 * Records the credential an automatic selection chose, unless an explicit
	 * pin was installed after the selection read `basis` (the session's
	 * {@link get} result when it began). Selection awaits usage reports and
	 * refreshes, so a `/session pin` can land mid-flight; that pin wins.
	 */
	recordSelection(
		provider: string,
		sessionId: string | undefined,
		type: AuthCredential["type"],
		index: number,
		basis: SessionCredential | undefined,
	): void {
		if (!sessionId) return;
		const current = this.get(provider, sessionId);
		const pinnedSince =
			current !== undefined &&
			((current.explicit === true && (basis?.explicit !== true || current.pinGeneration !== basis.pinGeneration)) ||
				(registrationHookFor(provider, this.#agentDir) !== undefined &&
					current.credentialId !== basis?.credentialId));
		if (!pinnedSince) this.record(provider, sessionId, type, index);
	}

	/**
	 * Retrieves the last credential used by a session. A restricted session
	 * never sees a pin outside its allowlist — inherited, restored, or recorded
	 * before the restriction — so it re-ranks inside the allowlist instead.
	 */
	get(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		if (!sessionId) return undefined;
		const credential = this.#lookup(provider, sessionId);
		return credential && this.#permits(provider, sessionId, credential.index) ? credential : undefined;
	}

	/**
	 * `SessionsApi.sticky`: read-only display/attribution view of {@link get} —
	 * the stored credential row that most recently served the session,
	 * including API-key rows (which have no OAuth identity to attribute by).
	 *
	 * Returns `undefined` when an override would be served instead of stored
	 * rows: `KeyCascade` resolves runtime (`--api-key`) and config keys ahead
	 * of the pool, and an env key can take over once stored rows go unusable —
	 * its branch only forgets the in-memory pin, so a persisted row survives
	 * and must not be reported as the session's auth source.
	 */
	sticky(provider: string, sessionId: string | undefined): SessionCredential | undefined {
		const pin = this.get(provider, sessionId);
		if (!pin) return undefined;
		const restricted = this.isRestricted(provider, sessionId);
		if (this.#overrides.suppressesOAuth(provider, restricted)) return undefined;
		if (!restricted && getEnvApiKey(provider)) return undefined;
		return pin;
	}

	#lookup(provider: string, sessionId: string): SessionCredential | undefined {
		const live = this.#sessionLastCredential.get(provider)?.get(sessionId);
		if (live) {
			// Another process can add or drop rows mid-session and the pool is an
			// index-ordered snapshot, so re-resolve the pin through its durable row
			// id: a compacted array must not point the session at a different
			// account, and a deleted account must not hand its slot to a sibling.
			if (registrationHookFor(provider, this.#agentDir) && live.registrationIdentity === undefined) {
				live.index = -1;
				return live;
			}
			if (live.credentialId === undefined && live.registrationIdentity === undefined) return live;
			const stored = this.#pool.entries(provider);
			const actualIndex = stored.findIndex(entry =>
				live.registrationIdentity !== undefined
					? this.#matchesRegistration(provider, entry.credential, live.registrationIdentity)
					: entry.id === live.credentialId,
			);
			if (actualIndex === -1 || stored[actualIndex]?.credential.type !== live.type) {
				if (registrationHookFor(provider, this.#agentDir)) {
					live.index = -1;
					return live;
				}
				this.#sessionLastCredential.get(provider)?.delete(sessionId);
				return undefined;
			}
			live.index = actualIndex;
			live.credentialId = stored[actualIndex]?.id;
			return live;
		}
		try {
			const binding = registrationHookFor(provider, this.#agentDir) !== undefined;
			const cacheKey = `${binding ? SESSION_BINDING_CACHE_PREFIX : SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`;
			const durable = binding ? this.#bindingRead(cacheKey) : this.#store.getCache(cacheKey);
			let raw =
				durable ?? (binding ? this.#bindingRead(`${SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`) : null);
			if (raw) {
				// A concurrent first writer wins over the legacy row.
				if (binding && !durable) {
					if (!this.#store.getOrInsertCache) throw new Error("Atomic cache insertion is unavailable");
					raw = this.#store.getOrInsertCache(cacheKey, raw, SESSION_BINDING_EXPIRES_AT_SEC);
				}
				const val = JSON.parse(raw) as SessionCredential;
				if (binding && val.registrationIdentity === undefined) {
					val.index = -1;
					SessionAffinity.#sessionsFor(this.#sessionLastCredential, provider).set(sessionId, val);
					return val;
				}

				if (val.credentialId !== undefined || val.registrationIdentity !== undefined) {
					const stored = this.#pool.entries(provider);
					const actualIndex = stored.findIndex(entry =>
						val.registrationIdentity !== undefined
							? this.#matchesRegistration(provider, entry.credential, val.registrationIdentity)
							: entry.id === val.credentialId,
					);
					if (actualIndex === -1 || stored[actualIndex]?.credential.type !== val.type) {
						if (binding) {
							val.index = -1;
							SessionAffinity.#sessionsFor(this.#sessionLastCredential, provider).set(sessionId, val);
							return val;
						}
						this.#persistedSticky.get(provider)?.delete(sessionId);
						this.#store.setCache(cacheKey, "", 0);
						return undefined;
					}
					val.index = actualIndex;
					val.credentialId = stored[actualIndex]?.id;
				} else {
					// Fallback: drop unsafe index-only cache rows to prevent wrong-account routing
					this.#persistedSticky.get(provider)?.delete(sessionId);
					this.#store.setCache(cacheKey, "", 0);
					return undefined;
				}

				const sessionVal: SessionCredential = {
					type: val.type,
					index: val.index,
					credentialId: val.credentialId,
					...(val.registrationIdentity === undefined ? {} : { registrationIdentity: val.registrationIdentity }),
					lastUsedAtMs: val.lastUsedAtMs,
					...(val.explicit === true ? { explicit: true } : {}),
					...(val.pinGeneration === undefined ? {} : { pinGeneration: val.pinGeneration }),
				};
				if (val.credentialId !== undefined && typeof val.lastUsedAtMs === "number") {
					SessionAffinity.#sessionsFor(this.#persistedSticky, provider).set(sessionId, {
						type: val.type,
						credentialId: val.credentialId,
						explicit: val.explicit === true,
						pinGeneration: val.pinGeneration,
						lastUsedAtMs: val.lastUsedAtMs,
					});
				}
				SessionAffinity.#sessionsFor(this.#sessionLastCredential, provider).set(sessionId, sessionVal);
				return sessionVal;
			}
		} catch (err) {
			if (registrationHookFor(provider, this.#agentDir)) {
				if (err instanceof RegistrationBindingStorageError) throw err;
				throw new RegistrationBindingStorageError(err);
			}
			logger.debug("Failed to read session sticky credential from persistent store cache", { err });
		}
		return undefined;
	}

	/** Clears the last credential used by a session for a provider. */
	clear(provider: string, sessionId: string | undefined): void {
		if (!sessionId) return;
		// Registration identity is a mandatory conversation binding, not a
		// sticky preference that retry or credential invalidation may discard.
		if (registrationHookFor(provider, this.#agentDir)) return;
		const sessionMap = this.#sessionLastCredential.get(provider);
		if (sessionMap) {
			sessionMap.delete(sessionId);
			if (sessionMap.size === 0) {
				this.#sessionLastCredential.delete(provider);
			}
		}
		const cacheKey = `${SESSION_STICKY_CACHE_PREFIX}${provider}:${sessionId}`;
		this.#persistedSticky.get(provider)?.delete(sessionId);
		try {
			this.#store.setCache(cacheKey, "", 0);
		} catch (err) {
			logger.debug("Failed to clear session sticky credential from persistent store cache", { err });
		}
	}

	activeOAuth(provider: string, sessionId?: string): OAuthCredential | undefined {
		const allCredentials = this.#pool.credentials(provider);
		const oauthCredentials = allCredentials.filter(
			(c): c is OAuthCredential => c.type === "oauth" && this.allows(provider, sessionId, c),
		);
		if (oauthCredentials.length === 0) return undefined;

		// Runtime / config overrides bypass OAuth account_uuid attribution — the
		// caller is authenticating with an explicit key, not the broker's OAuth.
		// A restricted session skips a runtime key, and a config key fails it
		// closed (see `KeyCascade.get`).
		const restricted = this.isRestricted(provider, sessionId);
		if (this.#overrides.suppressesOAuth(provider, restricted)) return undefined;

		// Prefer the session-sticky credential when available.
		const sessionPref = this.get(provider, sessionId);
		// If the session has been routed to a stored API key, do not inject OAuth account_uuid.
		if (sessionPref !== undefined && sessionPref.type !== "oauth") return undefined;

		// When no session-sticky credential is recorded yet (first call before any getApiKey,
		// or all stored credentials are unavailable), the request falls through to the env-key
		// path in getApiKey(), which is not OAuth-authenticated, so account_uuid injection
		// would misattribute traffic. Only apply this guard when sessionPref is absent; a
		// recorded OAuth sticky (sessionPref.type === "oauth") must NOT be blocked even if an
		// env key also happens to exist.
		if (!restricted && !sessionPref && getEnvApiKey(provider)) return undefined;
		// Resolve the sticky index against the full credential list — the index is
		// recorded against the unfiltered provider array (by record /
		// CredentialSelector.tryOAuth), not the OAuth-only subset, so dereferencing it into the
		// filtered array would be off-by-N when any non-OAuth credential precedes the
		// OAuth ones (e.g. [api_key, oauth_A, oauth_B] stored order).
		const stickyCredential = sessionPref?.type === "oauth" ? allCredentials[sessionPref.index] : undefined;
		return stickyCredential?.type === "oauth" ? stickyCredential : oauthCredentials[0];
	}

	/**
	 * Pin one stored OAuth account as this session's preferred credential.
	 *
	 * The durable credential id keeps the pin stable across credential refreshes,
	 * storage reordering, and process restarts. By default this is an explicit
	 * user pin: ranking and account reserve never evict it; hard unavailability
	 * and auth retry may still route around it.
	 *
	 * `options.restoredAtMs` instead restores an automatic affinity recorded by a
	 * persisted session, backdated to its last use, so it keeps the provider's
	 * warm-window semantics: a resume inside the prompt-cache TTL reuses the
	 * account, a stale resume re-ranks.
	 */
	pin(provider: string, sessionId: string, credential: SessionPinTarget, options?: SessionPinOptions): boolean {
		if (typeof credential !== "number") {
			return this.#restoreRegistration(provider, sessionId, credential.registrationHash, credential.restoredAtMs);
		}
		if (!sessionId || this.#overrides.suppressesOAuth(provider, this.isRestricted(provider, sessionId))) {
			return false;
		}
		const stored = this.#pool.entries(provider);
		const index = stored.findIndex(entry => entry.id === credential);
		const target = stored[index];
		if (target?.credential.type !== "oauth" || !this.allows(provider, sessionId, target.credential)) return false;
		const restoredAtMs = options?.restoredAtMs;
		this.record(provider, sessionId, "oauth", index, restoredAtMs, restoredAtMs === undefined);
		return this.allows(provider, sessionId, target.credential);
	}

	#restoreRegistration(provider: string, sessionId: string, hash: string, restoredAtMs: number): boolean {
		if (!sessionId || !registrationHookFor(provider, this.#agentDir)) return false;
		const existing = this.#lookup(provider, sessionId);
		if (existing) return this.#bindingMatchesHash(provider, existing, hash);
		const identity = `hash:${hash}`;
		const entries = this.#pool.entries(provider);
		const index = entries.findIndex(entry => this.#matchesRegistration(provider, entry.credential, identity));
		const target = entries[index];
		const pin: SessionCredential = {
			type: "oauth",
			index,
			credentialId: target?.id,
			registrationIdentity: identity,
			lastUsedAtMs: restoredAtMs,
		};
		const winner = this.#bindingInsert(provider, sessionId, pin);
		return this.#bindingMatchesHash(provider, winner, hash);
	}

	/**
	 * Copy stored credential affinities from one live session to another.
	 *
	 * The target receives its own sticky entries, so request resolution, usage
	 * blocking, credential rotation, metadata, and persisted pins all continue
	 * through the target session id without retaining a live dependency on the
	 * source session. `include` limits the copy to the providers it accepts,
	 * given whether the source's affinity is an explicit user pin.
	 */
	inherit(
		sourceSessionId: string,
		targetSessionId: string,
		include?: (provider: string, explicit: boolean) => boolean,
	): number {
		if (!sourceSessionId || !targetSessionId || sourceSessionId === targetSessionId) return 0;
		let inherited = 0;
		const providers = new Set([
			...this.#pool.providers(),
			// A store without strict binding support cannot have bound sessions
			// for providers absent from its pool.
			...(this.#store.getCacheStrict
				? authProviders()
						.filter(policy => policy.registrationHook)
						.map(policy => policy.id)
				: []),
		]);
		for (const provider of providers) {
			const binding = registrationHookFor(provider, this.#agentDir) !== undefined;
			const credential = binding ? this.#lookup(provider, sourceSessionId) : this.get(provider, sourceSessionId);
			if (!credential) continue;
			if (include && !include(provider, credential.explicit === true)) continue;
			if (binding) {
				// An already-bound child cannot be silently substituted. Copy even
				// an unavailable parent identity so it remains unavailable there.
				if (this.#lookup(provider, targetSessionId)) continue;
				const winner = this.#bindingInsert(provider, targetSessionId, { ...credential });
				if (winner.registrationIdentity === credential.registrationIdentity) inherited += 1;
				continue;
			}
			if (!this.#permits(provider, targetSessionId, credential.index)) continue;
			this.record(
				provider,
				targetSessionId,
				credential.type,
				credential.index,
				credential.lastUsedAtMs,
				credential.explicit === true,
			);
			inherited += 1;
		}
		return inherited;
	}

	/**
	 * Release a session's sticky credential so its next `KeyCascade.get` call
	 * re-runs native pool ranking. This never blocks or penalizes the released
	 * account; usage-aware routing uses it when another sibling has more
	 * headroom, before considering a model/provider fallback.
	 */
	release(provider: string, sessionId: string): boolean {
		if (registrationHookFor(provider, this.#agentDir)) return false;
		if (!this.get(provider, sessionId)) return false;
		this.clear(provider, sessionId);
		return true;
	}
}

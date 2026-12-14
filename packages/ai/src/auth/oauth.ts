import { providerAccessOff } from "@oh-my-pi/pi-catalog/compat/auth";
import { untilAborted } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { getProviderDefinition, PASTE_CODE_LOGIN_PROVIDERS } from "../registry";
import { assertProviderEnabled, getOAuthProvider, loginRiskWarning } from "../registry/oauth";
import { registrationHookFor, type RegistrationHook } from "../registry/hooks/registration";
import type { OAuthProviderId } from "../registry/oauth/types";
import { type CredentialBlocks, providerTypeKey } from "./blocks";
import type { SessionAffinity } from "./affinity";
import type { KeyOverrides } from "./cascade";
import type { AccountPolicies } from "./policy";
import type { CredentialPool } from "./pool";
import type { OAuthRefresher } from "./refresh";
import type { CredentialSelector } from "./select";
import { registrationIdentityHash, resolveCredentialIdentityKey } from "./sqlite-credential-store";
import type {
	AuthAccountPolicy,
	AuthApiKeyOptions,
	AuthCredentialSnapshotEntry,
	OAuthAccess,
	OAuthAccessResolution,
	OAuthAccountIdentity,
	OAuthAccountSummary,
	OAuthApi,
	OAuthCredential,
	OAuthLoginController,
	OAuthLoginIdentity,
	OAuthRefreshByIdOptions,
	OAuthSignOutOptions,
	OAuthSignOutResult,
	StoredOAuthRefreshOptions,
	StoredOAuthRefreshResult,
} from "./types";

type StoredOAuthSelection = {
	credentialId: number;
	credential: OAuthCredential;
	index: number;
};

/** Dependencies used by the OAuth account operations. */
export interface OAuthAccountsDeps {
	agentDir?: string;
	pool: CredentialPool;
	blocks: CredentialBlocks;
	overrides: KeyOverrides;
	policies: AccountPolicies;
	selector: CredentialSelector;
	affinity: SessionAffinity;
	refresher: OAuthRefresher;
}

/** OAuth login, per-account access resolution, and account listings. */
export class OAuthAccounts implements OAuthApi {
	#deps: OAuthAccountsDeps;

	constructor(deps: OAuthAccountsDeps) {
		this.#deps = deps;
	}

	/**
	 * Login to an OAuth provider. Resolves with the stored credential's
	 * identity slice (or `undefined` when nothing was stored) so callers can
	 * surface which account — and for Anthropic, which organization — the
	 * login registered.
	 */
	async login(provider: OAuthProviderId, ctrl: OAuthLoginController): Promise<OAuthLoginIdentity | undefined> {
		const registration = registrationHookFor(provider, this.#deps.agentDir);
		// Fixed-redirect paste-only flows need an input prompt even when the caller
		// supplies none. A registration flow can complete in the browser, so only
		// offer manual input when the caller explicitly provides it.
		const manualCodeInput =
			!registration && PASTE_CODE_LOGIN_PROVIDERS.has(provider)
				? (signal?: AbortSignal) =>
						untilAborted(signal, () =>
							ctrl.onPrompt({
								message: "Paste the authorization code (or full redirect URL):",
							}),
						)
				: undefined;
		// Built-in registry first, then runtime-registered extension providers.
		const def = getProviderDefinition(provider) ?? getOAuthProvider(provider);
		if (!def?.login) {
			throw new AIError.ConfigurationError(`Unknown OAuth provider: ${provider}`);
		}
		assertProviderEnabled(provider);
		const warning = loginRiskWarning(provider);
		if (warning !== undefined) {
			// No answer but an explicit "yes" starts a login the provider's own terms put at risk.
			const answer = await untilAborted(ctrl.signal, () =>
				ctrl.onPrompt({
					message: `⚠ ${def.name}: use at your own risk\n\n${warning}\n\nType "yes" to accept the risk and continue`,
					placeholder: "yes",
					riskAcknowledgement: true,
				}),
			);
			if (answer.trim().toLowerCase() !== "yes") throw new AIError.LoginCancelledError();
		}
		if (registration) await this.#deps.pool.adoptExternalChanges();
		const callbacks: OAuthLoginController = {
			onAuth: ctrl.onAuth,
			onProgress: ctrl.onProgress,
			onPrompt: ctrl.onPrompt,
			onManualCodeInput: ctrl.onManualCodeInput ?? manualCodeInput,
			onBrowserSession: ctrl.onBrowserSession,
			signal: ctrl.signal,
			fetch: ctrl.fetch,
		};
		const loginCallbacks = registration
			? registration.loginController(
					callbacks,
					this.#getStoredOAuthSelections(provider).map(selection => selection.credential),
				)
			: callbacks;
		const result = await def.login(loginCallbacks);
		if (typeof result === "string") {
			// Some flows (e.g. ollama) return "" to signal that no key was entered.
			if (!result) {
				return undefined;
			}
			// `store-as` routes API-key logins too, not only OAuth credentials.
			await this.#deps.pool.storeLoginApiKey(def.storeCredentialsAs ?? provider, result);
			return { type: "api_key" };
		}
		// Stamp the interactive-login instant: providers with an absolute grant
		// lifetime (Anthropic) need it to surface re-login deadlines, and token
		// refreshes only ever merge over this credential without clearing it.
		const newCredential: OAuthCredential = {
			type: "oauth",
			...result,
			authorizedAt: Date.now(),
		};
		// Use pool.upsertOAuth to upsert the new credential.
		// Any legacy api_key rows from older versions will be cleaned up so they do not
		// shadow the new OAuth row, while preserving other active OAuth credentials.
		const storedAs = def.storeCredentialsAs ?? provider;
		const storedRegistration = registrationHookFor(storedAs, this.#deps.agentDir);
		const credentialId = storedRegistration
			? await storedRegistration.mutate(async () => {
					if (ctrl.signal?.aborted) throw new AIError.LoginCancelledError();
					const id = await this.#deps.pool.upsertOAuth(storedAs, newCredential);
					if (id === undefined) throw new AIError.ConfigurationError(`${storedAs} session could not be saved.`);
					await storedRegistration.select(newCredential);
					this.#deps.pool.bump("registration-selection");
					return id;
				})
			: await this.#deps.pool.upsertOAuth(storedAs, newCredential);
		// Re-login is the recovery path once the account's entitlement changed:
		// verdicts against the old authorization must not outlive it.
		if (credentialId !== undefined) this.#deps.blocks.clearForLogin(storedAs, credentialId);
		return {
			type: "oauth",
			...(providerAccessOff(storedAs, newCredential.scope) ? { accessOff: true } : {}),
			email: newCredential.email,
			accountId: newCredential.accountId,
			orgId: newCredential.orgId,
			orgName: newCredential.orgName,
		};
	}

	/**
	 * Resolve the OAuth credential for `provider`, refreshing through the same
	 * pipeline as API-key resolution but returning the refreshed
	 * {@link OAuthAccess} (raw access token + identity metadata) instead of
	 * the API-key bytes.
	 *
	 * Use this when the caller needs to inject identity headers alongside the
	 * bearer (Codex `chatgpt-account-id`, Google `project`, GitHub
	 * `enterpriseUrl`). For pure "give me the bytes for `Authorization`"
	 * scenarios, prefer API-key resolution.
	 *
	 * Returns `undefined` when no usable OAuth credential is available
	 * (none stored, or every one definitively failed to refresh) or
	 * runtime/config overrides have replaced OAuth with an explicit API key.
	 * Rejects with {@link AIError.OAuthRefreshUnavailableError} (transient,
	 * retryable) when a retryable refresh failure left no usable credential.
	 */
	async signOut(
		provider: string,
		credentialId: number,
		options: OAuthSignOutOptions = {},
	): Promise<OAuthSignOutResult> {
		const registration = registrationHookFor(provider, this.#deps.agentDir);
		if (registration) return this.#signOutRegistration(provider, credentialId, options, registration);
		const credential = this.#deps.pool.entries(provider).find(entry => entry.id === credentialId)?.credential;
		if (!credential) return { removed: false };
		const signOut = getProviderDefinition(provider)?.signOut;
		let signOutError: string | undefined;
		if (signOut && credential.type === "oauth") {
			try {
				await signOut(credential, { signal: options.signal });
			} catch (error) {
				signOutError = error instanceof Error ? error.message : String(error);
			}
		}
		const removed = await this.#deps.pool.removeById(provider, credentialId);
		return signOutError === undefined ? { removed } : { removed, signOutError };
	}

	async #signOutRegistration(
		provider: string,
		credentialId: number,
		options: OAuthSignOutOptions,
		registration: RegistrationHook,
	): Promise<OAuthSignOutResult> {
		let signOutError: string | undefined;
		const credential = await registration.mutate(async () => {
			const current = await this.#deps.refresher.removeLocalGrant(provider, credentialId, options.signal);
			if (!current) return undefined;
			if (current.type === "oauth") {
				try {
					await registration.clear(current);
				} catch {
					signOutError = "The selected registration could not be cleared.";
				}
			}
			return current;
		});
		if (!credential) return { removed: false };

		// A reconnect can now save and select its own grant while the old grant is revoked.
		if (credential.type === "oauth") {
			try {
				await getProviderDefinition(provider)?.signOut?.(credential, { signal: options.signal });
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				signOutError = signOutError ? `${signOutError} ${detail}` : detail;
			}
		}
		return signOutError === undefined ? { removed: true } : { removed: true, signOutError };
	}

	async access(provider: string, sessionId?: string, options?: AuthApiKeyOptions): Promise<OAuthAccess | undefined> {
		// Runtime / config overrides intentionally short-circuit OAuth: when the
		// user has pinned an API key, they expect the OAuth identity to be
		// suppressed (same contract as account identity lookup). A session
		// restricted to an account pool never uses a runtime key.
		if (this.#deps.overrides.suppressesOAuth(provider, this.#deps.affinity.isRestricted(provider, sessionId))) {
			return undefined;
		}
		const resolved = await this.#deps.selector.resolveOAuth(provider, sessionId, options);
		if (!resolved) return undefined;
		const { credential, credentialId } = resolved;
		return {
			accessToken: credential.access,
			credentialId,
			accountId: credential.accountId,
			email: credential.email,
			projectId: credential.projectId,
			enterpriseUrl: credential.enterpriseUrl,
			apiEndpoint: credential.apiEndpoint,
			orgId: credential.orgId,
			orgName: credential.orgName,
			region: credential.region,
			inferenceRegion: credential.inferenceRegion,
		};
	}

	/** Stored OAuth credentials for `provider` in stable order, paired with their full-list index and row id. */
	#getStoredOAuthSelections(provider: string): StoredOAuthSelection[] {
		return this.#deps.pool
			.entries(provider)
			.map((entry, index) => ({
				credentialId: entry.id,
				credential: entry.credential,
				index,
			}))
			.filter((entry): entry is StoredOAuthSelection => entry.credential.type === "oauth");
	}

	/** Refresh one stored OAuth selection and shape it as an {@link OAuthAccessResolution}. */
	async #resolveStoredOAuthAccess(
		provider: string,
		selection: StoredOAuthSelection,
		providerKey: string,
		options: AuthApiKeyOptions | undefined,
	): Promise<OAuthAccessResolution> {
		try {
			// tryOAuth refreshes only expired tokens; it resyncs this row from the store after a forced re-mint.
			let index = selection.index;
			if (registrationHookFor(provider) && !this.#deps.affinity.allows(provider, undefined, selection.credential))
				throw new Error("The selected registration is no longer available.");
			if (options?.forceRefresh) {
				await this.refresh(selection.credentialId, options.signal, {
					reuseRecentMint: options.refreshReason === "auth-recovery",
					reason: options.refreshReason,
					rejectedAccess: options.rejectedAccessToken,
				});
				// The refresh re-lists rows, so a concurrently removed row can shift this one's position.
				index = this.#deps.pool.entries(provider).findIndex(entry => entry.id === selection.credentialId);
				if (index === -1) throw new Error(`OAuth credential ${selection.credentialId} was removed during refresh`);
			}
			const resolved = await this.#deps.selector.tryOAuth(
				provider,
				{ credential: selection.credential, index },
				providerKey,
				undefined,
				options,
				{
					checkUsage: false,
					allowBlocked: true,
					allowFallback: false,
					exactCredentialId: selection.credentialId,
					exactIdentity: resolveCredentialIdentityKey(provider, selection.credential) ?? undefined,
				},
			);
			if (!resolved) {
				return {
					ok: false,
					credentialId: selection.credentialId,
					accountId: selection.credential.accountId,
					email: selection.credential.email,
					projectId: selection.credential.projectId,
					enterpriseUrl: selection.credential.enterpriseUrl,
					orgId: selection.credential.orgId,
					orgName: selection.credential.orgName,
					error: "OAuth access unavailable",
				};
			}
			const { credential, apiKey } = resolved;
			return {
				ok: true,
				credentialId: selection.credentialId,
				accessToken: credential.access,
				apiKey,
				accountId: credential.accountId,
				email: credential.email,
				projectId: credential.projectId,
				enterpriseUrl: credential.enterpriseUrl,
				orgId: credential.orgId,
				orgName: credential.orgName,
				region: credential.region,
				inferenceRegion: credential.inferenceRegion,
			};
		} catch (error) {
			return {
				ok: false,
				credentialId: selection.credentialId,
				accountId: selection.credential.accountId,
				email: selection.credential.email,
				projectId: selection.credential.projectId,
				enterpriseUrl: selection.credential.enterpriseUrl,
				orgId: selection.credential.orgId,
				orgName: selection.credential.orgName,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	/**
	 * Read-only list of stored OAuth accounts for `provider` in stable storage
	 * order, WITHOUT refreshing any token. The array position (0-based) is the
	 * selector displayed by a "pick the Nth account" UI as `position + 1`.
	 *
	 * When `sessionId` is supplied, the session-sticky OAuth credential is marked
	 * `active`. No account is active before that session has resolved or pinned a
	 * credential.
	 */
	accounts(provider: string, sessionId?: string): OAuthAccountSummary[] {
		if (this.#deps.overrides.suppressesOAuth(provider, this.#deps.affinity.isRestricted(provider, sessionId))) {
			return [];
		}
		const sessionCredential = this.#deps.affinity.get(provider, sessionId);
		const activeCredentialId =
			sessionCredential?.type === "oauth"
				? this.#deps.pool.entries(provider)[sessionCredential.index]?.id
				: undefined;
		const activeLastUsedAtMs = activeCredentialId !== undefined ? sessionCredential?.lastUsedAtMs : undefined;
		const selectedRegistration = registrationHookFor(provider) !== undefined;
		return this.#getStoredOAuthSelections(provider).map((selection, position) => {
			const pinned = selection.credentialId === activeCredentialId;
			const active = selectedRegistration
				? this.#deps.affinity.allows(provider, sessionId, selection.credential)
				: pinned;
			return {
				...(selectedRegistration ? { pinned } : {}),
				position,
				credentialId: selection.credentialId,
				accountId: selection.credential.accountId,
				email: selection.credential.email,
				projectId: selection.credential.projectId,
				enterpriseUrl: selection.credential.enterpriseUrl,
				orgId: selection.credential.orgId,
				orgName: selection.credential.orgName,
				active,
				...(active && activeLastUsedAtMs !== undefined ? { lastUsedAtMs: activeLastUsedAtMs } : {}),
			};
		});
	}

	/**
	 * Resolve every stored OAuth credential for `provider` independently.
	 *
	 * Refreshes credentials through the same broker/local path as
	 * {@link OAuthAccounts.access}, but does not rank, round-robin, or
	 * stop after the first usable account. Intended for diagnostics that must
	 * exercise each stored account exactly once.
	 * Selected-registration providers resolve the profile's current registration.
	 */
	async accessAll(provider: string, options?: AuthApiKeyOptions): Promise<OAuthAccessResolution[]> {
		if (this.#deps.overrides.suppressesOAuth(provider, this.#deps.affinity.isRestricted(provider, undefined))) {
			return [];
		}
		const registration = registrationHookFor(provider, this.#deps.agentDir);
		if (registration) await this.#deps.pool.adoptExternalChanges();
		const selections = this.#getStoredOAuthSelections(provider);
		const allowed = registration
			? selections.filter(selection => this.#deps.affinity.allows(provider, undefined, selection.credential))
			: selections;
		const providerKey = providerTypeKey(provider, "oauth");
		return Promise.all(
			allowed.map(selection => this.#resolveStoredOAuthAccess(provider, selection, providerKey, options)),
		);
	}

	/**
	 * Resolve one stored OAuth credential by its durable storage row id.
	 *
	 * Unlike the normal session resolver, this method never ranks, rotates, or
	 * falls back to sibling credentials. A generic forced refresh re-mints only the
	 * requested row; with `refreshReason: "auth-recovery"` it may instead reuse a
	 * still-usable recent mint of that row. Either way exact-account affinity holds
	 * for operations whose provenance and policy boundary are tied to one workspace.
	 *
	 * Returns `undefined` when the row does not exist for `provider` or an
	 * explicit API-key override suppresses OAuth.
	 */
	async accessById(
		provider: string,
		credentialId: number,
		options?: AuthApiKeyOptions,
	): Promise<OAuthAccessResolution | undefined> {
		if (this.#deps.overrides.suppressesOAuth(provider, this.#deps.affinity.isRestricted(provider, undefined))) {
			return undefined;
		}
		if (registrationHookFor(provider)) await this.#deps.pool.adoptExternalChanges();
		const selection = this.#getStoredOAuthSelections(provider).find(
			candidate => candidate.credentialId === credentialId,
		);
		if (
			!selection ||
			(registrationHookFor(provider) && !this.#deps.affinity.allows(provider, undefined, selection.credential))
		) {
			return undefined;
		}
		const providerKey = providerTypeKey(provider, "oauth");
		return this.#resolveStoredOAuthAccess(provider, selection, providerKey, options);
	}

	/**
	 * Get the OAuth account identity for a provider, preferring the credential that
	 * is session-sticky for `sessionId`. This is a read-only lookup for display and
	 * metadata paths; it does not refresh tokens, rank usage, or advance selection.
	 */
	identity(provider: string, sessionId?: string): OAuthAccountIdentity | undefined {
		const preferred = this.#deps.affinity.activeOAuth(provider, sessionId);
		if (!preferred) return undefined;
		const identity: OAuthAccountIdentity = {};
		const registrationHash = registrationIdentityHash(provider, preferred);
		if (registrationHash) identity.registrationHash = registrationHash;
		if (typeof preferred.accountId === "string" && preferred.accountId.length > 0) {
			identity.accountId = preferred.accountId;
		}
		if (typeof preferred.email === "string" && preferred.email.length > 0) {
			identity.email = preferred.email;
		}
		if (typeof preferred.projectId === "string" && preferred.projectId.length > 0) {
			identity.projectId = preferred.projectId;
		}
		if (typeof preferred.orgId === "string" && preferred.orgId.length > 0) {
			identity.orgId = preferred.orgId;
		}
		if (typeof preferred.orgName === "string" && preferred.orgName.length > 0) {
			identity.orgName = preferred.orgName;
		}
		if (
			!identity.accountId &&
			!identity.email &&
			!identity.projectId &&
			!identity.orgId &&
			!identity.registrationHash
		)
			return undefined;
		return identity;
	}

	/**
	 * Return the configured account policy matching an OAuth identity.
	 *
	 * This is a read-only diagnostics surface: it performs the same conjunctive
	 * selector match as routing and never refreshes, ranks, or mutates credentials.
	 */
	policy(provider: string, identity: OAuthAccountIdentity): AuthAccountPolicy | undefined {
		return this.#deps.policies.find(provider, identity);
	}

	/** Force-refresh one stored credential by its durable row id. */
	refresh(id: number, signal?: AbortSignal, options?: OAuthRefreshByIdOptions): Promise<AuthCredentialSnapshotEntry> {
		return this.#deps.refresher.refreshById(id, signal, options);
	}

	/** Refresh one stored OAuth credential through the durable ownership path. */
	refreshStored<T extends OAuthCredential = OAuthCredential>(
		provider: string,
		options: StoredOAuthRefreshOptions<T>,
	): Promise<StoredOAuthRefreshResult<T>> {
		return this.#deps.refresher.refreshStored(provider, options);
	}
}

import { providerAccountBoundAuthDenial } from "@oh-my-pi/pi-catalog/compat/auth";
import { extractHttpStatusFromError } from "@oh-my-pi/pi-utils";
import type {
	CredentialRotation,
	LimitsApi,
	OAuthAccess,
	OAuthApi,
	OAuthRefreshReason,
	OAuthRequestIdentity,
} from "./auth/types";
import type { ServiceTier } from "./types";
import * as AIError from "./error";
import { isAuthRetryableError, isInvalidatedOAuthTokenError, isRevokedOAuthBearerError } from "./error/auth-classify";
import { isAccountPolicyError, isUsageLimit } from "./error/flags";
import { isConcurrencyCapExclusion, isUsageLimitOutcome } from "./error/rate-limit";

/**
 * Context passed to an {@link ApiKeyResolver} on each resolution attempt.
 *
 * The `error`/`lastChance` pair preserves the legacy a/b/c resolver contract
 * shared by streaming ({@link streamSimple}) and non-streaming ({@link withAuth})
 * drivers:
 * - `error === undefined` → **initial resolve** (no force-refresh; cheap, may
 *   return a locally-cached not-yet-expired token).
 * - `error !== undefined && !lastChance` → **step (b): refresh the SAME
 *   account** (force a token re-mint / await an in-flight broker refresh).
 * - `error !== undefined && lastChance` → **step (c): switch account**
 *   (invalidate/usage-limit the current credential and rotate to a sibling).
 *
 * Current drivers give an ordinary 401/auth failure one step (b) before
 * repeating step (c) through distinct siblings. Account-scoped policy denials,
 * 403s, and usage-limit failures skip refresh. Rotation stops when the resolver
 * returns `undefined`, cycles, or hits {@link AUTH_RETRY_MAX_ATTEMPTS}.
 */
export interface ApiKeyResolveContext {
	/** True when the resolver should rotate to a sibling credential. */
	lastChance: boolean;
	/** The auth error that triggered this re-resolution, or `undefined` on the initial resolve. */
	error: unknown;
	/** Bearer used by the failed attempt, when the caller can expose it. */
	previousKey?: string;
	/**
	 * Account-bound recovery only: refresh exactly this stored OAuth row
	 * (the one whose bearer failed), never a sibling credential.
	 */
	exactCredentialId?: number;
	/** OAuth access token the provider rejected, for exact-row recovery. */
	rejectedAccessToken?: string;
	/** Caller cancel signal, threaded into any credential refresh / rotation work. */
	signal?: AbortSignal;
	/**
	 * Service tier the request will ask for, so resolution can prefer a
	 * credential that offers it. Stamped by {@link withRequestServiceTier}.
	 */
	serviceTier?: ServiceTier;
}

/**
 * Resolves the API key to send for a request, retried through the a/b/c policy
 * described on {@link ApiKeyResolveContext}.
 */
export interface ResolvedApiKey {
	apiKey: string;
	/** Durable row id of the credential that supplied this bearer, when known. */
	credentialId?: number;
	/**
	 * The OAuth access token behind this bearer, when the bearer came from a
	 * stored OAuth credential. A provider whose API key wraps the token in a
	 * structured document makes the two differ, so a 401 recovery names this
	 * one as the token the provider rejected.
	 */
	oauthAccess?: string;
	/**
	 * Resolved after `LimitsApi.rotate` slept out a sibling's short block
	 * (`afterSiblingWait`): the driver accepts this bearer even if the request
	 * already sent it before that block.
	 */
	afterSiblingWait?: boolean;
	/** Non-secret request scope belonging to this bearer, replaced on account rotation. */
	oauthIdentity?: OAuthRequestIdentity;
	/**
	 * The request's {@link ApiKeyResolveContext.serviceTier} is known not to be
	 * offered by this credential (not entitled, or refused it recently), and no
	 * credential that offers it was available. The driver sends the request
	 * without the tier instead of provoking a rejection.
	 */
	serviceTierUnavailable?: boolean;
}

export type ApiKeyResolution = string | ResolvedApiKey | undefined;

export type ApiKeyResolver = (ctx: ApiKeyResolveContext) => Promise<ApiKeyResolution> | ApiKeyResolution;

/**
 * Stamp `serviceTier` on every resolve of `key`, so the credential a request
 * gets is chosen for the tier it will ask for. Static keys and tierless
 * requests pass through untouched.
 */
export function withRequestServiceTier<K extends ApiKey | undefined>(key: K, serviceTier: ServiceTier | undefined): K;
export function withRequestServiceTier(
	key: ApiKey | undefined,
	serviceTier: ServiceTier | undefined,
): ApiKey | undefined {
	if (!isApiKeyResolver(key) || serviceTier === undefined) return key;
	return ctx => key({ ...ctx, serviceTier });
}

/** Tag on an assistant message's `disabledFeatures` when the serving credential did not offer the requested service tier. */
export const SERVICE_TIER_UNAVAILABLE_FEATURE = "service-tier";

/** Extract the bearer while preserving optional credential provenance for streaming callers. */
export function resolvedApiKeyBearer(resolved: ApiKeyResolution): string | undefined {
	return (typeof resolved === "string" ? resolved : resolved?.apiKey) || undefined;
}

/**
 * Step (c) after {@link LimitsApi.rotate}: re-resolve the session credential,
 * or return `undefined` when quota exhaustion found no sibling, so the outer
 * retry layer honours the recorded backoff instead of resending a blocked
 * fallback. Other declines re-resolve: a peer may have refreshed the failed
 * bearer. A resolution after a sibling-unblock wait is marked so the retry
 * driver may resend a bearer it already tried. Shared by every rotating
 * resolver (`KeyCascade.resolver`, the auth gateway, coding-agent
 * `createApiKeyResolver`).
 */
export function resolveAfterRotation(
	rotation: CredentialRotation,
	error: unknown,
	resolve: () => Promise<ResolvedApiKey | undefined>,
): Promise<ResolvedApiKey | undefined>;
export function resolveAfterRotation(
	rotation: CredentialRotation,
	error: unknown,
	resolve: () => Promise<ApiKeyResolution>,
): Promise<ApiKeyResolution>;
export async function resolveAfterRotation(
	rotation: CredentialRotation,
	error: unknown,
	resolve: () => Promise<ApiKeyResolution>,
): Promise<ApiKeyResolution> {
	if (!rotation.switched) {
		const message = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
		if (isUsageLimit(error) || isUsageLimitOutcome(AIError.status(error), message)) return undefined;
	}
	const resolved = await resolve();
	const apiKey = resolvedApiKeyBearer(resolved);
	if (!rotation.afterSiblingWait || apiKey === undefined) return resolved;
	return typeof resolved === "string"
		? { apiKey, afterSiblingWait: true }
		: { ...resolved, apiKey, afterSiblingWait: true };
}

/** Bearers a resolver served recently, each with the OAuth access token behind it. */
const OAUTH_PROVENANCE_LIMIT = 8;

/**
 * Remembers which OAuth access token produced each bearer a resolver served,
 * so a 401 recovery can name the token of the request that actually failed.
 * A resolver serves many requests, and they fail out of order: the last
 * resolution is not that request's identity. Used by every resolver that
 * serves more than one request ({@link KeyCascade.resolver}, the coding
 * agent's `createApiKeyResolver`, the auth gateway's resolver).
 */
export function createOAuthProvenance(): {
	record: (resolved: ApiKeyResolution) => void;
	accessFor: (bearer: string | undefined) => string | undefined;
} {
	const byBearer = new Map<string, string>();
	return {
		record(resolved) {
			if (typeof resolved !== "object" || resolved === undefined) return;
			const access = resolved.oauthAccess;
			if (access === undefined) return;
			byBearer.delete(resolved.apiKey);
			byBearer.set(resolved.apiKey, access);
			while (byBearer.size > OAUTH_PROVENANCE_LIMIT) {
				const oldest = byBearer.keys().next();
				if (oldest.done) break;
				byBearer.delete(oldest.value);
			}
		},
		accessFor(bearer) {
			return bearer === undefined ? undefined : byBearer.get(bearer);
		},
	};
}

/**
 * Refresh reason for the same-login retry after `error`: `"auth-recovery"` when
 * the provider refused the bearer itself (a 401, or a revoked-token 403), so the
 * refresher adopts a newer stored token before exchanging the grant again.
 */
export function refreshReasonFor(error: unknown): OAuthRefreshReason | undefined {
	return AIError.status(error) === 401 || isRevokedOAuthBearerError(error) ? "auth-recovery" : undefined;
}

/** A static bearer string, or a {@link ApiKeyResolver} that mints/rotates one. */
export type ApiKey = string | ApiKeyResolver;

/** Keyless-provider credential marker; transports must not send it in authentication headers. */
export const NO_AUTH_SENTINEL = "N/A";

/** Narrows {@link ApiKey} to its resolver form. */
export function isApiKeyResolver(key: ApiKey | undefined): key is ApiKeyResolver {
	return typeof key === "function";
}

/**
 * Performs the initial resolve of an {@link ApiKey} (`error: undefined`,
 * `lastChance: false`). Static keys pass through unchanged.
 */
export async function resolveApiKeyOnce(
	key: ApiKey | undefined,
	signal?: AbortSignal,
	onResolved?: (resolved: ApiKeyResolution) => void,
): Promise<string | undefined> {
	if (key === undefined) return undefined;
	if (isApiKeyResolver(key)) {
		const resolved = await key({ lastChance: false, error: undefined, signal });
		onResolved?.(resolved);
		return resolvedApiKeyBearer(resolved);
	}
	return key;
}

/**
 * Wraps a resolver with a credential already selected for this request.
 *
 * Callers that preflight credentials can pass the returned resolver to the
 * auth-retry driver without making the driver know about that preflight: the
 * first initial resolution reuses `seed` (including its credential identity),
 * and all later resolutions delegate to `resolver`.
 */
export function seedApiKeyResolver(seed: ApiKeyResolution, resolver: ApiKeyResolver): ApiKeyResolver {
	let seedPending = resolvedApiKeyBearer(seed) !== undefined;
	return ctx => {
		if (seedPending && ctx.error === undefined) {
			seedPending = false;
			return seed;
		}
		return resolver(ctx);
	};
}

// Re-exported from the error module (its new home); see error/auth-classify.ts.
export { isAuthRetryableError };

/**
 * Legacy a/b/c retry sequence retained for public compatibility:
 * `false` → refresh-same, `true` → rotate/switch. Current drivers may repeat
 * sibling rotation until a termination guard fires.
 */
export const AUTH_RETRY_STEPS: readonly boolean[] = [false, true];

export const AUTH_RETRY_MAX_ATTEMPTS = 64;

function isDirectCredentialRotationError(error: unknown): boolean {
	// A revoked bearer gets the same-login refresh a 401 gets, whatever else its body says.
	if (isRevokedOAuthBearerError(error)) return false;
	if (isAccountPolicyError(error)) return true;
	if (isUsageLimit(error) || isInvalidatedOAuthTokenError(error)) return true;
	const status = AIError.status(error);
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
	// A 403 normally means a valid token lacks access, so rotate through
	// siblings. A concurrency-cap 403 is transient instead; do not burn a
	// sibling before the caller's backoff layer can retry it.
	const isForbidden =
		status === 403 ||
		(status === undefined && message !== undefined && extractHttpStatusFromError({ message }) === 403);
	if (isForbidden && !isConcurrencyCapExclusion(status, message)) return true;
	return isUsageLimitOutcome(status, message);
}

/** Keep a quota reset actionable when a rotated sibling fails authentication. */
export function preferAuthRetryError(reported: unknown, next: unknown): unknown {
	const message = reported instanceof Error ? reported.message : typeof reported === "string" ? reported : undefined;
	return (isUsageLimit(reported) || isUsageLimitOutcome(AIError.status(reported), message)) &&
		AIError.status(next) === 401
		? reported
		: next;
}

/** Resolve a single retry step, swallowing resolver failures into `undefined`. */
export async function resolveRetryKey(
	resolver: ApiKeyResolver,
	lastChance: boolean,
	error: unknown,
	signal?: AbortSignal,
	previousKey?: string,
	onResolved?: (resolved: ApiKeyResolution) => void,
	exact?: { exactCredentialId?: number; rejectedAccessToken?: string },
): Promise<string | undefined> {
	try {
		const rotateSibling = lastChance || (!lastChance && isDirectCredentialRotationError(error));
		const resolved = await resolver({
			lastChance: rotateSibling && exact?.exactCredentialId === undefined,
			error,
			signal,
			previousKey,
			exactCredentialId: exact?.exactCredentialId,
			rejectedAccessToken: exact?.rejectedAccessToken,
		});
		onResolved?.(resolved);
		return resolvedApiKeyBearer(resolved);
	} catch {
		return undefined;
	}
}

/** Account-bound retry context: the provider policy plus the exact failed row. */
export interface AuthRetryAccountBoundContext {
	provider: string;
	exactCredentialId?: number;
	rejectedAccessToken?: string;
}

export interface AuthRetryKeyState {
	/** Bearer strings already sent during this logical operation. */
	attemptedKeys: Set<string>;
	/** Bearer used by the most recent failed attempt. */
	lastKey: string;
	/** Whether the current credential already consumed its 401 refresh-same retry. */
	refreshedCurrent: boolean;
	/** Whether this operation already replayed once after an explicit token-refresh request. */
	tokenRefreshReplayUsed?: boolean;
	/** Total outbound attempts accepted for this logical operation, including the initial request. */
	attempts: number;
}

export function createAuthRetryKeyState(initialKey: string): AuthRetryKeyState {
	return {
		attemptedKeys: new Set([initialKey]),
		lastKey: initialKey,
		refreshedCurrent: false,
		tokenRefreshReplayUsed: false,
		attempts: 1,
	};
}

function acceptRetryKey(
	state: AuthRetryKeyState,
	key: string,
	refreshedCurrent: boolean,
	afterSiblingWait = false,
): string | undefined {
	if ((!afterSiblingWait && state.attemptedKeys.has(key)) || state.attempts >= AUTH_RETRY_MAX_ATTEMPTS) {
		return undefined;
	}
	state.attemptedKeys.add(key);
	state.attempts += 1;
	state.lastKey = key;
	state.refreshedCurrent = refreshedCurrent;
	return key;
}

export async function resolveNextAuthRetryKey(
	state: AuthRetryKeyState,
	resolver: ApiKeyResolver,
	error: unknown,
	signal?: AbortSignal,
	onResolved?: (resolved: ApiKeyResolution) => void,
	accountBound?: AuthRetryAccountBoundContext,
): Promise<string | undefined> {
	if (signal?.aborted) return undefined;
	if (state.attempts >= AUTH_RETRY_MAX_ATTEMPTS) return undefined;
	// Account-bound providers (KDL `auth-retry "account-bound"`): a covered
	// 403 stops without invoking the resolver at all; a covered 401 allows
	// exactly one refresh of the exact OAuth row that failed — never a
	// sibling (`lastChance`) rotation, which would switch account/org.
	if (accountBound && providerAccountBoundAuthDenial(accountBound.provider, AIError.status(error))) {
		if (AIError.status(error) === 403) return undefined;
		if (state.refreshedCurrent || accountBound.exactCredentialId === undefined) return undefined;
		const captured: { value: ApiKeyResolution } = { value: undefined };
		const refreshed = await resolveRetryKey(
			resolver,
			false,
			error,
			signal,
			state.lastKey,
			resolved => {
				captured.value = resolved;
				onResolved?.(resolved);
			},
			accountBound,
		);
		state.refreshedCurrent = true;
		const resolvedObject = captured.value;
		if (signal?.aborted || refreshed === undefined || !resolvedObject || typeof resolvedObject !== "object") {
			return undefined;
		}
		if (resolvedObject.credentialId !== accountBound.exactCredentialId) return undefined;
		if (
			accountBound.rejectedAccessToken !== undefined &&
			resolvedObject.oauthAccess !== undefined &&
			resolvedObject.oauthAccess === accountBound.rejectedAccessToken
		) {
			return undefined;
		}
		return acceptRetryKey(state, refreshed, true);
	}
	if (error instanceof AIError.OAuthError && error.kind === "token-refresh") {
		if (state.tokenRefreshReplayUsed) return undefined;
		state.tokenRefreshReplayUsed = true;
		const refreshed = await resolveRetryKey(resolver, false, error, signal, state.lastKey, onResolved);
		state.refreshedCurrent = true;
		if (signal?.aborted || refreshed === undefined) return undefined;
		return acceptRetryKey(state, refreshed, true);
	}
	const directRotation = isDirectCredentialRotationError(error);
	if (!directRotation) {
		if (!state.refreshedCurrent) {
			const refreshed = await resolveRetryKey(resolver, false, error, signal, state.lastKey, onResolved);
			state.refreshedCurrent = true;
			if (signal?.aborted) return undefined;
			if (refreshed !== undefined) {
				const accepted = acceptRetryKey(state, refreshed, true);
				if (accepted !== undefined) return accepted;
			}
		}
	}

	if (signal?.aborted) return undefined;
	let afterSiblingWait = false;
	const rotated = await resolveRetryKey(resolver, true, error, signal, state.lastKey, resolved => {
		afterSiblingWait = typeof resolved === "object" && resolved.afterSiblingWait === true;
		onResolved?.(resolved);
	});
	if (signal?.aborted || rotated === undefined) return undefined;
	return acceptRetryKey(state, rotated, !directRotation, afterSiblingWait);
}

function oauthCredentialIdentity(access: OAuthAccess): string {
	return access.credentialId !== undefined ? `credential:${access.credentialId}` : `bearer:${access.accessToken}`;
}

async function runOAuthAttempt<T>(
	access: OAuthAccess,
	attempt: (access: OAuthAccess) => Promise<T>,
	isAuthError: (error: unknown) => boolean,
): Promise<{ ok: true; result: T } | { ok: false; error: unknown }> {
	try {
		return { ok: true, result: await attempt(access) };
	} catch (error) {
		if (!isAuthError(error)) throw error;
		return { ok: false, error };
	}
}

export type WithAuthOptions = {
	isAuthError?: (error: unknown) => boolean;
	signal?: AbortSignal;
	missingKeyMessage?: string;
	/** Provider for KDL account-bound auth-retry policy, when known. */
	provider?: string;
};

/**
 * Runs an auth-protected operation through the central a/b/c retry policy.
 *
 * - A static string key (or any non-resolver) → a single `attempt` with no
 *   retry (identical to the legacy static-key path).
 * - A resolver → initial `attempt`, then resolver-driven retries until the
 *   applicable policy is exhausted, the resolver declines or cycles, or the
 *   operation reaches {@link AUTH_RETRY_MAX_ATTEMPTS}. An explicit typed
 *   token-refresh request gets exactly one refresh-current replay and never
 *   enters sibling rotation. Ordinary 401/auth failures get one refresh-same,
 *   then rotate through distinct siblings; 403/usage-limit failures skip the
 *   refresh and rotate directly.
 * - A resolver that throws on the initial resolve surfaces its cause (a
 *   broker/OAuth/network failure) instead of reading as a missing key; only a
 *   resolver that resolves without a credential is a "No API key" case.
 *
 * Used by non-streaming consumers (image generation, web search, completion
 * helpers). The streaming driver in `stream.ts` implements the same policy with
 * its replay-safe buffering machinery.
 */
export async function withAuth<T>(
	key: ApiKey | undefined,
	attempt: (key: string) => Promise<T>,
	opts?: WithAuthOptions,
): Promise<T> {
	const isAuthError = opts?.isAuthError ?? isAuthRetryableError;
	const missingKey = (): Error => new AIError.MissingApiKeyError(undefined, opts?.missingKeyMessage);

	if (!isApiKeyResolver(key)) {
		if (key === undefined) throw missingKey();
		return attempt(key);
	}

	const resolver = key;
	const signal = opts?.signal;
	let initialKey: string | undefined;
	let currentCredentialId: number | undefined;
	let currentOAuthAccess: string | undefined;
	const captureResolved = (resolved: ApiKeyResolution): void => {
		if (resolved && typeof resolved === "object") {
			currentCredentialId = resolved.credentialId;
			currentOAuthAccess = resolved.oauthAccess;
		} else {
			currentCredentialId = undefined;
			currentOAuthAccess = undefined;
		}
	};
	try {
		initialKey = await resolveApiKeyOnce(resolver, signal, captureResolved);
	} catch (error) {
		// A resolver that deliberately reports a missing key keeps that type.
		if (error instanceof AIError.MissingApiKeyError) throw error;
		// A thrown resolver is a broker/OAuth/network failure, not a missing
		// key — surface the cause instead of masking it as "No API key".
		throw new AIError.ConfigurationError(
			`Failed to resolve API key: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	if (initialKey === undefined) throw missingKey();

	const state = createAuthRetryKeyState(initialKey);
	let lastError: unknown;
	let reportedError: unknown;
	try {
		return await attempt(initialKey);
	} catch (error) {
		if (!isAuthError(error)) throw error;
		lastError = error;
		reportedError = error;
	}

	while (true) {
		const nextKey = await resolveNextAuthRetryKey(
			state,
			resolver,
			lastError,
			signal,
			captureResolved,
			opts?.provider === undefined
				? undefined
				: {
						provider: opts.provider,
						exactCredentialId: currentCredentialId,
						rejectedAccessToken: currentOAuthAccess,
					},
		);
		if (nextKey === undefined) break;
		try {
			return await attempt(nextKey);
		} catch (error) {
			if (!isAuthError(error)) throw error;
			lastError = error;
			reportedError = preferAuthRetryError(reportedError, error);
		}
	}

	throw reportedError;
}

/**
 * Minimal structural slice of `AuthStorage` consumed by {@link withOAuthAccess}.
 * Typed structurally (type-only imports) so this module never takes a runtime
 * dependency on `./auth-storage`.
 */
export interface OAuthAccessSource {
	readonly oauth: Pick<OAuthApi, "access">;
	readonly limits: Pick<LimitsApi, "rotate">;
}

export interface WithOAuthAccessOptions {
	/** Session id for credential stickiness, threaded into every resolve. */
	sessionId?: string;
	signal?: AbortSignal;
	/** Override the retryable-error classifier (default {@link isAuthRetryableError}). */
	isAuthError?: (error: unknown) => boolean;
	/**
	 * Pre-resolved access used for the initial attempt. Callers that already
	 * resolved access for an availability gate pass it here so the helper
	 * doesn't double-resolve (mirrors the gateway resolver's `initialKey`).
	 */
	seed?: OAuthAccess;
	missingAccessMessage?: string;
}

/**
 * {@link withAuth} for OAuth-access consumers: runs an auth-protected
 * operation through the central a/b/c retry policy, handing the attempt the
 * full {@link OAuthAccess} (bearer + identity metadata: `accountId`,
 * `projectId`, `enterpriseUrl`) instead of bare API-key bytes.
 *
 * - initial → `getOAuthAccess` (or `opts.seed`).
 * - typed token-refresh request → one forced refresh-current replay, then stop.
 * - 401/auth failure → one `getOAuthAccess` with `forceRefresh: true` for the
 *   current account, then sibling rotation through distinct credentials.
 * - 403/usage-limit failure → `rotateSessionCredential` directly, without a
 *   force-refresh detour.
 *
 * A refresh-same step may retry a new bearer for the same credential identity;
 * sibling rotation stops when it yields a credential identity
 * (`credentialId ?? accessToken`) or bearer already attempted in this turn.
 * All OAuth attempts share the {@link AUTH_RETRY_MAX_ATTEMPTS} ceiling.
 * Non-auth errors propagate immediately. Use this instead of hand-rolled
 * `getOAuthAccess` + fetch flows so 401s and usage-limits rotate credentials
 * instead of failing the call.
 */
export async function withOAuthAccess<T>(
	storage: OAuthAccessSource,
	provider: string,
	attempt: (access: OAuthAccess) => Promise<T>,
	opts?: WithOAuthAccessOptions,
): Promise<T> {
	const isAuthError = opts?.isAuthError ?? isAuthRetryableError;
	const { sessionId, signal } = opts ?? {};

	let lastAccess = opts?.seed ?? (await storage.oauth.access(provider, sessionId, { signal }));
	if (!lastAccess) {
		throw new AIError.MissingApiKeyError(
			provider,
			opts?.missingAccessMessage ?? `No OAuth credential available for provider: ${provider}`,
		);
	}

	const attemptedBearers = new Set([lastAccess.accessToken]);
	const attemptedCredentialIdentities = new Set([oauthCredentialIdentity(lastAccess)]);
	let attemptCount = 1;
	let refreshedCurrent = false;
	let tokenRefreshReplayUsed = false;
	let attemptResult = await runOAuthAttempt(lastAccess, attempt, isAuthError);
	if (attemptResult.ok) return attemptResult.result;

	let lastError = attemptResult.error;
	let reportedError: unknown = lastError;
	while (true) {
		let next: OAuthAccess | undefined;
		if (signal?.aborted || attemptCount >= AUTH_RETRY_MAX_ATTEMPTS) break;
		// Account-bound providers: a covered 403 stops; a covered 401 allows
		// one exact-row refresh of the credential that failed, never a sibling.
		if (providerAccountBoundAuthDenial(provider, AIError.status(lastError))) {
			if (AIError.status(lastError) === 403 || refreshedCurrent) break;
			refreshedCurrent = true;
			if (lastAccess.credentialId === undefined) break;
			try {
				next = await storage.oauth.access(provider, sessionId, {
					forceRefresh: true,
					refreshReason: "auth-recovery",
					rejectedAccessToken: lastAccess.accessToken,
					exactCredentialId: lastAccess.credentialId,
					signal,
				});
			} catch {
				next = undefined;
			}
			if (signal?.aborted) break;
			if (
				next &&
				next.credentialId === lastAccess.credentialId &&
				next.accessToken !== lastAccess.accessToken &&
				!attemptedBearers.has(next.accessToken)
			) {
				attemptedCredentialIdentities.add(oauthCredentialIdentity(next));
				attemptedBearers.add(next.accessToken);
				attemptCount += 1;
				lastAccess = next;
				attemptResult = await runOAuthAttempt(next, attempt, isAuthError);
				if (attemptResult.ok) return attemptResult.result;
				lastError = attemptResult.error;
				reportedError = preferAuthRetryError(reportedError, attemptResult.error);
				continue;
			}
			break;
		}
		const tokenRefreshReplay = lastError instanceof AIError.OAuthError && lastError.kind === "token-refresh";
		if (tokenRefreshReplay) {
			if (tokenRefreshReplayUsed) break;
			tokenRefreshReplayUsed = true;
			refreshedCurrent = true;
			try {
				next = await storage.oauth.access(provider, sessionId, {
					forceRefresh: true,
					rejectedAccessToken: lastAccess.accessToken,
					signal,
				});
			} catch {
				next = undefined;
			}
			if (signal?.aborted || !next) break;
			const bearer = next.accessToken;
			if (attemptedBearers.has(bearer) || attemptCount >= AUTH_RETRY_MAX_ATTEMPTS) break;
			attemptedCredentialIdentities.add(oauthCredentialIdentity(next));
			attemptedBearers.add(bearer);
			attemptCount += 1;
			lastAccess = next;
			attemptResult = await runOAuthAttempt(next, attempt, isAuthError);
			if (attemptResult.ok) return attemptResult.result;
			lastError = attemptResult.error;
			reportedError = preferAuthRetryError(reportedError, attemptResult.error);
			continue;
		}

		const directRotation = isDirectCredentialRotationError(lastError);
		if (!directRotation) {
			if (!refreshedCurrent) {
				refreshedCurrent = true;
				try {
					next = await storage.oauth.access(provider, sessionId, {
						forceRefresh: true,
						refreshReason: refreshReasonFor(lastError),
						rejectedAccessToken: lastAccess.accessToken,
						signal,
					});
				} catch {
					next = undefined;
				}
				if (signal?.aborted) break;
				if (next) {
					const bearer = next.accessToken;
					if (!attemptedBearers.has(bearer) && attemptCount < AUTH_RETRY_MAX_ATTEMPTS) {
						attemptedCredentialIdentities.add(oauthCredentialIdentity(next));
						attemptedBearers.add(bearer);
						attemptCount += 1;
						lastAccess = next;
						attemptResult = await runOAuthAttempt(next, attempt, isAuthError);
						if (attemptResult.ok) return attemptResult.result;
						lastError = attemptResult.error;
						reportedError = preferAuthRetryError(reportedError, attemptResult.error);
						continue;
					}
				}
			}
		}

		if (signal?.aborted || attemptCount >= AUTH_RETRY_MAX_ATTEMPTS) break;
		let afterSiblingWait = false;
		try {
			const rotation = await storage.limits.rotate(provider, sessionId, {
				error: lastError,
				signal,
				apiKey: lastAccess.accessToken,
				credentialId: lastAccess.credentialId,
			});
			if (!rotation.switched) break;
			afterSiblingWait = rotation.afterSiblingWait === true;
			next = await storage.oauth.access(provider, sessionId, { signal });
		} catch {
			next = undefined;
		}
		if (signal?.aborted || !next) break;
		const credentialIdentity = oauthCredentialIdentity(next);
		if (
			(!afterSiblingWait &&
				(attemptedCredentialIdentities.has(credentialIdentity) || attemptedBearers.has(next.accessToken))) ||
			attemptCount >= AUTH_RETRY_MAX_ATTEMPTS
		) {
			break;
		}
		attemptedCredentialIdentities.add(credentialIdentity);
		attemptedBearers.add(next.accessToken);
		attemptCount += 1;
		lastAccess = next;
		refreshedCurrent = !directRotation;
		attemptResult = await runOAuthAttempt(next, attempt, isAuthError);
		if (attemptResult.ok) return attemptResult.result;
		lastError = attemptResult.error;
		reportedError = preferAuthRetryError(reportedError, attemptResult.error);
	}

	throw reportedError;
}

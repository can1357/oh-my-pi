import {
	type ApiKeyResolution,
	type ApiKeyResolver,
	createOAuthProvenance,
	refreshReasonFor,
	resolveAfterRotation,
} from "@oh-my-pi/pi-ai/auth-retry";
import type { AuthApiKeyOptions, AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";

/** Model slice accepted by the model-form `resolver(model, sessionId)` overload. */
export type ApiKeyResolverModel = Pick<Model<Api>, "provider" | "baseUrl" | "id">;

export interface ApiKeyResolverOptions {
	/** Session id for credential stickiness; read at resolve time by the caller. */
	sessionId?: string;
	/** Provider base URL hint forwarded to the auth-storage cascade. */
	baseUrl?: string;
	/** Provider model id forwarded to model-scoped usage ranking/backoff. */
	modelId?: string;
}

/**
 * Minimal slice of `ModelRegistry` the resolver needs. Typed structurally so
 * narrower registry shells (e.g. the commit pipeline's `CommitModelRegistry`)
 * can build resolvers without depending on the full class.
 */
export interface ApiKeyResolverRegistry {
	getApiKeyForProvider(provider: string, sessionId?: string, options?: AuthApiKeyOptions): Promise<string | undefined>;
	/** Resolve the bearer and durable credential row identity, when available. */
	getApiKeyWithCredentialForProvider(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<ApiKeyResolution>;
	authStorage: Pick<AuthStorage, "limits">;
	/**
	 * Build an {@link ApiKeyResolver} implementing the central a/b/c auth-retry
	 * policy: initial → resolve; step (b) → force-refresh same account; step (c)
	 * → rotate to a sibling and re-resolve, unless quota exhaustion has no sibling.
	 *
	 * Two call forms: `resolver(provider, options?)` for provider-scoped keys,
	 * and `resolver(model, sessionId?)` which derives `baseUrl`/`modelId` from
	 * the model. A resolver binds where its requests go at its first use and
	 * refuses retries once that changes, so create one per request.
	 * Callers that need the initial key for a guard can call
	 * `resolveApiKeyOnce(resolver)`.
	 */
	resolver(provider: string, options?: ApiKeyResolverOptions): ApiKeyResolver;
	resolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver;
}

/** Registry slice {@link createApiKeyResolver} resolves and retries through. */
export interface ApiKeyResolverSource extends Pick<
	ApiKeyResolverRegistry,
	"getApiKeyWithCredentialForProvider" | "authStorage"
> {
	/**
	 * Where a request for `modelId` (or, without one, for the provider) goes now, as a value to
	 * compare. The provider's configured credential belongs to that place. Reads no catalog for a
	 * provider-wide request.
	 */
	getRequestRoute(provider: string, modelId?: string): string;
}

/**
 * Default implementation of {@link ApiKeyResolverRegistry.resolver}.
 * Also usable standalone for structural registries that don't carry the method.
 *
 * The resolver binds where its requests go when it is first used. A retry
 * returns no key, so the request ends with its error, once the provider no
 * longer sends that request's model there: the credential it would resolve
 * then belongs to the new address. A retry checks before it refreshes or
 * rotates, and around its key lookup. A runtime or models.yml key is read
 * when that lookup starts, so a move away and back during the lookup cannot
 * hand it another address's key. A fallback key (a provider with both OAuth
 * and an apiKey; `KeyCascade` reads it after awaits) and a worker's remote
 * lookup are read later, and are not covered by this address check.
 */
export function createApiKeyResolver(
	registry: ApiKeyResolverSource,
	provider: string,
	options: ApiKeyResolverOptions = {},
): ApiKeyResolver {
	const { sessionId, baseUrl, modelId } = options;
	// One resolver serves many requests, and they fail out of order, so the
	// token a 401 rejected is looked up from the bearer that request sent.
	const provenance = createOAuthProvenance();
	let boundRoute: string | undefined;
	const moved = () => registry.getRequestRoute(provider, modelId) !== boundRoute;
	const resolveKey = async (request: AuthApiKeyOptions, retry = false): Promise<ApiKeyResolution> => {
		if (retry && moved()) return undefined;
		const resolved = await registry.getApiKeyWithCredentialForProvider(provider, sessionId, {
			baseUrl,
			modelId,
			...request,
		});
		provenance.record(resolved);
		return retry && moved() ? undefined : resolved;
	};
	return async ({ lastChance, error, signal, previousKey, serviceTier }) => {
		const rejectedAccessToken = provenance.accessFor(previousKey);
		boundRoute ??= registry.getRequestRoute(provider, modelId);
		if (error === undefined) {
			return resolveKey({ serviceTier });
		}
		if (moved()) return undefined;
		if (lastChance) {
			// Account constraint (401 / usage / account-rate-limit): rotate to a
			// sibling credential. We do NOT honor the failed account's retry-after
			// here — if a sibling exists we switch immediately, and `rotate` itself
			// sleeps out a sibling block that clears within seconds. Longer
			// no-sibling backoff is owned by `markUsageLimitReached` (default +
			// server usage-report reset) and the outer whole-turn retry layer.
			const rotation = await registry.authStorage.limits.rotate(provider, sessionId, {
				error,
				modelId,
				baseUrl,
				signal,
				apiKey: previousKey,
			});
			return resolveAfterRotation(rotation, error, () => resolveKey({ serviceTier }, true));
		}
		return resolveKey(
			{
				forceRefresh: true,
				signal,
				refreshReason: refreshReasonFor(error),
				rejectedAccessToken,
				serviceTier,
			},
			true,
		);
	};
}

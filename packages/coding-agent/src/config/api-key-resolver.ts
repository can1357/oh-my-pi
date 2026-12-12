import {
	type ApiKeyResolution,
	type ApiKeyResolver,
	createOAuthProvenance,
	refreshReasonFor,
	resolveAfterRotation,
} from "@oh-my-pi/pi-ai/auth-retry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { AuthApiKeyOptions, AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { providerAccountBoundAuthDenial } from "@oh-my-pi/pi-catalog/compat/auth";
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
	 * the model. The resolver is stateless (safe to reuse across requests).
	 * Callers that need the initial key for a guard can call
	 * `resolveApiKeyOnce(resolver)`.
	 */
	resolver(provider: string, options?: ApiKeyResolverOptions): ApiKeyResolver;
	resolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver;
}

/**
 * Default implementation of {@link ApiKeyResolverRegistry.resolver}.
 * Also usable standalone for structural registries that don't carry the method.
 */
export function createApiKeyResolver(
	registry: Pick<ApiKeyResolverRegistry, "getApiKeyWithCredentialForProvider" | "authStorage">,
	provider: string,
	options: ApiKeyResolverOptions = {},
): ApiKeyResolver {
	const { sessionId, baseUrl, modelId } = options;
	// One resolver serves many requests, and they fail out of order, so the
	// token a 401 rejected is looked up from the bearer that request sent.
	const provenance = createOAuthProvenance();
	const resolveKey = async (request: AuthApiKeyOptions): Promise<ApiKeyResolution> => {
		const resolved = await registry.getApiKeyWithCredentialForProvider(provider, sessionId, {
			baseUrl,
			modelId,
			...request,
		});
		provenance.record(resolved);
		return resolved;
	};
	return async ({
		lastChance,
		error,
		signal,
		previousKey,
		serviceTier,
		exactCredentialId,
		rejectedAccessToken: ctxRejected,
	}) => {
		const rejectedAccessToken = ctxRejected ?? provenance.accessFor(previousKey);
		if (error === undefined) {
			return resolveKey({ serviceTier });
		}
		// Account-bound providers never rotate siblings on a covered denial:
		// a 403 stops, a 401 refreshes only the exact row that failed.
		if (providerAccountBoundAuthDenial(provider, AIError.status(error))) {
			if (AIError.status(error) === 403 || lastChance || exactCredentialId === undefined) return undefined;
			return resolveKey({
				forceRefresh: true,
				signal,
				refreshReason: refreshReasonFor(error),
				rejectedAccessToken,
				exactCredentialId,
				serviceTier,
			});
		}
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
			return resolveAfterRotation(rotation, error, () => resolveKey({ serviceTier }));
		}
		return resolveKey({
			forceRefresh: true,
			signal,
			refreshReason: refreshReasonFor(error),
			rejectedAccessToken,
			serviceTier,
		});
	};
}

import type { Model } from "../types";
import { isCatalogEndpointUrl } from "./catalog-endpoint";
import { resolveCatalogPolicy } from "./catalog-policy";

/** How a provider's endpoint refreshes a prompt-cache entry without a real reply (`prompt-cache-refresh` axis). */
export type PromptCacheRefresh = "prewarm" | "replay";

/**
 * How the coding agent's cache warmer may refresh `model`'s prompt-cache
 * entry, or `undefined` when it must not (the entry expires).
 *
 * "prewarm" (`max_tokens: 0`) qualifies only on the provider's own endpoint:
 * a gateway or proxy reusing the provider id may reject it. "replay" is an
 * ordinary request, so any base URL qualifies (Bedrock URLs are per-region).
 */
export function promptCacheRefresh(model: Model): PromptCacheRefresh | undefined {
	const refresh = resolveCatalogPolicy(model).promptCacheRefresh;
	if (refresh === "prewarm") return isCatalogEndpointUrl(model, model.baseUrl) ? "prewarm" : undefined;
	return refresh === "replay" ? "replay" : undefined;
}

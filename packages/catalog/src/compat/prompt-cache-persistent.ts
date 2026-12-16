import type { Model } from "../types";
import { isCatalogEndpointUrl } from "./catalog-endpoint";
import { resolveCatalogPolicy } from "./catalog-policy";

/**
 * Whether to skip local expiry estimates for {@link model} on the provider's
 * own endpoint. A gateway reusing the provider id may have different retention.
 */
export function isPromptCachePersistent(model: Model): boolean {
	return resolveCatalogPolicy(model).promptCachePersistent === true && isCatalogEndpointUrl(model, model.baseUrl);
}

import type { Model } from "../types";
import { isCatalogEndpointUrl } from "./catalog-endpoint";
import { resolveCatalogPolicy } from "./catalog-policy";

/**
 * Whether {@link model}'s provider throttles capacity per account
 * (`account-scoped-capacity` axis), so a 503 from one pooled account says
 * nothing about its siblings. Only the provider's own endpoint qualifies: a
 * gateway or proxy reusing the provider id pools capacity its own way.
 */
export function hasAccountScopedCapacity(model: Model): boolean {
	return resolveCatalogPolicy(model).accountScopedCapacity === true && isCatalogEndpointUrl(model, model.baseUrl);
}

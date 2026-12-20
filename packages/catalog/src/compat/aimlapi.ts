import type { CatalogPolicyInputs } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

/**
 * Whether {@link model}'s deployment opts into AI/ML API's client-identity
 * headers (`aimlapi-client-headers` axis, declared at the provider root in
 * `providers/aimlapi.kdl`). The opt-in alone sends nothing: header
 * construction and the origin check stay in `wire/aimlapi.ts`, so a base URL
 * repointed off AI/ML API's origin still gets no client identity.
 */
export function usesAimlapiClientHeaders(model: CatalogPolicyInputs): boolean {
	return resolveCatalogPolicy(model).aimlapiClientHeaders === true;
}

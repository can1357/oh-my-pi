import type { CatalogPolicyInputs } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

/**
 * Whether {@link model}'s deployment takes Google Application Default Credentials on its
 * Responses transport (`vertex-adc-auth` axis, declared on `on-api "openai-responses"` under
 * `provider "google-vertex"` in `providers/google-vertex.kdl`). The axis is provider- and
 * adapter-scoped; the caller still has to check the request URL is a Vertex publisher base.
 */
export function usesVertexAdcAuth(model: CatalogPolicyInputs): boolean {
	return resolveCatalogPolicy(model).vertexAdcAuth === true;
}

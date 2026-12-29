import type { Model } from "../types";
import { isCatalogEndpointUrl } from "./catalog-endpoint";
import { resolveCatalogPolicy } from "./catalog-policy";

const known = new WeakMap<Model, boolean>();

/**
 * Whether `model` is served by a host known to support native tool calls (`native-tool-calls` axis), so text
 * it writes never stands in for one. A host contract: a custom `baseUrl` under the same provider id reaches
 * some other server, about which nothing is known.
 */
export function hasKnownNativeToolCalls(model: Model): boolean {
	let result = known.get(model);
	if (result === undefined) {
		result = resolveCatalogPolicy(model).nativeToolCalls === true && isCatalogEndpointUrl(model, model.baseUrl);
		known.set(model, result);
	}
	return result;
}

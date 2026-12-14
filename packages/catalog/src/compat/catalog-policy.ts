import { withoutUnverifiedThinking } from "../model-thinking";
import type { CatalogPolicyInputs } from "../types";
import { authPolicyFor } from "./auth";
import { onCascadeRulesChange } from "./cascade";
import { type ResolveRoute, resolveBundledCatalogAxes, resolveCatalogAxes } from "./resolve";

/**
 * Rule-owned catalog-axis policy by model. Resolve once per process rather
 * than walking the static policy cascade on every accessor call. The key
 * mirrors the cascade target inputs — `providerType ?? provider`, api, the
 * logical id plus `requestModelId` (the wire id `policyModelId` resolves
 * unknown logical ids under), the reasoning flag, and the route's upstream;
 * identity-derived class/family/revision facts are a pure function of
 * provider + id. Bounded: one entry per distinct model and upstream.
 */
const catalogPolicyCache = new Map<string, Readonly<Record<string, unknown>>>();
const CATALOG_POLICY_CACHE_MAX = 8192;
onCascadeRulesChange(() => catalogPolicyCache.clear());

/**
 * The `catalog` axis bag authored in the KDL cascade rules for a model (on one
 * upstream when `route` names it), memoized per distinct model. Frozen: the bag
 * is shared across callers, so it must stay read-only — extract the value you
 * need rather than handing it on.
 */
export function resolveCatalogPolicy(
	model: CatalogPolicyInputs,
	route?: ResolveRoute,
): Readonly<Record<string, unknown>> {
	return resolveCachedCatalogPolicy(model, route);
}

function resolveCachedCatalogPolicy(
	model: CatalogPolicyInputs,
	route?: ResolveRoute,
	bearerBaseUrl?: string,
): Readonly<Record<string, unknown>> {
	const key = `${bearerBaseUrl ?? ""}\u0000${model.provider}\u0000${model.providerType ?? ""}\u0000${model.api}\u0000${model.id}\u0000${model.requestModelId ?? ""}\u0000${model.reasoning ? 1 : 0}\u0000${route?.upstream ?? ""}`;
	const cached = catalogPolicyCache.get(key);
	if (cached !== undefined) return cached;
	const spec = withoutUnverifiedThinking(model);
	const policy = Object.freeze(
		bearerBaseUrl === undefined
			? { ...resolveCatalogAxes(spec, route) }
			: { ...resolveBundledCatalogAxes(spec), responsesBearerBaseUrl: bearerBaseUrl },
	);
	if (catalogPolicyCache.size >= CATALOG_POLICY_CACHE_MAX) catalogPolicyCache.clear();
	catalogPolicyCache.set(key, policy);
	return policy;
}

/** Credential restrictions follow the credential provider and cannot be overridden at runtime. */
export function resolveCredentialProviderPolicy(model: CatalogPolicyInputs): Readonly<Record<string, unknown>> {
	const baseUrl = authPolicyFor(model.provider)?.responsesBearerBaseUrl;
	const credentialModel =
		model.providerType && model.providerType !== model.provider ? { ...model, providerType: undefined } : model;
	return resolveCachedCatalogPolicy(credentialModel, undefined, baseUrl);
}

/** Canonical Responses base URL for a bearer restricted to a single deployment. */
export function resolveResponsesBearerBaseUrl(target: CatalogPolicyInputs | string): string | undefined {
	return authPolicyFor(typeof target === "string" ? target : target.provider)?.responsesBearerBaseUrl;
}

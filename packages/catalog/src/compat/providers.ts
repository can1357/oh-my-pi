/**
 * Typed accessors over the compiled catalog-provider entries
 * (`rules/providers/<id>.kdl`): default model, env keys, discovery flags, and
 * authored seed rows. `provider-models/descriptors.ts` pairs these with the
 * per-provider model-manager factories; the generator bundles seed rows per
 * each entry's `bundle` policy.
 */
import rules from "./rules.json";
import { type Api, type Model, modelKind, type ModelSpec } from "../types";
import type { CompiledProvider, EndpointKind } from "./types";

const EMPTY: readonly ModelSpec<Api>[] = [];

/** Every catalog provider entry keyed by id (sorted). */
export function providerEntries(): Readonly<Record<string, CompiledProvider>> {
	return rules.providers;
}

/** One provider's catalog entry, or `undefined` for ids without one. */
export function providerEntry(provider: string): CompiledProvider | undefined {
	return rules.providers[provider];
}

/** Whether an authoritative roster replaces this row. Most endpoints only enumerate chat models. */
export function isRosterManagedModel(model: Pick<Model, "kind" | "provider">): boolean {
	return modelKind(model) === "chat" || providerEntry(model.provider)?.dynamicRunnersAuthoritative === true;
}

/**
 * Provider ids declared as endpoint types (`endpoint-type` in
 * `providers/<id>.kdl`), keyed by id (sorted): the engines and gateways a
 * custom provider may name with models.yml `type`.
 */
export function endpointTypes(): Readonly<Record<string, EndpointKind>> {
	return rules.endpointTypes;
}

/** Engine names that share an endpoint type's wire, mapped to that type (`alias` under `endpoint-type`). */
export function endpointTypeAliases(): Readonly<Record<string, string>> {
	return rules.endpointTypeAliases;
}

/**
 * The provider's own managed API base URL when its compiled entry declares
 * one (`base-url` node in `providers/<id>.kdl`). Consumers that honor the
 * declared override env resolve it against {@link providerBaseUrlEnv}.
 */
export function providerBaseUrl(provider: string): string | undefined {
	return rules.providers[provider]?.baseUrl;
}

/** The registry may pass a previously discovered model's inference URL back to discovery. */
export function providerGatewayRoot(provider: string, baseUrl: string): string {
	const paths = providerEntry(provider)?.apiPaths;
	if (!paths) return baseUrl;
	const url = baseUrl.trim().replace(/\/+$/, "");
	const pathname = URL.parse(url)?.pathname;
	for (const suffix of Object.values(paths)) {
		if (suffix && pathname?.endsWith(suffix) && url.endsWith(suffix)) return url.slice(0, -suffix.length);
	}
	return url;
}

/** Resolve the model's API namespace on a gateway, retaining any proxy path prefix. */
export function providerApiBaseUrl(provider: string, api: Api, root: string): string {
	const suffix = providerEntry(provider)?.apiPaths?.[api];
	return suffix ? root + suffix : root;
}

/** The override env var declared on a provider's `base-url` node, if any. */
export function providerBaseUrlEnv(provider: string): string | undefined {
	return rules.providers[provider]?.baseUrlEnv;
}

/**
 * The authored seed rows for one provider (empty when it has none). Rows are
 * the compiled JSON verbatim; callers that mutate must copy.
 */
export function seedModels<TApi extends Api = Api>(provider: string): readonly ModelSpec<TApi>[] {
	// Compile-time validated JSON; the only untyped edge is `thinking`/`compat`
	// arriving as resolved-key records rather than the spec interfaces.
	return (rules.providers[provider]?.seed?.models ?? EMPTY) as unknown as readonly ModelSpec<TApi>[];
}

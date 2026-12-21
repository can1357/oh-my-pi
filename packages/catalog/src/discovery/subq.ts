/**
 * SubQ publishes its key-scoped roster at `GET /v1/models`. Rows carry only
 * ids and display names; `api-routes` selects the wire, and the provider KDL
 * supplies each family's pricing, limits, and input modalities.
 */
import { apiRouteFor } from "../compat/behavior";
import type { Api, FetchImpl, ModelSpec } from "../types";
import { normalizeSubqBaseUrl, subqSystemOneBaseUrl } from "../wire/subq";
import { fetchOpenAICompatibleModels } from "./openai-compatible";

export interface SubqModelDiscoveryOptions {
	apiKey: string;
	baseUrl?: string;
	signal?: AbortSignal;
	fetch?: FetchImpl;
}

/** Fetch SubQ's roster; `null` when the endpoint could not be read. */
export async function fetchSubqModels(options: SubqModelDiscoveryOptions): Promise<ModelSpec<Api>[] | null> {
	const baseUrl = normalizeSubqBaseUrl(options.baseUrl);
	return fetchOpenAICompatibleModels<Api>({
		api: "openai-completions",
		provider: "subq",
		baseUrl,
		apiKey: options.apiKey,
		signal: options.signal,
		fetch: options.fetch,
		mapModel: (_entry, defaults) =>
			apiRouteFor("subq", defaults.id)?.api === "subq-systemone"
				? { ...defaults, api: "subq-systemone", baseUrl: subqSystemOneBaseUrl(baseUrl), supportsTools: false }
				: defaults,
	});
}

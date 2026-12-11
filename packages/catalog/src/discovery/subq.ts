/**
 * SubQ publishes its key-scoped roster at `GET /v1/models`. Rows carry only
 * ids and display names; `api-routes` selects the wire, and the provider KDL
 * supplies each family's pricing, limits, and input modalities.
 */
import { apiRouteFor } from "../compat/behavior";
import type { Api, FetchImpl, ModelSpec } from "../types";
import { fetchOpenAICompatibleModels } from "./openai-compatible";

export const SUBQ_API_BASE_URL = "https://api.subq.ai/v1";

/** The configured or canonical chat endpoint without a trailing slash. */
export function normalizeSubqBaseUrl(baseUrl?: string): string {
	return (baseUrl?.trim() || SUBQ_API_BASE_URL).replace(/\/+$/, "");
}

/** The System One endpoint rooted beside the chat endpoint's `/v1`. */
export function normalizeSubqSystemOneBaseUrl(baseUrl: string): string {
	const normalized = baseUrl.replace(/\/+$/, "");
	return normalized.endsWith("/v1") ? normalized.slice(0, -3) : normalized;
}

export interface SubqModelDiscoveryOptions {
	apiKey: string;
	baseUrl?: string;
	/** Root for `subq-systemone` rows; derived from `baseUrl` when omitted. */
	systemOneBaseUrl?: string;
	signal?: AbortSignal;
	fetch?: FetchImpl;
}

/** Fetch SubQ's roster; `null` when the endpoint could not be read. */
export async function fetchSubqModels(options: SubqModelDiscoveryOptions): Promise<ModelSpec<Api>[] | null> {
	const baseUrl = normalizeSubqBaseUrl(options.baseUrl);
	const systemOneBaseUrl = options.systemOneBaseUrl ?? normalizeSubqSystemOneBaseUrl(baseUrl);
	return fetchOpenAICompatibleModels<Api>({
		api: "openai-completions",
		provider: "subq",
		baseUrl,
		apiKey: options.apiKey,
		signal: options.signal,
		fetch: options.fetch,
		mapModel: (_entry, defaults) => {
			const api = apiRouteFor("subq", defaults.id)?.api;
			if (api === "subq-systemone") {
				return {
					...defaults,
					api,
					baseUrl: systemOneBaseUrl,
					supportsTools: false,
				};
			}
			return defaults;
		},
	});
}

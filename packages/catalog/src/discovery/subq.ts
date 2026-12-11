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
	return baseUrl.endsWith("/v1") ? baseUrl.slice(0, -3) : baseUrl;
}

export interface SubqModelDiscoveryOptions {
	apiKey: string;
	baseUrl?: string;
	/** APIs the configured `baseUrl` covers; Snap rows stay on the canonical endpoint when it excludes `subq-systemone`. */
	baseUrlApis?: readonly Api[];
	/** Snap request root when the configured endpoint covers `subq-systemone` but discovery itself rides another (or the canonical) chat URL. */
	systemOneBaseUrl?: string;
	signal?: AbortSignal;
	fetch?: FetchImpl;
}

/** Fetch SubQ's roster; `null` when the endpoint could not be read. */
export async function fetchSubqModels(options: SubqModelDiscoveryOptions): Promise<ModelSpec<Api>[] | null> {
	const baseUrl = normalizeSubqBaseUrl(options.baseUrl);
	const systemOneBaseUrl = normalizeSubqSystemOneBaseUrl(baseUrl);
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
				const snapCovered = options.baseUrlApis === undefined || options.baseUrlApis.includes("subq-systemone");
				return {
					...defaults,
					api,
					baseUrl:
						options.systemOneBaseUrl ??
						(snapCovered ? systemOneBaseUrl : normalizeSubqSystemOneBaseUrl(SUBQ_API_BASE_URL)),
					supportsTools: false,
				};
			}
			return defaults;
		},
	});
}

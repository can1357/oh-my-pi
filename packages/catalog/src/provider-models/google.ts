import { fetchGeminiModels } from "../discovery/gemini";
import type { ModelManagerOptions } from "../model-manager";
import type { Api, FetchImpl } from "../types";
import { DESCRIBED_ENDPOINT_ROWS } from "./advertised-reasoning";

export interface GoogleModelManagerConfig {
	apiKey?: string;
	/** Endpoint of the native Gemini API (`…/v1beta`); the public endpoint when omitted. */
	baseUrl?: string;
	/**
	 * The APIs an override scoped to them sends to `baseUrl`; undefined sends every API. A scope
	 * without `google-generative-ai` leaves the native list at the public endpoint.
	 */
	baseUrlApis?: readonly Api[];
	fetch?: FetchImpl;
	/** See `ModelManagerConfig.redirected`. */
	redirected?: boolean;
}

export interface GoogleVertexModelManagerConfig {
	apiKey?: string;
	project?: string;
	location?: string;
	signal?: AbortSignal;
	fetch?: FetchImpl;
}

/** Rows whose cached effort ladder predates the native `minimal` drop (#10543). */
const GEMINI_FLASH_CACHE_MIGRATION_MODEL_IDS = ["gemini-3.7-flash", "gemini-3.8-flash"] as const;

function toDiscoveryFetch(fetchImpl: FetchImpl | undefined): typeof fetch | undefined {
	if (!fetchImpl) {
		return undefined;
	}
	return Object.assign(
		(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetchImpl(input, init),
		{ preconnect: fetchImpl.preconnect ?? fetch.preconnect },
	);
}

export function googleModelManagerOptions(
	config?: GoogleModelManagerConfig,
): ModelManagerOptions<"google-generative-ai"> {
	const apiKey = config?.apiKey;
	// A scope that sends other APIs to `baseUrl` (`api: openai-completions` at a relay) leaves the native
	// API, and so its list, at the public endpoint, as without the override.
	const native = config?.baseUrlApis === undefined || config.baseUrlApis.includes("google-generative-ai");
	const baseUrl = native ? config?.baseUrl : undefined;
	const redirected = native && config?.redirected;
	return {
		providerId: "google",
		...(redirected && DESCRIBED_ENDPOINT_ROWS),
		dropCachedModelIdsOnStaticMismatch: GEMINI_FLASH_CACHE_MIGRATION_MODEL_IDS,
		...(apiKey
			? {
					fetchDynamicModels: signal =>
						fetchGeminiModels({ apiKey, baseUrl, redirected, signal, fetch: toDiscoveryFetch(config?.fetch) }),
				}
			: undefined),
	};
}

export function googleVertexModelManagerOptions(_config?: GoogleVertexModelManagerConfig): ModelManagerOptions {
	return {
		providerId: "google-vertex",
		dropCachedModelIdsOnStaticMismatch: GEMINI_FLASH_CACHE_MIGRATION_MODEL_IDS,
	};
}

import { fetchGeminiModels } from "../discovery/gemini";
import type { ModelManagerOptions } from "../model-manager";
import type { Api, FetchImpl } from "../types";
import { DESCRIBED_ENDPOINT_ROWS } from "./advertised-reasoning";

export interface GoogleModelManagerConfig {
	apiKey?: string;
	/** Endpoint of the native Gemini API (`…/v1beta`); the public endpoint when omitted. */
	baseUrl?: string;
	/**
	 * The APIs an override scoped to them sends to `baseUrl`; undefined sends every API. A listed row of
	 * another API (the native one under `api: openai-completions`, a judge) keeps its vendor root.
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
	const baseUrl = config?.baseUrl;
	const redirected = config?.redirected;
	// A row whose API the scope does not send to `baseUrl` keeps its vendor root (`fetchGeminiModels`).
	const apis = config?.baseUrlApis;
	return {
		providerId: "google",
		...(redirected && DESCRIBED_ENDPOINT_ROWS),
		dropCachedModelIdsOnStaticMismatch: GEMINI_FLASH_CACHE_MIGRATION_MODEL_IDS,
		...(apiKey
			? {
					fetchDynamicModels: signal =>
						fetchGeminiModels({
							apiKey,
							baseUrl,
							apis,
							redirected,
							signal,
							fetch: toDiscoveryFetch(config?.fetch),
						}),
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

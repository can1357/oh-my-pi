import { type Api, type AuthStorage, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { asRecord } from "@oh-my-pi/pi-utils";
import { formatQuery, parseSearchQuery } from "../query";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../types";
import { clampNumResults } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { BRAVE_QUERY_SYNTAX } from "./brave";
import { classifyProviderHttpError, normalizeHttpUrl, normalizeSearchText, withHardTimeout } from "./utils";

const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
/** `WebSearchRequest.query` maxLength in Venice's OpenAPI spec. */
const MAX_QUERY_LENGTH = 400;

/** Map a Venice `WebSearchResponse` (`results[]` of title/url/content/date). */
export function parseVeniceSearch(payload: unknown): SearchResponse {
	const results = asRecord(payload)?.results;
	if (!Array.isArray(results)) {
		throw new SearchProviderError("venice", "Venice search returned no results array", 502);
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const raw of results) {
		const result = asRecord(raw);
		const url = normalizeHttpUrl(result?.url);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const snippet = normalizeSearchText(result?.content);
		const publishedDate = normalizeSearchText(result?.date);
		sources.push({
			title: normalizeSearchText(result?.title) ?? url,
			url,
			...(snippet ? { snippet } : {}),
			...(publishedDate ? { publishedDate } : {}),
		});
	}
	return { provider: "venice", sources, usage: { searchRequests: 1 }, authMode: "api_key" };
}

/**
 * Run one Venice web search (`POST {baseUrl}/augment/search`, Brave with zero
 * data retention by default), billed to the selected Venice model's API key.
 * https://docs.venice.ai/api-reference/endpoint/augment/search
 */
export async function searchVenice(params: SearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	// The default backend is Brave; `/augment/search` has no freshness field, so date
	// bounds are left to the orchestrator's `publishedDate` constraint pass.
	const query = parsed.hasDirectives ? formatQuery(parsed, BRAVE_QUERY_SYNTAX) : params.query;
	// Truncating would cut the directives `formatQuery` appends and run a billed, unscoped search.
	if ([...query].length > MAX_QUERY_LENGTH) {
		throw new SearchProviderError(
			"venice",
			`Venice search queries cannot exceed ${MAX_QUERY_LENGTH} characters`,
			400,
		);
	}
	// Venice types `limit` as an integer; the tool schema allows fractional counts.
	const limit = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const keyOrResolver = params.modelRegistry.resolver(params.model, params.sessionId);
	return withAuth(
		keyOrResolver,
		async apiKey => {
			const configuredHeaders = await params.modelRegistry.resolveModelHeaders(params.model, params.signal);
			const response = await (params.fetch ?? fetch)(`${params.model.baseUrl.replace(/\/+$/, "")}/augment/search`, {
				method: "POST",
				headers: { ...configuredHeaders, Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
				body: JSON.stringify({ query, limit }),
				signal: withHardTimeout(params.signal, params.timeoutMs),
			});
			if (!response.ok) {
				const errorText = await response.text();
				throw (
					classifyProviderHttpError("venice", response.status, errorText) ??
					new SearchProviderError(
						"venice",
						`Venice search error (${response.status}): ${errorText}`,
						response.status,
					)
				);
			}
			let payload: unknown;
			try {
				payload = await response.json();
			} catch {
				throw new SearchProviderError("venice", "Venice search returned invalid JSON", 502);
			}
			return parseVeniceSearch(payload);
		},
		{
			signal: params.signal,
			missingKeyMessage: `Venice credentials not found for selected provider "${params.model.provider}".`,
		},
	);
}

/** Grounding for Venice models: Venice's own web search API on the same key. */
export class VeniceGroundedProvider extends SearchProvider {
	readonly id = "venice";
	readonly label = "Venice";

	isAvailable(authStorage: AuthStorage, model?: Model<Api>): boolean {
		return authStorage.keys.source(model?.provider ?? "venice") !== undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchVenice(params);
	}
}

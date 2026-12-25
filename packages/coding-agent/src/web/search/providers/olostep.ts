/**
 * Olostep Web Search Provider
 *
 * POST https://api.olostep.com/v1/searches with bearer auth (`OLOSTEP_API_KEY`
 * or a stored `olostep` credential).
 * Docs: https://docs.olostep.com/api-reference/searches/create
 */
import { type AuthStorage, withAuth } from "@oh-my-pi/pi-ai";
import type { StructuredQuery } from "../query";
import { parseSearchQuery } from "../query";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import {
	classifyProviderHttpError,
	keywordQuery,
	normalizeHttpUrl,
	normalizeSearchText,
	readLimitedText,
	siteHosts,
	withHardTimeout,
} from "./utils";

const OLOSTEP_SEARCH_URL = "https://api.olostep.com/v1/searches";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 25;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;

interface OlostepSearchBody {
	query: string;
	limit: number;
	/** Keeps Olostep from storing the query and results; the links still come back inline. */
	zero_data_retention: true;
	include_domains?: string[];
	exclude_domains?: string[];
}

interface OlostepLink {
	url?: unknown;
	title?: unknown;
	description?: unknown;
	published_at?: unknown;
}

interface OlostepSearchResponse {
	result?: { links?: unknown } | null;
}

/**
 * `site:` / `-site:` hosts map to `include_domains` / `exclude_domains`. Olostep has
 * no date filter, so `recency` is ignored, and `after:` / `before:` bounds the user
 * typed stay in the query as text while the central post-filter enforces them.
 * Everything else is left to that post-filter.
 */
function buildOlostepBody(parsed: StructuredQuery, limit: number): OlostepSearchBody {
	const terms = [keywordQuery("olostep", parsed, { phrases: true, negation: true })];
	if (parsed.after) terms.push(`after:${parsed.after}`);
	if (parsed.before) terms.push(`before:${parsed.before}`);
	const body: OlostepSearchBody = { query: terms.join(" "), limit, zero_data_retention: true };
	const include = siteHosts(parsed.sites);
	if (include.length > 0) body.include_domains = include;
	const exclude = siteHosts(parsed.excludedSites);
	if (exclude.length > 0) body.exclude_domains = exclude;
	return body;
}

async function callOlostepSearch(
	apiKey: string,
	body: OlostepSearchBody,
	params: SearchParams,
): Promise<OlostepSearchResponse> {
	const response = await (params.fetch ?? fetch)(OLOSTEP_SEARCH_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
		body: JSON.stringify(body),
		signal: withHardTimeout(params.signal, params.timeoutMs),
	});

	if (!response.ok) {
		const errorText = await readLimitedText(response, "olostep", MAX_ERROR_BYTES, true);
		throw (
			classifyProviderHttpError("olostep", response.status, errorText) ??
			new SearchProviderError(
				"olostep",
				`Olostep search API error (${response.status}): ${errorText}`,
				response.status,
			)
		);
	}

	const raw = await readLimitedText(response, "olostep", MAX_RESPONSE_BYTES);
	try {
		return JSON.parse(raw) as OlostepSearchResponse;
	} catch {
		throw new SearchProviderError("olostep", "Olostep search API returned invalid JSON", 500);
	}
}

/** Execute Olostep web search. */
export async function searchOlostep(params: SearchParams): Promise<SearchResponse> {
	const maxResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const body = buildOlostepBody(params.parsedQuery ?? parseSearchQuery(params.query), maxResults);
	const data = await withAuth(
		params.authStorage.keys.resolver("olostep", { sessionId: params.sessionId }),
		key => callOlostepSearch(key, body, params),
		{
			signal: params.signal,
			missingKeyMessage:
				'Olostep credentials not found. Set OLOSTEP_API_KEY or configure an API key for provider "olostep".',
		},
	);

	const links = typeof data === "object" && data !== null ? data.result?.links : undefined;
	if (!Array.isArray(links)) {
		throw new SearchProviderError("olostep", "Olostep search API returned an unexpected response shape", 500);
	}

	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const entry of links as unknown[]) {
		if (typeof entry !== "object" || entry === null) continue;
		const link = entry as OlostepLink;
		const url = normalizeHttpUrl(link.url);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const publishedDate = typeof link.published_at === "string" && link.published_at ? link.published_at : undefined;
		sources.push({
			title: normalizeSearchText(link.title) ?? url,
			url,
			snippet: normalizeSearchText(link.description),
			publishedDate,
			ageSeconds: dateToAgeSeconds(publishedDate),
		});
		if (sources.length === maxResults) break;
	}

	return { provider: "olostep", sources, authMode: "api_key" };
}

/** Search provider for Olostep web search. */
export class OlostepProvider extends SearchProvider {
	readonly id = "olostep";
	readonly label = "Olostep";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.keys.source("olostep") !== undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchOlostep(params);
	}
}

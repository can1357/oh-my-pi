/**
 * Context.dev Web Search Provider
 *
 * POST https://api.context.dev/v1/search with bearer auth (`CONTEXT_DEV_API_KEY`
 * or a stored `context` credential).
 * Docs: https://docs.context.dev/search/web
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

const CONTEXT_SEARCH_URL = "https://api.context.dev/v1/search";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 100;
const MAX_QUERY_CHARS = 500;
const MAX_DOMAIN_FILTERS = 100;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const DAY_MS = 86_400_000;

type Recency = NonNullable<SearchParams["recency"]>;

const RECENCY_DAYS: Record<Recency, number> = {
	day: 1,
	week: 7,
	month: 30,
	year: 365,
};

interface ContextDateFilter {
	from?: string;
	to?: string;
}

interface ContextSearchIndex {
	id: "web";
	includeDomains?: string[];
	excludeDomains?: string[];
	date?: ContextDateFilter;
}

interface ContextSearchBody {
	query: string;
	index: ContextSearchIndex;
	limit: number;
}

interface ContextSearchResult {
	title?: unknown;
	url?: unknown;
	description?: unknown;
	published_at?: unknown;
}

interface ContextSearchResponse {
	results?: unknown;
}

function contextDateFilter(
	parsed: StructuredQuery,
	recency: Recency | undefined,
): ContextDateFilter | undefined {
	if (parsed.after || parsed.before) {
		const date: ContextDateFilter = {};
		if (parsed.after) date.from = parsed.after;
		if (parsed.before) {
			date.to = new Date(Date.parse(parsed.before) - DAY_MS).toISOString().slice(0, 10);
		}
		return date;
	}
	if (recency) {
		const from = new Date(Date.now() - RECENCY_DAYS[recency] * DAY_MS).toISOString().slice(0, 10);
		return { from };
	}
	return undefined;
}

function buildContextBody(
	parsed: StructuredQuery,
	recency: Recency | undefined,
	maxResults: number,
): ContextSearchBody {
	const query = keywordQuery("context", parsed, { phrases: true, negation: true }).slice(0, MAX_QUERY_CHARS);
	const index: ContextSearchIndex = { id: "web" };
	const include = siteHosts(parsed.sites);
	if (include.length > 0) index.includeDomains = include.slice(0, MAX_DOMAIN_FILTERS);
	const exclude = siteHosts(parsed.excludedSites);
	if (exclude.length > 0) index.excludeDomains = exclude.slice(0, MAX_DOMAIN_FILTERS);
	const date = contextDateFilter(parsed, recency);
	if (date) index.date = date;
	return {
		query,
		index,
		limit: maxResults,
	};
}

async function callContextSearch(
	apiKey: string,
	body: ContextSearchBody,
	params: SearchParams,
): Promise<ContextSearchResponse> {
	const response = await (params.fetch ?? fetch)(CONTEXT_SEARCH_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify(body),
		signal: withHardTimeout(params.signal, params.timeoutMs),
	});

	if (!response.ok) {
		const errorText = await readLimitedText(response, "context", MAX_ERROR_BYTES, true);
		throw (
			classifyProviderHttpError("context", response.status, errorText) ??
			new SearchProviderError(
				"context",
				`Context.dev search API error (${response.status}): ${errorText}`,
				response.status,
			)
		);
	}

	const raw = await readLimitedText(response, "context", MAX_RESPONSE_BYTES);
	try {
		return JSON.parse(raw) as ContextSearchResponse;
	} catch {
		throw new SearchProviderError("context", "Context.dev search API returned invalid JSON", 500);
	}
}

/** Execute Context.dev web search. */
export async function searchContext(params: SearchParams): Promise<SearchResponse> {
	const maxResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const body = buildContextBody(
		params.parsedQuery ?? parseSearchQuery(params.query),
		params.recency,
		maxResults,
	);
	const data = await withAuth(
		params.authStorage.keys.resolver("context", { sessionId: params.sessionId }),
		key => callContextSearch(key, body, params),
		{
			signal: params.signal,
			missingKeyMessage:
				'Context.dev credentials not found. Set CONTEXT_DEV_API_KEY or configure an API key for provider "context".',
		},
	);

	if (typeof data !== "object" || data === null || !Array.isArray(data.results)) {
		throw new SearchProviderError("context", "Context.dev search API returned an unexpected response shape", 500);
	}

	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const entry of data.results as unknown[]) {
		if (typeof entry !== "object" || entry === null) continue;
		const result = entry as ContextSearchResult;
		const url = normalizeHttpUrl(result.url);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const publishedDate =
			typeof result.published_at === "string" && result.published_at ? result.published_at : undefined;
		sources.push({
			title: normalizeSearchText(result.title) ?? url,
			url,
			snippet: normalizeSearchText(result.description),
			publishedDate,
			ageSeconds: dateToAgeSeconds(publishedDate),
		});
		if (sources.length === maxResults) break;
	}

	return {
		provider: "context",
		sources,
		authMode: "api_key",
	};
}

/** Search provider for Context.dev web search. */
export class ContextProvider extends SearchProvider {
	readonly id = "context";
	readonly label = "Context.dev";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.keys.source("context") !== undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchContext(params);
	}
}

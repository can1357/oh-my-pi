/**
 * Tavily Web Search Provider
 *
 * Uses Tavily's agent-focused search API to return structured results with an
 * optional synthesized answer. An explicit selection without a credential runs
 * in Tavily's rate-limited keyless mode.
 * Docs: https://docs.tavily.com/documentation/keyless
 */
import {
	type AuthStorage,
	type FetchImpl,
	getEnvApiKey,
	resolveApiKeyOnce,
	seedApiKeyResolver,
	withAuth,
} from "@oh-my-pi/pi-ai";
import { asRecord } from "@oh-my-pi/pi-utils";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../../../web/search/types";
import { formatQuery, parseSearchQuery } from "../query";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, siteHosts, withHardTimeout } from "./utils";

const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const DEFAULT_NUM_RESULTS = 5;
const MAX_NUM_RESULTS = 20;

export interface TavilySearchParams {
	query: string;
	num_results?: number;
	recency?: "day" | "week" | "month" | "year";
	/** `site:` hosts mapped to Tavily's `include_domains`. */
	include_domains?: string[];
	/** `-site:` hosts mapped to Tavily's `exclude_domains`. */
	exclude_domains?: string[];
	/** `after:` inclusive lower bound, ISO `YYYY-MM-DD`, mapped to `start_date`. */
	start_date?: string;
	/** `before:` upper bound, ISO `YYYY-MM-DD`, mapped to `end_date`. */
	end_date?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	fetch?: FetchImpl;
}

interface TavilySearchResponse {
	answer?: unknown;
	results?: unknown;
	request_id?: unknown;
}

function getErrorMessage(value: unknown): string | null {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : null;
	}

	const record = asRecord(value);
	if (!record) return null;

	for (const key of ["detail", "error", "message"]) {
		const message = getErrorMessage(record[key]);
		if (message) return message;
	}

	return null;
}

/** Find Tavily API key through AuthStorage's unified refresh pipeline. */
export async function findApiKey(
	authStorage: AuthStorage,
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	return (await authStorage.keys.get("tavily", sessionId, { signal })) ?? null;
}

/** Exported for testing. Builds the Tavily request body from unified params. */
export function buildRequestBody(params: TavilySearchParams): Record<string, unknown> {
	const numResults = clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	// Tavily's `topic` (general/news/finance) and `time_range` are orthogonal
	// dimensions in the upstream API. Recency is a temporal filter only; it must
	// not narrow the index to news-only, which would break technical queries
	// (release notes, docs, GitHub) whenever a user sets --recency. Always use
	// the default "general" topic and only send `time_range` when recency is set.
	const body: Record<string, unknown> = {
		query: params.query,
		search_depth: "basic",
		max_results: numResults,
		include_answer: "advanced",
		include_raw_content: false,
	};
	if (params.include_domains?.length) {
		body.include_domains = params.include_domains;
	}
	if (params.exclude_domains?.length) {
		body.exclude_domains = params.exclude_domains;
	}
	if (params.start_date) {
		body.start_date = params.start_date;
	}
	if (params.end_date) {
		body.end_date = params.end_date;
	}
	// Explicit before:/after: bounds take precedence over the relative recency
	// window; sending both would over-restrict.
	if (params.recency && !params.start_date && !params.end_date) {
		body.time_range = params.recency;
	}
	return body;
}

/** POST one search: bearer-authenticated with `apiKey`, or in keyless mode without one. */
async function callTavilySearch(apiKey: string | undefined, params: TavilySearchParams): Promise<TavilySearchResponse> {
	const response = await (params.fetch ?? fetch)(TAVILY_SEARCH_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(apiKey ? { Authorization: `Bearer ${apiKey}` } : { "X-Tavily-Access-Mode": "keyless" }),
		},
		body: JSON.stringify(buildRequestBody(params)),
		signal: withHardTimeout(params.signal, params.timeoutMs),
	});

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("tavily", response.status, errorText);
		if (classified) throw classified;
		let message = errorText.trim();
		if (message.length === 0) {
			message = response.statusText;
		} else {
			try {
				message = getErrorMessage(JSON.parse(errorText)) ?? message;
			} catch {
				// Keep raw text fallback.
			}
		}
		throw new SearchProviderError("tavily", `Tavily API error (${response.status}): ${message}`, response.status);
	}

	const payload: unknown = await response.json();
	return asRecord(payload) ?? {};
}

function toSearchResponse(
	response: TavilySearchResponse,
	numResults: number,
	authMode: "api_key" | "keyless",
): SearchResponse {
	const sources: SearchSource[] = [];

	if (Array.isArray(response.results)) {
		for (const value of response.results) {
			const result = asRecord(value);
			if (!result || typeof result.url !== "string" || !result.url) continue;
			const title = typeof result.title === "string" && result.title ? result.title : result.url;
			const snippet = typeof result.content === "string" ? result.content : undefined;
			const publishedDate = typeof result.published_date === "string" ? result.published_date : undefined;
			sources.push({
				title,
				url: result.url,
				snippet,
				publishedDate,
				ageSeconds: dateToAgeSeconds(publishedDate),
			});
		}
	}

	const answer = typeof response.answer === "string" ? response.answer.trim() || undefined : undefined;
	return {
		provider: "tavily",
		answer,
		sources: sources.slice(0, numResults),
		requestId: typeof response.request_id === "string" ? response.request_id : undefined,
		authMode,
	};
}

function hasRenderableResponse(response: SearchResponse): boolean {
	if (response.answer?.trim()) return true;
	return response.sources.length > 0;
}

/** Execute Tavily web search. */
export async function searchTavily(params: SearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const tavilyParams: TavilySearchParams = {
		query: params.query,
		num_results: params.numSearchResults ?? params.limit,
		recency: params.recency,
		signal: params.signal,
		timeoutMs: params.timeoutMs,
		fetch: params.fetch,
	};
	if (parsed.hasDirectives) {
		// Tavily prefers clean natural text; re-emit only phrases and -exclusions.
		tavilyParams.query = formatQuery(parsed, { phrases: true, negation: true });
		const include = siteHosts(parsed.sites);
		const exclude = siteHosts(parsed.excludedSites);
		if (include.length > 0) tavilyParams.include_domains = include;
		if (exclude.length > 0) tavilyParams.exclude_domains = exclude;
		if (parsed.after) tavilyParams.start_date = parsed.after;
		if (parsed.before) tavilyParams.end_date = parsed.before;
	}
	const keyResolver = params.authStorage.keys.resolver("tavily", { sessionId: params.sessionId });
	const apiKey = await resolveApiKeyOnce(keyResolver, params.signal);
	let call: (searchParams: TavilySearchParams) => Promise<TavilySearchResponse>;
	if (apiKey) {
		// Reuse the preflight credential, then let withAuth refresh / rotate on 401/402.
		const seeded = seedApiKeyResolver(apiKey, keyResolver);
		call = searchParams => withAuth(seeded, key => callTavilySearch(key, searchParams), { signal: params.signal });
	} else if (hasTavilyCredential(params.authStorage)) {
		// A configured credential that fails to resolve must not silently downgrade to keyless mode.
		throw new SearchProviderError(
			"tavily",
			"Tavily credentials could not be resolved. Check your configured API key or credential helper.",
		);
	} else if (params.explicit) {
		call = searchParams => callTavilySearch(undefined, searchParams);
	} else {
		throw new SearchProviderError(
			"tavily",
			'Tavily credentials not found. Set TAVILY_API_KEY or configure an API key for provider "tavily".',
		);
	}
	const authMode = apiKey ? "api_key" : "keyless";

	const numResults = clampNumResults(tavilyParams.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const response = toSearchResponse(await call(tavilyParams), numResults, authMode);
	const hasTimeFilter = Boolean(tavilyParams.recency || tavilyParams.start_date || tavilyParams.end_date);
	if (!hasTimeFilter || hasRenderableResponse(response)) {
		return response;
	}

	// Time filters commonly zero out results; retry once without them.
	return toSearchResponse(
		await call({ ...tavilyParams, recency: undefined, start_date: undefined, end_date: undefined }),
		numResults,
		authMode,
	);
}

function hasTavilyCredential(authStorage: AuthStorage): boolean {
	return authStorage.keys.source("tavily") !== undefined || !!getEnvApiKey("tavily");
}

/** Search provider for Tavily web search. */
export class TavilyProvider extends SearchProvider {
	readonly id = "tavily";
	readonly label = "Tavily";

	/** The auto chain admits Tavily only when a credential is configured. */
	isAvailable(authStorage: AuthStorage): boolean {
		return hasTavilyCredential(authStorage);
	}

	/** An explicit `web/tavily` selection works without a credential through keyless mode. */
	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return true;
	}

	/** Without a credential, search runs in Tavily's keyless mode. */
	override isKeyless(authStorage: AuthStorage): boolean {
		return !hasTavilyCredential(authStorage);
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchTavily(params);
	}
}

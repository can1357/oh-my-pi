/**
 * Firecrawl Web Search Providers
 *
 * Calls Firecrawl's web search API and its Developer Index, mapping results
 * into the unified SearchResponse shape used by the web search tool.
 */
import { type AuthStorage, type FetchImpl, resolveApiKeyOnce, seedApiKeyResolver, withAuth } from "@oh-my-pi/pi-ai";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../../../web/search/types";
import { configuredFirecrawlBaseUrl, FIRECRAWL_DEFAULT_BASE_URL, resolveFirecrawlUrl } from "../../firecrawl";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery, type QuerySyntax, type StructuredQuery } from "../query";
import { clampNumResults } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 100;

const RECENCY_TBS: Record<NonNullable<SearchParams["recency"]>, string> = {
	day: "qdr:d",
	week: "qdr:w",
	month: "qdr:m",
	year: "qdr:y",
};

export interface FirecrawlSearchParams {
	query: string;
	num_results?: number;
	recency?: SearchParams["recency"];
	/** Explicit `tbs` (custom date range); takes precedence over `recency`. */
	tbs?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	fetch?: FetchImpl;
}

interface FirecrawlWebResult {
	title?: string | null;
	url?: string | null;
	description?: string | null;
	snippet?: string | null;
	markdown?: string | null;
}

interface FirecrawlSearchResponse {
	success?: boolean;
	error?: string | null;
	id?: string | null;
	data?:
		| FirecrawlWebResult[]
		| {
				web?: FirecrawlWebResult[] | null;
				news?: FirecrawlWebResult[] | null;
				images?: FirecrawlWebResult[] | null;
		  }
		| null;
	results?: FirecrawlWebResult[] | null;
}

/** Resolve Firecrawl API key through the shared auth storage pipeline. */
export function findApiKey(
	authStorage: AuthStorage,
	sessionId?: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	return authStorage.keys.get("firecrawl", sessionId, { signal });
}

function buildRequestBody(params: FirecrawlSearchParams): Record<string, unknown> {
	const body: Record<string, unknown> = {
		query: params.query,
		limit: clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
		sources: [{ type: "web" }],
	};
	const tbs = params.tbs ?? (params.recency ? RECENCY_TBS[params.recency] : undefined);
	if (tbs) {
		body.tbs = tbs;
	}
	return body;
}

async function callFirecrawlSearch(
	apiKey: string | undefined,
	params: FirecrawlSearchParams,
): Promise<FirecrawlSearchResponse> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	if (apiKey) {
		headers.Authorization = `Bearer ${apiKey}`;
	}
	const response = await (params.fetch ?? fetch)(resolveFirecrawlUrl("/search"), {
		method: "POST",
		headers,
		body: JSON.stringify(buildRequestBody(params)),
		signal: withHardTimeout(params.signal, params.timeoutMs),
	});

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("firecrawl", response.status, errorText);
		if (classified) throw classified;
		throw new SearchProviderError(
			"firecrawl",
			`Firecrawl API error (${response.status}): ${errorText}`,
			response.status,
		);
	}

	const data = (await response.json()) as FirecrawlSearchResponse;
	if (data.success === false) {
		throw new SearchProviderError("firecrawl", data.error?.trim() || "Firecrawl request failed");
	}
	return data;
}

/** ISO `YYYY-MM-DD` to Google `MM/DD/YYYY` for `tbs=cdr` custom date ranges. */
function toGoogleDate(iso: string): string {
	const [year, month, day] = iso.split("-");
	return `${month}/${day}/${year}`;
}

/**
 * Map explicit `before:`/`after:` bounds to a Firecrawl `tbs` custom date
 * range (`cdr:1,cd_min:MM/DD/YYYY,cd_max:MM/DD/YYYY`), or undefined when the
 * query carries no absolute date bounds.
 */
function buildDateTbs(parsed: StructuredQuery): string | undefined {
	if (!parsed.after && !parsed.before) return undefined;
	const parts = ["cdr:1"];
	if (parsed.after) parts.push(`cd_min:${toGoogleDate(parsed.after)}`);
	if (parsed.before) parts.push(`cd_max:${toGoogleDate(parsed.before)}`);
	return parts.join(",");
}

function getWebResults(data: FirecrawlSearchResponse): FirecrawlWebResult[] {
	if (Array.isArray(data.data)) return data.data;
	if (data.data && Array.isArray(data.data.web)) return data.data.web;
	return data.results ?? [];
}
/**
 * Resolve the Firecrawl credential once and run `call` with it, or keyless when
 * no credential is configured. A configured credential that cannot be read
 * fails the search rather than silently downgrading to hosted keyless mode,
 * unless a self-hosted endpoint makes the search credential-free anyway. For a
 * hosted-only endpoint (`hostedOnly`; the Developer Index) a self-hosted base
 * means the configured credential belongs to that server, so it is never sent
 * to the hosted API and the search runs keyless instead.
 */
async function withFirecrawlKey<T>(
	params: SearchParams,
	provider: "firecrawl" | "firecrawl-dev",
	call: (apiKey: string | undefined) => Promise<T>,
	{ hostedOnly }: { hostedOnly: boolean },
): Promise<{ data: T; apiKey: string | undefined }> {
	const selfHosted = configuredFirecrawlBaseUrl() !== undefined;
	if (hostedOnly && selfHosted) {
		return { data: await call(undefined), apiKey: undefined };
	}
	const keyResolver = params.authStorage.keys.resolver("firecrawl", { sessionId: params.sessionId });
	const apiKey = await resolveApiKeyOnce(keyResolver, params.signal);
	if (apiKey) {
		// Reuse the preflight credential for the initial authenticated attempt.
		const data = await withAuth(seedApiKeyResolver(apiKey, keyResolver), key => call(key), { signal: params.signal });
		return { data, apiKey };
	}
	if (params.authStorage.keys.source("firecrawl") !== undefined && !selfHosted) {
		throw new SearchProviderError(
			provider,
			"Firecrawl credentials could not be resolved. Check your configured API key or credential helper.",
		);
	}
	return { data: await call(undefined), apiKey: undefined };
}

/** Execute Firecrawl web search. */
export async function searchFirecrawl(params: SearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	let query = params.query;
	let tbs: string | undefined;
	if (parsed.hasDirectives) {
		// Firecrawl search is SERP-backed: the query supports Google operators
		// (site:, inurl:, intitle:, quotes, -, OR). Absolute date bounds move to
		// the native tbs param and are stripped from the query string.
		tbs = buildDateTbs(parsed);
		query = formatQuery(parsed, tbs ? { ...GOOGLE_QUERY_SYNTAX, dateRange: false } : GOOGLE_QUERY_SYNTAX);
	}
	const firecrawlParams: FirecrawlSearchParams = {
		query,
		num_results: params.numSearchResults ?? params.limit,
		recency: params.recency,
		tbs,
		signal: params.signal,
		timeoutMs: params.timeoutMs,
		fetch: params.fetch,
	};
	const numResults = clampNumResults(firecrawlParams.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);

	const { data, apiKey: resolvedKey } = await withFirecrawlKey(
		params,
		"firecrawl",
		key => callFirecrawlSearch(key, firecrawlParams),
		{ hostedOnly: false },
	);

	const sources: SearchSource[] = [];

	for (const result of getWebResults(data)) {
		if (!result.url) continue;
		sources.push({
			title: result.title ?? result.url,
			url: result.url,
			snippet: result.description ?? result.snippet ?? result.markdown ?? undefined,
		});
	}

	return {
		provider: "firecrawl",
		sources: sources.slice(0, numResults),
		requestId: data.id ?? undefined,
		authMode: resolvedKey ? "api_key" : "keyless",
	};
}

/** Search provider for Firecrawl web search. */
export class FirecrawlProvider extends SearchProvider {
	readonly id = "firecrawl";
	readonly label = "Firecrawl";

	/** Always available: without a credential or self-hosted endpoint, search runs in keyless mode. */
	isAvailable(_authStorage: AuthStorage): boolean {
		return true;
	}

	/** Keyless unless a credential or a self-hosted endpoint is configured. */
	override isKeyless(authStorage: AuthStorage): boolean {
		return authStorage.keys.source("firecrawl") === undefined && configuredFirecrawlBaseUrl() === undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchFirecrawl(params);
	}
}

// Developer Index: GitHub issues, merged pull requests, READMEs and curated docs.

const DEVELOPER_PASSAGES = 2;
const DEVELOPER_SNIPPET_CHARS = 2_000;
/** Repository result types; `repos` cannot scope the documentation half, so a repo-scoped search drops it. */
const DEVELOPER_REPO_TYPES = "issue,pull_request,readme";
/** The index takes a natural-language question: quoted phrases pass through, other operators are stripped. */
const DEVELOPER_QUERY_SYNTAX: QuerySyntax = { phrases: true };

interface FirecrawlDeveloperResult {
	url?: string | null;
	title?: string | null;
	passages?: Array<{ text?: string | null }> | null;
}

interface FirecrawlDeveloperResponse {
	success?: boolean;
	error?: string | null;
	results?: FirecrawlDeveloperResult[] | null;
}

/** `owner/repo` slugs named by `site:github.com/<owner>/<repo>` directives. */
function githubRepos(sites: readonly string[]): string[] {
	const repos = new Set<string>();
	for (const site of sites) {
		const [host, owner, repo] = site.split("/");
		if ((host === "github.com" || host === "www.github.com") && owner && repo) repos.add(`${owner}/${repo}`);
	}
	return [...repos];
}

async function callFirecrawlDeveloper(
	apiKey: string | undefined,
	query: URLSearchParams,
	params: SearchParams,
): Promise<FirecrawlDeveloperResponse> {
	// The Developer Index is hosted-only: a curated content index self-hosted Firecrawl does not serve, so FIRECRAWL_BASE_URL must not redirect it.
	const response = await (params.fetch ?? fetch)(`${FIRECRAWL_DEFAULT_BASE_URL}/search/developer?${query}`, {
		headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
		signal: withHardTimeout(params.signal, params.timeoutMs),
	});
	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("firecrawl-dev", response.status, errorText);
		if (classified) throw classified;
		throw new SearchProviderError(
			"firecrawl-dev",
			`Firecrawl Developer Index error (${response.status}): ${errorText}`,
			response.status,
		);
	}
	const data = (await response.json()) as FirecrawlDeveloperResponse;
	if (data.success === false) {
		throw new SearchProviderError("firecrawl-dev", data.error?.trim() || "Firecrawl Developer Index request failed");
	}
	return data;
}

/**
 * Search Firecrawl's Developer Index (`GET /v2/search/developer`): ranked
 * GitHub issues, merged pull requests, READMEs and curated documentation with
 * their matched passages in Markdown. Works keyless; a Firecrawl credential
 * raises the rate limit. `site:github.com/<owner>/<repo>` scopes the search to
 * that repository. The index has no date filter, so `recency` is ignored.
 */
export async function searchFirecrawlDeveloper(params: SearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const numResults = clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const query = new URLSearchParams({
		query: parsed.hasDirectives ? formatQuery(parsed, DEVELOPER_QUERY_SYNTAX) : params.query,
		k: String(numResults),
		passages: String(DEVELOPER_PASSAGES),
	});
	const repos = githubRepos(parsed.sites);
	if (repos.length > 0) {
		query.set("repos", repos.join(","));
		query.set("types", DEVELOPER_REPO_TYPES);
	}

	const { data, apiKey: resolvedKey } = await withFirecrawlKey(
		params,
		"firecrawl-dev",
		key => callFirecrawlDeveloper(key, query, params),
		{ hostedOnly: true },
	);

	const sources: SearchSource[] = [];
	for (const result of data.results ?? []) {
		if (!result.url) continue;
		const passages = (result.passages ?? [])
			.map(passage => passage.text?.trim())
			.filter(Boolean)
			.join("\n\n");
		sources.push({
			title: result.title?.trim() || result.url,
			url: result.url,
			snippet: passages.slice(0, DEVELOPER_SNIPPET_CHARS) || undefined,
		});
	}
	return {
		provider: "firecrawl-dev",
		sources: sources.slice(0, numResults),
		authMode: resolvedKey ? "api_key" : "keyless",
	};
}

/** Search provider for Firecrawl's Developer Index, a vertical engine for coding questions. */
export class FirecrawlDeveloperProvider extends SearchProvider {
	readonly id = "firecrawl-dev";
	readonly label = "Firecrawl Developer Index";

	isAvailable(_authStorage: AuthStorage): boolean {
		return true;
	}

	/** Keyless when no hosted-usable credential exists: either none is configured, or a self-hosted endpoint makes the configured one belong to that server. */
	override isKeyless(authStorage: AuthStorage): boolean {
		return authStorage.keys.source("firecrawl") === undefined || configuredFirecrawlBaseUrl() !== undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchFirecrawlDeveloper(params);
	}
}

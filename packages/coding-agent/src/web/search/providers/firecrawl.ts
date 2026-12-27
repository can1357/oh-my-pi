/**
 * Firecrawl Web Search Providers
 *
 * Calls Firecrawl's web search API and its Developer Index, mapping results
 * into the unified SearchResponse shape used by the web search tool.
 */
import { type AuthStorage, type FetchImpl, resolveApiKeyOnce, seedApiKeyResolver, withAuth } from "@oh-my-pi/pi-ai";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../../../web/search/types";
import {
	configuredFirecrawlBaseUrl,
	FIRECRAWL_DEFAULT_BASE_URL,
	isFirecrawlSelfHosted,
	resolveFirecrawlUrl,
} from "../../firecrawl";
import {
	formatQuery,
	GOOGLE_QUERY_SYNTAX,
	matchesSite,
	parseSearchQuery,
	type QuerySyntax,
	scopeConstraints,
	type StructuredQuery,
} from "../query";
import { clampNumResults } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, mergeHalves, withHardTimeout } from "./utils";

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
	if (hostedOnly && isFirecrawlSelfHosted()) {
		return { data: await call(undefined), apiKey: undefined };
	}
	const keyResolver = params.authStorage.keys.resolver("firecrawl", { sessionId: params.sessionId });
	const apiKey = await resolveApiKeyOnce(keyResolver, params.signal);
	if (apiKey) {
		// Reuse the preflight credential for the initial authenticated attempt.
		const data = await withAuth(seedApiKeyResolver(apiKey, keyResolver), key => call(key), { signal: params.signal });
		return { data, apiKey };
	}
	if (
		params.authStorage.keys.source("firecrawl") !== undefined &&
		(hostedOnly || configuredFirecrawlBaseUrl() === undefined)
	) {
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
/** Result types that can match a repository `site:`, by the path segment after the repository. */
const DEVELOPER_REPO_TYPES = new Map<string | undefined, readonly string[]>([
	[undefined, ["issue", "pull_request", "readme"]],
	["issues", ["issue"]],
	["pull", ["pull_request"]],
]);
/** The index takes a natural-language question: quoted phrases pass through, other operators are stripped. */
const DEVELOPER_QUERY_SYNTAX: QuerySyntax = { phrases: true };

interface FirecrawlDeveloperResult {
	/** `<type>:<reference>`, e.g. `pull_request:oven-sh/bun#19564`. */
	id?: string | null;
	url?: string | null;
	title?: string | null;
	passages?: Array<{ text?: string | null }> | null;
}

interface FirecrawlDeveloperResponse {
	success?: boolean;
	error?: string | null;
	results?: FirecrawlDeveloperResult[] | null;
	/** Requested repositories; `canonicalRepo` is set when the requested slug was renamed or transferred. */
	repos?: Array<{ repo?: string | null; canonicalRepo?: string | null }> | null;
}

/** A `site:github.com/<owner>/<repo>[/issues|/pull]` directive the index can search natively. */
interface DeveloperRepoScope {
	site: string;
	host: string;
	repo: string;
	types: readonly string[];
}

/** Owner or repository name; the API rejects a request whose `repos` holds anything else. */
const GITHUB_SLUG_SEGMENT = /^[\w.-]+$/;

/**
 * Map `site:` values to repository scopes. Other hosts are skipped: only
 * documentation can match them, and it needs a request without `repos`.
 * A GitHub value the `repos` filter cannot express leaves the whole search
 * unscoped (empty result), and the central `site:` filter enforces the sites.
 */
function developerRepoScopes(sites: readonly string[]): DeveloperRepoScope[] {
	const scopes: DeveloperRepoScope[] = [];
	for (const site of sites) {
		const [host, owner, repo, section] = site.split("/");
		if (host !== "github.com" && host !== "www.github.com") continue;
		const types = DEVELOPER_REPO_TYPES.get(section);
		if (!types || !GITHUB_SLUG_SEGMENT.test(owner ?? "") || !GITHUB_SLUG_SEGMENT.test(repo ?? "")) return [];
		scopes.push({ site, host, repo: `${owner}/${repo}`, types });
	}
	return scopes;
}

/**
 * Address of a result under the `site:` value that asked for it, when its own
 * URL does not match one: the index answers a renamed repository under its
 * canonical slug, and always on `github.com`.
 */
function developerAliasUrl(
	url: string,
	scopes: readonly DeveloperRepoScope[],
	canonicalRepos: ReadonlyMap<string, string>,
): string | undefined {
	if (scopes.some(scope => matchesSite(url, scope.site))) return undefined;
	const match = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+)(.*)$/.exec(url);
	if (!match) return undefined;
	const repo = match[1].toLowerCase();
	for (const scope of scopes) {
		if ((canonicalRepos.get(scope.repo) ?? scope.repo) !== repo) continue;
		const aliasUrl = `https://${scope.host}/${scope.repo}${match[2]}`;
		if (matchesSite(aliasUrl, scope.site)) return aliasUrl;
	}
	return undefined;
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
 * that repository; other sites named next to it add a documentation request.
 * The index has no date filter, so `recency` is ignored.
 */
export async function searchFirecrawlDeveloper(params: SearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const numResults = clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const query = new URLSearchParams({
		query: parsed.hasDirectives ? formatQuery(parsed, DEVELOPER_QUERY_SYNTAX) : params.query,
		k: String(numResults),
		passages: String(DEVELOPER_PASSAGES),
	});
	const scopes = developerRepoScopes(parsed.sites);
	const queries = [query];
	if (scopes.length > 0) {
		// A request with `repos` returns no documentation, so other sites need their own.
		if (scopes.length < parsed.sites.length) {
			const docsQuery = new URLSearchParams(query);
			docsQuery.set("types", "doc");
			queries.push(docsQuery);
		}
		query.set("repos", [...new Set(scopes.map(scope => scope.repo))].join(","));
		query.set("types", [...new Set(scopes.flatMap(scope => scope.types))].join(","));
	}

	const { data: responses, apiKey: resolvedKey } = await withFirecrawlKey(
		params,
		"firecrawl-dev",
		key => Promise.all(queries.map(entry => callFirecrawlDeveloper(key, entry, params))),
		{ hostedOnly: true },
	);

	const canonicalRepos = new Map<string, string>();
	for (const { repo, canonicalRepo } of responses.flatMap(response => response.repos ?? [])) {
		if (repo && canonicalRepo) canonicalRepos.set(repo.toLowerCase(), canonicalRepo.toLowerCase());
	}
	const toSource = (result: FirecrawlDeveloperResult): SearchSource[] => {
		if (!result.url) return [];
		// The index lists pull requests under `/issues/<n>`.
		const url = result.id?.startsWith("pull_request:")
			? result.url.replace(/^(https:\/\/github\.com\/[^/]+\/[^/]+)\/issues\//, "$1/pull/")
			: result.url;
		const aliasUrl = developerAliasUrl(url, scopes, canonicalRepos);
		const passages = (result.passages ?? [])
			.map(passage => passage.text?.trim())
			.filter(Boolean)
			.join("\n\n");
		return [
			{
				title: result.title?.trim() || url,
				url,
				...(aliasUrl === undefined ? {} : { aliasUrl }),
				snippet: passages.slice(0, DEVELOPER_SNIPPET_CHARS) || undefined,
			},
		];
	};
	const [results, docs] = responses.map(response => (response.results ?? []).flatMap(toSource));
	let sources = results;
	const scope = docs && scopeConstraints(parsed);
	if (scope) {
		// The documentation request spans every indexed site, so only results in scope may take slots.
		// With none in scope, the unfiltered lists let the central filter report the miss.
		sources = mergeHalves(results.filter(scope.matches), docs.filter(scope.matches), numResults);
		if (sources.length === 0) sources = [...results, ...docs];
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
		return authStorage.keys.source("firecrawl") === undefined || isFirecrawlSelfHosted();
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchFirecrawlDeveloper(params);
	}
}

import { type ApiKey, type AuthStorage, type FetchImpl, withAuth } from "@oh-my-pi/pi-ai";
import { isRecord, USER_AGENT } from "@oh-my-pi/pi-utils";
import { callMCP } from "../../../mcp/json-rpc";
import type { SearchResponse } from "../types";
import { SearchProviderError } from "../../../web/search/types";
import {
	PARALLEL_SEARCH_URL,
	ParallelApiError,
	type ParallelSearchResult,
	parseParallelErrorResponse,
	parseParallelJsonResponse,
	parseParallelSearchPayload,
} from "../../parallel";
import { formatQuery, parseSearchQuery, scopeConstraints, type StructuredQuery } from "../query";
import { clampNumResults, recencyAfterDate } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, siteHosts, toSearchSources, withHardTimeout } from "./utils";

const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 40;
/** GA caps excerpts across all results; the beta cap was 10k chars per result, so keep that for the default count. */
const MAX_EXCERPT_CHARS_TOTAL = DEFAULT_NUM_RESULTS * 10_000;
const PARALLEL_MCP_URL = "https://mcp.parallel.ai/mcp";

/** Query-string caps for Parallel: natural-language objective, no field operators. */
const PARALLEL_QUERY_SYNTAX = { phrases: true, negation: true, or: true } as const;
/** Public MCP accepts search operators in search_queries instead of REST source_policy. */
const PARALLEL_MCP_QUERY_SYNTAX = { ...PARALLEL_QUERY_SYNTAX, site: true, dateRange: true } as const;

/** Parallel `source_policy`: bare-host allow/deny lists + freshness floor. */
interface ParallelSourcePolicy {
	include_domains?: string[];
	exclude_domains?: string[];
	after_date?: string;
}

interface ParallelMcpToolResult {
	structuredContent?: unknown;
	content?: Array<{ type: string; text?: string }>;
	isError?: boolean;
}

/** Narrow an MCP `tools/call` result to the fields the keyless search path reads. */
function toMcpToolResult(result: unknown): ParallelMcpToolResult | undefined {
	if (!isRecord(result)) return undefined;
	const content = Array.isArray(result.content)
		? result.content.filter(
				(item): item is { type: string; text?: string } => isRecord(item) && typeof item.type === "string",
			)
		: undefined;
	return { structuredContent: result.structuredContent, content, isError: result.isError === true };
}

/**
 * Map parsed `site:`/`-site:`/`after:` directives and the relative recency
 * option onto Parallel's `source_policy`. An explicit `after:` bound wins.
 * Per Parallel docs, `exclude_domains` is ignored when `include_domains` is
 * set, so exclusions are only sent without an allow list (the central lenient
 * filter enforces them regardless).
 */
function toSourcePolicy(parsed: StructuredQuery, recency?: SearchParams["recency"]): ParallelSourcePolicy | undefined {
	const policy: ParallelSourcePolicy = {};
	const include = siteHosts(parsed.sites);
	const exclude = siteHosts(parsed.excludedSites);
	if (include.length) policy.include_domains = include;
	else if (exclude.length) policy.exclude_domains = exclude;
	if (parsed.after) policy.after_date = parsed.after;
	else if (recency) policy.after_date = recencyAfterDate(recency);
	return policy.include_domains || policy.exclude_domains || policy.after_date ? policy : undefined;
}

/** Anonymous public MCP search. Sends only the query: no session or model identifiers. */
async function searchWithPublicMcp(
	objective: string,
	queries: string[],
	params: {
		signal?: AbortSignal;
		timeoutMs?: number;
		fetch?: FetchImpl;
	},
): Promise<ParallelSearchResult> {
	const mcpResponse = await callMCP(
		PARALLEL_MCP_URL,
		"tools/call",
		{
			name: "web_search",
			arguments: {
				objective,
				search_queries: queries,
			},
		},
		{
			fetch: params.fetch,
			headers: { "User-Agent": USER_AGENT },
			signal: withHardTimeout(params.signal, params.timeoutMs),
			onHttpError(response, errorText) {
				const classified = classifyProviderHttpError("parallel", response.status, errorText);
				if (classified) return classified;
				if (response.status === 429) {
					return new SearchProviderError(
						"parallel",
						"parallel: MCP rate limit reached (429); configure a Parallel API key for higher limits",
						response.status,
					);
				}
				return new SearchProviderError(
					"parallel",
					`Parallel MCP request failed (${response.status}): ${errorText}`,
					response.status,
				);
			},
			onParseError: () => new SearchProviderError("parallel", "Failed to parse Parallel MCP response"),
		},
	);

	if (mcpResponse.error) {
		throw new SearchProviderError("parallel", `Parallel MCP error: ${mcpResponse.error.message}`);
	}
	const result = toMcpToolResult(mcpResponse.result);
	if (result?.isError) {
		const message = result.content?.find(item => item.type === "text" && typeof item.text === "string")?.text?.trim();
		throw new SearchProviderError("parallel", message || "Parallel MCP returned an error");
	}
	if (result?.structuredContent !== undefined) {
		return parseParallelSearchPayload(result.structuredContent, { parseMetadata: false });
	}
	for (const item of result?.content ?? []) {
		if (item.type !== "text" || typeof item.text !== "string") continue;
		let payload: unknown;
		try {
			payload = JSON.parse(item.text);
		} catch {
			continue;
		}
		return parseParallelSearchPayload(payload, { parseMetadata: false });
	}

	if (result) {
		return parseParallelSearchPayload({ results: [] }, { parseMetadata: false });
	}

	throw new SearchProviderError("parallel", "Parallel MCP search returned an unexpected response shape.");
}

async function searchWithAuthStorage(
	objective: string,
	queries: string[],
	params: {
		signal?: AbortSignal;
		timeoutMs?: number;
		fetch?: FetchImpl;
		mcpQuery: string;
	},
	authStorage: AuthStorage,
	sessionId?: string,
	sourcePolicy?: ParallelSourcePolicy,
): Promise<ParallelSearchResult> {
	const hasConfiguredAuth = authStorage.keys.source("parallel") !== undefined;
	const apiKey = await authStorage.keys.get("parallel", sessionId, { signal: params.signal });
	if (!apiKey) {
		// A failed credential lookup must not admit anonymous search to the automatic chain.
		if (hasConfiguredAuth) {
			throw new ParallelApiError(
				"Parallel credentials could not be resolved. Check your configured API key or credential helper.",
			);
		}
		return searchWithPublicMcp(objective, [params.mcpQuery], params);
	}

	// Drive the (already-present) credential through the central force-refresh /
	// sibling-rotate retry policy. The `ParallelApiError` thrown below carries a
	// `statusCode`, which `withAuth`'s default classifier reads to detect a
	// retryable 401 / usage-limit.
	const keyOrResolver: ApiKey = authStorage.keys.resolver("parallel", { sessionId });
	return withAuth(
		keyOrResolver,
		async key => {
			const response = await (params.fetch ?? fetch)(PARALLEL_SEARCH_URL, {
				method: "POST",
				headers: {
					Accept: "application/json",
					"Content-Type": "application/json",
					"x-api-key": key,
				},
				body: JSON.stringify({
					objective,
					search_queries: queries,
					mode: "fast",
					max_chars_total: MAX_EXCERPT_CHARS_TOTAL,
					...(sourcePolicy && { advanced_settings: { source_policy: sourcePolicy } }),
				}),
				signal: withHardTimeout(params.signal, params.timeoutMs),
			});

			if (!response.ok) {
				throw parseParallelErrorResponse(response.status, await response.text());
			}

			const payload = await parseParallelJsonResponse(response, "search");
			return parseParallelSearchPayload(payload, { parseMetadata: false });
		},
		{ signal: params.signal },
	);
}

export async function searchParallel(
	params: {
		query: string;
		num_results?: number;
		/** Ranking goal sent as `objective`; the query then goes only into `search_queries`. */
		objective?: string;
		recency?: SearchParams["recency"];
		signal?: AbortSignal;
		timeoutMs?: number;
		fetch?: FetchImpl;
		parsedQuery?: StructuredQuery;
	},
	authStorage: AuthStorage,
	sessionId?: string,
): Promise<SearchResponse> {
	const numResults = clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	// Directives are removed only where Parallel has a native equivalent.
	const query = parsed.hasDirectives ? formatQuery(parsed, PARALLEL_QUERY_SYNTAX) : params.query;
	const sourcePolicy = toSourcePolicy(parsed, params.recency);
	const rawMcpQuery = parsed.hasDirectives ? formatQuery(parsed, PARALLEL_MCP_QUERY_SYNTAX) : params.query;
	const mcpQuery =
		!parsed.after && sourcePolicy?.after_date ? `${rawMcpQuery} after:${sourcePolicy.after_date}` : rawMcpQuery;

	try {
		const result = await searchWithAuthStorage(
			params.objective?.trim() || query,
			[query],
			{
				signal: params.signal,
				timeoutMs: params.timeoutMs,
				fetch: params.fetch,
				mcpQuery,
			},
			authStorage,
			sessionId,
			sourcePolicy,
		);

		// `source_policy` takes bare domains and the request carries no result count, so the
		// response can lead with results outside a `site:` path or `inurl:`. Keep in-scope results
		// ahead of the cut; the central scope filter discards the rest regardless.
		const scope = scopeConstraints(parsed);
		const ranked = scope
			? [...result.sources.filter(scope.matches), ...result.sources.filter(source => !scope.matches(source))]
			: result.sources;
		return {
			provider: "parallel",
			sources: toSearchSources(ranked, numResults),
			requestId: result.requestId,
		};
	} catch (err) {
		if (err instanceof ParallelApiError) {
			if (typeof err.statusCode === "number") {
				const classified = classifyProviderHttpError("parallel", err.statusCode, err.message);
				if (classified) throw classified;
			}
			throw new SearchProviderError("parallel", err.message, err.statusCode);
		}
		throw err;
	}
}

export class ParallelProvider extends SearchProvider {
	readonly id = "parallel";
	readonly label = "Parallel";

	/** Always available: without a credential, search runs through the keyless public MCP. */
	isAvailable(_authStorage: AuthStorage): boolean {
		return true;
	}

	override isKeyless(authStorage: AuthStorage): boolean {
		return authStorage.keys.source("parallel") === undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchParallel(
			{
				query: params.query,
				num_results: params.numSearchResults ?? params.limit,
				objective: params.objective,
				recency: params.recency,
				signal: params.signal,
				timeoutMs: params.timeoutMs,
				fetch: params.fetch,
				parsedQuery: params.parsedQuery,
			},
			params.authStorage,
			params.sessionId,
		);
	}
}

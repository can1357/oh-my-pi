import { type ApiKey, type AuthStorage, type FetchImpl, withAuth } from "@oh-my-pi/pi-ai";
import { assertProviderEnabled } from "@oh-my-pi/pi-ai/oauth";
import { STENCIL_SEARCH_URL_ENV, stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { CLIENT_IDENTITY, errorMessage, isRecord, logger, USER_AGENT } from "@oh-my-pi/pi-utils";
import { STENCIL_CLIENT_HEADER, STENCIL_SESSION_HEADER, STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import { callMCP } from "../../../mcp/json-rpc";
import { peekStencilAuth, StencilCredential } from "../../../stencil/credential";
import { ternStencilToken } from "../../../stencil/tern";
import { SEARCH_PROVIDER_LABELS, SearchProviderError, type SearchResponse } from "../types";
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

type ParallelRoute = "parallel" | "stencil-parallel" | "parallel-api";

const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 40;
/** GA caps excerpts across all results; the beta cap was 10k chars per result, so keep that for the default count. */
const MAX_EXCERPT_CHARS_TOTAL = DEFAULT_NUM_RESULTS * 10_000;
const PARALLEL_MCP_URL = "https://mcp.parallel.ai/mcp";

/** Query-string caps for Parallel: natural-language objective, no field operators. */
const PARALLEL_QUERY_SYNTAX = { phrases: true, negation: true, or: true } as const;
/** Public MCP accepts search operators in search_queries instead of REST source_policy. */
const PARALLEL_MCP_QUERY_SYNTAX = { ...PARALLEL_QUERY_SYNTAX, site: true, dateRange: true } as const;
/** How long the Stencil route stays off after Cloud refused the account access (401/403) or has no route (404). */
const STENCIL_ACCESS_PAUSE_MS = 6 * 60 * 60_000;
/** How long it stays off after spent credits, plan or budget limits, or an unconfigured route, absent Retry-After. */
const STENCIL_LIMIT_PAUSE_MS = 10 * 60_000;

/** Parallel `source_policy`: bare-host allow/deny lists + freshness floor. */
interface ParallelSourcePolicy {
	include_domains?: string[];
	exclude_domains?: string[];
	after_date?: string;
}

/** The Stencil credential Cloud last refused for search in this process, and until when the route stays off for it. */
let stencilPause: { token: string; until: number } | undefined;

function stencilPaused(token: string): boolean {
	return stencilPause !== undefined && stencilPause.token === token && Date.now() < stencilPause.until;
}

/**
 * Whether Stencil Cloud may carry a search without a Parallel key: a Stencil credential exists (`STENCIL_API_KEY`,
 * the stencil.so login, or Tern's account, which is unknown until Tern is asked) and Cloud has not refused it lately.
 */
function stencilRouteOpen(authStorage: AuthStorage): boolean {
	const auth = peekStencilAuth(authStorage);
	if (auth.status === "unknown") return true;
	return auth.status === "present" && !(auth.token && stencilPaused(auth.token));
}

/**
 * How long Cloud's refusal keeps searches off the Stencil route: hours when the account has no Cloud access or
 * Cloud no `/v1/search`, Retry-After (else minutes) when credits, plan or budget limits are spent or the route is
 * unconfigured, and not at all for a transient failure.
 */
function stencilPauseMs(status: number, code: string | null, retryAfter: string | null): number {
	if (status === 401 || status === 403 || status === 404) return STENCIL_ACCESS_PAUSE_MS;
	if (status === 402 || (status === 429 && code !== "rate_limited") || code === "product_unavailable") {
		const seconds = Number(retryAfter);
		return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : STENCIL_LIMIT_PAUSE_MS;
	}
	return 0;
}

/** Cloud's `{"error": {"type", "message"}}`, else the start of whatever answered in Cloud's place. */
function cloudRefusal(text: string): { code: string | null; message: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { code: null, message: text.slice(0, 300) };
	}
	const error = isRecord(parsed) ? parsed.error : undefined;
	if (!isRecord(error)) return { code: null, message: text.slice(0, 300) };
	return {
		code: typeof error.type === "string" ? error.type : null,
		message: typeof error.message === "string" ? error.message : text.slice(0, 300),
	};
}

/** Parallel's REST search body, which Stencil Cloud forwards unchanged. */
function searchBody(objective: string, queries: string[], sourcePolicy?: ParallelSourcePolicy): string {
	return JSON.stringify({
		objective,
		search_queries: queries,
		mode: "fast",
		max_chars_total: MAX_EXCERPT_CHARS_TOTAL,
		...(sourcePolicy && { advanced_settings: { source_policy: sourcePolicy } }),
	});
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

/**
 * Search through Stencil Cloud's `POST /v1/search` on the Stencil credential: Parallel's Search API on Stencil's key,
 * billed to the Stencil account. Only automatic Parallel may continue to public MCP on a Cloud refusal.
 */
async function searchWithStencil(
	body: string,
	params: { provider: ParallelRoute; signal?: AbortSignal; timeoutMs?: number; fetch?: FetchImpl },
	authStorage: AuthStorage,
	sessionId: string | undefined,
): Promise<ParallelSearchResult | undefined> {
	const pinned = params.provider === "stencil-parallel";
	let token: string | null;
	try {
		if (pinned && sessionId !== undefined) {
			// A restricted session must resolve an allowed account or fail before consulting Tern.
			assertProviderEnabled(STREAM_AUTH_PROVIDER);
			const credential = await authStorage.keys.getWithCredential(STREAM_AUTH_PROVIDER, sessionId, {
				signal: params.signal,
			});
			token = credential?.apiKey.trim() || (await ternStencilToken());
		} else {
			token = await new StencilCredential(authStorage).resolve();
		}
	} catch (error) {
		if (pinned) throw error;
		// A failed refresh or an unreachable Tern leaves the search to Parallel itself.
		logger.debug("parallel: no Stencil credential for search", { error: errorMessage(error) });
		return undefined;
	}
	if (!token || stencilPaused(token)) return undefined;
	// Stencil Cloud's `POST /v1/search`: Parallel's Search API on Stencil's key, billed to the Stencil account.
	const response = await (params.fetch ?? fetch)(stencilCloudUrl("/v1/search", STENCIL_SEARCH_URL_ENV), {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
			"User-Agent": USER_AGENT,
			[STENCIL_CLIENT_HEADER]: CLIENT_IDENTITY,
			...(sessionId && { [STENCIL_SESSION_HEADER]: sessionId }),
		},
		body,
		signal: withHardTimeout(params.signal, params.timeoutMs),
	});
	if (response.ok) {
		return parseParallelSearchPayload(await parseParallelJsonResponse(response, "search"), { parseMetadata: false });
	}
	const status = response.status;
	const { code, message } = cloudRefusal(await response.text());
	if (status === 400 || status === 413 || status === 422) {
		throw new ParallelApiError(`Stencil Cloud search refused the request (${status}): ${message}`, status);
	}
	const pauseMs = stencilPauseMs(status, code, response.headers.get("retry-after"));
	if (pauseMs > 0) stencilPause = { token, until: Date.now() + pauseMs };
	logger.debug("parallel: Stencil Cloud did not run the search", { status, code, message, pauseMs });
	if (pinned) throw new ParallelApiError(`Stencil Cloud search failed (${status}): ${message}`, status);
	return undefined;
}

async function searchWithAuthStorage(
	objective: string,
	queries: string[],
	params: {
		provider: ParallelRoute;
		signal?: AbortSignal;
		timeoutMs?: number;
		fetch?: FetchImpl;
		mcpQuery: string;
		keylessAllowed?: boolean;
	},
	authStorage: AuthStorage,
	sessionId?: string,
	sourcePolicy?: ParallelSourcePolicy,
): Promise<ParallelSearchResult> {
	const body = searchBody(objective, queries, sourcePolicy);
	if (params.provider === "stencil-parallel") {
		const result = await searchWithStencil(body, params, authStorage, sessionId);
		if (!result) throw new ParallelApiError("Stencil credentials are unavailable or Cloud search is paused.");
		return result;
	}
	const requireKey = params.provider === "parallel-api" || authStorage.keys.source("parallel") !== undefined;
	const apiKey = await authStorage.keys.get("parallel", sessionId, { signal: params.signal });
	if (!apiKey) {
		// A failed credential lookup must not admit anonymous search to the automatic chain.
		if (requireKey) {
			throw new ParallelApiError(
				"Parallel credentials could not be resolved. Check your configured API key or credential helper.",
			);
		}
		if (stencilRouteOpen(authStorage)) {
			const result = await searchWithStencil(body, params, authStorage, sessionId);
			if (result) return result;
			if (params.keylessAllowed === false) {
				throw new ParallelApiError(
					"Stencil Cloud did not run this search, and providers.webKeyless is off, so Parallel's public MCP may not.",
				);
			}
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
				body,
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
		provider?: ParallelRoute;
		query: string;
		num_results?: number;
		recency?: SearchParams["recency"];
		signal?: AbortSignal;
		timeoutMs?: number;
		fetch?: FetchImpl;
		parsedQuery?: StructuredQuery;
		keylessAllowed?: boolean;
	},
	authStorage: AuthStorage,
	sessionId?: string,
): Promise<SearchResponse> {
	const provider = params.provider ?? "parallel";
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
			query,
			[query],
			{
				provider,
				signal: params.signal,
				timeoutMs: params.timeoutMs,
				fetch: params.fetch,
				mcpQuery,
				keylessAllowed: params.keylessAllowed,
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
			provider,
			sources: toSearchSources(ranked, numResults),
			requestId: result.requestId,
		};
	} catch (err) {
		if (err instanceof ParallelApiError) {
			if (typeof err.statusCode === "number") {
				const classified = classifyProviderHttpError(provider, err.statusCode, err.message);
				if (classified) throw classified;
			}
			throw new SearchProviderError(provider, err.message, err.statusCode);
		}
		throw err;
	}
}

export class ParallelProvider extends SearchProvider {
	readonly id: ParallelRoute;
	readonly label: string;

	constructor(id: ParallelRoute = "parallel") {
		super();
		this.id = id;
		this.label = SEARCH_PROVIDER_LABELS[id];
	}

	isAvailable(authStorage: AuthStorage): boolean {
		if (this.id === "stencil-parallel") return peekStencilAuth(authStorage).status !== "missing";
		if (this.id === "parallel-api") return authStorage.keys.source("parallel") !== undefined;
		// Only automatic Parallel can also use public MCP.
		return true;
	}

	override isKeyless(authStorage: AuthStorage): boolean {
		if (this.id !== "parallel") return false;
		return authStorage.keys.source("parallel") === undefined && !stencilRouteOpen(authStorage);
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchParallel(
			{
				provider: this.id,
				query: params.query,
				num_results: params.numSearchResults ?? params.limit,
				recency: params.recency,
				signal: params.signal,
				timeoutMs: params.timeoutMs,
				fetch: params.fetch,
				parsedQuery: params.parsedQuery,
				keylessAllowed: params.keylessAllowed,
			},
			params.authStorage,
			params.sessionId,
		);
	}
}

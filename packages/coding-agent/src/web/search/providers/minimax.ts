import { type Api, type AuthStorage, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { asRecord } from "@oh-my-pi/pi-utils";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery, type StructuredQuery, scopeConstraints } from "../query";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../types";
import { clampNumResults } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import {
	classifyProviderHttpError,
	normalizeHttpUrl,
	normalizeSearchText,
	readLimitedText,
	withHardTimeout,
} from "./utils";

const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
/** `base_resp.status_code` for an exhausted Token Plan rate limit. */
const RATE_LIMIT_CODE = 1002;

/**
 * HTTP status for a MiniMax `base_resp.status_code` that rides on HTTP 200,
 * per MiniMax's error-code table: 1004/2049 auth, 1008 balance, 2013 invalid
 * parameters. The 1002 rate limit is handled by {@link rateLimitError}.
 */
const MINIMAX_STATUS: Record<number, number> = { 1004: 401, 1008: 402, 2013: 400, 2049: 401 };

/**
 * A Token Plan rate limit belongs to the plan key, not the engine. A 429 would
 * start the search chain's process-wide `provider/model` cooldown and skip
 * MiniMax for sessions on other keys, so it surfaces as a 503 for this call only.
 */
function rateLimitError(): SearchProviderError {
	return new SearchProviderError("minimax", "MiniMax search rate limit reached for this plan key", 503);
}

/**
 * Map `organic` results; a non-zero `base_resp.status_code` is an API error on HTTP 200.
 * Results inside the query's `site:`/`inurl:` scope rank ahead of the rest before
 * `limit` applies, so an off-scope hit cannot crowd out an in-scope one; the central
 * scope filter drops the remainder, which keeps an all-off-scope reply a scope miss.
 */
export function parseMiniMaxSearch(payload: unknown, limit: number, parsed?: StructuredQuery): SearchResponse {
	const response = asRecord(payload);
	const baseResp = asRecord(response?.base_resp);
	const code = typeof baseResp?.status_code === "number" ? baseResp.status_code : 0;
	if (code === RATE_LIMIT_CODE) throw rateLimitError();
	if (code !== 0) {
		// `status_msg` is free-form server text; only the code reaches the tool result.
		throw new SearchProviderError("minimax", `MiniMax search error code ${code}`, MINIMAX_STATUS[code] ?? 502);
	}
	if (!Array.isArray(response?.organic)) {
		throw new SearchProviderError("minimax", "MiniMax search returned no organic results array", 502);
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const raw of response.organic) {
		const result = asRecord(raw);
		const url = normalizeHttpUrl(result?.link);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const snippet = normalizeSearchText(result?.snippet);
		const publishedDate = normalizeSearchText(result?.date);
		sources.push({
			title: normalizeSearchText(result?.title) ?? url,
			url,
			...(snippet ? { snippet } : {}),
			...(publishedDate ? { publishedDate } : {}),
		});
	}
	// A zero-hit search is "no results", not a model that lacks hosted search.
	if (sources.length === 0) throw new SearchProviderError("minimax", "MiniMax search returned no results", 204);
	const scope = parsed && scopeConstraints(parsed);
	const ranked = scope
		? [...sources.filter(scope.matches), ...sources.filter(source => !scope.matches(source))]
		: sources;
	const related = Array.isArray(response.related_searches)
		? response.related_searches.flatMap(item => normalizeSearchText(asRecord(item)?.query) ?? [])
		: [];
	return {
		provider: "minimax",
		sources: ranked.slice(0, limit),
		...(related.length > 0 ? { relatedQuestions: related } : {}),
		usage: { searchRequests: 1 },
		authMode: "api_key",
	};
}

/** Run one MiniMax Token Plan search with the selected model's credential. */
export async function searchMiniMax(params: SearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, GOOGLE_QUERY_SYNTAX) : params.query;
	const limit = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const keyOrResolver = params.modelRegistry.resolver(params.model, params.sessionId);
	return withAuth(
		keyOrResolver,
		async apiKey => {
			// The chat models live under `{host}/anthropic`; search sits at the host root.
			// https://github.com/MiniMax-AI/MiniMax-Coding-Plan-MCP (the official `web_search` tool)
			const response = await (params.fetch ?? fetch)(
				`${new URL(params.model.baseUrl).origin}/v1/coding_plan/search`,
				{
					method: "POST",
					headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
					body: JSON.stringify({ q: query }),
					signal: withHardTimeout(params.signal, params.timeoutMs),
				},
			);
			if (!response.ok) {
				if (response.status === 429) throw rateLimitError();
				// The body only feeds classification: it is free-form server text that never reaches the tool result.
				const errorText = await readLimitedText(response, "minimax", MAX_ERROR_BYTES, true);
				throw (
					classifyProviderHttpError("minimax", response.status, errorText) ??
					new SearchProviderError("minimax", `MiniMax search error (HTTP ${response.status})`, response.status)
				);
			}
			// Read outside the parse guard so a timeout or abort mid-body surfaces as itself.
			const raw = await readLimitedText(response, "minimax", MAX_RESPONSE_BYTES);
			let payload: unknown;
			try {
				payload = JSON.parse(raw);
			} catch {
				throw new SearchProviderError("minimax", "MiniMax search returned invalid JSON", 502);
			}
			return parseMiniMaxSearch(payload, limit, parsed);
		},
		{
			signal: params.signal,
			missingKeyMessage: `MiniMax credentials not found for selected provider "${params.model.provider}".`,
		},
	);
}

/** Grounding for MiniMax Token Plan models: the plan's web search API. */
export class MiniMaxGroundedProvider extends SearchProvider {
	readonly id = "minimax";
	readonly label = "MiniMax";

	isAvailable(authStorage: AuthStorage, model?: Model<Api>): boolean {
		return authStorage.keys.source(model?.provider ?? "minimax-code") !== undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchMiniMax(params);
	}
}

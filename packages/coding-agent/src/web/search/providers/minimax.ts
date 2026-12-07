import { type Api, type AuthStorage, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { asRecord } from "@oh-my-pi/pi-utils";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery } from "../query";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../types";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, normalizeHttpUrl, normalizeSearchText, withHardTimeout } from "./utils";

const DEFAULT_NUM_RESULTS = 10;

/**
 * HTTP status for a MiniMax `base_resp.status_code` that rides on HTTP 200,
 * per MiniMax's error-code table: 1002 rate limit, 1004/2049 auth, 1008
 * balance, 2013 invalid parameters.
 */
const MINIMAX_STATUS: Record<number, number> = { 1002: 429, 1004: 401, 1008: 402, 2013: 400, 2049: 401 };

/** Map `organic` results; a non-zero `base_resp.status_code` is an API error on HTTP 200. */
export function parseMiniMaxSearch(payload: unknown, limit: number): SearchResponse {
	const response = asRecord(payload);
	const baseResp = asRecord(response?.base_resp);
	const code = typeof baseResp?.status_code === "number" ? baseResp.status_code : 0;
	if (code !== 0) {
		const message = normalizeSearchText(baseResp?.status_msg) ?? "unknown error";
		throw new SearchProviderError("minimax", `MiniMax search error ${code}: ${message}`, MINIMAX_STATUS[code] ?? 502);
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
		if (sources.length >= limit) break;
	}
	const related = Array.isArray(response.related_searches)
		? response.related_searches.flatMap(item => normalizeSearchText(asRecord(item)?.query) ?? [])
		: [];
	return {
		provider: "minimax",
		sources,
		...(related.length > 0 ? { relatedQuestions: related } : {}),
		usage: { searchRequests: 1 },
		authMode: "api_key",
	};
}

/** Run one MiniMax Token Plan search with the selected model's credential. */
export async function searchMiniMax(params: SearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, GOOGLE_QUERY_SYNTAX) : params.query;
	const limit = params.numSearchResults ?? params.limit ?? DEFAULT_NUM_RESULTS;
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
				const errorText = await response.text();
				throw (
					classifyProviderHttpError("minimax", response.status, errorText) ??
					new SearchProviderError(
						"minimax",
						`MiniMax search error (${response.status}): ${errorText}`,
						response.status,
					)
				);
			}
			let payload: unknown;
			try {
				payload = await response.json();
			} catch {
				throw new SearchProviderError("minimax", "MiniMax search returned invalid JSON", 502);
			}
			return parseMiniMaxSearch(payload, limit);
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

import { type Api, type AuthStorage, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { asRecord } from "@oh-my-pi/pi-utils";
import { parseSearchQuery } from "../query";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../types";
import { clampNumResults, recencyAfterDate } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import {
	classifyProviderHttpError,
	keywordQuery,
	normalizeHttpUrl,
	normalizeSearchText,
	siteHosts,
	withHardTimeout,
} from "./utils";

const DEFAULT_NUM_RESULTS = 10;
/** Baidu dates pages on China Standard Time (UTC+8). */
const BAIDU_UTC_OFFSET_MS = 8 * 3_600_000;
/** Web `top_k` maximum in the Baidu search API reference. */
const MAX_NUM_RESULTS = 50;

/**
 * Baidu search on Qianfan (`POST /v2/ai_search/web_search`) with the
 * `baidu_search_v2` engine, on the Qianfan API key.
 * https://cloud.baidu.com/doc/qianfan-api/s/Wmbq4z7e5
 * Sites go to `search_filter.match.site`; date bounds and recency to a
 * `search_filter.range.page_time` window, which covers `day` and absolute dates
 * that the coarse `search_recency_filter` (week/month/semiyear/year) cannot.
 * Baidu ignores the window unless both bounds are present, so an open side
 * spans to the epoch or through today on Baidu's clock.
 */
function buildRequestBody(params: SearchParams): Record<string, unknown> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const topK = clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const searchFilter: Record<string, unknown> = {};
	const sites = siteHosts(parsed.sites);
	if (sites.length > 0) searchFilter.match = { site: sites };
	const before = parsed.before;
	const after = parsed.after ?? (params.recency && !before ? recencyAfterDate(params.recency) : undefined);
	if (after || before) {
		const upper = before
			? { lt: before }
			: { lte: new Date(Date.now() + BAIDU_UTC_OFFSET_MS).toISOString().slice(0, 10) };
		searchFilter.range = { page_time: { gte: after ?? "1970-01-01", ...upper } };
	}
	return {
		messages: [{ role: "user", content: keywordQuery("qianfan", parsed, { phrases: true }) }],
		search_source: "baidu_search_v2",
		resource_type_filter: [{ type: "web", top_k: topK }],
		...(Object.keys(searchFilter).length > 0 ? { search_filter: searchFilter } : {}),
	};
}

/** Map `references`; an error object (`code` + `message`) can arrive with HTTP 200. */
export function parseQianfanSearch(payload: unknown): SearchResponse {
	const response = asRecord(payload);
	if (response && response.code !== undefined && !Array.isArray(response.references)) {
		const message = normalizeSearchText(response.message) ?? "unknown error";
		throw new SearchProviderError("qianfan", `Qianfan search error ${String(response.code)}: ${message}`, 502);
	}
	if (!Array.isArray(response?.references)) {
		throw new SearchProviderError("qianfan", "Qianfan search returned no references array", 502);
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const raw of response.references) {
		const reference = asRecord(raw);
		if (reference?.type !== undefined && reference.type !== "web") continue;
		const url = normalizeHttpUrl(reference?.url);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const snippet = normalizeSearchText(reference?.content);
		const publishedDate = normalizeSearchText(reference?.date);
		sources.push({
			title: normalizeSearchText(reference?.title) ?? url,
			url,
			...(snippet ? { snippet } : {}),
			...(publishedDate ? { publishedDate } : {}),
		});
	}
	return {
		provider: "qianfan",
		sources,
		usage: { searchRequests: 1 },
		requestId: normalizeSearchText(response.request_id),
		authMode: "api_key",
	};
}

/** Run one Baidu web search on the selected Qianfan model's API host. */
export async function searchQianfan(params: SearchParams): Promise<SearchResponse> {
	const keyOrResolver = params.modelRegistry.resolver(params.model, params.sessionId);
	return withAuth(
		keyOrResolver,
		async apiKey => {
			const response = await (params.fetch ?? fetch)(
				`${params.model.baseUrl.replace(/\/+$/, "")}/ai_search/web_search`,
				{
					method: "POST",
					headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
					body: JSON.stringify(buildRequestBody(params)),
					signal: withHardTimeout(params.signal, params.timeoutMs),
				},
			);
			if (!response.ok) {
				const errorText = await response.text();
				throw (
					classifyProviderHttpError("qianfan", response.status, errorText) ??
					new SearchProviderError(
						"qianfan",
						`Qianfan search error (${response.status}): ${errorText}`,
						response.status,
					)
				);
			}
			let payload: unknown;
			try {
				payload = await response.json();
			} catch {
				throw new SearchProviderError("qianfan", "Qianfan search returned invalid JSON", 502);
			}
			return parseQianfanSearch(payload);
		},
		{
			signal: params.signal,
			missingKeyMessage: `Qianfan credentials not found for selected provider "${params.model.provider}".`,
		},
	);
}

/** Grounding for Qianfan models: Baidu search on the same Qianfan key. */
export class QianfanGroundedProvider extends SearchProvider {
	readonly id = "qianfan";
	readonly label = "Qianfan";

	isAvailable(authStorage: AuthStorage, model?: Model<Api>): boolean {
		return authStorage.keys.source(model?.provider ?? "qianfan") !== undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchQianfan(params);
	}
}

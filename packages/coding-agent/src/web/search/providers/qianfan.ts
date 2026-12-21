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
	readLimitedText,
	siteHosts,
	withHardTimeout,
} from "./utils";

const DEFAULT_NUM_RESULTS = 10;
/** Baidu dates pages on China Standard Time (Asia/Shanghai, UTC+8, no DST). */
const BAIDU_UTC_OFFSET_MS = 8 * 3_600_000;
/** Web `top_k` maximum in the Baidu search API reference. */
const MAX_NUM_RESULTS = 50;
/** Cap on the upstream error body and message carried into tool output. */
const MAX_ERROR_BYTES = 8 * 1024;
/** Baidu searches only the first 72 characters of the query, a Chinese character counting as two. */
const MAX_QUERY_LENGTH = 72;
/** Baidu's offset-less `YYYY-MM-DD HH:mm:ss` page date. */
const BAIDU_DATE_PATTERN = /^(\d{4}-\d{2}-\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/;

/** Query length as Baidu counts it: GBK double-byte width, one per ASCII character and two per other. */
function baiduQueryLength(query: string): number {
	let length = 0;
	for (const char of query) length += char.charCodeAt(0) < 0x80 ? 1 : 2;
	return length;
}

/**
 * Baidu search on Qianfan (`POST /v2/ai_search/web_search`) with the
 * `baidu_search_v2` engine, on the Qianfan API key.
 * https://cloud.baidu.com/doc/qianfan-api/s/Wmbq4z7e5
 * Sites go to `search_filter.match.site`; date bounds and recency to a
 * `search_filter.range.page_time` window, which covers `day` and absolute dates
 * that the coarse `search_recency_filter` (week/month/semiyear/year) cannot.
 * Baidu ignores the window unless both bounds are present, so an open side
 * spans to the epoch or through today on Baidu's clock. A query over Baidu's
 * length limit is rejected rather than silently truncated upstream.
 */
function buildRequestBody(params: SearchParams): Record<string, unknown> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const topK = Math.trunc(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const searchFilter: Record<string, unknown> = {};
	const sites = siteHosts(parsed.sites);
	if (sites.length > 0) searchFilter.match = { site: sites };
	const before = parsed.before;
	// Both bounds come from Baidu's China Standard Time calendar.
	const baiduNow = Date.now() + BAIDU_UTC_OFFSET_MS;
	const after = parsed.after ?? (params.recency && !before ? recencyAfterDate(params.recency, baiduNow) : undefined);
	if (after || before) {
		const upper = before ? { lt: before } : { lte: new Date(baiduNow).toISOString().slice(0, 10) };
		searchFilter.range = { page_time: { gte: after ?? "1970-01-01", ...upper } };
	}
	const query = keywordQuery("qianfan", parsed, { phrases: true });
	if (baiduQueryLength(query) > MAX_QUERY_LENGTH) {
		throw new SearchProviderError(
			"qianfan",
			`Qianfan search queries cannot exceed ${MAX_QUERY_LENGTH} characters (non-ASCII characters count as two)`,
			400,
		);
	}
	return {
		messages: [{ role: "user", content: query }],
		search_source: "baidu_search_v2",
		resource_type_filter: [{ type: "web", top_k: topK }],
		...(Object.keys(searchFilter).length > 0 ? { search_filter: searchFilter } : {}),
	};
}

/**
 * Baidu's offset-less page date is China Standard Time; keep only its calendar
 * day so the shared `after:`/`before:` post-filter, which compares date-only
 * bounds, sees the same day Baidu's `page_time` window used, whatever the
 * client's timezone. Other shapes pass through unchanged.
 */
function baiduPageDate(value: unknown): string | undefined {
	const text = normalizeSearchText(value);
	return text ? (BAIDU_DATE_PATTERN.exec(text)?.[1] ?? text) : undefined;
}

/** Map `references`; an error object (`code` + `message`) can arrive with HTTP 200. */
export function parseQianfanSearch(payload: unknown): SearchResponse {
	const response = asRecord(payload);
	if (response && response.code !== undefined && !Array.isArray(response.references)) {
		const message = normalizeSearchText(response.message)?.slice(0, MAX_ERROR_BYTES) ?? "unknown error";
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
		const publishedDate = baiduPageDate(reference?.date);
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
				const errorText = await readLimitedText(response, "qianfan", MAX_ERROR_BYTES, true);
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

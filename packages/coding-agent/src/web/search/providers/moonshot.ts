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

const DEFAULT_NUM_RESULTS = 5;
const MAX_NUM_RESULTS = 20;
/** Web Search Pro accepts at most five `sites` (OR-ed). */
const MAX_SITES = 5;
const MAX_TIMEOUT_SECONDS = 60;
/** Seconds the server-side `timeout_seconds` leaves before the client hard timeout, so partial results arrive. */
const TIMEOUT_HEADROOM_SECONDS = 2;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;

/**
 * Kimi Open Platform Web Search Pro (`POST /v1/tools/search_pro`), billed per
 * non-empty call to the Moonshot API key. Unlike Web Search Basic it takes
 * `sites` and `time_window` and returns relevance-ranked passages (`chunks`).
 * https://platform.kimi.ai/docs/guide/best-practices-for-web-search.md
 */
function buildRequestBody(params: SearchParams): Record<string, unknown> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const timeoutSeconds = Math.min(
		MAX_TIMEOUT_SECONDS,
		Math.max(1, Math.floor((params.timeoutMs ?? MAX_TIMEOUT_SECONDS * 1_000) / 1_000) - TIMEOUT_HEADROOM_SECONDS),
	);
	const body: Record<string, unknown> = {
		text_query: keywordQuery("moonshot", parsed, { phrases: true }),
		limit: Math.floor(clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS)),
		timeout_seconds: timeoutSeconds,
	};
	const sites = siteHosts(parsed.sites).slice(0, MAX_SITES);
	if (sites.length > 0) body.sites = sites;
	const start = parsed.after ?? (params.recency && !parsed.before ? recencyAfterDate(params.recency) : undefined);
	if (start || parsed.before) {
		body.time_window = { ...(start ? { start } : {}), ...(parsed.before ? { end: parsed.before } : {}) };
	}
	return body;
}

/** Map a Web Search Pro response; a result's best passage becomes its snippet. An empty result list is a 204. */
export function parseMoonshotSearch(payload: unknown): SearchResponse {
	const results = asRecord(payload)?.search_results;
	if (!Array.isArray(results)) {
		throw new SearchProviderError("moonshot", "Moonshot search returned no search_results array", 502);
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const raw of results) {
		const result = asRecord(raw);
		const url = normalizeHttpUrl(result?.url);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const chunks = Array.isArray(result?.chunks) ? result.chunks.map(chunk => asRecord(chunk)?.text) : [];
		const snippet =
			normalizeSearchText(chunks.find(chunk => normalizeSearchText(chunk))) ?? normalizeSearchText(result?.snippet);
		const publishedDate = normalizeSearchText(result?.date);
		sources.push({
			title: normalizeSearchText(result?.title) ?? url,
			url,
			...(snippet ? { snippet } : {}),
			...(publishedDate ? { publishedDate } : {}),
		});
	}
	if (sources.length === 0) throw new SearchProviderError("moonshot", "Moonshot search returned no results", 204);
	return { provider: "moonshot", sources, usage: { searchRequests: 1 }, authMode: "api_key" };
}

/** Run one Web Search Pro request on the selected Moonshot model's API host. */
export async function searchMoonshot(params: SearchParams): Promise<SearchResponse> {
	const keyOrResolver = params.modelRegistry.resolver(params.model, params.sessionId);
	return withAuth(
		keyOrResolver,
		async apiKey => {
			const configuredHeaders = await params.modelRegistry.resolveModelHeaders(params.model, params.signal);
			const response = await (params.fetch ?? fetch)(
				`${params.model.baseUrl.replace(/\/+$/, "")}/tools/search_pro`,
				{
					method: "POST",
					headers: {
						...configuredHeaders,
						Authorization: `Bearer ${apiKey}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify(buildRequestBody(params)),
					signal: withHardTimeout(params.signal, params.timeoutMs),
				},
			);
			if (!response.ok) {
				// The body only feeds classification: it is free-form server text that never reaches the tool result.
				const errorText = await readLimitedText(response, "moonshot", MAX_ERROR_BYTES, true);
				throw (
					classifyProviderHttpError("moonshot", response.status, errorText) ??
					new SearchProviderError("moonshot", `Moonshot search error (HTTP ${response.status})`, response.status)
				);
			}
			const raw = await readLimitedText(response, "moonshot", MAX_RESPONSE_BYTES);
			let payload: unknown;
			try {
				payload = JSON.parse(raw);
			} catch {
				throw new SearchProviderError("moonshot", "Moonshot search returned invalid JSON", 502);
			}
			return parseMoonshotSearch(payload);
		},
		{
			signal: params.signal,
			missingKeyMessage: `Moonshot credentials not found for selected provider "${params.model.provider}".`,
		},
	);
}

/** Grounding for Moonshot (Kimi Open Platform) models: the platform's Web Search Pro API. */
export class MoonshotGroundedProvider extends SearchProvider {
	readonly id = "moonshot";
	readonly label = "Moonshot";

	isAvailable(authStorage: AuthStorage, model?: Model<Api>): boolean {
		return authStorage.keys.source(model?.provider ?? "moonshot") !== undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchMoonshot(params);
	}
}

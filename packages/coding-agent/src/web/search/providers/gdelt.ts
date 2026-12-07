/**
 * GDELT news search provider.
 *
 * Queries the public, keyless GDELT DOC 2.0 API, which indexes worldwide
 * online news coverage of the last three months in 65 languages, refreshed
 * every 15 minutes. An explicit engine: it is outside the `web` role
 * defaults and runs when a role, fallback chain, or per-request selector
 * names `web/gdelt`.
 */
import { sleepUntil, tryParseJson, untilAborted } from "@oh-my-pi/pi-utils";
import { formatQuery, parseSearchQuery, type QuerySyntax, type StructuredQuery } from "../query";
import { SearchProviderError, type SearchResponse, type SearchSource } from "../types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, normalizeSearchText, readLimitedText, siteHosts, withHardTimeout } from "./utils";

const GDELT_DOC_URL = "https://api.gdeltproject.org/api/v2/doc/doc";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 50;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
/** GDELT answers 429 to clients sending more than one request every five seconds. */
const MIN_REQUEST_INTERVAL_MS = 5_000;

/**
 * `timespan` per `recency`. The DOC API searches a rolling three-month window,
 * so `year` asks for all of it.
 */
const RECENCY_TIMESPAN: Record<NonNullable<SearchParams["recency"]>, string> = {
	day: "1d",
	week: "1w",
	month: "1m",
	year: "3m",
};

/** GDELT parses quoted phrases, `-exclusions`, and parenthesized `OR` groups. */
const GDELT_QUERY_SYNTAX: QuerySyntax = { phrases: true, negation: true, or: true };

/** One article of an `artlist` response, as far as omp reads it. */
interface GdeltArticle {
	url?: string | null;
	title?: string | null;
	/** UTC crawl time, `YYYYMMDDTHHMMSSZ`. */
	seendate?: string | null;
	domain?: string | null;
	language?: string | null;
	sourcecountry?: string | null;
}

/** When this process last sent a GDELT request; every search shares it. */
let lastRequestAt = Number.NEGATIVE_INFINITY;
/** Settles once every search queued so far has sent its request or given up. */
let requestQueue: Promise<void> = Promise.resolve();

/**
 * Wait until this process may send its next GDELT request. Searches take turns
 * in call order, and each turn waits out the interval since the last request
 * actually sent, so a search aborted while queued gives its turn back.
 */
async function claimRequestSlot(signal: AbortSignal | undefined): Promise<void> {
	const previous = requestQueue;
	const { promise: turn, resolve: endTurn } = Promise.withResolvers<void>();
	requestQueue = previous.then(() => turn);
	try {
		await untilAborted(signal, previous);
		await sleepUntil(lastRequestAt + MIN_REQUEST_INTERVAL_MS, signal);
		lastRequestAt = Date.now();
	} finally {
		endTurn();
	}
}

/** Forget earlier requests and queued searches, so tests do not wait on each other. */
export function resetGdeltRequestSlotsForTests(): void {
	lastRequestAt = Number.NEGATIVE_INFINITY;
	requestQueue = Promise.resolve();
}

/**
 * GDELT query text: keywords (with `intitle:`/`intext:`/`inurl:` values,
 * since the API matches full article text) followed by `domain:` operators
 * for `site:` hosts. Empty when the query carries neither.
 */
function gdeltQuery(parsed: StructuredQuery): string {
	const scoped = [...parsed.inTitle, ...parsed.inText, ...parsed.inUrl].map(text => ({ text }));
	const terms = [...parsed.terms, ...scoped];
	const parts: string[] = [];
	if (terms.length > 0) parts.push(formatQuery({ ...parsed, terms }, GDELT_QUERY_SYNTAX));
	const domains = siteHosts(parsed.sites).map(host => `domain:${host}`);
	if (domains.length > 1) parts.push(`(${domains.join(" OR ")})`);
	else parts.push(...domains);
	parts.push(...siteHosts(parsed.excludedSites).map(host => `-domain:${host}`));
	return parts.join(" ").trim();
}

/** `YYYY-MM-DD` (UTC midnight) as a `YYYYMMDDHHMMSS` bound. */
function gdeltDateTime(isoDate: string): string {
	return `${isoDate.replaceAll("-", "")}000000`;
}

/**
 * Time window parameters: `after:`/`before:` map onto `startdatetime` and
 * `enddatetime`; without either, `recency` sets a relative `timespan`.
 */
function windowParams(parsed: StructuredQuery, recency: SearchParams["recency"]): Record<string, string> {
	if (parsed.after || parsed.before) {
		const window: Record<string, string> = {};
		if (parsed.after) window.startdatetime = gdeltDateTime(parsed.after);
		if (parsed.before) window.enddatetime = gdeltDateTime(parsed.before);
		return window;
	}
	return recency ? { timespan: RECENCY_TIMESPAN[recency] } : {};
}

/** `20261206T143000Z` → `2026-12-06T14:30:00Z`; undefined for any other shape. */
function seenDateIso(seendate: string | null | undefined): string | undefined {
	const match = seendate?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
	if (!match) return undefined;
	const [, year, month, day, hour, minute, second] = match;
	return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
}

function toSource(article: GdeltArticle): SearchSource | undefined {
	if (!article.url) return undefined;
	const publishedDate = seenDateIso(article.seendate);
	const origin = [article.domain, article.sourcecountry, article.language].filter(Boolean).join(" · ");
	return {
		title: normalizeSearchText(article.title) ?? article.url,
		url: article.url,
		snippet: origin || undefined,
		publishedDate,
		ageSeconds: dateToAgeSeconds(publishedDate),
	};
}

/**
 * Search worldwide news articles through the GDELT DOC 2.0 API, ranked by
 * relevance blended with recency.
 *
 * # Errors
 * {@link SearchProviderError} on a non-2xx response, a rejected query (GDELT
 * answers those with a 200 plain-text message), or an unparsable body;
 * transport failures and timeouts propagate from `fetch`.
 */
export async function searchGdelt(params: SearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const count = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const query = gdeltQuery(parsed);
	if (!query) throw new SearchProviderError("gdelt", "GDELT search needs keywords or a site: domain.", 400);
	const search = new URLSearchParams({
		query,
		mode: "artlist",
		format: "json",
		sort: "hybridrel",
		maxrecords: String(count),
		...windowParams(parsed, params.recency),
	});

	const signal = withHardTimeout(params.signal, params.timeoutMs);
	await claimRequestSlot(signal);
	const response = await (params.fetch ?? fetch)(`${GDELT_DOC_URL}?${search}`, {
		headers: { Accept: "application/json" },
		signal,
	});
	if (!response.ok) {
		const errorText = await readLimitedText(response, "gdelt", MAX_ERROR_BYTES, true);
		if (response.status === 429) {
			throw new SearchProviderError("gdelt", "GDELT rate limit: one request every 5 seconds.", 429);
		}
		throw (
			classifyProviderHttpError("gdelt", response.status, errorText) ??
			new SearchProviderError("gdelt", `GDELT search error (${response.status}): ${errorText}`, response.status)
		);
	}
	const body = await readLimitedText(response, "gdelt", MAX_RESPONSE_BYTES);
	const data = tryParseJson<{ articles?: GdeltArticle[] | null }>(body);
	if (!data) {
		// Query errors ("The specified phrase is too short", an out-of-window date) arrive as 200 text.
		const message = normalizeSearchText(body.slice(0, MAX_ERROR_BYTES));
		throw new SearchProviderError(
			"gdelt",
			message ? `GDELT rejected the query: ${message}` : "GDELT search returned invalid JSON",
			message ? 400 : 502,
		);
	}
	const sources = (data.articles ?? []).flatMap(article => toSource(article) ?? []).slice(0, count);
	return { provider: "gdelt", sources };
}

/** Search provider for worldwide news (GDELT DOC 2.0 API, no API key). */
export class GdeltProvider extends SearchProvider {
	readonly id = "gdelt";
	readonly label = "GDELT";

	isAvailable(): boolean {
		return true;
	}

	override isKeyless(): boolean {
		return true;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchGdelt(params);
	}
}

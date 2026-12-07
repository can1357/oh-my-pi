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
import { clampNumResults } from "../utils";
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
/** Longest a search waits for its turn behind other searches before it reports a saturated queue. */
const MAX_QUEUE_WAIT_MS = 30_000;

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
	// A path-qualified exclusion (`-site:example.com/sports`) would drop the whole
	// domain upstream; the central URL post-filter enforces those instead.
	const excluded = parsed.excludedSites.filter(site => !site.includes("/"));
	parts.push(...siteHosts(excluded).map(host => `-domain:${host}`));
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

/**
 * `seendate` is when GDELT first crawled the article, not when it was published,
 * so it goes into the snippet as "first seen" instead of the publication fields
 * that age display and date constraints read.
 */
function toSource(article: GdeltArticle): SearchSource | undefined {
	if (typeof article.url !== "string" || !article.url) return undefined;
	const seen = seenDateIso(article.seendate);
	const origin = [article.domain, article.sourcecountry, article.language, seen && `first seen ${seen}`]
		.filter(Boolean)
		.join(" · ");
	return {
		title: normalizeSearchText(article.title) ?? article.url,
		url: article.url,
		snippet: origin || undefined,
	};
}

/**
 * Search worldwide news articles through the GDELT DOC 2.0 API, ranked by
 * `HybridRel`: textual relevance blended with outlet popularity.
 *
 * # Errors
 * {@link SearchProviderError} on a non-2xx response, a rejected query (GDELT
 * answers those with a 200 plain-text message, reported as 400), a malformed
 * reply (502), or a search that waited {@link MAX_QUEUE_WAIT_MS} for its turn
 * behind other searches (429); transport failures and timeouts propagate from
 * `fetch`.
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

	// The process-wide queue gets its own budget, so a search queued behind
	// others still gets the full transport timeout once it is dispatched.
	try {
		const queueTimeout = AbortSignal.timeout(MAX_QUEUE_WAIT_MS);
		await claimRequestSlot(params.signal ? AbortSignal.any([params.signal, queueTimeout]) : queueTimeout);
	} catch (error) {
		if (params.signal?.aborted) throw error;
		throw new SearchProviderError(
			"gdelt",
			`GDELT request queue is saturated: other searches held the one-request-per-5-seconds slot for ${MAX_QUEUE_WAIT_MS / 1000}s.`,
			429,
		);
	}
	const response = await (params.fetch ?? fetch)(`${GDELT_DOC_URL}?${search}`, {
		headers: { Accept: "application/json" },
		signal: withHardTimeout(params.signal, params.timeoutMs),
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
	const data = tryParseJson<unknown>(body);
	if (data === undefined || data === null) {
		// Query errors ("The specified phrase is too short", an out-of-window date)
		// arrive as 200 plain text; anything that starts like JSON is a broken reply.
		const message = normalizeSearchText(body.slice(0, MAX_ERROR_BYTES));
		if (message && !/^[{[]/.test(message)) {
			throw new SearchProviderError("gdelt", `GDELT rejected the query: ${message}`, 400);
		}
		throw new SearchProviderError("gdelt", "GDELT search returned invalid JSON", 502);
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		throw new SearchProviderError("gdelt", "GDELT search returned an unexpected reply", 502);
	}
	// An empty result is `{}`; anything else must be a list of article objects.
	const articles = "articles" in data ? data.articles : [];
	if (!Array.isArray(articles) || !articles.every(article => typeof article === "object" && article !== null)) {
		throw new SearchProviderError("gdelt", "GDELT search returned malformed articles", 502);
	}
	const sources = (articles as GdeltArticle[]).flatMap(article => toSource(article) ?? []).slice(0, count);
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

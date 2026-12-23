/**
 * SEC EDGAR full-text search provider.
 *
 * Queries the public, keyless EDGAR full-text search API, which indexes the
 * text of every EDGAR filing and exhibit since 2001. The search pipeline
 * routes queries scoped to `site:sec.gov/Archives` or `site:efts.sec.gov` here first.
 */
import { $env, tryParseJson, USER_AGENT } from "@oh-my-pi/pi-utils";
import { formatQuery, parseSearchQuery, type QuerySyntax, type StructuredQuery } from "../query";
import { SearchProviderError, type SearchResponse, type SearchSource } from "../types";
import { clampNumResults, dateToAgeSeconds, recencyAfterDate } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, normalizeSearchText, readLimitedText, withHardTimeout } from "./utils";

const EDGAR_SEARCH_URL = "https://efts.sec.gov/LATEST/search-index";
const EDGAR_ARCHIVES_URL = "https://www.sec.gov/Archives/edgar/data";
/** First filing date the full-text index covers. */
const EDGAR_FIRST_DATE = "2001-01-01";
const DEFAULT_NUM_RESULTS = 10;
/** One page of the API. */
const MAX_NUM_RESULTS = 100;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * EDGAR full-text search parses quoted phrases, `-exclusions`, and `OR`, but
 * has no grouping: a parenthesis next to a quoted phrase is a required term of
 * its own. All `OR` operands of a query form one any-of list.
 */
const EDGAR_QUERY_SYNTAX: QuerySyntax = { phrases: true, negation: true, or: "ungrouped" };

/** One hit of the full-text search API, as far as omp reads it. */
interface EdgarHit {
	/** `<accession number>:<document file name>`. */
	_id?: string | null;
	_source?: {
		ciks?: string[] | null;
		/** `Name  (TICKER)  (CIK 0000320193)` per filer. */
		display_names?: string[] | null;
		adsh?: string | null;
		form?: string | null;
		/** Document type, e.g. an exhibit's `EX-21.1`. */
		file_type?: string | null;
		file_description?: string | null;
		file_date?: string | null;
		period_ending?: string | null;
		biz_locations?: string[] | null;
	} | null;
}

interface EdgarResponse {
	error?: string | null;
	hits?: { hits?: EdgarHit[] | null } | null;
}

/**
 * Keyword query: terms plus `intitle:`/`intext:`/`inurl:` values, since the
 * index matches document text. `site:` only selects this engine.
 */
function edgarQuery(parsed: StructuredQuery): string {
	const scoped = [...parsed.inTitle, ...parsed.inText, ...parsed.inUrl].map(text => ({ text }));
	const terms = [...parsed.terms, ...scoped];
	return terms.length > 0 ? formatQuery({ ...parsed, terms }, EDGAR_QUERY_SYNTAX) : "";
}

/**
 * Filing-date window (`startdt`/`enddt` are inclusive days): `after:` is
 * inclusive and `before:` exclusive, like the directives; without either,
 * `recency` sets the start. Empty when nothing bounds the search.
 */
function dateParams(parsed: StructuredQuery, recency: SearchParams["recency"]): Record<string, string> {
	const start = parsed.after ?? (recency && !parsed.before ? recencyAfterDate(recency) : undefined);
	if (!start && !parsed.before) return {};
	const end = new Date(parsed.before ? Date.parse(parsed.before) - DAY_MS : Date.now()).toISOString().slice(0, 10);
	return { dateRange: "custom", startdt: start ?? EDGAR_FIRST_DATE, enddt: end };
}

/** Archives URL of the hit's document, or undefined when the hit lacks a part of it. */
function documentUrl(hit: EdgarHit): string | undefined {
	const cik = hit._source?.ciks?.[0]?.replace(/^0+(?=\d)/, "");
	const accession = hit._source?.adsh?.replaceAll("-", "");
	const document = hit._id?.split(":")[1];
	if (!cik || !accession || !document) return undefined;
	return `${EDGAR_ARCHIVES_URL}/${cik}/${accession}/${document}`;
}

function toSource(hit: EdgarHit): SearchSource | undefined {
	const url = documentUrl(hit);
	const source = hit._source;
	if (!url || !source) return undefined;
	const form = source.form ?? source.file_type ?? "Filing";
	const document = source.file_type && source.file_type !== form ? ` ${source.file_type}` : "";
	// `Apple Inc.  (AAPL)  (CIK 0000320193)` → `Apple Inc. (AAPL)`.
	const name = normalizeSearchText(source.display_names?.[0]?.replace(/\(CIK \d+\)/, ""));
	const details = [
		normalizeSearchText(source.file_description),
		source.period_ending ? `period ending ${source.period_ending}` : undefined,
		source.file_date ? `filed ${source.file_date}` : undefined,
		source.biz_locations?.[0],
	];
	return {
		title: name ? `${name}: ${form}${document}` : `${form}${document}`,
		url,
		snippet: details.filter(Boolean).join(" · ") || undefined,
		publishedDate: source.file_date ?? undefined,
		ageSeconds: dateToAgeSeconds(source.file_date),
	};
}

/**
 * Search the text of SEC EDGAR filings and exhibits by relevance.
 *
 * # Errors
 * {@link SearchProviderError} on a query without keywords, a non-2xx
 * response, a rejected query (EDGAR answers those with a 200 `error`), or an
 * unparsable body; transport failures and timeouts propagate from `fetch`.
 */
export async function searchSecEdgar(params: SearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const count = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const q = edgarQuery(parsed);
	if (!q) throw new SearchProviderError("sec", "SEC EDGAR full-text search needs keywords.", 400);
	const search = new URLSearchParams({ q, ...dateParams(parsed, params.recency) });

	// SEC asks automated clients to declare who they are: `SEC_EDGAR_USER_AGENT`
	// (`Name contact@example.com`) does that, else omp identifies itself.
	const response = await (params.fetch ?? fetch)(`${EDGAR_SEARCH_URL}?${search}`, {
		headers: { Accept: "application/json", "User-Agent": $env.SEC_EDGAR_USER_AGENT?.trim() || USER_AGENT },
		signal: withHardTimeout(params.signal, params.timeoutMs),
	});
	if (!response.ok) {
		const errorText = await readLimitedText(response, "sec", MAX_ERROR_BYTES, true);
		if (response.status === 403) {
			// SEC answers both an undeclared client and its 10 requests/second threshold with the same 403 page.
			const detail = normalizeSearchText(errorText.replace(/<[^>]*>/g, " "))?.slice(0, 200);
			throw new SearchProviderError(
				"sec",
				`SEC EDGAR refused the request (403): rate-limited, or the client is undeclared (set SEC_EDGAR_USER_AGENT to a name and contact email).${detail ? ` ${detail}` : ""}`,
				403,
			);
		}
		throw (
			classifyProviderHttpError("sec", response.status, errorText) ??
			new SearchProviderError("sec", `SEC EDGAR search error (${response.status}): ${errorText}`, response.status)
		);
	}
	const data = tryParseJson<EdgarResponse>(await readLimitedText(response, "sec", MAX_RESPONSE_BYTES));
	if (!data) throw new SearchProviderError("sec", "SEC EDGAR search returned invalid JSON", 502);
	if (data.error) throw new SearchProviderError("sec", `SEC EDGAR rejected the query: ${data.error}`, 400);
	const sources = (data.hits?.hits ?? []).flatMap(hit => toSource(hit) ?? []).slice(0, count);
	return { provider: "sec", sources };
}

/** Search provider for SEC EDGAR filing text (EDGAR full-text search, no API key). */
export class SecEdgarProvider extends SearchProvider {
	readonly id = "sec";
	readonly label = "SEC EDGAR";

	isAvailable(): boolean {
		return true;
	}

	override isKeyless(): boolean {
		return true;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchSecEdgar(params);
	}
}

/**
 * SEC EDGAR full-text search provider.
 *
 * Queries the public, keyless EDGAR full-text search API, which indexes the
 * text of every EDGAR filing and exhibit since 2001. The search pipeline
 * routes queries scoped to `site:sec.gov/Archives` or `site:efts.sec.gov` here first.
 */
import { $env, tryParseJson, USER_AGENT } from "@oh-my-pi/pi-utils";
import { matchesQueryConstraints, parseSearchQuery, scopeConstraints, type StructuredQuery } from "../query";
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

/** Accession number, which names one filing. */
const ACCESSION_PATTERN = /\d{10}-\d{2}-\d{6}/;

/** A `site:` value inside one filer's archive directory; captures the CIK and, inside one filing's, the accession number's parts. */
const FILER_SITE_PATTERN =
	/^(?:www\.)?sec\.gov\/archives\/edgar\/data\/(\d{1,10})(?:\/(\d{10})(\d{2})(\d{6}))?(?:\/|$)/;

/** A `site:` value that filings can be inside of. */
const FILINGS_SITE_PATTERN = /^(?:(?:www\.)?sec\.)?gov(?:\/archives(?:\/|$)|$)/;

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
		/** Per filer, `""` for one without a location; some filings leave those out, so the list can be shorter than `ciks`. */
		biz_locations?: string[] | null;
	} | null;
}

interface EdgarResponse {
	error?: string | null;
	hits?: {
		/** All matches, of which `hits` is one page; `gte` marks a count capped at 10000. */
		total?: { value: number; relation?: string } | null;
		hits?: EdgarHit[] | null;
	} | null;
}

function unsupported(problem: string): SearchProviderError {
	return new SearchProviderError("sec", `SEC EDGAR full-text search ${problem}.`, 400);
}

/**
 * `text` as one search term EDGAR takes literally. It ignores case, but reads
 * upper-case `OR`, `NOT`, and `AND` as operators and a leading `-` as an
 * exclusion, both even inside quotes. `prefix` allows a trailing `*`, which
 * EDGAR honours only on a required single word.
 */
function edgarTerm(text: string, prefix = false): string {
	const term = text.toLowerCase().replace(/^[-\s]+/, "");
	if (!/[\p{L}\p{N}]/u.test(term))
		throw unsupported(`cannot search for \`${text}\`: it indexes words only, so quote the phrase it belongs to`);
	if (text.startsWith("NEAR(")) throw unsupported("is not offered with NEAR(n): use a quoted phrase");
	if (term.includes("*") && !(prefix && /^[\p{L}\p{N}]+\*$/u.test(term))) {
		throw unsupported(`cannot apply the wildcard in \`${text}\`: \`*\` works only at the end of one required word`);
	}
	if (ACCESSION_PATTERN.test(term)) {
		throw unsupported(
			"reads an accession number only as a filter: it cannot be excluded, an OR alternative, or part of a phrase",
		);
	}
	return /\s/.test(term) ? `"${term}"` : term;
}

/**
 * Reject the operators the parsed query no longer shows: an exclusion of a
 * group or a date bound, and an `OR` that did not become an alternative.
 * `OR` between `site:` or `filetype:` values is their any-of meaning.
 */
function rejectLostOperators(parsed: StructuredQuery): void {
	const raw = parsed.raw.replace(/["\u201c\u201d][^"\u201c\u201d]*["\u201c\u201d]?/g, "x");
	if (/(?:^|[\s(])(?:-+|!\s*|NOT\s+)(?:\(|(?:before|until|after|since|allin[a-z]+):)/.test(raw)) {
		throw unsupported("cannot exclude a group, a date range, or an allin...: list: exclude each word on its own");
	}
	const ors = raw
		.replace(/(?<=(?:^|[\s(])(?:site|domain|host):\S+\s+)(?:OR|\|\|?)(?=\s+(?:site|domain|host):)/gi, "")
		.replace(/(?<=(?:^|[\s(])(?:filetype|ext):\S+\s+)(?:OR|\|\|?)(?=\s+(?:filetype|ext):)/gi, "")
		.split(/[\s()]+/)
		.filter(token => token === "OR" || token === "|" || token === "||").length;
	const grouped = parsed.terms.filter(term => term.group !== undefined);
	const honoured = grouped.length - new Set(grouped.map(term => term.group)).size;
	if (ors > honoured || /\)\s*(?:OR\b|\|)|(?:\bOR|\|)\s*\(/.test(raw)) {
		throw unsupported("takes OR only between single words and quoted phrases");
	}
}

/**
 * The query text: required terms, one any-of list, then exclusions. EDGAR has
 * no grouping, merges every `OR` operand into that one list, and searches for
 * a `-` in it as text. `accession` limits the search to that filing: EDGAR
 * makes the first accession number a filter and the next one search text.
 *
 * `intitle:`, `inurl:`, `filetype:`, `site:`, and their exclusions are not
 * text of a document; {@link searchSecEdgar} checks them on the results.
 */
function edgarQuery(parsed: StructuredQuery, accession: string | undefined): string {
	rejectLostOperators(parsed);
	if (parsed.lang) throw unsupported("has no language filter");
	const accessions = new Set(accession ? [accession] : []);
	const required: string[] = [];
	const addRequired = (text: string) => {
		if (ACCESSION_PATTERN.exec(text)?.[0] === text) accessions.add(text);
		else required.push(edgarTerm(text, true));
	};
	const anyOf: string[] = [];
	const excluded: string[] = [];
	const groups = new Set<number>();
	for (const { text, negated, group } of parsed.terms) {
		if (group !== undefined) {
			if (negated) throw unsupported("cannot exclude an OR alternative: exclude each word on its own, without OR");
			groups.add(group);
			anyOf.push(edgarTerm(text));
		} else if (negated) excluded.push(`-${edgarTerm(text)}`);
		else addRequired(text);
	}
	if (groups.size > 1) throw unsupported("takes one list of OR alternatives: it would merge several into one");
	parsed.inText.forEach(addRequired);
	for (const text of parsed.excludedInText) excluded.push(`-${edgarTerm(text)}`);
	if (accessions.size > 1) throw unsupported("can search one filing at a time, not several accession numbers");
	return [...accessions, ...required, anyOf.join(" OR "), ...excluded].filter(Boolean).join(" ");
}

/**
 * What EDGAR can filter on when every `site:` is inside a filer's archive
 * directory: the zero-padded CIKs, as the API spells them, and the accession
 * number when all of them name the same filing.
 */
function archiveScope(parsed: StructuredQuery): { ciks: string[]; accession?: string } {
	const ciks: string[] = [];
	const accessions = new Set<string | undefined>();
	for (const site of parsed.sites) {
		const match = FILER_SITE_PATTERN.exec(site);
		if (!match) return { ciks: [] };
		ciks.push(match[1]!.padStart(10, "0"));
		accessions.add(match[2] && `${match[2]}-${match[3]}-${match[4]}`);
	}
	return { ciks, accession: accessions.size === 1 ? [...accessions][0] : undefined };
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

/** Archives URL of the hit's document under its `filer`-th CIK, or undefined when the hit lacks a part of it. */
function documentUrl(hit: EdgarHit, filer: number): string | undefined {
	const cik = hit._source?.ciks?.[filer]?.replace(/^0+(?=\d)/, "");
	const accession = hit._source?.adsh?.replaceAll("-", "");
	const document = hit._id?.split(":")[1];
	if (!cik || !accession || !document) return undefined;
	return `${EDGAR_ARCHIVES_URL}/${cik}/${accession}/${document}`;
}

/** The hit as its `filer`-th filer's document. */
function toSource(hit: EdgarHit, filer: number): SearchSource | undefined {
	const source = hit._source;
	const url = documentUrl(hit, filer);
	if (!url || !source) return undefined;
	const locations = source.biz_locations;
	const form = source.form ?? source.file_type ?? "Filing";
	const document = source.file_type && source.file_type !== form ? ` ${source.file_type}` : "";
	// `Apple Inc.  (AAPL)  (CIK 0000320193)` → `Apple Inc. (AAPL)`.
	const name = normalizeSearchText(source.display_names?.[filer]?.replace(/\(CIK \d+\)/, ""));
	const details = [
		normalizeSearchText(source.file_description),
		source.period_ending ? `period ending ${source.period_ending}` : undefined,
		source.file_date ? `filed ${source.file_date}` : undefined,
		locations?.length === source.ciks?.length ? locations?.[filer] : undefined,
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
 * The hit as one filer's document: a joint filing is archived under each of
 * its filers, so prefer one that meets all of the query's conditions, then one
 * inside its scope. `ciks`, when not empty, are the only filers asked for;
 * `site:` compares URL prefixes, so it alone would take CIK 1318605 for 1318.
 */
function toLinkedSource(hit: EdgarHit, ciks: readonly string[], parsed: StructuredQuery): SearchSource | undefined {
	const sources = (hit._source?.ciks ?? []).flatMap((cik, filer) =>
		ciks.length > 0 && !ciks.includes(cik) ? [] : (toSource(hit, filer) ?? []),
	);
	const scope = scopeConstraints(parsed);
	return (
		sources.find(source => matchesQueryConstraints(source, parsed)) ??
		sources.find(source => scope?.matches(source)) ??
		sources[0]
	);
}

/**
 * Search the text of SEC EDGAR filings and exhibits by relevance.
 *
 * # Errors
 * {@link SearchProviderError} on a query without keywords or with a condition
 * EDGAR cannot honour (both before any request), a non-2xx response, a rejected query (EDGAR answers those with a 200 `error`), an
 * unparsable body, or a page without a hit that meets the query's conditions while
 * EDGAR has more matches; transport failures and timeouts propagate from `fetch`.
 */
export async function searchSecEdgar(params: SearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const count = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	if (parsed.sites.length > 0 && !parsed.sites.some(site => FILINGS_SITE_PATTERN.test(site))) {
		throw unsupported("covers only filings, which are under sec.gov/Archives");
	}
	const { ciks, accession } = archiveScope(parsed);
	const q = edgarQuery(parsed, accession);
	if (!q) throw unsupported("needs keywords: intitle:, inurl:, and filetype: are only checked on its results");
	const search = new URLSearchParams({ q, ...dateParams(parsed, params.recency) });
	if (ciks.length > 0) search.set("ciks", ciks.join(","));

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
	const hits = data.hits?.hits ?? [];
	// Check the page before cutting it to `count`, so hits that fail do not use up
	// the slots. With none left, the search pipeline reports the miss
	// or relaxes `intitle:` and `filetype:` with a note.
	const sources = hits.flatMap(hit => toLinkedSource(hit, ciks, parsed) ?? []);
	const matching = sources.filter(source => matchesQueryConstraints(source, parsed));
	const total = data.hits?.total;
	if (matching.length === 0 && total && total.value > hits.length) {
		throw new SearchProviderError(
			"sec",
			`SEC EDGAR search is incomplete: none of the first ${hits.length} of ${total.value}${total.relation === "gte" ? "+" : ""} matches meets the query's site, URL, title, and file type conditions, and the rest were not checked. Narrow the query by filer, filing, or filing date.`,
			204,
		);
	}
	return { provider: "sec", sources: (matching.length > 0 ? matching : sources).slice(0, count) };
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

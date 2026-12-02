/**
 * Europe PMC adapter: PubMed, PubMed Central and life-science preprints
 * (bioRxiv, medRxiv) with abstracts in one call.
 *
 * Keyless; the service limits requests per IP address. Its optional `email`
 * parameter registers the caller's address with EBI, which may then contact
 * the caller about web-service news. Latency varies widely (sub-second to tens
 * of seconds), so it is bonus coverage under the fan-out deadline.
 * Docs: https://europepmc.org/RestfulWebService
 */
import { SearchProviderError } from "../../types";
import { getJson } from "./http";
import {
	cleanText,
	count,
	dayBefore,
	normalizeArxivId,
	normalizeDoi,
	type Paper,
	type PaperQuery,
	type PaperSource,
	type SourceContext,
} from "./types";

const SEARCH_URL = "https://www.ebi.ac.uk/europepmc/webservices/rest/search";
const ARTICLE_URL = "https://europepmc.org/article";
const MAX_AUTHORS = 10;
/** Open bounds for one-sided `FIRST_PDATE` ranges. */
const EARLIEST = "1000-01-01";
const LATEST = "3000-12-31";

interface FullTextUrl {
	availabilityCode?: string | null;
	documentStyle?: string | null;
	url?: string | null;
}

interface Result {
	id?: string | null;
	source?: string | null;
	doi?: string | null;
	title?: string | null;
	authorString?: string | null;
	authorList?: { author?: { fullName?: string | null }[] | null } | null;
	firstPublicationDate?: string | null;
	pubYear?: string | null;
	citedByCount?: number | null;
	abstractText?: string | null;
	journalInfo?: { journal?: { title?: string | null } | null } | null;
	bookOrReportDetails?: { publisher?: string | null } | null;
	fullTextUrlList?: { fullTextUrl?: FullTextUrl[] | null } | null;
}

interface SearchBody {
	resultList?: { result?: Result[] | null } | null;
	/** Request errors arrive with HTTP 200 and these fields instead of `resultList`. */
	errCode?: number | null;
	errMsg?: string | null;
}

/** A free PDF: open access (`OA`) or free to read (`F`). */
function freePdf(result: Result): string | undefined {
	const links = result.fullTextUrlList?.fullTextUrl ?? [];
	const pdf = links.find(
		link => link.documentStyle === "pdf" && (link.availabilityCode === "OA" || link.availabilityCode === "F"),
	);
	return pdf?.url ?? undefined;
}

function authors(result: Result): string[] {
	const listed = (result.authorList?.author ?? []).flatMap(author => cleanText(author.fullName, 100) ?? []);
	const names = listed.length > 0 ? listed : (result.authorString?.replace(/\.$/, "").split(", ") ?? []);
	return names.slice(0, MAX_AUTHORS);
}

function toPaper(result: Result): Paper | undefined {
	const title = cleanText(result.title, 400)?.replace(/\.$/, "");
	if (!title) return undefined;
	const doi = normalizeDoi(result.doi);
	return {
		title,
		doi,
		arxiv: normalizeArxivId(doi),
		url: result.source && result.id ? `${ARTICLE_URL}/${result.source}/${result.id}` : undefined,
		pdfUrl: freePdf(result),
		abstract: cleanText(result.abstractText),
		authors: authors(result),
		venue: cleanText(result.journalInfo?.journal?.title ?? result.bookOrReportDetails?.publisher, 200),
		published: result.firstPublicationDate ?? result.pubYear ?? undefined,
		citations: count(result.citedByCount),
	};
}

/** Europe PMC query string: the keywords, AND-ed with a publication-date range when bounded. */
function queryString(query: PaperQuery): string {
	if (!query.after && !query.before) return query.text;
	const range = `FIRST_PDATE:[${query.after ?? EARLIEST} TO ${query.before ? dayBefore(query.before) : LATEST}]`;
	return `(${query.text}) AND ${range}`;
}

async function search(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const params = new URLSearchParams({
		query: queryString(query),
		format: "json",
		resultType: "core",
		pageSize: String(query.limit),
	});
	if (context.email) params.set("email", context.email);
	const data = await getJson<SearchBody>("Europe PMC", `${SEARCH_URL}?${params}`, context);
	if (data?.errCode) {
		throw new SearchProviderError("papers", `Europe PMC error ${data.errCode}: ${data.errMsg ?? "unknown"}`, 502);
	}
	return (data?.resultList?.result ?? []).flatMap(result => toPaper(result) ?? []);
}

export const europePmcSource: PaperSource = { id: "europepmc", label: "Europe PMC", search };

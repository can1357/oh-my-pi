/**
 * Semantic Scholar adapter: strong relevance ranking over CS and biomedicine,
 * with arXiv ids and open-access PDF links.
 *
 * Keyless calls draw on one pool shared by every anonymous client and often
 * answer 429; the fan-out then serves the other indexes' results.
 * Docs: https://api.semanticscholar.org/api-docs/graph
 */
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

const SEARCH_URL = "https://api.semanticscholar.org/graph/v1/paper/search";
const FIELDS = "title,abstract,publicationDate,year,authors,citationCount,externalIds,openAccessPdf,url,venue";
const MAX_AUTHORS = 10;

interface S2Paper {
	title?: string | null;
	abstract?: string | null;
	publicationDate?: string | null;
	year?: number | null;
	authors?: { name?: string | null }[] | null;
	citationCount?: number | null;
	externalIds?: { DOI?: string | null; ArXiv?: string | null } | null;
	openAccessPdf?: { url?: string | null } | null;
	url?: string | null;
	venue?: string | null;
}

function toPaper(paper: S2Paper): Paper | undefined {
	const title = cleanText(paper.title, 400);
	if (!title) return undefined;
	const doi = normalizeDoi(paper.externalIds?.DOI);
	return {
		title,
		doi,
		arxiv: normalizeArxivId(paper.externalIds?.ArXiv) ?? normalizeArxivId(doi),
		url: paper.url ?? undefined,
		pdfUrl: paper.openAccessPdf?.url || undefined,
		abstract: cleanText(paper.abstract),
		authors: (paper.authors ?? []).slice(0, MAX_AUTHORS).flatMap(author => cleanText(author.name, 100) ?? []),
		venue: cleanText(paper.venue, 200),
		published: paper.publicationDate ?? (paper.year ? String(paper.year) : undefined),
		citations: count(paper.citationCount),
	};
}

async function search(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const params = new URLSearchParams({
		// The search endpoint takes no operators and matches no hyphenated terms.
		query: query.text.replace(/["-]/g, " ").replace(/\s+/g, " ").trim(),
		fields: FIELDS,
		limit: String(query.limit),
	});
	if (query.after || query.before) {
		params.set("publicationDateOrYear", `${query.after ?? ""}:${query.before ? dayBefore(query.before) : ""}`);
	}
	const data = await getJson<{ data?: S2Paper[] | null }>("Semantic Scholar", `${SEARCH_URL}?${params}`, context);
	return (data?.data ?? []).flatMap(paper => toPaper(paper) ?? []);
}

export const semanticScholarSource: PaperSource = { id: "semantic", label: "Semantic Scholar", search };

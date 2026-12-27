/**
 * OpenAlex adapter: the broadest single index (journals, proceedings, arXiv,
 * PubMed), with citation counts and open-access PDF links.
 *
 * Keyless calls share a free per-IP daily budget. Docs: https://developers.openalex.org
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

const WORKS_URL = "https://api.openalex.org/works";
const SELECT =
	"id,doi,display_name,publication_date,authorships,cited_by_count,abstract_inverted_index,primary_location,best_oa_location";
const MAX_AUTHORS = 10;

interface Location {
	landing_page_url?: string | null;
	pdf_url?: string | null;
	source?: { display_name?: string | null } | null;
}

interface Work {
	id?: string | null;
	doi?: string | null;
	display_name?: string | null;
	publication_date?: string | null;
	authorships?: { author?: { display_name?: string | null } | null }[] | null;
	cited_by_count?: number | null;
	abstract_inverted_index?: Record<string, number[]> | null;
	primary_location?: Location | null;
	best_oa_location?: Location | null;
}

/** OpenAlex ships abstracts as word to positions; rebuild the running text. */
function rebuildAbstract(index: Record<string, number[]> | null | undefined): string | undefined {
	if (!index) return undefined;
	const words: string[] = [];
	for (const [word, positions] of Object.entries(index)) {
		for (const position of positions) words[position] = word;
	}
	return cleanText(words.filter(Boolean).join(" "));
}

function toPaper(work: Work): Paper | undefined {
	const title = cleanText(work.display_name, 400);
	if (!title) return undefined;
	const doi = normalizeDoi(work.doi);
	const landing = work.primary_location?.landing_page_url ?? undefined;
	return {
		title,
		doi,
		arxiv: normalizeArxivId(doi) ?? normalizeArxivId(landing),
		url: landing ?? work.id ?? undefined,
		pdfUrl: work.best_oa_location?.pdf_url ?? undefined,
		abstract: rebuildAbstract(work.abstract_inverted_index),
		authors: (work.authorships ?? [])
			.slice(0, MAX_AUTHORS)
			.flatMap(authorship => cleanText(authorship.author?.display_name, 100) ?? []),
		venue: cleanText(work.primary_location?.source?.display_name, 200),
		published: work.publication_date ?? undefined,
		citations: count(work.cited_by_count),
	};
}

async function search(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const params = new URLSearchParams({ search: query.text, select: SELECT, per_page: String(query.limit) });
	const filters: string[] = [];
	if (query.after) filters.push(`from_publication_date:${query.after}`);
	if (query.before) filters.push(`to_publication_date:${dayBefore(query.before)}`);
	if (filters.length > 0) params.set("filter", filters.join(","));
	const data = await getJson<{ results?: Work[] | null }>("OpenAlex", `${WORKS_URL}?${params}`, context);
	return (data?.results ?? []).flatMap(work => toPaper(work) ?? []);
}

export const openAlexSource: PaperSource = { id: "openalex", label: "OpenAlex", search };

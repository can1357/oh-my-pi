/**
 * Crossref adapter: the DOI registry. Authoritative publisher metadata; its
 * keyword relevance is weaker than the dedicated indexes, so it ranks last by
 * default.
 *
 * Keyless; a `mailto` (`papers.email`) moves calls into the polite pool, per
 * Crossref's etiquette. Docs: https://api.crossref.org/swagger-ui/index.html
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

const WORKS_URL = "https://api.crossref.org/works";
const SELECT = "DOI,title,author,issued,is-referenced-by-count,abstract,URL,container-title";
const MAX_AUTHORS = 10;

interface Item {
	DOI?: string | null;
	title?: string[] | null;
	author?: { given?: string | null; family?: string | null; name?: string | null }[] | null;
	issued?: { "date-parts"?: (number | null)[][] | null } | null;
	"is-referenced-by-count"?: number | null;
	abstract?: string | null;
	URL?: string | null;
	"container-title"?: string[] | null;
}

/** `YYYY`, `YYYY-MM` or `YYYY-MM-DD` from Crossref date-parts. */
function issuedDate(item: Item): string | undefined {
	const parts = item.issued?.["date-parts"]?.[0];
	if (!parts || typeof parts[0] !== "number") return undefined;
	return parts
		.filter((part): part is number => typeof part === "number")
		.map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0"))
		.join("-");
}

function toPaper(item: Item): Paper | undefined {
	const title = cleanText(item.title?.[0], 400);
	if (!title) return undefined;
	const doi = normalizeDoi(item.DOI);
	return {
		title,
		doi,
		arxiv: normalizeArxivId(doi),
		url: item.URL ?? undefined,
		// JATS abstracts usually open with a redundant "Abstract" heading.
		abstract: cleanText(item.abstract?.replace(/^\s*<jats:title>[^<]*<\/jats:title>/, "")),
		authors: (item.author ?? [])
			.slice(0, MAX_AUTHORS)
			.flatMap(
				author => cleanText(author.name ?? [author.given, author.family].filter(Boolean).join(" "), 100) ?? [],
			),
		venue: cleanText(item["container-title"]?.[0], 200),
		published: issuedDate(item),
		citations: count(item["is-referenced-by-count"]),
	};
}

async function search(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const params = new URLSearchParams({
		// Crossref matches bag-of-words; quotes would only be noise.
		"query.bibliographic": query.text.replaceAll('"', ""),
		rows: String(query.limit),
		select: SELECT,
	});
	const filters: string[] = [];
	if (query.after) filters.push(`from-pub-date:${query.after}`);
	if (query.before) filters.push(`until-pub-date:${dayBefore(query.before)}`);
	if (filters.length > 0) params.set("filter", filters.join(","));
	if (context.email) params.set("mailto", context.email);
	const data = await getJson<{ message?: { items?: Item[] | null } | null }>(
		"Crossref",
		`${WORKS_URL}?${params}`,
		context,
	);
	return (data?.message?.items ?? []).flatMap(item => toPaper(item) ?? []);
}

export const crossrefSource: PaperSource = { id: "crossref", label: "Crossref", search };

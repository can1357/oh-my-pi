/**
 * Academic papers search provider.
 *
 * Fans one query out to the scholarly indexes in parallel (OpenAlex,
 * Semantic Scholar, Europe PMC and Crossref by default), merges the answers
 * into one record per work (DOI, arXiv id, or normalized title and year), and
 * ranks by how many indexes found the work. An index failing or timing out
 * becomes a note in the answer, never a failed call, unless every index fails.
 *
 * Results link the DOI (or arXiv abstract) page; snippets carry the index
 * provenance, citation count, venue, open-access PDF link, and abstract.
 *
 * Configuration: `papers.sources` (`PAPERS_SOURCES`) selects and orders the
 * indexes; `papers.email` (`PAPERS_EMAIL`) identifies the caller in every
 * request's User-Agent, to Crossref's polite pool, and to Europe PMC.
 */
import { isSettingsInitialized, settings } from "../../../../config/settings";
import { cfgPapersEmail, cfgPapersSources } from "../../../settings";
import { parseSearchQuery, type QuerySyntax } from "../../query";
import { SearchProviderError, type SearchResponse, type SearchSource } from "../../types";
import { clampNumResults, dateToAgeSeconds, recencyAfterDate } from "../../utils";
import type { SearchParams } from "../base";
import { SearchProvider } from "../base";
import { type FanOutDeadlines, fanOutWithDeadlines, keywordQuery, withHardTimeout } from "../utils";
import { crossrefSource } from "./crossref";
import { europePmcSource } from "./europepmc";
import { type MergedPaper, mergePapers } from "./merge";
import { openAlexSource } from "./openalex";
import { semanticScholarSource } from "./semantic";
import { PAPER_SOURCE_IDS, type Paper, type PaperQuery, type PaperSource, type PaperSourceId } from "./types";

const SOURCES: Record<PaperSourceId, PaperSource> = {
	openalex: openAlexSource,
	semantic: semanticScholarSource,
	europepmc: europePmcSource,
	crossref: crossrefSource,
};

const DEFAULT_NUM_RESULTS = 12;
const MAX_NUM_RESULTS = 40;
const MAX_SNIPPET_ABSTRACT_CHARS = 600;
const MAX_LISTED_AUTHORS = 3;

/**
 * Soft deadline: past it the fan-out returns once one index has answered.
 * OpenAlex and Semantic Scholar answer in 0.1-1s and Crossref in 1-2.5s;
 * Europe PMC ranges from 1s to tens of seconds, so it is bonus coverage past
 * this point.
 */
const SOFT_DEADLINE_MS = 4_000;
/** Hard deadline: the fan-out returns whatever it has. */
const HARD_DEADLINE_MS = 30_000;

/** The indexes match plain terms and quoted phrases; other operators would be searched literally. */
const PAPERS_QUERY_SYNTAX: QuerySyntax = { phrases: true };

/** Overrides for direct callers and tests; production reads settings. */
export interface PapersSearchOptions {
	sources?: readonly string[];
	email?: string;
	deadlines?: Partial<FanOutDeadlines>;
}

/**
 * Validate an index selection, keeping its (ranking-priority) order and
 * dropping repeats.
 *
 * @throws {SearchProviderError} 400 for an empty selection or an unknown index.
 */
function selectSources(ids: readonly string[]): PaperSource[] {
	const unique = [...new Set(ids.map(id => id.trim().toLowerCase()).filter(Boolean))];
	if (unique.length === 0) {
		throw new SearchProviderError("papers", "papers.sources selects no index", 400);
	}
	return unique.map(id => {
		if (!Object.hasOwn(SOURCES, id)) {
			throw new SearchProviderError(
				"papers",
				`Unknown papers index "${id}" in papers.sources (known: ${PAPER_SOURCE_IDS.join(", ")})`,
				400,
			);
		}
		return SOURCES[id as PaperSourceId];
	});
}

function toSource({ paper, sources }: MergedPaper): SearchSource | undefined {
	// Canonical link: DOI page, then arXiv abstract, then the index's landing page.
	// An arXiv-minted DOI (10.48550/arxiv.*) only redirects to the arXiv abstract
	// page, so link there directly: the redirect is certain, and `site:arxiv.org`
	// scoping keeps the paper instead of filtering out every DOI link.
	const mintedArxiv = paper.doi?.match(/^10\.48550\/arxiv\.(.+)$/i)?.[1];
	const url = mintedArxiv
		? `https://arxiv.org/abs/${mintedArxiv}`
		: paper.doi
			? `https://doi.org/${paper.doi}`
			: paper.arxiv
				? `https://arxiv.org/abs/${paper.arxiv}`
				: paper.url;
	if (!url) return undefined;
	const meta = [
		sources.map(id => SOURCES[id].label).join(" + "),
		paper.citations !== undefined ? `${paper.citations} citations` : undefined,
		paper.venue,
		paper.arxiv && paper.doi ? `arXiv:${paper.arxiv}` : undefined,
		paper.pdfUrl ? `PDF: ${paper.pdfUrl}` : undefined,
	].filter(Boolean);
	const abstract =
		paper.abstract && paper.abstract.length > MAX_SNIPPET_ABSTRACT_CHARS
			? `${paper.abstract.slice(0, MAX_SNIPPET_ABSTRACT_CHARS - 1)}…`
			: paper.abstract;
	const authors =
		paper.authors.length > MAX_LISTED_AUTHORS
			? `${paper.authors.slice(0, MAX_LISTED_AUTHORS).join(", ")} et al.`
			: paper.authors.join(", ");
	return {
		title: paper.title,
		url,
		snippet: [meta.join(" · "), abstract].filter(Boolean).join("\n"),
		publishedDate: paper.published,
		ageSeconds: dateToAgeSeconds(paper.published),
		author: authors || undefined,
	};
}

/**
 * Search the configured scholarly indexes and merge their answers.
 *
 * # Errors
 * {@link SearchProviderError} 400 for a query without keywords or an invalid
 * index selection, 503 when no index answered (every one failed or timed out).
 */
export async function searchPapers(params: SearchParams, options: PapersSearchOptions = {}): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const limit = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	// `intitle:`/`intext:` values are keywords to an index matching title and abstract together.
	const scoped = [...parsed.inTitle, ...parsed.inText].map(text => ({ text }));
	const query: PaperQuery = {
		text: keywordQuery("papers", { ...parsed, terms: [...parsed.terms, ...scoped] }, PAPERS_QUERY_SYNTAX),
		after: parsed.after ?? (params.recency && !parsed.before ? recencyAfterDate(params.recency) : undefined),
		before: parsed.before,
		limit,
	};
	const sources = selectSources(
		options.sources ??
			(isSettingsInitialized() ? cfgPapersSources.get(settings) : cfgPapersSources.envValue()) ??
			PAPER_SOURCE_IDS,
	);
	const email =
		options.email ??
		((isSettingsInitialized() ? cfgPapersEmail.get(settings) : cfgPapersEmail.envValue())?.trim() || undefined);
	const fetchImpl = params.fetch ?? fetch;

	const started = performance.now();
	const elapsed: number[] = [];
	const { results, failures } = await fanOutWithDeadlines(
		sources.map((source, index) => async (signal: AbortSignal) => {
			const papers = await source.search(query, { fetch: fetchImpl, signal, email });
			elapsed[index] = performance.now() - started;
			return papers;
		}),
		withHardTimeout(params.signal, params.timeoutMs),
		{
			softMs: options.deadlines?.softMs ?? SOFT_DEADLINE_MS,
			hardMs: options.deadlines?.hardMs ?? HARD_DEADLINE_MS,
		},
	);
	const waited = performance.now() - started;

	const failed = new Map(failures.map(({ index, error }) => [index, error]));
	const answered: { source: PaperSourceId; papers: Paper[] }[] = [];
	const coverage = sources.map((source, index) => {
		const papers = results[index];
		if (papers) {
			answered.push({ source: source.id, papers });
			return `${source.label} ${papers.length} (${(elapsed[index] / 1000).toFixed(1)}s)`;
		}
		if (!failed.has(index)) return `${source.label} timed out after ${(waited / 1000).toFixed(1)}s`;
		const error = failed.get(index);
		return `${source.label} failed: ${error instanceof Error ? error.message : String(error)}`;
	});
	const answer = `Indexes: ${coverage.join("; ")}.`;
	if (answered.length === 0) {
		throw new SearchProviderError("papers", `No paper index answered. ${answer}`, 503);
	}

	const merged = mergePapers(answered)
		.flatMap(entry => toSource(entry) ?? [])
		.slice(0, limit);
	return { provider: "papers", sources: merged, answer };
}

/**
 * Scholarly literature across OpenAlex, Semantic Scholar, Europe PMC and
 * Crossref, through their public APIs (no API key). A vertical engine outside
 * the `web` role defaults: it runs only when a role, fallback chain, or
 * request selects `web/papers`.
 */
export class PapersProvider extends SearchProvider {
	readonly id = "papers";
	readonly label = "Academic Papers";

	isAvailable(): boolean {
		return true;
	}

	override isKeyless(): boolean {
		return true;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchPapers(params);
	}
}

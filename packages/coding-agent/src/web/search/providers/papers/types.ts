/**
 * Shared shapes for the `papers` search provider: the normalized paper record
 * every index adapter produces, the query they consume, and the identifier
 * and text helpers the adapters and the merge share.
 */
import type { FetchImpl } from "@oh-my-pi/pi-ai";

/** Indexes the provider can fan out to, in default ranking-tiebreak order. */
export const PAPER_SOURCE_IDS = ["openalex", "semantic", "europepmc", "crossref"] as const;
export type PaperSourceId = (typeof PAPER_SOURCE_IDS)[number];

/** One paper as an index reports it, normalized across indexes. */
export interface Paper {
	title: string;
	/** Lower-cased bare DOI (`10.x/y`). */
	doi?: string;
	/** arXiv identifier without version suffix (`2005.11401`). */
	arxiv?: string;
	/** Landing page, used only when the paper has neither DOI nor arXiv id. */
	url?: string;
	/** Open-access PDF location, when the index knows one. */
	pdfUrl?: string;
	abstract?: string;
	authors: string[];
	venue?: string;
	/** `YYYY-MM-DD`, or a shorter `YYYY[-MM]` when the index has no full date. */
	published?: string;
	citations?: number;
}

/** Search request every index adapter receives. */
export interface PaperQuery {
	/** Keyword query; quoted phrases are kept for indexes that honor them. */
	text: string;
	/** Inclusive lower publication-date bound, `YYYY-MM-DD`. */
	after?: string;
	/** Exclusive upper publication-date bound, `YYYY-MM-DD`. */
	before?: string;
	limit: number;
}

/** Per-request transport and identity an adapter needs. */
export interface SourceContext {
	fetch: FetchImpl;
	signal: AbortSignal;
	/** Caller's contact address (`papers.email`): User-Agent, Crossref `mailto`, Europe PMC `email`. */
	email?: string;
}

/** One scholarly index. */
export interface PaperSource {
	id: PaperSourceId;
	label: string;
	search(query: PaperQuery, context: SourceContext): Promise<Paper[]>;
}

const DOI_PATTERN = /^10\.\d{4,9}\/\S+$/;
const ARXIV_PATTERN = /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})$/i;
const ARXIV_DOI_PREFIX = "10.48550/arxiv.";

/** Bare lower-cased DOI from a DOI, `doi:` form, or doi.org URL; `undefined` for anything else. */
export function normalizeDoi(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const doi = value
		.trim()
		.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
		.replace(/^doi:/i, "")
		.toLowerCase();
	return DOI_PATTERN.test(doi) ? doi : undefined;
}

/** arXiv id without version from an id, `arXiv:` form, arXiv-minted DOI, or abs/pdf URL. */
export function normalizeArxivId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	let id = value.trim();
	const url = id.match(/arxiv\.org\/(?:abs|pdf)\/([^?#]+?)(?:\.pdf)?(?:[?#].*)?$/i);
	if (url) id = url[1];
	else if (id.toLowerCase().startsWith(ARXIV_DOI_PREFIX)) id = id.slice(ARXIV_DOI_PREFIX.length);
	id = id.replace(/^arxiv:/i, "").replace(/v\d+$/i, "");
	return ARXIV_PATTERN.test(id) ? id.toLowerCase() : undefined;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/**
 * Plain text from an index field: JATS/HTML tags dropped, common entities
 * decoded, whitespace collapsed, capped at `max` characters. Only XML-shaped
 * tags are dropped (a name, then quoted `name="value"` attributes), so
 * mathematical text like `p<0.05` or `k<n and n>1000` survives; entities decode
 * after the strip, so escaped `&lt;` never reaches it.
 */
export function cleanText(value: unknown, max = 1_000): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value
		.replace(/<\/?[A-Za-z][\w:.-]*(?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/g, " ")
		.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
			if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? entity;
			const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
			return Number.isInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
		})
		.replace(/\s+/g, " ")
		.trim();
	if (!text) return undefined;
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Non-negative integer count, or `undefined`. */
export function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** The day before an ISO date: turns an exclusive `before:` bound into the inclusive one the indexes take. */
export function dayBefore(date: string): string {
	return new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10);
}

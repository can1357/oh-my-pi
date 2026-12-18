/**
 * Cross-index paper merge: one record per work, keyed by DOI, arXiv id, or
 * normalized title and year, ranked by how many indexes agree.
 */
import type { Paper, PaperSourceId } from "./types";

/** Titles shorter than this (normalized) are too generic to merge on ("Introduction", "Editorial"). */
const MIN_TITLE_KEY_CHARS = 20;

/** One work merged across indexes. */
export interface MergedPaper {
	paper: Paper;
	/** Indexes that returned this work, in merge order. */
	sources: PaperSourceId[];
	/** Best (lowest) per-index rank observed. */
	bestRank: number;
	/** First-seen insertion index; final tiebreak keeps ordering deterministic. */
	order: number;
}

/** Identity keys a paper can match on, strongest first. */
function paperKeys(paper: Paper): string[] {
	const keys: string[] = [];
	if (paper.doi) keys.push(`doi:${paper.doi}`);
	if (paper.arxiv) keys.push(`arxiv:${paper.arxiv}`);
	const title = paper.title
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "");
	const year = paper.published?.match(/^\d{4}/)?.[0] ?? "";
	if (title.length >= MIN_TITLE_KEY_CHARS) keys.push(`title:${title}:${year}`);
	return keys;
}

/** Fold `next` into `into`: fill gaps, keep the most informative value of each field. */
function mergeFields(into: Paper, next: Paper): void {
	into.doi ??= next.doi;
	into.arxiv ??= next.arxiv;
	into.url ??= next.url;
	into.pdfUrl ??= next.pdfUrl;
	into.venue ??= next.venue;
	if (next.abstract && next.abstract.length > (into.abstract?.length ?? 0)) into.abstract = next.abstract;
	if (next.authors.length > into.authors.length) into.authors = next.authors;
	if (next.citations !== undefined && next.citations > (into.citations ?? -1)) into.citations = next.citations;
	// A full date beats a bare year for the same work.
	if (next.published && next.published.length > (into.published?.length ?? 0)) into.published = next.published;
}

/**
 * Merge per-index ranked lists, given in index-priority order. Works dedupe
 * on any shared key; ranking is by index agreement, then best per-index rank,
 * then first appearance, so equal-rank singletons interleave across indexes
 * in priority order.
 */
export function mergePapers(lists: readonly { source: PaperSourceId; papers: readonly Paper[] }[]): MergedPaper[] {
	const byKey = new Map<string, MergedPaper>();
	const merged: MergedPaper[] = [];
	for (const { source, papers } of lists) {
		for (const [rank, paper] of papers.entries()) {
			const keys = paperKeys(paper);
			const existing = keys.map(key => byKey.get(key)).find(entry => entry !== undefined);
			const entry = existing ?? { paper: { ...paper }, sources: [], bestRank: rank, order: merged.length };
			if (existing) {
				mergeFields(existing.paper, paper);
				existing.bestRank = Math.min(existing.bestRank, rank);
			} else {
				merged.push(entry);
			}
			if (!entry.sources.includes(source)) entry.sources.push(source);
			// Register every key (including ones the merge just filled) so later lists match on any of them.
			for (const key of paperKeys(entry.paper)) if (!byKey.has(key)) byKey.set(key, entry);
			for (const key of keys) if (!byKey.has(key)) byKey.set(key, entry);
		}
	}
	return merged.sort((a, b) => b.sources.length - a.sources.length || a.bestRank - b.bestRank || a.order - b.order);
}

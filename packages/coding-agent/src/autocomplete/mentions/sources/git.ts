/**
 * The Git mention category: one `@git:` source over two halves that answer the same scope,
 * {@link GitRefsMentionPart} (diffs, branches, commits, tags) and {@link GithubMentionPart}
 * (pull requests, issues). Each half narrows by `subKind` on its own, so a `@git:pr:` query runs
 * only the GitHub half and `@git:branch:` only the refs one; a whole-scope query merges both
 * results, refs first at equal match strength.
 */
import {
	MATCH_TIER,
	type MatchTier,
	type MentionItem,
	type MentionPart,
	type MentionQuery,
	type MentionSource,
	type MentionSourceResult,
} from "../types";
import { GithubMentionPart } from "./forge";
import { GitRefsMentionPart } from "./vcs";

/** The halves' results in order, under one header: the best tier and the summed totals. */
function mergeResults(results: readonly MentionSourceResult[]): MentionSourceResult {
	const items: MentionItem[] = [];
	let bestTier: MatchTier = MATCH_TIER.None;
	let total = 0;
	let loading = false;
	for (const result of results) {
		items.push(...result.items);
		if (result.bestTier < bestTier) bestTier = result.bestTier;
		total += result.total;
		loading ||= result.loading === true;
	}
	return {
		category: "vcs",
		items,
		bestTier: items.length > 0 ? bestTier : MATCH_TIER.None,
		total,
		loading,
		available: items.length > 0 || results.some(result => result.available),
	};
}

/** Git mention source: repository refs and GitHub pull requests/issues of one working tree. */
export class GitMentionSource implements MentionSource {
	readonly id = "vcs" as const;
	readonly label = "Git";

	readonly #parts: readonly MentionPart[];

	constructor(getCwd: () => string, refs: GitRefsMentionPart) {
		this.#parts = [refs, new GithubMentionPart(getCwd)];
	}

	warm(signal: AbortSignal): void {
		for (const part of this.#parts) part.warm?.(signal);
	}

	querySync(q: MentionQuery): MentionSourceResult {
		return mergeResults(this.#parts.map(part => part.querySync(q)));
	}

	async queryAsync(
		q: MentionQuery,
		signal: AbortSignal,
		onPartial: (result: MentionSourceResult) => void,
	): Promise<MentionSourceResult | null> {
		const current = new Map<MentionPart, MentionSourceResult>();
		const merged = () => mergeResults(this.#parts.map(part => current.get(part) ?? part.querySync(q)));
		const emit = (): void => {
			if (!signal.aborted) onPartial(merged());
		};

		await Promise.all(
			this.#parts.map(async part => {
				if (!part.queryAsync) return;
				const baseline = part.querySync(q);
				if (signal.aborted) return;
				current.set(part, baseline);
				const refine = async () => {
					const settled = await part.queryAsync!(q, signal, partial => {
						current.set(part, partial);
						emit();
					});
					if (signal.aborted || !settled) return;
					current.set(part, settled);
					emit();
				};
				await refine();
			}),
		);

		if (signal.aborted) return null;
		return merged();
	}
}

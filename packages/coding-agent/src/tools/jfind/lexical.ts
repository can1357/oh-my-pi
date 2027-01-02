/**
 * Lexical prior: per-file matching-line counts per keyword from native count-mode
 * grep passes, turned into IDF weights and a file score that ranks candidates
 * alongside or ahead of model judgments.
 */
import * as natives from "@oh-my-pi/pi-natives";
import { untilAborted } from "@oh-my-pi/pi-utils";

/** Maximum native grep walks in flight at once. Count mode returns one integer per file with no line streaming. */
const GREP_CONCURRENCY = 8;

export interface GrepIndex {
	/** Lowercased, non-empty keywords; `perFileKw` vectors align with this. */
	keywords: string[];
	/** rel file path → per-keyword matching-line counts. */
	perFileKw: Map<string, number[]>;
	/** Files the walk offered for scanning, including oversized ones. */
	filesScanned: number;
	/** The scan budget expired; only counts delivered before it fired are retained. */
	partial?: boolean;
}

/** Regex-escape a literal keyword for native grep. */
function escapeRegex(keyword: string): string {
	return keyword.replace(/[\\.+*?()|[\]{}^$#&\-~]/g, "\\$&");
}

export interface GrepIndexOptions {
	includeHidden: boolean;
	/** Filesystem URL roots and their entries resolve through. */
	filesystem: natives.ShellFilesystem;
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Stop indexing early and keep streamed counts, unlike caller cancellation. */
	budgetMs?: number;
	/** External budget signal (such as a tool deadline) that stops indexing cleanly as partial. */
	budgetSignal?: AbortSignal;
}

/**
 * Count matching lines per keyword (case-insensitive) in every file under
 * `root`, keyed like `FileEntry.rel`: root-relative, or a file root's own
 * path. Native count-mode walks avoid streaming raw matching lines into JS
 * while still streaming per-file counts incrementally so budget expiries keep
 * partial evidence.
 */
export async function grepIndex(
	root: string,
	rawKeywords: readonly string[],
	options: GrepIndexOptions,
): Promise<GrepIndex> {
	const keywords = rawKeywords.map(keyword => keyword.toLowerCase()).filter(keyword => keyword.length > 0);
	const index: GrepIndex = { keywords, perFileKw: new Map(), filesScanned: 0 };
	if (keywords.length === 0) return index;
	const { perFileKw } = index;
	const timeoutSignal = options.budgetMs === undefined ? undefined : AbortSignal.timeout(options.budgetMs);
	const signals = [options.signal, options.budgetSignal, timeoutSignal].filter(
		(candidate): candidate is AbortSignal => candidate !== undefined,
	);
	const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
	const record = (k: number, matches: readonly natives.GrepMatch[]) => {
		for (const match of matches) {
			let counts = perFileKw.get(match.path);
			if (!counts) {
				counts = Array.from({ length: keywords.length }, () => 0);
				perFileKw.set(match.path, counts);
			}
			counts[k]! += match.matchCount ?? 1;
		}
	};

	let next = 0;
	const worker = async () => {
		while (next < keywords.length) {
			if (signal?.aborted) {
				if (options.signal?.aborted) throw options.signal.reason;
				index.partial = true;
				return;
			}
			const k = next++;
			const scan = natives.grep({
				pattern: escapeRegex(keywords[k]!),
				path: root,
				ignoreCase: true,
				hidden: options.includeHidden,
				gitignore: true,
				mode: natives.GrepOutputMode.Count,
				filesystem: options.filesystem,
				signal,
				timeoutMs: options.timeoutMs,
			});
			try {
				const result = await untilAborted(signal, scan);
				if (result.matches.length > 0) record(k, result.matches);
				index.filesScanned = Math.max(index.filesScanned, result.filesSearched + (result.skippedOversized ?? 0));
			} catch (error) {
				if (!signal?.aborted || options.signal?.aborted) throw error;
				index.partial = true;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(GREP_CONCURRENCY, keywords.length) }, worker));
	return index;
}

/**
 * Inverse document frequency per keyword, clamped to `[0.5, 6]`: rarity is
 * capped so a word occurring once in a test fixture cannot beat an
 * implementation that contains several query concepts repeatedly.
 */
export function idf(index: GrepIndex): number[] {
	return index.keywords.map((_, k) => {
		let df = 0;
		for (const counts of index.perFileKw.values()) {
			if ((counts[k] ?? 0) > 0) df++;
		}
		const weight = Math.log((index.filesScanned + 1) / (df + 1));
		return Math.min(6, Math.max(0.5, weight));
	});
}

/**
 * Lexical rank of a file: rare query terms count more, log-scaled frequency
 * keeps common words in a giant file from overwhelming a compact
 * implementation with several terms, and a keyword in the path is worth two
 * extra log-units.
 */
export function fileScore(
	counts: readonly number[],
	weights: readonly number[],
	rel: string,
	keywords: readonly string[],
): number {
	const lower = rel.toLowerCase();
	let score = 0;
	for (let k = 0; k < keywords.length; k++) {
		const inPath = lower.includes(keywords[k]!) ? 1 : 0;
		score += weights[k]! * (2 * inPath + Math.log1p(counts[k] ?? 0));
	}
	return score;
}

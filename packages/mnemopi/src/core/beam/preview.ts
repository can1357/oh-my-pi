/**
 * Default per-result content preview cap enforced by {@link recall}. Content
 * longer than this is clipped so callers see a bounded preview; the full row
 * remains reachable via `Mnemopi.get()` (and, in the coding-agent, `memory://<id>`).
 * Overridable per call via {@link RecallOptions.contentPreviewChars}.
 */
export const RECALL_CONTENT_PREVIEW_CHARS = 500;

export interface RecallPreviewOptions {
	/** Query text used to select the most relevant window(s) instead of the raw head. */
	query?: string;
	/** Maximum number of non-overlapping preview windows to combine (1..5, default 1). */
	maxWindows?: number;
}

export interface RecallPreviewResult {
	content: string;
	truncated: boolean;
	fullLength: number;
	/** IDF-weighted lexical query coverage of the best selected window (0..1). */
	windowCoverage?: number;
	/** Number of preview windows combined into `content`. */
	windowCount?: number;
}

interface PreviewWindow {
	start: number;
	end: number;
	text: string;
	content: string;
}

interface WindowLexScore {
	score: number;
	cov: number;
}

const MAX_PREVIEW_WINDOWS = 5;
const MULTI_WINDOW_MIN_COV = 0.15;
const MULTI_WINDOW_REL_RATIO = 0.45;
const MULTI_WINDOW_SEPARATOR = "\n[…]\n";

const PREVIEW_STOP_WORDS = new Set([
	// Turkish function and interrogative words (ASCII-folded)
	"bir",
	"bu",
	"su",
	"ve",
	"veya",
	"ya",
	"da",
	"de",
	"ki",
	"ile",
	"icin",
	"gibi",
	"kadar",
	"daha",
	"en",
	"cok",
	"az",
	"ama",
	"fakat",
	"ancak",
	"cunku",
	"eger",
	"ise",
	"mi",
	"mu",
	"nedir",
	"ne",
	"nasil",
	"neden",
	"niye",
	"hangi",
	"kim",
	"kac",
	"nerede",
	"nereden",
	"nereye",
	"neyi",
	"kime",
	"olan",
	"olarak",
	"var",
	"yok",
	"degil",
	"oldu",
	"oluyor",
	"olsun",
	"olur",
	"sonra",
	"once",
	"gore",
	"uzerinde",
	"hakkinda",
	"konusunda",
	"icinde",
	"disinda",
	"arasinda",
	"tarafindan",
	"kendi",
	"bazi",
	"tum",
	"butun",
	"her",
	"hic",
	"bana",
	"sana",
	"benim",
	"senin",
	"bizim",
	"bunu",
	"sunu",
	"onu",
	"bunlar",
	"sunlar",
	"onlar",
	"olabilir",
	"gerekiyor",
	"lazim",
	"istiyor",
	// English function and interrogative words
	"the",
	"and",
	"for",
	"with",
	"that",
	"this",
	"from",
	"what",
	"how",
	"why",
	"when",
	"where",
	"which",
	"who",
	"are",
	"was",
	"were",
	"have",
	"has",
	"not",
	"can",
	"will",
	"about",
	"into",
	"than",
	"then",
	"only",
	"also",
]);

function round4(value: number): number {
	return Math.round(value * 10000) / 10000;
}

function clampMaxWindows(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return 1;
	return Math.max(1, Math.min(MAX_PREVIEW_WINDOWS, Math.floor(value)));
}

function foldPreviewText(text: string): string {
	return text
		.toLocaleLowerCase("tr")
		.normalize("NFKC")
		.replace(/ı/g, "i")
		.replace(/ç/g, "c")
		.replace(/ğ/g, "g")
		.replace(/ö/g, "o")
		.replace(/ş/g, "s")
		.replace(/ü/g, "u")
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

function stripTranscriptProtocol(text: string): string {
	return text
		.replace(/\[(?:role:\s*(?:user|assistant|system)|(?:user|assistant|system):end)\]/gi, " ")
		.replace(/\[Image #\d+,\s*\d+x\d+\]/gi, " ")
		.replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function extractPreviewQueryTokens(query: string): string[] {
	const all = foldPreviewText(query)
		.split(" ")
		.filter(token => token.length >= 2);
	const filtered = all.filter(token => !PREVIEW_STOP_WORDS.has(token));
	return [...new Set(filtered.length > 0 ? filtered : all)];
}

function tokenMatchWeight(queryToken: string, windowToken: string): number {
	if (queryToken === windowToken) return 1;
	const minLen = Math.min(queryToken.length, windowToken.length);
	if (minLen < 4) return 0;
	if (windowToken.startsWith(queryToken) || queryToken.startsWith(windowToken)) return 0.9;
	if (minLen >= 5) {
		let shared = 0;
		while (shared < minLen && queryToken[shared] === windowToken[shared]) shared += 1;
		if (shared >= Math.max(5, Math.floor(minLen * 0.72))) return 0.75;
	}
	return 0;
}

function headClip(content: string, limit: number): string {
	return `${content.slice(0, Math.max(0, limit - 1))}…`;
}

function buildPreviewWindows(content: string, limit: number): PreviewWindow[] {
	if (limit <= 0 || content.length <= limit) {
		return [{ start: 0, end: content.length, text: content, content }];
	}
	const maxBody = Math.max(1, limit - 1);
	const stride = Math.max(20, Math.min(100, Math.floor(limit / 5)));
	const offsets: number[] = [];
	const lastOffset = Math.max(0, content.length - maxBody);
	for (let offset = 0; offset <= lastOffset; offset += stride) offsets.push(offset);
	if (offsets[offsets.length - 1] !== lastOffset) offsets.push(lastOffset);

	const windows: PreviewWindow[] = [];
	for (const offset of offsets) {
		let start = offset;
		let end = Math.min(content.length, offset + maxBody);
		if (start > 0) {
			while (start < end && !/\s/.test(content[start - 1] ?? "")) start += 1;
			while (start < end && /\s/.test(content[start] ?? "")) start += 1;
		}
		const budget = limit - (start > 0 ? 1 : 0) - (end < content.length ? 1 : 0);
		end = Math.min(end, start + Math.max(1, budget));
		if (end < content.length) {
			while (end > start && !/\s/.test(content[end] ?? "")) end -= 1;
			while (end > start && /\s/.test(content[end - 1] ?? "")) end -= 1;
		}
		if (end <= start) {
			start = offset;
			end = Math.min(content.length, start + Math.max(1, limit - (start > 0 ? 2 : 1)));
		}
		if (windows.some(win => win.start === start && win.end === end)) continue;
		const body = content.slice(start, end);
		const formatted = `${start > 0 ? "…" : ""}${body}${end < content.length ? "…" : ""}`;
		windows.push({ start, end, text: body, content: formatted });
	}
	return windows;
}

function tokenizeWindow(text: string): string[] {
	const cleaned = stripTranscriptProtocol(text) || text;
	return foldPreviewText(cleaned).split(" ").filter(Boolean);
}

function scoreWindowSet(
	queryTokens: readonly string[],
	perItemTokens: readonly (readonly (readonly string[])[])[],
): WindowLexScore[][] {
	if (queryTokens.length === 0) {
		return perItemTokens.map(itemWindows => itemWindows.map(() => ({ score: 0, cov: 0 })));
	}
	let totalWindows = 0;
	for (const itemWindows of perItemTokens) totalWindows += itemWindows.length;
	const idfs = queryTokens.map(qTok => {
		let df = 0;
		for (const itemWindows of perItemTokens) {
			for (const words of itemWindows) {
				if (words.some(word => tokenMatchWeight(qTok, word) > 0)) df += 1;
			}
		}
		return Math.log(1 + (totalWindows + 1) / (df + 0.5));
	});
	const totalIdf = idfs.reduce((sum, value) => sum + value, 0);

	return perItemTokens.map(itemWindows =>
		itemWindows.map(words => {
			let score = 0;
			let matchedIdf = 0;
			for (let qi = 0; qi < queryTokens.length; qi += 1) {
				const qTok = queryTokens[qi];
				const idf = idfs[qi] ?? 0;
				if (qTok === undefined) continue;
				let bestWeight = 0;
				let tf = 0;
				for (const word of words) {
					const weight = tokenMatchWeight(qTok, word);
					if (weight > 0) {
						tf += 1;
						if (weight > bestWeight) bestWeight = weight;
					}
				}
				if (bestWeight > 0) {
					score += idf * bestWeight * ((tf * 2.2) / (tf + 1.2));
					matchedIdf += idf * bestWeight;
				}
			}
			return {
				score,
				cov: totalIdf > 0 ? matchedIdf / totalIdf : 0,
			};
		}),
	);
}

function selectWindowsForItem(
	fullContent: string,
	limit: number,
	windows: readonly PreviewWindow[],
	scores: readonly WindowLexScore[],
	maxWindows: number,
): RecallPreviewResult {
	const fullLength = fullContent.length;
	const bestSingleCov = scores.reduce((max, entry) => (entry.cov > max ? entry.cov : max), 0);
	if (limit <= 0 || fullLength <= limit) {
		return {
			content: fullContent,
			truncated: false,
			fullLength,
			windowCoverage: round4(bestSingleCov),
			windowCount: 1,
		};
	}
	if (limit <= 2) {
		return {
			content: headClip(fullContent, limit),
			truncated: true,
			fullLength,
			windowCoverage: round4(bestSingleCov),
			windowCount: 1,
		};
	}

	const order = windows
		.map((_, index) => index)
		.sort((left, right) => (scores[right]?.score ?? 0) - (scores[left]?.score ?? 0) || left - right);
	const bestIndex = order[0] ?? 0;
	const bestScore = scores[bestIndex]?.score ?? 0;

	if (bestScore <= 0) {
		return {
			content: headClip(fullContent, limit),
			truncated: true,
			fullLength,
			windowCoverage: 0,
			windowCount: 1,
		};
	}

	const minSeparation = Math.max(40, Math.floor(limit / 2));
	const picked: number[] = [bestIndex];
	if (maxWindows > 1) {
		for (const idx of order) {
			if (picked.length >= maxWindows) break;
			if (picked.includes(idx)) continue;
			const candidate = windows[idx];
			const score = scores[idx];
			if (!candidate || !score) continue;
			const farEnough = picked.every(existing => {
				const other = windows[existing];
				return other !== undefined && Math.abs(other.start - candidate.start) >= minSeparation;
			});
			if (!farEnough) continue;
			if (score.cov >= MULTI_WINDOW_MIN_COV && score.score >= MULTI_WINDOW_REL_RATIO * bestScore) {
				picked.push(idx);
			}
		}
	}

	picked.sort((left, right) => left - right);
	const selectedCov = picked.reduce((max, idx) => {
		const cov = scores[idx]?.cov ?? 0;
		return cov > max ? cov : max;
	}, 0);

	// Merge overlapping or touching windows so continuous multi-sentence answers stay intact with zero duplication.
	const spans: Array<{ start: number; end: number }> = [];
	for (const idx of picked) {
		const win = windows[idx];
		if (!win) continue;
		const prev = spans[spans.length - 1];
		if (prev && win.start <= prev.end) {
			prev.end = Math.max(prev.end, win.end);
		} else {
			spans.push({ start: win.start, end: win.end });
		}
	}

	if (spans.length === 1) {
		const only = spans[0];
		if (only && only.start === 0 && picked.length === 1) {
			// Preserve exact `limit` character head clipping when a single match starts at index 0.
			return {
				content: headClip(fullContent, limit),
				truncated: true,
				fullLength,
				windowCoverage: round4(selectedCov),
				windowCount: 1,
			};
		}
		if (only) {
			let { start, end } = only;
			if (picked.length === 1) {
				// Fill the single-window budget even if the scored window stopped at a word boundary.
				if (start + limit - 2 >= fullLength - 1) {
					start = fullLength - (limit - 1);
					end = fullLength;
				} else {
					end = start + limit - 2;
				}
			}
			if ((fullContent.charCodeAt(start) & 0xfc00) === 0xdc00) start += 1;
			if ((fullContent.charCodeAt(end - 1) & 0xfc00) === 0xd800) end -= 1;
			const formatted = `${start > 0 ? "…" : ""}${fullContent.slice(start, end)}${end < fullLength ? "…" : ""}`;
			return {
				content: formatted,
				truncated: only.start > 0 || only.end < fullLength,
				fullLength,
				windowCoverage: round4(selectedCov),
				windowCount: 1,
			};
		}
	}

	const merged = spans
		.map(
			span =>
				`${span.start > 0 ? "…" : ""}${fullContent.slice(span.start, span.end)}${span.end < fullLength ? "…" : ""}`,
		)
		.join(MULTI_WINDOW_SEPARATOR);
	return {
		content: merged,
		truncated: true,
		fullLength,
		windowCoverage: round4(selectedCov),
		windowCount: spans.length,
	};
}

/**
 * Clip `content` to a bounded preview. Without `options.query`, clips strictly from the head to
 * `limit` characters (replacing the final character with `…`). With `options.query`, selects the
 * highest-scoring window(s) via IDF-weighted multilingual prefix/stem lexical matching so relevant
 * turns deep inside long transcripts surface without extra embedding calls.
 */
export function clipRecallContent(
	content: string,
	limit: number = RECALL_CONTENT_PREVIEW_CHARS,
	options: RecallPreviewOptions = {},
): RecallPreviewResult {
	const fullLength = content.length;
	const query = options.query?.trim() ?? "";
	if (query.length === 0) {
		if (limit <= 0 || fullLength <= limit) {
			return { content, truncated: false, fullLength };
		}
		return { content: headClip(content, limit), truncated: true, fullLength };
	}

	const queryTokens = extractPreviewQueryTokens(query);
	const windows = buildPreviewWindows(content, limit);
	const windowTokens = windows.map(win => tokenizeWindow(win.text));
	const scores = scoreWindowSet(queryTokens, [windowTokens])[0] ?? [];
	return selectWindowsForItem(content, limit, windows, scores, clampMaxWindows(options.maxWindows));
}

export interface BatchPreviewItem<T> {
	item: T;
	fullContent: string;
}

export interface BatchPreviewOptions {
	limit?: number;
	maxWindows?: number;
	minWindowCoverage?: number;
}

/**
 * Apply query-aware previews across a ranked candidate set using cross-result IDF, and optionally
 * abstain on results whose best preview window falls below `minWindowCoverage`.
 */
export function applyBatchQueryPreviews<
	T extends { content: string; truncated?: boolean; full_length?: number; window_lex_cov?: number },
>(query: string, entries: readonly BatchPreviewItem<T>[], options: BatchPreviewOptions = {}): T[] {
	if (entries.length === 0) return [];
	const limit = options.limit ?? RECALL_CONTENT_PREVIEW_CHARS;
	const maxWindows = clampMaxWindows(options.maxWindows);
	const minCoverage = Math.max(0, Math.min(1, options.minWindowCoverage ?? 0));
	const trimmedQuery = query.trim();

	if (trimmedQuery.length === 0) {
		return entries.map(({ item, fullContent }) => {
			const preview = clipRecallContent(fullContent, limit);
			return {
				...item,
				content: preview.content,
				truncated: preview.truncated,
				full_length: preview.fullLength,
			};
		});
	}

	const queryTokens = extractPreviewQueryTokens(trimmedQuery);
	const allWindows = entries.map(({ fullContent }) => buildPreviewWindows(fullContent, limit));
	const allTokens = allWindows.map(windows => windows.map(win => tokenizeWindow(win.text)));
	const allScores = scoreWindowSet(queryTokens, allTokens);

	const out: T[] = [];
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i];
		if (!entry) continue;
		const windows = allWindows[i] ?? [];
		const scores = allScores[i] ?? [];
		const preview = selectWindowsForItem(entry.fullContent, limit, windows, scores, maxWindows);
		const cov = preview.windowCoverage ?? 0;
		if (minCoverage > 0 && queryTokens.length > 0 && cov < minCoverage) continue;
		out.push({
			...entry.item,
			content: preview.content,
			truncated: preview.truncated,
			full_length: preview.fullLength,
			window_lex_cov: cov,
		});
	}
	return out;
}

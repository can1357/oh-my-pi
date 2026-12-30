/**
 * Fuzzy matching utilities.
 *
 * Matching is deliberately word-local for normal words. This keeps a query like
 * "image provider" from matching a long setting description only because the
 * letters i-m-a-g-e appear somewhere in order across unrelated words.
 *
 * Lower score = better match.
 */

export interface FuzzyMatch {
	matches: boolean;
	score: number;
}

export interface FuzzyFilterResult<T> {
	item: T;
	score: number;
}

interface SearchWord {
	text: string;
	index: number;
	ordinal: number;
}

interface SearchIndex {
	normalized: string;
	compact: string;
	/** Start offsets of each word within `compact` (cumulative word lengths). */
	compactWordStarts: Set<number>;
	words: SearchWord[];
	maxWordLength: number;
}

const ALPHANUMERIC_SWAP_PENALTY = 5;

const COMPACT_PHRASE_BONUS = 1200;

const PHRASE_BONUS = 1000;

/**
 * Shortest needle worth scanning past its leading occurrence for.
 *
 * One or two characters sit mid-word in nearly every candidate — "im" is inside
 * "experimental" — so rescanning that short would hand the word-start bonus to
 * the whole corpus at once and reshuffle the list on the opening keystrokes of a
 * search instead of narrowing it. Shadowing only misleads for real phrases.
 */
const MIN_SHADOW_RESCAN_LENGTH = 3;

function normalizeForSearch(value: string): string {
	return value
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.replace(/[^\p{Letter}\p{Mark}\p{Number}]+/gu, " ")
		.trim();
}

// Module-level memo of the per-text search index. `buildSearchIndex` is a pure
// function of `text`, but selectors call it once per candidate per keystroke —
// the same stable candidate list is re-filtered as the user types. Caching the
// index across keystrokes eliminates the redundant normalize + word-split + Set
// build on every character. Consumers only read the result, so sharing is safe.
//
// Only short texts are cached (long inputs — pasted prompts, transcripts
// searched via the message selector — would bloat memory). The map is a
// bounded LRU: a hit re-inserts the entry (Map iteration order is insertion
// order) and a miss at capacity evicts the oldest entry, so a burst of one-off
// texts can't pin itself forever and starve later selectors of the cache.
// A single ranking pass only admits/promotes its first INDEX_CACHE_MAX
// candidates; the tail of a larger list is looked up without promotion and
// built uncached otherwise, so re-ranking an oversized list keeps its head
// cached instead of cyclically evicting every entry. Candidate lists larger
// than the cap should hold a {@link FuzzyCorpus}.
const INDEX_CACHE_MAX = 4096;

const MAX_CACHED_TEXT_LEN = 4096;

const indexCache = new Map<string, SearchIndex>();

function buildSearchIndex(text: string, admit = true): SearchIndex {
	// Long inputs (pasted prompts, transcripts) are never cached; bypass the Map
	// entirely so they don't pay a hash lookup on every search.
	if (text.length > MAX_CACHED_TEXT_LEN) return buildUncachedSearchIndex(text);

	const cached = indexCache.get(text);
	if (cached !== undefined) {
		if (admit) {
			indexCache.delete(text);
			indexCache.set(text, cached);
		}
		return cached;
	}

	const result = buildUncachedSearchIndex(text);
	if (!admit) return result;
	if (indexCache.size >= INDEX_CACHE_MAX) {
		const oldest = indexCache.keys().next().value;
		if (oldest !== undefined) indexCache.delete(oldest);
	}
	indexCache.set(text, result);
	return result;
}

function buildUncachedSearchIndex(text: string): SearchIndex {
	const normalized = normalizeForSearch(text);
	if (normalized.length === 0) {
		return { normalized, compact: "", compactWordStarts: new Set(), words: [], maxWordLength: 0 };
	}

	const words: SearchWord[] = [];
	const compactWordStarts = new Set<number>();
	let index = 0;
	let compactIndex = 0;
	let ordinal = 0;
	let maxWordLength = 0;
	for (const word of normalized.split(" ")) {
		words.push({ text: word, index, ordinal });
		maxWordLength = Math.max(maxWordLength, word.length);
		compactWordStarts.add(compactIndex);
		index += word.length + 1;
		compactIndex += word.length;
		ordinal++;
	}

	return { normalized, compact: normalized.replaceAll(" ", ""), compactWordStarts, words, maxWordLength };
}

// Inside the scoring loop Infinity means no match. Keep scores numeric until
// the public boundary instead of allocating a result object for each word.
function scoreCharacters(queryLower: string, textLower: string): number {
	let queryIndex = 0;
	let score = 0;
	let firstMatchIndex = -1;
	let lastMatchIndex = -1;
	let consecutiveMatches = 0;

	for (let i = 0; i < textLower.length && queryIndex < queryLower.length; i++) {
		if (textLower.charCodeAt(i) === queryLower.charCodeAt(queryIndex)) {
			if (firstMatchIndex < 0) firstMatchIndex = i;

			if (lastMatchIndex === i - 1) {
				consecutiveMatches++;
				score -= consecutiveMatches * 5;
			} else {
				consecutiveMatches = 0;
				if (lastMatchIndex >= 0) {
					score += (i - lastMatchIndex - 1) * 2;
				}
			}

			score += i * 0.1;
			lastMatchIndex = i;
			queryIndex++;
		}
	}

	if (queryIndex < queryLower.length) return Infinity;
	const maxSpan = Math.max(queryLower.length + 2, Math.ceil(queryLower.length * 1.8));
	return lastMatchIndex - firstMatchIndex + 1 > maxSpan ? Infinity : score;
}

function buildAlphanumericSwapQueries(queryLower: string): string[] {
	// Each swap changes a distinct pair of positions, so variants are unique.
	const variants: string[] = [];
	for (let i = 0; i < queryLower.length - 1; i++) {
		const current = queryLower[i];
		const next = queryLower[i + 1];
		const isAlphaNumSwap =
			(current && /\d/.test(current) && next && /[a-z]/.test(next)) ||
			(next && /\d/.test(next) && current && /[a-z]/.test(current));
		if (!isAlphaNumSwap) continue;
		const swapped = queryLower.slice(0, i) + next + current + queryLower.slice(i + 2);
		variants.push(swapped);
	}
	return variants;
}

function withPosition(score: number, index: number): number {
	return score + index * 0.01;
}

function isWordBoundaryPhrase(normalized: string, index: number, length: number): boolean {
	const before = index === 0 || normalized[index - 1] === " ";
	const afterIndex = index + length;
	const after = afterIndex === normalized.length || normalized[afterIndex] === " ";
	return before && after;
}

/**
 * Offset of the first whole-word occurrence of `phrase` in `normalized`, or -1.
 *
 * A bare `indexOf` reports only the leading occurrence, so a qualifying match is
 * dropped whenever an earlier non-qualifying one shadows it — the whole word
 * "image" in "reimage image provider" loses to the "image" inside "reimage".
 * Occurrences are scanned left to right, so the first qualifying hit is also the
 * best-scoring one: the caller's position tiebreak grows with the offset.
 *
 * Only a hit buried inside a word can shadow. A leading hit that already starts
 * a word is an ordinary prefix match — the query is "image" and the text says
 * "images" — and it is scored exactly as before rather than borrowing a
 * whole-word bonus from some later occurrence; `findCompactWordStart` treats its
 * leading word-start hit the same way. The rescan is additionally limited to
 * {@link MIN_SHADOW_RESCAN_LENGTH} and longer needles.
 */
function findWordBoundaryPhrase(normalized: string, phrase: string): number {
	if (phrase.length === 0) return -1;
	const first = normalized.indexOf(phrase);
	if (first < 0) return -1;
	if (isWordBoundaryPhrase(normalized, first, phrase.length)) return first;
	if (first === 0 || normalized[first - 1] === " ") return -1;
	if (phrase.length < MIN_SHADOW_RESCAN_LENGTH) return -1;
	for (let at = normalized.indexOf(phrase, first + 1); at >= 0; at = normalized.indexOf(phrase, at + 1)) {
		if (isWordBoundaryPhrase(normalized, at, phrase.length)) return at;
	}
	return -1;
}

/**
 * Offset of the first occurrence of `needle` that starts a word in `index.compact`,
 * or -1. Same shadowing hazard, and the same length floor, as
 * {@link findWordBoundaryPhrase}.
 */
function findCompactWordStart(index: SearchIndex, needle: string): number {
	if (needle.length === 0) return -1;
	const { compact, compactWordStarts } = index;
	const first = compact.indexOf(needle);
	if (first < 0) return -1;
	if (compactWordStarts.has(first)) return first;
	if (needle.length < MIN_SHADOW_RESCAN_LENGTH) return -1;
	for (let at = compact.indexOf(needle, first + 1); at >= 0; at = compact.indexOf(needle, at + 1)) {
		if (compactWordStarts.has(at)) return at;
	}
	return -1;
}

function scoreTokenAgainstWord(token: string, word: SearchWord): number {
	const text = word.text;
	if (token.length > text.length) {
		return token.length - text.length <= 2 && token.startsWith(text)
			? withPosition(-150 + token.length - text.length, word.index)
			: Infinity;
	}
	if (text.length === token.length) return text === token ? withPosition(-200, word.index) : Infinity;

	const substringIndex = text.indexOf(token);
	if (substringIndex === 0) return withPosition(-170 + (text.length - token.length) * 0.5, word.index);
	if (substringIndex > 0) return withPosition(-20 + substringIndex, word.index);
	if (token.length === 1) return Infinity;
	return withPosition(-40 + scoreCharacters(token, text), word.index);
}

function scoreAcronym(token: string, index: SearchIndex): number {
	if (token.length < 2 || token.length > 4 || index.words.length < token.length) return Infinity;

	let queryIndex = 0;
	let firstOrdinal = -1;
	let lastOrdinal = -1;
	let firstTextIndex = 0;

	for (const word of index.words) {
		if (word.text[0] !== token[queryIndex]) continue;
		if (firstOrdinal < 0) {
			firstOrdinal = word.ordinal;
			firstTextIndex = word.index;
		}
		lastOrdinal = word.ordinal;
		queryIndex++;
		if (queryIndex === token.length) break;
	}

	if (queryIndex < token.length) return Infinity;

	const wordSpan = lastOrdinal - firstOrdinal + 1;
	if (wordSpan > token.length + 2) return Infinity;

	return withPosition(-30 + wordSpan * 4 - token.length * 2, firstTextIndex);
}

function scoreTokenDirect(token: string, index: SearchIndex, compactIndex: number): number {
	let best = compactIndex >= 0 ? withPosition(-140, compactIndex) : Infinity;
	// Longer tokens can only match across compacted words. A word accepts
	// at most two trailing characters, and acronyms at most four initials.
	if (token.length > index.maxWordLength + 2 && token.length > 4) return best;
	for (const word of index.words) {
		best = Math.min(best, scoreTokenAgainstWord(token, word));
	}
	return Math.min(best, scoreAcronym(token, index));
}

function scoreToken(token: string, swapVariants: readonly string[], index: SearchIndex, compactIndex: number): number {
	let best = scoreTokenDirect(token, index, compactIndex);
	if (best !== Infinity) return best;

	for (const variant of swapVariants) {
		const score = scoreTokenDirect(variant, index, findCompactWordStart(index, variant));
		best = Math.min(best, score + ALPHANUMERIC_SWAP_PENALTY);
	}
	return best;
}

/** A query normalized and split once, so ranking doesn't re-normalize the
 * same query (or rebuild its alphanumeric-swap variants) for every candidate. */
interface PreparedQuery {
	normalized: string;
	tokens: string[];
	/** `buildAlphanumericSwapQueries` of each token, index-aligned with `tokens`. */
	tokenSwaps: string[][];
	compact: string;
}

function prepareQuery(query: string): PreparedQuery | null {
	const normalized = normalizeForSearch(query);
	if (normalized.length === 0) return null;
	const tokens = normalized.split(" ");
	return {
		normalized,
		tokens,
		tokenSwaps: tokens.map(buildAlphanumericSwapQueries),
		compact: normalized.replaceAll(" ", ""),
	};
}

function fuzzyMatchCore(pq: PreparedQuery | null, index: SearchIndex): FuzzyMatch {
	if (pq === null) {
		return { matches: true, score: 0 };
	}

	if (index.words.length === 0) {
		return { matches: false, score: 0 };
	}

	// Single-token searches use the same compact hit for both bonuses.
	// Reject misses before searching for the whole phrase.
	const first = pq.tokens[0]!;
	const compactIndex = findCompactWordStart(index, first);
	const firstScore = scoreToken(first, pq.tokenSwaps[0]!, index, compactIndex);
	if (firstScore === Infinity) return { matches: false, score: 0 };

	let totalScore = 0;
	const phraseIndex = findWordBoundaryPhrase(index.normalized, pq.normalized);
	if (phraseIndex >= 0) {
		totalScore -= PHRASE_BONUS;
		totalScore += phraseIndex * 0.01;
	}

	const compactPhraseIndex = pq.tokens.length === 1 ? compactIndex : findCompactWordStart(index, pq.compact);
	if (compactPhraseIndex >= 0) {
		totalScore -= COMPACT_PHRASE_BONUS;
		totalScore += compactPhraseIndex * 0.01;
	}

	totalScore += firstScore;
	for (let i = 1; i < pq.tokens.length; i++) {
		const token = pq.tokens[i]!;
		const score = scoreToken(token, pq.tokenSwaps[i]!, index, findCompactWordStart(index, token));
		if (score === Infinity) return { matches: false, score: 0 };
		totalScore += score;
	}

	return { matches: true, score: totalScore };
}

export function fuzzyMatch(query: string, text: string): FuzzyMatch {
	const pq = prepareQuery(query);
	if (pq === null) return { matches: true, score: 0 };
	return fuzzyMatchCore(pq, buildSearchIndex(text));
}

/**
 * A query normalized and tokenized once for matching against many texts.
 *
 * `fuzzyMatch(query, text)` re-normalizes `query` (and rebuilds its
 * alphanumeric-swap variants) on every call; filters that test one query
 * against every row should build one `FuzzyQuery` per keystroke instead.
 * `query.match(text)` returns exactly what `fuzzyMatch(query, text)` returns.
 */
export class FuzzyQuery {
	readonly #prepared: PreparedQuery | null;

	constructor(query: string) {
		this.#prepared = prepareQuery(query);
	}

	/** Same result as `fuzzyMatch(query, text)`; `text` may be a prepared {@link FuzzyText}. */
	match(text: string | FuzzyText): FuzzyMatch {
		const pq = this.#prepared;
		if (pq === null) return { matches: true, score: 0 };
		return fuzzyMatchCore(pq, typeof text === "string" ? buildSearchIndex(text) : fuzzyTextIndex(text));
	}
}

// Module-private read access to `FuzzyText#index` for `FuzzyQuery.match`;
// assigned by FuzzyText's static initializer.
let fuzzyTextIndex: (text: FuzzyText) => SearchIndex;

/**
 * A text prepared once for repeated fuzzy matching.
 *
 * `fuzzyMatch` builds a search index per call; the module cache only admits
 * texts up to {@link MAX_CACHED_TEXT_LEN}, so long corpora (session or
 * transcript search) rebuild the index on every keystroke — the dominant cost
 * when a selector re-filters a stable candidate list as the user types. Build
 * one `FuzzyText` per candidate and call {@link match} per query instead; the
 * index lives exactly as long as the caller's reference.
 */
export class FuzzyText {
	readonly #index: SearchIndex;

	constructor(text: string) {
		this.#index = buildUncachedSearchIndex(text);
	}

	static {
		fuzzyTextIndex = text => text.#index;
	}

	/** Match `query` (space-separated tokens; all must match) against the prepared text. */
	match(query: string | FuzzyQuery): FuzzyMatch {
		return typeof query === "string" ? fuzzyMatchCore(prepareQuery(query), this.#index) : query.match(this);
	}
}

function rankIndexed<T>(
	items: readonly T[],
	pq: PreparedQuery | null,
	indexAt: (i: number) => SearchIndex,
): FuzzyFilterResult<T>[] {
	const results: FuzzyFilterResult<T>[] = [];
	for (let i = 0; i < items.length; i++) {
		const index = indexAt(i);
		const match = pq === null ? { matches: true, score: 0 } : fuzzyMatchCore(pq, index);
		if (match.matches) {
			results.push({ item: items[i]!, score: match.score });
		}
	}

	results.sort((a, b) => a.score - b.score);
	return results;
}

/**
 * Filter and sort items by fuzzy match quality (best matches first).
 * Supports space-separated tokens: all tokens must match.
 */
export function fuzzyRank<T>(items: readonly T[], query: string, getText: (item: T) => string): FuzzyFilterResult<T>[] {
	if (!query.trim()) {
		return items.map(item => ({ item, score: 0 }));
	}

	// A non-blank query that normalizes to empty (pure punctuation) matches
	// everything with score 0, but still calls getText per item — consumers rely
	// on its side effects (see fuzzy-cache.test.ts).
	return rankIndexed(items, prepareQuery(query), i => buildSearchIndex(getText(items[i]!), i < INDEX_CACHE_MAX));
}

export function fuzzyFilter<T>(items: T[], query: string, getText: (item: T) => string): T[] {
	return fuzzyRank(items, query, getText).map(result => result.item);
}

/**
 * Hit ranges of `query` in `label`: each whitespace token marks its first
 * case-insensitive substring, else its characters as a greedy in-order
 * subsequence. Undefined when nothing matches.
 */
export function fuzzyHits(label: string, query: string): [number, number][] | undefined {
	const tokens = query
		.toLowerCase()
		.split(/\s+/)
		.filter(token => token.length > 0);
	if (tokens.length === 0) return undefined;
	const lower = label.toLowerCase();
	const marked = new Uint8Array(lower.length);
	for (const token of tokens) {
		const at = lower.indexOf(token);
		if (at >= 0) {
			marked.fill(1, at, at + token.length);
			continue;
		}
		let from = 0;
		for (const ch of token) {
			const index = lower.indexOf(ch, from);
			if (index < 0) break;
			marked[index] = 1;
			from = index + ch.length;
		}
	}
	const ranges: [number, number][] = [];
	for (let i = 0; i < marked.length; i++) {
		if (!marked[i]) continue;
		const start = i;
		while (i < marked.length && marked[i]) i++;
		ranges.push([start, i]);
	}
	return ranges.length > 0 ? ranges : undefined;
}

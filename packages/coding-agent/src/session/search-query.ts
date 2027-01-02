/**
 * Word-search queries shared by the FTS5 indexes over local history (prompt
 * history, session transcripts) and the text matched outside them (queued
 * prompts, session titles, recaps), so every source answers a query alike.
 *
 * Each whitespace-delimited term is one phrase of its letter and digit runs,
 * matched as consecutive words with the last run as a word prefix, case- and
 * Latin-accent-insensitive: `git-commit` finds "git commit" and "Git
 * commits", never "commit to git"; `arch` finds "archive", `chiv` does not.
 */

/** A parsed word-search query. */
export interface WordQuery {
	/** FTS5 MATCH expression: every term as a prefix phrase (`git-commit` → `"git commit"*`). */
	match: string;
	/** Whether `text` holds every term the way the FTS5 index matches {@link match}. */
	test(text: string): boolean;
	/** Character range of the first place a term matches in `text`; `undefined` when none does. */
	locate(text: string): { start: number; end: number } | undefined;
}

/** A letter-and-digit run with its place in the text it came from. */
interface PlacedToken {
	token: string;
	start: number;
	end: number;
}

const TOKEN = /[\p{L}\p{N}]+/gu;
/** ASCII, general punctuation (dashes, curly quotes, `…`) and arrows: {@link ftsFold} only lowercases these. */
const CASE_FOLD_ONLY = /^[\x00-\x7f\u2010-\u205e\u2190-\u2199]*$/;
const ASCII_ALNUM = /^[a-z0-9]+$/;
/** Latin letters with diacritics or combining marks that {@link ftsFold} can fold into ASCII tokens. */
const LATIN_DIACRITIC = /[\u0300-\u036f\u00c0-\u024f\u1e00-\u1eff\u212a]/u;
const COMBINING_MARK = /^\p{M}/u;

/** Build a single case-insensitive regex matching any ASCII phrase prefix at a token boundary. */
function asciiPhraseRegex(folded: readonly (readonly string[])[]): RegExp | undefined {
	if (!folded.every(phrase => phrase.every(token => ASCII_ALNUM.test(token)))) return undefined;
	const parts = folded.map(phrase => `${phrase.join("[^\\p{L}\\p{N}]+")}[\\p{L}\\p{N}]*`);
	return new RegExp(`(?<![\\p{L}\\p{N}])(?:${parts.join("|")})`, "iu");
}

/** A term's letter and digit runs, as FTS5's unicode61 tokenizer splits indexed text. */
function ftsTokens(term: string): string[] {
	return term.split(/[^\p{L}\p{N}]+/u).filter(token => token.length > 0);
}

/** `text` case-folded with Latin diacritics removed, as the unicode61 tokenizer indexes it. */
function ftsFold(text: string): string {
	// Normalizing and scanning for marks cost far more than lowercasing, and change nothing here.
	if (CASE_FOLD_ONLY.test(text)) return text.toLowerCase();
	return text
		.toLowerCase()
		.normalize("NFD")
		.replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
		.normalize("NFC");
}

/** Whether `phrase` occurs as consecutive `tokens`, its last token as a prefix: an FTS5 `"…"*` phrase. */
function hasPhrasePrefix(tokens: string[], phrase: string[]): boolean {
	const last = phrase.length - 1;
	if (last < 0) return false;
	for (let start = 0; start + last < tokens.length; start++) {
		if (!tokens[start + last].startsWith(phrase[last])) continue;
		let index = 0;
		while (index < last && tokens[start + index] === phrase[index]) index++;
		if (index === last) return true;
	}
	return false;
}

/** Parses `query`; `undefined` when no term holds a letter or digit, which matches nothing. */
export function wordQuery(query: string): WordQuery | undefined {
	const terms = query.split(/\s+/u);
	// FTS5 folds the MATCH expression with its own tokenizer; JS matching folds both sides here.
	const phrases = terms.map(ftsTokens).filter(phrase => phrase.length > 0);
	if (phrases.length === 0) return undefined;
	const folded = terms.map(term => ftsTokens(ftsFold(term))).filter(phrase => phrase.length > 0);
	const fastLocate = asciiPhraseRegex(folded);
	return {
		match: phrases.map(phrase => `"${phrase.join(" ")}"*`).join(" "),
		test: text => {
			const foldedText = ftsFold(text);
			// A matching phrase has each token somewhere in the text, so a missing one rules it out without splitting.
			if (!folded.every(phrase => phrase.every(token => foldedText.includes(token)))) return false;
			const tokens = ftsTokens(foldedText);
			return folded.every(phrase => hasPhrasePrefix(tokens, phrase));
		},
		locate: text => {
			if (fastLocate) {
				const hit = fastLocate.exec(text);
				if (hit) {
					const end = hit.index + hit[0].length;
					const endClean =
						end === text.length || text.charCodeAt(end) < 0x80 || !COMBINING_MARK.test(text.slice(end, end + 2));
					if (endClean) {
						if (hit.index === 0) return { start: 0, end };
						const prefix = text.slice(0, hit.index);
						if (!LATIN_DIACRITIC.test(prefix) || !fastLocate.test(ftsFold(prefix))) {
							return { start: hit.index, end };
						}
					}
				} else if (!LATIN_DIACRITIC.test(text)) {
					return undefined;
				}
			}
			const longest = Math.max(...folded.map(phrase => phrase.length));
			// The newest `longest` tokens: a hit is a phrase ending at the newest one.
			const recent: PlacedToken[] = [];
			for (const run of text.matchAll(TOKEN)) {
				recent.push({ token: ftsFold(run[0]), start: run.index, end: run.index + run[0].length });
				if (recent.length > longest) recent.shift();
				for (const phrase of folded) {
					const first = recent.length - phrase.length;
					if (
						first < 0 ||
						!hasPhrasePrefix(
							recent.slice(first).map(placed => placed.token),
							phrase,
						)
					)
						continue;
					return { start: recent[first].start, end: recent[recent.length - 1].end };
				}
			}
			return undefined;
		},
	};
}

const SNIPPET_CONTEXT = 100;

/** `text` cut to {@link SNIPPET_CONTEXT} characters around the first hit of `words`, `…` marking each cut. */
export function matchingExcerpt(text: string, words: WordQuery): string {
	return excerptAround(text, words.locate(text) ?? { start: 0, end: 0 });
}

/** A bounded, single-line passage around a known match, preserving surrogate pairs at both cuts. */
export function excerptAround(text: string, hit: { start: number; end: number }, before = SNIPPET_CONTEXT): string {
	let start = Math.max(0, hit.start - before);
	let end = Math.min(text.length, Math.min(hit.end, hit.start + SNIPPET_CONTEXT) + SNIPPET_CONTEXT);
	// Never split a surrogate pair.
	if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start--;
	if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end++;
	const body = text.slice(start, end).replace(/\s+/g, " ").trim();
	return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

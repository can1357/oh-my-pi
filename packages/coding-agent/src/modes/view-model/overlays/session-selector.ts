import type { SessionForkTrigger } from "../../../session/session-entries";
import type { ConversationNode } from "../../../session/conversation-tree";
import { FuzzyQuery, FuzzyText } from "../../../utils/fuzzy";

/** Session lifecycle status presented by the picker. */
export type SessionSelectorStatus = "complete" | "interrupted" | "aborted" | "error" | "pending" | "unknown";

/** Session listing fields consumed by the picker. */
export interface SessionSelectorEntry {
	path: string;
	id: string;
	cwd: string;
	title?: string;
	modified: Date;
	created?: Date;
	size: number;
	firstMessage: string;
	allMessagesText: string;
	status?: SessionSelectorStatus;
	/** `provider/model` of the session's last assistant reply; absent when it is not known. */
	model?: string;
	/** Path to the parent session when this one was forked. */
	parentSessionPath?: string;
	/** What created this session from its parent; absent on sessions written before it was recorded. */
	forkTrigger?: SessionForkTrigger;
	/** Id of the session a rewind, edit or retry branches off in the conversation. */
	branchOf?: string;
	/** One-line excerpt of the session's last prompt, when the listing read it. */
	lastPrompt?: string;
	/** One-line excerpt of the reply to that prompt, when it has one. */
	lastReply?: string;
}

/**
 * One picker scope's rows, possibly in two passes: `sessions` show at once
 * (e.g. rows built from a title index), and `complete` settles with the full
 * listing that replaces them, keeping the query, the selected session, and
 * deletes/renames made meanwhile.
 */
export interface SessionListing<T extends SessionSelectorEntry = SessionSelectorEntry> {
	sessions: T[];
	complete?: Promise<T[]>;
}

/** Reads a fork family's conversation tree from its sessions' paths, root first (see `readFamilyTree`). */
export type SessionFamilyTreeLoader = (paths: readonly string[]) => Promise<ConversationNode | undefined>;

/** Maps session IDs, best first, to excerpts from their newest matching recorded prompts. */
export type SessionHistoryMatcher = (query: string, sessionIds?: ReadonlySet<string>) => ReadonlyMap<string, string>;

/** One semantic search hit returned to the session picker. */
export interface SessionSemanticMatch {
	readonly path: string;
	readonly score: number;
	readonly excerpt?: string;
	readonly reason?: string;
}

/** Outcome of a semantic search invocation from the session picker. */
export interface SessionSemanticSearchOutcome {
	readonly hits: readonly SessionSemanticMatch[];
	readonly backend: "judge" | "smol" | "unavailable";
	readonly notice?: string;
}

/** Semantic session search callback wired by the picker host. */
export type SessionSemanticSearcher = (params: {
	readonly query: string;
	readonly sessions: readonly SessionSelectorEntry[];
	readonly scope: "folder" | "all";
	readonly signal: AbortSignal;
	readonly onProgress: (status: string) => void;
}) => Promise<SessionSemanticSearchOutcome>;

/** Launch options for pre-populating the session picker search field. */
export interface SessionSelectorLaunchOptions {
	/** Initial search query pre-filled when the picker opens. */
	readonly initialQuery?: string;
	/** Automatically run semantic search once the picker opens with `initialQuery`. */
	readonly autoSemanticSearch?: boolean;
}

function sessionSearchText(session: SessionSelectorEntry): string {
	const parts = [
		session.id,
		session.title ?? "",
		session.cwd ?? "",
		session.allMessagesText.startsWith(session.firstMessage) ? "" : session.firstMessage,
		session.allMessagesText,
		session.model ?? "",
		session.path,
	];
	return parts.filter(Boolean).join(" ");
}

/**
 * Lowercased search haystack, cached by row identity. A renamed row is a
 * copy with a new title and must not inherit the original row's haystack.
 * Rebuilding it per keystroke — a ~4KB string join plus `toLowerCase` per
 * session — was one of the costs that made resume search visibly lag.
 *
 * Only the string is cached. A prebuilt fuzzy index (~60KB per 4KB session)
 * would cost hundreds of MB on multi-thousand-session listings, so fuzzy
 * indexes are built transiently per scan visit instead (see
 * {@link scoreFuzzySession} callers).
 */
const kSearchText = Symbol("sessionSelector.searchText");
const kFuzzyText = Symbol("sessionSelector.fuzzyText");
/** Cap the first-message head used for typo/acronym matching so fuzzy scoring skips multi-KB tool transcripts. */
const FUZZY_HEAD_CHARS = 240;

interface CachedSessionEntry extends SessionSelectorEntry {
	[kSearchText]?: string;
	[kFuzzyText]?: string;
}

function cacheNonEnumerable(session: SessionSelectorEntry, key: symbol, value: string): string {
	// Non-enumerable so object spread on rename (`{ ...session, title }`) never copies a stale haystack.
	Object.defineProperty(session, key, { value, configurable: true });
	return value;
}

function sessionTextLower(session: SessionSelectorEntry): string {
	const cached = (session as CachedSessionEntry)[kSearchText];
	if (cached !== undefined) return cached;
	return cacheNonEnumerable(session, kSearchText, sessionSearchText(session).toLowerCase());
}

function sessionFuzzyTextLower(session: SessionSelectorEntry): string {
	const cached = (session as CachedSessionEntry)[kFuzzyText];
	if (cached !== undefined) return cached;
	const head = session.firstMessage ? session.firstMessage.slice(0, FUZZY_HEAD_CHARS) : "";
	const textLower = [session.title ?? "", session.cwd ?? "", head].filter(Boolean).join(" ").toLowerCase();
	return cacheNonEnumerable(session, kFuzzyText, textLower);
}

function tokenizeSessionQuery(query: string): string[] {
	const trimmed = query.trim().toLowerCase();
	return trimmed ? trimmed.split(/\s+/) : [];
}

function compareSessionRecency(a: SessionSelectorEntry, b: SessionSelectorEntry): number {
	return b.modified.getTime() - a.modified.getTime();
}

const MIN_PURE_FUZZY_TOKEN_SCORE = -20;

/** One ranked search hit; `index` is the session's position in the unfiltered list (recency order). */
interface RankedSessionMatch<T extends SessionSelectorEntry = SessionSelectorEntry> {
	session: T;
	score: number;
	index: number;
}

/**
 * True when every query token appears verbatim in the haystack. Literal
 * matches rank purely by recency, so they skip fuzzy scoring entirely — a pure
 * fast path, not a semantic change: a contiguous substring of the lowercased
 * text always lies within one normalized word per query sub-token, so every
 * literal token also fuzzy-matches.
 */
function isLiteralMatch(textLower: string, tokens: string[]): boolean {
	for (const token of tokens) {
		if (!textLower.includes(token)) return false;
	}
	return true;
}

/**
 * Fuzzy-score one non-literal session against every query token. Returns
 * undefined when a token fails to match or the weakest token is pure-fuzzy
 * noise. The caller builds `fuzzy` once per session visit so multi-token
 * queries share a single index.
 */
function scoreFuzzySession<T extends SessionSelectorEntry>(
	session: T,
	index: number,
	queries: FuzzyQuery[],
	fuzzy: FuzzyText,
): RankedSessionMatch<T> | undefined {
	let score = 0;
	let worstTokenScore = Number.NEGATIVE_INFINITY;
	for (const query of queries) {
		const match = query.match(fuzzy);
		if (!match.matches) return undefined;
		score += match.score;
		worstTokenScore = Math.max(worstTokenScore, match.score);
	}
	if (worstTokenScore >= MIN_PURE_FUZZY_TOKEN_SCORE) return undefined;
	return { session, score, index };
}

/** One query over a stable listing. Literal results are ready before the interruptible fuzzy scan. */
export class SessionSearch<T extends SessionSelectorEntry> {
	readonly tokens: string[];
	readonly #exact: T[] = [];
	readonly #titles: T[] = [];
	readonly #literal: T[] = [];
	readonly #misses: number[] = [];

	constructor(
		readonly sessions: T[],
		query: string,
	) {
		this.tokens = tokenizeSessionQuery(query);
		if (!this.tokens.length) return;
		const phrase = this.tokens.join(" ");
		for (let i = 0; i < sessions.length; i++) {
			const session = sessions[i]!;
			if (!isLiteralMatch(sessionTextLower(session), this.tokens)) {
				this.#misses.push(i);
				continue;
			}
			const title = session.title?.trim().toLowerCase().replace(/\s+/g, " ");
			if (title === phrase) this.#exact.push(session);
			else if (title && isLiteralMatch(title, this.tokens)) this.#titles.push(session);
			else this.#literal.push(session);
		}
		this.#exact.sort(compareSessionRecency);
		this.#titles.sort(compareSessionRecency);
		this.#literal.sort(compareSessionRecency);
	}

	/** Number of exact, title, and body literal matches before history or fuzzy additions. */
	get literalCount(): number {
		return this.#exact.length + this.#titles.length + this.#literal.length;
	}

	/** Yields between candidates so input can interrupt an obsolete query without losing typo matches. */
	*fuzzyMatches(): Generator<void, T[]> {
		const ranked: RankedSessionMatch<T>[] = [];
		const queries = this.tokens.map(token => new FuzzyQuery(token));
		for (const index of this.#misses) {
			const session = this.sessions[index]!;
			const haystack = sessionFuzzyTextLower(session);
			if (haystack) {
				const match = scoreFuzzySession(session, index, queries, new FuzzyText(haystack));
				if (match) ranked.push(match);
			}
			yield;
		}
		return ranked
			.sort((a, b) => a.score - b.score || compareSessionRecency(a.session, b.session) || a.index - b.index)
			.map(hit => hit.session);
	}

	/**
	 * Exact titles, then partial titles, then sessions with a matching prompt,
	 * then other text, then typos; literal tiers newest first. Prompt matches
	 * arrive after a debounce, so they rank below titles and never push down a
	 * title match the user already saw.
	 */
	rank(historyIds: string[], fuzzy: T[]): T[] {
		if (!this.tokens.length) return this.sessions;
		if (!historyIds.length) return [...this.#exact, ...this.#titles, ...this.#literal, ...fuzzy];
		const matched = new Set(historyIds);
		const result = [...this.#exact, ...this.#titles];
		const placed = new Set(result.map(session => session.path));
		// History IDs outside this listing (deleted or out of scope) cannot be resumed here, so they drop out.
		const prompts = this.sessions.filter(session => matched.has(session.id) && !placed.has(session.path));
		prompts.sort(compareSessionRecency);
		for (const group of [prompts, this.#literal, fuzzy]) {
			for (const session of group) {
				if (placed.has(session.path)) continue;
				placed.add(session.path);
				result.push(session);
			}
		}
		return result;
	}
}

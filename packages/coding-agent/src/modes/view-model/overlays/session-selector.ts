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
	/** Path to the parent session when this one was forked. */
	parentSessionPath?: string;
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

/** Maps session IDs, best first, to excerpts from their newest matching recorded prompts. */
export type SessionHistoryMatcher = (query: string, sessionIds?: ReadonlySet<string>) => ReadonlyMap<string, string>;

function sessionSearchText(session: SessionSelectorEntry): string {
	const parts = [
		session.id,
		session.title ?? "",
		session.cwd ?? "",
		session.allMessagesText.startsWith(session.firstMessage) ? "" : session.firstMessage,
		session.allMessagesText,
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

	/** Exact titles lead. Partial titles and matching prompts share a recency tier, ahead of other text and typos. */
	rank(historyIds: string[], fuzzy: T[]): T[] {
		if (!this.tokens.length) return this.sessions;
		if (!historyIds.length) return [...this.#exact, ...this.#titles, ...this.#literal, ...fuzzy];
		const direct = mergeSessionRanking(this.sessions, this.#titles, historyIds);
		// The merge can return its input unchanged if no history ID is in scope.
		if (direct !== this.#titles) direct.sort(compareSessionRecency);
		const paths = new Set(this.#exact.map(s => s.path));
		const result = [...this.#exact];
		for (const session of direct) {
			if (!paths.has(session.path)) result.push(session);
			paths.add(session.path);
		}
		for (const group of [this.#literal, fuzzy]) {
			for (const session of group) if (!paths.has(session.path)) result.push(session);
		}
		return result;
	}
}

/**
 * Combine metadata matches with prompt-history matches for ranking, using both
 * signals rather than replacing one with the other.
 *
 * - `fuzzy` is the ordered metadata/session-text result.
 * - `historyIds` are session IDs whose recorded prompts matched the query,
 *   ordered by prompt-history rank (typically newest matching prompt first); duplicates are tolerated.
 *
 * Ranking: prompt-history matches lead in history order, then remaining
 * metadata matches keep their existing order. A metadata match is never dropped,
 * and history matches not present in `allSessions` (e.g. deleted or out-of-scope
 * sessions) are ignored since they cannot be resumed from here.
 */
export function mergeSessionRanking<T extends SessionSelectorEntry>(
	allSessions: T[],
	fuzzy: T[],
	historyIds: string[],
): T[] {
	if (historyIds.length === 0) return fuzzy;

	const sessionsById = new Map<string, T>();
	for (const session of allSessions) {
		if (!sessionsById.has(session.id)) sessionsById.set(session.id, session);
	}

	const historyMatches: T[] = [];
	const historyPaths = new Set<string>();
	for (const id of historyIds) {
		const session = sessionsById.get(id);
		if (!session || historyPaths.has(session.path)) continue;
		historyMatches.push(session);
		historyPaths.add(session.path);
	}
	if (historyMatches.length === 0) return fuzzy;

	const metadataOnly = fuzzy.filter(session => !historyPaths.has(session.path));
	return [...historyMatches, ...metadataOnly];
}

export interface SessionSelectorOptions<T extends SessionSelectorEntry = SessionSelectorEntry> {
	onDelete?: (session: T) => Promise<boolean>;
	/**
	 * Rename the selected session to a user-supplied title; resolve with the
	 * title as stored (the session canonicalizes it) or null when the rename
	 * did not happen.
	 */
	onRename?: (session: T, title: string) => Promise<string | null>;
	/** Persist the selected session's pin state (pin keys / the picker's Pin action). */
	onSetPinned?: (session: T, pinned: boolean) => Promise<void>;
	historyMatcher?: SessionHistoryMatcher;
	/**
	 * Complete folder listing when the constructor's `sessions` are a
	 * preliminary subset; replaces them once it settles (see {@link SessionListing}).
	 */
	completeSessions?: Promise<T[]>;
	/** Loads sessions across all projects for the all-projects scope toggle (Tab). */
	loadAllSessions?: () => Promise<SessionListing<T>>;
	/** Preloaded all-projects listing; cached so the first Tab toggle is instant. */
	allSessions?: SessionListing<T>;
	/** Picker heading; defaults to "Resume Session". */
	title?: string;
	/** Fixed scope label, or false to omit the scope suffix. */
	scopeLabel?: string | false;
	/** Group even a single-scope listing by project, e.g. an import picker. */
	showCwd?: boolean;
	/**
	 * Reads the live terminal height so the visible window fits the viewport.
	 * Omitted only in tests; defaults to a conservative 24 rows.
	 */
	getTerminalRows?: () => number;
	/**
	 * Fill the whole viewport and pin the footer (hint + bottom border) to the
	 * last rows, so the footer stops drifting as the list window changes height.
	 * Set by the standalone `--resume` picker (fullscreen alternate screen); the
	 * in-editor selector leaves it off and renders compactly.
	 */
	fillHeight?: boolean;
	/** Set of pinned session ids to display with a pin indicator. */
	pinnedIds?: ReadonlySet<string>;
	/** Path of the live session, or a getter so detach/newSession stays accurate. */
	currentSessionPath?: string | (() => string | undefined);
	/**
	 * The picker is the whole program (`omp --resume`): the native picker
	 * fills the screen surface (`size:"screen"`) instead of floating as a
	 * sheet over the transcript.
	 */
	standalone?: boolean;
}

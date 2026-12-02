/**
 * Read-only views over the user's local history backing the `archive` eval prelude: recent projects, sessions with
 * idle recaps, prompt history, and session search. Records carry every declared key (absent values are `null`) so
 * Python callers can index them directly. A `cwd` of `undefined` spans every project. Tool calls, text matches, and
 * transcript records live in `activity.ts`.
 *
 * Sources: sessions through the configured session storage (the JSONL files under the sessions root, or the rows of
 * a `session.storage: sql` table), stat-ordered; only the listed sessions are read: a bounded header and tail, a line
 * scan (a SQL row in read windows) when those lack the first prompt or a reply, and a windowed count where the index
 * has none; history.db (prompt history, the title index, and the recap journal); and the transcript index
 * (transcripts.db, or one per SQL store).
 */
import * as path from "node:path";
import { previewLine, shortenPath, TRUNCATE_LENGTHS } from "../utils/render-utils";
import { ToolError } from "../tools/tool-errors";
import { formatAge, formatCount, logger } from "@oh-my-pi/pi-utils";
import { type HistoryEntry, HistoryStorage } from "../session/history-storage";
import { type WordQuery, wordQuery } from "../session/search-query";
import { listSessionRecaps, listSessionTitles, type SessionRecap } from "../session/session-index";
import {
	findSessionFiles,
	listRecentProjects,
	listRecentSessions,
	readSessionInfo,
	type SessionInfo,
	type SessionStatus,
	sessionDisplayName,
} from "../session/session-listing";
import { sessionDirForCwd } from "../session/session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	readSessionLineWindows,
	type SessionStorage,
} from "../session/session-storage";
import { localMinute, type TimeWindow } from "../session/time-window";
import { syncTranscripts } from "../daemon/modules/transcripts";
import {
	indexedMessageCounts,
	indexedSessionFiles,
	isTranscriptIndexFresh,
	transcriptMatches,
	transcriptSessionIds,
} from "../session/transcript-index";

/** A listed session. Times are ISO-8601. */
export interface ArchiveSession {
	id: string;
	file: string;
	project: string;
	/** Title, else first prompt, else a timestamp label. */
	title: string;
	created: string;
	modified: string;
	messages: number;
	status: SessionStatus | null;
	/** Newest journaled idle recap. */
	recap: string | null;
}

/** A project with its newest session. */
export interface ArchiveProject {
	path: string;
	/** Session files in the project, empty ones included. */
	sessions: number;
	lastActive: string;
	latest: ArchiveSession;
}

/** A unique prompt from prompt history, with its latest submission's provenance. */
export interface ArchivePrompt {
	text: string;
	at: string;
	project: string | null;
	session: string | null;
	uses: number;
}

/** A journaled idle recap. */
export interface ArchiveRecap {
	text: string;
	at: string;
	session: string;
	project: string;
}

/** Text in a session that answered a search; messages are cut to a snippet, `at` is `null` for titles. */
export interface ArchiveMatch {
	source: "title" | "recap" | "user" | "assistant";
	text: string;
	at: string | null;
}

/** A session whose title, recaps, or transcript answered a search. */
export interface ArchiveSearchHit extends ArchiveSession {
	/** The matching title, then matching recaps, then the newest matching messages, each newest first. */
	matches: ArchiveMatch[];
}

/** One session with its full recap journal and newest prompts, both oldest first. */
export interface ArchiveSessionDetail extends ArchiveSession {
	parent: string | null;
	recaps: ArchiveRecap[];
	prompts: ArchivePrompt[];
}

/** Records plus the text rendering the prelude prints for them. */
export interface ArchiveView<T> {
	text: string;
	records: T;
}

/** What a view reads: one project (`undefined`: every project), within a time window, up to `limit` records. */
export interface ArchiveScope {
	cwd: string | undefined;
	window: TimeWindow | undefined;
	limit: number;
}

const PROMPT_PREVIEW_WIDTH = 160;
const PROMPT_DETAIL_WIDTH = 600;
/** Matching recaps and messages printed under a search hit; records keep them all. */
const SEARCH_MATCH_LINES = 3;
const SEARCH_MESSAGE_MATCHES = 5;
/** How long a search waits for the index to catch up before answering from what it holds. */
const TRANSCRIPT_SYNC_WAIT_MS = 1000;
/** A sync completed this recently, in any process, spares a search its catch-up. */
const TRANSCRIPT_FRESH_MS = 30_000;
/** 13 characters cover a UUIDv7's 48-bit millisecond timestamp, so listed prefixes stay unique in practice. */
const SHORT_ID_LENGTH = 13;
const TRANSCRIPTS_LAG_NOTICE =
	"Transcript index is still catching up: messages of recent or not yet indexed sessions may be missing.";

/** `none` when there are no records, else `header` then each record's lines; past `shown` records, an overflow note. */
export function listing<T>(
	records: readonly T[],
	none: string,
	header: string,
	render: (record: T) => string[],
	shown = records.length,
): string {
	const lines = records.length === 0 ? [none] : [header];
	for (const record of records.slice(0, shown)) lines.push(...render(record));
	if (records.length > shown) lines.push(`… ${records.length - shown} more in the returned records`);
	return lines.join("\n");
}

/** Recent projects, newest activity first. */
export async function archiveProjects(limit: number, window?: TimeWindow): Promise<ArchiveView<ArchiveProject[]>> {
	const projects = await listRecentProjects(limit, { window });
	const latest = await sessionsWithRecaps(projects.map(project => project.latest));
	const records = projects.map((project, index) => ({
		path: project.cwd,
		sessions: project.sessionCount,
		lastActive: project.latest.modified.toISOString(),
		latest: latest[index],
	}));
	const span = windowLabel(window);
	const text = listing(records, `No projects with sessions${span}.`, `Recent projects${span}, newest first:`, p => [
		`- ${shortenPath(p.path)} · ${formatCount("session", p.sessions)} · active ${ago(p.lastActive)}`,
		`  latest ${shortId(p.latest.id)} · ${p.latest.title}`,
		...(p.latest.recap ? [`  recap: ${previewLine(p.latest.recap, TRUNCATE_LENGTHS.RECAP)}`] : []),
	]);
	return { text, records };
}

/** Newest non-empty sessions of one project (`cwd`) or of every project. */
export async function archiveSessions(scope: ArchiveScope): Promise<ArchiveView<ArchiveSession[]>> {
	const sessionDir = scope.cwd ? sessionDirForCwd(scope.cwd) : undefined;
	const records = await sessionsWithRecaps(
		await listRecentSessions({ limit: scope.limit, sessionDir, window: scope.window }),
	);
	const label = scopeLabel(scope);
	const text = listing(records, `No sessions ${label}.`, `Sessions ${label}, newest first:`, session => [
		sessionLine(session, scope.cwd),
		...(session.recap ? [`  recap: ${previewLine(session.recap, TRUNCATE_LENGTHS.RECAP)}`] : []),
	]);
	return { text, records };
}

/**
 * Sessions in scope whose indexed title, a journaled recap, or a user or assistant message holds every `query` term
 * as words, newest activity first. Within a window, recaps and messages must fall in it and a title match needs the
 * session active in it. Brings the transcript index up to date first, answering from what it holds (and saying so)
 * when that takes longer than {@link TRANSCRIPT_SYNC_WAIT_MS}.
 */
export async function archiveSearch(query: string, scope: ArchiveScope): Promise<ArchiveView<ArchiveSearchHit[]>> {
	const words = wordQuery(query);
	const caughtUp = words ? await transcriptsCaughtUp() : true;
	const records = words ? await searchSessions(words, scope) : [];
	const subject = `${scopeLabel(scope)} matching ${JSON.stringify(query)}`;
	let text = listing(records, `No sessions ${subject}.`, `Sessions ${subject}, newest first:`, hit => {
		// The session line already shows the title.
		const shown = hit.matches.filter(match => match.source !== "title");
		const lines = [sessionLine(hit, scope.cwd)];
		for (const match of shown.slice(0, SEARCH_MATCH_LINES)) {
			const width = match.source === "recap" ? TRUNCATE_LENGTHS.RECAP : PROMPT_PREVIEW_WIDTH;
			lines.push(`  ${match.source}: ${previewLine(match.text, width)}`);
		}
		if (shown.length > SEARCH_MATCH_LINES) lines.push(`  … ${shown.length - SEARCH_MATCH_LINES} more`);
		return lines;
	});
	if (!caughtUp) text += `\n${TRANSCRIPTS_LAG_NOTICE}`;
	return { text, records };
}

/** The newest `scope.limit` sessions matching `words`, each with its matches. */
async function searchSessions(words: WordQuery, { cwd, window, limit }: ArchiveScope): Promise<ArchiveSearchHit[]> {
	const matches = new Map<string, ArchiveMatch[]>();
	const add = (session: string, match: ArchiveMatch) => {
		const found = matches.get(session);
		if (found) found.push(match);
		else matches.set(session, [match]);
	};
	for (const [session, title] of listSessionTitles()) {
		if (words.test(title)) add(session, { source: "title", text: title, at: null });
	}
	for (const recap of listSessionRecaps({ cwd, window }).map(toArchiveRecap)) {
		if (words.test(recap.text)) add(recap.session, { source: "recap", text: recap.text, at: recap.at });
	}
	const ids = transcriptSessionIds(words, cwd, window);
	for (const session of matches.keys()) ids.add(session);
	// The index knows every synced session's file; a directory scan would cost more than the search.
	const files = indexedSessionFiles(ids, cwd);
	if (files.length === 0) return [];
	const sessions = await sessionsWithRecaps(await listRecentSessions({ limit, files, window }));
	const listed = sessions.map(session => session.id);
	for (const match of transcriptMatches(words, listed, SEARCH_MESSAGE_MATCHES, window)) {
		add(match.sessionId, { source: match.role, text: match.snippet, at: new Date(match.at).toISOString() });
	}
	return sessions.map(session => ({ ...session, matches: matches.get(session.id) ?? [] }));
}

/**
 * Brings the transcript index up to date off this thread unless a sync completed within {@link TRANSCRIPT_FRESH_MS}.
 * False while the sync still runs (here or in another process), after it failed, or when it could not read a session
 * through.
 */
async function transcriptsCaughtUp(): Promise<boolean> {
	if (isTranscriptIndexFresh(TRANSCRIPT_FRESH_MS)) return true;
	const wait = AbortSignal.timeout(TRANSCRIPT_SYNC_WAIT_MS);
	try {
		const { outcome } = await syncTranscripts(wait);
		return outcome === "synced" || outcome === "unavailable";
	} catch (error) {
		if (!wait.aborted) logger.warn("Transcript index sync failed", { error: String(error) });
		return false;
	}
}

/**
 * One session by id prefix or absolute file path, with every recap and its newest `limit` prompts.
 *
 * @throws {ToolError} when no session or several sessions match, or the file is not a session.
 */
export async function archiveSession(idOrFile: string, limit: number): Promise<ArchiveView<ArchiveSessionDetail>> {
	const file = await resolveSessionFile(idOrFile);
	const read = await readSessionInfo(file);
	if (!read) throw new ToolError(`Not a readable session file: ${shortenPath(file)}`);
	const [info] = await withExactMessageCounts([read]);
	const recaps = listSessionRecaps({ sessionIds: [info.id] })
		.map(toArchiveRecap)
		.reverse();
	const prompts = HistoryStorage.open().getRecent(limit, { sessionId: info.id }).map(toArchivePrompt).reverse();
	const record: ArchiveSessionDetail = {
		...toArchiveSession(info, recaps.at(-1)?.text),
		parent: info.parentSessionPath ?? null,
		recaps,
		prompts,
	};

	const facts = [`project ${shortenPath(record.project)}`, `created ${ago(record.created)}`];
	facts.push(`active ${ago(record.modified)}`, formatCount("msg", record.messages));
	if (record.status) facts.push(record.status);
	const lines = [`Session ${record.id} · ${record.title}`, facts.join(" · "), `file ${shortenPath(record.file)}`];
	if (record.parent) lines.push(`forked from ${shortenPath(record.parent)}`);
	lines.push("");
	const more = prompts.length === limit ? `latest ${limit}, ` : "";
	lines.push(
		listing(recaps, "No recaps journaled.", "Recaps, oldest first:", recap => [
			`- ${ago(recap.at)}: ${previewLine(recap.text, TRUNCATE_LENGTHS.RECAP)}`,
		]),
		listing(prompts, "No prompts in prompt history.", `Prompts, ${more}oldest first:`, prompt => [
			`- ${ago(prompt.at)}: ${previewLine(prompt.text, PROMPT_DETAIL_WIDTH)}`,
		]),
	);
	return { text: lines.join("\n"), records: record };
}

/** Prompt history in scope, newest first; `query` keeps prompts holding every term at the start of a word. */
export function archivePrompts(query: string | undefined, scope: ArchiveScope): ArchiveView<ArchivePrompt[]> {
	const history = HistoryStorage.open();
	const filter = { cwd: scope.cwd, window: scope.window };
	const words = query === undefined ? undefined : wordQuery(query);
	let entries: HistoryEntry[] = [];
	if (query === undefined) entries = history.getRecent(scope.limit, filter);
	else if (words) entries = history.searchWords(words, scope.limit, filter);
	const records = entries.map(toArchivePrompt);
	const subject = query ? `${scopeLabel(scope)} matching ${JSON.stringify(query)}` : scopeLabel(scope);
	const text = listing(records, `No prompts ${subject}.`, `Prompts ${subject}, newest first:`, prompt => {
		const facts = [ago(prompt.at)];
		if (!scope.cwd && prompt.project) facts.push(shortenPath(prompt.project));
		if (prompt.session) facts.push(shortId(prompt.session));
		if (prompt.uses > 1) facts.push(`used ${prompt.uses}×`);
		return [`- ${facts.join(" · ")}`, `  ${previewLine(prompt.text, PROMPT_PREVIEW_WIDTH)}`];
	});
	return { text, records };
}

/** Journaled idle recaps in scope, newest first. */
export function archiveRecaps(scope: ArchiveScope): ArchiveView<ArchiveRecap[]> {
	const records = listSessionRecaps({ cwd: scope.cwd, window: scope.window, limit: scope.limit }).map(toArchiveRecap);
	const label = scopeLabel(scope);
	const text = listing(records, `No recaps ${label}.`, `Recaps ${label}, newest first:`, recap => {
		const facts = [ago(recap.at)];
		if (!scope.cwd) facts.push(shortenPath(recap.project));
		facts.push(shortId(recap.session));
		return [`- ${facts.join(" · ")}`, `  ${previewLine(recap.text, TRUNCATE_LENGTHS.RECAP)}`];
	});
	return { text, records };
}

/**
 * The session file an id prefix names, or `idOrFile` itself when absolute.
 *
 * @throws {ToolError} when no session or several sessions match the prefix.
 */
export async function resolveSessionFile(idOrFile: string): Promise<string> {
	if (path.isAbsolute(idOrFile)) return idOrFile;
	const files = await findSessionFiles(idOrFile);
	if (files.length === 1) return files[0];
	if (files.length === 0) throw new ToolError(`No session id starts with "${idOrFile}".`);
	const ids = files.slice(0, 5).map(file => {
		const name = path.basename(file, ".jsonl");
		return name.slice(name.lastIndexOf("_") + 1);
	});
	throw new ToolError(`"${idOrFile}" matches ${files.length} sessions (${ids.join(", ")}); use a longer prefix.`);
}

/** A message record starts its line; the file's first line counts through a synthetic leading newline. */
const MESSAGE_RECORD_LINE = Buffer.from('\n{"type":"message"');
const messageCountCache = new Map<string, { size: number; mtimeMs: number; count: number }>();

/** Message records in a whole session transcript; listings only parse a bounded prefix. Cached by size and mtime. */
async function countSessionMessages(
	file: string,
	size: number,
	mtimeMs: number,
	storage: SessionStorage,
): Promise<number> {
	const cached = messageCountCache.get(file);
	if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.count;
	let count = 0;
	// The previous chunk's last bytes, so a record line split across chunks still matches once.
	let carry: Buffer = Buffer.from("\n");
	const chunks =
		storage instanceof FileSessionStorage ? Bun.file(file).stream() : readSessionLineWindows(storage, file);
	for await (const chunk of chunks) {
		const window = Buffer.concat([carry, chunk]);
		for (let at = window.indexOf(MESSAGE_RECORD_LINE); at !== -1; at = window.indexOf(MESSAGE_RECORD_LINE, at + 1)) {
			count++;
		}
		carry = window.subarray(Math.max(0, window.length - (MESSAGE_RECORD_LINE.length - 1)));
	}
	messageCountCache.set(file, { size, mtimeMs, count });
	return count;
}

/**
 * `sessions` with whole-transcript message counts: the transcript index's where
 * it is current, else a read of the transcript. Session files are counted
 * together; a key-indexed store's transcripts one after another, so one window
 * of one transcript is in memory at a time.
 */
async function withExactMessageCounts(sessions: SessionInfo[]): Promise<SessionInfo[]> {
	const storage = defaultSessionStorage();
	const indexed = indexedMessageCounts(sessions.map(session => ({ path: session.path, size: session.size })));
	const withCount = async (session: SessionInfo): Promise<SessionInfo> => {
		try {
			const messageCount =
				indexed.get(session.path) ??
				(await countSessionMessages(session.path, session.size, session.modified.getTime(), storage));
			return { ...session, messageCount };
		} catch {
			return session;
		}
	};
	if (storage instanceof FileSessionStorage) return await Promise.all(sessions.map(withCount));
	// Each mapped value is awaited before the next is mapped.
	return await Array.fromAsync(sessions, session => withCount(session));
}

/** Archive records of `sessions` with exact message counts and each one's newest recap. */
async function sessionsWithRecaps(sessions: SessionInfo[]): Promise<ArchiveSession[]> {
	const counted = await withExactMessageCounts(sessions);
	const latest = new Map<string, string>();
	for (const row of listSessionRecaps({ sessionIds: counted.map(session => session.id) })) {
		if (!latest.has(row.sessionId)) latest.set(row.sessionId, row.recap);
	}
	return counted.map(session => toArchiveSession(session, latest.get(session.id)));
}

/** One listing line: `id · age · [project ·] msgs · [status ·] title`; the project shows only across projects. */
function sessionLine(session: ArchiveSession, cwd: string | undefined): string {
	const facts = [shortId(session.id), ago(session.modified)];
	if (!cwd && session.project) facts.push(shortenPath(session.project));
	facts.push(formatCount("msg", session.messages));
	if (session.status && session.status !== "complete" && session.status !== "unknown") facts.push(session.status);
	facts.push(session.title);
	return `- ${facts.join(" · ")}`;
}

function toArchiveSession(info: SessionInfo, recap: string | undefined): ArchiveSession {
	// Headers without a timestamp parse to an Invalid Date, whose toISOString throws.
	const created = Number.isNaN(info.created.getTime()) ? info.modified : info.created;
	return {
		id: info.id,
		file: info.path,
		project: info.cwd,
		title: sessionDisplayName(info),
		created: created.toISOString(),
		modified: info.modified.toISOString(),
		messages: info.messageCount,
		status: info.status ?? null,
		recap: recap ?? null,
	};
}

function toArchivePrompt(entry: HistoryEntry): ArchivePrompt {
	const { prompt: text, created_at, cwd, sessionId, useCount: uses } = entry;
	return {
		text,
		at: new Date(created_at * 1000).toISOString(),
		project: cwd ?? null,
		session: sessionId ?? null,
		uses,
	};
}

function toArchiveRecap(row: SessionRecap): ArchiveRecap {
	return {
		text: row.recap,
		at: new Date(row.createdAt * 1000).toISOString(),
		session: row.sessionId,
		project: row.cwd,
	};
}

/** `in ~/project` or `across all projects`, then the window, for view headers. */
export function scopeLabel(scope: ArchiveScope): string {
	return `${scope.cwd ? `in ${shortenPath(scope.cwd)}` : "across all projects"}${windowLabel(scope.window)}`;
}

/** ` since 2026-11-16 09:00 until …` in local time, or nothing for an open window. */
function windowLabel(window: TimeWindow | undefined): string {
	let label = "";
	if (window?.since !== undefined) label += ` since ${localMinute(window.since)}`;
	if (window?.until !== undefined) label += ` until ${localMinute(window.until)}`;
	return label;
}

/** Relative age of an ISO timestamp (`5m ago`); sub-minute ages read `just now`. */
export function ago(iso: string): string {
	return formatAge(Math.max(1, (Date.now() - Date.parse(iso)) / 1000));
}

/** A session id cut to the {@link SHORT_ID_LENGTH} characters listings show. */
export function shortId(id: string): string {
	return id.slice(0, SHORT_ID_LENGTH);
}

/**
 * Per-session index tables in history.db, keyed by session id:
 *
 * - `session_titles`: session id → display title, written whenever a title is
 *   created or renamed ({@link SessionManager.setSessionName}) and backfilled by
 *   the recent-session fallback scan and the resume picker's full scan. Lets the
 *   welcome "Recent sessions" list resolve names from a stat + lookup, and the
 *   resume picker show its rows before reading any session file, instead of
 *   content-scanning every session file in the project directory (seconds on
 *   dirs with thousands of sessions). A title has no life beyond its session;
 *   `omp gc` drops rows of archived sessions.
 * - `session_recaps`: append-only journal of idle recaps
 *   ({@link SessionManager.recordRecap}). Recaps are side-channel output that
 *   never enters the session JSONL or LLM context; this table is their only
 *   durable record. `omp gc` drops rows of archived sessions.
 *
 * - `composer_prediction_offers` and `composer_prediction_accepts`: the
 *   alternatives offered after a session turn and the ones the user inserted.
 *
 * Holds its own lazily-opened connection instead of {@link HistoryStorage}'s
 * path-pinned singleton: the db path is re-resolved on every call so
 * `setAgentDir`/profile switches (and test isolation) transparently reopen
 * against the right file. A recap writer or reader that names a db path (the
 * journal of a session rooted in an agent dir of its own) gets that file
 * instead. Never versions the db — `PRAGMA user_version` is
 * owned by HistoryStorage's rebuild pass, which drops only its own tables.
 */
import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	isSqliteBusyError,
	readSalvageableRows,
	sqliteFileIdentity,
	type SqliteFileIdentity,
} from "@oh-my-pi/pi-utils";
import { getHistoryDbPath, isTestOnRealAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { getDbBusyTimeoutMs } from "@oh-my-pi/pi-utils/env";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { RowSelection } from "./history-snapshot";
import type { TimeWindow } from "./time-window";

const SESSION_INDEX_DDL = `
CREATE TABLE IF NOT EXISTS session_titles (
	session_id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
CREATE TABLE IF NOT EXISTS session_recaps (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session_id TEXT NOT NULL,
	cwd TEXT NOT NULL,
	recap TEXT NOT NULL,
	created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
CREATE INDEX IF NOT EXISTS idx_session_recaps_session ON session_recaps(session_id, created_at);
CREATE TABLE IF NOT EXISTS composer_prediction_offers (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session_path TEXT NOT NULL,
	session_id TEXT NOT NULL,
	turn_id TEXT NOT NULL,
	text TEXT NOT NULL,
	UNIQUE (session_id, turn_id, text)
);
CREATE INDEX IF NOT EXISTS idx_composer_prediction_offers_path ON composer_prediction_offers(session_path);
CREATE TABLE IF NOT EXISTS composer_prediction_accepts (
	offer_id INTEGER PRIMARY KEY REFERENCES composer_prediction_offers(id) ON DELETE CASCADE
);
`;

const UPSERT_PREDICTION_OFFER = `
ON CONFLICT(session_id, turn_id, text) DO UPDATE SET session_path = excluded.session_path
RETURNING id
`;
/** Leaves a stored offer as it is; the no-op update makes RETURNING give its id. */
const KEEP_PREDICTION_OFFER = `
ON CONFLICT(session_id, turn_id, text) DO UPDATE SET session_path = session_path
RETURNING id
`;
const ACCEPT_PREDICTION = `
INSERT INTO composer_prediction_accepts (offer_id) VALUES (?)
ON CONFLICT(offer_id) DO NOTHING
`;

interface SessionIndexHandle {
	dbPath: string;
	/** Identity of the file this handle is attached to; the path alone does not identify it after a quarantine. */
	identity: SqliteFileIdentity;
	db: Database;
	upsertTitle: Statement;
	selectTitle: Statement;
	insertRecap: Statement;
}

let handle: SessionIndexHandle | undefined;
/** Db path whose open failed; skip retries (and log spam) until the path changes. */
let failedPath: string | undefined;

function closeHandle(): void {
	if (!handle) return;
	try {
		handle.upsertTitle.finalize();
		handle.selectTitle.finalize();
		handle.insertRecap.finalize();
		handle.db.close();
	} catch {}
	handle = undefined;
}

/** `journalPath`: the history.db to open; omitted, the process agent dir's, resolved now. */
function openSessionIndex(journalPath?: string): SessionIndexHandle | undefined {
	// A test run never writes the user's history.db: under the test runner the
	// index opens only an agent dir the test chose or a db the caller names.
	// Otherwise every test naming a file-backed session leaves a title row
	// behind in the real index.
	if (journalPath === undefined && isTestOnRealAgentDir()) return undefined;
	const dbPath = journalPath ?? getHistoryDbPath();
	// A quarantined history.db is unlinked and recreated at the same path, so
	// the path alone still matches a handle pinned to the dead inode. Reopen
	// unless the file behind the path is still the one this handle was opened
	// on. An `undefined` identity means the stat itself failed: no conclusion
	// is safe there, so treat the handle as stale.
	if (handle?.dbPath === dbPath) {
		const identity = sqliteFileIdentity(dbPath);
		if (identity !== undefined && identity === handle.identity) return handle;
	}

	if (failedPath === dbPath) return undefined;
	closeHandle();
	try {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		// Install the busy handler BEFORE any lock-taking statement (see #2421).
		db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
		db.run(`PRAGMA journal_mode=WAL;\nPRAGMA synchronous=NORMAL;\nPRAGMA foreign_keys=ON;\n${SESSION_INDEX_DDL}`);
		handle = {
			dbPath,
			identity: sqliteFileIdentity(dbPath),
			db,
			upsertTitle: db.prepare(`
INSERT INTO session_titles (session_id, title, updated_at)
VALUES (?, ?, CAST(strftime('%s','now') AS INTEGER))
ON CONFLICT(session_id) DO UPDATE SET
	title = excluded.title,
	updated_at = excluded.updated_at
			`),
			selectTitle: db.prepare("SELECT title FROM session_titles WHERE session_id = ? AND typeof(title) = 'text'"),
			insertRecap: db.prepare("INSERT INTO session_recaps (session_id, cwd, recap) VALUES (?, ?, ?)"),
		};
		failedPath = undefined;
		return handle;
	} catch (error) {
		// A busy store is transient (a peer process holds the lock), so it must
		// not latch the path as unusable for the rest of the session.
		if (isSqliteBusyError(error)) return undefined;
		failedPath = dbPath;
		logger.warn("Session index unavailable", { dbPath, error: String(error) });
		return undefined;
	}
}

/**
 * Record (or replace) the indexed title for a session id. Best-effort: index
 * failures must never break a rename, so errors are logged and swallowed.
 */
export function recordSessionTitle(sessionId: string, title: string): void {
	const index = openSessionIndex();
	if (!index) return;
	try {
		index.upsertTitle.run(sessionId, title);
	} catch (error) {
		logger.debug("Session title index write failed", { sessionId, error: String(error) });
	}
}

/**
 * Record (or replace) many indexed titles in one transaction, so a picker
 * scan backfilling thousands of sessions pays one commit instead of one per
 * row. Best-effort like {@link recordSessionTitle}.
 */
export function recordSessionTitles(titles: ReadonlyMap<string, string>): void {
	if (titles.size === 0) return;
	const index = openSessionIndex();
	if (!index) return;
	try {
		index.db.transaction(() => {
			for (const [sessionId, title] of titles) index.upsertTitle.run(sessionId, title);
		})();
	} catch (error) {
		logger.debug("Session title index write failed", { count: titles.size, error: String(error) });
	}
}

/**
 * Every indexed title by session id, in one query: the resume picker
 * pre-populates its rows from it before any session file is read. Empty when
 * the index is unavailable or unreadable.
 */
export function listSessionTitles(): Map<string, string> {
	const titles = new Map<string, string>();
	const index = openSessionIndex();
	if (!index) return titles;
	try {
		// A damaged page can decode foreign bytes into these columns; never hand them to callers.
		using statement = index.db.prepare<{ session_id: string; title: string }, []>(
			"SELECT session_id, title FROM session_titles WHERE typeof(session_id) = 'text' AND typeof(title) = 'text'",
		);
		for (const row of statement.iterate()) titles.set(row.session_id, row.title);
	} catch (error) {
		logger.debug("Session title index read failed", { error: String(error) });
	}
	return titles;
}

/** Indexed title for a session id, or undefined when unindexed/unavailable. */
export function lookupSessionTitle(sessionId: string): string | undefined {
	const index = openSessionIndex();
	if (!index) return undefined;
	try {
		const row = index.selectTitle.get(sessionId) as { title: string } | null;
		return row?.title ?? undefined;
	} catch (error) {
		logger.debug("Session title index read failed", { sessionId, error: String(error) });
		return undefined;
	}
}

/**
 * Append an idle recap to the session's recap journal: the history.db at
 * `journalPath`, else the process agent dir's. Best-effort: a journal
 * failure must never disturb the recap display, so errors are logged and swallowed.
 */
export function recordSessionRecap(sessionId: string, cwd: string, recap: string, journalPath?: string): void {
	const index = openSessionIndex(journalPath);
	if (!index) return;
	try {
		index.insertRecap.run(sessionId, cwd, recap);
	} catch (error) {
		logger.debug("Session recap journal write failed", { sessionId, error: String(error) });
	}
}

/** Journal the alternatives shown for a turn, returning offer IDs in composer rank order. */
export function recordPredictionOffers(
	sessionPath: string,
	sessionId: string,
	turnId: string,
	choices: readonly string[],
): number[] | undefined {
	const index = openSessionIndex();
	if (!index) return undefined;
	try {
		const insert = index.db.query<{ id: number }, [string, string, string, string]>(`
INSERT INTO composer_prediction_offers (session_path, session_id, turn_id, text) VALUES (?, ?, ?, ?)
${UPSERT_PREDICTION_OFFER}
		`);
		return index.db.transaction(() => choices.map(text => insert.get(sessionPath, sessionId, turnId, text)!.id))();
	} catch (error) {
		logger.debug("Composer prediction offers could not be saved", { sessionId, error: String(error) });
		return undefined;
	}
}

/** Journal an explicit insertion of an offered prediction, once per offer ID. */
export function recordPredictionAcceptance(offerId: number): void {
	const index = openSessionIndex();
	if (!index) return;
	try {
		index.db.query(ACCEPT_PREDICTION).run(offerId);
	} catch (error) {
		logger.debug("Composer prediction acceptance could not be saved", { offerId, error: String(error) });
	}
}

/** Count logged alternatives and accepted offer IDs across the current profile, without creating a history store. */
export function readPredictionCounts(): { offered: number; accepted: number } {
	const dbPath = getHistoryDbPath();
	if (fs.statSync(dbPath, { throwIfNoEntry: false })) {
		using db = new Database(dbPath, { readonly: true });
		db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
		if (db.query("SELECT 1 FROM sqlite_master WHERE name = 'composer_prediction_offers'").get()) {
			return db
				.query<{ offered: number; accepted: number }, []>(`
SELECT (SELECT count(*) FROM composer_prediction_offers) AS offered,
       (SELECT count(*) FROM composer_prediction_accepts) AS accepted
			`)
				.get()!;
		}
	}
	return { offered: 0, accepted: 0 };
}

/** One journaled idle recap. */
export interface SessionRecap {
	sessionId: string;
	/** Working directory of the session that produced the recap. */
	cwd: string;
	recap: string;
	/** Unix seconds. */
	createdAt: number;
}

/** Narrows {@link listSessionRecaps}; omitted fields match everything. */
export interface SessionRecapQuery {
	/** Recaps of these sessions only; empty matches nothing. */
	sessionIds?: readonly string[];
	/** Recaps produced in this exact working directory. */
	cwd?: string;
	/** Recaps journaled within this window. */
	window?: TimeWindow;
	/** Maximum rows returned. */
	limit?: number;
}

interface SessionRecapRow {
	session_id: string;
	cwd: string;
	recap: string;
	created_at: number;
}

/**
 * Journaled recaps matching `query` in the history.db at `journalPath`, else
 * the process agent dir's, newest first. Best-effort like the writers: an
 * unavailable index or failed read yields an empty list.
 */
export function listSessionRecaps(query: SessionRecapQuery = {}, journalPath?: string): SessionRecap[] {
	if (query.sessionIds?.length === 0) return [];
	const index = openSessionIndex(journalPath);
	if (!index) return [];
	// A damaged page can decode foreign bytes into these columns; never hand them to callers.
	const where = ["typeof(recap) = 'text'", "typeof(cwd) = 'text'", "typeof(created_at) = 'integer'"];
	const params: SQLQueryBindings[] = [];
	if (query.sessionIds) {
		where.push(`session_id IN (${query.sessionIds.map(() => "?").join(", ")})`);
		params.push(...query.sessionIds);
	}
	if (query.cwd !== undefined) {
		where.push("cwd = ?");
		params.push(query.cwd);
	}
	// Journaled in Unix seconds.
	if (query.window?.since !== undefined) {
		where.push("created_at >= ?");
		params.push(query.window.since / 1000);
	}
	if (query.window?.until !== undefined) {
		where.push("created_at < ?");
		params.push(query.window.until / 1000);
	}
	let sql = "SELECT session_id, cwd, recap, created_at FROM session_recaps";
	if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
	sql += " ORDER BY created_at DESC, id DESC";
	if (query.limit !== undefined) {
		sql += " LIMIT ?";
		params.push(query.limit);
	}
	try {
		// Ad-hoc SQL (the IN list varies), so prepare and finalize per call
		// instead of growing the connection's statement cache.
		using statement = index.db.prepare(sql);
		return (statement.all(...params) as SessionRecapRow[]).map(row => ({
			sessionId: row.session_id,
			cwd: row.cwd,
			recap: row.recap,
			createdAt: row.created_at,
		}));
	} catch (error) {
		logger.debug("Session recap journal read failed", { error: String(error) });
		return [];
	}
}

/** Closes the cached connection; the next call reopens it. History recovery closes it so Windows can replace history.db. */
export function closeSessionIndex(): void {
	closeHandle();
	failedPath = undefined;
}

interface SalvagedTitle {
	session_id: unknown;
	title: unknown;
	updated_at: unknown;
}

interface SalvagedRecap {
	session_id: unknown;
	cwd: unknown;
	recap: unknown;
	created_at: unknown;
}

function readSalvageable<T extends object>(source: Database, table: string, columns: string, only?: RowSelection): T[] {
	try {
		if (!only) return readSalvageableRows<T>(source, table, columns);
		const ids = only.get(table);
		if (!ids?.size) return [];
		return readSalvageableRows<T & { row_id: number }>(source, table, `rowid AS row_id, ${columns}`).filter(row =>
			ids.has(row.row_id),
		);
	} catch (error) {
		logger.warn("Session index salvage could not read table", { table, error: String(error) });
		return [];
	}
}

/**
 * Copies readable titles, recaps, and predictions from a quarantined history.db
 * into the replacement `target`, preserving predictions' acceptance links.
 * Recaps append as-is; a title already rewritten in the replacement keeps the newer value.
 * With `only`, just those rows are copied, and not the recaps `target` already holds.
 */
export function salvageSessionIndex(
	source: Database,
	target: Database,
	only?: RowSelection,
): { titles: number; recaps: number; predictionOffers: number; predictionAccepts: number } {
	target.run(SESSION_INDEX_DDL);
	const titles = readSalvageable<SalvagedTitle>(
		source,
		"session_titles",
		"session_id, title, updated_at",
		only,
	).filter(
		row =>
			typeof row.session_id === "string" && typeof row.title === "string" && Number.isSafeInteger(row.updated_at),
	);
	const recaps = readSalvageable<SalvagedRecap>(
		source,
		"session_recaps",
		"session_id, cwd, recap, created_at",
		only,
	).filter(
		row =>
			typeof row.session_id === "string" &&
			typeof row.cwd === "string" &&
			typeof row.recap === "string" &&
			Number.isSafeInteger(row.created_at),
	);
	using upsertTitle = target.prepare(`
INSERT INTO session_titles (session_id, title, updated_at) VALUES (?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at
WHERE excluded.updated_at > session_titles.updated_at
	`);
	for (const row of titles) upsertTitle.run(row.session_id as string, row.title as string, row.updated_at as number);
	using insertRecap = target.prepare(`
INSERT INTO session_recaps (session_id, cwd, recap, created_at) SELECT ?1, ?2, ?3, ?4${
		only
			? " WHERE NOT EXISTS (SELECT 1 FROM session_recaps WHERE session_id = ?1 AND cwd = ?2 AND recap = ?3 AND created_at = ?4)"
			: ""
	}
	`);
	for (const row of recaps) {
		insertRecap.run(row.session_id as string, row.cwd as string, row.recap as string, row.created_at as number);
	}
	return { titles: titles.length, recaps: recaps.length, ...salvagePredictions(source, target, only) };
}

function salvagePredictions(
	source: Database,
	target: Database,
	only?: RowSelection,
): { predictionOffers: number; predictionAccepts: number } {
	using exists = source.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
	if (!exists.get("composer_prediction_offers")) return { predictionOffers: 0, predictionAccepts: 0 };

	const offers = readSalvageable<{
		id: unknown;
		session_path: unknown;
		session_id: unknown;
		turn_id: unknown;
		text: unknown;
	}>(source, "composer_prediction_offers", "id, session_path, session_id, turn_id, text", only);
	const accepts = new Set(
		exists.get("composer_prediction_accepts")
			? readSalvageable<{ offer_id: unknown }>(source, "composer_prediction_accepts", "offer_id").map(
					row => row.offer_id,
				)
			: [],
	);
	using insert = target.prepare<{ id: number }, [number, string, string, string, string]>(`
INSERT INTO composer_prediction_offers (id, session_path, session_id, turn_id, text)
VALUES (CASE WHEN EXISTS (SELECT 1 FROM composer_prediction_offers WHERE id = ?1) THEN NULL ELSE ?1 END, ?2, ?3, ?4, ?5)
${only ? KEEP_PREDICTION_OFFER : UPSERT_PREDICTION_OFFER}
	`);
	using accept = target.prepare(ACCEPT_PREDICTION);
	let predictionOffers = 0;
	let predictionAccepts = 0;
	for (const { id, session_path, session_id, turn_id, text } of offers) {
		if (
			typeof id !== "number" ||
			!Number.isSafeInteger(id) ||
			typeof session_path !== "string" ||
			typeof session_id !== "string" ||
			typeof turn_id !== "string" ||
			typeof text !== "string"
		) {
			continue;
		}
		const row = insert.get(id, session_path, session_id, turn_id, text)!;
		predictionOffers++;
		if (accepts.has(id)) {
			accept.run(row.id);
			predictionAccepts++;
		}
	}
	return { predictionOffers, predictionAccepts };
}

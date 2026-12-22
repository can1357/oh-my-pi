import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	AsyncDrain,
	checkpointWal,
	getHistoryDbPath,
	isSqliteBusyError,
	isSqliteCorruptionError,
	logger,
	openSqliteDatabaseSync,
	postmortem,
	readSalvageableRows,
	type SqliteFileIdentity,
	sqliteFileIdentity,
} from "@oh-my-pi/pi-utils";
import { HISTORY_TRIGRAM_TRIGGERS_DROP_DDL, retryWithoutTrigramTriggers } from "./history-trigram";
import { matchingExcerpt, type WordQuery, wordQuery } from "./search-query";
import { closeSessionIndex, salvageSessionIndex } from "./session-index";
import { inWindow, type TimeWindow } from "./time-window";

/** A unique prompt with provenance from its most recent submission. */
export interface HistoryEntry {
	/** Stable row identifier used by the full-text index. */
	id: number;
	/** Trimmed prompt text, unique across the history database. */
	prompt: string;
	/** Unix timestamp of the most recent submission. */
	created_at: number;
	/** Project working directory of the most recent submission. */
	cwd?: string;
	/** Session ID of the most recent submission, if known. */
	sessionId?: string;
	/** Number of times this prompt has been submitted, including the first. */
	useCount: number;
}

/** Narrows history reads; omitted fields match every prompt. */
export interface HistoryFilter {
	/** Exact project working directory of the prompt's latest submission. */
	cwd?: string;
	/** Exact session id of the prompt's latest submission. */
	sessionId?: string;
	/** Window holding the prompt's latest submission. */
	window?: TimeWindow;
}

type HistoryRow = {
	id: number;
	prompt: string;
	created_at: number;
	cwd: string | null;
	session_id: string | null;
	use_count: number;
};

/** A submitted prompt awaiting the deferred write, with its provenance bound at submission. */
interface QueuedPrompt {
	prompt: string;
	cwd: string | undefined;
	sessionId: string | undefined;
	/** Unix seconds at submission, written as `created_at` so the row keeps its submission time. */
	createdAt: number;
}

/**
 * Delay before submitted prompts are written. The write is a disk-bound
 * transaction; deferring it past the submit keystroke lets the frame answering
 * Enter paint first and coalesces prompts submitted in quick succession.
 * {@link HistoryStorage.close} and the exit-only postmortem hook flush the
 * queue, so only a hard kill inside this window loses a prompt.
 */
const HISTORY_FLUSH_DELAY_MS = 100;

const SQLITE_NOW_EPOCH = "CAST(strftime('%s','now') AS INTEGER)";

/**
 * SQL predicate for a {@link HistoryFilter}, bound as numbered parameters
 * `?first` (cwd) and `?first+1` (session id); binding NULL disables that half.
 * `table` qualifies the columns (`"h."`) when the statement joins.
 */
function historyFilterClause(table: string, first: number): string {
	const [session, since, until] = [first + 1, first + 2, first + 3];
	return `(?${first} IS NULL OR ${table}cwd = ?${first}) AND (?${session} IS NULL OR ${table}session_id = ?${session}) AND (?${since} IS NULL OR ${table}created_at >= ?${since}) AND (?${until} IS NULL OR ${table}created_at < ?${until})`;
}

/** Bindings for the parameters {@link historyFilterClause} reads, in order; window bounds become Unix seconds. */
function historyFilterParams(filter: HistoryFilter): SQLQueryBindings[] {
	const { since, until } = filter.window ?? {};
	return [
		filter.cwd ?? null,
		filter.sessionId ?? null,
		since === undefined ? null : since / 1000,
		until === undefined ? null : until / 1000,
	];
}

/** Parameters {@link historyFilterClause} reads. */
const HISTORY_FILTER_PARAMS = 4;

/**
 * A {@link HistoryFilter} as plain conditions, numbered from `?first`, and their bindings, for the reads an index
 * on a filtered column serves: the `?n IS NULL OR` form of {@link historyFilterClause} keeps the planner off it.
 */
function historyFilterConditions(
	filter: HistoryFilter,
	first: number,
): { conditions: string[]; params: SQLQueryBindings[] } {
	const conditions: string[] = [];
	const params: SQLQueryBindings[] = [];
	const add = (condition: string, value: SQLQueryBindings) => {
		conditions.push(`${condition} ?${first + params.length}`);
		params.push(value);
	};
	const { since, until } = filter.window ?? {};
	if (filter.cwd != null) add("cwd =", filter.cwd);
	if (filter.sessionId != null) add("session_id =", filter.sessionId);
	if (since !== undefined) add("created_at >=", since / 1000);
	if (until !== undefined) add("created_at <", until / 1000);
	return { conditions, params };
}

/**
 * Rows a reader may hand to callers. A damaged page cross-linked into
 * `history` decodes foreign bytes as rows (BLOB prompts and counters), which
 * would reach the editor as `Uint8Array`s.
 */
function readableRowClause(table: string): string {
	return `typeof(${table}prompt) = 'text' AND typeof(${table}created_at) = 'integer' AND typeof(${table}use_count) = 'integer'`;
}

/**
 * Whether a queued `prompt` answers a query as {@link HistoryStorage.search}
 * matches stored rows: every term as an FTS phrase prefix (`words`), or every
 * term as a literal substring under LIKE's ASCII-only case folding.
 */
function promptMatchesTerms(prompt: string, terms: string[], words: WordQuery): boolean {
	const likeText = prompt.replace(/[A-Z]+/g, run => run.toLowerCase());
	return terms.every(term => likeText.includes(term)) || words.test(prompt);
}

// Escape LIKE wildcards so user input is treated as literal text.
// Matches the `ESCAPE '\\'` clause used by substring-search statements.
function escapeLikePattern(text: string): string {
	return text.replace(/[\\%_]/g, "\\$&");
}

/**
 * Ids of the first `limit` matches `stmt` (a {@link HistoryStorage} search
 * scan) returns, yielding at every beat. Stopping early, by `limit` or by the
 * caller's `return()`, resets the statement, which releases its read snapshot.
 */
function* scanIds(
	stmt: Statement<ScanRow, SQLQueryBindings[]>,
	params: SQLQueryBindings[],
	limit: number,
): Generator<void, number[], void> {
	const ids: number[] = [];
	for (const row of stmt.iterate(...params)) {
		if (!row.hit) {
			yield;
			continue;
		}
		ids.push(row.id);
		if (ids.length === limit) break;
	}
	return ids;
}

/**
 * Canonical stored form of a prompt: CRLF/CR folded to LF, trailing whitespace
 * stripped from every line, outer whitespace trimmed. Terminal copies pad each
 * line with spaces to the screen width, so without this a resubmitted copy of
 * an existing prompt lands as a byte-distinct duplicate row.
 */
function normalizePrompt(prompt: string): string {
	return prompt
		.replace(/\r\n?/g, "\n")
		.replace(/[^\S\n]+\n/g, "\n")
		.trim();
}
/**
 * Bumped only when stored rows need the one-time dump-and-rebuild pass on open;
 * see `#rebuildHistory`. Purely additive columns go through `#ensureColumn`
 * instead so existing stores are never rewritten for them.
 */
const HISTORY_DATA_VERSION = 1;

/** Canonical `history` schema; `#rebuildHistory` recreates the table from this exact DDL. */
const HISTORY_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS history (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	prompt TEXT NOT NULL UNIQUE,
	created_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH}),
	cwd TEXT,
	session_id TEXT,
	use_count INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_history_created_at ON history(created_at DESC);
`;

/**
 * Names and statements of the indexes of the reads filtered by project or by session, walked newest first. Made after
 * the rebuild pass, which gives a store older than `session_id` that column.
 */
const HISTORY_FILTER_INDEXES = [
	["idx_history_cwd_created_at", "CREATE INDEX IF NOT EXISTS idx_history_cwd_created_at ON history(cwd, created_at)"],
	[
		"idx_history_session_created_at",
		"CREATE INDEX IF NOT EXISTS idx_history_session_created_at ON history(session_id, created_at)",
	],
] as const;

/**
 * Trigram full-text index of `history`, which finds the prompts that hold a substring search term. A store made before
 * it gets it empty, with `history_trigram_build` holding the id range `(next_id, end_id]` a background build still has
 * to index; the insert trigger indexes every other new row, so each row is indexed once. The build fills the range in
 * short write transactions, from whichever process holds the store, and a later open resumes it. Positions are left
 * out (`detail=none`): a term is searched as its trigrams, and `LIKE` tests each row found. Each bound of the range is
 * its own query: SQLite reads `min(id)` or `max(id)` from one end of the table only as a query's sole aggregate. The
 * delete trigger removes only a row the index holds, which has a `history_trigram_docsize` row: a `delete` of a row
 * the build has not reached yet would corrupt the index. It does not read the range, since the end of the build drops
 * that table.
 */
const HISTORY_TRIGRAM_DDL = `
CREATE VIRTUAL TABLE history_trigram USING fts5(prompt, content='history', content_rowid='id', tokenize='trigram', detail='none');
CREATE TABLE history_trigram_build (id INTEGER PRIMARY KEY CHECK (id = 1), next_id INTEGER NOT NULL, end_id INTEGER NOT NULL);
INSERT INTO history_trigram_build (id, next_id, end_id)
VALUES (1, coalesce((SELECT min(id) FROM history), 1) - 1, coalesce((SELECT max(id) FROM history), 0));
CREATE TRIGGER history_trigram_ai AFTER INSERT ON history
WHEN new.id > (SELECT end_id FROM history_trigram_build) OR new.id <= (SELECT next_id FROM history_trigram_build)
BEGIN
	INSERT INTO history_trigram(rowid, prompt) VALUES (new.id, new.prompt);
END;
CREATE TRIGGER history_trigram_ad AFTER DELETE ON history
WHEN EXISTS (SELECT 1 FROM history_trigram_docsize WHERE id = old.id)
BEGIN
	INSERT INTO history_trigram(history_trigram, rowid, prompt) VALUES ('delete', old.id, old.prompt);
END;
`;

/**
 * Ends the trigram index build, in the write transaction that finds its range empty. The range table is dropped first:
 * a DROP TABLE fails with SQLITE_LOCKED while a statement of this connection is still reading, as a search does between
 * the history picker's slices, and a rollback after an earlier schema change of the transaction would abort that read.
 */
const HISTORY_TRIGRAM_BUILT_DDL = `
DROP TABLE history_trigram_build;
DROP TRIGGER history_trigram_ai;
CREATE TRIGGER history_trigram_ai AFTER INSERT ON history BEGIN
	INSERT INTO history_trigram(rowid, prompt) VALUES (new.id, new.prompt);
END;
`;

/** The write of a submitted prompt: a new row, or its latest provenance and one more use. */
const HISTORY_UPSERT_SQL = `
INSERT INTO history (prompt, created_at, cwd, session_id)
VALUES (?, ?, ?, ?)
ON CONFLICT(prompt) DO UPDATE SET
	created_at = excluded.created_at,
	cwd = excluded.cwd,
	session_id = excluded.session_id,
	use_count = history.use_count + 1
`;

/** Drops the trigram index; run in one transaction, since an index left without its triggers drifts from `history`. */
const HISTORY_TRIGRAM_DROP_DDL = `
${HISTORY_TRIGRAM_TRIGGERS_DROP_DDL}
DROP TABLE IF EXISTS history_trigram_build;
DROP TABLE IF EXISTS history_trigram;
`;

/** Bytes of prompt text one build step indexes at most (and at least one row), which keeps its write lock short. */
const TRIGRAM_BUILD_STEP_BYTES = 64 * 1024;

/** Rows one build step reads the sizes of. */
const TRIGRAM_BUILD_STEP_ROWS = 256;

/** Delay before a build step that met another connection's write lock tries again. */
const TRIGRAM_BUILD_BUSY_RETRY_MS = 1000;

/** Shortest term the trigram index can find: a shorter one holds no trigram. */
const TRIGRAM_MIN_TERM_CHARS = 3;

/**
 * The trigram index's MATCH query for `terms`: every distinct trigram of the terms of
 * {@link TRIGRAM_MIN_TERM_CHARS} or more characters, each a phrase. Undefined when no term is that long.
 */
function trigramQuery(terms: string[]): string | undefined {
	const trigrams = new Set<string>();
	for (const term of terms) {
		const chars = [...term];
		for (let start = 0; start + TRIGRAM_MIN_TERM_CHARS <= chars.length; start++) {
			trigrams.add(chars.slice(start, start + TRIGRAM_MIN_TERM_CHARS).join(""));
		}
	}
	if (trigrams.size === 0) return undefined;
	return [...trigrams].map(trigram => `"${trigram.replaceAll('"', '""')}"`).join(" ");
}

/**
 * Runs `fn` in a write transaction that does not wait for another connection's lock: under that lock it throws
 * SQLITE_BUSY at once. For work that only speeds reads, which a later attempt can do instead.
 */
function writeWithoutWaiting<T>(db: Database, fn: () => T): T {
	const busyTimeout = db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout ?? 0;
	db.run("PRAGMA busy_timeout = 0");
	try {
		return db.transaction(fn).immediate();
	} finally {
		db.run(`PRAGMA busy_timeout = ${busyTimeout}`);
	}
}

/** Rows {@link HistoryStorage.getRecent} reads first; checked on open for decoded foreign rows. */
const RECENT_WINDOW = 100;

/**
 * Stored prompts a {@link HistoryStorage.searchSteps} scan reads between two
 * steps, give or take: every prompt whose id it divides comes back as a beat,
 * so a scan matching nothing still returns control while it reads.
 */
const SCAN_BEAT = 256;

/** A row of a {@link HistoryStorage.searchSteps} scan: a match (`hit` 1) or a beat. */
type ScanRow = { id: number; hit: number };

let cancelExitCleanup: (() => void) | undefined;

/** An integrity-check failure as SQLITE_CORRUPT, which hands the store to quarantine and salvage. */
function corruptStoreError(detail: string): Error {
	return Object.assign(new Error(`database disk image is malformed (${detail})`), { code: "SQLITE_CORRUPT" });
}

/**
 * Rebuilds `history`'s b-tree indexes: quick_check does not compare index entries with the table, so a
 * stale index passes it and fails the next write that updates its row. A stale unique index can also
 * have let a prompt in twice; rebuilding then fails, and the store goes to quarantine, whose salvage
 * merges the copies.
 */
function reindexHistory(db: Database): void {
	try {
		db.run("REINDEX main.history");
	} catch (error) {
		const constraint =
			error instanceof Error && "code" in error && String(error.code).startsWith("SQLITE_CONSTRAINT");
		if (!constraint) throw error;
		throw corruptStoreError(error.message);
	}
}

/** Statements prepared on one connection; replaced together when the store is repaired. */
interface HistoryStatements {
	/**
	 * Prepared at the first write: where this SQLite lacks the trigram tokenizer and loads tokenizers when it prepares
	 * a statement, preparing it fails until the trigram triggers are dropped ({@link retryWithoutTrigramTriggers}).
	 */
	upsertRow?: Statement;
	search: Statement;
	sessionMatches: Statement<{ id: number; session_id: string; created_at: number }, [string]>;
	row: Statement<HistoryRow, [number]>;
}

/** Stores searchable prompts with only their latest project and session metadata. */
export class HistoryStorage {
	#db: Database;
	static #instance?: HistoryStorage;
	#sessionResolver?: () => string | undefined;
	#addListener?: () => void;
	#errorListener?: (error: unknown) => void;
	#writeFailureReported = false;
	/** Prompts accepted by {@link add} and not yet written, oldest first: always the drain's pending batch. */
	#queued: QueuedPrompt[] = [];
	/** Coalesces submitted prompts into one deferred transaction off the submit keystroke. */
	#drain = new AsyncDrain<QueuedPrompt>(HISTORY_FLUSH_DELAY_MS, { unref: true });
	/** Negative stand-in ids handed out for queued prompts without a stored row, keyed by prompt. */
	#provisionalIds = new Map<string, number>();

	readonly #dbPath: string;
	/** Whether `#db` and `#stmts` are open; false after a repair that could not reattach to any store. */
	#connected = false;
	/** The file `#db` was opened on; another process's quarantine replaces the file behind `#dbPath`. */
	#identity: SqliteFileIdentity = undefined;

	// Prepared statements, made by #attach for each connection
	#stmts: HistoryStatements;
	// Search scans by their SQL, which depends on whether they query the full-text index or the trigram index, the term
	// count and which filter fields are set ({@link #scanStmt}).
	#scanStmts = new Map<string, Statement<ScanRow, SQLQueryBindings[]>>();
	// Recent-prompt reads by their SQL, which depends on which filter fields are set ({@link #recent}).
	#recentStmts = new Map<string, Statement<HistoryRow, SQLQueryBindings[]>>();
	// The next step of the trigram index build on this connection ({@link #startTrigramIndex}).
	#trigramBuildTimer: NodeJS.Timeout | undefined;

	private constructor(db: Database, dbPath: string) {
		this.#dbPath = dbPath;
		this.#db = db;
		this.#stmts = this.#attach();
		this.#connected = true;
	}

	/** Initializes the schema on the current connection and prepares this store's statements on it. */
	#attach(): HistoryStatements {
		this.#identity = sqliteFileIdentity(this.#dbPath);
		// One-shot statements go through the query cache, which close() finalizes; a
		// stray prepare() would turn close() into a zombie that keeps the files open.
		const hadFts = this.#db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_fts'").get();
		this.#db.run(`
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
${HISTORY_TABLE_DDL}
		`);

		// Additive column on stores created before the counter existed; runs before
		// the rebuild so the dump below always sees it.
		this.#ensureColumn("use_count", "INTEGER NOT NULL DEFAULT 1");
		const rebuilt = this.#rebuildHistory();
		this.#makeFilterIndexes();

		this.#db.run(`
CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(prompt, content='history', content_rowid='id');

CREATE TRIGGER IF NOT EXISTS history_ai AFTER INSERT ON history BEGIN
	INSERT INTO history_fts(rowid, prompt) VALUES (new.id, new.prompt);
END;
CREATE TRIGGER IF NOT EXISTS history_ad AFTER DELETE ON history BEGIN
	INSERT INTO history_fts(history_fts, rowid, prompt) VALUES ('delete', old.id, old.prompt);
END;
		`);

		if (rebuilt || !hadFts) {
			try {
				this.#db.run("INSERT INTO history_fts(history_fts) VALUES('rebuild')");
			} catch (error) {
				logger.warn("HistoryStorage FTS rebuild failed", { error: String(error) });
			}
		}
		this.#assertRecentWindowReadable();
		const trigramReadable = this.#trigramIndexReadable();
		const search = this.#db.prepare(
			`SELECT h.id, h.prompt, h.created_at, h.cwd, h.session_id, h.use_count FROM history_fts f JOIN history h ON h.id = f.rowid WHERE history_fts MATCH ?1 AND ${readableRowClause("h.")} AND ${historyFilterClause("h.", 2)} ORDER BY h.created_at DESC, h.id DESC LIMIT ?${HISTORY_FILTER_PARAMS + 2}`,
		);
		const sessionMatches = this.#db.prepare<{ id: number; session_id: string; created_at: number }, [string]>(`
			SELECT h.id, h.session_id, h.created_at
			FROM history_fts JOIN history h ON h.id = history_fts.rowid
			WHERE history_fts MATCH ?1 AND ${readableRowClause("h.")}
				AND typeof(h.session_id) = 'text' AND h.session_id != ''
			ORDER BY h.created_at DESC, h.id DESC
		`);
		const row = this.#db.prepare<HistoryRow, [number]>(
			`SELECT id, prompt, created_at, cwd, session_id, use_count FROM history WHERE id = ?1 AND ${readableRowClause("")}`,
		);
		// Last, so an open that throws on a damaged store leaves no build timer behind.
		if (trigramReadable) this.#startTrigramIndex();
		return { search, sessionMatches, row };
	}

	/**
	 * Makes the filter indexes this store lacks, unless another connection holds the write lock: building them over a
	 * large history holds that lock for longer than a peer waits to write its prompts. Until a later open makes them,
	 * filtered reads walk `idx_history_created_at`.
	 */
	#makeFilterIndexes(): void {
		const missing = HISTORY_FILTER_INDEXES.filter(
			([name]) => !this.#db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name),
		);
		if (missing.length === 0) return;
		try {
			writeWithoutWaiting(this.#db, () => {
				for (const [, ddl] of missing) this.#db.run(ddl);
			});
		} catch (error) {
			if (!isSqliteBusyError(error)) throw error;
			logger.debug("HistoryStorage left its filter indexes for a later open: another connection is writing");
		}
	}

	/**
	 * Whether this SQLite can read the store's current trigram index, or there is none. A SQLite without the trigram
	 * tokenizer (older than 3.34) cannot use an index another omp made, and the index's triggers then fail every write
	 * of a prompt; this drops them, without waiting for the write lock, so the index stops being current until an omp
	 * that can read it makes it again. Under another connection's lock the first write or delete of a prompt drops them
	 * ({@link retryWithoutTrigramTriggers}).
	 */
	#trigramIndexReadable(): boolean {
		if (!this.#hasTrigger("history_trigram_ad")) return true;
		try {
			// SQLite 3.53 loads the index's tokenizer only for a MATCH or a write; no prompt holds this term.
			this.#db.run("SELECT 1 FROM history_trigram WHERE history_trigram MATCH '\"' || char(1, 1, 1) || '\"'");
			return true;
		} catch (error) {
			logger.warn("HistoryStorage cannot read its trigram index; dropping its triggers", { error: String(error) });
			try {
				writeWithoutWaiting(this.#db, () => this.#db.run(HISTORY_TRIGRAM_TRIGGERS_DROP_DDL));
			} catch (dropError) {
				logger.warn("HistoryStorage could not drop its trigram index triggers", { error: String(dropError) });
			}
			return false;
		}
	}

	/**
	 * Makes the trigram index of a store that lacks a current one, and starts or resumes its build in the background.
	 * The index is current while its delete trigger exists: a store whose index lost its triggers gets it made again.
	 * It is made without waiting for the write lock: under another connection's lock the open goes on without it,
	 * substring search tests every prompt it reads, and a later open makes it. The transaction looks again, so a store
	 * another process set up first is not set up twice; the index of an empty store is built when made.
	 */
	#startTrigramIndex(): void {
		if (!this.#hasTrigger("history_trigram_ad")) {
			try {
				writeWithoutWaiting(this.#db, () => {
					if (this.#hasTrigger("history_trigram_ad")) return;
					this.#db.run(HISTORY_TRIGRAM_DROP_DDL);
					this.#db.run(HISTORY_TRIGRAM_DDL);
					if (!this.#db.query("SELECT 1 FROM history LIMIT 1").get()) this.#db.run(HISTORY_TRIGRAM_BUILT_DDL);
				});
			} catch (error) {
				if (isSqliteBusyError(error)) {
					logger.debug("HistoryStorage left its trigram index for a later open: another connection is writing");
				} else {
					logger.warn("HistoryStorage could not make its trigram index", { error: String(error) });
				}
				return;
			}
		}
		if (this.#hasTable("history_trigram_build")) this.#scheduleTrigramBuild(0);
	}

	#scheduleTrigramBuild(delayMs: number): void {
		this.#trigramBuildTimer = setTimeout(() => this.#stepTrigramBuild(), delayMs).unref();
	}

	/**
	 * Runs one step of the trigram index build in a write transaction that does not wait for another connection's
	 * lock, and schedules the next: at once while rows remain, {@link TRIGRAM_BUILD_BUSY_RETRY_MS} later under that
	 * lock or while a statement of this connection still reads (the last step drops a table, which SQLite refuses
	 * then with SQLITE_LOCKED). Any other failure stops the build until a later open.
	 */
	#stepTrigramBuild(): void {
		this.#trigramBuildTimer = undefined;
		let more: boolean;
		try {
			more = writeWithoutWaiting(this.#db, () => this.#indexTrigramBuildRows());
		} catch (error) {
			const locked = error instanceof Error && "code" in error && String(error.code).startsWith("SQLITE_LOCKED");
			if (isSqliteBusyError(error) || locked) {
				this.#scheduleTrigramBuild(TRIGRAM_BUILD_BUSY_RETRY_MS);
				return;
			}
			logger.warn("HistoryStorage trigram index build stopped", { error: String(error) });
			return;
		}
		if (more) this.#scheduleTrigramBuild(0);
	}

	/**
	 * Indexes the next rows of the build's range, up to {@link TRIGRAM_BUILD_STEP_BYTES} of prompt text, and returns
	 * whether rows remain. The step that finds the range empty ends the build; one that finds the build ended, by
	 * another process, is done. Ids travel as decimal text: a row id is a signed 64-bit integer, which a JS number
	 * rounds past 2^53. The text column is not named `id`, since `ORDER BY id` would then sort by the text.
	 */
	#indexTrigramBuildRows(): boolean {
		if (!this.#hasTable("history_trigram_build")) return false;
		const range = this.#db
			.query<{ next_id: string; end_id: string }, []>(
				"SELECT CAST(next_id AS TEXT) AS next_id, CAST(end_id AS TEXT) AS end_id FROM history_trigram_build",
			)
			.get();
		if (!range) return false;
		const rows = this.#db
			.query<{ row_id: string; bytes: number }, [string, string, number]>(
				"SELECT CAST(id AS TEXT) AS row_id, length(CAST(prompt AS BLOB)) AS bytes FROM history WHERE id > CAST(?1 AS INTEGER) AND id <= CAST(?2 AS INTEGER) ORDER BY id LIMIT ?3",
			)
			.all(range.next_id, range.end_id, TRIGRAM_BUILD_STEP_ROWS);
		if (rows.length === 0) {
			this.#db.run(HISTORY_TRIGRAM_BUILT_DDL);
			return false;
		}
		let last = rows[0].row_id;
		let bytes = rows[0].bytes;
		for (const row of rows.slice(1)) {
			if (bytes + row.bytes > TRIGRAM_BUILD_STEP_BYTES) break;
			bytes += row.bytes;
			last = row.row_id;
		}
		this.#db.run(
			"INSERT INTO history_trigram(rowid, prompt) SELECT id, prompt FROM history WHERE id > CAST(?1 AS INTEGER) AND id <= CAST(?2 AS INTEGER)",
			[range.next_id, last],
		);
		this.#db.run("UPDATE history_trigram_build SET next_id = CAST(?1 AS INTEGER)", [last]);
		return true;
	}

	/** Whether the trigram index holds every stored prompt: current, and its build ended by any process. */
	#trigramBuilt(): boolean {
		return this.#hasTrigger("history_trigram_ad") && !this.#hasTable("history_trigram_build");
	}

	#hasTable(name: string): boolean {
		return this.#db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
	}

	#hasTrigger(name: string): boolean {
		return this.#db.query("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) !== null;
	}

	/**
	 * Opens the process-wide prompt history database. A corrupt store is
	 * quarantined once and the rows it can still decode are copied into the
	 * replacement.
	 */
	static open(dbPath: string = getHistoryDbPath()): HistoryStorage {
		const existing = HistoryStorage.#instance;
		if (existing) return existing;

		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		// Windows cannot move history.db aside while the session index holds it open.
		closeSessionIndex();
		const { result: instance, backupPath } = HistoryStorage.#openRecovering(dbPath, db => {
			const instance = new HistoryStorage(db, dbPath);
			// Exit-only: a keep-alive cleanup leaves the handle valid so the editor can
			// keep submitting prompts; the real exit closes. Register before publishing
			// so a real-exit-in-progress late registration cannot close this instance.
			cancelExitCleanup = postmortem.register("history-storage", () => HistoryStorage.close(), {
				exitOnly: true,
			});
			HistoryStorage.#instance = instance;
			return instance;
		});
		if (backupPath) instance.#salvage(backupPath);
		return instance;
	}

	/**
	 * Opens `dbPath` through the open-time recovery: a damaged store is quarantined and `init` runs
	 * on its replacement. Returns what `init` returned and the quarantined copy, if one was made.
	 */
	static #openRecovering<T>(dbPath: string, init: (db: Database) => T): { result: T; backupPath?: string } {
		let backupPath: string | undefined;
		const result = openSqliteDatabaseSync(dbPath, init, {
			recoverCorruption: true,
			onCorruptionPreserved: preserved => {
				backupPath = preserved;
			},
		});
		return { result, backupPath };
	}

	/** Writes queued prompts, checkpoints and closes the process-wide database, and permits reopening it. */
	static close(): void {
		const instance = HistoryStorage.#instance;
		HistoryStorage.#instance = undefined;
		cancelExitCleanup?.();
		cancelExitCleanup = undefined;
		if (instance) instance.#close();
	}

	#close(): void {
		// The drain handler runs synchronously, so queued prompts are committed
		// before the checkpoint and before their statement is finalized, including
		// in process.on("exit").
		void this.#drain.flush();
		if (!this.#connected) return;
		checkpointWal(this.#db);
		this.#closeConnection();
	}

	/** Finalizes the prepared statements and closes the connection, if one is open. */
	#closeConnection(): void {
		if (!this.#connected) return;
		this.#connected = false;
		clearTimeout(this.#trigramBuildTimer);
		this.#trigramBuildTimer = undefined;
		for (const stmt of this.#scanStmts.values()) stmt.finalize();
		this.#scanStmts.clear();
		for (const stmt of this.#recentStmts.values()) stmt.finalize();
		this.#recentStmts.clear();
		this.#stmts.upsertRow?.finalize();
		this.#stmts.search.finalize();
		this.#stmts.sessionMatches.finalize();
		this.#stmts.row.finalize();
		this.#db.close();
	}

	#insertBatch(rows: QueuedPrompt[]): void {
		const upsertRow = (this.#stmts.upsertRow ??= this.#db.prepare(HISTORY_UPSERT_SQL));
		this.#db.transaction((rows: QueuedPrompt[]) => {
			for (const row of rows) {
				upsertRow.run(row.prompt, row.createdAt, row.cwd ?? null, row.sessionId ?? null);
			}
		})(rows);
	}

	/** Writes one drained batch in a single transaction; failures are logged and reported once per outage. */
	#write(rows: QueuedPrompt[]): void {
		this.#queued = [];
		// Another process quarantined the store and recreated it at the same path (POSIX keeps this
		// handle on the moved-aside file): writing there would lose the batch.
		if (this.#connected) {
			const identity = sqliteFileIdentity(this.#dbPath);
			if (identity !== undefined && this.#identity !== undefined && identity !== this.#identity) {
				this.#closeConnection();
				this.#reopenUnrepaired();
			}
		}
		// A store left without a connection by a failed repair is repaired again, like a damaged one.
		let error = this.#connected ? this.#tryInsertBatch(rows) : undefined;
		if (!this.#connected || isSqliteCorruptionError(error))
			error = this.#reopenRepaired() ?? this.#tryInsertBatch(rows);
		if (error !== undefined) {
			// The batch's transaction rolled back whole; the drain runs this between batches, so the rows head the
			// next batch and keep their order.
			if (isSqliteBusyError(error)) for (const row of rows) void this.#enqueue(row);
			logger.error("HistoryStorage add failed", { error: String(error) });
			if (!this.#writeFailureReported) {
				this.#writeFailureReported = true;
				this.#errorListener?.(error);
			}
			return;
		}
		this.#writeFailureReported = false;
		this.#addListener?.();
	}

	/** The error writing `rows` failed with, or undefined once they are stored. */
	#tryInsertBatch(rows: QueuedPrompt[]): unknown {
		try {
			retryWithoutTrigramTriggers(this.#db, () => this.#insertBatch(rows));
			return undefined;
		} catch (error) {
			return error;
		}
	}

	/**
	 * A write found the store damaged where opening it does not look, such as the
	 * full-text index. Reopens it through the open-time recovery, made to run an
	 * integrity check first: a damaged store is quarantined and its readable rows
	 * are copied into the replacement. Returns the error when the store could not be
	 * repaired; the instance then reopens the store as it is, so recall keeps working.
	 */
	#reopenRepaired(): unknown {
		// Closed first: Windows cannot move history.db aside while this handle holds it.
		this.#closeConnection();
		// Windows cannot move history.db aside while the session index holds it open.
		closeSessionIndex();
		let backupPath: string | undefined;
		try {
			({ backupPath } = HistoryStorage.#openRecovering(this.#dbPath, db => {
				const check = db.query("PRAGMA quick_check(1)").get() as { quick_check: string };
				if (check.quick_check !== "ok") throw corruptStoreError(check.quick_check);
				if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history'").get()) reindexHistory(db);
				// quick_check passes some full-text index damage (a lost averages record) that fails every
				// insert; the indexes are derived from `history`, so rebuild them. The trigram index loses its
				// triggers, so the attach below makes it again and builds it in the background, as an open does;
				// dropping the index itself would need its tokenizer, which this SQLite may lack.
				if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_fts'").get())
					db.run("INSERT INTO history_fts(history_fts) VALUES('rebuild')");
				db.transaction(() => db.run(HISTORY_TRIGRAM_TRIGGERS_DROP_DDL))();
				this.#db = db;
				this.#stmts = this.#attach();
				this.#connected = true;
			}));
		} catch (error) {
			logger.error("HistoryStorage could not reopen the damaged store", { error: String(error) });
			this.#reopenUnrepaired();
			return error;
		}
		if (backupPath) this.#salvage(backupPath);
		return undefined;
	}

	/** Reattaches to the store left in place by a failed repair, as {@link open} would. */
	#reopenUnrepaired(): void {
		try {
			openSqliteDatabaseSync(this.#dbPath, db => {
				this.#db = db;
				this.#stmts = this.#attach();
				this.#connected = true;
			});
		} catch (error) {
			logger.error("HistoryStorage could not reopen the store", { error: String(error) });
		}
	}

	/**
	 * Register a resolver that supplies the current session ID for prompts added
	 * without an explicit `sessionId`. Evaluated synchronously at `add()` time so
	 * each write captures the session active when the prompt was submitted.
	 */
	setSessionResolver(resolver: () => string | undefined): void {
		this.#sessionResolver = resolver;
	}

	/** Register a callback run after each successful write of queued prompts, once their rows are durable. */
	setAddListener(listener: () => void): void {
		this.#addListener = listener;
	}

	/** Register a callback for the first failed write in each outage, reset by a successful write. */
	setErrorListener(listener: (error: unknown) => void): void {
		this.#errorListener = listener;
	}

	/**
	 * Stores a prompt, replaces its provenance with the latest submission, and
	 * bumps its use count on resubmission.
	 * Recall and search see the prompt as soon as `add()` returns, but the write
	 * is queued so the submit keystroke never waits on disk: queued prompts are
	 * written in one transaction {@link HISTORY_FLUSH_DELAY_MS} later, or at once
	 * by {@link flush}, {@link delete}, {@link HistoryStorage.close}, and the
	 * exit-only postmortem hook. Resolves once the write is done. Failures are
	 * logged, not thrown; the error listener is notified once per outage until a
	 * write succeeds. A batch that meets another connection's write lock stays
	 * queued for the next flush.
	 */
	add(prompt: string, cwd?: string, sessionId?: string): Promise<void> {
		const trimmed = normalizePrompt(prompt);
		if (!trimmed) return Promise.resolve();
		const session = sessionId ?? this.#sessionResolver?.();
		const row: QueuedPrompt = {
			prompt: trimmed,
			cwd,
			sessionId: session || undefined,
			createdAt: Math.floor(Date.now() / 1000),
		};
		return this.#enqueue(row);
	}

	#enqueue(row: QueuedPrompt): Promise<void> {
		this.#queued.push(row);
		return this.#drain.push(row, rows => this.#write(rows));
	}

	/** Writes every queued prompt now; resolves once they are persisted or their failure is reported. */
	flush(): Promise<void> {
		return this.#drain.flush();
	}

	/**
	 * Deletes a stored prompt and its search index entry. Queued prompts are
	 * written first, so a queued resubmission cannot re-insert the prompt, and a
	 * provisional id from {@link getRecent} or {@link search} deletes the row its
	 * queued write created.
	 */
	delete(id: number): void {
		void this.#drain.flush();
		// A failed repair leaves no store to delete from; the next write repairs it again.
		if (!this.#connected) {
			logger.warn("HistoryStorage delete skipped: the store is not open", { id });
			return;
		}
		if (id >= 0) {
			retryWithoutTrigramTriggers(this.#db, () => this.#db.query("DELETE FROM history WHERE id = ?").run(id));
			return;
		}
		for (const [prompt, provisional] of this.#provisionalIds) {
			if (provisional !== id) continue;
			retryWithoutTrigramTriggers(this.#db, () =>
				this.#db.query("DELETE FROM history WHERE prompt = ?").run(prompt),
			);
			return;
		}
	}

	/** Returns unique prompts ordered by their most recent submission. */
	getRecent(limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const safeLimit = this.#normalizeLimit(limit);
		if (safeLimit === 0) return [];

		try {
			const queued = this.#queuedEntries();
			// Each queued prompt can displace its own stored row, so read that many more.
			const rows = this.#recent(filter, safeLimit + queued.length);
			return this.#withQueued(queued, rows, filter, safeLimit);
		} catch (error) {
			logger.error("HistoryStorage getRecent failed", { error: String(error) });
			return [];
		}
	}

	/**
	 * Finds unique prompts matching every whitespace-delimited query term, newest
	 * first: each term as a literal substring (so "mit" finds "commit"), or every
	 * term as a word prefix in the full-text index (which folds case and accents).
	 */
	search(query: string, limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const steps = this.searchSteps(query, limit, filter);
		for (;;) {
			const step = steps.next();
			if (step.done) return step.value;
		}
	}

	/**
	 * {@link search} in steps, for a caller that keeps its event loop responsive
	 * while a scan reads a large history: each `next()` reads about
	 * {@link SCAN_BEAT} stored prompts or fetches one matching row, and the last
	 * returns the result. `return()` abandons the scan; so does starting another,
	 * whose statement it shares.
	 */
	*searchSteps(query: string, limit: number, filter: HistoryFilter = {}): Generator<void, HistoryEntry[], void> {
		const safeLimit = this.#normalizeLimit(limit);
		if (safeLimit === 0) return [];

		const terms = this.#terms(query);
		// Both drop the terms without a letter or digit.
		const words = wordQuery(query);
		if (terms.length === 0 || !words) return [];
		const queued = this.#queuedEntries().filter(entry => promptMatchesTerms(entry.prompt, terms, words));
		// Each matching queued prompt can displace its own stored row, so read that many more.
		const ids = yield* this.#scanMatches(terms, words, safeLimit + queued.length, filter);
		// The scan read only ids: whole prompts (some megabytes) are fetched for the winners alone.
		const rows: HistoryRow[] = [];
		try {
			for (const id of ids) {
				yield;
				const row = this.#stmts.row.get(id);
				if (row) rows.push(row);
			}
		} catch (error) {
			logger.error("HistoryStorage search row fetch failed", { error: String(error) });
		}
		return this.#withQueued(queued, rows, filter, safeLimit);
	}

	/**
	 * Ids of the newest `limit` stored prompts matching every term as a substring
	 * or `words` in the full-text index, newest first. Once the trigram index is
	 * built, the substring terms are tested only on the rows it finds for the
	 * terms of {@link TRIGRAM_MIN_TERM_CHARS} or more characters. A failed query
	 * of an index (a damaged one) leaves the scans without it.
	 */
	*#scanMatches(
		terms: string[],
		words: WordQuery,
		limit: number,
		filter: HistoryFilter,
	): Generator<void, number[], void> {
		const trigram = trigramQuery(terms);
		if (trigram !== undefined) {
			try {
				if (this.#trigramBuilt()) {
					const { stmt, params } = this.#scanStmt(true, terms, words, filter, trigram);
					return yield* scanIds(stmt, params, limit);
				}
			} catch (error) {
				logger.debug("HistoryStorage trigram scan failed", { error: String(error) });
			}
		}
		try {
			const { stmt, params } = this.#scanStmt(true, terms, words, filter);
			return yield* scanIds(stmt, params, limit);
		} catch (error) {
			logger.debug("HistoryStorage full-text scan failed", { error: String(error) });
		}
		try {
			const { stmt, params } = this.#scanStmt(false, terms, words, filter);
			return yield* scanIds(stmt, params, limit);
		} catch (error) {
			logger.error("HistoryStorage substring scan failed", { error: String(error) });
			return [];
		}
	}

	/**
	 * Finds unique prompts holding every query term as words ({@link WordQuery}),
	 * newest first. Unlike {@link search} it never matches inside a word ("mit"
	 * misses "commit"), so the full-text index answers it alone instead of a
	 * scan over every stored prompt.
	 */
	searchWords(words: WordQuery, limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const safeLimit = this.#normalizeLimit(limit);
		if (safeLimit === 0) return [];
		const queued = this.#queuedEntries().filter(entry => words.test(entry.prompt));
		// Each matching queued prompt can displace its own stored row, so read that many more.
		const rows = this.#ftsRows(words, safeLimit + queued.length, filter);
		return this.#withQueued(queued, rows, filter, safeLimit);
	}

	/** Stored rows matching `words` in the full-text index, newest first; a failed query yields none. */
	#ftsRows(words: WordQuery, limit: number, filter: HistoryFilter): HistoryRow[] {
		try {
			return this.#stmts.search.all(words.match, ...historyFilterParams(filter), limit) as HistoryRow[];
		} catch (error) {
			logger.debug("HistoryStorage FTS query failed", { error: String(error) });
			return [];
		}
	}

	/**
	 * Queued prompts as recall lists them once written: one entry per prompt,
	 * newest submission first, with its latest provenance and its stored use
	 * count plus the queued submissions. A prompt without a stored row gets a
	 * negative provisional id that {@link delete} accepts.
	 */
	#queuedEntries(): HistoryEntry[] {
		const entries = new Map<string, HistoryEntry>();
		for (let index = this.#queued.length - 1; index >= 0; index--) {
			const row = this.#queued[index];
			const entry = entries.get(row.prompt);
			if (entry) {
				entry.useCount++;
				continue;
			}
			const stored = this.#storedRow(row.prompt);
			entries.set(row.prompt, {
				id: stored?.id ?? this.#provisionalId(row.prompt),
				prompt: row.prompt,
				created_at: row.createdAt,
				cwd: row.cwd,
				sessionId: row.sessionId,
				useCount: (stored?.use_count ?? 0) + 1,
			});
		}
		return [...entries.values()];
	}

	/** Id and use count of the readable stored row for `prompt`, which the queued upsert will update in place. */
	#storedRow(prompt: string): { id: number; use_count: number } | null {
		try {
			return this.#db
				.query<{ id: number; use_count: number }, [string]>(
					"SELECT id, use_count FROM history WHERE prompt = ?1 AND typeof(use_count) = 'integer'",
				)
				.get(prompt);
		} catch (error) {
			logger.debug("HistoryStorage stored-row lookup failed", { error: String(error) });
			return null;
		}
	}

	#provisionalId(prompt: string): number {
		let id = this.#provisionalIds.get(prompt);
		if (id === undefined) {
			id = -(this.#provisionalIds.size + 1);
			this.#provisionalIds.set(prompt, id);
		}
		return id;
	}

	/**
	 * Stored `rows` (newest first) with the `queued` entries merged in as their
	 * write will leave them: a queued prompt replaces its stored row, which drops
	 * out even when the queued provenance no longer matches `filter`.
	 */
	#withQueued(queued: HistoryEntry[], rows: HistoryRow[], filter: HistoryFilter, limit: number): HistoryEntry[] {
		if (queued.length === 0) return rows.slice(0, limit).map(row => this.#toEntry(row));
		const queuedPrompts = new Set<string>();
		const entries: HistoryEntry[] = [];
		for (const entry of queued) {
			queuedPrompts.add(entry.prompt);
			// The JS form of historyFilterClause: an omitted field matches every prompt.
			if (
				(filter.cwd === undefined || entry.cwd === filter.cwd) &&
				(filter.sessionId === undefined || entry.sessionId === filter.sessionId) &&
				inWindow(entry.created_at * 1000, filter.window)
			) {
				entries.push(entry);
			}
		}
		for (const row of rows) {
			if (!queuedPrompts.has(row.prompt)) entries.push(this.#toEntry(row));
		}
		// Stable sort: within one second, queued submissions stay ahead of stored rows.
		return entries.sort((a, b) => b.created_at - a.created_at).slice(0, limit);
	}

	/**
	 * The newest distinct sessions with a prompt holding every query term as words.
	 * Uses the FTS5 prefix index (never {@link search}'s infix scan), optionally
	 * limited to `sessionIds` so folder-scoped pickers never read prompts from
	 * other projects, then fetches only the winning rows by primary key.
	 */
	matchingSessionExcerpts(query: string, limit = 500, sessionIds?: ReadonlySet<string>): Map<string, string> {
		const excerpts = new Map<string, string>();
		const safeLimit = this.#normalizeLimit(limit);
		if (!safeLimit || sessionIds?.size === 0) return excerpts;
		const words = wordQuery(query);
		if (!words) return excerpts;

		const queued = this.#queued.length
			? this.#queuedEntries()
					.filter(
						entry =>
							(!sessionIds || (entry.sessionId !== undefined && sessionIds.has(entry.sessionId))) &&
							words.test(entry.prompt),
					)
					.sort((a, b) => b.created_at - a.created_at)
			: [];
		const overridden = queued.length ? new Set(queued.map(entry => entry.id)) : undefined;
		// A queued passage or the rowid of the newest matching stored prompt, in rank order.
		const winners = new Map<string, number | string>();
		const stored: number[] = [];
		let next = 0;
		// Equal timestamps favor pending submissions, in reverse submission order.
		const takeQueuedSince = (since: number) => {
			while (next < queued.length && queued[next].created_at >= since && winners.size < safeLimit) {
				const { sessionId, prompt } = queued[next++];
				if (sessionId && !winners.has(sessionId)) winners.set(sessionId, matchingExcerpt(prompt, words));
			}
		};
		try {
			for (const row of this.#stmts.sessionMatches.iterate(words.match)) {
				takeQueuedSince(row.created_at);
				if (
					winners.size < safeLimit &&
					(!sessionIds || sessionIds.has(row.session_id)) &&
					!overridden?.has(row.id) &&
					!winners.has(row.session_id)
				) {
					winners.set(row.session_id, row.id);
					stored.push(row.id);
				}
				if (winners.size === safeLimit) break;
			}
		} catch (error) {
			logger.debug("HistoryStorage matching session lookup failed", { error: String(error) });
		}
		takeQueuedSince(-Infinity);
		const snippets = new Map<number, string>();
		if (stored.length) {
			try {
				// Look up winning rows by primary key; FTS5 `snippet()` with a subquery
				// `rowid IN (...)` cannot seek and rescans/retokenizes every FTS match.
				const stmt = this.#db.query<{ id: number; prompt: string }, [string]>(
					"SELECT id, prompt FROM history WHERE id IN (SELECT value FROM json_each(?1))",
				);
				for (const row of stmt.iterate(JSON.stringify(stored))) {
					snippets.set(row.id, matchingExcerpt(row.prompt, words));
				}
			} catch (error) {
				logger.debug("HistoryStorage matching passage lookup failed", { error: String(error) });
			}
		}
		for (const [sessionId, winner] of winners) {
			const text = typeof winner === "string" ? winner : snippets.get(winner);
			if (text !== undefined) excerpts.set(sessionId, text);
		}
		return excerpts;
	}

	#historySchemaHasColumn(column: string): boolean {
		const columns = this.#db.query("PRAGMA table_info(history)").all() as Array<{ name: string }>;
		return columns.some(col => col.name === column);
	}

	/** Adds `column` to `history` when absent; `definition` must carry a default so existing rows stay valid. */
	#ensureColumn(column: string, definition: string): void {
		if (this.#historySchemaHasColumn(column)) return;
		this.#db.run(`ALTER TABLE history ADD COLUMN ${column} ${definition}`);
	}

	/**
	 * One-time dump-and-rebuild pass, gated by `PRAGMA user_version` (owned by
	 * this pass — nothing else versions history.db). Dumps every row, folds each
	 * prompt through {@link normalizePrompt} in JS, keeps the most recent
	 * submission per normalized prompt (the upsert's "latest wins" rule) with
	 * the use counts of every collapsed row summed, and recreates the table from
	 * {@link HISTORY_TABLE_DDL}. Subsumes every legacy shape at once — unixepoch
	 * defaults, missing session_id, non-unique prompt, per-line trailing
	 * padding — without per-shape SQL migrations. It drops the trigram index,
	 * which the open makes again; returns whether it ran so the caller can
	 * rebuild the FTS index.
	 */
	#rebuildHistory(): boolean {
		const versionRow = this.#db.query("PRAGMA user_version").get() as { user_version: number };
		if (versionRow.user_version >= HISTORY_DATA_VERSION) return false;
		let rows: HistoryRow[];
		try {
			const sessionIdSelection = this.#historySchemaHasColumn("session_id") ? "session_id" : "NULL AS session_id";
			rows = this.#db
				.query(
					`SELECT id, prompt, created_at, cwd, ${sessionIdSelection}, use_count FROM history WHERE typeof(prompt) = 'text'`,
				)
				.all() as HistoryRow[];
		} catch (error) {
			logger.error("HistoryStorage rebuild dump failed", { error: String(error) });
			return false;
		}
		const winners = new Map<string, HistoryRow>();
		for (const row of rows) {
			const prompt = normalizePrompt(row.prompt);
			if (!prompt) continue;
			const incumbent = winners.get(prompt);
			if (!incumbent) {
				winners.set(prompt, { ...row, prompt });
				continue;
			}
			// Most recent submission wins, matching the upsert's "latest provenance" rule;
			// every collapsed row still counts as a submission.
			const useCount = incumbent.use_count + row.use_count;
			const rowWins =
				row.created_at > incumbent.created_at || (row.created_at === incumbent.created_at && row.id > incumbent.id);
			winners.set(prompt, rowWins ? { ...row, prompt, use_count: useCount } : { ...incumbent, use_count: useCount });
		}
		this.#db.transaction(() => {
			this.#db.run("DROP INDEX IF EXISTS idx_history_created_at");
			this.#db.run("DROP TRIGGER IF EXISTS history_ai");
			this.#db.run("DROP TABLE IF EXISTS history_fts");
			this.#db.run(HISTORY_TRIGRAM_DROP_DDL);
			this.#db.run("DROP TABLE history");
			this.#db.run(HISTORY_TABLE_DDL);
			const insert = this.#db.query(
				"INSERT INTO history (id, prompt, created_at, cwd, session_id, use_count) VALUES (?, ?, ?, ?, ?, ?)",
			);
			for (const row of winners.values()) {
				insert.run(row.id, row.prompt, row.created_at, row.cwd, row.session_id, row.use_count);
			}
			this.#db.run(`PRAGMA user_version = ${HISTORY_DATA_VERSION}`);
		})();
		if (winners.size < rows.length) {
			logger.debug("HistoryStorage collapsed rows during rebuild", { before: rows.length, after: winners.size });
		}
		return true;
	}

	/**
	 * Recall reads the newest window first, so foreign rows there are what crash
	 * the editor. When the window holds any and `quick_check` confirms damage,
	 * failing with SQLITE_CORRUPT hands the store to quarantine and salvage.
	 * A clean check means only odd but intact values, which reads filter.
	 */
	#assertRecentWindowReadable(): void {
		const window = this.#db
			.query(
				`SELECT count(*) AS foreign_rows FROM (SELECT prompt, created_at, use_count FROM history ORDER BY created_at DESC, id DESC LIMIT ${RECENT_WINDOW}) WHERE NOT (${readableRowClause("")})`,
			)
			.get() as { foreign_rows: number };
		if (window.foreign_rows === 0) return;
		const check = this.#db.query("PRAGMA quick_check(1)").get() as { quick_check: string };
		if (check.quick_check === "ok") return;
		throw corruptStoreError(check.quick_check);
	}

	/**
	 * Copies every prompt, session title, recap, and prediction the quarantined store at
	 * `backupPath` can still decode into this replacement. Runs once per
	 * quarantine; a peer that wrote to the replacement first keeps its rows, and
	 * a prompt both hold merges like a resubmission. Best-effort: the backup
	 * stays on disk whatever happens here.
	 */
	#salvage(backupPath: string): void {
		let source: Database | undefined;
		try {
			source = new Database(backupPath, { readonly: true });
			const prompts = readSalvageableRows<Record<keyof HistoryRow, unknown>>(
				source,
				"history",
				"id, prompt, created_at, cwd, session_id, use_count",
			).filter(
				row =>
					Number.isSafeInteger(row.id) &&
					typeof row.prompt === "string" &&
					row.prompt.trim() !== "" &&
					Number.isSafeInteger(row.created_at) &&
					Number.isSafeInteger(row.use_count),
			);
			let sequence: number | undefined;
			try {
				sequence = source
					.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'history'")
					.get()?.seq;
			} catch {}
			const target = this.#db;
			const counts = target.transaction(() => {
				using insert = target.prepare(`
INSERT INTO history (id, prompt, created_at, cwd, session_id, use_count)
VALUES (CASE WHEN EXISTS (SELECT 1 FROM history WHERE id = ?1) THEN NULL ELSE ?1 END, ?2, ?3, ?4, ?5, ?6)
ON CONFLICT(prompt) DO UPDATE SET
	use_count = history.use_count + excluded.use_count,
	created_at = max(history.created_at, excluded.created_at),
	cwd = iif(excluded.created_at > history.created_at, excluded.cwd, history.cwd),
	session_id = iif(excluded.created_at > history.created_at, excluded.session_id, history.session_id)
				`);
				for (const row of prompts) {
					insert.run(
						row.id as number,
						row.prompt as string,
						row.created_at as number,
						typeof row.cwd === "string" ? row.cwd : null,
						typeof row.session_id === "string" ? row.session_id : null,
						row.use_count as number,
					);
				}
				// Keep ids above every id the damaged store handed out: the prediction
				// daemon's cursor reads `id > cursor` and would skip lower new ids.
				if (Number.isSafeInteger(sequence)) {
					target.run("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'history'", [sequence as number]);
				}
				return { prompts: prompts.length, ...salvageSessionIndex(source as Database, target) };
			})();
			logger.warn("Salvaged readable rows from a damaged history database", { backupPath, ...counts });
		} catch (error) {
			logger.error("HistoryStorage salvage failed; the damaged store is preserved", {
				backupPath,
				error: String(error),
			});
		} finally {
			source?.close();
		}
	}

	#normalizeLimit(limit: number): number {
		if (!Number.isFinite(limit)) return 0;
		const clamped = Math.max(0, Math.floor(limit));
		return Math.min(clamped, 1000);
	}

	/**
	 * Whitespace-delimited query terms, lowercased for stable substring matching.
	 * A term without a letter or digit matches nothing and is dropped.
	 */
	#terms(query: string): string[] {
		return query
			.toLowerCase()
			.split(/\s+/u)
			.filter(term => /[\p{L}\p{N}]/u.test(term));
	}

	/**
	 * The newest-first scan of {@link #scanMatches} and its bindings: a match on
	 * every term as a substring or, with `fts`, on `words` in the full-text index.
	 * It returns the matches and the {@link SCAN_BEAT} beats, never whole prompts;
	 * the full-text matches are materialized once, on the first prompt no
	 * substring term finds. With `trigram`, a MATCH query of the trigram index,
	 * it tests the substring terms only on the rows that index finds, and
	 * returns only those, the full-text matches and the beats, unless the index is
	 * not current or its build is pending when the scan reads: then it tests every
	 * row it reads. A scan filtered by project or session walks that column's
	 * index.
	 */
	#scanStmt(
		fts: boolean,
		terms: string[],
		words: WordQuery,
		filter: HistoryFilter,
		trigram?: string,
	): { stmt: Statement<ScanRow, SQLQueryBindings[]>; params: SQLQueryBindings[] } {
		const params: SQLQueryBindings[] = fts ? [words.match] : [];
		const likes = terms
			.map(term => {
				params.push(`%${escapeLikePattern(term)}%`);
				return `prompt LIKE ?${params.length} ESCAPE '\\' COLLATE NOCASE`;
			})
			.join(" AND ");
		const hit = fts ? `((${likes}) OR id IN fts)` : `(${likes})`;
		let read = hit;
		if (trigram !== undefined) {
			params.push(trigram);
			// A prompt holding a term holds each of its trigrams, so no row the trigram index leaves out holds every term.
			// Whether the index is current and built is looked at again in the scan's own snapshot: another process
			// can make it again (a repair does) after #trigramBuilt() looked, and it then lacks the rows not yet built.
			read = `(EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'history_trigram_build') OR NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'history_trigram_ad') OR id IN (SELECT rowid FROM history_trigram WHERE history_trigram MATCH ?${params.length})${fts ? " OR id IN fts" : ""})`;
		}
		const filtered = historyFilterConditions(filter, params.length + 1);
		params.push(...filtered.params);
		const where = [readableRowClause(""), ...filtered.conditions].join(" AND ");
		const matches = fts
			? "WITH fts(id) AS MATERIALIZED (SELECT rowid FROM history_fts WHERE history_fts MATCH ?1) "
			: "";
		const sql = `${matches}SELECT id, ${hit} AS hit FROM history WHERE ${where} AND (${read} OR id % ${SCAN_BEAT} = 0) ORDER BY created_at DESC, id DESC`;
		let stmt = this.#scanStmts.get(sql);
		if (!stmt) {
			stmt = this.#db.prepare<ScanRow, SQLQueryBindings[]>(sql);
			this.#scanStmts.set(sql, stmt);
		}
		return { stmt, params };
	}

	/** The newest `limit` readable stored prompts `filter` admits, newest first. */
	#recent(filter: HistoryFilter, limit: number): HistoryRow[] {
		const { conditions, params } = historyFilterConditions(filter, 1);
		const where = [readableRowClause(""), ...conditions].join(" AND ");
		const sql = `SELECT id, prompt, created_at, cwd, session_id, use_count FROM history WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?${params.length + 1}`;
		let stmt = this.#recentStmts.get(sql);
		if (!stmt) {
			stmt = this.#db.prepare<HistoryRow, SQLQueryBindings[]>(sql);
			this.#recentStmts.set(sql, stmt);
		}
		return stmt.all(...params, limit);
	}

	#toEntry(row: HistoryRow): HistoryEntry {
		return {
			id: row.id,
			prompt: row.prompt,
			created_at: row.created_at,
			cwd: row.cwd ?? undefined,
			sessionId: row.session_id ?? undefined,
			useCount: row.use_count,
		};
	}
}

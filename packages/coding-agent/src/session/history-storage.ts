import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	AsyncDrain,
	checkpointWal,
	getHistoryDbPath,
	isSqliteCorruptionError,
	logger,
	openSqliteDatabaseSync,
	postmortem,
	readSalvageableRows,
	removeSqliteStoreCopy,
	type SqliteFileIdentity,
	snapshotSqliteStore,
	sqliteFileIdentity,
	withFileLockSync,
} from "@oh-my-pi/pi-utils";
import { lostRows, type RowSelection } from "./history-snapshot";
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

/** A copy of the damaged store made before its log was checkpointed. */
interface StoreSnapshot {
	path: string;
	/** The file that was copied. */
	identity: SqliteFileIdentity;
	/** Rows the damaged store can no longer read, so nothing can delete them from it either; undefined when unknown. */
	lost?: RowSelection;
}

/** Statements prepared on one connection; replaced together when the store is repaired. */
interface HistoryStatements {
	upsertRow: Statement;
	recent: Statement;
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
	/** Whether the store was found damaged and is not repaired yet. */
	#damaged = false;
	/** Kept until its lost rows are salvaged or the store turns out to need none. */
	#snapshot: StoreSnapshot | undefined;
	/** The file `#db` was opened on; another process's quarantine replaces the file behind `#dbPath`. */
	#identity: SqliteFileIdentity = undefined;

	// Prepared statements, made by #attach for each connection
	#stmts: HistoryStatements;
	// Search scans by whether they query the full-text index and by term count ({@link #scanStmt}).
	#scanStmts = new Map<string, Statement<ScanRow, SQLQueryBindings[]>>();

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
		const recent = this.#db.prepare(
			`SELECT id, prompt, created_at, cwd, session_id, use_count FROM history WHERE ${readableRowClause("")} AND ${historyFilterClause("", 1)} ORDER BY created_at DESC, id DESC LIMIT ?${HISTORY_FILTER_PARAMS + 1}`,
		);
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
		const upsertRow = this.#db.prepare(`
INSERT INTO history (prompt, created_at, cwd, session_id)
VALUES (?, ?, ?, ?)
ON CONFLICT(prompt) DO UPDATE SET
	created_at = excluded.created_at,
	cwd = excluded.cwd,
	session_id = excluded.session_id,
	use_count = history.use_count + 1
		`);
		const row = this.#db.prepare<HistoryRow, [number]>(
			`SELECT id, prompt, created_at, cwd, session_id, use_count FROM history WHERE id = ?1 AND ${readableRowClause("")}`,
		);
		return { upsertRow, recent, search, sessionMatches, row };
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
		// If the store still cannot be copied, the checkpoint below keeps the prompts in its log.
		if (this.#damaged) this.#reopenRepaired();
		if (!this.#connected) return;
		checkpointWal(this.#db);
		this.#closeConnection();
	}

	/** Finalizes the prepared statements and closes the connection, if one is open; `writeLog` checkpoints the log first. */
	#closeConnection(writeLog = false): void {
		if (!this.#connected) return;
		this.#connected = false;
		for (const stmt of this.#scanStmts.values()) stmt.finalize();
		this.#scanStmts.clear();
		this.#stmts.upsertRow.finalize();
		this.#stmts.recent.finalize();
		this.#stmts.search.finalize();
		this.#stmts.sessionMatches.finalize();
		this.#stmts.row.finalize();
		if (writeLog) {
			try {
				// Closing alone checkpoints only when no other process has the store open.
				this.#db.run("PRAGMA wal_checkpoint(TRUNCATE)");
			} catch (error) {
				logger.warn("HistoryStorage could not checkpoint the damaged store", { error: String(error) });
			}
		}
		this.#db.close();
	}

	#insertBatch(rows: QueuedPrompt[]): void {
		this.#db.transaction((rows: QueuedPrompt[]) => {
			for (const row of rows) {
				this.#stmts.upsertRow.run(row.prompt, row.createdAt, row.cwd ?? null, row.sessionId ?? null);
			}
		})(rows);
	}

	/** Writes one drained batch in a single transaction; failures are logged and reported once per outage. */
	#write(rows: QueuedPrompt[]): void {
		this.#queued = [];
		// Another process quarantined the store and recreated it at the same path (POSIX keeps this
		// handle on the moved-aside file): writing there would lose the batch.
		if (this.#connected && this.#replacedByPeer()) {
			this.#closeConnection();
			this.#reopenUnrepaired();
			if (this.#connected) this.#settleRepair();
		}
		// A store left without a connection by a failed repair is repaired again, like a damaged one.
		let error = this.#connected ? this.#tryInsertBatch(rows) : undefined;
		if (!this.#connected || isSqliteCorruptionError(error))
			error = this.#reopenRepaired() ?? this.#tryInsertBatch(rows);
		if (error !== undefined) {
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
			this.#insertBatch(rows);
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
	 * repaired; the instance then stays on the store as it is, so recall keeps working.
	 */
	#reopenRepaired(): unknown {
		this.#damaged = true;
		// Windows cannot move history.db aside while the session index holds it open.
		closeSessionIndex();
		if (this.#connected) {
			try {
				// The lock every quarantine takes: no other process may move the store aside, or write its log
				// into history.db, between the copy and the checkpoint.
				withFileLockSync(`${this.#dbPath}.recovery`, () => this.#detachDamaged());
			} catch (error) {
				logger.error("HistoryStorage could not copy the damaged store", { error: String(error) });
				return error;
			}
		}
		let backupPath: string | undefined;
		try {
			({ backupPath } = HistoryStorage.#openRecovering(this.#dbPath, db => {
				const check = db.query("PRAGMA quick_check(1)").get() as { quick_check: string };
				if (check.quick_check !== "ok") throw corruptStoreError(check.quick_check);
				if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history'").get()) reindexHistory(db);
				// quick_check passes some full-text index damage (a lost averages record) that fails every
				// insert; the index is derived from `history`, so rebuild it.
				if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_fts'").get())
					db.run("INSERT INTO history_fts(history_fts) VALUES('rebuild')");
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
		this.#settleRepair();
		return undefined;
	}

	/** Whether another process quarantined the store and `#dbPath` no longer leads to the file `#db` has open. */
	#replacedByPeer(): boolean {
		const identity = sqliteFileIdentity(this.#dbPath);
		return identity !== undefined && this.#identity !== undefined && identity !== this.#identity;
	}

	/** Closes the damaged store with its whole log in history.db, after copying it as it was found. */
	#detachDamaged(): void {
		if (this.#replacedByPeer()) {
			this.#closeConnection();
			return;
		}
		// Only the open connections can read the log past a damaged frame: a new one stops there. So the
		// whole log goes into history.db before they close. That can put a damaged page over a good one,
		// and such a page can still decode, as rows of another table, so the store is always copied first.
		if (!this.#snapshot && fs.statSync(`${this.#dbPath}-wal`, { throwIfNoEntry: false })?.size) {
			const { backupPath } = snapshotSqliteStore(this.#dbPath);
			this.#snapshot = { path: backupPath, identity: this.#identity };
		}
		// Read now, through the log index this connection keeps alive: another process can replace the
		// store as soon as the lock is released. A new connection, as `#db` can have good pages cached.
		if (this.#snapshot) this.#snapshot.lost = lostRows(this.#snapshot.path, this.#dbPath) ?? this.#snapshot.lost;
		// Windows cannot move history.db aside while this handle holds it.
		this.#closeConnection(true);
	}

	/** Ends a repair: the store now open gets the lost rows back, and one repaired in place needs no copy after that. */
	#settleRepair(): void {
		this.#damaged = false;
		const snapshot = this.#snapshot;
		this.#snapshot = undefined;
		if (!snapshot?.lost) return;
		const nothingLost = [...snapshot.lost.values()].every(ids => ids.size === 0);
		const restored = nothingLost || this.#salvage(snapshot.path, snapshot.lost);
		if (restored && snapshot.identity !== undefined && snapshot.identity === this.#identity)
			removeSqliteStoreCopy(snapshot.path);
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
	 * write succeeds.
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
		try {
			this.#deleteRow(id);
		} catch (error) {
			if (!isSqliteCorruptionError(error)) throw error;
			// The repaired store can hold another prompt under this id, so delete by prompt.
			const prompt = id >= 0 ? this.#readablePrompt(id) : undefined;
			const unrepaired = this.#reopenRepaired();
			if (unrepaired === undefined && prompt !== undefined) this.#deletePrompt(prompt);
			else if (unrepaired === undefined && id < 0) this.#deleteRow(id);
			else
				logger.warn("HistoryStorage delete skipped: the store is damaged", {
					id,
					error: String(unrepaired ?? error),
				});
		}
	}

	#deleteRow(id: number): void {
		if (id >= 0) {
			this.#db.query("DELETE FROM history WHERE id = ?").run(id);
			return;
		}
		for (const [prompt, provisional] of this.#provisionalIds) {
			if (provisional !== id) continue;
			this.#deletePrompt(prompt);
			return;
		}
	}

	#deletePrompt(prompt: string): void {
		this.#db.query("DELETE FROM history WHERE prompt = ?").run(prompt);
	}

	/** The prompt of row `id` in a damaged store, from the unique index or else the row: either can be damaged. */
	#readablePrompt(id: number): string | undefined {
		for (const source of ["INDEXED BY sqlite_autoindex_history_1 WHERE +id", "NOT INDEXED WHERE id"]) {
			try {
				const row = this.#db
					.query<{ prompt: string }, [number]>(
						`SELECT prompt FROM history ${source} = ? AND typeof(prompt) = 'text'`,
					)
					.get(id);
				if (row) return row.prompt;
			} catch (error) {
				if (!isSqliteCorruptionError(error)) throw error;
			}
		}
		return undefined;
	}

	/** Returns unique prompts ordered by their most recent submission. */
	getRecent(limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const safeLimit = this.#normalizeLimit(limit);
		if (safeLimit === 0) return [];

		try {
			const queued = this.#queuedEntries();
			// Each queued prompt can displace its own stored row, so read that many more.
			const rows = this.#stmts.recent.all(...historyFilterParams(filter), safeLimit + queued.length) as HistoryRow[];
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
	 * or `words` in the full-text index, newest first. A failed full-text query
	 * (a damaged index) leaves the substring scan alone.
	 */
	*#scanMatches(
		terms: string[],
		words: WordQuery,
		limit: number,
		filter: HistoryFilter,
	): Generator<void, number[], void> {
		const likes = terms.map(term => `%${escapeLikePattern(term)}%`);
		const filterParams = historyFilterParams(filter);
		try {
			return yield* scanIds(this.#scanStmt(terms.length, true), [words.match, ...likes, ...filterParams], limit);
		} catch (error) {
			logger.debug("HistoryStorage full-text scan failed", { error: String(error) });
		}
		try {
			return yield* scanIds(this.#scanStmt(terms.length, false), [...likes, ...filterParams], limit);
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
	 * padding — without per-shape SQL migrations. Returns whether it ran so the
	 * caller can rebuild the FTS index.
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
	 *
	 * With `only`, `backupPath` is an older copy of a store already salvaged into this one. It supplies
	 * just those rows, and what this store holds wins over them. Returns whether the copying succeeded.
	 */
	#salvage(backupPath: string, only?: RowSelection): boolean {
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
					Number.isSafeInteger(row.use_count) &&
					(!only || only.get("history")?.has(row.id as number)),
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
ON CONFLICT(prompt) DO ${
					only
						? "NOTHING"
						: `UPDATE SET
	use_count = history.use_count + excluded.use_count,
	created_at = max(history.created_at, excluded.created_at),
	cwd = iif(excluded.created_at > history.created_at, excluded.cwd, history.cwd),
	session_id = iif(excluded.created_at > history.created_at, excluded.session_id, history.session_id)`
				}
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
				return { prompts: prompts.length, ...salvageSessionIndex(source as Database, target, only) };
			})();
			logger.warn("Salvaged readable rows from a damaged history database", { backupPath, ...counts });
			return true;
		} catch (error) {
			logger.error("HistoryStorage salvage failed; the damaged store is preserved", {
				backupPath,
				error: String(error),
			});
			return false;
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
	 * The newest-first scan of {@link #scanMatches}: `termCount` substring terms
	 * from `?1` (`?2` with `fts`, whose `?1` is the full-text query), then the
	 * {@link historyFilterClause} parameters. It returns the matches and the
	 * {@link SCAN_BEAT} beats, never whole prompts; the full-text matches are
	 * materialized once, on the first prompt no substring term finds.
	 */
	#scanStmt(termCount: number, fts: boolean): Statement<ScanRow, SQLQueryBindings[]> {
		const key = `${fts ? "fts" : "like"}:${termCount}`;
		let stmt = this.#scanStmts.get(key);
		if (stmt) return stmt;
		const first = fts ? 2 : 1;
		const likes = Array.from(
			{ length: termCount },
			(_, index) => `prompt LIKE ?${first + index} ESCAPE '\\' COLLATE NOCASE`,
		).join(" AND ");
		const hit = fts ? `((${likes}) OR id IN fts)` : `(${likes})`;
		const matches = fts
			? "WITH fts(id) AS MATERIALIZED (SELECT rowid FROM history_fts WHERE history_fts MATCH ?1) "
			: "";
		stmt = this.#db.prepare<ScanRow, SQLQueryBindings[]>(
			`${matches}SELECT id, ${hit} AS hit FROM history WHERE ${readableRowClause("")} AND ${historyFilterClause("", first + termCount)} AND (${hit} OR id % ${SCAN_BEAT} = 0) ORDER BY created_at DESC, id DESC`,
		);
		this.#scanStmts.set(key, stmt);
		return stmt;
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

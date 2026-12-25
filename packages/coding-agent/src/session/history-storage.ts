import { constants, Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	AsyncDrain,
	checkpointWal,
	getDbBusyTimeoutMs,
	getHistoryDbPath,
	isSqliteCorruptionError,
	logger,
	openSqliteDatabaseSync,
	postmortem,
	readSalvageableRows,
	type SqliteFileIdentity,
	sqliteFileIdentity,
} from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { HISTORY_INSERT_WORKER_ARG } from "../cli/worker-selectors";
import { type InsertReply, type InsertRequest, InsertState, insertPrompts, type QueuedPrompt } from "./history-insert";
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

/** Prompts drained together: one transaction. */
interface PromptBatch {
	readonly rows: QueuedPrompt[];
	/** The batch's {@link InsertState}, then the use count announced for each row (0 before). */
	readonly cell: Int32Array;
	readonly done: PromiseWithResolvers<void>;
	/** Already sent again once, because another process had replaced the store. */
	resent?: true;
}

/** What the queued writes will leave of one prompt. */
interface QueuedChange {
	readonly prompt: string;
	/** The row stored now, which the change replaces or removes. */
	readonly storedId: number | undefined;
	/** The prompt as recall lists it once written; undefined for a deleted one. */
	readonly entry: HistoryEntry | undefined;
}

/**
 * Delay before submitted prompts are written. The write is a disk-bound
 * transaction; deferring it past the submit keystroke lets the frame answering
 * Enter paint first and coalesces prompts submitted in quick succession.
 * {@link HistoryStorage.close} and the exit-only postmortem hook flush the
 * queue, so only a hard kill before the write is done loses a prompt.
 */
const HISTORY_FLUSH_DELAY_MS = 100;
/** How long {@link HistoryStorage.close} waits for prompts a slow disk holds up. */
const CLOSE_TIMEOUT_MS = 3_000;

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

/** Every prompt of the damaged store `db` that can still be read. */
function readablePrompts(db: Database): HistoryRow[] {
	return readSalvageableRows<Record<keyof HistoryRow, unknown>>(
		db,
		"history",
		"id, prompt, created_at, cwd, session_id, use_count",
	)
		.filter(
			(row): row is typeof row & Pick<HistoryRow, "id" | "prompt" | "created_at" | "use_count"> =>
				Number.isSafeInteger(row.id) &&
				typeof row.prompt === "string" &&
				row.prompt.trim() !== "" &&
				Number.isSafeInteger(row.created_at) &&
				Number.isSafeInteger(row.use_count),
		)
		.map(row => ({
			...row,
			cwd: typeof row.cwd === "string" ? row.cwd : null,
			session_id: typeof row.session_id === "string" ? row.session_id : null,
		}));
}

/** The prompts in the main file of a damaged store, without its write-ahead log; none when it cannot be read. */
function promptsWithoutLog(dbPath: string): HistoryRow[] {
	try {
		// Immutable: SQLite ignores the log.
		using db = new Database(
			`${pathToFileURL(dbPath).href}?immutable=1`,
			constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
		);
		return readablePrompts(db);
	} catch (error) {
		logger.warn("HistoryStorage could not read history.db without its log", { dbPath, error: String(error) });
		return [];
	}
}

/**
 * The rows of `saved` that the damaged store `db` lost with their table page: `readable` lacks them, but every
 * index that can be read still lists them. All change in the same transaction as the table, so a row missing
 * from one was deleted. The unique index must also hold the same text: after an unfinished checkpoint, a long
 * prompt in the main file can continue with the text of another. Without that index, none count as lost.
 * The row takes the newest time the chronological index lists, as an outdated page can still list an older one.
 * When that differs from the saved time, the log held a later submission, so the row drops its outdated project
 * and session.
 */
function lostPrompts(db: Database, readable: HistoryRow[], saved: HistoryRow[]): HistoryRow[] {
	const known = new Set(readable.map(row => row.id));
	const missing = saved.filter(row => !known.has(row.id));
	if (missing.length === 0) return [];
	const listings: Map<number, { prompt?: string; created_at?: number }[]>[] = [];
	for (const listing of [
		"id, prompt FROM history INDEXED BY sqlite_autoindex_history_1",
		"id, created_at FROM history INDEXED BY idx_history_created_at ORDER BY created_at DESC",
		"id FROM history_fts_docsize",
	]) {
		try {
			const rows = db.query<{ id: number; prompt?: string; created_at?: number }, []>(`SELECT ${listing}`).all();
			listings.push(Map.groupBy(rows, row => row.id));
		} catch {}
	}
	const recovered: HistoryRow[] = [];
	for (const row of missing) {
		let promptMatches = false;
		let time = -Infinity;
		let inAll = true;
		for (const ids of listings) {
			const entries = ids.get(row.id);
			if (!entries) {
				inAll = false;
				break;
			}
			for (const entry of entries) {
				if (entry.prompt === row.prompt) promptMatches = true;
				if (typeof entry.created_at === "number" && entry.created_at > time) time = entry.created_at;
			}
		}
		if (!inAll || !promptMatches) continue;
		const resolvedTime = time === -Infinity ? row.created_at : time;
		// A row over about 4000 bytes continues on other pages, where its project and session can be mixed up too.
		const long =
			Buffer.byteLength(row.prompt) +
				(row.cwd ? Buffer.byteLength(row.cwd) : 0) +
				(row.session_id ? Buffer.byteLength(row.session_id) : 0) >
			4000;
		recovered.push(
			resolvedTime === row.created_at && !long
				? row
				: { ...row, created_at: resolvedTime, cwd: null, session_id: null },
		);
	}
	return recovered;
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
	/** Prompts {@link add} and {@link delete} accepted and the drain still holds, oldest first. */
	#queued: QueuedPrompt[] = [];
	/** Coalesces submitted prompts into one deferred transaction off the submit keystroke. */
	#drain = new AsyncDrain<QueuedPrompt>(HISTORY_FLUSH_DELAY_MS, { unref: true });
	/** Batches not written yet, oldest first. */
	readonly #batches: PromptBatch[] = [];
	/** The batch the worker was given: only ever the oldest, so the repair of a damaged store has it to itself. */
	#posted: PromptBatch | undefined;
	/** Runs while batches wait: an idle one costs tens of MB. */
	#worker: Worker | undefined;
	/** A blocking {@link #settle} runs, and takes new batches itself. */
	#settling = false;
	/** The latest unfinished {@link searchSteps}; until it ends, every read here sees the store as it began. */
	#scan: object | undefined;
	/** Batches stored during `#scan`, which reads do not see yet. */
	#landed: PromptBatch[] = [];
	/** Negative stand-in ids handed out for queued prompts without a stored row, keyed by prompt. */
	#provisionalIds = new Map<string, number>();

	readonly #dbPath: string;
	/** Whether `#db` and `#stmts` are open; false after a repair that could not reattach to any store. */
	#connected = false;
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
		const row = this.#db.prepare<HistoryRow, [number]>(
			`SELECT id, prompt, created_at, cwd, session_id, use_count FROM history WHERE id = ?1 AND ${readableRowClause("")}`,
		);
		return { recent, search, sessionMatches, row };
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
		// A paused search would fail the writes and the checkpoint below.
		this.#endScans();
		// Blocks, for at most the time limit once the worker is writing: also process.on("exit") ends here.
		const settled = this.#settle(performance.now() + CLOSE_TIMEOUT_MS);
		if (!settled) logger.warn("Prompt history was still being saved; closed without it");
		if (!this.#connected) return;
		// The disk that held the prompts up would hold the checkpoint up too.
		if (settled) {
			try {
				checkpointWal(this.#db);
			} catch (error) {
				// Such as a full disk. The log keeps the prompts, and a restart must still go on.
				logger.warn("HistoryStorage could not checkpoint before closing", { error: String(error) });
			}
		}
		this.#closeConnection();
	}

	/** Finalizes the search scans; a paused one releases its read snapshot. */
	#endScans(): void {
		for (const stmt of this.#scanStmts.values()) stmt.finalize();
		this.#scanStmts.clear();
	}

	/** Finalizes the prepared statements and closes the connection, if one is open. */
	#closeConnection(): void {
		if (!this.#connected) return;
		this.#connected = false;
		this.#endScans();
		this.#stmts.recent.finalize();
		this.#stmts.search.finalize();
		this.#stmts.sessionMatches.finalize();
		this.#stmts.row.finalize();
		this.#db.close();
	}

	/** Queues one drained batch for the worker. */
	#write(rows: QueuedPrompt[]): Promise<void> {
		const batch: PromptBatch = {
			rows,
			cell: new Int32Array(new SharedArrayBuffer(4 * (rows.length + 1))),
			done: Promise.withResolvers<void>(),
		};
		this.#queued = [];
		this.#batches.push(batch);
		if (!this.#posted && !this.#settling) this.#postNext();
		return batch.done.promise;
	}

	#postNext(): void {
		for (let batch = this.#batches[0]; batch; batch = this.#batches[0]) {
			this.#followReplacement();
			// A store left without a connection by a failed repair is repaired again, like a damaged one.
			if (this.#connected && this.#post(batch)) return;
			this.#finish(batch, () => this.#store(batch));
		}
		this.#dropWorker();
	}

	/** False when the OS refused the thread; the batch is then written here, blocking. */
	#post(batch: PromptBatch): boolean {
		try {
			this.#worker ??= this.#startWorker();
		} catch (error) {
			logger.warn("Could not start the history insert worker", { error: String(error) });
			return false;
		}
		this.#posted = batch;
		const request: InsertRequest = {
			dbPath: this.#dbPath,
			identity: this.#identity,
			rows: batch.rows,
			cell: batch.cell.buffer as SharedArrayBuffer,
			busyTimeoutMs: getDbBusyTimeoutMs(),
		};
		this.#worker.postMessage(request);
		return true;
	}

	#startWorker(): Worker {
		const worker = spawnHistoryInsertWorker();
		const stopped = (message: string): void => {
			if (this.#worker !== worker) return;
			this.#dropWorker();
			const batch = this.#posted;
			if (!batch) return;
			logger.warn("History insert worker stopped", { error: message });
			// The transaction is stored whole or not at all, and a repeated one only counts a use twice.
			const stored = Atomics.load(batch.cell, 0) === InsertState.Stored;
			this.#finish(batch, () => (stored ? undefined : this.#store(batch)));
			this.#postNext();
		};
		worker.addEventListener("message", (event: MessageEvent<InsertReply>) => {
			const batch = this.#posted;
			// A close gave up on it.
			if (this.#worker !== worker || !batch) return;
			const outcome = Atomics.load(batch.cell, 0);
			if (outcome === InsertState.Replaced && !batch.resent) {
				batch.resent = true;
				batch.cell.fill(0);
				this.#posted = undefined;
			} else if (outcome === InsertState.Replaced || outcome === InsertState.Damaged) {
				this.#finish(batch, () => this.#store(batch));
			} else {
				const failure = event.data.error;
				this.#finish(batch, () => failure && Object.assign(new Error(failure.message), { code: failure.code }));
			}
			this.#postNext();
		});
		worker.addEventListener("error", (event: ErrorEvent) => {
			event.preventDefault();
			stopped(event.message);
		});
		worker.addEventListener("close", () => stopped("it exited"));
		return worker;
	}

	#dropWorker(): void {
		const worker = this.#worker;
		this.#worker = undefined;
		worker?.terminate();
	}

	/** Takes `batch` off the queue and reports what `store` returned: the error, or undefined once it is stored. */
	#finish(batch: PromptBatch, store: () => unknown): void {
		this.#batches.shift();
		this.#posted = undefined;
		try {
			const error = store();
			if (error === undefined && this.#scan) this.#landed.push(batch);
			this.#report(error);
			batch.done.resolve();
		} catch (error) {
			batch.done.reject(error);
		}
	}

	/**
	 * Writes every queued prompt before returning; false when the worker's write was not done at `until`
	 * (`performance.now()`), which fails it and the rest. A worker that has not begun is not waited for:
	 * the write happens here.
	 */
	#settle(until: number): boolean {
		this.#settling = true;
		try {
			void this.#drain.flush();
			let running = false;
			for (let batch = this.#batches[0]; batch; batch = this.#batches[0]) {
				const { cell } = batch;
				if (running && !this.#posted) this.#post(batch);
				const waits =
					this.#posted === batch &&
					(running ||
						Atomics.compareExchange(cell, 0, InsertState.Queued, InsertState.TakenBack) !== InsertState.Queued);
				if (waits) {
					for (let at = Atomics.load(cell, 0); at <= InsertState.Running; at = Atomics.load(cell, 0)) {
						const left = until - performance.now();
						if (left > 0) Atomics.wait(cell, 0, at, left);
						else {
							// A batch the worker has not begun must not follow.
							Atomics.compareExchange(cell, 0, InsertState.Queued, InsertState.TakenBack);
							this.#dropWorker();
							for (let late = this.#batches[0]; late; late = this.#batches[0]) {
								this.#finish(late, () => new Error("The prompt history closed before the write was done"));
							}
							return false;
						}
					}
					running = true;
				}
				const outcome = waits ? Atomics.load(cell, 0) : InsertState.TakenBack;
				if (outcome === InsertState.Stored) this.#finish(batch, () => undefined);
				else if (outcome === InsertState.Failed) {
					// Its reply, which says why, needs the event loop; writing again here could wait as long again.
					this.#finish(batch, () => new Error("The history insert worker could not store the prompts"));
				} else this.#finish(batch, () => this.#store(batch));
			}
			this.#dropWorker();
			return true;
		} finally {
			this.#settling = false;
		}
	}

	/**
	 * Another process quarantined the store and recreated it at the same path (POSIX keeps this handle on
	 * the moved-aside file): reading and writing there would miss the new one.
	 */
	#followReplacement(): void {
		if (!this.#connected) return;
		const identity = sqliteFileIdentity(this.#dbPath);
		if (identity === undefined || this.#identity === undefined || identity === this.#identity) return;
		this.#closeConnection();
		this.#reopenUnrepaired();
	}

	/** Writes one batch here, repairing a damaged store. Returns the error, or undefined once it is stored. */
	#store(batch: PromptBatch): unknown {
		this.#followReplacement();
		const error = this.#connected ? this.#tryInsertBatch(batch) : undefined;
		if (this.#connected && !isSqliteCorruptionError(error)) return error;
		return this.#reopenRepaired() ?? this.#tryInsertBatch(batch);
	}

	/** Failures are logged, and reported once per outage. */
	#report(error: unknown): void {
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

	/** The error writing `batch` failed with, or undefined once it is stored. */
	#tryInsertBatch({ rows, cell }: PromptBatch): unknown {
		try {
			try {
				insertPrompts(this.#db, rows, cell);
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "SQLITE_BUSY_SNAPSHOT")) throw error;
				// A paused search holds #db to the store as it was before a later save, where SQLite refuses to write.
				using db = new Database(this.#dbPath, { readwrite: true, create: false });
				db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
				db.run("PRAGMA synchronous = NORMAL");
				insertPrompts(db, rows, cell);
			}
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
		// Read first: closing the last connection writes damaged pages of the log over good ones in history.db.
		const saved = promptsWithoutLog(this.#dbPath);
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
		if (backupPath) this.#salvage(backupPath, saved);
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
	 * written by a worker in one transaction {@link HISTORY_FLUSH_DELAY_MS} later, or at
	 * once by {@link flush}, {@link HistoryStorage.close}, and the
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
		return this.#push(row);
	}

	/** Writes every queued prompt now; resolves once they are persisted or their failure is reported. */
	flush(): Promise<void> {
		return this.#drain.flush();
	}

	#push(row: QueuedPrompt): Promise<void> {
		this.#queued.push(row);
		return this.#drain.push(row, rows => this.#write(rows));
	}

	/**
	 * Deletes a stored or queued prompt and its search index entry. Recall and search drop it at once;
	 * the deletion is written in turn behind the prompts queued before it, so none of them brings the
	 * prompt back. Resolves once that is done. When the write fails the prompt is listed again, and the
	 * failure is reported like one of {@link add}.
	 */
	async delete(id: number): Promise<void> {
		try {
			const prompt = this.#promptOf(id);
			if (prompt === undefined) return;
			void this.#push({ prompt, deleted: true, cwd: undefined, sessionId: undefined, createdAt: 0 });
			await this.flush();
		} catch (error) {
			logger.error("HistoryStorage delete failed", { id, error: String(error) });
		}
	}

	/** The prompt an id from {@link getRecent} or {@link search} stands for. */
	#promptOf(id: number): string | undefined {
		if (id >= 0) {
			return this.#db.query<{ prompt: string }, [number]>("SELECT prompt FROM history WHERE id = ?").get(id)?.prompt;
		}
		for (const [prompt, provisional] of this.#provisionalIds) if (provisional === id) return prompt;
		return undefined;
	}

	/** Returns unique prompts ordered by their most recent submission. */
	getRecent(limit: number, filter: HistoryFilter = {}): HistoryEntry[] {
		const safeLimit = this.#normalizeLimit(limit);
		if (safeLimit === 0) return [];

		try {
			const queued = this.#queuedChanges();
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
		const scan = {};
		this.#scan = scan;
		try {
			// The full-text index folds more letters than the matcher here, so a deletion always hides its stored row.
			const queued = this.#queuedChanges().filter(
				change => !change.entry || promptMatchesTerms(change.prompt, terms, words),
			);
			// Each of these changes can displace its own stored row, so read that many more.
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
		} finally {
			if (this.#scan === scan) {
				this.#scan = undefined;
				this.#landed = [];
			}
		}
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
		// As in searchSteps(), a deletion always hides its stored row.
		const queued = this.#queuedChanges().filter(change => !change.entry || words.test(change.prompt));
		// Each of these changes can displace its own stored row, so read that many more.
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

	/** Whether the full-text index matches the stored row `id`; a failed query does not. */
	#ftsMatches(words: WordQuery, id: number): boolean {
		try {
			const stmt = this.#db.query<{ rowid: number }, [string, number]>(
				"SELECT rowid FROM history_fts WHERE history_fts MATCH ?1 AND rowid = ?2",
			);
			return stmt.get(words.match, id) !== null;
		} catch (error) {
			logger.debug("HistoryStorage FTS row check failed", { error: String(error) });
			return false;
		}
	}

	/**
	 * What the queued writes will leave, one change per prompt, newest first: its latest provenance, and its
	 * stored use count plus the queued submissions. A prompt that gets a new row has a negative provisional
	 * id, which {@link delete} accepts.
	 */
	#queuedChanges(): QueuedChange[] {
		const rowsByPrompt = new Map<string, { row: QueuedPrompt; batch?: PromptBatch; index: number }[]>();
		const collect = (rows: QueuedPrompt[], batch?: PromptBatch): void => {
			for (const [index, row] of rows.entries()) {
				const earlier = rowsByPrompt.get(row.prompt) ?? [];
				// Moves the prompt behind the ones queued before this row.
				rowsByPrompt.delete(row.prompt);
				rowsByPrompt.set(row.prompt, [...earlier, { row, batch, index }]);
			}
		};
		for (const batch of this.#landed) collect(batch.rows, batch);
		for (const batch of this.#batches) collect(batch.rows, batch);
		collect(this.#queued);

		const changes: QueuedChange[] = [];
		for (const [prompt, queued] of rowsByPrompt) {
			// Read before the announced counts: a stored row that has a write then always comes with its count.
			const stored = this.#storedRow(prompt);
			let base = stored?.use_count ?? 0;
			let useCount = base;
			let replaced = !stored;
			for (const { row, batch, index } of queued) {
				if (row.deleted) {
					base = useCount = 0;
					replaced = true;
					continue;
				}
				const announced = batch ? Atomics.load(batch.cell, index + 1) : 0;
				useCount = announced ? Math.max(base, announced) : useCount + 1;
			}
			const { row } = queued.at(-1)!;
			changes.push({
				prompt,
				storedId: stored?.id,
				entry: row.deleted
					? undefined
					: {
							id: replaced ? this.#provisionalId(prompt) : stored!.id,
							prompt,
							created_at: row.createdAt,
							cwd: row.cwd,
							sessionId: row.sessionId,
							useCount,
						},
			});
		}
		return changes.reverse();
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
	#withQueued(queued: QueuedChange[], rows: HistoryRow[], filter: HistoryFilter, limit: number): HistoryEntry[] {
		if (queued.length === 0) return rows.slice(0, limit).map(row => this.#toEntry(row));
		const queuedPrompts = new Set<string>();
		const entries: HistoryEntry[] = [];
		for (const { prompt, entry } of queued) {
			queuedPrompts.add(prompt);
			// The JS form of historyFilterClause: an omitted field matches every prompt.
			if (
				entry &&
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

		const changes = this.#queuedChanges();
		const queued = changes
			.flatMap(({ entry, storedId }) =>
				entry?.sessionId &&
				(!sessionIds || sessionIds.has(entry.sessionId)) &&
				// The full-text index folds more letters than `words.test`.
				(words.test(entry.prompt) || (storedId !== undefined && this.#ftsMatches(words, storedId)))
					? entry
					: [],
			)
			.sort((a, b) => b.created_at - a.created_at);
		const overridden = changes.length ? new Set(changes.map(change => change.storedId)) : undefined;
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
	 * a prompt both hold merges like a resubmission. Prompts of `saved` that
	 * the store lost are added too. Best-effort: the backup stays on disk
	 * whatever happens here.
	 */
	#salvage(backupPath: string, saved: HistoryRow[] = []): void {
		let source: Database | undefined;
		try {
			source = new Database(backupPath, { readonly: true });
			const prompts = readablePrompts(source);
			let sequence: number | undefined;
			try {
				sequence = source
					.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'history'")
					.get()?.seq;
			} catch {}
			const target = this.#db;
			const salvageRows = target.transaction((rows: HistoryRow[]) => {
				using insert = target.prepare(`
INSERT INTO history (id, prompt, created_at, cwd, session_id, use_count)
VALUES (CASE WHEN EXISTS (SELECT 1 FROM history WHERE id = ?1) THEN NULL ELSE ?1 END, ?2, ?3, ?4, ?5, ?6)
ON CONFLICT(prompt) DO UPDATE SET
	use_count = history.use_count + excluded.use_count,
	created_at = max(history.created_at, excluded.created_at),
	cwd = iif(excluded.created_at > history.created_at, excluded.cwd, history.cwd),
	session_id = iif(excluded.created_at > history.created_at, excluded.session_id, history.session_id)
				`);
				for (const row of rows) {
					insert.run(row.id, row.prompt, row.created_at, row.cwd, row.session_id, row.use_count);
				}
				// Keep ids above every id the damaged store handed out: the prediction
				// daemon's cursor reads `id > cursor` and would skip lower new ids.
				if (Number.isSafeInteger(sequence)) {
					target.run("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'history'", [sequence as number]);
				}
				return { prompts: rows.length, ...salvageSessionIndex(source as Database, target) };
			});
			const lost = lostPrompts(source, prompts, saved);
			// Together: added later, they could bring back what another process deleted in between.
			const salvage = (rows: HistoryRow[]): void => {
				const counts = salvageRows(rows);
				logger.warn("Salvaged readable rows from a damaged history database", { backupPath, ...counts });
			};
			try {
				salvage([...prompts, ...lost]);
			} catch (error) {
				// The lost prompts can be what did not fit on the disk.
				if (lost.length === 0) throw error;
				salvage(prompts);
			}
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

function spawnHistoryInsertWorker(): Worker {
	const host = workerHostEntry();
	return host
		? new Worker(host, { type: "module", argv: [HISTORY_INSERT_WORKER_ARG] })
		: new Worker(new URL("./history-insert-worker.ts", import.meta.url).href, { type: "module" });
}

/** Bundle probe: the worker answers a request for a database that does not exist, never the user's. */
export async function smokeTestHistoryInsertWorker(): Promise<void> {
	await using temp = await TempDir.create("omp-history-insert-");
	const worker = spawnHistoryInsertWorker();
	const answered = Promise.withResolvers<void>();
	const timer = setTimeout(() => answered.reject(new Error("history insert worker did not answer")), 30_000);
	worker.addEventListener("message", () => answered.resolve());
	worker.addEventListener("error", (event: ErrorEvent) => answered.reject(new Error(event.message)));
	try {
		const request: InsertRequest = {
			dbPath: temp.join("history.db"),
			identity: undefined,
			rows: [],
			cell: new SharedArrayBuffer(4),
			busyTimeoutMs: getDbBusyTimeoutMs(),
		};
		worker.postMessage(request);
		await answered.promise;
	} finally {
		clearTimeout(timer);
		worker.terminate();
	}
}

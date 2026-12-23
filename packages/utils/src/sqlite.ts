/** Shared SQLite opening, error attribution, and result-code classification for persistent stores. */
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installSqliteLockShim } from "@oh-my-pi/pi-natives/sqlite-locks";
import { getDbBusyTimeoutMs } from "./env";
import { withFileLockSync } from "./file-lock";
import { isEnoent } from "./fs-error";
import { toError } from "./type-guards";
import * as logger from "./logger";

const BUSY_MAX_ATTEMPTS = 4;
const BUSY_BASE_DELAY_MS = 100;
const SQLITE_STORE_SUFFIXES = ["-wal", "-shm", "-journal", ""];

let sqliteLockShimInstalled: boolean | undefined;

/**
 * Moves this process's SQLite locks onto open-file-description locks (Linux), once.
 *
 * SQLite's POSIX record locks belong to the process, so any close of another
 * descriptor of a database or its `-shm` released them, including Bun's own file
 * APIs and the bash tool's builtins; a peer omp then unlinked the WAL under the live
 * connection (issue #15586). Call before the process opens its first database: a
 * connection opened earlier keeps POSIX locks. Returns whether the shim is active; a
 * Linux build where it cannot be installed (Bun's SQLite layout changed) logs a warning
 * once, and callers with a UI surface it.
 */
export function ensureSqliteLockShim(): boolean {
	if (sqliteLockShimInstalled === undefined) {
		sqliteLockShimInstalled = installSqliteLockShim();
		if (!sqliteLockShimInstalled && process.platform === "linux") {
			logger.warn("SQLite OFD lock shim unavailable; in-process reads of a live store can release its locks", {
				bun: Bun.version,
				issue: "https://github.com/can1357/oh-my-pi/issues/15586",
			});
		}
	}
	return sqliteLockShimInstalled;
}

/**
 * A store's identity as `dev:ino:birthtimeMs`, `null` when the path holds no
 * file, or `undefined` when the stat itself failed and no conclusion is safe.
 */
export type SqliteFileIdentity = string | null | undefined;

/**
 * Corrupt handles held open by in-process openers awaiting recovery, keyed by
 * resolved store path. Windows refuses to unlink a file any handle still holds,
 * so the opener that quarantines the store closes its peers' dead handles too.
 */
const pendingCorruptHandles = new Map<string, Set<Database>>();
const quarantineReleases = new Map<string, Set<() => void>>();

function corruptHandleKey(dbPath: string): string {
	const resolved = path.resolve(dbPath);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Release a cached connection after its corrupt files have been copied and before they are removed. */
export function registerSqliteQuarantineRelease(dbPath: string, release: () => void): () => void {
	const key = corruptHandleKey(dbPath);
	let releases = quarantineReleases.get(key);
	if (!releases) {
		releases = new Set();
		quarantineReleases.set(key, releases);
	}
	releases.add(release);
	return () => {
		releases.delete(release);
		if (releases.size === 0) quarantineReleases.delete(key);
	};
}

function registerCorruptHandle(dbPath: string, db: Database | undefined): void {
	if (!db) return;
	const key = corruptHandleKey(dbPath);
	let handles = pendingCorruptHandles.get(key);
	if (!handles) {
		handles = new Set();
		pendingCorruptHandles.set(key, handles);
	}
	handles.add(db);
}

function unregisterCorruptHandle(dbPath: string, db: Database | undefined): void {
	if (!db) return;
	const key = corruptHandleKey(dbPath);
	const handles = pendingCorruptHandles.get(key);
	if (!handles) return;
	handles.delete(db);
	if (handles.size === 0) pendingCorruptHandles.delete(key);
}

/** Closes peers' failed handles on the store; each peer still closes (idempotently) and adopts on its own path. */
function closePeerCorruptHandles(dbPath: string, own: Database | undefined): void {
	const handles = pendingCorruptHandles.get(corruptHandleKey(dbPath));
	if (!handles) return;
	for (const peer of handles) {
		if (peer === own) continue;
		try {
			peer.close();
		} catch (error) {
			logger.warn("Failed to close a peer's corrupt SQLite handle before quarantine", {
				path: dbPath,
				error: String(error),
			});
		}
	}
}

class SqliteAttemptFailure extends Error {
	readonly original: unknown;
	readonly identity: SqliteFileIdentity;
	readonly canRecover: boolean;
	readonly db?: Database;

	constructor(original: unknown, identity: SqliteFileIdentity, options: { canRecover?: boolean; db?: Database } = {}) {
		super(original instanceof Error ? original.message : String(original));
		this.original = original;
		this.identity = identity;
		this.canRecover = options.canRecover ?? true;
		this.db = options.db;
	}
}

/**
 * Identity of the file currently at `dbPath`. Quarantine moves a corrupt store
 * aside and recreates one at the same path, so a connection cached on the path
 * alone keeps writing to the unlinked inode: callers that hold a long-lived
 * handle compare this before reusing it.
 */
export function sqliteFileIdentity(dbPath: string): SqliteFileIdentity {
	try {
		const stat = fs.statSync(dbPath);
		return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
	} catch (error) {
		return isEnoent(error) ? null : undefined;
	}
}

function closeFailedDatabase(db: Database | undefined, error: unknown, identity: SqliteFileIdentity): void {
	try {
		db?.close();
	} catch (closeError) {
		const original = toError(error);
		const detail = closeError instanceof Error ? closeError.message : String(closeError);
		original.message += `; failed to close the SQLite handle: ${detail}`;
		throw new SqliteAttemptFailure(original, identity, { canRecover: false });
	}
}

/** Controls opt-in replacement of an unrecoverably corrupt SQLite store. */
export interface SqliteOpenOptions {
	/**
	 * Preserve a corrupt store and its sidecars, recreate it, and run the
	 * initializer once more. Disabled by default.
	 */
	recoverCorruption?: boolean;
	/** Runs after preservation and before the replacement is initialized. */
	onCorruptionPreserved?: (backupPath: string, error: unknown) => void;
}

/**
 * Bun's multi-statement `db.run()` reports only the final statement's step
 * error (oven-sh/bun#37415), so a corrupt page hit mid-script can resurface as
 * an unrelated failure such as "no such table". When an initializer fails for
 * any other reason, a `quick_check` on the still-open handle decides whether
 * the store itself is damaged. Runs only on the failure path.
 */
function revealHiddenCorruption(db: Database | undefined, error: unknown): unknown {
	if (!db || isSqliteCorruptionError(error) || isSqliteBusyError(error)) return error;
	let detail: string;
	let code: unknown = "SQLITE_CORRUPT";
	let errno: unknown = 11;
	try {
		const rows = db.query<{ quick_check: string }, []>("PRAGMA quick_check(1)").all();
		if (rows[0]?.quick_check === "ok") return error;
		detail = `database disk image is malformed (${rows[0]?.quick_check})`;
	} catch (probeError) {
		if (!isSqliteCorruptionError(probeError)) return error;
		detail = probeError instanceof Error ? probeError.message : String(probeError);
		({ code, errno } = probeError as { code: unknown; errno?: unknown });
	}
	const original = error instanceof Error ? error.message : String(error);
	return Object.assign(new Error(`${detail}; initialization failed: ${original}`, { cause: error }), { code, errno });
}

async function openWithBusyRetries<T>(
	dbPath: string,
	initialize: (db: Database) => T | Promise<T>,
	options: SqliteOpenOptions,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		let db: Database | undefined;
		const identity = sqliteFileIdentity(dbPath);
		try {
			ensureSqliteLockShim();
			db = new Database(dbPath);
			// WAL recovery can bypass the busy handler; both it and retries are needed (#2421).
			db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
			return await initialize(db);
		} catch (caught) {
			const error = options.recoverCorruption ? revealHiddenCorruption(db, caught) : caught;
			if (options.recoverCorruption && isSqliteCorruptionError(error)) {
				registerCorruptHandle(dbPath, db);
				throw new SqliteAttemptFailure(error, identity, { db });
			}
			closeFailedDatabase(db, error, identity);
			if (!isSqliteBusyError(error) || attempt + 1 >= BUSY_MAX_ATTEMPTS) {
				throw new SqliteAttemptFailure(error, identity);
			}
			await Bun.sleep(BUSY_BASE_DELAY_MS * 2 ** attempt);
		}
	}
}

function openOnce<T>(dbPath: string, initialize: (db: Database) => T, options: SqliteOpenOptions): T {
	let db: Database | undefined;
	const identity = sqliteFileIdentity(dbPath);
	try {
		ensureSqliteLockShim();
		db = new Database(dbPath);
		db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
		return initialize(db);
	} catch (caught) {
		const error = options.recoverCorruption ? revealHiddenCorruption(db, caught) : caught;
		if (options.recoverCorruption && isSqliteCorruptionError(error)) {
			registerCorruptHandle(dbPath, db);
			throw new SqliteAttemptFailure(error, identity, { db });
		}
		closeFailedDatabase(db, error, identity);
		throw new SqliteAttemptFailure(error, identity);
	}
}

/** Deletes copies of a store whose originals are still in place. */
function removeStoreCopies(backupPath: string, suffixes: readonly string[]): void {
	for (const suffix of suffixes) {
		try {
			fs.unlinkSync(`${backupPath}${suffix}`);
		} catch (error) {
			if (isEnoent(error)) continue;
			logger.warn("SQLite quarantine copy could not be removed", {
				backupPath: `${backupPath}${suffix}`,
				error: String(error),
			});
		}
	}
}

/**
 * Copies a store and its sidecars next to it and leaves the originals in place. Returns the path of
 * the copy and the suffixes copied; a failed copy leaves no files behind.
 */
export function snapshotSqliteStore(dbPath: string): { backupPath: string; preserved: string[] } {
	const backupPath = `${dbPath}.corrupt-${Date.now()}-${crypto.randomUUID()}`;
	const preserved: string[] = [];
	for (const suffix of SQLITE_STORE_SUFFIXES) {
		try {
			fs.chmodSync(`${dbPath}${suffix}`, 0o600);
			fs.copyFileSync(`${dbPath}${suffix}`, `${backupPath}${suffix}`, fs.constants.COPYFILE_EXCL);
			preserved.push(suffix);
		} catch (error) {
			if (isEnoent(error) && suffix !== "") continue;
			// The copy that failed can have left a partial file.
			removeStoreCopies(backupPath, [...preserved, suffix]);
			throw error;
		}
	}
	return { backupPath, preserved };
}

/**
 * Renames a store and its sidecars, which needs no disk space. The main file goes last, so `to` names
 * a store only once it is complete. A failed move is undone.
 */
export function moveSqliteStore(from: string, to: string): void {
	const moved: string[] = [];
	try {
		for (const suffix of SQLITE_STORE_SUFFIXES) {
			try {
				fs.renameSync(`${from}${suffix}`, `${to}${suffix}`);
				moved.push(suffix);
			} catch (error) {
				if (!isEnoent(error) || suffix === "") throw error;
			}
		}
	} catch (error) {
		for (const suffix of moved) {
			try {
				fs.renameSync(`${to}${suffix}`, `${from}${suffix}`);
			} catch (rollbackError) {
				logger.error("SQLite store file could not be moved back", {
					path: `${from}${suffix}`,
					movedTo: `${to}${suffix}`,
					error: String(rollbackError),
				});
			}
		}
		throw error;
	}
}

function quarantineCorruptSqliteStore(dbPath: string, db: Database | undefined): string {
	// Closing a failed WAL connection can truncate its WAL. Copy evidence
	// before closing, and remove originals only after every copy succeeds.
	const { backupPath, preserved } = snapshotSqliteStore(dbPath);
	const releases = quarantineReleases.get(corruptHandleKey(dbPath));
	if (releases) for (const release of releases) release();
	db?.close();
	// Only Windows refuses to unlink a file another handle still holds. Elsewhere
	// each peer must keep its own handle until it closes it after adopting the
	// replacement; closing it here races the peer's recovery on POSIX.
	if (process.platform === "win32") closePeerCorruptHandles(dbPath, db);

	const removed: string[] = [];
	try {
		// Remove the main file last so a failed sidecar removal cannot leave
		// a path at which another startup creates an empty database.
		for (const suffix of preserved) {
			try {
				fs.unlinkSync(`${dbPath}${suffix}`);
				removed.push(suffix);
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		}
	} catch (error) {
		// Closing the last connection can checkpoint a damaged log over the main file: then only the copy is intact.
		// Its modification time does not tell: a checkpoint right after the copy can leave it the same.
		let restored = fs.readFileSync(dbPath).equals(fs.readFileSync(backupPath));
		for (const suffix of removed) {
			try {
				fs.copyFileSync(`${backupPath}${suffix}`, `${dbPath}${suffix}`, fs.constants.COPYFILE_EXCL);
			} catch (rollbackError) {
				restored = false;
				logger.error("SQLite quarantine rollback failed; original preserved at backup path", {
					path: `${dbPath}${suffix}`,
					backupPath: `${backupPath}${suffix}`,
					error: String(rollbackError),
				});
			}
		}
		// Every original is back in place, so the copies are redundant; a caller that retries the
		// quarantine would otherwise leave one full copy of the store per failed attempt.
		if (restored) removeStoreCopies(backupPath, preserved);
		throw error;
	}
	return backupPath;
}

function corruptionPreservationError(corruption: unknown, dbPath: string, preservationError: unknown): Error {
	const annotated = annotateSqliteError(corruption, dbPath);
	const detail = preservationError instanceof Error ? preservationError.message : String(preservationError);
	annotated.message += `; failed to preserve the corrupt database: ${detail}`;
	return annotated;
}

function recoverCorruptDatabase(dbPath: string, error: unknown, options: SqliteOpenOptions): void {
	if (!(error instanceof SqliteAttemptFailure)) throw annotateSqliteError(error, dbPath);
	const failure = error;
	if (!options.recoverCorruption || !failure.canRecover || !isSqliteCorruptionError(failure.original)) {
		throw annotateSqliteError(failure.original, dbPath);
	}

	let backupPath: string | null;
	try {
		try {
			backupPath = withFileLockSync(`${dbPath}.recovery`, () => {
				const currentIdentity = sqliteFileIdentity(dbPath);
				if (failure.identity === undefined || currentIdentity === undefined) {
					throw new Error("could not verify the corrupt database file identity");
				}
				if (currentIdentity !== failure.identity) return null;
				return quarantineCorruptSqliteStore(dbPath, failure.db);
			});
		} finally {
			unregisterCorruptHandle(dbPath, failure.db);
			closeFailedDatabase(failure.db, failure.original, failure.identity);
		}
	} catch (preservationError) {
		throw corruptionPreservationError(failure.original, dbPath, preservationError);
	}

	if (backupPath === null) return;
	logger.warn("SQLite database corrupt; preserved damaged store before recreating it", {
		path: dbPath,
		backupPath,
		warning: "Stored credentials from this database may require re-login.",
	});
	options.onCorruptionPreserved?.(backupPath, failure.original);
}

/**
 * Opens and initializes a store, retrying BUSY failures up to four total attempts.
 * Installs the busy handler before initialization and closes failed connections.
 * The initializer may run again on a fresh connection; on success it owns the handle.
 *
 * With corruption recovery enabled, recovery is serialized across processes.
 * The identity observed by the failed handle is checked under that lock, so a
 * waiter adopts a replacement made by a peer instead of quarantining it.
 * Final failures retain their SQLite codes and include the database path.
 */
export async function openSqliteDatabase<T>(
	dbPath: string,
	initialize: (db: Database) => T | Promise<T>,
	options: SqliteOpenOptions = {},
): Promise<T> {
	try {
		return await openWithBusyRetries(dbPath, initialize, options);
	} catch (error) {
		recoverCorruptDatabase(dbPath, error, options);
	}

	try {
		return await openWithBusyRetries(dbPath, initialize, {});
	} catch (error) {
		throw annotateSqliteError(error instanceof SqliteAttemptFailure ? error.original : error, dbPath);
	}
}

/**
 * Initialize a feature on an already-open connection with bounded BUSY retries.
 * Unlike opening a store, this never quarantines a live database: another
 * owner may still be using it. Returns undefined if the file was replaced;
 * the caller must obtain a fresh connection.
 */
export async function initializeSqliteConnection<T>(
	dbPath: string,
	connection: { db: Database; identity: SqliteFileIdentity },
	initialize: (db: Database) => T | Promise<T>,
): Promise<T | undefined> {
	const { db, identity } = connection;
	for (let attempt = 0; ; attempt++) {
		const current = sqliteFileIdentity(dbPath);
		if (identity !== undefined && current !== undefined && identity !== current) return;
		try {
			const result = await initialize(db);
			const after = sqliteFileIdentity(dbPath);
			if (identity !== undefined && after !== undefined && identity !== after) return;
			return result;
		} catch (error) {
			if (!isSqliteBusyError(error) || attempt + 1 >= BUSY_MAX_ATTEMPTS) {
				throw annotateSqliteError(error, dbPath);
			}
			await Bun.sleep(BUSY_BASE_DELAY_MS * 2 ** attempt);
		}
	}
}

/**
 * Synchronous counterpart to {@link openSqliteDatabase}. It performs no BUSY
 * retry loop; corruption recovery, when enabled, is bounded to one replacement.
 */
export function openSqliteDatabaseSync<T>(
	dbPath: string,
	initialize: (db: Database) => T,
	options: SqliteOpenOptions = {},
): T {
	try {
		return openOnce(dbPath, initialize, options);
	} catch (error) {
		recoverCorruptDatabase(dbPath, error, options);
	}

	try {
		return openOnce(dbPath, initialize, {});
	} catch (error) {
		throw annotateSqliteError(error instanceof SqliteAttemptFailure ? error.original : error, dbPath);
	}
}

/** Adds the failing store's path to an error without losing SQLite result codes or its original stack. */
export function annotateSqliteError(error: unknown, dbPath: string): Error {
	const annotated = toError(error);
	annotated.message = `Database "${dbPath}": ${annotated.message}`;
	if (isSqliteBusyError(annotated)) {
		annotated.message +=
			". Another connection kept the database locked; close other omp sessions (especially ones started before an update) and try again";
	}
	return annotated;
}

/** Checkpoints committed WAL frames without waiting for concurrent readers. */
export function checkpointWal(db: Database): void {
	db.run("PRAGMA wal_checkpoint(PASSIVE)");
}

/** Options for {@link openSqliteReader}. */
export interface SqliteReaderOptions {
	/**
	 * Refuse writes on the connection with `PRAGMA query_only` (default true). Disable it only for
	 * `VACUUM INTO`, which SQLite refuses on a query-only connection even though it writes another file.
	 */
	queryOnly?: boolean;
}

/**
 * Open an existing database to read it, including another program's live store. Read-only while its
 * WAL sidecars exist. A WAL-mode file whose last writer closed it has no `-wal`/`-shm`, and Apple's
 * system SQLite (Bun's on macOS) cannot rebuild the WAL index on a read-only handle
 * (`SQLITE_CANTOPEN`), so such a file opens read-write, never created, letting SQLite recreate the
 * sidecars; on macOS they stay after close. Binding is strict (named parameters without their
 * prefix). Run statements via `db.query()`: an unfinalized `db.prepare()` statement keeps the file
 * open (Windows then refuses to delete it).
 */
export function openSqliteReader(filePath: string, { queryOnly = true }: SqliteReaderOptions = {}): Database {
	const openReadWrite = () =>
		configureSqliteReader(new Database(filePath, { readwrite: true, create: false, strict: true }), queryOnly);
	if (walSidecarsMissing(filePath)) return openReadWrite();
	try {
		return configureSqliteReader(new Database(filePath, { readonly: true, strict: true }), queryOnly);
	} catch (error) {
		if (!isSqliteCantOpenError(error)) throw error;
	}
	return openReadWrite();
}

/** True for a WAL-mode database (file format bytes 18-19) missing either sidecar. */
function walSidecarsMissing(filePath: string): boolean {
	const formatVersions = new Uint8Array(2);
	const fd = fs.openSync(filePath, "r");
	try {
		fs.readSync(fd, formatVersions, 0, 2, 18);
	} finally {
		fs.closeSync(fd);
	}
	if (formatVersions[0] !== 2 && formatVersions[1] !== 2) return false;
	return !fs.existsSync(`${filePath}-wal`) || !fs.existsSync(`${filePath}-shm`);
}

function configureSqliteReader(db: Database, queryOnly: boolean): Database {
	try {
		if (queryOnly) db.run("PRAGMA query_only = ON");
		db.run("PRAGMA busy_timeout = 3000");
		db.query("SELECT name FROM sqlite_master LIMIT 1").get();
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

/**
 * Brings a store's schema up to date, writing nothing when it already is.
 *
 * `apply` must be idempotent (`CREATE ... IF NOT EXISTS`, a read before each `ALTER`, `INSERT` or
 * `UPDATE`) and must let SQLite errors propagate. It first runs in a read transaction under
 * `PRAGMA query_only`: on a current schema every statement is a no-op, so the start never takes the
 * write lock and never waits on another process's writer. A statement that needs to write fails with
 * `SQLITE_READONLY` instead; `apply` then runs again under `BEGIN IMMEDIATE`, which waits for the
 * write lock through the busy handler (a BUSY result reaches the caller's open retries) and lets
 * one process migrate at a time. Inside a caller's transaction, `apply` runs in it directly. Set the
 * journal mode before the call (it cannot change inside a transaction), and create `TEMP` objects
 * after it (`query_only` refuses them too). The connection keeps the `query_only` setting it had.
 */
export function initializeSqliteSchema(db: Database, apply: () => void): void {
	if (db.inTransaction) {
		apply();
		return;
	}
	const queryOnly = db.query<{ query_only: number }, []>("PRAGMA query_only").get()?.query_only === 1;
	db.run("PRAGMA query_only = ON");
	try {
		runInTransaction(db, "BEGIN", apply);
		return;
	} catch (error) {
		if (!isSqliteReadOnlyError(error)) throw error;
	} finally {
		db.run(`PRAGMA query_only = ${queryOnly ? "ON" : "OFF"}`);
	}
	runInTransaction(db, "BEGIN IMMEDIATE", apply);
}

function runInTransaction(db: Database, begin: string, body: () => void): void {
	db.run(begin);
	try {
		body();
		db.run("COMMIT");
	} catch (error) {
		// Some errors (SQLITE_FULL, SQLITE_IOERR, ...) already rolled the transaction back.
		if (db.inTransaction) db.run("ROLLBACK");
		throw error;
	}
}

/** A scratch copy of a quarantined store, opened for salvage reads. */
export interface SalvageSource extends Disposable {
	db: Database;
	/** True when the copy's header page count had to be lowered to open it. */
	headerRepaired: boolean;
}

/**
 * Lowers a copy's header page count to the pages the file really holds, when the
 * header claims more. Returns whether the header was changed. A torn checkpoint can leave
 * page 1 describing a longer file than the tail that survived; SQLite then rejects
 * every statement, though the table pages are intact.
 */
function repairHeaderPageCount(copyPath: string): boolean {
	const fd = fs.openSync(copyPath, "r+");
	try {
		const header = Buffer.alloc(100);
		if (fs.readSync(fd, header, 0, 100, 0) < 100 || header.toString("latin1", 0, 16) !== "SQLite format 3\0")
			return false;
		const rawPageSize = header.readUInt16BE(16);
		const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
		if (pageSize < 512) return false;
		const actualPages = Math.floor(fs.fstatSync(fd).size / pageSize);
		if (actualPages < 1 || header.readUInt32BE(28) <= actualPages) return false;
		const count = Buffer.alloc(4);
		count.writeUInt32BE(actualPages);
		fs.writeSync(fd, count, 0, 4, 28);
		return true;
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Opens a private copy of a quarantined store (main file and WAL; the original is never
 * written) so its rows can be read with {@link readSalvageableRows}. When the copy is
 * rejected as corrupt, retries once after repairing the header page count on the copy.
 * Dispose the result to close the handle and delete the copy.
 */
export function openQuarantinedStoreForSalvage(backupPath: string): SalvageSource {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-salvage-"));
	let db: Database | undefined;
	const cleanup = (): void => {
		try {
			db?.close();
		} catch {}
		fs.rmSync(dir, { recursive: true, force: true });
	};
	try {
		const copyPath = path.join(dir, "store.db");
		fs.copyFileSync(backupPath, copyPath);
		fs.chmodSync(copyPath, 0o600);
		try {
			fs.copyFileSync(`${backupPath}-wal`, `${copyPath}-wal`);
			fs.chmodSync(`${copyPath}-wal`, 0o600);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		const probe = (): Database => {
			const opened = new Database(copyPath);
			try {
				opened.query("SELECT count(*) FROM sqlite_master").get();
				return opened;
			} catch (error) {
				opened.close();
				throw error;
			}
		};
		let headerRepaired = false;
		try {
			db = probe();
		} catch (error) {
			if (!isSqliteCorruptionError(error) || !repairHeaderPageCount(copyPath)) throw error;
			headerRepaired = true;
			db = probe();
		}
		return { db, headerRepaired, [Symbol.dispose]: cleanup };
	} catch (error) {
		cleanup();
		throw error;
	}
}

const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;
/** Header of the log index (`-shm`): two copies of 48 bytes, then the checkpoint state. */
const WAL_INDEX_HEADER_BYTES = 136;
/** The index is made of 32 KiB blocks, each starting with the page numbers of 4096 frames; the first also holds the header. */
const WAL_INDEX_BLOCK_BYTES = 32768;
const WAL_INDEX_BLOCK_FRAMES = 4096;

/** One page version in a write-ahead log; `damaged` when it is not what SQLite wrote there. */
interface LogFrame {
	page: number;
	data: Buffer;
	damaged: boolean;
}

function readFileIfPresent(filePath: string): Buffer {
	try {
		return fs.readFileSync(filePath);
	} catch (error) {
		if (isEnoent(error)) return Buffer.alloc(0);
		throw error;
	}
}

/**
 * The committed frames of a store's log and the page count they leave the store with. SQLite reads a log
 * without its index only up to the first damaged frame. The index the last connections left behind also
 * covers the frames after it, and names the page of a frame whose header is damaged.
 */
function readLogFrames(dbPath: string, pageSize: number): { frames: LogFrame[]; pageCount: number } {
	const wal = readFileIfPresent(`${dbPath}-wal`);
	if (wal.length < WAL_HEADER_BYTES || wal.readUInt32BE(8) !== pageSize) return { frames: [], pageCount: 0 };
	const index = readFileIfPresent(`${dbPath}-shm`);
	const salts = wal.subarray(16, 24);
	const indexed =
		index.length >= WAL_INDEX_HEADER_BYTES &&
		index.subarray(0, 48).equals(index.subarray(48, 96)) &&
		index.subarray(32, 40).equals(salts);
	const frameBytes = WAL_FRAME_HEADER_BYTES + pageSize;
	const stored = Math.floor((wal.length - WAL_HEADER_BYTES) / frameBytes);
	const committed = indexed ? index.readUInt32LE(16) : stored;
	// Checksums chain: each starts from the one stored in the frame before it.
	const littleEndian = (wal[3]! & 1) === 0;
	const words = new DataView(wal.buffer, wal.byteOffset, wal.length);
	let sum0 = wal.readUInt32BE(24);
	let sum1 = wal.readUInt32BE(28);
	const add = (from: number, to: number): void => {
		for (let at = from; at < to; at += 8) {
			sum0 = (sum0 + words.getUint32(at, littleEndian) + sum1) >>> 0;
			sum1 = (sum1 + words.getUint32(at + 4, littleEndian) + sum0) >>> 0;
		}
	};
	const frames: LogFrame[] = [];
	// Frames and page count as of the last commit seen.
	let commit = { frames: 0, pageCount: 0 };
	for (let n = 0; n < Math.min(stored, committed); n++) {
		const at = WAL_HEADER_BYTES + n * frameBytes;
		const data = wal.subarray(at + WAL_FRAME_HEADER_BYTES, at + frameBytes);
		add(at, at + 8);
		add(at + WAL_FRAME_HEADER_BYTES, at + frameBytes);
		const stored0 = wal.readUInt32BE(at + 16);
		const stored1 = wal.readUInt32BE(at + 20);
		const damaged = sum0 !== stored0 || sum1 !== stored1 || !wal.subarray(at + 8, at + 16).equals(salts);
		if (damaged && !indexed) break;
		sum0 = stored0;
		sum1 = stored1;
		const slot = n + WAL_INDEX_HEADER_BYTES / 4;
		const page = indexed
			? index.readUInt32LE(
					Math.floor(slot / WAL_INDEX_BLOCK_FRAMES) * WAL_INDEX_BLOCK_BYTES + (slot % WAL_INDEX_BLOCK_FRAMES) * 4,
				)
			: wal.readUInt32BE(at);
		frames.push({ page, data, damaged });
		const pageCount = wal.readUInt32BE(at + 4);
		if (!damaged && pageCount > 0) commit = { frames: frames.length, pageCount };
	}
	if (indexed && frames.length === committed) commit = { frames: committed, pageCount: index.readUInt32LE(20) };
	return { frames: frames.slice(0, commit.frames), pageCount: commit.pageCount };
}

/**
 * The versions of a store that its files hold, newest first, each opened by its function: with the
 * whole log, damaged frames included, as the connections that wrote it saw the store; without the damaged
 * frames; and without the log. Versions that cannot differ are left out. The files are only read, so a
 * store no connection has opened since it was set aside keeps the log index this needs.
 */
export function sqliteStoreVersions(dbPath: string): Array<() => Database> {
	const main = fs.readFileSync(dbPath);
	const encodedPageSize = main.length >= 100 ? main.readUInt16BE(16) : 0;
	const pageSize = encodedPageSize === 1 ? 65536 : encodedPageSize;
	const { frames, pageCount } = readLogFrames(dbPath, pageSize);
	const open = (applied: LogFrame[]): Database => {
		// In memory, as the damaged log cannot be read through a connection.
		const image = Buffer.alloc(applied.length > 0 ? pageCount * pageSize : main.length);
		main.copy(image);
		for (const { page, data } of applied) {
			if (page > 0 && page <= pageCount) data.copy(image, (page - 1) * pageSize);
		}
		// An image has no log: mark it as a rollback-journal database, or SQLite refuses to read it.
		image.fill(1, 18, 20);
		return Database.deserialize(image, true);
	};
	// SQLite reads a store without a log the same way from its file, which needs no copy in memory.
	if (frames.length === 0) return [() => new Database(dbPath, { readonly: true })];
	const versions = [() => open(frames)];
	if (frames.some(frame => frame.damaged)) versions.push(() => open(frames.filter(frame => !frame.damaged)));
	versions.push(() => open([]));
	return versions;
}

/** Damaged regions one {@link readSalvageableRows} scan skips before abandoning the rest of the table. */
const SALVAGE_MAX_DAMAGED_REGIONS = 1000;

/**
 * Largest damaged store a salvage may image in memory to bound its recovery; larger
 * stores recover with the unbounded scan instead, because a second copy of the whole
 * store can exceed what the process can spare and abort the best-effort salvage.
 */
export const SALVAGE_MAX_IMAGE_BYTES = 128 * 1024 * 1024;

/**
 * Interior table keys bound individual subtrees even when readable and damaged leaves alternate.
 * One damaged interior page voids every bound, so the caller recovers unbounded instead.
 * A readable child page outside the interval its ancestors' separators establish proves a
 * redirected link, which voids every bound the same way.
 */
function readSalvageRowidStarts(db: Database, table: string): number[] {
	const root = db
		.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_schema WHERE name = ?")
		.get(table);
	if (!root) return [];
	// The image is a second copy of the whole store: past a cap the copy can
	// exceed what the process can spare and abort the salvage, so oversized
	// stores recover unbounded instead of imaging every page.
	const pageCount = db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count ?? 0;
	const pragmaPageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 0;
	if (pageCount * pragmaPageSize > SALVAGE_MAX_IMAGE_BYTES) return [];
	// Serialize through SQLite so committed WAL pages are included, without modifying the damaged store.
	const image = db.serialize();
	const encodedPageSize = image.readUInt16BE(16);
	const pageSize = encodedPageSize === 1 ? 65536 : encodedPageSize;
	const pending: Array<{ page: number; low: number; high: number }> = [
		{ page: root.rootpage, low: Number.MIN_SAFE_INTEGER, high: Number.MAX_SAFE_INTEGER },
	];
	const visited = new Set<number>();
	const starts: number[] = [];
	let trusted = true;
	while (pending.length > 0) {
		const { page, low, high } = pending.pop()!;
		const start = (page - 1) * pageSize;
		const end = start + pageSize;
		// A child link that is out of range, or reaches a page an earlier link
		// already visited, proves the tree structure itself is damaged: the
		// separators along the path to it bound the wrong subtrees, so every
		// bound is voided and the caller recovers unbounded.
		if (start < 0 || end > image.length || visited.has(page)) {
			trusted = false;
			continue;
		}
		visited.add(page);
		const header = start + (page === 1 ? 100 : 0);
		if (image[header] === 0x0d) {
			// A leaf that still decodes is validated against its parent range; one
			// that does not is ordinary damage and voids nothing here.
			const cells = image.readUInt16BE(header + 3);
			const contentStart = header + 8 + cells * 2;
			if (contentStart > end) continue;
			let min = Number.MAX_SAFE_INTEGER;
			let max = Number.MIN_SAFE_INTEGER;
			for (let index = 0; index < cells; index++) {
				const cell = start + image.readUInt16BE(header + 8 + index * 2);
				if (cell < contentStart || cell + 2 > end) continue;
				// Table leaf cell: payload-size varint, then the rowid varint.
				let offset = cell;
				for (let consumed = 0; offset < end; consumed++, offset++) {
					const byte = image[offset]!;
					if (consumed === 8 || byte < 0x80) {
						offset++;
						break;
					}
				}
				let key = 0n;
				let readable = false;
				for (let byteIndex = 0; offset < end; byteIndex++, offset++) {
					const byte = image[offset]!;
					key = (key << BigInt(byteIndex === 8 ? 8 : 7)) | BigInt(byteIndex === 8 ? byte : byte & 0x7f);
					if (byteIndex === 8 || byte < 0x80) {
						readable = true;
						break;
					}
				}
				if (!readable) continue;
				const rowid = Number(BigInt.asIntN(64, key));
				if (Number.isSafeInteger(rowid)) {
					min = Math.min(min, rowid);
					max = Math.max(max, rowid);
				}
			}
			if (min <= max && (min <= low || max > high)) trusted = false;
			continue;
		}
		if (image[header] !== 0x05) continue;
		const cells = image.readUInt16BE(header + 3);
		const contentStart = header + 12 + cells * 2;
		if (contentStart > end) continue;
		const children: Array<{ page: number; low: number; high: number }> = [];
		let previous = low;
		const pageStarts: number[] = [];
		for (let index = 0; index < cells; index++) {
			const cell = start + image.readUInt16BE(header + 12 + index * 2);
			if (cell < contentStart || cell + 5 > end) continue;
			const child: { page: number; low: number; high: number } = {
				page: image.readUInt32BE(cell),
				low: previous,
				high,
			};
			children.push(child);
			let key = 0n;
			for (let byteIndex = 0, offset = cell + 4; byteIndex < 9 && offset < end; byteIndex++, offset++) {
				const byte = image[offset]!;
				key = (key << BigInt(byteIndex === 8 ? 8 : 7)) | BigInt(byteIndex === 8 ? byte : byte & 0x7f);
				if (byteIndex === 8 || byte < 0x80) {
					const rowid = Number(BigInt.asIntN(64, key));
					if (Number.isSafeInteger(rowid)) {
						// The separator bounds this child from above and the next child
						// from below; a key outside this page's own parent range proves
						// a redirection above it.
						if (rowid <= low || rowid > high) trusted = false;
						if (rowid < Number.MAX_SAFE_INTEGER) {
							child.high = rowid;
							previous = rowid;
							pageStarts.push(rowid + 1);
						}
					}
					break;
				}
			}
		}
		// The rightmost child holds every key above the last separator.
		children.push({ page: image.readUInt32BE(header + 8), low: previous, high });
		pending.push(...children);
		// A valid interior page stores its separator keys in ascending order; a
		// page that violates the format is itself damaged, and its values must
		// not be trusted as skip points. Its subtree is still walked — child
		// pages validate independently — but this page contributes no bounds.
		let ascending = true;
		for (let index = 1; index < pageStarts.length; index++) {
			if (pageStarts[index]! <= pageStarts[index - 1]!) {
				ascending = false;
				break;
			}
		}
		if (ascending) starts.push(...pageStarts);
		else trusted = false;
	}
	// An invalid page also condemns the bounds of the ancestors that enclose its
	// subtree: a bound derived from them would make the scan resume at their next
	// surviving key and skip the readable rows the damaged subtree still holds,
	// so a single invalid page reverts the whole scan to unbounded recovery.
	if (!trusted) return [];
	return starts.sort((a, b) => a - b).filter((value, index) => index === 0 || value > starts[index - 1]!);
}

/**
 * Reads every row of a rowid table that SQLite can still decode, to salvage a
 * damaged store. A full scan aborts at the first unreadable page, so this walks
 * rowids with indexed seeks instead: when a seek hits damage it doubles its
 * stride past it, then bisects back to the first rowid from which seeking
 * works again, losing only rows on the damaged pages. When the interior pages
 * are valid, the recovery is bounded by the next interior subtree key, so a
 * probe can no longer jump across a readable island into later damage, and a
 * run of adjacent damaged leaves counts as one damaged region. Cross-linked
 * pages can still decode rows with foreign column types, so callers validate
 * types; rows returned out of rowid order count as damage. Only corruption
 * errors are treated as damage; anything else is thrown.
 */
export function readSalvageableRows<T extends object>(db: Database, table: string, columns: string): T[] {
	type Row = T & { salvage_rowid: number };
	using seek = db.prepare<Row, [number]>(
		`SELECT rowid AS salvage_rowid, ${columns} FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT 1`,
	);
	using exact = db.prepare<Row, [number]>(`SELECT rowid AS salvage_rowid, ${columns} FROM ${table} WHERE rowid = ?`);
	// The row found, null when there is none, or undefined when the read hit damage.
	const probe = (after: number, at?: number): Row | null | undefined => {
		try {
			const row = at === undefined ? seek.get(after) : exact.get(at);
			if (!row) return null;
			const valid = Number.isSafeInteger(row.salvage_rowid) && row.salvage_rowid === (at ?? row.salvage_rowid);
			return valid && row.salvage_rowid > after ? row : undefined;
		} catch (error) {
			if (isSqliteCorruptionError(error)) return undefined;
			throw error;
		}
	};

	const rows: T[] = [];
	const keep = (row: Row): void => {
		const { salvage_rowid: _, ...values } = row;
		rows.push(values as unknown as T);
	};
	let after = Number.MIN_SAFE_INTEGER;
	let damaged = 0;
	let inDamagedRun = false;
	let starts: number[] | undefined;
	let nextStart = 0;
	while (after < Number.MAX_SAFE_INTEGER) {
		const row = probe(after);
		if (row === null) break;
		if (row) {
			keep(row);
			after = row.salvage_rowid;
			inDamagedRun = false;
			continue;
		}
		// Adjacent damaged leaves belong to one region; only a region that
		// begins after readable rows counts against the cap again.
		if (!inDamagedRun && ++damaged > SALVAGE_MAX_DAMAGED_REGIONS) break;
		starts ??= readSalvageRowidStarts(db, table);
		while (nextStart < starts.length && starts[nextStart]! <= after) nextStart++;
		// The next interior key bounds the recovery: damage narrower than a
		// leaf still loses only its own rows, but a probe can no longer jump
		// across a readable island into the next damaged region.
		let bad = after;
		let clear = starts[nextStart] ?? Number.MAX_SAFE_INTEGER;
		for (let step = 1; after + step < clear; step *= 2) {
			if (probe(after + step) !== undefined) clear = after + step;
			else bad = after + step;
		}
		while (clear - bad > 1) {
			const mid = bad + Math.floor((clear - bad) / 2);
			if (probe(mid) === undefined) bad = mid;
			else clear = mid;
		}
		// An interior key bounds its left subtree inclusively, so seeking past the last
		// damaged rowid descends into the damage again and `clear` itself is skipped.
		const boundary = probe(bad, clear);
		if (boundary) keep(boundary);
		after = clear;
		inDamagedRun = clear === (starts[nextStart] ?? Number.MAX_SAFE_INTEGER) && boundary === undefined;
	}
	return rows;
}

/**
 * SQLite's busy result-code family — base `SQLITE_BUSY` plus the extended
 * variants `SQLITE_BUSY_RECOVERY` (concurrent WAL recovery), `SQLITE_BUSY_SNAPSHOT`,
 * and `SQLITE_BUSY_TIMEOUT`. All warrant the same backoff-and-retry treatment.
 */
export function isSqliteBusyError(err: unknown): boolean {
	if (err === null || typeof err !== "object" || !("code" in err)) return false;
	const code = err.code;
	return typeof code === "string" && code.startsWith("SQLITE_BUSY");
}

/** The base `SQLITE_READONLY` that `PRAGMA query_only` gives a statement that would write. */
function isSqliteReadOnlyError(err: unknown): boolean {
	return err !== null && typeof err === "object" && "code" in err && err.code === "SQLITE_READONLY";
}

/** SQLite's cannot-open result-code family: base `SQLITE_CANTOPEN` and its extended variants. */
function isSqliteCantOpenError(err: unknown): boolean {
	if (err === null || typeof err !== "object" || !("code" in err)) return false;
	const code = err.code;
	return typeof code === "string" && code.startsWith("SQLITE_CANTOPEN");
}

/**
 * SQLite's unrecoverable-corruption result codes — the `SQLITE_CORRUPT` family
 * (base plus extended variants like `SQLITE_CORRUPT_VTAB` / `SQLITE_CORRUPT_INDEX`)
 * and `SQLITE_NOTADB` (the file header is not a database). Unlike
 * {@link isSqliteBusyError}, these never clear by retrying: the store must be
 * repaired or replaced, so callers latch, quarantine, or recreate the file.
 */
export function isSqliteCorruptionError(err: unknown): boolean {
	if (err === null || typeof err !== "object" || !("code" in err)) return false;
	const code = err.code;
	return typeof code === "string" && (code.startsWith("SQLITE_CORRUPT") || code === "SQLITE_NOTADB");
}

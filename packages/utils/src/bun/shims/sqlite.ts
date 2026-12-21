/**
 * Browser-safe ESM shim for the virtual `"bun:sqlite"` module.
 * Delegates lazily to `bun.sqlite` so importing the shim never touches host-only APIs.
 */
import { bun, UnsupportedRuntimeError } from "../index";
import type { SqliteBindings, SqliteChanges, SqliteDatabase, SqliteStatement, SqliteTransaction } from "../types";

/** Error raised by SQLite operations matching `bun:sqlite`. */
export class SQLiteError extends Error {
	/** SQLite result code or symbolic error name. */
	code?: string | number;

	constructor(message: string, code?: string | number) {
		super(message);
		this.name = "SQLiteError";
		this.code = code;
	}
}

/** SQLite open and prepare flags matching `bun:sqlite`'s `constants`. */
export const constants = Object.freeze({
	SQLITE_OPEN_READONLY: 1,
	SQLITE_OPEN_READWRITE: 2,
	SQLITE_OPEN_CREATE: 4,
	SQLITE_OPEN_DELETEONCLOSE: 8,
	SQLITE_OPEN_EXCLUSIVE: 16,
	SQLITE_OPEN_AUTOPROXY: 32,
	SQLITE_OPEN_URI: 64,
	SQLITE_OPEN_MEMORY: 128,
	SQLITE_OPEN_MAIN_DB: 256,
	SQLITE_OPEN_TEMP_DB: 512,
	SQLITE_OPEN_TRANSIENT_DB: 1024,
	SQLITE_OPEN_MAIN_JOURNAL: 2048,
	SQLITE_OPEN_TEMP_JOURNAL: 4096,
	SQLITE_OPEN_SUBJOURNAL: 8192,
	SQLITE_OPEN_SUPER_JOURNAL: 16384,
	SQLITE_OPEN_NOMUTEX: 32768,
	SQLITE_OPEN_FULLMUTEX: 65536,
	SQLITE_OPEN_SHAREDCACHE: 131072,
	SQLITE_OPEN_PRIVATECACHE: 262144,
	SQLITE_OPEN_WAL: 524288,
	SQLITE_OPEN_NOFOLLOW: 16777216,
	SQLITE_OPEN_EXRESCODE: 33554432,
	SQLITE_PREPARE_PERSISTENT: 1,
	SQLITE_PREPARE_NORMALIZE: 2,
	SQLITE_PREPARE_NO_VTAB: 4,
	SQLITE_DESERIALIZE_READONLY: 4,
	SQLITE_FCNTL_LOCKSTATE: 1,
	SQLITE_FCNTL_GET_LOCKPROXYFILE: 2,
	SQLITE_FCNTL_SET_LOCKPROXYFILE: 3,
	SQLITE_FCNTL_LAST_ERRNO: 4,
	SQLITE_FCNTL_SIZE_HINT: 5,
	SQLITE_FCNTL_CHUNK_SIZE: 6,
	SQLITE_FCNTL_FILE_POINTER: 7,
	SQLITE_FCNTL_SYNC_OMITTED: 8,
	SQLITE_FCNTL_WIN32_AV_RETRY: 9,
	SQLITE_FCNTL_PERSIST_WAL: 10,
	SQLITE_FCNTL_OVERWRITE: 11,
	SQLITE_FCNTL_VFSNAME: 12,
	SQLITE_FCNTL_POWERSAFE_OVERWRITE: 13,
	SQLITE_FCNTL_PRAGMA: 14,
	SQLITE_FCNTL_BUSYHANDLER: 15,
	SQLITE_FCNTL_TEMPFILENAME: 16,
	SQLITE_FCNTL_MMAP_SIZE: 18,
	SQLITE_FCNTL_TRACE: 19,
	SQLITE_FCNTL_HAS_MOVED: 20,
	SQLITE_FCNTL_SYNC: 21,
	SQLITE_FCNTL_COMMIT_PHASETWO: 22,
	SQLITE_FCNTL_WIN32_SET_HANDLE: 23,
	SQLITE_FCNTL_WAL_BLOCK: 24,
	SQLITE_FCNTL_ZIPVFS: 25,
	SQLITE_FCNTL_RBU: 26,
	SQLITE_FCNTL_VFS_POINTER: 27,
	SQLITE_FCNTL_JOURNAL_POINTER: 28,
	SQLITE_FCNTL_WIN32_GET_HANDLE: 29,
	SQLITE_FCNTL_PDB: 30,
	SQLITE_FCNTL_BEGIN_ATOMIC_WRITE: 31,
	SQLITE_FCNTL_COMMIT_ATOMIC_WRITE: 32,
	SQLITE_FCNTL_ROLLBACK_ATOMIC_WRITE: 33,
	SQLITE_FCNTL_LOCK_TIMEOUT: 34,
	SQLITE_FCNTL_DATA_VERSION: 35,
	SQLITE_FCNTL_SIZE_LIMIT: 36,
	SQLITE_FCNTL_CKPT_DONE: 37,
	SQLITE_FCNTL_RESERVE_BYTES: 38,
	SQLITE_FCNTL_CKPT_START: 39,
	SQLITE_FCNTL_EXTERNAL_READER: 40,
	SQLITE_FCNTL_CKSM_FILE: 41,
	SQLITE_FCNTL_RESET_CACHE: 42,
});

/** Lazily delegating SQLite database matching `bun:sqlite`'s `Database`. */
export class Database {
	#database: SqliteDatabase;

	constructor(filename = ":memory:", options?: Record<string, unknown>) {
		const DatabaseConstructor = bun.sqlite.Database;
		this.#database = new DatabaseConstructor(filename, options);
	}

	/** File path or `:memory:` of the open database. */
	get filename(): string {
		return this.#database.filename ?? "";
	}

	/** Whether a transaction is currently active. */
	get inTransaction(): boolean {
		return this.#database.inTransaction ?? false;
	}

	close(throwOnError?: boolean): void {
		this.#database.close(throwOnError);
	}

	[Symbol.dispose](): void {
		this.#database[Symbol.dispose]();
	}

	prepare<TReturn = unknown, TParams = unknown>(sql: string): SqliteStatement<TReturn, TParams> {
		return this.#database.prepare<TReturn, TParams>(sql);
	}

	query<TReturn = unknown, TParams = unknown>(sql: string): SqliteStatement<TReturn, TParams> {
		return this.#database.query<TReturn, TParams>(sql);
	}

	run(sql: string, ...params: SqliteBindings[]): SqliteChanges {
		return this.#database.run(sql, ...params);
	}

	exec(sql: string, ...params: SqliteBindings[]): void {
		this.#database.exec(sql, ...params);
	}

	transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): SqliteTransaction<Args, Result> {
		return this.#database.transaction(fn);
	}

	loadExtension(name: string, entryPoint?: string): void {
		if (!this.#database.loadExtension) throw new UnsupportedRuntimeError("bun:sqlite.loadExtension");
		this.#database.loadExtension(name, entryPoint);
	}

	serialize(name?: string): Uint8Array {
		if (!this.#database.serialize) throw new UnsupportedRuntimeError("bun:sqlite.serialize");
		return this.#database.serialize(name);
	}
}

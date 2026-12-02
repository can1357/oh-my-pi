import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "./indexed-session-storage";
import { processLocalStoreKey, SessionWriteConflictError, type SessionStoreIdentity } from "./session-storage";
import { noteSqlWriteCommitted } from "./session-storage-fallback";
import { eexist, enoent } from "./session-storage-errors";
import type { SessionTitleUpdate } from "./session-title-slot";

/**
 * Supported `bun:sql` adapter dialects. `Bun.SQL` reports this string on
 * `client.options.adapter`; we detect it once at construction and pick the
 * correct DDL / upsert / byte-slice syntax for the underlying engine.
 */
export type SqlSessionStorageAdapter = "postgres" | "mysql" | "sqlite";

/**
 * SQL executor shared by the pooled client and its transaction-scoped handle.
 * Bun's SQL client exposes a tagged-template API too,
 * but this implementation intentionally uses `unsafe(query, values)` because
 * the table identifier is validated and then inlined while values remain bound
 * parameters.
 */
export interface SqlSessionStorageTransaction {
	unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult>;
}

/**
 * Bun.SQL-compatible client. PostgreSQL and MySQL writes run in `transaction()`
 * so a session row and its parts change together; on SQLite the store issues
 * `BEGIN IMMEDIATE` / `COMMIT` through `unsafe()` itself and runs one call at a
 * time per client, because Bun's SQLite adapter has a single connection.
 * On PostgreSQL every write, a single statement included, runs in
 * `transaction()` and starts with `SET TRANSACTION READ WRITE`, which takes
 * effect only as the first statement of a real transaction block, so a
 * wrapper's `transaction()` must open a real transaction before it calls the
 * callback (one that only calls the callback silently loses `READ WRITE`).
 * Such a wrapper also loses the start-up lock: in autocommit,
 * `pg_advisory_xact_lock` is released when its own statement ends, so stores
 * that start together race on `CREATE TABLE` again, and no error shows it.
 */
export interface SqlSessionStorageClient extends SqlSessionStorageTransaction {
	transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void>;
	/**
	 * `Bun.SQL` exposes the parsed connection options here. We only consult
	 * `adapter` to pick the dialect; the field is typed as
	 * `string | undefined` so the real `Bun.SQL` instance type slots in
	 * without casting (it reports `string | undefined` across adapters).
	 */
	options: { adapter?: string; [key: string]: unknown };
	end?(): Promise<void>;
}

/** Array result returned by `Bun.SQL`, including MySQL mutation metadata. */
export interface SqlSessionStorageResult extends Array<unknown> {
	affectedRows?: number;
}

export interface SqlSessionStorageOptions {
	/** Connected `Bun.SQL` instance (PostgreSQL, MySQL, or SQLite). */
	client: SqlSessionStorageClient;
	/**
	 * Override the auto-detected adapter. Useful when the client is wrapped
	 * (e.g. by a pool) and `client.options.adapter` is unreliable.
	 */
	adapter?: SqlSessionStorageAdapter;
	/**
	 * Session table name. Default: `omp_session_files`; appended parts live in
	 * `<table>_parts`. Must match `[A-Za-z_][A-Za-z0-9_]{0,56}`: at most 57
	 * characters, so `<table>_parts` fits the 63-character identifier limit.
	 * Both names are inlined into prepared statements, so we accept
	 * identifier-safe inputs only (no quoted/dotted names).
	 */
	table?: string;
	/**
	 * If true, create both tables and migrate an older session table during
	 * `create()`. Default: true. With false, `create()` runs no DDL and refuses
	 * to start unless the schema docs/session.md ("SQL session storage")
	 * describes is in place; use it when the tables are owned by an external
	 * migration.
	 */
	createTable?: boolean;
}

/** A dialect-rendered statement and the names of the values it binds, in binding order. */
interface Statement {
	readonly sql: string;
	readonly params: readonly string[];
}

type StatementValues = Readonly<Record<string, string | number | null>>;

interface DialectQueries {
	createTable: string;
	createPartsTable: string;
	/** Columns added to session tables created before they existed, each run only when the column is missing. */
	addColumns: ReadonlyArray<{ column: string; ddl: string }>;
	/** Any row written before `byte_len` existed; read without locking. */
	findUnmeasured: string;
	/** Measure rows written before `byte_len` existed. */
	backfillByteLen: string;
	/** Column names of the table named `@table`; none when it does not exist. */
	columns: Statement;
	/** Warm the synchronous index from session rows only, never content. */
	loadIndex: string;
	/**
	 * One append: grow the session row's `byte_len` (taking its row lock), then
	 * insert the line as a part at the old length. PostgreSQL does both in one
	 * statement; every dialect runs its list in one transaction.
	 */
	append: readonly Statement[];
	/** The session's `byte_len`, row-locked for the rest of the transaction where the dialect can. */
	lockSize: Statement;
	/** Insert or replace the session row of a full write. */
	upsertRow: Statement;
	/** Insert the session row of a full write only when `path` has none. */
	insertRowIfMissing: Statement;
	deleteRow: Statement;
	/** Whether `path` has any parts, read without locking. */
	hasParts: Statement;
	deleteParts: Statement;
	/**
	 * Delete every session row whose path starts with `@dir` (its first `@len`
	 * characters equal it; a character comparison, not `LIKE`, so `%` and `_`
	 * stay literal and SQLite's ASCII-insensitive `LIKE` cannot match another
	 * case) and exactly those rows' parts. PostgreSQL and MySQL do both in one
	 * statement, so the parts deleted are those of the rows deleted: a row
	 * another client commits between two statements would otherwise keep its
	 * row and lose its parts under READ COMMITTED. SQLite runs the two
	 * statements inside `BEGIN IMMEDIATE`, where no other writer runs.
	 */
	deleteUnder: Statement[];
	insertPart: Statement;
	renameRow: Statement;
	renameParts: Statement;
	exists: Statement;
	/** Update indexed title metadata without touching the content. */
	updateTitle: Statement;
	/** The session row's content and every part, in one statement so they come from one snapshot. */
	readFull: Statement;
	/** Bounded head and tail bytes from the session row and the parts covering each window. */
	readSlices: Statement;
	/** The session's size and its bytes from an offset: the session row's and those of the parts covering the window. */
	readFrom: Statement;
}

interface IndexRow {
	path: string;
	byte_len: number | bigint | string | null;
	mtime_ms: number | bigint | string;
	title?: string | null;
	title_source?: string | null;
	title_updated_at?: string | null;
}

interface ColumnRow {
	column_name: string;
}

interface SizeRow {
	byte_len: number | bigint | string;
}

interface BusyTimeoutRow {
	timeout: number | bigint | string;
}

/** {@link READ_ONLY_SETTINGS} row. */
interface ReadOnlySettingsRow {
	setting: string;
	reset_val: string;
}

/** `readFull` row: kind 0 is the session row's own content, kind 1 a part. */
interface ContentRow {
	kind: number | string;
	start_offset: number | bigint | string;
	content: string;
}

/** `readSlices` row: kind 0 is the session row, kind 1 a part in the head window, kind 2 a part in the tail window. */
interface SliceRow {
	kind: number | string;
	start_offset: number | bigint | string;
	head: Uint8Array | null;
	tail: Uint8Array | null;
}

/** `readFrom` row: kind 0 is the session row (with its size), kind 1 a part covering the window. */
interface ReadFromRow {
	kind: number | string;
	start_offset: number | bigint | string;
	byte_len: number | bigint | string | null;
	bytes: Uint8Array | null;
}

const DEFAULT_TABLE = "omp_session_files";
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,56}$/;
/** Largest part a full write stores; an append stores its line as one part. */
const PART_BYTES = 1024 * 1024;
const SCHEMA_DOCS = 'docs/session.md ("SQL session storage")';
/** How long a SQLite connection waits for another process's write lock, when the client sets no wait itself. */
const SQLITE_BUSY_TIMEOUT_MS = 5000;
/** Attempts per write the database rolls back so that it can run again (see {@link isRetryableConflict}). */
const WRITE_ATTEMPTS = 5;
/**
 * Key of the PostgreSQL advisory lock every start-up statement takes (see
 * `#setup`): the ASCII bytes of "omp_sess" read as one big-endian 64-bit
 * integer, a value other users of advisory locks are unlikely to pick.
 */
const SETUP_LOCK_KEY = 0x6f6d705f73657373n;
/**
 * `default_transaction_read_only` of this PostgreSQL connection, read inside
 * each store transaction (see `#readWrite`). `setting` is the session's own
 * value; `SET TRANSACTION READ WRITE` does not change it. `reset_val` is the
 * default the backend session started from: what the database, the role, the
 * server or the backend connection's start parameters set. Three cases:
 * - `setting` on, `reset_val` off: a session set read-only over a default
 *   that is off. The store overrides it and writes.
 * - both on: the session keeps a read-only default. The store honours it and
 *   refuses with {@link READ_ONLY_REFUSAL}.
 * - `setting` off, `reset_val` on: a session turned such a default off. The
 *   store writes, as it did before it read this setting.
 * A transaction-mode pooler applies a client's start parameters and its
 * `connect_query` to the backend with `SET`, so they show as a session value,
 * which the store overrides.
 */
const READ_ONLY_SETTINGS = "SELECT setting, reset_val FROM pg_settings WHERE name = 'default_transaction_read_only'";
const READ_ONLY_REFUSAL =
	"SqlSessionStorage: this session keeps a read-only default (default_transaction_read_only = on) " +
	"that a database, role, server or connection-start setting gives it; the store overrides only " +
	"a read-only value that a session set over a default that is off, so nothing was written.";
const utf8Decoder = new TextDecoder("utf-8");
/** A read from an offset: a U+FEFF there is the text's own character, not a byte order mark. */
const utf8DecoderKeepingBom = new TextDecoder("utf-8", { ignoreBOM: true });
/**
 * Most bytes one `readFrom` piece asks for: PostgreSQL's substr takes integer
 * lengths, and no stored value reaches it (a value is at most 1 GB there).
 */
const MAX_PIECE_BYTES = 0x7fff_ffff;

/**
 * The database file a SQLite client names (`options.filename`, which `Bun.SQL`
 * sets), resolved; `undefined` for an in-memory database or a client that
 * hides it.
 */
function sqliteFile(client: SqlSessionStorageClient): string | undefined {
	const filename = client.options.filename;
	return typeof filename === "string" && filename !== "" && filename !== ":memory:"
		? path.resolve(filename)
		: undefined;
}

/** Tail of one SQLite database's call queue; see {@link sqliteQueue}. */
interface SqliteQueue {
	tail: Promise<void>;
}

const sqliteFileQueues = new Map<string, SqliteQueue>();
const sqliteClientQueues = new WeakMap<SqlSessionStorageClient, SqliteQueue>();

/**
 * The call queue every store in this process shares for `client`'s database.
 * Bun's SQLite adapter runs each client's statements on one connection, so a
 * statement issued while another call's transaction is open would join that
 * transaction. And SQLite's busy wait blocks the thread: a client of a file
 * waiting for a lock that another client in this process holds freezes the
 * process for the whole busy timeout, then fails. So calls queue per file
 * (from `options.filename`, which `Bun.SQL` sets) and the busy wait only ever
 * waits on other processes. In-memory databases, and wrappers that hide
 * `options.filename`, queue per client object.
 */
function sqliteQueue(client: SqlSessionStorageClient): SqliteQueue {
	const file = sqliteFile(client);
	if (file === undefined) {
		let queue = sqliteClientQueues.get(client);
		if (!queue) {
			queue = { tail: Promise.resolve() };
			sqliteClientQueues.set(client, queue);
		}
		return queue;
	}
	let queue = sqliteFileQueues.get(file);
	if (!queue) {
		queue = { tail: Promise.resolve() };
		sqliteFileQueues.set(file, queue);
	}
	return queue;
}

/** The adapters of a database server, which can report an identity of its own. */
type ServerAdapter = Exclude<SqlSessionStorageAdapter, "sqlite">;

/**
 * PostgreSQL: the schema the unqualified table `$1` resolves to through the
 * search path. Only the table's name is resolved there: the catalog, the
 * function and the `=` operators are named in `pg_catalog`, so a relation,
 * function or operator of the same name in a schema the role's search path
 * puts first cannot answer.
 */
const TABLE_SCHEMA_QUERY =
	"SELECT n.nspname AS schema FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace WHERE c.oid OPERATOR(pg_catalog.=) pg_catalog.to_regclass($1)";

/**
 * PostgreSQL: the cluster's system identifier (`pg_control_system()`, which
 * any role may read by default), the same on every server made from one data
 * directory. The function and the cast are named in `pg_catalog`, so a
 * function or type of that name in a schema the role's search path puts
 * first cannot answer for them.
 */
const PG_SERVER_IDENTITY_QUERY = "SELECT system_identifier::pg_catalog.text AS id FROM pg_catalog.pg_control_system()";

/**
 * MySQL: the server UUID, kept in the data directory's `auto.cnf`;
 * `SHOW VARIABLES` needs no privilege. MariaDB has no `server_uuid` and
 * returns no row.
 */
const MYSQL_SERVER_IDENTITY_QUERY = "SHOW GLOBAL VARIABLES WHERE Variable_name = 'server_uuid'";

/**
 * Per database, the SQLSTATEs with which a server refuses its identity to
 * this user, so the store is named without it: PostgreSQL
 * `insufficient_privilege` (a role refused `pg_control_system()`),
 * `undefined_function` and `feature_not_supported` (a server without it);
 * MySQL `syntax_error_or_access_rule_violation` (a server that rejects the
 * statement).
 */
const IDENTITY_REFUSED_SQLSTATES: Record<ServerAdapter, ReadonlySet<string>> = {
	postgres: new Set(["42501", "42883", "0A000"]),
	mysql: new Set(["42000"]),
};

/**
 * MySQL errors in class 42000 that refuse for now, not the identity:
 * `ER_TOO_MANY_USER_CONNECTIONS` (1203, the server-wide
 * `max_user_connections` setting) and `ER_USER_LIMIT_REACHED` (1226, any
 * limit set on the account, such as `MAX_USER_CONNECTIONS` or
 * `MAX_QUERIES_PER_HOUR`). They fail the start, as any other start-up query
 * that meets them does.
 */
const MYSQL_TRANSIENT_ERRNOS: ReadonlySet<number> = new Set([1203, 1226]);

/** Whether `err`, with SQLSTATE `state`, is `adapter`'s server refusing its identity to this user. */
function refusesIdentity(adapter: ServerAdapter, err: Error, state: string): boolean {
	if (!IDENTITY_REFUSED_SQLSTATES[adapter].has(state)) return false;
	const errno = adapter === "mysql" && err instanceof SQL.MySQLError ? err.errno : undefined;
	return errno === undefined || !MYSQL_TRANSIENT_ERRNOS.has(errno);
}

/** Five digits or upper-case letters: the SQL standard's SQLSTATE, which PostgreSQL and MySQL both send. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * The SQLSTATE a database server refused with, when the driver read one: Bun
 * keeps PostgreSQL's as `errno` and MySQL's as `sqlState`. Each driver gives
 * every server refusal one `code` (`ERR_POSTGRES_SERVER_ERROR`,
 * `ERR_MYSQL_SERVER_ERROR`), so the SQLSTATE is what tells a server that
 * refuses for now (PostgreSQL 57P03, starting up; 53300, no connection slot
 * left) from one that will keep refusing (28P01, a password it rejects).
 */
export function serverSqlState(error: Error): string | undefined {
	const state =
		error instanceof SQL.PostgresError ? error.errno : error instanceof SQL.MySQLError ? error.sqlState : undefined;
	return state !== undefined && SQLSTATE.test(state) ? state : undefined;
}

/**
 * The store identity of `table` through `client`, before PostgreSQL's schema
 * is known; see {@link SqlSessionStorageBackend.identity}. Keys a client that
 * names no file or server by the client object, as {@link sqliteQueue} does,
 * so stores on one in-memory database share it and no other store does.
 */
function clientStoreIdentity(
	client: SqlSessionStorageClient,
	adapter: SqlSessionStorageAdapter,
	table: string,
): SessionStoreIdentity {
	const { hostname, port, database } = client.options;
	if (adapter === "sqlite") {
		const file = sqliteFile(client);
		if (file !== undefined) return { key: `sql:sqlite:${file}:${table}`, shared: true };
	} else if (typeof hostname === "string" && hostname !== "" && typeof database === "string" && database !== "") {
		return { key: `sql:${adapter}:${hostname}:${String(port ?? "")}/${database}:${table}`, shared: true };
	}
	return { key: `sql:${adapter}:${processLocalStoreKey(client)}:${table}`, shared: false };
}

function detectAdapter(client: SqlSessionStorageClient): SqlSessionStorageAdapter {
	const reported = String(client.options?.adapter ?? "").toLowerCase();
	if (reported === "postgres" || reported === "postgresql" || reported === "pg") return "postgres";
	if (reported === "mysql" || reported === "mariadb") return "mysql";
	if (reported === "sqlite" || reported === "sqlite3") return "sqlite";
	throw new Error(
		`SqlSessionStorage: unable to infer adapter from client.options.adapter=${JSON.stringify(reported)}. ` +
			`Pass an explicit \`adapter\` option ("postgres" | "mysql" | "sqlite").`,
	);
}

/**
 * Render `@name` markers as the dialect's placeholders: numbered and reused
 * on PostgreSQL (`$1`) and SQLite (`?1`), one positional `?` per use on MySQL.
 */
function statement(adapter: SqlSessionStorageAdapter, template: string): Statement {
	const params: string[] = [];
	const sql = template.replace(/@(\w+)/g, (_marker, name: string) => {
		if (adapter === "mysql") {
			params.push(name);
			return "?";
		}
		let index = params.indexOf(name);
		if (index < 0) index = params.push(name) - 1;
		return adapter === "postgres" ? `$${index + 1}` : `?${index + 1}`;
	});
	return { sql, params };
}

function run(
	executor: SqlSessionStorageTransaction,
	query: Statement,
	values: StatementValues,
): Promise<SqlSessionStorageResult> {
	return executor.unsafe(
		query.sql,
		query.params.map(name => {
			const value = values[name];
			if (value === undefined) throw new Error(`SqlSessionStorage: no value bound for @${name}`);
			return value;
		}),
	);
}

function buildQueries(adapter: SqlSessionStorageAdapter, table: string): DialectQueries {
	const parts = `${table}_parts`;
	const sql = (template: string): Statement => statement(adapter, template);
	const mysql = adapter === "mysql";
	const integer = adapter === "sqlite" ? "INTEGER" : "BIGINT";
	const mysqlTable = ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin";
	const contentBytes = {
		postgres: "convert_to(content, 'UTF8')",
		mysql: "cast(content AS binary)",
		sqlite: "cast(content AS blob)",
	}[adapter];
	const contentByteLength = {
		postgres: "octet_length(content)",
		mysql: "length(content)",
		sqlite: "length(cast(content AS blob))",
	}[adapter];
	const emptyBytes = { postgres: "''::bytea", mysql: "cast('' AS binary)", sqlite: "x''" }[adapter];
	const greatest = adapter === "sqlite" ? "max" : "greatest";
	// PostgreSQL's substr takes integer positions; offsets within one value always fit.
	const position = (expr: string): string => (adapter === "postgres" ? `CAST(${expr} AS integer)` : expr);
	// PostgreSQL types a bare parameter from its first use; offsets past 2^31 need bigint.
	const bigint = (expr: string): string => (adapter === "postgres" ? `CAST(${expr} AS bigint)` : expr);
	const rowColumns = "path, content, mtime_ms, title, title_source, title_updated_at, byte_len";
	const rowValues = "@path, '', @mtime, @title, @title_source, @title_updated_at, @len";
	const appendRow = `INSERT INTO ${table} (path, content, mtime_ms, byte_len) VALUES (@path, '', @mtime, @len) `;
	// Scalar subqueries rather than a CTE, so MySQL 5.7 runs this too.
	const tailStart = `(SELECT byte_len FROM ${table} WHERE path = @path) - @suffix`;

	return {
		createTable: mysql
			? `CREATE TABLE IF NOT EXISTS ${table} (` +
				`path VARCHAR(512) NOT NULL PRIMARY KEY, ` +
				`content LONGTEXT NOT NULL, ` +
				`mtime_ms BIGINT NOT NULL, ` +
				`title TEXT NULL, ` +
				`title_source VARCHAR(16) NULL, ` +
				`title_updated_at VARCHAR(64) NULL, ` +
				`byte_len BIGINT NULL` +
				mysqlTable
			: `CREATE TABLE IF NOT EXISTS ${table} (` +
				`path TEXT PRIMARY KEY, ` +
				`content TEXT NOT NULL, ` +
				`mtime_ms ${integer} NOT NULL, ` +
				`title TEXT, ` +
				`title_source TEXT, ` +
				`title_updated_at TEXT, ` +
				`byte_len ${integer}` +
				`)`,
		createPartsTable: mysql
			? `CREATE TABLE IF NOT EXISTS ${parts} (` +
				`path VARCHAR(512) NOT NULL, ` +
				`start_offset BIGINT NOT NULL, ` +
				`content LONGTEXT NOT NULL, ` +
				`PRIMARY KEY (path, start_offset)` +
				mysqlTable
			: `CREATE TABLE IF NOT EXISTS ${parts} (` +
				`path TEXT NOT NULL, ` +
				`start_offset ${integer} NOT NULL, ` +
				`content TEXT NOT NULL, ` +
				`PRIMARY KEY (path, start_offset)` +
				`)`,
		addColumns: [
			{ column: "title", ddl: `ALTER TABLE ${table} ADD COLUMN title TEXT${mysql ? " NULL" : ""}` },
			{
				column: "title_source",
				ddl: `ALTER TABLE ${table} ADD COLUMN title_source ${mysql ? "VARCHAR(16) NULL" : "TEXT"}`,
			},
			{
				column: "title_updated_at",
				ddl: `ALTER TABLE ${table} ADD COLUMN title_updated_at ${mysql ? "VARCHAR(64) NULL" : "TEXT"}`,
			},
			{ column: "byte_len", ddl: `ALTER TABLE ${table} ADD COLUMN byte_len ${integer}${mysql ? " NULL" : ""}` },
		],
		findUnmeasured: `SELECT 1 AS unmeasured FROM ${table} WHERE byte_len IS NULL LIMIT 1`,
		backfillByteLen: `UPDATE ${table} SET byte_len = ${contentByteLength} WHERE byte_len IS NULL`,
		columns: sql(
			{
				postgres:
					"SELECT attname AS column_name FROM pg_catalog.pg_attribute " +
					"WHERE attrelid OPERATOR(pg_catalog.=) pg_catalog.to_regclass(@table) " +
					"AND attnum OPERATOR(pg_catalog.>) 0 AND NOT attisdropped",
				mysql:
					"SELECT column_name AS column_name FROM information_schema.columns " +
					"WHERE table_schema = DATABASE() AND table_name = @table",
				sqlite: "SELECT name AS column_name FROM pragma_table_info(@table)",
			}[adapter],
		),
		loadIndex: `SELECT path, mtime_ms, byte_len, title, title_source, title_updated_at FROM ${table}`,
		append:
			adapter === "postgres"
				? [
						sql(
							`WITH s AS (${appendRow}` +
								`ON CONFLICT (path) DO UPDATE SET byte_len = ${table}.byte_len + excluded.byte_len, ` +
								`mtime_ms = excluded.mtime_ms RETURNING byte_len) ` +
								`INSERT INTO ${parts} (path, start_offset, content) ` +
								`SELECT @path, s.byte_len - @len, @content FROM s WHERE @len > 0`,
						),
					]
				: [
						sql(
							appendRow +
								(mysql
									? "ON DUPLICATE KEY UPDATE byte_len = byte_len + @len, mtime_ms = @mtime"
									: `ON CONFLICT (path) DO UPDATE SET byte_len = ${table}.byte_len + excluded.byte_len, ` +
										"mtime_ms = excluded.mtime_ms"),
						),
						sql(
							`INSERT INTO ${parts} (path, start_offset, content) ` +
								`SELECT path, byte_len - @len, @content FROM ${table} WHERE path = @path AND @len > 0`,
						),
					],
		lockSize: sql(`SELECT byte_len FROM ${table} WHERE path = @path${adapter === "sqlite" ? "" : " FOR UPDATE"}`),
		upsertRow: sql(
			`INSERT INTO ${table} (${rowColumns}) VALUES (${rowValues}) ` +
				(mysql
					? "ON DUPLICATE KEY UPDATE content = '', mtime_ms = @mtime, title = @title, " +
						"title_source = @title_source, title_updated_at = @title_updated_at, byte_len = @len"
					: "ON CONFLICT (path) DO UPDATE SET content = excluded.content, mtime_ms = excluded.mtime_ms, " +
						"title = excluded.title, title_source = excluded.title_source, " +
						"title_updated_at = excluded.title_updated_at, byte_len = excluded.byte_len"),
		),
		insertRowIfMissing: sql(
			mysql
				? `INSERT IGNORE INTO ${table} (${rowColumns}) VALUES (${rowValues})`
				: `INSERT INTO ${table} (${rowColumns}) VALUES (${rowValues}) ON CONFLICT (path) DO NOTHING RETURNING path`,
		),
		deleteRow: sql(`DELETE FROM ${table} WHERE path = @path`),
		hasParts: sql(`SELECT 1 AS found FROM ${parts} WHERE path = @path LIMIT 1`),
		deleteParts: sql(`DELETE FROM ${parts} WHERE path = @path`),
		deleteUnder: {
			postgres: [
				sql(
					`WITH gone AS (DELETE FROM ${table} WHERE substr(path, 1, @len) = @dir RETURNING path) ` +
						`DELETE FROM ${parts} WHERE path IN (SELECT path FROM gone)`,
				),
			],
			mysql: [
				sql(
					`DELETE r, p FROM ${table} AS r LEFT JOIN ${parts} AS p ON p.path = r.path ` +
						`WHERE substr(r.path, 1, @len) = @dir`,
				),
			],
			sqlite: [
				sql(`DELETE FROM ${parts} WHERE substr(path, 1, @len) = @dir`),
				sql(`DELETE FROM ${table} WHERE substr(path, 1, @len) = @dir`),
			],
		}[adapter],
		insertPart: sql(`INSERT INTO ${parts} (path, start_offset, content) VALUES (@path, @offset, @content)`),
		renameRow: sql(
			`UPDATE ${table} SET path = @dst, mtime_ms = @mtime WHERE path = @src${mysql ? "" : " RETURNING path"}`,
		),
		renameParts: sql(`UPDATE ${parts} SET path = @dst WHERE path = @src`),
		exists: sql(`SELECT path FROM ${table} WHERE path = @path`),
		updateTitle: sql(
			`UPDATE ${table} SET title = @title, title_source = @title_source, title_updated_at = @title_updated_at, ` +
				"mtime_ms = @mtime WHERE path = @path",
		),
		readFull: sql(
			`SELECT 0 AS kind, 0 AS start_offset, content FROM ${table} WHERE path = @path ` +
				`UNION ALL SELECT 1, start_offset, content FROM ${parts} WHERE path = @path`,
		),
		// The session row holds bytes [0, length(content)), its parts the rest.
		// A head part starts before `@prefix`; the tail starts in the last part
		// starting at or before `byte_len - @suffix` (every part when none
		// does, i.e. the tail reaches into the row's own content).
		readSlices: sql(
			`SELECT 0 AS kind, 0 AS start_offset, ` +
				`CASE WHEN @prefix > 0 THEN substr(${contentBytes}, 1, @prefix) ELSE ${emptyBytes} END AS head, ` +
				`CASE WHEN @suffix > 0 AND byte_len - @suffix < ${contentByteLength} ` +
				`THEN substr(${contentBytes}, ${position(`${greatest}(0, byte_len - @suffix) + 1`)}) ` +
				`ELSE ${emptyBytes} END AS tail FROM ${table} WHERE path = @path ` +
				`UNION ALL SELECT 1, start_offset, substr(${contentBytes}, 1, ${position("@prefix - start_offset")}), NULL ` +
				`FROM ${parts} WHERE path = @path AND start_offset < @prefix ` +
				`UNION ALL SELECT 2, start_offset, NULL, ` +
				`substr(${contentBytes}, ${position(`${greatest}(0, ${tailStart} - start_offset) + 1`)}) ` +
				`FROM ${parts} WHERE @suffix > 0 AND path = @path AND start_offset >= (` +
				`SELECT coalesce(max(start_offset), -1) FROM ${parts} WHERE path = @path AND start_offset <= ${tailStart})`,
		),
		// The session row holds bytes [0, length(content)), its parts the rest. The
		// parts read are those that end after `@offset` and start before `@end`,
		// from the last one starting at or before `@offset` (every part when none
		// does, i.e. the window starts in the row's own content). Each piece is
		// at most `@take` bytes from where the window enters it; `@row_from` is
		// the 1-based row position `@offset + 1`, clamped where the row cannot reach.
		readFrom: sql(
			`SELECT 0 AS kind, 0 AS start_offset, byte_len, ` +
				`CASE WHEN ${bigint("@offset")} < ${contentByteLength} ` +
				`THEN substr(${contentBytes}, ${position("@row_from")}, ${position("@take")}) ` +
				`ELSE ${emptyBytes} END AS bytes FROM ${table} WHERE path = @path ` +
				`UNION ALL SELECT 1, start_offset, NULL, ` +
				`substr(${contentBytes}, ${position(`${greatest}(0, ${bigint("@offset")} - start_offset) + 1`)}, ` +
				`${position("@take")}) ` +
				`FROM ${parts} WHERE path = @path AND start_offset < ${bigint("@end")} ` +
				`AND start_offset + ${contentByteLength} > ${bigint("@offset")} AND start_offset >= (` +
				`SELECT coalesce(max(start_offset), -1) FROM ${parts} WHERE path = @path ` +
				`AND start_offset <= ${bigint("@offset")})`,
		),
	};
}

function rowNumber(value: number | bigint | string): number {
	if (typeof value === "number") return value;
	if (typeof value === "bigint") return Number(value);
	return Number.parseInt(value, 10);
}
function rowTitleSource(value: string | null | undefined): SessionTitleUpdate["source"] | undefined {
	return value === "auto" || value === "user" ? value : undefined;
}
function isDuplicateColumnError(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return message.includes("duplicate column") || message.includes("already exists");
}
/** SQLite's refusal of a ROLLBACK after an error that already rolled the transaction back. */
function isNoActiveTransactionError(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return message.includes("no transaction is active");
}
/**
 * PostgreSQL `admin_shutdown` (SQLSTATE 57P01): the server ended the session
 * (`pg_terminate_backend()`, a fast shutdown) and answered the statement in
 * flight with this error instead of its result. Ending the session rolls back
 * its open transaction.
 */
function isTerminatedByServer(error: unknown): boolean {
	return error instanceof SQL.PostgresError && error.errno === "57P01";
}

/**
 * One turn of the event loop, so the driver reads what the server already
 * sent on other connections: a pooled connection the server ended leaves the
 * pool once its end is read.
 */
function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/**
 * A transaction the database rolled back so that it can run again: MySQL
 * `ER_LOCK_DEADLOCK` (errno 1213, SQLSTATE 40001), MariaDB `ER_CHECKREAD`
 * (errno 1020), or PostgreSQL `deadlock_detected` / `serialization_failure`.
 * MariaDB answers 1020 ("Record has changed since last read in table ...")
 * under `innodb_snapshot_isolation`, ON by default from MariaDB 11.6.2, when
 * a locking read or a write meets a row changed after the transaction's read
 * view was made; it rolls the transaction back, as it does a deadlock victim.
 */
function isRetryableConflict(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	const sqlState = "sqlState" in error ? error.sqlState : undefined;
	return errno === 1213 || errno === 1020 || errno === "40P01" || errno === "40001" || sqlState === "40001";
}
/**
 * A primary-key collision, as each dialect reports it: PostgreSQL
 * `unique_violation` (SQLSTATE 23505), MySQL `ER_DUP_ENTRY` (errno 1062,
 * SQLSTATE 23000), SQLite `SQLITE_CONSTRAINT_PRIMARYKEY` (extended code 1555).
 */
function isPrimaryKeyViolation(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const errno = "errno" in error ? error.errno : undefined;
	const code = "code" in error ? error.code : undefined;
	return errno === "23505" || errno === 1062 || code === "SQLITE_CONSTRAINT_PRIMARYKEY";
}

/** Concatenate a window's pieces in byte-offset order; the session row's own bytes come first. */
function joinSliceBytes(first: Uint8Array | null, pieces: Array<{ offset: number; bytes: Uint8Array | null }>): Buffer {
	pieces.sort((a, b) => a.offset - b.offset);
	const chunks: Uint8Array[] = [];
	for (const bytes of [first, ...pieces.map(piece => piece.bytes)]) {
		if (bytes) chunks.push(bytes);
	}
	return Buffer.concat(chunks);
}

/**
 * SQL-backed implementation of {@link SessionStorage} using `bun:sql`. Each
 * session JSONL file is a row of the session table keyed by `path`, holding
 * its metadata (`byte_len`, `mtime_ms`, title fields), plus rows of
 * `<table>_parts` keyed by (`path`, `start_offset`): an append inserts one
 * part, a full write replaces them with parts of at most 1 MiB. A session's
 * content is the row's `content` (non-empty only for rows an older version
 * wrote) followed by its parts in offset order. This process keeps only a
 * metadata index (`size`, `mtimeMs`) in memory for synchronous `existsSync` /
 * `statSync` / `listFilesSync` calls.
 *
 * Works against PostgreSQL, MySQL/MariaDB, and SQLite by selecting the
 * dialect-correct DDL, upsert, row-lock, byte-length, and byte-slice syntax
 * at construction.
 */
export class SqlSessionStorage extends IndexedSessionStorage {
	readonly #adapter: SqlSessionStorageAdapter;
	readonly #table: string;

	constructor(backend: SessionStorageBackend, adapter: SqlSessionStorageAdapter, table: string) {
		super(backend);
		this.#adapter = adapter;
		this.#table = table;
	}

	/**
	 * Apply the dialect-correct DDL and migration (unless `createTable: false`
	 * is set, which instead verifies the schema is in place) and warm the
	 * metadata index with every existing row. Must be awaited before passing
	 * the storage into `SessionManager.create()`.
	 */
	static async create(options: SqlSessionStorageOptions): Promise<SqlSessionStorage> {
		const backend = new SqlSessionStorageBackend(options);
		const storage = new SqlSessionStorage(backend, backend.adapter, backend.table);
		await storage.initialize();
		return storage;
	}

	get adapter(): SqlSessionStorageAdapter {
		return this.#adapter;
	}

	get table(): string {
		return this.#table;
	}
}

class SqlSessionStorageBackend implements SessionStorageBackend {
	readonly #client: SqlSessionStorageClient;
	readonly #adapter: SqlSessionStorageAdapter;
	readonly #table: string;
	readonly #q: DialectQueries;
	readonly #createTable: boolean;
	/** The shared call queue for this client's SQLite database; unset on other dialects. */
	readonly #sqliteQueue: SqliteQueue | undefined;
	/** The store named from the client's options; see {@link identity}. */
	readonly #clientIdentity: SessionStoreIdentity;
	/**
	 * What {@link init} read of a server store itself, as it ends
	 * {@link identity}'s key: the identity the server reports, and on PostgreSQL
	 * the schema the table is in.
	 */
	#storedKey: string | undefined;

	constructor(options: SqlSessionStorageOptions) {
		this.#client = options.client;
		this.#adapter = options.adapter ?? detectAdapter(options.client);
		const table = options.table ?? DEFAULT_TABLE;
		if (!IDENT_RE.test(table)) {
			throw new Error(
				`SqlSessionStorage: table name must match ${IDENT_RE.source}, at most 57 characters so ` +
					`${JSON.stringify(`${table}_parts`)} stays a valid identifier (got ${JSON.stringify(table)})`,
			);
		}
		this.#table = table;
		this.#q = buildQueries(this.#adapter, table);
		this.#createTable = options.createTable !== false;
		this.#sqliteQueue = this.#adapter === "sqlite" ? sqliteQueue(options.client) : undefined;
		this.#clientIdentity = clientStoreIdentity(options.client, this.#adapter, table);
	}

	/**
	 * The table, named by the resolved path of the database file it is in
	 * (SQLite), or by the server's host and port, the database, the identity
	 * the server reports of itself (PostgreSQL's system identifier, MySQL's
	 * server UUID) and, on PostgreSQL, the schema the table is in. All of it
	 * comes from the client's parsed options and what {@link init} read once
	 * from the server, never the user, the password or the connection string.
	 * So two independent PostgreSQL or MySQL servers reached under one host
	 * and port from one agent directory (a container's own `localhost` and the
	 * host's) are two stores. A server that reports no identity this user may
	 * read (MariaDB, a role refused `pg_control_system()`) is named by host,
	 * port and database alone. A client that names no file or server (an
	 * in-memory database, a wrapper that hides its options) gets a key of its
	 * own in this process.
	 */
	get identity(): SessionStoreIdentity {
		if (this.#storedKey === undefined) return this.#clientIdentity;
		return { key: `${this.#clientIdentity.key}${this.#storedKey}`, shared: true };
	}

	get adapter(): SqlSessionStorageAdapter {
		return this.#adapter;
	}

	get table(): string {
		return this.#table;
	}

	async init(): Promise<void> {
		await this.#exclusive(async () => {
			if (this.#adapter === "sqlite") {
				// Another process's write lock then makes this one wait instead of failing at once.
				const [setting] = (await this.#client.unsafe("PRAGMA busy_timeout")) as BusyTimeoutRow[];
				if (setting && rowNumber(setting.timeout) === 0) {
					await this.#client.unsafe(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
				}
			}
			if (!this.#createTable) {
				await this.#assertSchema();
				return;
			}
			await this.#setup(this.#q.createTable);
			// Probe before altering: PostgreSQL's ALTER TABLE waits for every open
			// transaction on the table even when the column exists.
			const columns = await this.#columns(this.#table);
			for (const { column, ddl } of this.#q.addColumns) {
				if (columns.has(column)) continue;
				try {
					await this.#setup(ddl);
				} catch (err) {
					// Another process starting at the same moment added it first.
					if (!isDuplicateColumnError(err)) throw err;
				}
			}
			// MySQL's UPDATE locks every row it scans, so a no-op backfill would
			// still wait for, and block, every write in flight.
			if ((await this.#readAgainIfTerminated(() => this.#client.unsafe(this.#q.findUnmeasured))).length > 0) {
				await this.#setup(this.#q.backfillByteLen);
			}
			await this.#setup(this.#q.createPartsTable);
		});
		const adapter = this.#adapter;
		if (this.#clientIdentity.shared && adapter !== "sqlite") this.#storedKey = await this.#readStoredKey(adapter);
	}

	/** The end of a server store's {@link identity} key, which only the server can tell; read once, at start. */
	async #readStoredKey(adapter: ServerAdapter): Promise<string> {
		const server = await this.#readServerIdentity(adapter);
		let key = server === undefined ? "" : `:server=${server}`;
		if (adapter === "postgres") {
			// The unqualified table resolves through the search path, to the first schema on it that holds the
			// table: two schemas of one database hold two stores. The name is a checked unquoted identifier, so
			// to_regclass folds it as the store's queries do.
			const [row] = (await this.#readAgainIfTerminated(() =>
				this.#client.unsafe(TABLE_SCHEMA_QUERY, [this.#table]),
			)) as Array<{ schema: unknown }>;
			key += `:schema=${String(row?.schema ?? "")}`;
		}
		return key;
	}

	/**
	 * The identity the server reports of itself, or `undefined` when it reports
	 * none or refuses it to this user ({@link IDENTITY_REFUSED_SQLSTATES}). On
	 * PostgreSQL a single 57P01 runs the read once more
	 * ({@link #readAgainIfTerminated}). Any other failure (a dropped
	 * connection, a server shutting down) rejects, so the store fails to start
	 * as it does when another start-up query fails, instead of running under
	 * another store's name.
	 */
	async #readServerIdentity(adapter: ServerAdapter): Promise<string | undefined> {
		let rows: Array<{ id?: unknown; Value?: unknown }>;
		try {
			rows = (await this.#readAgainIfTerminated(() =>
				this.#client.unsafe(adapter === "postgres" ? PG_SERVER_IDENTITY_QUERY : MYSQL_SERVER_IDENTITY_QUERY),
			)) as Array<{ id?: unknown; Value?: unknown }>;
		} catch (err) {
			const state = err instanceof Error ? serverSqlState(err) : undefined;
			if (state === undefined || !refusesIdentity(adapter, err as Error, state)) throw err;
			logger.debug("SqlSessionStorage: the server refuses its identity; naming the store without it", {
				sqlState: state,
			});
			return undefined;
		}
		const id = adapter === "postgres" ? rows[0]?.id : rows[0]?.Value;
		return id === null || id === undefined || String(id) === "" ? undefined : String(id);
	}

	/**
	 * Run one start-up statement of `init`. Stores that start at the same
	 * moment on a PostgreSQL database without the tables would race: two
	 * `CREATE TABLE IF NOT EXISTS` of one name both find no table, and one
	 * fails (SQLSTATE 23505, 42P07 or 42710). So there every start-up
	 * statement runs in its own transaction behind the start-up opening of
	 * `#readWrite`, which takes one transaction-scoped advisory lock; they run
	 * one after another, and the lock ends with the transaction. Each
	 * statement keeps its own transaction, so a duplicate-column error still
	 * fails only its own ALTER. On MySQL and SQLite the statement runs
	 * straight on the client.
	 */
	async #setup(query: string): Promise<void> {
		if (this.#adapter !== "postgres") {
			await this.#writeAlone(executor => executor.unsafe(query));
			return;
		}
		await this.#readWrite(transaction => transaction.unsafe(query), "start-up");
	}

	/**
	 * Run one write outside any store transaction: on PostgreSQL in a
	 * read-write transaction of its own (see `#readWrite`), elsewhere straight
	 * on the client. On SQLite it does not use the call queue, so the caller
	 * must already hold `#exclusive` (`init` and `updateSessionTitle` do), or
	 * the statement can join another call's `BEGIN IMMEDIATE` on SQLite's one
	 * connection.
	 */
	async #writeAlone(write: (executor: SqlSessionStorageTransaction) => Promise<unknown>): Promise<void> {
		if (this.#adapter === "postgres") await this.#readWrite(write);
		else await write(this.#client);
	}

	/**
	 * Run `work` in one PostgreSQL transaction that starts with `opening`.
	 * Used on PostgreSQL only.
	 *
	 * The write opening is `SET TRANSACTION READ WRITE`, then a read of
	 * `setting` and `reset_val` of `default_transaction_read_only` (see
	 * {@link READ_ONLY_SETTINGS}). A pooled connection can carry another
	 * client's session-level `default_transaction_read_only = on` (a
	 * transaction-mode pooler hands one backend to many clients, and a session
	 * `SET` stays on it); PostgreSQL then refuses every write, even
	 * `CREATE TABLE IF NOT EXISTS` on a table that exists (SQLSTATE 25006),
	 * but honours `READ WRITE` set as a transaction's first statement whatever
	 * that default is. The read gives three cases:
	 * - A session value over a default that is off (`setting` on, `reset_val`
	 *   off): the store overrides it, and `work` runs.
	 * - A read-only default that the backend session keeps (both on): the
	 *   store honours it. The database, the role, the server or the backend
	 *   connection's start parameters set it, so it is an operator's or a
	 *   provider's decision (a provider can make a database read-only when its
	 *   disk is nearly full). The transaction fails before `work` runs, with
	 *   nothing written.
	 * - A session that turned such a default off (`setting` off, `reset_val`
	 *   on): `work` runs, as it did before the store read this setting.
	 * A transaction-mode pooler applies a client's start parameters and its
	 * `connect_query` to the backend with `SET`, so the store overrides them
	 * like any session value. Any other answer, no row included, lets `work`
	 * run.
	 *
	 * The start-up opening (see `#setup`) adds `READ COMMITTED` before the
	 * read and the start-up advisory lock after it. Under a `repeatable read`
	 * default the snapshot would be taken before the lock wait, and a
	 * backfill would then fail with SQLSTATE 40001. The lock comes after the
	 * read, so an honoured default refuses before any wait.
	 *
	 * A transaction the server ended (SQLSTATE 57P01) before COMMIT was sent
	 * runs once more; a second 57P01 is the caller's.
	 */
	async #readWrite(
		work: (transaction: SqlSessionStorageTransaction) => Promise<unknown>,
		opening: "write" | "start-up" = "write",
	): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			let committing = false;
			try {
				await this.#client.transaction(async transaction => {
					await transaction.unsafe("SET TRANSACTION READ WRITE");
					if (opening === "start-up") await transaction.unsafe("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
					const [readOnly] = (await transaction.unsafe(READ_ONLY_SETTINGS)) as ReadOnlySettingsRow[];
					if (readOnly?.setting === "on" && readOnly.reset_val === "on") throw new Error(READ_ONLY_REFUSAL);
					if (opening === "start-up") await transaction.unsafe(`SELECT pg_advisory_xact_lock(${SETUP_LOCK_KEY})`);
					await work(transaction);
					committing = true;
				});
				return;
			} catch (err) {
				// A server that ended the session before COMMIT was sent (at BEGIN, or at a statement of the
				// work) rolled the transaction back: nothing of it committed, so it runs once more, on a
				// connection the pool has not seen end. Not at COMMIT: PostgreSQL can commit and then act on
				// the termination while it reads the next message, before it reports the transaction done.
				// Nor on a connection that closes without the server's 57P01 (a network fault): the statement
				// may have reached the server, and a COMMIT it ran would not be reported.
				if (attempt > 1 || committing || !isTerminatedByServer(err)) throw err;
				await nextTurn();
			}
		}
	}

	/**
	 * Run `read` once more on PostgreSQL when the server ended the session it
	 * ran on (SQLSTATE 57P01). A read changes nothing, so running it again is
	 * safe; writes go through {@link #readWrite}, which runs again only a
	 * transaction that cannot have committed.
	 */
	async #readAgainIfTerminated<T>(read: () => PromiseLike<T>): Promise<T> {
		if (this.#adapter !== "postgres") return read();
		try {
			return await read();
		} catch (err) {
			if (!isTerminatedByServer(err)) throw err;
			await nextTurn();
			return read();
		}
	}

	/**
	 * Run `task` alone on its SQLite database: every backend call of every
	 * store in this process on that database goes through one queue (see
	 * {@link sqliteQueue}). Other dialects run statements on pooled
	 * connections and need no queue.
	 */
	#exclusive<T>(task: () => Promise<T>): Promise<T> {
		const queue = this.#sqliteQueue;
		if (!queue) return task();
		const result = queue.tail.then(task);
		// The queue only orders tasks; each caller receives its own task's failure.
		queue.tail = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	/**
	 * Run `work` in one transaction. On SQLite it opens with `BEGIN IMMEDIATE`,
	 * taking the write lock up front, so a writer in another process makes it
	 * wait (busy timeout) or fail before anything ran. On PostgreSQL it starts
	 * with the write opening of `#readWrite`. On PostgreSQL and MySQL a
	 * transaction the database aborts as a deadlock victim, or on MariaDB as a
	 * write conflict, runs again; each one recomputes everything under its own
	 * locks. A refused read-only default is no conflict and does not run again.
	 */
	#transaction(work: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void> {
		if (this.#adapter === "postgres") return this.#retryConflicts(() => this.#readWrite(work));
		if (this.#adapter === "mysql") return this.#retryConflicts(() => this.#client.transaction(work));
		return this.#exclusive(async () => {
			await this.#client.unsafe("BEGIN IMMEDIATE");
			try {
				await work(this.#client);
				await this.#client.unsafe("COMMIT");
			} catch (err) {
				// A failed COMMIT (a reader in another process held the file past
				// the busy timeout) leaves the transaction open, so roll back here.
				// SQLite refuses the ROLLBACK when the error already rolled the
				// transaction back (SQLITE_FULL, SQLITE_IOERR, ...); `err` is then
				// the whole story. Any other ROLLBACK failure leaves the connection
				// inside a transaction, so it is reported beside `err`.
				try {
					await this.#client.unsafe("ROLLBACK");
				} catch (rollbackErr) {
					if (!isNoActiveTransactionError(rollbackErr)) {
						throw new AggregateError(
							[err, rollbackErr],
							"SqlSessionStorage: a SQLite transaction failed and its ROLLBACK failed too",
						);
					}
				}
				throw err;
			}
		});
	}

	async #retryConflicts(write: () => Promise<unknown>): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			try {
				await write();
				return;
			} catch (err) {
				if (attempt >= WRITE_ATTEMPTS || !isRetryableConflict(err)) throw err;
				await Bun.sleep(Math.random() * 20 * attempt);
			}
		}
	}

	/**
	 * Delete `path`'s parts inside a write transaction. On MySQL, a DELETE that
	 * matches nothing still takes a gap lock, and two transactions inserting
	 * into the gaps each other locked deadlock; so look first, without locking.
	 * Every writer of a path's parts first locks that path's session row. The
	 * look is a consistent read, and under REPEATABLE READ the transaction's
	 * first consistent read fixes its snapshot: a caller must lock the row of
	 * every path it will look at before the first look, or a part a peer
	 * commits in between is invisible to the look and is left orphaned.
	 */
	async #deleteParts(transaction: SqlSessionStorageTransaction, path: string): Promise<void> {
		if (this.#adapter === "mysql" && (await run(transaction, this.#q.hasParts, { path })).length === 0) return;
		await run(transaction, this.#q.deleteParts, { path });
	}

	/** Refuse to start against a schema an external migration has not brought up to date. */
	async #assertSchema(): Promise<void> {
		const partsTable = `${this.#table}_parts`;
		const missing: string[] = [];
		const sessionColumns = await this.#columns(this.#table);
		if (sessionColumns.size === 0) missing.push(`table ${this.#table}`);
		else if (!sessionColumns.has("byte_len")) missing.push(`column ${this.#table}.byte_len`);
		if ((await this.#columns(partsTable)).size === 0) missing.push(`table ${partsTable}`);
		if (missing.length === 0) return;
		throw new Error(
			`SqlSessionStorage: createTable is false, but the database has no ${missing.join(" and no ")}. ` +
				`Apply the schema in ${SCHEMA_DOCS}, or let create() apply it.`,
		);
	}

	async #columns(table: string): Promise<Set<string>> {
		const rows = (await this.#readAgainIfTerminated(() =>
			run(this.#client, this.#q.columns, { table }),
		)) as ColumnRow[];
		return new Set(rows.map(row => row.column_name.toLowerCase()));
	}

	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		const rows = (await this.#exclusive(() =>
			this.#readAgainIfTerminated(() => this.#client.unsafe(this.#q.loadIndex)),
		)) as IndexRow[];
		return rows.map(row => {
			if (row.byte_len === null) {
				throw new Error(
					`SqlSessionStorage: ${this.#table} row ${JSON.stringify(row.path)} has no byte_len; ` +
						`run the byte_len backfill in ${SCHEMA_DOCS}.`,
				);
			}
			return {
				path: row.path,
				size: rowNumber(row.byte_len),
				mtimeMs: rowNumber(row.mtime_ms),
				title: row.title ?? undefined,
				titleSource: rowTitleSource(row.title_source),
				titleUpdatedAt: row.title_updated_at ?? undefined,
			};
		});
	}

	async readFull(path: string): Promise<string | null> {
		const rows = (await this.#exclusive(() =>
			this.#readAgainIfTerminated(() => run(this.#client, this.#q.readFull, { path })),
		)) as ContentRow[];
		let head: string | undefined;
		const parts: Array<{ offset: number; content: string }> = [];
		for (const row of rows) {
			if (rowNumber(row.kind) === 0) head = row.content;
			else parts.push({ offset: rowNumber(row.start_offset), content: row.content });
		}
		if (head === undefined) return null;
		parts.sort((a, b) => a.offset - b.offset);
		return head + parts.map(part => part.content).join("");
	}

	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const rows = (await this.#exclusive(() =>
			this.#readAgainIfTerminated(() =>
				run(this.#client, this.#q.readSlices, { path, prefix: prefixBytes, suffix: suffixBytes }),
			),
		)) as SliceRow[];
		let session: SliceRow | undefined;
		const headParts: Array<{ offset: number; bytes: Uint8Array | null }> = [];
		const tailParts: Array<{ offset: number; bytes: Uint8Array | null }> = [];
		for (const row of rows) {
			const kind = rowNumber(row.kind);
			if (kind === 0) session = row;
			else if (kind === 1) headParts.push({ offset: rowNumber(row.start_offset), bytes: row.head });
			else tailParts.push({ offset: rowNumber(row.start_offset), bytes: row.tail });
		}
		if (!session) throw enoent(path);
		return [
			utf8Decoder.decode(joinSliceBytes(session.head, headParts)),
			utf8DecoderKeepingBom.decode(joinSliceBytes(session.tail, tailParts)),
		];
	}

	async readFrom(path: string, offset: number, maxBytes?: number): Promise<{ text: string; size: number } | null> {
		const take = Math.min(
			maxBytes === undefined ? MAX_PIECE_BYTES : Math.max(0, Math.trunc(maxBytes)),
			MAX_PIECE_BYTES,
		);
		const rows = (await this.#exclusive(() =>
			this.#readAgainIfTerminated(() =>
				run(this.#client, this.#q.readFrom, {
					path,
					offset,
					end: maxBytes === undefined ? Number.MAX_SAFE_INTEGER : Math.min(offset + take, Number.MAX_SAFE_INTEGER),
					take,
					row_from: Math.min(offset, MAX_PIECE_BYTES - 1) + 1,
				}),
			),
		)) as ReadFromRow[];
		let size: number | undefined;
		let head: Uint8Array | null = null;
		const pieces: Array<{ offset: number; bytes: Uint8Array | null }> = [];
		for (const row of rows) {
			if (rowNumber(row.kind) !== 0) {
				pieces.push({ offset: rowNumber(row.start_offset), bytes: row.bytes });
				continue;
			}
			if (row.byte_len === null) {
				throw new Error(
					`SqlSessionStorage: ${this.#table} row ${JSON.stringify(path)} has no byte_len; ` +
						`run the byte_len backfill in ${SCHEMA_DOCS}.`,
				);
			}
			size = rowNumber(row.byte_len);
			head = row.bytes;
		}
		if (size === undefined) return null;
		const bytes = joinSliceBytes(head, pieces);
		// Each piece is capped on its own; the window is capped as a whole.
		return { text: utf8DecoderKeepingBom.decode(maxBytes === undefined ? bytes : bytes.subarray(0, take)), size };
	}

	async writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		const bytes = Buffer.from(content, "utf8");
		const row = {
			path,
			mtime: mtimeMs,
			title: title?.title ?? null,
			title_source: title?.source ?? null,
			title_updated_at: title?.updatedAt ?? null,
			len: bytes.byteLength,
		};
		await this.#transaction(async transaction => {
			if (expectedSize === null) {
				const result = await run(transaction, this.#q.insertRowIfMissing, row);
				const inserted = this.#adapter === "mysql" ? result.affectedRows === 1 : result.length === 1;
				if (!inserted) throw new SessionWriteConflictError(path, null, await this.#lockSize(transaction, path));
			} else {
				// The size check reads `byte_len` under the row lock rather than
				// trusting a conditional UPDATE's row count, which MySQL reports
				// as 0 for a matched row whose values did not change.
				if (expectedSize !== undefined) {
					const actualSize = await this.#lockSize(transaction, path);
					if (actualSize !== expectedSize) throw new SessionWriteConflictError(path, expectedSize, actualSize);
				}
				await run(transaction, this.#q.upsertRow, row);
			}
			// A created session also drops parts orphaned under its path.
			await this.#deleteParts(transaction, path);
			await this.#insertParts(transaction, path, bytes);
		});
		noteSqlWriteCommitted();
	}

	async #lockSize(transaction: SqlSessionStorageTransaction, path: string): Promise<number | null> {
		const rows = (await run(transaction, this.#q.lockSize, { path })) as SizeRow[];
		const row = rows[0];
		return row ? rowNumber(row.byte_len) : null;
	}

	/** Store `bytes` as parts of at most {@link PART_BYTES}, each ending on a UTF-8 character boundary. */
	async #insertParts(transaction: SqlSessionStorageTransaction, path: string, bytes: Buffer): Promise<void> {
		for (let start = 0; start < bytes.byteLength;) {
			let end = Math.min(start + PART_BYTES, bytes.byteLength);
			// Back off continuation bytes (0b10xxxxxx) so no character straddles two parts.
			while (end < bytes.byteLength && (bytes[end] & 0xc0) === 0x80) end--;
			await run(transaction, this.#q.insertPart, {
				path,
				offset: start,
				content: bytes.toString("utf8", start, end),
			});
			start = end;
		}
	}

	async updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		await this.#exclusive(() =>
			this.#writeAlone(executor =>
				run(executor, this.#q.updateTitle, {
					path,
					title: title.title ?? null,
					title_source: title.source ?? null,
					title_updated_at: title.updatedAt,
					mtime: mtimeMs,
				}),
			),
		);
	}

	async append(path: string, line: string, mtimeMs: number): Promise<void> {
		const values = { path, content: line, mtime: mtimeMs, len: Buffer.byteLength(line, "utf8") };
		await this.#transaction(async transaction => {
			for (const query of this.#q.append) await run(transaction, query, values);
		});
		noteSqlWriteCommitted();
	}

	async truncate(path: string, mtimeMs: number): Promise<void> {
		await this.writeFull(path, "", mtimeMs);
	}

	async remove(paths: string[], dir?: string): Promise<void> {
		const under = dir === undefined ? undefined : { dir, len: [...dir].length };
		await this.#transaction(async transaction => {
			// Every row first: their locks must all be held before the first parts look (see #deleteParts).
			for (const path of paths) await run(transaction, this.#q.deleteRow, { path });
			if (under) for (const query of this.#q.deleteUnder) await run(transaction, query, under);
			for (const path of paths) await this.#deleteParts(transaction, path);
		});
	}

	async move(src: string, dst: string, mtimeMs: number, noReplace = false): Promise<void> {
		if (src === dst) {
			const rows = await this.#exclusive(() =>
				this.#readAgainIfTerminated(() => run(this.#client, this.#q.exists, { path: src })),
			);
			if (rows.length === 0) throw enoent(src);
			return;
		}
		await this.#transaction(async transaction => {
			if (!noReplace) await run(transaction, this.#q.deleteRow, { path: dst });
			// One statement renames the row, so the primary key refuses a `dst`
			// row that exists, or that another client inserts concurrently (the
			// UPDATE waits on its uncommitted key); the thrown error rolls the
			// transaction back with both paths untouched.
			let result: SqlSessionStorageResult;
			try {
				result = await run(transaction, this.#q.renameRow, { src, dst, mtime: mtimeMs });
			} catch (err) {
				if (noReplace && isPrimaryKeyViolation(err)) throw eexist(dst);
				throw err;
			}
			const moved = this.#adapter === "mysql" ? result.affectedRows === 1 : result.length === 1;
			if (!moved) throw enoent(src);
			// Both rows are locked now, before the parts look (see #deleteParts):
			// parts orphaned under `dst` go, then `src`'s follow its row.
			await this.#deleteParts(transaction, dst);
			await run(transaction, this.#q.renameParts, { src, dst });
		});
	}
}

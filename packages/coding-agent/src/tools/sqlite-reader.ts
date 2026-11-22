import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { errorMessage, formatBytes, isRecord } from "@oh-my-pi/pi-utils";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { ToolError } from "./tool-errors";
import { peekReadableFile } from "../sandbox/file-access";

const SQLITE_MAGIC = new TextEncoder().encode("SQLite format 3\0");

export function looksLikeSqlite(bytes: Uint8Array): boolean {
	return bytes.byteLength >= SQLITE_MAGIC.byteLength && SQLITE_MAGIC.every((byte, index) => bytes[index] === byte);
}

function isSqliteCantOpen(error: unknown): boolean {
	if (!(error instanceof Error) || error.name !== "SQLiteError" || !("code" in error)) return false;
	return typeof error.code === "string" && error.code.startsWith("SQLITE_CANTOPEN");
}

async function requiresWalSidecarInitialization(filePath: string): Promise<boolean> {
	const formatVersions = await Bun.file(filePath).slice(18, 20).bytes();
	if (formatVersions[0] !== 2 && formatVersions[1] !== 2) return false;
	const [walExists, shmExists] = await Promise.all([
		Bun.file(`${filePath}-wal`).exists(),
		Bun.file(`${filePath}-shm`).exists(),
	]);
	return !walExists || !shmExists;
}

function configureSqliteReadConnection(db: Database): Database {
	try {
		db.run("PRAGMA query_only = ON");
		db.run("PRAGMA busy_timeout = 3000");
		db.query("SELECT name FROM sqlite_master LIMIT 1").get();
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

/** Query-only connection for read tools (read-write only to initialize missing WAL sidecars). Run statements via
 * `db.query()`: an unfinalized `db.prepare()` statement keeps the file open (Windows then refuses to delete it). */
export async function openSqliteReadConnection(filePath: string): Promise<Database> {
	const openReadWrite = () =>
		configureSqliteReadConnection(new Database(filePath, { readwrite: true, create: false, strict: true }));
	if (await requiresWalSidecarInitialization(filePath)) return openReadWrite();
	try {
		return configureSqliteReadConnection(new Database(filePath, { readonly: true, strict: true }));
	} catch (error) {
		if (!isSqliteCantOpen(error)) throw error;
	}
	return openReadWrite();
}

const SQLITE_PATH_PATTERN = /\.(?:sqlite3?|db3?)(?=(?::|\?|$))/gi;
const DEFAULT_QUERY_LIMIT = 20;
const DEFAULT_SCHEMA_SAMPLE_LIMIT = 5;
const MAX_QUERY_LIMIT = 500;
/** Row cap for raw `?q=` SQL — protects against `SELECT *` on multi-million-row tables. */
export const MAX_RAW_QUERY_ROWS = 1000;
const MAX_RENDER_WIDTH = 120;
const MAX_COLUMN_WIDTH = 40;
/**
 * Floor for each ASCII-table column, so every cell shows at least one glyph beside the ellipsis (`Fo…`).
 * Rows with too many columns to honor it fall back to vertical blocks (#3107).
 */
const MIN_COLUMN_WIDTH = 3;
/** Per-column `" | "` separator overhead in the ASCII table. */
const COLUMN_SEPARATOR_WIDTH = 3;
/** Frame overhead added once per row (leading `"|"`). */
const TABLE_FRAME_WIDTH = 1;
/** Rows scanned at most when counting: `COUNT(*)` blocks the TUI thread, so big tables use `sqlite_stat1`. */
const ROW_COUNT_PROBE_CAP = 50_000;

type SqliteBinding = Exclude<SQLQueryBindings, Record<string, unknown>>;
type SqliteRow = Record<string, unknown>;
type RowKey = { column: string; type?: string };

interface SqliteTableInfoRow {
	name: string;
	type: string;
	pk: number;
}

export interface SqlitePathCandidate {
	sqlitePath: string;
	subPath: string;
	queryString: string;
}

export type SqliteSelector =
	| { kind: "list" }
	| { kind: "schema"; table: string; sampleLimit: number }
	| { kind: "row"; table: string; key: string }
	| { kind: "query"; table: string; limit: number; offset: number; order?: string; where?: string }
	/** `page` is set when `limit` or `offset` pages the query's rows, as they page a table. */
	| { kind: "raw"; sql: string; page?: { limit: number; offset: number } };

export type SqliteRowLookup = { kind: "pk"; column: string; type: string } | { kind: "rowid" };

/** Listing row count: `exact`, `estimate` (possibly stale `sqlite_stat1`), or `atLeast` (counting was capped). */
export type TableRowCount =
	| { kind: "exact"; rows: number }
	| { kind: "estimate"; rows: number }
	| { kind: "atLeast"; rows: number };

export interface SqliteTableSummary {
	name: string;
	count: TableRowCount;
}

function splitSqliteRemainder(remainder: string): { subPath: string; queryString: string } {
	const queryIndex = remainder.indexOf("?");
	const subPath = queryIndex === -1 ? remainder : remainder.slice(0, queryIndex);
	return {
		subPath: subPath.replace(/^:+/, ""),
		queryString: queryIndex === -1 ? "" : remainder.slice(queryIndex + 1),
	};
}

function quoteSqliteIdentifier(identifier: string): string {
	return `"${identifier.replaceAll('"', '""')}"`;
}

function sanitizeCell(value: string): string {
	return replaceTabs(value).replaceAll(/\r?\n/g, "\\n");
}

/** Tabs expanded and truncated to the render width. */
function fitLine(line: string): string {
	return truncateToWidth(replaceTabs(line), MAX_RENDER_WIDTH);
}

function stringifySqliteValue(value: unknown): string {
	if (value === null) return "NULL";
	if (value === undefined) return "";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
	if (value instanceof Uint8Array) return `<BLOB ${formatBytes(value.byteLength)}>`;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

/** Display width of `text` as a cell, clamped to the column bounds. */
function cellWidth(text: string): number {
	return Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, Bun.stringWidth(sanitizeCell(text))));
}

function padCell(value: string, width: number): string {
	const truncated = truncateToWidth(sanitizeCell(value), width);
	return `${truncated}${" ".repeat(Math.max(0, width - Bun.stringWidth(truncated)))}`;
}

/** Vertical fallback for too-wide tables, like `psql`'s expanded mode: aligned `column: value` lines per row. */
function buildVerticalBlocks(columns: string[], rows: SqliteRow[]): string {
	if (rows.length === 0) return "(no rows)";
	const nameWidth = Math.max(...columns.map(cellWidth));
	return rows
		.map((row, index) =>
			[
				`── Row ${index + 1} ──`,
				...columns.map(column =>
					fitLine(`${padCell(column, nameWidth)}: ${sanitizeCell(stringifySqliteValue(row[column]))}`),
				),
			].join("\n"),
		)
		.join("\n\n");
}

function buildAsciiTable(columns: string[], rows: SqliteRow[]): string {
	if (columns.length === 0) {
		return rows.length === 0 ? "(no rows)" : "(rows returned without named columns)";
	}
	const overhead = columns.length * COLUMN_SEPARATOR_WIDTH + TABLE_FRAME_WIDTH;
	// At the floor width the header cannot fit; every cell would collapse to an ellipsis (#3107).
	if (MIN_COLUMN_WIDTH * columns.length + overhead > MAX_RENDER_WIDTH) {
		return buildVerticalBlocks(columns, rows);
	}

	const widths = columns.map(column =>
		rows.reduce((width, row) => Math.max(width, cellWidth(stringifySqliteValue(row[column]))), cellWidth(column)),
	);
	// Shrink the widest column one cell at a time until the row fits.
	for (let total = widths.reduce((sum, width) => sum + width, overhead); total > MAX_RENDER_WIDTH; total--) {
		const widest = Math.max(...widths);
		widths[widths.indexOf(widest)] = widest - 1;
	}

	const formatRow = (cells: string[]) =>
		`| ${cells.map((cell, index) => padCell(cell, widths[index]!)).join(" | ")} |`;
	const lines = [formatRow(columns), `| ${widths.map(width => "-".repeat(width)).join(" | ")} |`];
	if (rows.length === 0) lines.push("(no rows)");
	for (const row of rows) {
		lines.push(formatRow(columns.map(column => stringifySqliteValue(row[column]))));
	}
	return lines.map(fitLine).join("\n");
}

function parsePage(params: URLSearchParams): { limit: number; offset: number } {
	const parse = (name: "limit" | "offset", min: number, fallback: number): number => {
		const value = params.get(name);
		if (value === null || value.trim().length === 0) return fallback;
		const parsed = Number.parseInt(value, 10);
		if (Number.isFinite(parsed) && parsed >= min) return parsed;
		const kind = min > 0 ? "a positive" : "a non-negative";
		throw new ToolError(`SQLite ${name} must be ${kind} integer; got '${value}'`);
	};
	return { limit: Math.min(parse("limit", 1, DEFAULT_QUERY_LIMIT), MAX_QUERY_LIMIT), offset: parse("offset", 0, 0) };
}

function getTableMasterRow(db: Database, table: string): { sql: string | null } {
	const row = db
		.query<{ sql: string | null }, [string]>(
			"SELECT sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name = ?",
		)
		.get(table);
	if (!row) throw new ToolError(`SQLite table '${table}' not found`);
	return row;
}

function getTableInfoRows(db: Database, table: string): SqliteTableInfoRow[] {
	getTableMasterRow(db, table);
	return db.query<SqliteTableInfoRow, []>(`PRAGMA table_info(${quoteSqliteIdentifier(table)})`).all();
}

/** A declared column shadows the corresponding hidden rowid alias, even when generated. */
function resolveRowIdColumn(db: Database, table: string): string {
	const columns = new Set(
		db
			.query<{ name: string }, []>(`PRAGMA table_xinfo(${quoteSqliteIdentifier(table)})`)
			.all()
			.map(column => column.name.toLowerCase()),
	);
	const alias = ["rowid", "_rowid_", "oid"].find(name => !columns.has(name));
	if (!alias) throw new ToolError(`SQLite table '${table}' shadows all ROWID aliases; row-key access is unavailable`);
	return quoteSqliteIdentifier(alias);
}

function coerceIntegerKey(key: string, label: string): number | bigint {
	const trimmed = key.trim();
	if (!/^-?\d+$/.test(trimmed)) throw new ToolError(`${label} must be an integer; got '${key}'`);
	const asNumber = Number.parseInt(trimmed, 10);
	return Number.isSafeInteger(asNumber) ? asNumber : BigInt(trimmed);
}

function coerceLookupValue(key: string, type: string): SqliteBinding {
	const normalizedType = type.trim().toUpperCase();
	if (normalizedType.includes("INT")) return coerceIntegerKey(key, `Primary key '${key}'`);
	if (["REAL", "FLOA", "DOUB"].some(affinity => normalizedType.includes(affinity))) {
		const parsed = Number(key);
		if (Number.isFinite(parsed)) return parsed;
	}
	return key;
}

/** `WHERE` predicate and binding addressing one row by primary key, or by ROWID when `pk` is null. */
function rowPredicate(
	db: Database,
	table: string,
	pk: RowKey | null,
	key: string,
): { predicate: string; binding: SqliteBinding } {
	if (pk) {
		return { predicate: `${quoteSqliteIdentifier(pk.column)} = ?`, binding: coerceLookupValue(key, pk.type ?? "") };
	}
	const binding = coerceIntegerKey(key, "SQLite ROWID");
	return { predicate: `${resolveRowIdColumn(db, table)} = ?`, binding };
}

function resolveOrderClause(order: string | undefined, columns: string[]): string {
	const trimmed = order?.trim();
	if (!trimmed) return "";
	const separatorIndex = trimmed.lastIndexOf(":");
	const column = separatorIndex === -1 ? trimmed : trimmed.slice(0, separatorIndex);
	const direction =
		separatorIndex === -1
			? "asc"
			: trimmed
					.slice(separatorIndex + 1)
					.trim()
					.toLowerCase();
	if (!columns.includes(column)) {
		throw new ToolError(`SQLite order column '${column}' not found in table schema`);
	}
	if (direction !== "asc" && direction !== "desc") {
		throw new ToolError(`SQLite order direction must be 'asc' or 'desc'; got '${direction}'`);
	}
	return ` ORDER BY ${quoteSqliteIdentifier(column)} ${direction.toUpperCase()}`;
}

const FORBIDDEN_WHERE_KEYWORD = /^(?:limit|offset|union|intersect|except|attach|detach|pragma)$/i;

/** Quoted literals (`''`/`""` escapes, possibly unterminated), identifiers/keywords, comment markers, terminators. */
const WHERE_TOKEN_PATTERN = /'(?:[^']|'')*'?|"(?:[^"]|"")*"?|[A-Za-z0-9_]+|--|\/\*|\*\/|;/g;

/**
 * Rejects SQL control syntax outside quotes that would let a `where=` clause escape the bound
 * `LIMIT ? OFFSET ?` pagination: comments, terminators, and pagination/attach/pragma keywords.
 * Raw SQL remains available through `?q=SELECT ...`.
 */
function validateWhereClause(where: string | undefined): string | undefined {
	const trimmed = where?.trim();
	if (!trimmed) return undefined;
	let hasForbiddenKeyword = false;
	for (const [token] of trimmed.matchAll(WHERE_TOKEN_PATTERN)) {
		if (token === ";" || token === "--" || token === "/*" || token === "*/") {
			throw new ToolError(
				"SQLite 'where' clause must not contain comments or statement terminators; use '?q=SELECT ...' for raw SQL",
			);
		}
		if (FORBIDDEN_WHERE_KEYWORD.test(token)) hasForbiddenKeyword = true;
	}
	if (hasForbiddenKeyword) {
		throw new ToolError(
			"SQLite 'where' clause must not contain LIMIT/OFFSET/UNION/INTERSECT/EXCEPT/ATTACH/DETACH/PRAGMA; use '?q=SELECT ...' for raw SQL",
		);
	}
	return trimmed;
}

function validateWriteColumns(
	db: Database,
	table: string,
	data: Record<string, unknown>,
): Array<[string, SqliteBinding]> {
	const columns = new Set(getTableInfoRows(db, table).map(column => column.name));
	return Object.entries(data).map(([column, value]) => {
		if (!columns.has(column)) {
			throw new ToolError(`SQLite table '${table}' has no column named '${column}'`);
		}
		if (
			value !== null &&
			typeof value !== "string" &&
			typeof value !== "number" &&
			typeof value !== "boolean" &&
			typeof value !== "bigint"
		) {
			throw new ToolError(`SQLite column '${column}' only accepts JSON scalar values or null`);
		}
		return [column, value];
	});
}

export function parseSqlitePathCandidates(filePath: string): SqlitePathCandidate[] {
	const normalized = filePath.replace(/\\/g, "/");
	// Each match ends at a distinct offset; longest database path first.
	return Array.from(normalized.matchAll(SQLITE_PATH_PATTERN), match => {
		const end = match.index + match[0].length;
		return { sqlitePath: filePath.slice(0, end), ...splitSqliteRemainder(normalized.slice(end)) };
	}).reverse();
}

/**
 * Splits of `filePath` at each `:`/`?` selector boundary, for SQLite files without a database extension
 * (`state.vscdb?q=…`, Chrome's `History:urls`). Only the file header can confirm one, so callers sniff it.
 */
export function parseSqliteSelectorBoundaryCandidates(filePath: string): SqlitePathCandidate[] {
	const normalized = filePath.replace(/\\/g, "/");
	const queryStart = normalized.indexOf("?");
	const end = queryStart === -1 ? normalized.length : queryStart + 1;
	const candidates: SqlitePathCandidate[] = [];
	for (let i = 1; i < end; i++) {
		const ch = normalized[i];
		if (ch !== ":" && ch !== "?") continue;
		// `C:/…` is a drive, `scheme://` a URL: neither ends a file path.
		if (ch === ":" && (i === 1 || normalized.startsWith("//", i + 1))) continue;
		candidates.push({ sqlitePath: filePath.slice(0, i), ...splitSqliteRemainder(normalized.slice(i)) });
	}
	return candidates.reverse();
}

export async function isSqliteFile(absolutePath: string): Promise<boolean> {
	try {
		return await peekReadableFile(absolutePath, SQLITE_MAGIC.byteLength, looksLikeSqlite);
	} catch {
		return false;
	}
}

export function parseSqliteSelector(subPath: string, queryString: string): SqliteSelector {
	const normalizedSubPath = subPath.replace(/^:+/, "").trim();
	const params = new URLSearchParams(queryString);
	const rawQuery = params.get("q");

	if (rawQuery !== null) {
		if (normalizedSubPath) {
			throw new ToolError(
				`SQLite ?q= queries run against the whole database; drop ':${normalizedSubPath}' from the path`,
			);
		}
		for (const keyName of params.keys()) {
			if (keyName !== "q" && keyName !== "limit" && keyName !== "offset") {
				throw new ToolError(`SQLite ?q= queries take only limit and offset; put '${keyName}' into the SQL`);
			}
		}
		if (!rawQuery.trim()) throw new ToolError("SQLite query parameter 'q' cannot be empty");
		if (!params.has("limit") && !params.has("offset")) return { kind: "raw", sql: rawQuery };
		return { kind: "raw", sql: rawQuery, page: parsePage(params) };
	}

	if (!normalizedSubPath) {
		if (params.size > 0) throw new ToolError("SQLite query parameters require a table selector or q=SELECT...");
		return { kind: "list" };
	}

	const separatorIndex = normalizedSubPath.indexOf(":");
	const table = separatorIndex === -1 ? normalizedSubPath : normalizedSubPath.slice(0, separatorIndex);
	const key = separatorIndex === -1 ? "" : normalizedSubPath.slice(separatorIndex + 1);
	if (!table) throw new ToolError("SQLite selectors must include a table name");

	if (key) {
		if (params.size > 0) throw new ToolError("SQLite row lookups cannot be combined with query parameters");
		return { kind: "row", table, key };
	}

	const where = validateWhereClause(params.get("where") ?? undefined);
	const order = params.get("order")?.trim() || undefined;
	// Without effective query parameters, any parameter (even an empty `where=`) is unsupported.
	const isQuery = params.has("limit") || params.has("offset") || order !== undefined || where !== undefined;
	for (const keyName of params.keys()) {
		if (!isQuery || !["limit", "offset", "order", "where"].includes(keyName)) {
			throw new ToolError(`Unsupported SQLite query parameter '${keyName}'`);
		}
	}
	if (!isQuery) return { kind: "schema", table, sampleLimit: DEFAULT_SCHEMA_SAMPLE_LIMIT };
	return { kind: "query", table, ...parsePage(params), order, where };
}

/** Per-table row estimates from `sqlite_stat1`: max of each index's parseable leading row counts. */
function loadRowEstimates(db: Database): Map<string, number> {
	const hasStat1 = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'").get();
	const estimates = new Map<string, number>();
	if (!hasStat1) return estimates;
	const stats = db.query<{ tbl: string; stat: string | null }, []>("SELECT tbl, stat FROM sqlite_stat1");
	for (const { tbl, stat } of stats.iterate()) {
		if (!stat) continue;
		const rows = Number.parseInt(stat, 10);
		if (Number.isFinite(rows) && rows > (estimates.get(tbl) ?? -Infinity)) estimates.set(tbl, rows);
	}
	return estimates;
}

/**
 * Counts a table, optionally filtered by a validated `whereClause`, reading at most `cap + 1` rows:
 * exact when ≤ `cap`, else `atLeast cap`. A filter's `LIMIT` caps matched rows, not visited ones,
 * so a filtered probe also requires the table itself to fit under `cap`; otherwise it reports
 * `atLeast 0` and `queryRows` combines that with the page's lookahead.
 */
function probeRowCount(db: Database, table: string, cap: number, whereClause = ""): TableRowCount {
	if (whereClause) {
		const estimate = loadRowEstimates(db).get(table);
		if (estimate !== undefined && estimate > cap) return { kind: "atLeast", rows: 0 };
		if (probeRowCount(db, table, cap).kind !== "exact") return { kind: "atLeast", rows: 0 };
	}
	const sql = `SELECT COUNT(*) AS count FROM (SELECT 1 FROM ${quoteSqliteIdentifier(table)}${whereClause} LIMIT ${cap + 1})`;
	const counted = db.query<{ count: number }, []>(sql).get()?.count ?? 0;
	return counted > cap ? { kind: "atLeast", rows: cap } : { kind: "exact", rows: counted };
}

export function listTables(db: Database, options: { probeCap?: number } = {}): SqliteTableSummary[] {
	const cap = options.probeCap ?? ROW_COUNT_PROBE_CAP;
	const names = db
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name COLLATE NOCASE",
		)
		.all();
	const estimates = loadRowEstimates(db);
	// Trust the planner only when it says the table is too large to count cheaply; the bounded
	// exact count also corrects a stale-low estimate.
	return names.map(({ name }) => {
		const estimate = estimates.get(name);
		const count: TableRowCount =
			estimate !== undefined && estimate > cap ? { kind: "estimate", rows: estimate } : probeRowCount(db, name, cap);
		return { name, count };
	});
}

export function getTableSchema(db: Database, table: string): string {
	const { sql } = getTableMasterRow(db, table);
	if (!sql) throw new ToolError(`SQLite schema for table '${table}' is unavailable`);
	return sql;
}

export function resolveTableRowLookup(db: Database, table: string): SqliteRowLookup {
	const primaryKeyColumns = getTableInfoRows(db, table).filter(column => column.pk > 0);
	if (primaryKeyColumns.length > 1) {
		throw new ToolError(`SQLite table '${table}' has a composite primary key; use '?where=' instead`);
	}
	const [primaryKey] = primaryKeyColumns;
	if (primaryKey) return { kind: "pk", column: primaryKey.name, type: primaryKey.type };
	if (/\bWITHOUT\s+ROWID\b/i.test(getTableSchema(db, table))) {
		throw new ToolError(`SQLite table '${table}' does not expose ROWID; use '?where=' instead`);
	}
	return { kind: "rowid" };
}

export function queryRows(
	db: Database,
	table: string,
	opts: { limit: number; offset: number; order?: string; where?: string; probeCap?: number },
): { columns: string[]; rows: Record<string, unknown>[]; totalCount: TableRowCount } {
	getTableMasterRow(db, table);
	// table_info omits generated columns; use the columns SELECT * actually returns.
	const columns = db.query<SqliteRow, []>(`SELECT * FROM ${quoteSqliteIdentifier(table)} LIMIT 0`).columnNames;
	const validatedWhere = validateWhereClause(opts.where);
	const whereClause = validatedWhere ? ` WHERE ${validatedWhere}` : "";
	const orderClause = resolveOrderClause(opts.order, columns);
	const statement = db.query<SqliteRow, SQLQueryBindings[]>(
		`SELECT * FROM ${quoteSqliteIdentifier(table)}${whereClause}${orderClause} LIMIT ? OFFSET ?`,
	);
	if (statement.paramsCount !== 2) {
		throw new ToolError(
			"SQLite where clause changed the expected pagination parameters; use q=SELECT ... for raw SQL",
		);
	}
	const cap = opts.probeCap ?? ROW_COUNT_PROBE_CAP;
	if (!Number.isSafeInteger(opts.limit) || opts.limit < 1 || !Number.isSafeInteger(opts.offset) || opts.offset < 0) {
		const totalCount = probeRowCount(db, table, cap, whereClause);
		return { columns, rows: statement.all(opts.limit, opts.offset), totalCount };
	}
	// Fetch one row past the page: a page that ends the result set knows its exact total; any
	// other page probes the remaining total with the bounded read, never a full `COUNT(*)`.
	const fetched = statement.all(opts.limit + 1, opts.offset);
	const hasMore = fetched.length > opts.limit;
	const rows = hasMore ? fetched.slice(0, opts.limit) : fetched;
	const shown = opts.offset + rows.length;
	let totalCount: TableRowCount =
		!hasMore && (rows.length > 0 || opts.offset === 0)
			? { kind: "exact", rows: shown }
			: probeRowCount(db, table, cap, whereClause);
	// The lookahead row proves one more row exists; a probe bound the page already reached could
	// not justify a continuation footer, so raise it to that fact.
	if (hasMore && totalCount.kind === "atLeast" && totalCount.rows <= shown) {
		totalCount = { kind: "atLeast", rows: shown + 1 };
	}
	return { columns, rows, totalCount };
}

function getRow(db: Database, table: string, pk: RowKey | null, key: string): Record<string, unknown> | null {
	getTableMasterRow(db, table);
	const { predicate, binding } = rowPredicate(db, table, pk, key);
	return db
		.query<SqliteRow, SQLQueryBindings[]>(`SELECT * FROM ${quoteSqliteIdentifier(table)} WHERE ${predicate} LIMIT 1`)
		.get(binding);
}

export function getRowByKey(db: Database, table: string, pk: RowKey, key: string): Record<string, unknown> | null {
	return getRow(db, table, pk, key);
}

export function getRowByRowId(db: Database, table: string, key: string): Record<string, unknown> | null {
	return getRow(db, table, null, key);
}

/** Runs a read-only SQL query: capped at {@link MAX_RAW_QUERY_ROWS} without `page`; `truncated` says rows remain. */
export function executeReadQuery(
	db: Database,
	sql: string,
	page?: { limit: number; offset: number },
): { columns: string[]; rows: Record<string, unknown>[]; truncated: boolean } {
	const statement = db.query<SqliteRow, []>(sql);
	if (statement.paramsCount > 0) {
		throw new ToolError("SQLite raw queries do not support bound parameters");
	}
	const columns = [...statement.columnNames];
	// A query that nests as a subquery pages inside SQLite, so skipped rows are
	// never built; the newline closes a trailing `--` comment. Statements that
	// cannot nest (PRAGMA, EXPLAIN) fail to prepare, and repeated column names
	// would come back renamed (`x`, `x:1`); both skip rows while iterating.
	const limit = page?.limit ?? MAX_RAW_QUERY_ROWS;
	let rows: SqliteRow[] | undefined;
	if (page && new Set(columns).size === columns.length) {
		let paged: Statement<SqliteRow, [number, number]> | undefined;
		try {
			paged = db.query(`SELECT * FROM (\n${sql.replace(/[\s;]+$/, "")}\n) LIMIT ? OFFSET ?`);
		} catch {}
		rows = paged?.all(limit + 1, page.offset);
	}
	if (!rows) {
		rows = [];
		let skip = page?.offset ?? 0;
		for (const row of statement.iterate()) {
			if (skip > 0) {
				skip--;
				continue;
			}
			rows.push(row);
			if (rows.length > limit) break;
		}
	}
	// One row past `limit` is fetched only to learn whether more remain.
	const truncated = rows.length > limit;
	return { columns, rows: truncated ? rows.slice(0, limit) : rows, truncated };
}

function runWrite(db: Database, sql: string, bindings: SqliteBinding[]): number {
	return db.query<SqliteRow, SQLQueryBindings[]>(sql).run(...bindings).changes;
}

export function insertRow(db: Database, table: string, data: Record<string, unknown>): void {
	const entries = validateWriteColumns(db, table, data);
	const target = quoteSqliteIdentifier(table);
	if (entries.length === 0) {
		db.run(`INSERT INTO ${target} DEFAULT VALUES`);
		return;
	}
	const columns = entries.map(([column]) => quoteSqliteIdentifier(column)).join(", ");
	const placeholders = entries.map(() => "?").join(", ");
	runWrite(
		db,
		`INSERT INTO ${target} (${columns}) VALUES (${placeholders})`,
		entries.map(([, value]) => value),
	);
}

function updateRow(db: Database, table: string, pk: RowKey | null, key: string, data: Record<string, unknown>): number {
	const entries = validateWriteColumns(db, table, data);
	if (entries.length === 0) throw new ToolError("SQLite updates require at least one column value");
	const { predicate, binding } = rowPredicate(db, table, pk, key);
	const assignments = entries.map(([column]) => `${quoteSqliteIdentifier(column)} = ?`).join(", ");
	return runWrite(db, `UPDATE ${quoteSqliteIdentifier(table)} SET ${assignments} WHERE ${predicate}`, [
		...entries.map(([, value]) => value),
		binding,
	]);
}

export function updateRowByKey(
	db: Database,
	table: string,
	pk: RowKey,
	key: string,
	data: Record<string, unknown>,
): number {
	return updateRow(db, table, pk, key, data);
}

export function updateRowByRowId(db: Database, table: string, key: string, data: Record<string, unknown>): number {
	return updateRow(db, table, null, key, data);
}

function deleteRow(db: Database, table: string, pk: RowKey | null, key: string): number {
	getTableMasterRow(db, table);
	const { predicate, binding } = rowPredicate(db, table, pk, key);
	return runWrite(db, `DELETE FROM ${quoteSqliteIdentifier(table)} WHERE ${predicate}`, [binding]);
}

export function deleteRowByKey(db: Database, table: string, pk: RowKey, key: string): number {
	return deleteRow(db, table, pk, key);
}

export function deleteRowByRowId(db: Database, table: string, key: string): number {
	return deleteRow(db, table, null, key);
}

/**
 * The `write` tool's row write into the existing database at `dbPath`: empty `content` deletes the
 * row `key`, a JSON5 object updates it (or inserts one when `key` is absent). Returns the result
 * line; throws `ToolError` for bad input and the driver's error (`ENOENT` included) otherwise.
 * Shared by the tool and the sandbox host, which runs it contained.
 */
export function writeSqliteRow(dbPath: string, table: string, key: string | undefined, content: string): string {
	using db = new Database(dbPath, { create: false, strict: true });
	db.run("PRAGMA busy_timeout = 3000");
	// FK enforcement is per-connection and off by default; honor REFERENCES and ON DELETE/UPDATE.
	db.run("PRAGMA foreign_keys = ON");
	if (content.trim().length === 0) {
		if (!key) throw new ToolError("SQLite deletes require a row key in the path");
		const lookup = resolveTableRowLookup(db, table);
		const deleted = lookup.kind === "pk" ? deleteRowByKey(db, table, lookup, key) : deleteRowByRowId(db, table, key);
		return deleted > 0 ? `Deleted row '${key}' from ${table}` : `No row deleted from ${table} for key '${key}'`;
	}
	let row: unknown;
	try {
		row = Bun.JSON5.parse(content);
	} catch (error) {
		throw new ToolError(`SQLite write content must be valid JSON5: ${errorMessage(error)}`);
	}
	if (!isRecord(row)) throw new ToolError("SQLite write content must be a JSON object");
	if (!key) {
		insertRow(db, table, row);
		return `Inserted row into ${table}`;
	}
	const lookup = resolveTableRowLookup(db, table);
	const updated =
		lookup.kind === "pk" ? updateRowByKey(db, table, lookup, key, row) : updateRowByRowId(db, table, key, row);
	return updated > 0 ? `Updated row '${key}' in ${table}` : `No row updated in ${table} for key '${key}'`;
}

/** "N more rows" phrase for rows behind `shown` (`N+` / `~N` for capped or estimated counts); null when none remain. */
export function formatRemainingRows(count: TableRowCount, shown: number): string | null {
	const remaining = count.rows - shown;
	if (remaining <= 0) return null;
	const marker = count.kind === "atLeast" ? "+" : count.kind === "estimate" ? "~" : "";
	return `${remaining}${marker} more rows`;
}

export function renderTableList(tables: SqliteTableSummary[]): string {
	if (tables.length === 0) return "(no tables)";
	return tables
		.map(({ name, count }) => {
			const rows =
				count.kind === "estimate" ? `~${count.rows}` : count.kind === "atLeast" ? `${count.rows}+` : count.rows;
			return fitLine(`${name} (${rows} rows)`);
		})
		.join("\n");
}

export function renderSchema(
	createSql: string,
	sampleRows: { columns: string[]; rows: Record<string, unknown>[] },
): string {
	const schema = createSql.split("\n").map(fitLine).join("\n");
	return [schema, "", "Sample rows:", buildAsciiTable(sampleRows.columns, sampleRows.rows)].join("\n");
}

export function renderRow(row: Record<string, unknown>): string {
	const entries = Object.entries(row);
	if (entries.length === 0) return "(no columns)";
	return entries.map(([column, value]) => fitLine(`${column}: ${stringifySqliteValue(value)}`)).join("\n");
}

export function renderTable(
	columns: string[],
	rows: Record<string, unknown>[],
	meta: {
		totalCount: TableRowCount;
		offset: number;
		limit: number;
		table: string;
		dbPath: string;
		where?: string;
		order?: string;
	},
): string {
	const table = buildAsciiTable(columns, rows);
	const nextOffset = meta.offset + rows.length;
	const remaining = formatRemainingRows(meta.totalCount, nextOffset);
	if (remaining === null) return table;
	const params = new URLSearchParams({ limit: String(meta.limit), offset: String(nextOffset) });
	if (meta.where !== undefined) params.set("where", meta.where);
	if (meta.order !== undefined) params.set("order", meta.order);
	// Keep the full selector usable even when an encoded filter exceeds the table's width.
	return `${table}\n${replaceTabs(`[${remaining}; append :${meta.table}?${params} to the database path to continue]`)}`;
}

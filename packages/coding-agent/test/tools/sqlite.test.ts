import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import * as sqliteReader from "@oh-my-pi/pi-coding-agent/tools/sqlite-reader";
import {
	listTables,
	parseSqlitePathCandidates,
	parseSqliteSelector,
	queryRows,
	renderTable,
	renderTableList,
} from "@oh-my-pi/pi-coding-agent/tools/sqlite-reader";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { installSqliteLockShim } from "@oh-my-pi/pi-natives/sqlite-locks";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

function createSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		...overrides,
	} as ToolSession;
}

/** Reads `target` through the read tool and returns its text. */
async function readText(tool: ReadTool, target: string): Promise<string> {
	const result = await tool.execute("sqlite-read", { path: target });
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("\n");
}

/** An in-memory database built by `sql`. */
function memDb(sql: string): Database {
	const db = new Database(":memory:");
	db.run(sql);
	return db;
}

/** `rows` sequential ids in table `name`, built with a recursive CTE. */
const seqInsert = (table: string, rows: number, select: string) =>
	`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ${rows}) INSERT INTO ${table} SELECT ${select} FROM seq`;

function withReadonly<T>(dbPath: string, query: (db: Database) => T): T {
	const db = new Database(dbPath, { readonly: true });
	try {
		return query(db);
	} finally {
		db.close();
	}
}

const pageOpts = (table: string, rows: number, kind: "exact" | "atLeast" = "exact", offset = 0, limit = 20) => ({
	totalCount: { kind, rows },
	offset,
	limit,
	table,
	dbPath: `${table}.db`,
});

/**
 * Builds the fixture database once in memory and serializes it to bytes. Tests stamp these bytes onto disk with a
 * single write instead of re-running the table creation and inserts per test.
 */
function buildFixtureBytes(): Uint8Array {
	const db = memDb(`
		CREATE TABLE users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			email TEXT NOT NULL,
			status TEXT NOT NULL,
			created INTEGER NOT NULL
		);
		CREATE TABLE slugs (slug TEXT PRIMARY KEY, title TEXT NOT NULL);
		CREATE TABLE notes (body TEXT NOT NULL);
		CREATE TABLE composite (
			team_id INTEGER NOT NULL,
			user_id INTEGER NOT NULL,
			value TEXT NOT NULL,
			PRIMARY KEY (team_id, user_id)
		);
		CREATE TABLE wide_rows (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
		INSERT INTO slugs VALUES ('welcome', 'Welcome'), ('about', 'About');
		INSERT INTO notes VALUES ('First note'), ('Second note'), ('Third; note');
		INSERT INTO composite VALUES (1, 2, 'pair');
	`);
	try {
		const insertUser = db.prepare("INSERT INTO users (name, email, status, created) VALUES (?, ?, ?, ?)");
		const users = ["Alice", "Bob", "Carol", "Dave", "Eve", "Frank"];
		users.forEach((name, i) => {
			insertUser.run(
				name,
				`${name.toLowerCase()}@example.com`,
				i % 2 === 0 || i === 5 ? "active" : "inactive",
				i + 1,
			);
		});
		db.prepare("INSERT INTO wide_rows (id, payload) VALUES (?, ?)").run(1, "x".repeat(320));
		return db.serialize();
	} finally {
		db.close();
	}
}

describe("SQLite tool support", () => {
	let tmpDir: string;
	let sqlitePath: string;
	let fixtureBytes: Uint8Array;
	let readTool: ReadTool;
	let writeTool: WriteTool;
	let originalEditVariant: string | undefined;
	const read = (target: string) => readText(readTool, target);
	const write = (target: string, content: string) => writeTool.execute("sqlite-write", { path: target, content });

	// Most tests only read the shared fixture; tests that mutate a database stamp their own copy.
	async function stampFreshDb(name: string): Promise<string> {
		const dbPath = path.join(tmpDir, name);
		await Bun.write(dbPath, fixtureBytes);
		return dbPath;
	}

	/** A WAL database whose writer checkpointed and removed its sidecar files. */
	async function stampCleanWalDb(name: string): Promise<string> {
		const dbPath = path.join(tmpDir, name);
		const db = new Database(`${dbPath}.source`);
		try {
			db.run("PRAGMA journal_mode = WAL");
			db.run("CREATE TABLE entries (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
			db.prepare("INSERT INTO entries (value) VALUES (?)").run("persisted");
			db.run("PRAGMA wal_checkpoint(TRUNCATE)");
		} finally {
			db.close();
		}
		await fs.copyFile(`${dbPath}.source`, dbPath);
		return dbPath;
	}

	beforeAll(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sqlite-tool-test-"));
		originalEditVariant = Bun.env.PI_EDIT_VARIANT;
		Bun.env.PI_EDIT_VARIANT = "replace";
		fixtureBytes = buildFixtureBytes();
		sqlitePath = await stampFreshDb("app.sqlite");
		const session = createSession(tmpDir);
		readTool = new ReadTool(session);
		writeTool = new WriteTool(session);
	});

	afterAll(async () => {
		if (originalEditVariant === undefined) delete Bun.env.PI_EDIT_VARIANT;
		else Bun.env.PI_EDIT_VARIANT = originalEditVariant;
		await removeWithRetries(tmpDir);
	});

	it("parses SQLite path candidates at the extension boundary", () => {
		expect(parseSqlitePathCandidates("data/app.db:users?limit=5")).toEqual([
			{ sqlitePath: "data/app.db", subPath: "users", queryString: "limit=5" },
		]);
		expect(parseSqlitePathCandidates("data/app.sqlite")).toEqual([
			{ sqlitePath: "data/app.sqlite", subPath: "", queryString: "" },
		]);
	});

	it("parses SQLite selectors for row, query, and raw modes", () => {
		expect(parseSqliteSelector("users:42", "")).toEqual({ kind: "row", table: "users", key: "42" });
		expect(parseSqliteSelector("users", "limit=2&offset=3&order=created:desc")).toEqual({
			kind: "query",
			table: "users",
			limit: 2,
			offset: 3,
			order: "created:desc",
			where: undefined,
		});
		expect(parseSqliteSelector("", "q=SELECT%201")).toEqual({ kind: "raw", sql: "SELECT 1" });
		expect(parseSqliteSelector("", "q=SELECT%201&limit=5&offset=10")).toEqual({
			kind: "raw",
			sql: "SELECT 1",
			page: { limit: 5, offset: 10 },
		});
	});

	it("rejects query parameters without a table selector or combined with a row lookup", () => {
		expect(() => parseSqliteSelector("", "limit=5")).toThrow(
			"SQLite query parameters require a table selector or q=SELECT...",
		);
		expect(() => parseSqliteSelector("users:42", "limit=5")).toThrow(
			"SQLite row lookups cannot be combined with query parameters",
		);
	});

	it("preserves literal + in ?q= and ?where= selectors while decoding percent escapes", async () => {
		expect(parseSqliteSelector("", "q=SELECT id+10 FROM users")).toEqual({
			kind: "raw",
			sql: "SELECT id+10 FROM users",
		});
		expect(parseSqliteSelector("", "q=SELECT%20id%2B10%20FROM%20users")).toEqual({
			kind: "raw",
			sql: "SELECT id+10 FROM users",
		});
		expect(parseSqliteSelector("users", "where=id+1>2&limit=2")).toEqual({
			kind: "query",
			table: "users",
			limit: 2,
			offset: 0,
			order: undefined,
			where: "id+1>2",
		});
		expect(parseSqliteSelector("users", "where=id%2B1%3E2&limit=2")).toEqual({
			kind: "query",
			table: "users",
			limit: 2,
			offset: 0,
			order: undefined,
			where: "id+1>2",
		});

		const raw = await read(`${sqlitePath}?q=SELECT id+10 FROM users ORDER BY id`);
		expect(raw).toMatch(/\|\s+11\s+\|/);
		expect(raw).toMatch(/\|\s+16\s+\|/);

		const like = await read(`${sqlitePath}?q=SELECT%20name%20FROM%20users%20WHERE%20name%20LIKE%20'A%'`);
		expect(like).toContain("Alice");
		expect(like).not.toContain("Bob");

		const first = await read(`${sqlitePath}:users?where=id+1>2&limit=2`);
		expect(first).toContain("Bob");
		expect(first).toContain("Carol");
		expect(first).not.toContain("Alice");
		const whereSuffix = /append (:[^\n]+?) to the database path to continue/.exec(first)?.[1];
		expect(whereSuffix).toBeDefined();
		const whereSecond = await read(`${sqlitePath}${whereSuffix}`);
		expect(whereSecond).toContain("Dave");
		expect(whereSecond).toContain("Eve");
		expect(whereSecond).not.toContain("Bob");

		const qFirst = await read(`${sqlitePath}?q=SELECT id+10 FROM users ORDER BY id&limit=2&offset=0`);
		expect(qFirst).toMatch(/\|\s+11\s+\|/);
		expect(qFirst).toMatch(/\|\s+12\s+\|/);
		const qNext = /append \?(\S+) to the database path/.exec(qFirst)?.[1];
		expect(qNext).toBeDefined();
		const qSecond = await read(`${sqlitePath}?${qNext}`);
		expect(qSecond).toMatch(/\|\s+13\s+\|/);
		expect(qSecond).toMatch(/\|\s+14\s+\|/);
		expect(qSecond).not.toMatch(/\|\s+11\s+\|/);
	});

	it("rejects where= clauses that bypass pagination and raw queries with table-only parameters", () => {
		for (const [query, error] of [
			["where=1=1 LIMIT 1000000 --&limit=2&offset=0", /comments or statement terminators/i],
			["where=status='active' LIMIT 1", /LIMIT\/OFFSET\/UNION/i],
			["where=1=1; DROP TABLE users", /comments or statement terminators/i],
		] as const) {
			expect(() => parseSqliteSelector("users", query)).toThrow(error);
		}
		expect(() => parseSqliteSelector("users", "q=SELECT%201")).toThrow("drop ':users' from the path");
		expect(() => parseSqliteSelector("", "q=SELECT%201&where=id=1")).toThrow("put 'where' into the SQL");
	});

	it("lists tables by extension or SQLite header, excluding internal tables, and reads other .db files as text", async () => {
		const listing = await read(sqlitePath);
		for (const part of ["users (6 rows)", "slugs (2 rows)", "notes (3 rows)"]) expect(listing).toContain(part);
		expect(listing).not.toContain("sqlite_sequence");

		expect(await read(await stampFreshDb("app.db"))).toContain("users (6 rows)");
		const vscdb = await stampFreshDb("state.vscdb");
		expect(await read(vscdb)).toContain("users (6 rows)");
		expect(await read(`${vscdb}:users`)).toContain("CREATE TABLE");
		expect(await read(`${vscdb}?q=SELECT count(*) AS n FROM users`)).toContain("6");

		const invalid = path.join(tmpDir, "thumbs.db");
		await Bun.write(invalid, "not sqlite\nstill text\n");
		expect(await read(invalid)).toContain("not sqlite");
	});

	it("reads a clean WAL database after its writer removes the sidecar files, query-only", async () => {
		const walPath = await stampCleanWalDb("clean-wal.sqlite");
		expect(await read(walPath)).toContain("entries (1 rows)");
		await expect(read(`${walPath}?q=INSERT%20INTO%20entries%20(value)%20VALUES%20('mutated')`)).rejects.toThrow();
		expect(await read(`${walPath}?q=SELECT%20COUNT(*)%20AS%20count%20FROM%20entries`)).toContain("| 1");
	});

	// Issue #15586: any in-process close of a live database or its `-shm` released the
	// connection's POSIX locks. The CLI moves SQLite onto OFD locks before its first store.
	it.skipIf(process.platform !== "linux")(
		"keeps a held WAL database's locks through raw reads and refuses overwriting it",
		async () => {
			expect(installSqliteLockShim()).toBe(true);
			const dbPath = path.join(tmpDir, "held.db");
			const held = new Database(dbPath);
			try {
				held.run("PRAGMA journal_mode = WAL");
				held.run("CREATE TABLE entries (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
				held.prepare("INSERT INTO entries (value) VALUES (?)").run("live");
				const ownLocks = async () => {
					const inodes = await Promise.all(
						[dbPath, `${dbPath}-shm`].map(async file => `:${(await fs.stat(file)).ino}`),
					);
					return (
						(await fs.readFile("/proc/locks", "utf8"))
							.split("\n")
							.map(line => line.replace("->", "").trim().split(/\s+/))
							// OFD locks carry no pid; on this test-owned file they are this process's.
							.filter(
								fields =>
									(fields[4] === String(process.pid) || fields[1] === "OFDLCK") &&
									inodes.some(ino => fields[5]?.endsWith(ino)),
							).length
					);
				};
				expect(await ownLocks()).toBe(2);
				expect(await read(dbPath)).toContain("entries (1 rows)");
				// A raw read of the live `-shm` opens and closes it through Bun.
				await read(`${dbPath}-shm:raw`);
				expect(await ownLocks()).toBe(2);
				const shmSize = (await fs.stat(`${dbPath}-shm`)).size;
				await expect(write(`${dbPath}-shm`, "overwritten")).rejects.toThrow("held open by a SQLite connection");
				expect((await fs.stat(`${dbPath}-shm`)).size).toBe(shmSize);
				expect(await ownLocks()).toBe(2);
			} finally {
				held.close();
			}
		},
	);

	it("shows table schema and sample rows", async () => {
		const text = await read(`${sqlitePath}:users`);
		expect(text).toContain("CREATE TABLE users");
		expect(text).toContain("Sample rows:");
		expect(text).toContain("Alice");
	});

	it.each(["", "?limit=2", "?order=total:desc&limit=2"])(
		"reads generated columns through the table selector %s",
		async selector => {
			const dbPath = path.join(tmpDir, `generated-${encodeURIComponent(selector)}.sqlite`);
			const db = memDb(`
				CREATE TABLE products (
					id INTEGER PRIMARY KEY,
					price INTEGER,
					quantity INTEGER,
					total INTEGER GENERATED ALWAYS AS (price * quantity) STORED,
					label TEXT GENERATED ALWAYS AS ('total-' || total) VIRTUAL
				);
				INSERT INTO products (id, price, quantity) VALUES (1, 5, 2), (2, 3, 5);
			`);
			try {
				await Bun.write(dbPath, db.serialize());
			} finally {
				db.close();
			}
			const text = await read(`${dbPath}:products${selector}`);
			expect(text).toMatch(/\|\s+10\s+\|\s+total-10\s+\|/);
			expect(text).toMatch(/\|\s+15\s+\|\s+total-15\s+\|/);
			if (selector.includes("order=")) expect(text.indexOf("total-15")).toBeLessThan(text.indexOf("total-10"));
		},
	);

	it.each([
		{ kind: "an integer primary key", selector: "users:2", shown: ["id: 2", "name: Bob", "email: bob@example.com"] },
		{ kind: "a text primary key", selector: "slugs:welcome", shown: ["slug: welcome", "title: Welcome"] },
		{ kind: "ROWID without a declared primary key", selector: "notes:1", shown: ["body: First note"] },
	])("returns a row by $kind", async ({ selector, shown }) => {
		const text = await read(`${sqlitePath}:${selector}`);
		for (const part of shown) expect(text).toContain(part);
	});

	it.each([
		{ path: "raw ?q=", selector: "?q=SELECT id FROM ids ORDER BY id" },
		{ path: "paged raw ?q=", selector: "?q=SELECT id FROM ids ORDER BY id&limit=5&offset=0" },
		{ path: "table query", selector: ":ids?order=id:asc&limit=5" },
		{ path: "row lookup", selector: ":ids:9007199254740993" },
	])("shows INTEGER values past 2^53 exactly through the $path path (#23556)", async ({ selector }) => {
		const dbPath = path.join(tmpDir, "bigint-ids.sqlite");
		const db = memDb(
			"CREATE TABLE ids (id INTEGER PRIMARY KEY); INSERT INTO ids VALUES (9007199254740992), (9007199254740993);",
		);
		try {
			await Bun.write(dbPath, db.serialize());
		} finally {
			db.close();
		}
		const text = await read(`${dbPath}${selector}`);
		expect(text).toContain("9007199254740993");
		if (!selector.startsWith(":ids:")) expect(text).toContain("9007199254740992");
	});

	it("rejects composite primary key row lookups and unknown table names instead of interpolating them", async () => {
		await expect(read(`${sqlitePath}:composite:1`)).rejects.toThrow(/composite primary key/i);
		await expect(read(`${sqlitePath}:users;DROP TABLE users;`)).rejects.toThrow(/not found/i);
	});

	it("supports pagination, where, and order with a continuation hint", async () => {
		const page = await read(`${sqlitePath}:users?limit=2&offset=1`);
		expect(page).toContain("Bob");
		expect(page).toContain("Carol");
		expect(page).not.toContain("Alice");
		expect(page).toContain("append :users?limit=2&offset=3 to the database path to continue");

		const filtered = await read(`${sqlitePath}:users?where=status='active'&order=created:desc&limit=2`);
		expect(filtered).toContain("Frank");
		expect(filtered).toContain("Eve");
		expect(filtered).not.toContain("Bob");

		// Semicolons inside quoted where string literals are allowed.
		expect(await read(`${sqlitePath}:notes?where=body LIKE '%;%'&limit=5`)).toContain("Third; note");
	});

	it.each([
		["where=status='active'", ["Eve", "Frank"]],
		["order=created:desc", ["Dave", "Carol"]],
		["where=status='active'&order=created:desc", ["Carol", "Alice"]],
		[
			`where=${encodeURIComponent("status='active' AND 'a&b+c%20'='a&b+c%20'")}&order=created:desc`,
			["Carol", "Alice"],
		],
	] as const)("follows SQLite continuation with %s", async (query, expectedNames) => {
		const suffix = (await read(`${sqlitePath}:users?${query}&limit=2`)).match(
			/append (:[^\n]+?) to the database path to continue/,
		)?.[1];
		expect(suffix).toBeDefined();
		const names = (await read(`${sqlitePath}${suffix}`)).match(/\b(?:Alice|Bob|Carol|Dave|Eve|Frank)\b/g);
		expect(names).toEqual<readonly string[]>(expectedNames);
	});

	it("rejects mutating raw queries on the readonly connection", async () => {
		await expect(
			read(
				`${sqlitePath}?q=INSERT%20INTO%20users%20(name,email,status,created)%20VALUES%20('X','x@example.com','active',7)`,
			),
		).rejects.toThrow(/readonly/i);
	});

	it("caps raw ?q= queries at the row limit and surfaces a LIMIT hint", async () => {
		const capDbPath = path.join(tmpDir, "rawcap.sqlite");
		const db = new Database(capDbPath);
		try {
			db.run("CREATE TABLE big (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
			db.run(seqInsert("big", 1200, "i, 'val_' || i || '_end'"));
		} finally {
			db.close();
		}
		const text = await read(`${capDbPath}?q=SELECT * FROM big`);
		expect(text).toContain("val_1000_end");
		expect(text).not.toContain("val_1001_end");
		expect(text).toContain("Output capped at 1000 rows");
	});

	it("pages raw ?q= rows with limit and offset and names the next page", async () => {
		const first = await read(`${sqlitePath}?q=SELECT name FROM users ORDER BY id&limit=2&offset=1`);
		expect(first).toContain("Bob");
		expect(first).toContain("Carol");
		expect(first).not.toContain("Alice");
		expect(first).not.toContain("Dave");
		const next = /append \?(\S+) to the database path/.exec(first)?.[1];
		expect(next).toBeDefined();

		const second = await read(`${sqlitePath}?${next}`);
		expect(second).toContain("Dave");
		expect(second).toContain("Eve");
		expect(second).not.toContain("Carol");
		expect(second).not.toContain("Frank");
	});

	it("pages raw ?q= statements of every shape", async () => {
		const pageOf = (sql: string) => read(`${sqlitePath}?q=${encodeURIComponent(sql)}&limit=1&offset=1`);
		// Inner LIMIT, a CTE, a trailing semicolon and a trailing line comment all page as subqueries.
		for (const sql of [
			"SELECT name FROM users ORDER BY id LIMIT 3",
			"WITH u AS (SELECT name, id FROM users) SELECT name FROM u ORDER BY id;",
			"SELECT name FROM users ORDER BY id -- by id",
		]) {
			expect(await pageOf(sql)).toContain("Bob");
		}
		// PRAGMA cannot nest as a subquery and pages by skipping rows instead: row 2 is `name TEXT`, not `id INTEGER`.
		const pragma = await pageOf("PRAGMA table_info(users)");
		expect(pragma).toContain("TEXT");
		expect(pragma).not.toContain("INTEGER");
		expect(pragma).toContain("offset=2");
	});

	it("pages a query with repeated column names exactly as it reads unpaged", async () => {
		const firstBlock = async (query: string) => (await read(`${sqlitePath}?${query}`)).split("\n[")[0];
		const sql = "SELECT id AS x, id + 10 AS x FROM users ORDER BY id";
		expect(await firstBlock(`q=${encodeURIComponent(sql)}&limit=1&offset=1`)).toBe(
			await firstBlock(`q=${encodeURIComponent(`${sql} LIMIT 1 OFFSET 1`)}`),
		);
	});

	it("peels :raw and line selectors appended to SQLite query paths", async () => {
		expect(await read(`${sqlitePath}?q=SELECT id, name FROM users ORDER BY id LIMIT 2:raw`)).toContain("Alice");
		expect(await read(`${sqlitePath}?q=SELECT id, name FROM users ORDER BY id LIMIT 2:raw`)).not.toContain("Carol");
		expect(await read(`${sqlitePath}:users?limit=2:raw`)).toContain("Alice");
		expect(await read(`${sqlitePath}:raw`)).toContain("users");
		expect(await read(`${sqlitePath}?q=SELECT name FROM users ORDER BY id:1-3:raw`)).toContain("Alice");
		expect(await read(`${sqlitePath}?q=SELECT name FROM users ORDER BY id:1-2:raw`)).not.toContain("Alice");
		// `:raw` keeps full cell and row width instead of capping columns at 40 and lines at 120.
		expect(await read(`${sqlitePath}?q=SELECT payload FROM wide_rows:raw`)).toContain("x".repeat(320));
		expect(await read(`${sqlitePath}?q=SELECT payload FROM wide_rows`)).not.toContain("x".repeat(320));
		// A numeric row key is a lookup, not a line selector.
		expect(await read(`${sqlitePath}:users:1`)).toContain("Alice");
		expect(await read(`${sqlitePath}:users:1:raw`)).toContain("Alice");
		const vscdb = await stampFreshDb("state.vscdb");
		expect(await read(`${vscdb}?q=SELECT name FROM users ORDER BY id LIMIT 1:raw`)).toContain("Alice");
		expect(await read(`${vscdb}:raw?q=SELECT name FROM users ORDER BY id LIMIT 1`)).toContain("Alice");
		expect(await read(`${vscdb}:raw`)).toContain("users (6 rows)");
		expect(await read(`${vscdb}:raw:1-1`)).toContain("composite (1 rows)");
	});

	it("preserves colon-bearing row keys, tables named raw, and SQL comments", async () => {
		const kvPath = path.join(tmpDir, "kv-keys.sqlite");
		const kvDb = new Database(kvPath);
		try {
			const wideValue = `RIGHT:${"y".repeat(150)}`;
			kvDb.run("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
			kvDb
				.prepare("INSERT INTO kv VALUES (?, ?), (?, ?), (?, ?)")
				.run("user", "WRONG", "user:1", wideValue, "literal:raw", "LITERAL_RAW");
			kvDb.run("CREATE TABLE raw (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
			kvDb.run("INSERT INTO raw VALUES (1, 'first'), (2, 'second'), (3, 'third')");
		} finally {
			kvDb.close();
		}

		expect(await read(`${kvPath}:kv:user:1`)).toContain("RIGHT:");
		expect(await read(`${kvPath}:kv:user:1`)).not.toContain("WRONG");
		const kvRaw = await read(`${kvPath}:kv:user:1:raw`);
		expect(kvRaw).toContain(`RIGHT:${"y".repeat(150)}`);
		expect(kvRaw).not.toContain("WRONG");
		expect(await read(`${kvPath}:kv:literal:raw`)).toContain("LITERAL_RAW");

		const pagedRaw = await read(`${kvPath}:raw?limit=2`);
		expect(pagedRaw).toContain("first");
		expect(pagedRaw).toContain("second");
		expect(pagedRaw).not.toContain("third");
		expect(await read(`${kvPath}:raw?limit=2:raw`)).toContain("first");
		expect(await read(`${kvPath}:raw`)).toContain("CREATE TABLE raw");

		const commentRows = await read(`${sqlitePath}?q=SELECT name FROM users ORDER BY id -- page:100`);
		expect(commentRows).toContain("Alice");
		expect(commentRows).not.toContain("beyond end");
		expect(
			await read(`${sqlitePath}?q=SELECT%20id+0%20AS%20id,%20name%20FROM%20users%20ORDER%20BY%20id%20--%20page:100`),
		).toContain("Alice");
		expect(await read(`${sqlitePath}?q=SELECT name FROM users -- note%0AORDER BY id:1-3:raw`)).toContain("Alice");
		expect(await read(`${sqlitePath}?q=SELECT name FROM users -- note%0AORDER BY id:1-2:raw`)).not.toContain("Alice");
	});

	it("keeps suffix-resolved line selection aligned and preserves table-list cap metadata on :raw", async () => {
		const nestedPath = path.join(tmpDir, "nested", "suffix-target.sqlite");
		await Bun.write(nestedPath, fixtureBytes);
		const exact = await readTool.execute("sqlite-exact", {
			path: `${nestedPath}?q=SELECT name FROM users ORDER BY id:3-3`,
		});
		const viaSuffix = await readTool.execute("sqlite-suffix", {
			path: "suffix-target.sqlite?q=SELECT name FROM users ORDER BY id:3-3",
		});
		const textOf = (result: typeof exact) =>
			result.content
				.filter(block => block.type === "text")
				.map(block => block.text ?? "")
				.join("\n");
		const exactText = textOf(exact);
		const viaSuffixText = textOf(viaSuffix);
		const firstNewline = viaSuffixText.indexOf("\n");
		expect(viaSuffixText.slice(0, firstNewline)).toContain("resolved to 'nested/suffix-target.sqlite'");
		expect(viaSuffixText.slice(firstNewline + 1)).toBe(exactText);
		expect(viaSuffix.details?.totalLines).toBe(exact.details?.totalLines);
		expect(exactText).toContain("Alice");
		expect(exactText).not.toContain("| name");
		const rawViaSuffix = textOf(
			await readTool.execute("sqlite-suffix-raw", {
				path: "suffix-target.sqlite?q=SELECT name FROM users ORDER BY id:3-3:raw",
			}),
		);
		expect(rawViaSuffix).not.toContain("resolved to");
		expect(rawViaSuffix.trim()).toBe("| Alice |");

		const manyTablesPath = path.join(tmpDir, "many-tables.sqlite");
		const manyDb = new Database(manyTablesPath);
		try {
			manyDb.run("BEGIN");
			for (let i = 1; i <= 501; i++) manyDb.run(`CREATE TABLE t_${String(i).padStart(3, "0")} (id INTEGER)`);
			manyDb.run("COMMIT");
		} finally {
			manyDb.close();
		}
		const rawList = await readTool.execute("sqlite-many-raw", { path: `${manyTablesPath}:raw` });
		expect(rawList.details?.raw).toBe(true);
		expect(rawList.details?.meta?.limits?.resultLimit).toEqual({ reached: 500, suggestion: 1000 });
	});

	it("aborts extensionless SQLite bare reads when cancellation arrives during header sniffing", async () => {
		const vscdb = await stampFreshDb("abort-state.vscdb");
		const controller = new AbortController();
		const sniffSpy = vi.spyOn(sqliteReader, "isSqliteFile").mockImplementation(async () => {
			controller.abort();
			return true;
		});
		const openSpy = vi.spyOn(piUtils, "openSqliteReader");
		try {
			await expect(readTool.execute("sqlite-abort", { path: vscdb }, controller.signal)).rejects.toThrow(/abort/i);
			expect(openSpy).not.toHaveBeenCalled();
		} finally {
			sniffSpy.mockRestore();
			openSpy.mockRestore();
		}
	});
	it("keeps rendered tables within the width budget, falling back to vertical row blocks for many columns (#3107)", () => {
		const wide = renderTable(["id", "payload"], [{ id: 1, payload: "x".repeat(320) }], pageOpts("wide_rows", 1));
		for (const line of wide.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(120);

		const columns = ["_id", ...Array.from({ length: 32 }, (_, i) => `col_${i + 1}`)];
		const row: Record<string, unknown> = { _id: 7 };
		for (let i = 1; i <= 32; i++) row[`col_${i}`] = `value_${i}`;
		const vertical = renderTable(columns, [row], pageOpts("wide_columns", 1));
		// Horizontal layout would shrink every column to width 1, chaining ellipses like `| … | … | …`.
		expect(vertical).not.toMatch(/…(?: \| …){2,}/);
		for (const part of ["── Row 1 ──", "_id   : 7", "col_1 : value_1", "col_32: value_32"]) {
			expect(vertical).toContain(part);
		}
		for (const line of vertical.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(120);
	});

	it("inserts, updates, and deletes rows through the write tool", async () => {
		const dbPath = await stampFreshDb("write.sqlite");
		await write(`${dbPath}:users`, "{ name: 'Grace', email: 'grace@example.com', status: 'active', created: 7 }");
		await write(`${dbPath}:users:2`, "{ email: 'bob+new@example.com' }");
		// Empty content deletes the row.
		await write(`${dbPath}:users:3`, "   ");
		withReadonly(dbPath, db => {
			expect(db.prepare("SELECT name, email FROM users WHERE email = ?").get("grace@example.com")).toEqual({
				name: "Grace",
				email: "grace@example.com",
			});
			expect(db.prepare("SELECT email FROM users WHERE id = 2").get()).toEqual({ email: "bob+new@example.com" });
			expect(db.prepare("SELECT email FROM users WHERE id = 3").get()).toBeNull();
			expect(db.prepare("SELECT COUNT(*) AS count FROM users").get()).toEqual({ count: 6 });
		});
	});

	it("enforces plan mode for SQLite writes", async () => {
		const planWriteTool = new WriteTool(
			createSession(tmpDir, {
				getPlanModeState: () => ({ enabled: true, planFilePath: path.join(tmpDir, "plan.md") }),
			}),
		);
		await expect(
			planWriteTool.execute("sqlite-plan-mode", {
				path: `${sqlitePath}:users:1`,
				content: "{ email: 'blocked@example.com' }",
			}),
		).rejects.toThrow(/Plan mode/i);
	});

	it("rejects writes to missing tables or databases and unknown columns", async () => {
		await expect(write(`${sqlitePath}:missing`, "{ value: 1 }")).rejects.toThrow(/not found/i);
		await expect(write(path.join(tmpDir, "missing.sqlite:users"), "{ name: 'Nope' }")).rejects.toThrow(/not found/i);
		await expect(write(`${sqlitePath}:users`, "{ bogus: 1 }")).rejects.toThrow(/no column named 'bogus'/i);
	});

	it("enforces the schema's declared foreign keys on SQLite writes", async () => {
		const dbPath = path.join(tmpDir, "write-foreign-keys.sqlite");
		const setup = new Database(dbPath);
		try {
			setup.run(`
				PRAGMA foreign_keys = ON;
				CREATE TABLE parents (id INTEGER PRIMARY KEY);
				CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE);
				CREATE TABLE pins (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id) ON DELETE RESTRICT);
				INSERT INTO parents VALUES (1), (2);
				INSERT INTO children VALUES (1, 1), (2, 2);
				INSERT INTO pins VALUES (1, 2);
			`);
		} finally {
			setup.close();
		}
		await expect(write(`${dbPath}:children`, "{ id: 3, parent_id: 999 }")).rejects.toThrow(
			/FOREIGN KEY constraint failed/,
		);
		await expect(write(`${dbPath}:parents:2`, "")).rejects.toThrow(/FOREIGN KEY constraint failed/);
		await write(`${dbPath}:parents:1`, "");
		withReadonly(dbPath, db => {
			expect(db.prepare("SELECT id, parent_id FROM children ORDER BY id").all()).toEqual([{ id: 2, parent_id: 2 }]);
			expect(db.prepare("SELECT id FROM parents ORDER BY id").all()).toEqual([{ id: 2 }]);
			expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		});
	});
});

describe("SQLite table listing row counts", () => {
	// `listTables`/`renderTableList` against in-memory handles: `base` is never analyzed (exact / lower-bound
	// behavior); `analyzed` carries planner estimates.
	const countsDb = (analyze: boolean) =>
		memDb(`
			CREATE TABLE big (id INTEGER PRIMARY KEY, v TEXT NOT NULL);
			CREATE TABLE small (id INTEGER PRIMARY KEY);
			${seqInsert("big", 10, "i, 'x'")};
			INSERT INTO small VALUES (1), (2);
			${analyze ? "ANALYZE;" : ""}
		`);
	const base = countsDb(false);
	const analyzed = countsDb(true);
	afterAll(() => {
		base.close();
		analyzed.close();
	});

	it.each([
		// Small tables are counted exactly.
		{ db: base, probeCap: 100, big: "big (10 rows)" },
		// big (estimate 10) exceeds the cap and is reported as the planner estimate without scanning.
		{ db: analyzed, probeCap: 5, big: "big (~10 rows)" },
		// No estimate exists; the bounded probe stops at the cap and reports a lower bound.
		{ db: base, probeCap: 3, big: "big (3+ rows)" },
	])("lists big as `$big` under probeCap $probeCap", ({ db, probeCap, big }) => {
		const rendered = renderTableList(listTables(db, { probeCap }));
		expect(rendered).toContain(big);
		expect(rendered).toContain("small (2 rows)");
	});
});

describe("SQLite paged row counts (#17535)", () => {
	// The paged total uses the listing's bounded-probe contract, never an unbounded exact COUNT(*).
	const db = memDb(`CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT NOT NULL); ${seqInsert("items", 6, "i, 'x'")}`);
	afterAll(() => db.close());

	it.each([
		{
			name: "probes the total instead of counting past the cap when more rows remain",
			limit: 2,
			offset: 0,
			probeCap: 5,
			total: { kind: "atLeast", rows: 5 },
		},
		{
			name: "counts exactly when the filtered table fits under the cap",
			limit: 2,
			offset: 0,
			probeCap: 10,
			total: { kind: "exact", rows: 6 },
		},
		{
			name: "keeps the exact total for a page that ends the result set",
			limit: 4,
			offset: 2,
			probeCap: 3,
			total: { kind: "exact", rows: 6 },
		},
		{
			name: "bounds the probe with the where clause applied",
			limit: 2,
			offset: 0,
			probeCap: 3,
			where: "id > 1",
			total: { kind: "atLeast", rows: 3 },
		},
	])("$name", ({ limit, offset, probeCap, where, total }) => {
		expect(queryRows(db, "items", { limit, offset, probeCap, where }).totalCount).toEqual(total);
	});

	it("keeps the footer when the page ends exactly at the probe cap and the lookahead row proves more rows", () => {
		// 51 rows, probeCap 50: the limit+1 lookahead proves row 51 exists, so the total strengthens to shown + 1.
		const big = memDb(`CREATE TABLE cap_items (id INTEGER PRIMARY KEY); ${seqInsert("cap_items", 51, "i")}`);
		try {
			const page = queryRows(big, "cap_items", { limit: 5, offset: 45, probeCap: 50 });
			expect(page.totalCount).toEqual({ kind: "atLeast", rows: 51 });
			const rendered = renderTable(page.columns, page.rows, { ...pageOpts("cap_items", 51, "atLeast", 45, 5) });
			expect(rendered).toContain(
				"[1+ more rows; append :cap_items?limit=5&offset=50 to the database path to continue]",
			);
		} finally {
			big.close();
		}
	});

	it.each([
		{ kind: "atLeast", rows: 5, footer: "[4+ more rows;" },
		{ kind: "exact", rows: 6, footer: "[5 more rows;" },
	] as const)("renders the $kind footer", ({ kind, rows, footer }) => {
		expect(renderTable(["id"], [{ id: 1 }], pageOpts("items", rows, kind, 0, 1))).toContain(footer);
	});
});

describe("SQLite read of a large table (#17535)", () => {
	// One row past the default probe cap: the paged footer must come from the bounded probe (lower bound).
	let tmpDir: string;
	let sqlitePath: string;
	let readTool: ReadTool;

	beforeAll(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sqlite-large-test-"));
		sqlitePath = path.join(tmpDir, "large.sqlite");
		const db = memDb(`
			CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT NOT NULL);
			${seqInsert("events (kind)", 50001, "'tick'")}
		`);
		try {
			await Bun.write(sqlitePath, db.serialize());
		} finally {
			db.close();
		}
		readTool = new ReadTool(createSession(tmpDir));
	});

	afterAll(async () => {
		await removeWithRetries(tmpDir);
	});

	it.each([
		{ selector: ":events?limit=5", next: "limit=5&offset=5" },
		{ selector: ":events", next: "limit=20&offset=5" },
	])("caps the footer of $selector instead of counting the whole table", async ({ selector, next }) => {
		expect(await readText(readTool, `${sqlitePath}${selector}`)).toContain(
			`[49995+ more rows; append :events?${next} to the database path to continue]`,
		);
	});
});

describe("SQLite filtered count probe bounds (#17535)", () => {
	// A filtered probe's LIMIT caps *matched* rows, not *visited* rows: with a selective unindexed filter on a table
	// larger than the cap, SQLite must visit every row to prove the count. The probe must be skipped unless the table
	// itself provably fits under the cap.
	it.each([
		// An exact 40 would prove the probe ran over all 2000 rows; the lookahead row is the honest bound.
		{
			name: "skips the filtered probe when the table exceeds the cap",
			rows: 2000,
			probeCap: 50,
			total: { kind: "atLeast", rows: 6 },
		},
		{
			name: "keeps the exact filtered count when the table fits under the cap",
			rows: 100,
			probeCap: 200,
			total: { kind: "exact", rows: 40 },
		},
		{
			name: "trusts a planner estimate above the cap to skip the filtered probe",
			rows: 2000,
			probeCap: 50,
			analyze: true,
			total: { kind: "atLeast", rows: 6 },
		},
		{
			name: "reports no count for a past-the-end filtered page on a table above the cap",
			rows: 2000,
			probeCap: 50,
			offset: 100,
			total: { kind: "atLeast", rows: 0 },
		},
	])("$name", ({ rows, probeCap, analyze, offset = 0, total }) => {
		const db = memDb(`
			CREATE TABLE flagged (id INTEGER PRIMARY KEY, flag INTEGER NOT NULL);
			${seqInsert("flagged", rows, "i, CASE WHEN i <= 40 THEN 1 ELSE 0 END")};
			${analyze ? "ANALYZE;" : ""}
		`);
		try {
			const page = queryRows(db, "flagged", { limit: 5, offset, probeCap, where: "flag = 1" });
			expect(page.totalCount).toEqual(total);
			if (offset > 0) expect(page.rows.length).toBe(0);
		} finally {
			db.close();
		}
	});
});

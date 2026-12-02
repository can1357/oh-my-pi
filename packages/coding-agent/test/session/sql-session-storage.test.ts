/**
 * Functional tests for {@link SqlSessionStorage} against a real in-memory `Bun.SQL` SQLite instance.
 * PostgreSQL/MySQL statements are covered by capturing the SQL the query builder renders, and live by
 * sql-session-storage-dialects.test.ts when a server is configured.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { listAllSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { readStoredSession, readStoredSessions } from "../helpers/sql-session-storage";

/** The SQLite schema docs/session.md gives `createTable: false` consumers. */
const SQLITE_SCHEMA = [
	`CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms INTEGER NOT NULL, title TEXT, title_source TEXT, title_updated_at TEXT, byte_len INTEGER)`,
	`CREATE TABLE omp_session_files_parts (path TEXT NOT NULL, start_offset INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (path, start_offset))`,
];
const NO_FULL_CONTENT_SELECT = /SELECT\s+content\s+AS\s+content/i;

let clients: SQL[] = [];
afterEach(async () => {
	await Promise.all(clients.map(client => client.end()));
	clients = [];
});

function newClient(): SQL {
	const client = new SQL("sqlite::memory:");
	clients.push(client);
	return client;
}

async function createSqlite(): Promise<{ client: SQL; storage: SqlSessionStorage }> {
	const client = newClient();
	return { client, storage: await SqlSessionStorage.create({ client }) };
}

async function selectRows(client: SQL, sql: string, values?: unknown[]): Promise<unknown[]> {
	return (await client.unsafe(sql, values)) as unknown[];
}

/** Wrap a SQLite client so every statement the storage issues is recorded. */
function recordQueries(client: SQL): { client: SqlSessionStorageClient; queries: string[] } {
	const queries: string[] = [];
	const wrapped: SqlSessionStorageClient = {
		options: client.options,
		unsafe(query, values) {
			queries.push(query);
			return client.unsafe(query, values);
		},
		transaction(callback) {
			return client.transaction(async transaction =>
				callback({
					unsafe(query, values) {
						queries.push(query);
						return transaction.unsafe(query, values);
					},
				}),
			);
		},
	};
	return { client: wrapped, queries };
}

describe("SqlSessionStorage (SQLite backend)", () => {
	it("indexes writeText metadata and reads content asynchronously", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/a.jsonl", "line1\nline2\n");

		expect(storage.existsSync("/sessions/p/a.jsonl")).toBe(true);
		expect(await storage.readText("/sessions/p/a.jsonl")).toBe("line1\nline2\n");
		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: "/sessions/p/a.jsonl", content: "line1\nline2\n" },
		]);
		expect(storage.statSync("/sessions/p/a.jsonl").size).toBe(12);
	});

	it("createTable: false skips DDL and warms the metadata index without reading session content", async () => {
		const client = newClient();
		for (const ddl of SQLITE_SCHEMA) await client.unsafe(ddl);
		await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES (?, '', ?, ?)`, [
			"/sessions/p/huge.jsonl",
			Date.now(),
			10,
		]);
		await client.unsafe(`INSERT INTO omp_session_files_parts (path, start_offset, content) VALUES (?, 0, ?)`, [
			"/sessions/p/huge.jsonl",
			"0123456789",
		]);
		const { client: wrapped, queries } = recordQueries(client);

		const storage = await SqlSessionStorage.create({ client: wrapped, createTable: false });
		expect(storage.statSync("/sessions/p/huge.jsonl").size).toBe(10);
		expect(queries.some(query => query.startsWith("CREATE TABLE"))).toBe(false);
		expect(queries.filter(query => /\bcontent\b/i.test(query))).toEqual([]);

		await storage.writeText("/s/x.jsonl", "ok");
		expect(await storage.readText("/s/x.jsonl")).toBe("ok");
	});

	it("listFilesSync returns only direct children matching the glob", async () => {
		const { storage } = await createSqlite();
		for (const path of ["/dir/a.jsonl", "/dir/b.jsonl", "/dir/sub/c.jsonl", "/dir/note.bak"]) {
			await storage.writeText(path, "x");
		}
		expect(storage.listFilesSync("/dir", "*.jsonl").sort()).toEqual(["/dir/a.jsonl", "/dir/b.jsonl"]);
		expect(storage.listFilesSync("/dir", "*.bak")).toEqual(["/dir/note.bak"]);
	});

	it("listAllSessions finds SQL-only sessions across every project directory", async () => {
		const { storage } = await createSqlite();
		await storage.writeText("/sessions/projA/a.jsonl", '{"type":"session","id":"session-a","cwd":"/work/a"}\n');
		await storage.writeText("/sessions/projB/b.jsonl", '{"type":"session","id":"session-b","cwd":"/work/b"}\n');

		const sessions = await listAllSessions(storage, "/sessions");

		expect(sessions.map(session => session.id).sort()).toEqual(["session-a", "session-b"]);
	});

	it("writer appends reach SQL; flags='w' truncates the existing row", async () => {
		const { client, storage } = await createSqlite();
		const contentOf = (path: string) => readStoredSession(client, "omp_session_files", path);

		const writer = storage.openWriter("/sessions/p/session.jsonl");
		await writer.append('{"type":"session"}\n');
		await writer.append('{"type":"message"}\n');
		expect(await storage.readText("/sessions/p/session.jsonl")).toBe('{"type":"session"}\n{"type":"message"}\n');
		await storage.drain();
		expect(await contentOf("/sessions/p/session.jsonl")).toBe('{"type":"session"}\n{"type":"message"}\n');
		await writer.close();

		await storage.writeText("/sessions/p/keep.jsonl", "old content\n");
		const truncating = storage.openWriter("/sessions/p/keep.jsonl", { flags: "w" });
		await truncating.append("fresh\n");
		await truncating.close();
		expect(await storage.readText("/sessions/p/keep.jsonl")).toBe("fresh\n");
		expect(await contentOf("/sessions/p/keep.jsonl")).toBe("fresh\n");
	});

	it("statSync mtimes are strictly monotonic across rapid writes", async () => {
		const { storage } = await createSqlite();
		for (const path of ["/s/a", "/s/b", "/s/c"]) await storage.writeText(path, "1");
		const [a, b, c] = ["/s/a", "/s/b", "/s/c"].map(path => storage.statSync(path).mtimeMs);
		expect(b).toBeGreaterThan(a);
		expect(c).toBeGreaterThan(b);
	});

	it("drain() surfaces writer errors so background failures are observable", async () => {
		const { client, storage } = await createSqlite();
		const writer = storage.openWriter("/sessions/p/fail.jsonl");
		await client.unsafe("DROP TABLE omp_session_files");
		void writer.append("doomed\n").catch(() => {});

		await expect(storage.drain()).rejects.toThrow();
		expect(writer.getError()).toBeInstanceOf(Error);
	});

	it.each(["s1", "odd%_#name"])("deleteSessionWithArtifacts removes JSONL plus sidecar keys (%s)", async name => {
		const { client, storage } = await createSqlite();
		const doomed = [`/sessions/p/${name}.jsonl`, `/sessions/p/${name}/draft.txt`, `/sessions/p/${name}/sub/notes`];
		for (const path of [...doomed, "/sessions/p/other.jsonl"]) await storage.writeText(path, "x");

		await storage.deleteSessionWithArtifacts(doomed[0]);

		for (const path of doomed) expect(storage.existsSync(path)).toBe(false);
		expect(await selectRows(client, `SELECT path FROM omp_session_files`)).toEqual([
			{ path: "/sessions/p/other.jsonl" },
		]);
	});

	it("rename moves content and mtime over an existing destination; same-path keeps the row; missing → ENOENT", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/a.jsonl", "from-a\n");
		await storage.writeText("/sessions/p/b.jsonl", "from-b\n");
		const originalMtime = storage.statSync("/sessions/p/a.jsonl").mtimeMs;

		await storage.rename("/sessions/p/a.jsonl", "/sessions/p/b.jsonl");
		expect(storage.existsSync("/sessions/p/a.jsonl")).toBe(false);
		expect(storage.statSync("/sessions/p/b.jsonl").mtimeMs).toBe(originalMtime);
		await storage.rename("/sessions/p/b.jsonl", "/sessions/p/b.jsonl");
		expect(await storage.readText("/sessions/p/b.jsonl")).toBe("from-a\n");
		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: "/sessions/p/b.jsonl", content: "from-a\n" },
		]);

		await client.unsafe(`DELETE FROM omp_session_files`);
		await expect(storage.rename("/sessions/p/b.jsonl", "/sessions/p/b.jsonl")).rejects.toMatchObject({
			code: "ENOENT",
		});
		await expect(storage.rename("/sessions/p/missing.jsonl", "/sessions/p/new.jsonl")).rejects.toMatchObject({
			code: "ENOENT",
		});
		await expect(storage.unlink("/sessions/p/ghost.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rename failures leave the destination intact (rolled back move, externally deleted source)", async () => {
		const { client, storage } = await createSqlite();
		const source = "/sessions/p/source.jsonl";
		const destination = "/sessions/p/destination.jsonl";
		await storage.writeText(source, "source\n");
		await storage.writeText(destination, "destination\n");
		await client.unsafe(
			`CREATE TRIGGER reject_session_move BEFORE UPDATE OF path ON omp_session_files ` +
				`WHEN OLD.path = '${source}' BEGIN SELECT RAISE(ABORT, 'move rejected'); END`,
		);

		await expect(storage.rename(source, destination)).rejects.toThrow("move rejected");
		expect(await storage.readText(source)).toBe("source\n");
		expect(await storage.readText(destination)).toBe("destination\n");

		await client.unsafe(`DELETE FROM omp_session_files WHERE path = ?`, [source]);
		await expect(storage.rename(source, destination)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: destination, content: "destination\n" },
		]);
	});

	it("refresh() reloads the mirror from SQL after out-of-band writes", async () => {
		const { client, storage } = await createSqlite();
		await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)`, [
			"/peer/x.jsonl",
			"from peer\n",
			Date.now() + 5_000,
			10,
		]);
		expect(storage.existsSync("/peer/x.jsonl")).toBe(false);

		await storage.refresh();
		expect(await storage.readText("/peer/x.jsonl")).toBe("from peer\n");
	});

	it("readTextSlices returns head/tail byte windows via bounded SQL substrings", async () => {
		const { client, queries } = recordQueries(newClient());
		const storage = await SqlSessionStorage.create({ client });
		const path = "/sessions/p/big.jsonl";
		await storage.writeText(path, "abcdefghij");

		queries.length = 0;
		expect(await storage.readTextSlices(path, 4, 3)).toEqual(["abcd", "hij"]);
		expect(queries).toHaveLength(1);
		expect(queries[0]).toContain("substr(cast(content AS blob)");
		expect(queries[0]).not.toMatch(NO_FULL_CONTENT_SELECT);

		expect((await storage.readTextSlices(path, 100, 0))[0]).toBe("abcdefghij");
		expect((await storage.readTextSlices(path, 0, 0))[0]).toBe("");
		expect((await storage.readTextSlices(path, 0, 100))[1]).toBe("abcdefghij");
	});

	it("warms the index and takes a slice in as many queries at 10,000 parts as at 10", async () => {
		const counts: Array<{ warm: number; slice: number }> = [];
		for (const partCount of [10, 10_000]) {
			const sqlite = newClient();
			const seeded = await SqlSessionStorage.create({ client: sqlite });
			const writer = seeded.openWriter("/sessions/p/long.jsonl");
			for (let part = 0; part < partCount; part++) await writer.append(`{"n":${part},"s":"😀"}\n`);
			await writer.close();

			const { client, queries } = recordQueries(sqlite);
			const storage = await SqlSessionStorage.create({ client });
			const warm = queries.length;
			const [head, tail] = await storage.readTextSlices("/sessions/p/long.jsonl", 4096, 4096);
			expect(head.startsWith('{"n":0,"s":"😀"}\n{"n":1,')).toBe(true);
			expect(tail.endsWith(`{"n":${partCount - 2},"s":"😀"}\n{"n":${partCount - 1},"s":"😀"}\n`)).toBe(true);
			counts.push({ warm, slice: queries.length - warm });
		}
		expect(counts[1]).toEqual(counts[0]);
	});

	it("persists title updates as indexed fields across storage reloads", async () => {
		const { client, storage } = await createSqlite();
		const sessionPath = "/sessions/p/titled.jsonl";
		const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
		await storage.writeText(
			sessionPath,
			`${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${header}`,
		);

		await storage.updateSessionTitle(sessionPath, { title: "New", source: "user", updatedAt: "t2" });

		const expected = { type: "title", title: "New", source: "user", updatedAt: "t2" };
		for (const target of [storage, await SqlSessionStorage.create({ client })]) {
			expect(JSON.parse((await target.readText(sessionPath)).split("\n")[0])).toMatchObject(expected);
			const [head] = await target.readTextSlices(sessionPath, 256, 0);
			expect(JSON.parse(head.split("\n")[0])).toMatchObject(expected);
		}
	});

	it("honors a custom table name and rejects unsafe identifiers", async () => {
		const client = newClient();
		const storage = await SqlSessionStorage.create({ client, table: "agent_sessions" });
		await storage.writeText("/sessions/p/x.jsonl", "hello\n");
		expect(await readStoredSessions(client, "agent_sessions")).toEqual([
			{ path: "/sessions/p/x.jsonl", content: "hello\n" },
		]);
		await expect(SqlSessionStorage.create({ client, table: "drop table users; --" })).rejects.toThrow(
			/table name must match/,
		);
	});

	it("refuses table names too long to leave room for the _parts table", async () => {
		const client = newClient();
		await expect(SqlSessionStorage.create({ client, table: "t".repeat(58) })).rejects.toThrow(
			/table name must match/,
		);
		const storage = await SqlSessionStorage.create({ client, table: "t".repeat(57) });
		await storage.writeText("/s/x.jsonl", "ok\n");
		expect(await readStoredSession(client, "t".repeat(57), "/s/x.jsonl")).toBe("ok\n");
	});
});

describe("SqlSessionStorage (SQLite concurrency)", () => {
	it("appends to two sessions at once on one store", async () => {
		const { client, storage } = await createSqlite();
		const first = storage.openWriter("/sessions/p/first.jsonl");
		const second = storage.openWriter("/sessions/p/second.jsonl");
		const lines = Array.from({ length: 20 }, (_, n) => `line ${n} 😀\n`);

		await Promise.all(lines.flatMap(line => [first.append(line), second.append(line)]));
		await first.close();
		await second.close();

		expect(await readStoredSessions(client, "omp_session_files")).toEqual([
			{ path: "/sessions/p/first.jsonl", content: lines.join("") },
			{ path: "/sessions/p/second.jsonl", content: lines.join("") },
		]);
	});

	it("keeps a title update that races a create-if-missing which conflicts and rolls back", async () => {
		const client = newClient();
		// `stale` loads before the sessions below exist, so each of its creates conflicts.
		const stale = await SqlSessionStorage.create({ client });
		const storage = await SqlSessionStorage.create({ client });
		const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
		const titled = `${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${header}`;
		const sessions = Array.from({ length: 10 }, (_, n) => n);
		for (const n of sessions) {
			await storage.writeText(`/sessions/p/titled-${n}.jsonl`, titled);
			await storage.writeText(`/sessions/p/taken-${n}.jsonl`, "taken\n");
		}

		const creates = sessions.map(n =>
			stale.writeTextAtomic(`/sessions/p/taken-${n}.jsonl`, "late\n", { expectedSize: null }).then(
				() => null,
				(error: unknown) => error,
			),
		);
		const titles = sessions.map(n =>
			storage.updateSessionTitle(`/sessions/p/titled-${n}.jsonl`, {
				title: `New ${n}`,
				source: "user",
				updatedAt: "t2",
			}),
		);
		await Promise.all(titles);
		for (const failure of await Promise.all(creates)) expect(failure).toBeInstanceOf(SessionWriteConflictError);

		const reloaded = await SqlSessionStorage.create({ client });
		for (const n of sessions) {
			const titleLine = (await reloaded.readText(`/sessions/p/titled-${n}.jsonl`)).split("\n")[0];
			expect(JSON.parse(titleLine)).toMatchObject({ type: "title", title: `New ${n}`, source: "user" });
			expect(await reloaded.readText(`/sessions/p/taken-${n}.jsonl`)).toBe("taken\n");
		}
	});

	it("lets clients of one file in one process take turns without waiting out the busy timeout", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-clients-");
		const file = dir.join("sessions.sqlite");
		const replacerClient = new SQL(`sqlite:${file}`);
		const appenderClient = new SQL(`sqlite:${file}`);
		const replacer = await SqlSessionStorage.create({ client: replacerClient });
		// A wrapper around the second client still shares the file's turn.
		const appender = await SqlSessionStorage.create({ client: recordQueries(appenderClient).client });
		// The store sets its busy timeout, so a collision would block the thread for 5 s.
		const [busy] = (await replacerClient.unsafe("PRAGMA busy_timeout")) as Array<{ timeout: number }>;
		expect(busy?.timeout).toBe(5000);
		// With no busy timeout a collision fails at once with `database is locked`
		// instead of waiting, so the test detects one without timing anything.
		await replacerClient.unsafe("PRAGMA busy_timeout = 0");
		await appenderClient.unsafe("PRAGMA busy_timeout = 0");
		await replacer.writeText("/sessions/p/replaced.jsonl", "r0\n");
		const lines: string[] = [];

		for (let trial = 1; trial <= 20; trial++) {
			const body = `r${trial} ${"😀".repeat(trial)}\n`;
			const line = `a${trial}\n`;
			const writer = appender.openWriter("/sessions/p/appended.jsonl");
			await Promise.all([
				replacer.writeTextAtomic("/sessions/p/replaced.jsonl", body, {
					expectedSize: replacer.statSync("/sessions/p/replaced.jsonl").size,
				}),
				writer.append(line),
			]);
			await writer.close();
			lines.push(line);
			expect(await readStoredSession(replacerClient, "omp_session_files", "/sessions/p/replaced.jsonl")).toBe(body);
		}

		expect(await readStoredSession(replacerClient, "omp_session_files", "/sessions/p/appended.jsonl")).toBe(
			lines.join(""),
		);
		await replacerClient.end();
		await appenderClient.end();
	});

	it("waits for another process's write lock on the same SQLite file instead of failing", async () => {
		using dir = TempDir.createSync("@omp-sql-session-sqlite-processes-");
		const url = `sqlite:${dir.join("sessions.sqlite")}`;
		const client = new SQL(url);
		const storage = await SqlSessionStorage.create({ client });
		// A real delay: SQLite's busy timeout waits on the wall clock, and while
		// it waits this process's only thread is blocked, so it cannot tell the
		// lock holder when to let go.
		const holdMs = 1000;
		const script = dir.join("lock-holder.ts");
		await Bun.write(
			script,
			[
				'import { SQL } from "bun";',
				"const client = new SQL(process.argv[2]);",
				// As an omp process's store does: its COMMIT then waits out the
				// moment this test's store holds the shared lock while it retries.
				'await client.unsafe("PRAGMA busy_timeout = 5000");',
				'await client.unsafe("BEGIN IMMEDIATE");',
				"await client.unsafe(\"INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES ('/sessions/p/other.jsonl', 'other\\n', 1, 6)\");",
				'process.stdout.write("locked\\n");',
				"await Bun.sleep(Number(process.argv[3]));",
				'await client.unsafe("COMMIT");',
				"await client.end();",
			].join("\n"),
		);
		const child = Bun.spawn([process.execPath, script, url, String(holdMs)], { stdout: "pipe", stderr: "pipe" });
		const { value } = await child.stdout.getReader().read();
		expect(new TextDecoder().decode(value)).toBe("locked\n");

		const started = performance.now();
		const writer = storage.openWriter("/sessions/p/mine.jsonl");
		await writer.append("mine\n");
		await writer.close();
		// The append ran only once the other process committed.
		expect(performance.now() - started).toBeGreaterThan(holdMs / 2);
		expect({ exitCode: await child.exited, stderr: await new Response(child.stderr).text() }).toEqual({
			exitCode: 0,
			stderr: "",
		});

		await storage.refresh();
		expect(await storage.readText("/sessions/p/mine.jsonl")).toBe("mine\n");
		expect(await storage.readText("/sessions/p/other.jsonl")).toBe("other\n");
		await client.end();
	});
});

// ---------------------------------------------------------------------------
// Dialect-specific statement coverage without a server: a stub client
// captures the rendered SQL, bound values and the transaction each statement
// ran in, catching dialect-specific regressions in the query builder on every
// run. (Live PostgreSQL/MySQL coverage is env-gated in
// sql-session-storage-dialects.test.ts.)
// ---------------------------------------------------------------------------

interface CapturedQuery {
	sql: string;
	values: unknown[] | undefined;
	/** The transaction that sent it, numbered from 1 in `transaction()` call order; `null` for the bare client. */
	transaction: number | null;
}

/** What the stub answers inside a transaction to the store's read of `default_transaction_read_only`. */
interface FakeServer {
	/** The session's own value; no row unless `resetVal` is set too. */
	setting?: string;
	/** The default the session started from; no row unless `setting` is set too. */
	resetVal?: string;
}

const READ_WRITE = "SET TRANSACTION READ WRITE";
const READ_ONLY_READ = "SELECT setting, reset_val FROM pg_settings WHERE name = 'default_transaction_read_only'";
/** What every PostgreSQL write transaction sends before its work. */
const WRITE_OPENING = [READ_WRITE, READ_ONLY_READ];
/** What every PostgreSQL start-up transaction sends before its one statement. */
const START_UP_OPENING = [
	READ_WRITE,
	"SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
	READ_ONLY_READ,
	expect.stringMatching(/^SELECT pg_advisory_xact_lock\(\d+\)$/),
];

/** Records every rendered query of a stub client reporting `adapter` (Postgres/MySQL can't run in-process). */
function capturingClient(
	adapter: string,
	server: FakeServer = {},
): {
	client: SqlSessionStorageClient;
	queries: CapturedQuery[];
} {
	const queries: CapturedQuery[] = [];
	let transactions = 0;
	const handle = (transaction: number | null): SqlSessionStorageTransaction => ({
		async unsafe(sql, values) {
			queries.push({ sql, values, transaction });
			if (transaction !== null && sql === READ_ONLY_READ && server.setting && server.resetVal) {
				return [{ setting: server.setting, reset_val: server.resetVal }];
			}
			return [];
		},
	});
	const bare = handle(null);
	const client: SqlSessionStorageClient = {
		options: { adapter },
		unsafe: (sql, values) => bare.unsafe(sql, values),
		async transaction(callback) {
			transactions += 1;
			return callback(handle(transactions));
		},
	};
	return { client, queries };
}

/** The statements of `queries`, after checking that one transaction, not the bare client, sent them all. */
function inOneTransaction(queries: CapturedQuery[]): string[] {
	const transaction = queries[0]?.transaction;
	expect(transaction).toEqual(expect.any(Number));
	expect(queries.map(query => query.transaction)).toEqual(queries.map(() => transaction));
	return queries.map(query => query.sql);
}

describe("SqlSessionStorage (dialect-specific SQL)", () => {
	it("PostgreSQL binds numbered placeholders and appends a part in one statement", async () => {
		const { client, queries } = capturingClient("postgres");
		const storage = await SqlSessionStorage.create({ client });

		const tables = queries.filter(q => q.sql.startsWith("CREATE TABLE"));
		expect(tables).toHaveLength(2);
		expect(tables[0]?.sql).toContain("omp_session_files (path TEXT PRIMARY KEY");
		expect(tables[0]?.sql).toContain("mtime_ms BIGINT");
		expect(tables[0]?.sql).toContain("byte_len BIGINT");
		expect(tables[1]?.sql).toContain("omp_session_files_parts (path TEXT NOT NULL, start_offset BIGINT NOT NULL");
		expect(tables[1]?.sql).toContain("PRIMARY KEY (path, start_offset)");
		// Each table is made alone in a transaction behind the start-up opening,
		// and both take the same start-up lock.
		const startUps = tables.map(table =>
			queries.filter(query => query.transaction === table.transaction).map(query => query.sql),
		);
		for (const [n, table] of tables.entries()) {
			expect(table.transaction).toEqual(expect.any(Number));
			expect(startUps[n]).toEqual([...START_UP_OPENING, table.sql]);
		}
		expect(startUps[1]?.[3]).toBe(startUps[0]?.[3]);

		const loadIndex = queries.find(q => q.sql.startsWith("SELECT path"));
		expect(loadIndex?.sql).toContain("byte_len");
		expect(loadIndex?.sql).not.toMatch(/\bcontent\b/);

		const appendStart = queries.length;
		const writer = storage.openWriter("/s/p.jsonl");
		await writer.append("chunk\n");
		await writer.close();
		// The append runs in one transaction: the write opening, then one
		// statement that grows the row and inserts the part, binding only the
		// appended line and never concatenating onto stored content.
		const appended = queries.slice(appendStart);
		expect(inOneTransaction(appended)).toEqual([
			...WRITE_OPENING,
			expect.stringContaining("INSERT INTO omp_session_files_parts"),
		]);
		expect(appended[2]?.sql).not.toContain("||");
		expect(appended[2]?.values).toEqual(["/s/p.jsonl", expect.any(Number), 6, "chunk\n"]);

		// A title update is one statement, alone in a transaction behind the write opening.
		await storage.writeText("/s/titled.jsonl", "titled\n");
		const titleStart = queries.length;
		await storage.updateSessionTitle("/s/titled.jsonl", { title: "New", source: "user", updatedAt: "t2" });
		expect(inOneTransaction(queries.slice(titleStart))).toEqual([
			...WRITE_OPENING,
			expect.stringMatching(/^UPDATE omp_session_files SET title = /),
		]);

		for (const query of queries) {
			const numbers = [...query.sql.matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
			expect(numbers.length === 0 ? 0 : Math.max(...numbers)).toBe(query.values?.length ?? 0);
			expect(query.sql).not.toContain("?");
		}
		expect(storage.adapter).toBe("postgres");
	});

	it("PostgreSQL refuses to write when the session keeps a read-only default it started with", async () => {
		const server: FakeServer = { setting: "on", resetVal: "on" };
		const { client, queries } = capturingClient("postgres", server);
		// Start-up refuses before it waits for the start-up lock or makes a table.
		await expect(SqlSessionStorage.create({ client })).rejects.toThrow("default_transaction_read_only");
		expect(inOneTransaction(queries)).toEqual(START_UP_OPENING.slice(0, 3));

		server.resetVal = "off";
		const storage = await SqlSessionStorage.create({ client });
		server.resetVal = "on";

		const writeStart = queries.length;
		await expect(storage.writeText("/s/refused.jsonl", "body\n")).rejects.toThrow("default_transaction_read_only");
		expect(inOneTransaction(queries.slice(writeStart))).toEqual(WRITE_OPENING);

		const appendStart = queries.length;
		const writer = storage.openWriter("/s/refused-append.jsonl");
		await expect(writer.append("chunk\n")).rejects.toThrow("default_transaction_read_only");
		await expect(writer.close()).rejects.toThrow("default_transaction_read_only");
		expect(inOneTransaction(queries.slice(appendStart))).toEqual(WRITE_OPENING);
	});

	// Neither answer is a read-only default the session keeps, so the store
	// writes. The first is a session that turned such a default off: older
	// releases wrote there too. The second is a session `SET` over a default
	// that is off, which the store overrides.
	for (const server of [
		{ setting: "off", resetVal: "on" },
		{ setting: "on", resetVal: "off" },
	] satisfies FakeServer[]) {
		it(`PostgreSQL writes when setting is ${server.setting} and reset_val is ${server.resetVal}`, async () => {
			const { client, queries } = capturingClient("postgres", server);
			const storage = await SqlSessionStorage.create({ client });

			const tables = queries.filter(q => q.sql.startsWith("CREATE TABLE"));
			expect(tables).toHaveLength(2);
			for (const table of tables) {
				expect(inOneTransaction(queries.filter(query => query.transaction === table.transaction))).toEqual([
					...START_UP_OPENING,
					table.sql,
				]);
			}

			const writeStart = queries.length;
			await storage.writeText("/s/written.jsonl", "body\n");
			expect(inOneTransaction(queries.slice(writeStart))).toEqual([
				...WRITE_OPENING,
				expect.stringMatching(/^INSERT INTO omp_session_files /),
				expect.stringMatching(/^DELETE FROM omp_session_files_parts /),
				expect.stringMatching(/^INSERT INTO omp_session_files_parts /),
			]);

			const appendStart = queries.length;
			const writer = storage.openWriter("/s/appended.jsonl");
			await writer.append("chunk\n");
			await writer.close();
			expect(inOneTransaction(queries.slice(appendStart))).toEqual([
				...WRITE_OPENING,
				expect.stringContaining("INSERT INTO omp_session_files_parts"),
			]);
		});
	}

	it("MySQL binds one value per `?` and no `VALUES(col)` in upserts", async () => {
		const { client, queries } = capturingClient("mysql");
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText("/s/replace.jsonl", "body\n");
		const writer = storage.openWriter("/s/m.jsonl");
		await writer.append("chunk\n");
		await writer.close();

		const tables = queries.filter(q => q.sql.startsWith("CREATE TABLE"));
		expect(tables).toHaveLength(2);
		for (const table of tables) {
			expect(table.sql).toContain("path VARCHAR(512) NOT NULL");
			expect(table.sql).toContain("LONGTEXT");
			expect(table.sql).toContain("ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin");
		}
		expect(tables[1]?.sql).toContain("PRIMARY KEY (path, start_offset)");

		const loadIndex = queries.find(q => q.sql.startsWith("SELECT path"));
		expect(loadIndex?.sql).toContain("byte_len");
		expect(loadIndex?.sql).not.toMatch(/\bcontent\b/);

		const upserts = queries.filter(q => q.sql.includes("ON DUPLICATE KEY UPDATE"));
		expect(upserts).toHaveLength(2);
		expect(upserts.every(query => !/VALUES\(\w+\)/i.test(query.sql))).toBe(true);
		const replace = upserts.find(q => q.sql.includes("title_updated_at"));
		expect(replace?.values).toEqual([
			"/s/replace.jsonl",
			expect.any(Number),
			null,
			null,
			null,
			5,
			expect.any(Number),
			null,
			null,
			null,
			5,
		]);

		const parts = queries.filter(q => q.sql.startsWith("INSERT INTO omp_session_files_parts"));
		expect(parts.map(q => q.values)).toEqual([
			["/s/replace.jsonl", 0, "body\n"],
			[6, "chunk\n", "/s/m.jsonl", 6],
		]);

		for (const query of queries) {
			expect(query.sql.split("?").length - 1).toBe(query.values?.length ?? 0);
			expect(query.sql).not.toContain("$1");
		}
		expect(storage.adapter).toBe("mysql");
	});

	it("rejects an unknown reported adapter unless `adapter` overrides it", async () => {
		await expect(SqlSessionStorage.create({ client: capturingClient("weirdb").client })).rejects.toThrow(
			/unable to infer adapter/,
		);
		const storage = await SqlSessionStorage.create({ client: capturingClient("").client, adapter: "postgres" });
		expect(storage.adapter).toBe("postgres");
	});
});

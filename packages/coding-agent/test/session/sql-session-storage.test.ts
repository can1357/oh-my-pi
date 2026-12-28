/**
 * Functional tests for {@link SqlSessionStorage} against a real in-memory `Bun.SQL` SQLite instance.
 * PostgreSQL/MySQL statements are covered by capturing the SQL the query builder renders.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

const SCHEMA = `CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms INTEGER NOT NULL, title TEXT, title_source TEXT, title_updated_at TEXT)`;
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

interface CapturedQuery {
	sql: string;
	values: unknown[] | undefined;
}

/** Records every rendered query; forwards to `real` when given (Postgres/MySQL can't run in-process, so they get a stub). */
function capturingClient(adapter: string, real?: SQL): { client: SqlSessionStorageClient; queries: CapturedQuery[] } {
	const queries: CapturedQuery[] = [];
	const client: SqlSessionStorageClient = {
		options: { adapter },
		async unsafe(sql, values) {
			queries.push({ sql, values });
			return real ? real.unsafe(sql, values) : [];
		},
		async transaction(callback) {
			return real ? real.transaction(async transaction => callback(transaction)) : callback(client);
		},
	};
	return { client, queries };
}

describe("SqlSessionStorage (SQLite backend)", () => {
	it("indexes writeText metadata and reads content asynchronously", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/a.jsonl", "line1\nline2\n");

		expect(storage.existsSync("/sessions/p/a.jsonl")).toBe(true);
		expect(await storage.readText("/sessions/p/a.jsonl")).toBe("line1\nline2\n");
		expect(await selectRows(client, `SELECT path, content FROM omp_session_files`)).toEqual([
			{ path: "/sessions/p/a.jsonl", content: "line1\nline2\n" },
		]);
		expect(storage.statSync("/sessions/p/a.jsonl").size).toBe(12);
	});

	it("createTable: false skips DDL and warms the metadata index without selecting full content", async () => {
		const client = newClient();
		await client.unsafe(SCHEMA);
		await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms) VALUES (?, ?, ?)`, [
			"/sessions/p/huge.jsonl",
			"0123456789",
			Date.now(),
		]);
		const { client: wrapped, queries } = capturingClient("sqlite", client);

		const storage = await SqlSessionStorage.create({ client: wrapped, createTable: false });
		expect(storage.statSync("/sessions/p/huge.jsonl").size).toBe(10);
		expect(queries.some(q => q.sql.startsWith("CREATE TABLE"))).toBe(false);
		const warmup = queries.find(q => q.sql.startsWith("SELECT path"))?.sql;
		expect(warmup).toContain("length(cast(content AS blob))");
		expect(warmup).not.toMatch(/SELECT\s+path,\s*content\b/i);
		expect(queries.some(q => NO_FULL_CONTENT_SELECT.test(q.sql))).toBe(false);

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

	it("writer appends reach SQL; flags='w' truncates the existing row", async () => {
		const { client, storage } = await createSqlite();
		const contentOf = async (path: string) =>
			selectRows(client, `SELECT content FROM omp_session_files WHERE path = ?`, [path]);

		const writer = storage.openWriter("/sessions/p/session.jsonl");
		await writer.append('{"type":"session"}\n');
		await writer.append('{"type":"message"}\n');
		expect(await storage.readText("/sessions/p/session.jsonl")).toBe('{"type":"session"}\n{"type":"message"}\n');
		await storage.drain();
		expect(await contentOf("/sessions/p/session.jsonl")).toEqual([
			{ content: '{"type":"session"}\n{"type":"message"}\n' },
		]);
		await writer.close();

		await storage.writeText("/sessions/p/keep.jsonl", "old content\n");
		const truncating = storage.openWriter("/sessions/p/keep.jsonl", { flags: "w" });
		await truncating.append("fresh\n");
		await truncating.close();
		expect(await storage.readText("/sessions/p/keep.jsonl")).toBe("fresh\n");
		expect(await contentOf("/sessions/p/keep.jsonl")).toEqual([{ content: "fresh\n" }]);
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
		expect(await selectRows(client, `SELECT path, content FROM omp_session_files`)).toEqual([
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
		expect(await selectRows(client, `SELECT path, content FROM omp_session_files`)).toEqual([
			{ path: destination, content: "destination\n" },
		]);
	});

	it("refresh() reloads the mirror from SQL after out-of-band writes", async () => {
		const { client, storage } = await createSqlite();
		await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms) VALUES (?, ?, ?)`, [
			"/peer/x.jsonl",
			"from peer\n",
			Date.now() + 5_000,
		]);
		expect(storage.existsSync("/peer/x.jsonl")).toBe(false);

		await storage.refresh();
		expect(await storage.readText("/peer/x.jsonl")).toBe("from peer\n");
	});

	it("readTextSlices returns head/tail byte windows via bounded SQL substrings", async () => {
		const { client, queries } = capturingClient("sqlite", newClient());
		const storage = await SqlSessionStorage.create({ client });
		const path = "/sessions/p/big.jsonl";
		await storage.writeText(path, "abcdefghij");

		queries.length = 0;
		expect(await storage.readTextSlices(path, 4, 3)).toEqual(["abcd", "hij"]);
		expect(queries).toHaveLength(1);
		expect(queries[0].sql).toContain("substr(cast(content AS blob)");
		expect(queries[0].sql).not.toMatch(NO_FULL_CONTENT_SELECT);

		expect((await storage.readTextSlices(path, 100, 0))[0]).toBe("abcdefghij");
		expect((await storage.readTextSlices(path, 0, 0))[0]).toBe("");
		expect((await storage.readTextSlices(path, 0, 100))[1]).toBe("abcdefghij");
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
		expect(await selectRows(client, `SELECT path, content FROM agent_sessions`)).toEqual([
			{ path: "/sessions/p/x.jsonl", content: "hello\n" },
		]);
		await expect(SqlSessionStorage.create({ client, table: "drop table users; --" })).rejects.toThrow(
			/table name must match/,
		);
	});
});

describe("SqlSessionStorage (dialect-specific SQL)", () => {
	it("PostgreSQL uses numbered placeholders and `||` concat", async () => {
		const { client, queries } = capturingClient("postgres");
		const storage = await SqlSessionStorage.create({ client });
		const writer = storage.openWriter("/s/p.jsonl");
		await writer.append("chunk\n");
		await writer.close();

		const ddl = queries.find(q => q.sql.startsWith("CREATE TABLE"));
		expect(ddl?.sql).toContain("path TEXT PRIMARY KEY");
		expect(ddl?.sql).toContain("mtime_ms BIGINT");

		const loadIndex = queries.find(q => q.sql.startsWith("SELECT path"));
		expect(loadIndex?.sql).toContain("octet_length(content)");
		expect(loadIndex?.sql).not.toMatch(/SELECT\s+path,\s*content\b/i);

		const append = queries.find(q => q.sql.includes("ON CONFLICT") && q.sql.includes("||"));
		for (const placeholder of ["$1", "$2", "$3"]) expect(append?.sql).toContain(placeholder);
		expect(append?.sql).toMatch(/content = \w+\.content \|\| excluded\.content/);
		expect(storage.adapter).toBe("postgres");
	});

	it("MySQL uses bound update values with `ON DUPLICATE KEY UPDATE` and `CONCAT()`", async () => {
		const { client, queries } = capturingClient("mysql");
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText("/s/replace.jsonl", "body\n");
		const writer = storage.openWriter("/s/m.jsonl");
		await writer.append("chunk\n");
		await writer.close();

		const ddl = queries.find(q => q.sql.startsWith("CREATE TABLE"));
		for (const part of ["VARCHAR(512)", "LONGTEXT", "ENGINE=InnoDB", "utf8mb4"]) expect(ddl?.sql).toContain(part);

		const loadIndex = queries.find(q => q.sql.startsWith("SELECT path"));
		expect(loadIndex?.sql).toContain("length(content)");
		expect(loadIndex?.sql).not.toMatch(/SELECT\s+path,\s*content\b/i);

		const upserts = queries.filter(q => q.sql.includes("ON DUPLICATE KEY UPDATE"));
		expect(upserts).toHaveLength(2);
		expect(upserts.every(query => !/VALUES\(\w+\)/i.test(query.sql))).toBe(true);

		const replace = upserts.find(q => q.sql.includes("title_updated_at"));
		const updateValues = ["body\n", expect.any(Number), null, null, null];
		expect(replace?.values).toEqual(["/s/replace.jsonl", ...updateValues, ...updateValues]);

		const append = upserts.find(q => q.sql.includes("CONCAT"));
		expect(append?.sql).toContain("CONCAT(content, ?)");
		expect(append?.sql).not.toContain("$1");
		expect(append?.values).toEqual(["/s/m.jsonl", "chunk\n", expect.any(Number), "chunk\n", expect.any(Number)]);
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

/** SQLite always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database, in a table of its own. */
describe("SqlSessionStorage (directory delete)", () => {
	const postgresUrl = process.env.OMP_TEST_SQL_POSTGRES_URL;
	it.each([["sqlite", "sqlite::memory:"], ...(postgresUrl ? [["postgres", postgresUrl] as const] : [])] as const)(
		"deletes in one statement the artifacts another store added, and no neighbour (%s)",
		async (adapter, url) => {
			const table = `omp_delete_${Bun.randomUUIDv7().slice(-12)}`;
			const real = new SQL(url);
			clients.push(real);
			const { client, queries } = capturingClient(adapter, real);
			const session = "/sessions/p/s1.jsonl";
			const artifacts = Array.from({ length: 50 }, (_, i) => `/sessions/p/s1/Agent${i}.jsonl`);
			const neighbours = [
				"/sessions/p/S1/a",
				"/sessions/p/s1 b.jsonl",
				"/sessions/p/s1-x/a",
				"/sessions/p/s10.jsonl",
			];
			try {
				const storage = await SqlSessionStorage.create({ client, table });
				for (const path of [session, ...artifacts, ...neighbours]) await storage.writeText(path, "x");
				const peer = await SqlSessionStorage.create({ client: real, table });
				await peer.writeText("/sessions/p/s1/sub/Peer.jsonl", "x");

				queries.length = 0;
				await storage.deleteSessionWithArtifacts(session);

				const rows = (await selectRows(real, `SELECT path FROM ${table}`)) as Array<{ path: string }>;
				expect(rows.map(row => row.path).sort()).toEqual(neighbours);
				expect(queries.filter(query => query.sql.startsWith("DELETE"))).toHaveLength(1);
			} finally {
				await real.unsafe(`DROP TABLE IF EXISTS ${table}`);
			}
		},
	);
});

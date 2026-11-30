/**
 * Functional tests for {@link SqlSessionStorage} against a real in-memory `Bun.SQL` SQLite instance.
 * PostgreSQL/MySQL statements are covered by capturing the SQL the query builder renders.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { type SessionTitleUpdate, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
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

const SESSION_HEADER = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;

/** The first line every reader of `storage` gives `path`: its text, its head slice and its line scan. */
async function headsOf(storage: SqlSessionStorage, path: string): Promise<Record<string, string>> {
	const firstLine = (text: string): string => text.split("\n")[0] ?? "";
	let scanned = "";
	await storage.scanLines(path, line => {
		scanned = line;
		return true;
	});
	return {
		readText: firstLine(await storage.readText(path)),
		readTextSlices: firstLine((await storage.readTextSlices(path, 4096, 0))[0]),
		scanLines: scanned,
	};
}

/** `line` as the first line of every reader {@link headsOf} asks. */
function everywhere(line: string): Record<string, string> {
	return { readText: line, readTextSlices: line, scanLines: line };
}

/** The title slot `update` makes, as a line. */
function slotLine(update: SessionTitleUpdate): string {
	return serializeTitleSlot(update).slice(0, -1);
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

	// If this regresses, a title update for a session another process deleted resolves as if stored: the session
	// manager then marks the session current instead of rewriting it, so the session stays missing from the table.
	// The PostgreSQL and MySQL legs are in indexed-session-index-entry.test.ts.
	it("rejects a title update with ENOENT when another process deleted the session's row, and leaves the session deleted", async () => {
		await using cleanup = new AsyncDisposableStack();
		// A database file, so a second client reaches the table the store's client does; removed after both end.
		const dir = await TempDir.create("@omp-sql-title-");
		cleanup.defer(() => dir.remove());
		const connect = (): SQL => {
			const client = new SQL({ adapter: "sqlite", filename: dir.join("sessions.db") });
			cleanup.defer(() => client.end());
			return client;
		};
		const storage = await SqlSessionStorage.create({ client: connect() });
		const sessionPath = "/sessions/p/deleted.jsonl";
		await storage.writeText(sessionPath, SESSION_HEADER);
		const other = connect();
		await other.unsafe(`DELETE FROM omp_session_files WHERE path = ?`, [sessionPath]);

		await expect(
			storage.updateSessionTitle(sessionPath, { title: "Stale", source: "user", updatedAt: "t2" }),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(
			Array.from(await other.unsafe(`SELECT path FROM omp_session_files WHERE path = ?`, [sessionPath])),
		).toEqual([]);
	}, 30_000);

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

	// If this regresses, a store that opened a session before another store renamed or cleared its title shows the
	// old title until it refreshes, a cleared title shows the one the stored head carries, or a row written before
	// title metadata existed shows a title it never had.
	it("reads another store's rename and clear without a refresh, and a row without title metadata as stored", async () => {
		const { client, storage } = await createSqlite();
		const peer = await SqlSessionStorage.create({ client });
		const sessionPath = "/s/peer.jsonl";
		const old: SessionTitleUpdate = { title: "Old", source: "auto", updatedAt: "t1" };
		await storage.writeText(sessionPath, `${serializeTitleSlot(old)}${SESSION_HEADER}`);
		await peer.refresh();
		const before = await headsOf(peer, sessionPath);
		const renamed: SessionTitleUpdate = { title: "New", source: "user", updatedAt: "t2" };
		await storage.updateSessionTitle(sessionPath, renamed);
		const afterRename = await headsOf(peer, sessionPath);
		const cleared: SessionTitleUpdate = { title: "", source: "user", updatedAt: "t3" };
		await storage.updateSessionTitle(sessionPath, cleared);
		const afterClear = await headsOf(peer, sessionPath);

		// Rows as a build before title metadata wrote them: NULL title columns.
		const storedSlot = serializeTitleSlot({ title: "Stored", source: "auto", updatedAt: "t0" });
		for (const [rowPath, content] of [
			["/s/stored-slot.jsonl", `${storedSlot}${SESSION_HEADER}`],
			["/s/legacy.jsonl", SESSION_HEADER],
		]) {
			await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms) VALUES (?, ?, ?)`, [
				rowPath,
				content,
				1,
			]);
		}
		await peer.refresh();
		expect({
			before,
			afterRename,
			afterClear,
			storedSlot: await headsOf(peer, "/s/stored-slot.jsonl"),
			legacy: await peer.readText("/s/legacy.jsonl"),
			legacyHeads: await headsOf(peer, "/s/legacy.jsonl"),
		}).toEqual({
			before: everywhere(slotLine(old)),
			afterRename: everywhere(slotLine(renamed)),
			afterClear: everywhere(slotLine(cleared)),
			storedSlot: everywhere(storedSlot.slice(0, -1)),
			legacy: SESSION_HEADER,
			legacyHeads: everywhere(SESSION_HEADER.slice(0, -1)),
		});
	}, 30_000);

	// If this regresses, the title of what a path held before shows over what it holds next: after a rewrite with
	// no title slot, after its writer empties it, or on the path a session was moved onto.
	it("carries no earlier title over a rewrite without one, a truncation, or a move onto a titled path", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, storage } = await createSqlite();
		const peer = await SqlSessionStorage.create({ client });
		const titled = `${serializeTitleSlot({ title: "Before", source: "user", updatedAt: "t1" })}${SESSION_HEADER}`;
		for (const sessionPath of ["/s/rewritten.jsonl", "/s/truncated.jsonl", "/s/target.jsonl"]) {
			await storage.writeText(sessionPath, titled);
			await storage.updateSessionTitle(sessionPath, { title: "Renamed before", source: "user", updatedAt: "t2" });
		}
		await storage.writeText("/s/moved.jsonl", SESSION_HEADER);

		await storage.writeText("/s/rewritten.jsonl", SESSION_HEADER);
		const writer = storage.openWriter("/s/truncated.jsonl", { flags: "w" });
		cleanup.defer(() => writer.close());
		await writer.append(SESSION_HEADER);
		await writer.close();
		await storage.rename("/s/moved.jsonl", "/s/target.jsonl");
		await storage.drain();

		await peer.refresh();
		const header = everywhere(SESSION_HEADER.slice(0, -1));
		for (const view of [storage, peer]) {
			expect({
				rewritten: await headsOf(view, "/s/rewritten.jsonl"),
				truncated: await headsOf(view, "/s/truncated.jsonl"),
				target: await headsOf(view, "/s/target.jsonl"),
			}).toEqual({ rewritten: header, truncated: header, target: header });
		}
	}, 30_000);

	// If this regresses, a title update the database never stored shows on this store (or its time does) until a
	// refresh, or a later update after a failed one is lost on another store.
	it("keeps the durable title and time on this store and another when a title write fails before it commits, and a later one wins", async () => {
		const { client, storage } = await createSqlite();
		const peer = await SqlSessionStorage.create({ client });
		const sessionPath = "/s/failed-title.jsonl";
		const durable: SessionTitleUpdate = { title: "Durable", source: "auto", updatedAt: "t1" };
		await storage.writeText(sessionPath, `${serializeTitleSlot(durable)}${SESSION_HEADER}`);
		await peer.refresh();
		const before = storage.statSync(sessionPath).mtimeMs;

		await client.unsafe(
			`CREATE TRIGGER reject_title_write BEFORE UPDATE OF title ON omp_session_files ` +
				`BEGIN SELECT RAISE(ABORT, 'title write refused'); END`,
		);
		await expect(
			storage.updateSessionTitle(sessionPath, { title: "Lost", source: "user", updatedAt: "t2" }),
		).rejects.toThrow("title write refused");
		const afterFailure = {
			local: await headsOf(storage, sessionPath),
			peer: await headsOf(peer, sessionPath),
			time: storage.statSync(sessionPath).mtimeMs,
		};
		await client.unsafe("DROP TRIGGER reject_title_write");
		const later: SessionTitleUpdate = { title: "Later", source: "user", updatedAt: "t3" };
		await storage.updateSessionTitle(sessionPath, later);
		expect({
			afterFailure,
			afterLater: { local: await headsOf(storage, sessionPath), peer: await headsOf(peer, sessionPath) },
		}).toEqual({
			afterFailure: { local: everywhere(slotLine(durable)), peer: everywhere(slotLine(durable)), time: before },
			afterLater: { local: everywhere(slotLine(later)), peer: everywhere(slotLine(later)) },
		});
	}, 30_000);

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

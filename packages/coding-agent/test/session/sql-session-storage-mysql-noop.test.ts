/**
 * MySQL reports `affectedRows: 0` for a matched-but-unchanged UPDATE, so a byte-identical `replaceIfSize`
 * must not surface as a `SessionWriteConflictError`. A title update that leaves its row as it was gets the same
 * count, and must not surface as `ENOENT`; one that matches no row must, even when another process creates a row at
 * the path before the check that follows the update. No live MySQL: the fake drives the REAL `mysql` adapter
 * branch with documented `affectedRows` semantics; driver flags (e.g. CLIENT_FOUND_ROWS) are unverified.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

interface FakeRow {
	content: string;
	mtimeMs: number;
	/** The row's `title`, `title_source` and `title_updated_at` columns, NULL as null. */
	title: unknown;
	titleSource: unknown;
	titleUpdatedAt: unknown;
}

const result = (affectedRows: number, rows: unknown[] = []): SqlSessionStorageResult =>
	Object.assign(rows, { affectedRows });

/** The title columns of `row` as a read selects them. */
const titleColumns = (row: FakeRow) => ({
	title: row.title,
	title_source: row.titleSource,
	title_updated_at: row.titleUpdatedAt,
});

async function mysqlStorage() {
	const rows = new Map<string, FakeRow>();
	const client: SqlSessionStorageClient = {
		options: { adapter: "mysql" },
		async unsafe(sql: string, values: unknown[] = []) {
			// A whole read: the content with the row's title columns.
			if (sql.startsWith("SELECT content")) {
				const row = rows.get(values[0] as string);
				return result(0, row === undefined ? [] : [{ content: row.content, ...titleColumns(row) }]);
			}
			// A title check: the row's title columns and its time.
			if (sql.startsWith("SELECT title")) {
				const row = rows.get(values[0] as string);
				return result(0, row === undefined ? [] : [{ ...titleColumns(row), mtime_ms: row.mtimeMs }]);
			}
			if (sql.startsWith("INSERT INTO")) {
				const [path, content, mtimeMs, title, titleSource, titleUpdatedAt] = values as [
					string,
					string,
					number,
					...unknown[],
				];
				rows.set(path, { content, mtimeMs, title, titleSource, titleUpdatedAt });
				return result(1);
			}
			// A title update: a matched row it leaves as it was is not counted, as a real MySQL UPDATE reports it.
			if (/^UPDATE \w+ SET title = /.test(sql)) {
				const [title, titleSource, titleUpdatedAt, mtimeMs, path] = values as [
					unknown,
					unknown,
					unknown,
					number,
					string,
				];
				const row = rows.get(path);
				if (row === undefined) return result(0);
				const next = { ...row, title, titleSource, titleUpdatedAt, mtimeMs };
				if (Bun.deepEquals(next, row)) return result(0);
				rows.set(path, next);
				return result(1);
			}
			if (sql.startsWith("UPDATE")) {
				const [content, mtimeMs, title, titleSource, titleUpdatedAt, path, expectedSize] = values as [
					string,
					number,
					unknown,
					unknown,
					unknown,
					string,
					number,
				];
				const row = rows.get(path);
				// Missing, size-mismatched, or matched-but-unchanged rows all report affectedRows 0.
				if (row === undefined || Buffer.byteLength(row.content, "utf8") !== expectedSize || row.content === content)
					return result(0);
				rows.set(path, { content, mtimeMs, title, titleSource, titleUpdatedAt });
				return result(1);
			}
			// Schema setup; the index load starts empty.
			if (/^(CREATE|ALTER) TABLE|^SELECT path/.test(sql)) return result(0);
			throw new Error(`mysqlFake: unhandled statement: ${sql.slice(0, 60)}`);
		},
		transaction: async callback => callback(client),
	};
	const storage = await SqlSessionStorage.create({ client });
	return { storage, client, rows };
}

const BODY = "title-slot-line\nheader-line\nentry-one\n";
const SIZE = Buffer.byteLength(BODY, "utf8");

describe("SqlSessionStorage (MySQL no-op replace)", () => {
	it("accepts a byte-identical replace on both the sync publish and atomic paths", async () => {
		const { storage, rows } = await mysqlStorage();
		expect(storage.adapter).toBe("mysql");
		await storage.writeText("/s/n.jsonl", BODY);

		// `writeTextSync` has no content readback: a backend conflict would land in the drain error latch.
		storage.writeTextSync("/s/n.jsonl", BODY, { expectedSize: SIZE });
		await storage.drain();
		// `writeTextAtomic` re-reads on backend failure and accepts the size match.
		await storage.writeTextAtomic("/s/n.jsonl", BODY, { expectedSize: SIZE });
		expect(rows.get("/s/n.jsonl")?.content).toBe(BODY);
	});

	it.each([
		["another writer changed the body", `${BODY}peer-line\n`, SIZE],
		["the row is missing", undefined, 42],
	])("still throws a genuine conflict when %s", async (_, existing, expectedSize) => {
		const { storage } = await mysqlStorage();
		if (existing !== undefined) await storage.writeText("/s/c.jsonl", existing);

		await expect(storage.writeTextAtomic("/s/c.jsonl", BODY, { expectedSize })).rejects.toBeInstanceOf(
			SessionWriteConflictError,
		);
	});
});

describe("SqlSessionStorage (MySQL title update)", () => {
	// If this regresses, a title update whose row already holds that title at that time (another process stored the
	// same update in the same millisecond) rejects as missing: the session manager rewrites a session that is there.
	it("resolves a title update that leaves an existing row as it was", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { storage, rows } = await mysqlStorage();
		const path = "/s/same.jsonl";
		await storage.writeText(path, BODY);
		const update: SessionTitleUpdate = { title: "Same", source: "user", updatedAt: "t1" };
		// The time this store's next update takes, and the row as another process already left it at that time.
		const next = storage.statSync(path).mtimeMs + 1_000;
		const clock = spyOn(Date, "now").mockReturnValue(next);
		cleanup.defer(() => clock.mockRestore());
		const stored: FakeRow = {
			content: BODY,
			mtimeMs: next,
			title: "Same",
			titleSource: "user",
			titleUpdatedAt: "t1",
		};
		rows.set(path, { ...stored });

		const outcome = await storage.updateSessionTitle(path, update).then(
			() => "stored",
			(error: NodeJS.ErrnoException) => error.code,
		);
		expect({ outcome, row: rows.get(path) }).toEqual({ outcome: "stored", row: stored });
	}, 30_000);

	// If this regresses, a title update for a row another process deleted resolves as if stored: the session manager
	// marks the session current instead of rewriting it, so the session stays missing from the table.
	it("rejects a title update with ENOENT when another process deleted the session's row", async () => {
		const { storage, rows } = await mysqlStorage();
		const path = "/s/deleted.jsonl";
		await storage.writeText(path, BODY);
		rows.delete(path);

		await expect(
			storage.updateSessionTitle(path, { title: "Stale", source: "user", updatedAt: "t2" }),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(rows.has(path)).toBe(false);
	}, 30_000);

	// If this regresses, a title update that matched no row resolves when another process creates a row at the path
	// before the check after the update: the session manager marks the session current though its title was never
	// written, and the row keeps the other process's title metadata.
	it("rejects a title update with ENOENT, writing nothing, when a row another process creates after it holds other title metadata or time", async () => {
		const update: SessionTitleUpdate = { title: "Ours", source: "user", updatedAt: "t2" };
		// The row another process creates once the update has matched none: the update's values but one.
		const differing: Record<string, (row: FakeRow) => FakeRow> = {
			title: row => ({ ...row, title: "Theirs" }),
			source: row => ({ ...row, titleSource: "auto" }),
			time: row => ({ ...row, titleUpdatedAt: "t1" }),
			mtime: row => ({ ...row, mtimeMs: row.mtimeMs - 1 }),
		};
		const actual: Record<string, unknown> = {};
		const expected: Record<string, unknown> = {};
		for (const [field, differ] of Object.entries(differing)) {
			const { storage, client, rows } = await mysqlStorage();
			const path = `/s/created-${field}.jsonl`;
			await storage.writeText(path, BODY);
			rows.delete(path);
			const unsafe = client.unsafe.bind(client);
			let created: FakeRow | undefined;
			client.unsafe = async (sql, values = []) => {
				const result = await unsafe(sql, values);
				if (/^UPDATE \w+ SET title = /.test(sql)) {
					const [title, titleSource, titleUpdatedAt, mtimeMs] = values;
					created = differ({ content: BODY, mtimeMs: mtimeMs as number, title, titleSource, titleUpdatedAt });
					rows.set(path, { ...created });
				}
				return result;
			};

			const outcome = await storage.updateSessionTitle(path, update).then(
				() => "stored",
				(error: NodeJS.ErrnoException) => error.code,
			);
			actual[field] = { outcome, row: rows.get(path) };
			expected[field] = { outcome: "ENOENT", row: created };
		}
		expect(actual).toEqual(expected);
	}, 30_000);
});

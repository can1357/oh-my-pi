import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { initializeSqliteSchema } from "../src/sqlite";
import { TempDir } from "../src/temp";

const SCHEMA = "CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, value TEXT)";
const apply = (db: Database) => () => db.run(SCHEMA);

/** Runs `fn` with a connection to a fresh store (a WAL store holding SCHEMA unless `empty`). */
async function withStore(fn: (db: Database, dbPath: string) => void, empty = false): Promise<void> {
	await using dir = await TempDir.create("@omp-sqlite-schema-");
	const dbPath = dir.join("store.db");
	if (!empty) {
		using seed = new Database(dbPath);
		seed.run("PRAGMA journal_mode=WAL");
		seed.run(SCHEMA);
	}
	using db = new Database(dbPath);
	fn(db, dbPath);
}

/** A second connection that holds the write lock, as another omp process mid-transaction does. */
function holdWriteLock(dbPath: string): Database {
	const holder = new Database(dbPath);
	holder.run("BEGIN IMMEDIATE");
	return holder;
}

describe("initializeSqliteSchema", () => {
	test("a current schema initializes while another connection holds the write lock", async () => {
		await withStore((db, dbPath) => {
			using holder = holdWriteLock(dbPath);
			db.run("PRAGMA busy_timeout = 0");
			let runs = 0;
			initializeSqliteSchema(db, () => {
				runs++;
				db.run(SCHEMA);
			});
			expect(runs).toBe(1);
			// The connection is writable again once the peer commits.
			holder.run("COMMIT");
			db.run("INSERT INTO entries (value) VALUES ('after')");
		});
	});

	test("a schema that needs a write waits for the write lock, then applies it in one transaction", async () => {
		await withStore((db, dbPath) => {
			const migrate = () => {
				db.run(SCHEMA);
				db.run("CREATE TABLE IF NOT EXISTS added (id INTEGER PRIMARY KEY)");
				if (db.query("SELECT 1 FROM added WHERE id = 1").get() === null)
					db.run("INSERT INTO added (id) VALUES (1)");
			};
			using holder = holdWriteLock(dbPath);
			db.run("PRAGMA busy_timeout = 0");
			expect(() => initializeSqliteSchema(db, migrate)).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }));
			expect(db.query("SELECT 1 FROM sqlite_master WHERE name = 'added'").get()).toBeNull();
			holder.run("COMMIT");
			initializeSqliteSchema(db, migrate);
			expect(db.query("SELECT id FROM added").all()).toEqual([{ id: 1 }]);
			// Now current: initializes again under a held write lock.
			holder.run("BEGIN IMMEDIATE");
			initializeSqliteSchema(db, migrate);
			holder.run("COMMIT");
		});
	});

	test("other errors propagate and leave the connection writable", async () => {
		await withStore(db => {
			const broken = () => {
				throw new Error("broken initializer");
			};
			expect(() => initializeSqliteSchema(db, broken)).toThrow("broken initializer");
			expect(db.inTransaction).toBe(false);
			db.run("INSERT INTO entries (value) VALUES ('writable')");
		});
	});

	test("inside a caller's transaction, the schema is applied in that transaction", async () => {
		await withStore(db => {
			db.run("BEGIN IMMEDIATE");
			initializeSqliteSchema(db, apply(db));
			expect(db.inTransaction).toBe(true);
			db.run("ROLLBACK");
			expect(db.query("SELECT 1 FROM sqlite_master WHERE name = 'entries'").get()).toBeNull();
		}, true);
	});

	test("a read-only connection stays read-only", async () => {
		await withStore(db => {
			db.run("PRAGMA query_only = ON");
			initializeSqliteSchema(db, apply(db));
			expect(db.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
			expect(() => db.run("INSERT INTO entries (value) VALUES ('refused')")).toThrow(
				expect.objectContaining({ code: "SQLITE_READONLY" }),
			);
		});
	});
});

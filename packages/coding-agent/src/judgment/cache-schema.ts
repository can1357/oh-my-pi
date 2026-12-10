/**
 * Judgment answer cache schema v2 (`PRAGMA user_version = 2`), shared by the cache (`./cache`) and its
 * daemon-side migration (`./cache-migration`). v1 tables (`states`, `oracle`, `usage`) may coexist
 * while older builds keep writing them; the migration drains them.
 */
import type { Database } from "bun:sqlite";
import { initializeSqliteSchema } from "@oh-my-pi/pi-utils";

// Keep these names distinct from v1: an older omp opening this file still creates its own tables.
const SCHEMA = `
CREATE TABLE judgment_state (id INTEGER PRIMARY KEY, hash BLOB NOT NULL UNIQUE, content BLOB NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE judgment_model (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE judgment_question (
 id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, instruction TEXT NOT NULL, criteria TEXT NOT NULL,
 UNIQUE(name, type, instruction, criteria)
);
CREATE TABLE judgment_answer (
 id INTEGER PRIMARY KEY, state INTEGER NOT NULL REFERENCES judgment_state(id), model INTEGER NOT NULL REFERENCES judgment_model(id),
 question INTEGER NOT NULL REFERENCES judgment_question(id), answer TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(state, model, question)
);
CREATE TABLE judgment_usage (
 id INTEGER PRIMARY KEY, state INTEGER NOT NULL REFERENCES judgment_state(id), results TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
 input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, price REAL NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX judgment_usage_state ON judgment_usage(state);
PRAGMA user_version=2;`;

/**
 * Configure the connection (WAL, foreign keys) and create the v2 tables when absent; a fresh file also
 * gets incremental auto-vacuum.
 * @throws {Error} when the file carries a `user_version` other than 0 (v1) or 2.
 */
export function initializeJudgmentCache(db: Database): void {
	// Enabling WAL writes the first page. Set the pointer-map mode *before* that on a fresh file,
	// otherwise even a brand-new cache needs a full VACUUM to enable incremental reclamation.
	if (db.query<{ page_count: number }, []>("PRAGMA page_count").get()!.page_count === 0)
		db.run("PRAGMA auto_vacuum=INCREMENTAL");
	db.run("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON");
	initializeSqliteSchema(db, () => {
		const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
		if (version === 2) return;
		if (version !== 0) throw new Error(`unsupported judgment cache version: ${version}`);
		db.run(SCHEMA);
	});
}

/** A daemon may have stopped after deleting the last legacy row or before reclaiming the free pages. */
export function interruptedJudgmentMigration(db: Database): boolean {
	return (
		db
			.query(
				"SELECT 1 FROM sqlite_schema WHERE name IN ('judgment_legacy_answer', 'judgment_vacuum_pending') LIMIT 1",
			)
			.get() !== null
	);
}

/** Whether all three v1 tables exist, i.e. there may be rows left for the migration to drain. */
export function hasLegacyJudgmentTables(db: Database): boolean {
	return (
		db
			.query<{ tables: number }, []>(
				"SELECT count(*) AS tables FROM sqlite_schema WHERE type='table' AND name IN ('states','oracle','usage')",
			)
			.get()!.tables === 3
	);
}

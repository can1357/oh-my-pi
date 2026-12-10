/**
 * Moves a judgment cache's v1 rows into the v2 schema (`./cache-schema`), then reclaims the space.
 *
 * Each batch of at most {@link BATCH_SIZE} rows is one `BEGIN IMMEDIATE` transaction that copies,
 * remaps legacy answer ids through `judgment_legacy_answer`, and deletes the source rows, checking
 * that every deleted row was copied: an aborted run loses nothing and resumes where it stopped.
 * Answers go first, then billed requests (their `results` rewritten through the map), then states no
 * row references. Once v1 is empty its tables are dropped and one full `VACUUM` switches the file to
 * incremental auto-vacuum (`judgment_vacuum_pending` marks that step as owed across restarts).
 */
import { Database } from "bun:sqlite";
import { isSqliteBusyError } from "@oh-my-pi/pi-utils";
import { hasLegacyJudgmentTables, initializeJudgmentCache } from "./cache-schema";

// Bound each writer transaction; the daemon yields its writer slot between batches.
const BATCH_SIZE = 512;
const ANSWER_JOINS = `FROM oracle o
 JOIN judgment_state s ON s.hash=unhex(o.state)
 JOIN judgment_model m ON m.name=o.model
 JOIN judgment_question q ON (q.name,q.type,q.instruction,q.criteria)=(o.name,o.type,o.instruction,o.criteria)`;

function batchEnd(db: Database, table: string, key: string): number | null {
	return db
		.query<{ last: number | null }, []>(
			`SELECT max(n) AS last FROM (SELECT ${key} AS n FROM ${table} ORDER BY ${key} LIMIT ${BATCH_SIZE})`,
		)
		.get()!.last;
}

/** Copy only absent states; avoid loading or compressing an already-migrated state's text. */
function copyStates(db: Database, selection: string, last: number): void {
	const states = db.query<{ id: string; state: string; created_at: number }, [number]>(
		`SELECT id,state,created_at FROM states s WHERE ${selection} AND NOT EXISTS (SELECT 1 FROM judgment_state WHERE hash=unhex(s.id))`,
	);
	const insert = db.query("INSERT INTO judgment_state(hash,content,created_at) VALUES(unhex(?),?,?)");
	for (const state of states.iterate(last))
		insert.run(state.id, Bun.zstdCompressSync(state.state, { level: 3 }), state.created_at);
}

/** Runs under BEGIN IMMEDIATE; deleting each source batch commits its resume point with the copy. */
function drainBatch(db: Database): boolean {
	if (!hasLegacyJudgmentTables(db)) return false;
	db.run(
		"CREATE TABLE IF NOT EXISTS judgment_legacy_answer (legacy INTEGER PRIMARY KEY, answer INTEGER NOT NULL REFERENCES judgment_answer(id))",
	);
	const answers = batchEnd(db, "oracle", "id");
	if (answers !== null) {
		copyStates(db, "s.id IN (SELECT state FROM oracle WHERE id<=?)", answers);
		db.query("INSERT OR IGNORE INTO judgment_model(name) SELECT DISTINCT model FROM oracle WHERE id<=?").run(answers);
		db.query(`INSERT OR IGNORE INTO judgment_question(name,type,instruction,criteria)
 SELECT DISTINCT name,type,instruction,criteria FROM oracle WHERE id<=?`).run(answers);
		// A newly billed v2 answer wins over its legacy duplicate.
		db.query(`INSERT OR IGNORE INTO judgment_answer(state,model,question,answer,created_at)
 SELECT s.id,m.id,q.id,o.answer,o.created_at ${ANSWER_JOINS} WHERE o.id<=?`).run(answers);
		const mapped = db
			.query(`INSERT INTO judgment_legacy_answer(legacy,answer)
 SELECT o.id,a.id ${ANSWER_JOINS} JOIN judgment_answer a ON (a.state,a.model,a.question)=(s.id,m.id,q.id) WHERE o.id<=?`)
			.run(answers);
		if (db.query("DELETE FROM oracle WHERE id<=?").run(answers).changes !== mapped.changes)
			throw new Error("legacy judgment answer has a missing state");
		return true;
	}

	const usage = batchEnd(db, "usage", "id");
	if (usage !== null) {
		copyStates(db, "s.id IN (SELECT state FROM usage WHERE id<=?)", usage);
		// Don't silently discard a billed result if its legacy answer is missing.
		if (
			db
				.query(`SELECT 1 FROM usage u, json_each(u.results) r WHERE u.id<=? AND NOT EXISTS
 (SELECT 1 FROM judgment_legacy_answer WHERE legacy=r.value) LIMIT 1`)
				.get(usage)
		)
			throw new Error("legacy judgment usage references a missing answer");
		const copied = db
			.query(`INSERT INTO judgment_usage(state,results,provider,model,input_tokens,output_tokens,price,created_at)
 SELECT s.id,(SELECT json_group_array(m.answer ORDER BY r.key) FROM json_each(u.results) r JOIN judgment_legacy_answer m ON m.legacy=r.value),
 u.provider,u.model,u.input_tokens,u.output_tokens,u.price,u.created_at FROM usage u JOIN judgment_state s ON s.hash=unhex(u.state) WHERE u.id<=?`)
			.run(usage);
		if (db.query("DELETE FROM usage WHERE id<=?").run(usage).changes !== copied.changes)
			throw new Error("legacy judgment usage has a missing state");
		return true;
	}

	const states = batchEnd(db, "states", "rowid");
	if (states !== null) {
		// Preserve even states without an answer or billed request.
		copyStates(db, "s.rowid<=?", states);
		db.query("DELETE FROM states WHERE rowid<=?").run(states);
		return true;
	}

	db.run(`DROP TABLE usage; DROP TABLE oracle; DROP TABLE states; DROP TABLE judgment_legacy_answer;
CREATE TABLE IF NOT EXISTS judgment_vacuum_pending (id INTEGER PRIMARY KEY)`);
	return false;
}

/** Daemon maintenance only. Every batch is restartable, including the final disk-space reclamation. */
export async function migrateJudgmentCache(dbPath: string): Promise<void> {
	if (!(await Bun.file(dbPath).exists())) return;
	using db = new Database(dbPath, { readwrite: true, create: false });
	const batch = db.transaction(() => drainBatch(db));
	let initialized = false;
	for (;;) {
		try {
			if (!initialized) {
				if (!hasLegacyJudgmentTables(db) && !vacuumPending(db)) return;
				initializeJudgmentCache(db);
				initialized = true;
			}
			if (!batch.immediate()) {
				if (!vacuumPending(db)) return;
				// After the first full VACUUM, even a recreated v1 schema needs only incremental reclamation.
				const mode = db.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get()!.auto_vacuum;
				if (mode !== 2) db.run("PRAGMA auto_vacuum=INCREMENTAL; VACUUM");
				else db.run("PRAGMA incremental_vacuum");
				db.run("DROP TABLE IF EXISTS judgment_vacuum_pending");
				return;
			}
		} catch (error) {
			if (!isSqliteBusyError(error)) throw error;
			await Bun.sleep(50);
			continue;
		}
		await Bun.sleep(0);
	}
}

function vacuumPending(db: Database): boolean {
	return db.query("SELECT 1 FROM sqlite_schema WHERE name='judgment_vacuum_pending'").get() !== null;
}

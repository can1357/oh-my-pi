/** Daemon-worker maintenance for the normalized judgment cache. No client calls this module. */
import type { Database } from "bun:sqlite";
import { judgeQuestions, renderQuestion } from "@oh-my-pi/pi-ai";
import { isSqliteBusyError, stableStringifyJson } from "@oh-my-pi/pi-utils";
import findQuestions from "../prompts/judge/find.json" with { type: "json" };

/** Maximum number of answer samples retained per rendered question across all models, newest ID first. */
export const JUDGMENT_SAMPLES_PER_QUESTION = 10_000;

/** Maximum rows selected for one maintenance transaction; release the writer slot between batches. */
export const JUDGMENT_BATCH_SIZE = 512;
const FIND = judgeQuestions(findQuestions);
const FILE =
	/^Is the file tagged (e\d+) \(".*"\) likely to contain what this search is looking for: ".*"\? Judge by its name, size, and place in `tree`; apply `criteria\.file`\.$/s;
const PASSAGE =
	/^Does `passages\.(p\d+)` substantively implement, define, or explain part of ".*"\? Apply `criteria`\.$/s;

/** Retry a busy SQLite operation outside its transaction, so clients can commit while the worker waits. */
export async function workerBatch<T>(run: () => T): Promise<T> {
	for (;;) {
		try {
			return run();
		} catch (error) {
			if (!isSqliteBusyError(error)) throw error;
			await Bun.sleep(50);
		}
	}
}

async function canonicalizeFind(db: Database): Promise<void> {
	const candidates = db.query<{ id: number; name: string; instruction: string }, [number]>(`
SELECT id,name,instruction FROM judgment_question WHERE id>? AND type='noul' AND criteria='null'
 AND (instruction GLOB 'Is the file tagged e* ("*' OR instruction GLOB 'Does *passages.p* part of "*')
 ORDER BY id LIMIT ${JUDGMENT_BATCH_SIZE}`);
	// Keep the large question scan and template rendering outside the writer transaction. The first
	// temp table maps one page of old questions; the second bounds the answers touched per commit,
	// even when a single old question holds thousands of answers.
	db.run(`CREATE TEMP TABLE find_question(old INTEGER PRIMARY KEY, target INTEGER NOT NULL);
CREATE TEMP TABLE find_answer(id INTEGER PRIMARY KEY, target INTEGER NOT NULL)`);
	const find = db.query<{ id: number }, [string, string, string, string]>(
		"SELECT id FROM judgment_question WHERE (name,type,instruction,criteria)=(?,?,?,?)",
	);
	const insert = db.query<{ id: number }, [string, string, string, string]>(
		"INSERT INTO judgment_question(name,type,instruction,criteria) VALUES(?,?,?,?) RETURNING id",
	);
	const map = db.query("INSERT INTO find_question VALUES(?,?)");
	const batch = db.transaction(() => {
		db.run("DELETE FROM find_answer");
		const selected = db
			.query(`INSERT INTO find_answer SELECT a.id,q.target FROM find_question q
 CROSS JOIN judgment_answer a ON a.question=q.old LIMIT ${JUDGMENT_BATCH_SIZE}`)
			.run().changes;
		if (selected === 0) return 0;
		// Drive the update by the staged primary keys; UPDATE ... FROM can scan the entire answer index.
		const moved = db
			.query(`UPDATE OR IGNORE judgment_answer SET question=(SELECT target FROM find_answer WHERE id=judgment_answer.id)
 WHERE id IN (SELECT id FROM find_answer)`)
			.run().changes;
		if (moved !== selected) {
			// An existing answer wins. Translate the duplicate's billed references before deleting it:
			// if the duplicate was the last row, SQLite may allocate the same ID to a future answer.
			db.run(`WITH duplicates AS MATERIALIZED (
 SELECT a.id,a.state,w.id AS winner FROM find_answer f CROSS JOIN judgment_answer a ON a.id=f.id AND a.question<>f.target
 CROSS JOIN judgment_answer w ON (w.state,w.model,w.question)=(a.state,a.model,f.target))
 UPDATE judgment_usage AS u SET results=(SELECT json_group_array(coalesce(d.winner,r.value) ORDER BY r.key)
 FROM json_each(u.results) r LEFT JOIN duplicates d ON d.id=r.value)
 WHERE u.state IN (SELECT state FROM duplicates) AND EXISTS (SELECT 1 FROM json_each(u.results) r JOIN duplicates d ON d.id=r.value);
 DELETE FROM judgment_answer WHERE id IN (SELECT f.id FROM find_answer f CROSS JOIN judgment_answer a ON a.id=f.id WHERE a.question<>f.target)`);
		}
		return selected;
	});
	let after = 0;
	for (;;) {
		const rows = candidates.all(after);
		if (!rows.length) break;
		after = rows[rows.length - 1]!.id;
		const mappings = new Map<string, { key: [string, string, string, string]; ids: number[] }>();
		for (const { id, name, instruction } of rows) {
			const file = name.startsWith("e");
			if ((file ? FILE : PASSAGE).exec(instruction)?.[1] !== name) continue;
			let group = mappings.get(name);
			if (!group) {
				const q = renderQuestion(file ? FIND.name : FIND.passage, { key: name });
				group = { key: [name, q.type, q.instructions, stableStringifyJson(q.criteria ?? null)], ids: [] };
				mappings.set(name, group);
			}
			group.ids.push(id);
		}
		if (!mappings.size) continue;
		await workerBatch(
			db.transaction(() => {
				db.run("DELETE FROM find_question");
				for (const { key, ids } of mappings.values()) {
					const target = find.get(...key) ?? insert.get(...key)!;
					for (const id of ids) map.run(id, target.id);
				}
			}).immediate,
		);
		while (await workerBatch(batch.immediate)) await Bun.sleep(0);
	}
}

/** Discover orphans without holding the writer slot. Recheck under the lock: a client may have billed a new answer. */
async function deleteOrphans(db: Database, dimension: "state" | "question"): Promise<void> {
	const table = `judgment_${dimension}`;
	const orphan = `NOT EXISTS (SELECT 1 FROM judgment_answer WHERE ${dimension}=${table}.id)`;
	const candidates = db.query<{ id: number }, [number]>(
		`SELECT id FROM ${table} WHERE id>? AND ${orphan} ORDER BY id LIMIT ${JUDGMENT_BATCH_SIZE}`,
	);
	const selection = `id IN (SELECT value FROM json_each(?)) AND ${orphan}`;
	const usage =
		dimension === "state"
			? db.query(`DELETE FROM judgment_usage WHERE state IN (SELECT id FROM judgment_state WHERE ${selection})`)
			: undefined;
	const remove = db.query(`DELETE FROM ${table} WHERE ${selection}`);
	const batch = db.transaction((ids: string) => {
		usage?.run(ids);
		remove.run(ids);
	});
	let after = 0;
	for (;;) {
		const rows = candidates.all(after);
		if (!rows.length) break;
		after = rows[rows.length - 1]!.id;
		const ids = JSON.stringify(rows.map(row => row.id));
		await workerBatch(() => batch.immediate(ids));
		await Bun.sleep(0);
	}
}

/**
 * Merge legacy find questions and remove questions without answers. With `prune`, also retain only each
 * question's newest samples across all models and remove states without answers, billing rows included.
 */
export async function pruneJudgmentCache(db: Database, prune: boolean): Promise<void> {
	// Not retention: lookups only reach answers under the current questions, and billing rows are remapped, never deleted.
	await canonicalizeFind(db);
	if (prune) await capSamples(db);
	await deleteOrphans(db, "question");
	if (prune) await deleteOrphans(db, "state");
}

/** Delete each question's answers beyond its newest {@link JUDGMENT_SAMPLES_PER_QUESTION}. */
async function capSamples(db: Database): Promise<void> {
	// A covering-index scan, outside a transaction that needs the writer lock. Only oversized
	// groups materialize, never the millions of individual answer IDs.
	const groups = db
		.query<{ question: number }, [number]>(`SELECT question FROM judgment_answer
 GROUP BY question HAVING count(*)>?`)
		.all(JUDGMENT_SAMPLES_PER_QUESTION);
	const cutoff = db.query<{ id: number }, [number]>(
		`SELECT id FROM judgment_answer WHERE question=? ORDER BY id DESC LIMIT 1 OFFSET ${JUDGMENT_SAMPLES_PER_QUESTION}`,
	);
	const remove = db.query(`DELETE FROM judgment_answer WHERE id IN (SELECT id FROM judgment_answer
 WHERE question=? AND id<=? LIMIT ${JUDGMENT_BATCH_SIZE})`);
	for (const { question } of groups) {
		const row = cutoff.get(question);
		if (!row) continue;
		while (await workerBatch(() => remove.run(question, row.id).changes)) await Bun.sleep(0);
	}
}

/** Reclaim free pages in bounded transactions rather than monopolizing the writer during a multi-GB shrink. */
export async function reclaimJudgmentPages(db: Database): Promise<void> {
	if (db.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get()!.auto_vacuum !== 2) return;
	const free = db.query<{ freelist_count: number }, []>("PRAGMA freelist_count");
	while (free.get()!.freelist_count > 0) {
		await workerBatch(() => db.run(`PRAGMA incremental_vacuum(${JUDGMENT_BATCH_SIZE})`));
		await Bun.sleep(0);
	}
}

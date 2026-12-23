/** Finds the prompts of an older copy of history.db that a repair has to add back. */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { logger, readSalvageableRows } from "@oh-my-pi/pi-utils";

/** The id `sql` finds, null when there is none, or undefined when the pages it needs cannot be read. */
function findId(db: Database, sql: string, ...params: SQLQueryBindings[]): number | null | undefined {
	try {
		return db.query<{ id: number }, SQLQueryBindings[]>(sql).get(...params)?.id ?? null;
	} catch {
		return undefined;
	}
}

/** Ids in the chronological index of `history`, or undefined when it cannot be read. */
function chronologicalIds(db: Database): Set<number> | undefined {
	try {
		const rows = db.query<{ id: number }, []>("SELECT id FROM history INDEXED BY idx_history_created_at").all();
		return new Set(rows.map(row => row.id));
	} catch {
		return undefined;
	}
}

/** Tables of the session index, whose lost rows cannot be told from deleted ones, with a column that identifies a row. */
const SESSION_TABLES = [
	["session_titles", "session_id"],
	["session_recaps", "session_id"],
	["composer_prediction_offers", "session_id"],
	["composer_prediction_accepts", "offer_id"],
] as const;

/** The rows of `table` that can be read, by rowid and `column`; none when the store has no such table. */
function readableRows(db: Database, table: string, column: string): Set<string> {
	if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) return new Set();
	const rows = readSalvageableRows<{ id: number; value: unknown }>(db, table, `rowid AS id, ${column} AS value`);
	return new Set(rows.map(row => `${row.id} ${row.value}`));
}

/** Whether `copy` holds rows of the session index that `damaged` lacks. */
function lacksSessionRows(copy: Database, damaged: Database): boolean {
	return SESSION_TABLES.some(([table, column]) => {
		const kept = readableRows(damaged, table, column);
		for (const row of readableRows(copy, table, column)) if (!kept.has(row)) return true;
		return false;
	});
}

/** What a comparison of the damaged store with an older copy found. */
export interface LostPrompts {
	/** Ids of the prompts to add back from the copy. */
	ids: ReadonlySet<number>;
	/** Whether the copy holds other rows the damaged store lacks, and nothing tells whether they were lost or deleted. */
	undecided: boolean;
}

/**
 * The prompts in the copy at `copyPath` that the damaged store at `damagedPath` lost with their table page.
 * The unique, chronological and full-text indexes change in the same transaction as the table. A prompt counts
 * as lost only when one of them still lists it and none that can be read lacks it: with none readable it may
 * as well have been deleted, and a deleted prompt must not come back. Undefined when the two cannot be compared.
 */
export function lostPrompts(copyPath: string, damagedPath: string): LostPrompts | undefined {
	let copy: Database | undefined;
	let damaged: Database | undefined;
	try {
		copy = new Database(copyPath, { readonly: true });
		damaged = new Database(damagedPath, { readonly: true });
		const ids = new Set<number>();
		let undecided = lacksSessionRows(copy, damaged);
		// Read once, for the first prompt that needs it.
		let chronological: { ids: Set<number> | undefined } | undefined;
		for (const row of readSalvageableRows<{ id: number; prompt: unknown }>(copy, "history", "id, prompt")) {
			if (typeof row.prompt !== "string") continue;
			if (findId(damaged, "SELECT id FROM history NOT INDEXED WHERE id = ? AND prompt = ?", row.id, row.prompt))
				continue;
			const listed = findId(
				damaged,
				"SELECT id FROM history INDEXED BY sqlite_autoindex_history_1 WHERE prompt = ?",
				row.prompt,
			);
			// A prompt deleted and stored again is listed under its new id.
			const id = listed ?? row.id;
			chronological ??= { ids: chronologicalIds(damaged) };
			const inFullText = findId(damaged, "SELECT id FROM history_fts_docsize WHERE id = ?", id);
			const evidence = [
				listed === undefined ? undefined : listed !== null,
				chronological.ids?.has(id),
				inFullText === undefined ? undefined : inFullText !== null,
			];
			const present = evidence.includes(true);
			const absent = evidence.includes(false);
			if (present && !absent) ids.add(row.id);
			else if (present === absent) undecided = true;
		}
		return { ids, undecided };
	} catch (error) {
		logger.error("Could not compare a copy of the history store with the damaged one", {
			copyPath,
			damagedPath,
			error: String(error),
		});
		return undefined;
	} finally {
		copy?.close();
		damaged?.close();
	}
}

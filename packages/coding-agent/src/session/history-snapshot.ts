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

/**
 * Ids of the prompts in the copy at `copyPath` that the damaged store at `damagedPath` lost with their table page.
 * The unique, chronological and full-text indexes change in the same transaction as the table. A prompt counts
 * as lost only when one of them still lists it and none that can be read lacks it: with none readable it may
 * as well have been deleted, and a deleted prompt must not come back. Undefined when the two cannot be compared.
 */
export function lostPrompts(copyPath: string, damagedPath: string): ReadonlySet<number> | undefined {
	let copy: Database | undefined;
	let damaged: Database | undefined;
	try {
		copy = new Database(copyPath, { readonly: true });
		damaged = new Database(damagedPath, { readonly: true });
		const lost = new Set<number>();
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
			if (evidence.includes(true) && !evidence.includes(false)) lost.add(row.id);
		}
		return lost;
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

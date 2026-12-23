/** Finds the rows of an older copy of history.db that a repair has to add back. */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { logger, readSalvageableRows } from "@oh-my-pi/pi-utils";

/** Rowids by table. */
export type RowSelection = ReadonlyMap<string, ReadonlySet<number>>;

/** Tables of history.db with an index that lists each row by `key`; `unique` when `key` alone names the row. */
const KEYED_TABLES = [
	{ table: "history", key: "prompt", index: "sqlite_autoindex_history_1", unique: true },
	{ table: "session_titles", key: "session_id", index: "sqlite_autoindex_session_titles_1", unique: true },
	{ table: "session_recaps", key: "session_id", index: "idx_session_recaps_session", unique: false },
	{
		table: "composer_prediction_offers",
		key: "session_id",
		index: "sqlite_autoindex_composer_prediction_offers_1",
		unique: false,
	},
];

const ACCEPTED = "SELECT 1 FROM composer_prediction_accepts WHERE offer_id = ?";

/** Whether `sql` finds a row, or undefined when the pages it needs cannot be read. */
function finds(db: Database, sql: string, ...params: SQLQueryBindings[]): boolean | undefined {
	try {
		return db.query(sql).get(...params) !== null;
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
 * The rows of the copy at `copyPath` that the damaged store at `damagedPath` lost with their table page.
 * A row missing there was deleted, not lost, when an index of the damaged store does not list it either.
 * Where no index can be read, only a readable table page without the row shows that it was deleted.
 * Undefined when the two cannot be compared.
 */
export function lostRows(copyPath: string, damagedPath: string): RowSelection | undefined {
	const lost = new Map<string, Set<number>>();
	let copy: Database | undefined;
	let damaged: Database | undefined;
	try {
		copy = new Database(copyPath, { readonly: true });
		damaged = new Database(damagedPath, { readonly: true });
		for (const { table, key, index, unique } of KEYED_TABLES) {
			if (!finds(copy, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table)) continue;
			const ids = new Set<number>();
			lost.set(table, ids);
			const storedSql = `SELECT 1 FROM ${table} NOT INDEXED WHERE rowid = ? AND ${key} = ?`;
			const listedSql = `SELECT 1 FROM ${table} INDEXED BY ${index} WHERE ${key} = ?${unique ? "" : " AND +rowid = ?"}`;
			// Read once, for the first prompt that needs it.
			let chronological: { ids: Set<number> | undefined } | undefined;
			const rows = readSalvageableRows<{ id: number; key: unknown }>(copy, table, `rowid AS id, ${key} AS key`);
			for (const row of rows) {
				if (typeof row.key !== "string") continue;
				const stored = finds(damaged, storedSql, row.id, row.key);
				if (stored) {
					// The offer is intact, but the page saying it was accepted can be lost.
					const acceptLost =
						table === "composer_prediction_offers" &&
						finds(copy, ACCEPTED, row.id) &&
						!finds(damaged, ACCEPTED, row.id);
					if (acceptLost) ids.add(row.id);
					continue;
				}
				let listed = finds(damaged, listedSql, row.key, ...(unique ? [] : [row.id]));
				if (listed === undefined && table === "history") {
					chronological ??= { ids: chronologicalIds(damaged) };
					listed = chronological.ids?.has(row.id);
				}
				if (listed ?? stored === undefined) ids.add(row.id);
			}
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

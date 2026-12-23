/** Reads the prompts that repairing a damaged history.db would lose. */
import { constants, Database, type SQLQueryBindings } from "bun:sqlite";
import { pathToFileURL } from "node:url";
import { logger, readSalvageableRows } from "@oh-my-pi/pi-utils";

/** A row of `history` read from a damaged store. */
export interface SalvagedPrompt {
	id: number;
	prompt: string;
	created_at: number;
	cwd: string | null;
	session_id: string | null;
	use_count: number;
}

/** What a repair cannot find in the files of the damaged store once its connections are closed. */
export interface RescuedPrompts {
	/** Prompts stored since the log was last written into history.db. */
	logged: SalvagedPrompt[];
	/** Prompts of history.db whose page a damaged one in the log replaces. */
	lost: SalvagedPrompt[];
	/** Ids of prompts still in history.db whose deletion is in the log. */
	deleted: ReadonlySet<number>;
}

/** Every prompt of the damaged store `db` that can still be read. */
export function readablePrompts(db: Database): SalvagedPrompt[] {
	return readSalvageableRows<Record<keyof SalvagedPrompt, unknown>>(
		db,
		"history",
		"id, prompt, created_at, cwd, session_id, use_count",
	)
		.filter(
			row =>
				Number.isSafeInteger(row.id) &&
				typeof row.prompt === "string" &&
				row.prompt.trim() !== "" &&
				Number.isSafeInteger(row.created_at) &&
				Number.isSafeInteger(row.use_count),
		)
		.map(
			row =>
				({
					...row,
					cwd: typeof row.cwd === "string" ? row.cwd : null,
					session_id: typeof row.session_id === "string" ? row.session_id : null,
				}) as SalvagedPrompt,
		);
}

/** The id `sql` finds, null when there is none, or undefined when the pages it needs cannot be read. */
function findId(db: Database, sql: string, ...params: SQLQueryBindings[]): number | null | undefined {
	try {
		return db.query<{ id: number }, SQLQueryBindings[]>(sql).get(...params)?.id ?? null;
	} catch {
		return undefined;
	}
}

/**
 * Whether the indexes of the damaged store `live` still list a prompt whose row cannot be read there, or
 * undefined when they disagree or none can be read. All three change in the same transaction as the table.
 */
function indexesList(live: Database, chronological: ReadonlySet<number> | undefined, row: SalvagedPrompt) {
	const unique = findId(
		live,
		"SELECT id FROM history INDEXED BY sqlite_autoindex_history_1 WHERE prompt = ?",
		row.prompt,
	);
	// A prompt deleted and stored again is listed under its new id.
	const id = unique ?? row.id;
	const fullText = findId(live, "SELECT id FROM history_fts_docsize WHERE id = ?", id);
	const listed = [unique && true, chronological?.has(id), fullText && true].filter(found => found !== undefined);
	if (listed.length === 0) return undefined;
	if (listed.every(Boolean)) return true;
	return listed.some(Boolean) ? undefined : false;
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
 * Compares history.db without its log to the store the open connections see. Only while one of them is open
 * can the log be read past a damaged page: closing the last one writes that page over the good one, and a
 * connection that finds no other stops reading at the damage. Writes nothing. Undefined when the store cannot
 * be compared, for example because its schema is damaged.
 */
export function rescuePrompts(dbPath: string): RescuedPrompts | undefined {
	try {
		// Immutable: SQLite ignores the log.
		using main = new Database(
			`${pathToFileURL(dbPath).href}?immutable=1`,
			constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
		);
		const saved = new Map(readablePrompts(main).map(row => [row.id, row]));
		using live = new Database(dbPath, { readonly: true });
		live.run("BEGIN");
		const logged: SalvagedPrompt[] = [];
		for (const row of readablePrompts(live)) {
			const before = saved.get(row.id);
			if (!before) logged.push(row);
			else if (before.prompt === row.prompt) saved.delete(row.id);
		}
		const lost: SalvagedPrompt[] = [];
		const deleted = new Set<number>();
		const chronological = saved.size > 0 ? chronologicalIds(live) : undefined;
		for (const row of saved.values()) {
			const listed = indexesList(live, chronological, row);
			if (listed) lost.push(row);
			else if (listed === false) deleted.add(row.id);
		}
		return { logged, lost, deleted };
	} catch (error) {
		logger.warn("Could not read the prompts a damaged history log hides", { dbPath, error: String(error) });
		return undefined;
	}
}

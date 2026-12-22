import type { Database } from "bun:sqlite";

/** Drops the trigram index's triggers, which leaves the index no longer current: the next open makes it again. */
export const HISTORY_TRIGRAM_TRIGGERS_DROP_DDL = `
DROP TRIGGER IF EXISTS history_trigram_ai;
DROP TRIGGER IF EXISTS history_trigram_ad;
`;

/**
 * Runs `write`, a write of `history` on `db`. Where this SQLite lacks the trigram index's tokenizer (older than
 * 3.34), the index's triggers fail that write, or its prepare on a SQLite that loads tokenizers when it prepares a
 * statement; then this drops them, waiting for the write lock as a write does, and runs `write` again. The index then
 * stops being current until an omp that can read it makes it again.
 */
export function retryWithoutTrigramTriggers<T>(db: Database, write: () => T): T {
	try {
		return write();
	} catch (error) {
		if (!(error instanceof Error && error.message.includes("no such tokenizer"))) throw error;
		db.transaction(() => db.run(HISTORY_TRIGRAM_TRIGGERS_DROP_DDL))();
		return write();
	}
}

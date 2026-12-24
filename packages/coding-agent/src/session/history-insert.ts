/** The one write the prompt history makes, shared by the history store and its worker (`./history-insert-worker`). */
import type { Database } from "bun:sqlite";
import type { SqliteFileIdentity } from "@oh-my-pi/pi-utils";

/** A submitted or deleted prompt awaiting the deferred write, with its provenance bound at submission. */
export interface QueuedPrompt {
	prompt: string;
	/** Removes the stored prompt instead of storing it. */
	deleted?: true;
	cwd: string | undefined;
	sessionId: string | undefined;
	/** Unix seconds at submission, written as `created_at` so the row keeps its submission time. */
	createdAt: number;
}

/** States of a batch, the first number of its cell. Whoever moves it out of `Queued` writes the batch. */
export const enum InsertState {
	Queued = 0,
	Running = 1,
	Stored = 2,
	Failed = 3,
	/** Failed on a damaged store, which the thread that owns it repairs. */
	Damaged = 4,
	TakenBack = 5,
	/** The path leads to another file than the one the owner reads: it must follow, and the batch be written there. */
	Replaced = 6,
}

export interface InsertRequest {
	readonly dbPath: string;
	/** The file the owner reads. */
	readonly identity: SqliteFileIdentity;
	readonly rows: readonly QueuedPrompt[];
	/** The state, then for each row the use count {@link insertPrompts} announces. */
	readonly cell: SharedArrayBuffer;
	/** How long to wait for a database lock; sent, as a worker cannot tell that its host is interactive. */
	readonly busyTimeoutMs: number;
}

/** Sent after the cell left `Running`; `error` says why nothing was stored. */
export interface InsertReply {
	readonly error?: { message: string; code?: string };
}

/**
 * Writes `rows` in order, all or none. Before the commit it puts the use count each stored row will have
 * into `cell`, so a reader that already sees the commit also sees the count and does not add the use again.
 */
export function insertPrompts(db: Database, rows: readonly QueuedPrompt[], cell: Int32Array): void {
	const upsert = db.query<{ use_count: number }, [string, number, string | null, string | null]>(`
INSERT INTO history (prompt, created_at, cwd, session_id)
VALUES (?, ?, ?, ?)
ON CONFLICT(prompt) DO UPDATE SET
	created_at = excluded.created_at,
	cwd = excluded.cwd,
	session_id = excluded.session_id,
	use_count = history.use_count + 1
RETURNING use_count
	`);
	db.transaction(() => {
		for (const [index, row] of rows.entries()) {
			if (row.deleted) {
				db.query("DELETE FROM history WHERE prompt = ?").run(row.prompt);
				continue;
			}
			const stored = upsert.get(row.prompt, row.createdAt, row.cwd ?? null, row.sessionId ?? null);
			Atomics.store(cell, index + 1, stored!.use_count);
		}
	})();
}

/** The one write a prompt submission makes, shared by the history store and its worker (`./history-insert-worker`). */
import type { Database } from "bun:sqlite";

/** A submitted prompt awaiting the deferred write, with its provenance bound at submission. */
export interface QueuedPrompt {
	prompt: string;
	cwd: string | undefined;
	sessionId: string | undefined;
	/** Unix seconds at submission, written as `created_at` so the row keeps its submission time. */
	createdAt: number;
}

/** States of a batch's shared cell. Whoever moves it out of `Queued` writes the batch. */
export const enum InsertState {
	Queued = 0,
	Running = 1,
	Stored = 2,
	Failed = 3,
	/** Failed on a damaged store, which the thread that owns it repairs. */
	Damaged = 4,
	TakenBack = 5,
}

export interface InsertRequest {
	readonly dbPath: string;
	readonly rows: readonly QueuedPrompt[];
	readonly cell: SharedArrayBuffer;
	/** How long to wait for a database lock; sent, as a worker cannot tell that its host is interactive. */
	readonly busyTimeoutMs: number;
}

/** Sent after the cell left `Running`; `error` says why nothing was stored. */
export interface InsertReply {
	readonly error?: { message: string; code?: string };
}

/** Stores `rows` in order, all or none. */
export function insertPrompts(db: Database, rows: readonly QueuedPrompt[]): void {
	const upsert = db.query(`
INSERT INTO history (prompt, created_at, cwd, session_id)
VALUES (?, ?, ?, ?)
ON CONFLICT(prompt) DO UPDATE SET
	created_at = excluded.created_at,
	cwd = excluded.cwd,
	session_id = excluded.session_id,
	use_count = history.use_count + 1
	`);
	db.transaction(() => {
		for (const row of rows) upsert.run(row.prompt, row.createdAt, row.cwd ?? null, row.sessionId ?? null);
	})();
}

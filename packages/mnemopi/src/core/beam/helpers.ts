import type { Database, SQLQueryBindings } from "bun:sqlite";
import { logger, withLoopPhase } from "@oh-my-pi/pi-utils";
import { sha256Hex16 } from "../../util/ids";
import { currentEmbeddingModel, embed } from "../embeddings";
import { getMnemopiRuntimeOptions, mnemopiDebugEnabled, withMnemopiRuntimeOptions } from "../runtime-options";
import type { BeamMemoryState } from "./types";

function tableExists(db: Database, table: string): boolean {
	try {
		return (
			db
				.query("SELECT 1 FROM sqlite_master WHERE type IN ('table','virtual table') AND name = ? LIMIT 1")
				.get(table) !== null
		);
	} catch {
		return false;
	}
}

export function encodeVector(embedding: readonly number[]): string {
	return JSON.stringify(embedding);
}

export function vecAvailable(db: Database): boolean {
	return tableExists(db, "vec_episodes");
}

// Per-Database memo for the vec table shape: schema is fixed at open, so
// probing sqlite_master on every insert/search is pure overhead. WeakMap
// keeps no Database alive.
const vecTypeMemo = new WeakMap<Database, "float32" | "int8" | "bit">();

export function effectiveVecType(db: Database): "float32" | "int8" | "bit" {
	const cached = vecTypeMemo.get(db);
	if (cached !== undefined) return cached;
	let resolved: "float32" | "int8" | "bit" = "float32";
	if (vecAvailable(db)) {
		try {
			const row = db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='vec_episodes'").get() as {
				sql?: string;
			} | null;
			const sql = row?.sql ?? "";
			if (sql.includes("int8")) resolved = "int8";
			else if (sql.includes("bit")) resolved = "bit";
		} catch {
			resolved = "float32";
		}
	}
	vecTypeMemo.set(db, resolved);
	return resolved;
}

export function vecInsert(db: Database, rowid: number, embedding: readonly number[]): void {
	const vecType = effectiveVecType(db);
	const embJson = encodeVector(embedding);
	if (vecType === "bit") {
		db.query("INSERT INTO vec_episodes(rowid, embedding) VALUES (?, vec_quantize_binary(?))").run(rowid, embJson);
	} else if (vecType === "int8") {
		db.query("INSERT INTO vec_episodes(rowid, embedding) VALUES (?, vec_quantize_int8(?, 'unit'))").run(
			rowid,
			embJson,
		);
	} else {
		db.query("INSERT INTO vec_episodes(rowid, embedding) VALUES (?, ?)").run(rowid, embJson);
	}
}

export { cosineSimilarity } from "../binary-vectors";
export { sha256Hex16 };

/** Identifies one freshly stored memory whose embedding still needs to be derived. */
export interface EmbedItem {
	readonly memoryId: string;
	readonly content: string;
}

/** One derived vector waiting to be written, keyed to the memory and the exact text embedded. */
export interface StagedEmbedding extends EmbedItem {
	readonly json: string;
}

const INSERT_LIVE_EMBEDDING_SQL = `
	INSERT OR REPLACE INTO memory_embeddings(memory_id, embedding_json, model)
	SELECT ?, ?, ?
	WHERE EXISTS (
		SELECT 1 FROM working_memory
		WHERE id = ? AND superseded_by IS NULL AND COALESCE(embed_text, content) = ?
	) OR EXISTS (
		SELECT 1 FROM episodic_memory
		WHERE id = ? AND superseded_by IS NULL AND content = ?
	)
`;

/**
 * Upsert each staged vector only if its memory is still live (not superseded) and its
 * effective embedding text -- `COALESCE(embed_text, content)` for working memories,
 * `content` for episodic ones -- still equals the text that was embedded. Returns the
 * number of rows actually written, which is what gates callers' cache invalidation.
 * `memory_embeddings` rows are only ever written here, so this is the one place that
 * rejects the two stale writes of a slow `embed()` call: a late vector for a memory
 * whose text changed after an update, and a late vector for a deleted memory.
 *
 * Relies on every `scheduleEmbedding` caller passing exactly the stored effective text
 * (`remember`, `rememberBatch`, `updateWorking` -- which nulls `embed_text` -- and
 * `consolidateToEpisodic`); a mismatched text is silently dropped, not re-embedded.
 */
export function insertLiveEmbeddings(db: Database, rows: readonly StagedEmbedding[], model: string): number {
	using insertEmbedding = db.prepare(INSERT_LIVE_EMBEDDING_SQL);
	let committed = 0;
	for (const row of rows) {
		const result = insertEmbedding.run(
			row.memoryId,
			row.json,
			model,
			row.memoryId,
			row.content,
			row.memoryId,
			row.content,
		);
		committed += result.changes;
	}
	return committed;
}

/** Digest of an embedded text: `embedding_refusals` keys a refusal to it without keeping a copy of the memory. */
export function embeddedTextDigest(text: string): string {
	return Bun.hash(text).toString(36);
}

/**
 * Remember that the embedding provider refused these texts under `model` (a `null` row from
 * `embed()`), so the store-open resume in `reconcileEmbeddingModel` stops re-sending them. Keyed to
 * the digest of the text embedded: an edited memory, or another model, is tried again.
 */
export function recordRefusedEmbeddings(db: Database, items: readonly EmbedItem[], model: string): void {
	if (items.length === 0) return;
	using statement = db.prepare(
		"INSERT OR REPLACE INTO embedding_refusals(memory_id, model, content_digest) VALUES (?, ?, ?)",
	);
	for (const item of items) statement.run(item.memoryId, model, embeddedTextDigest(item.content));
}

async function runEmbedding(beam: BeamMemoryState, items: readonly EmbedItem[]): Promise<void> {
	try {
		const matrix = await embed(items.map(item => item.content));
		if (matrix === null) return;
		// Persisting the vectors runs synchronously on the caller's event loop; label it so a
		// stall is attributable. The embedding itself is awaited above, outside the label.
		withLoopPhase("mnemopi.embed-persist", () => {
			const model = currentEmbeddingModel();
			const staged: StagedEmbedding[] = [];
			const refused: EmbedItem[] = [];
			for (let i = 0; i < items.length; i += 1) {
				const vector = matrix[i];
				const item = items[i];
				if (vector === undefined || item === undefined) continue;
				if (vector === null) {
					refused.push(item);
					continue;
				}
				staged.push({
					memoryId: item.memoryId,
					content: item.content,
					json: JSON.stringify(Array.from(vector)),
				});
			}
			const committed = beam.db.transaction(() => {
				recordRefusedEmbeddings(beam.db, refused, model);
				return insertLiveEmbeddings(beam.db, staged, model);
			})();
			// A recall taken while these vectors were still generating cached an FTS-only ranking, and
			// committing vectors changes what recall returns -- so that cache must be dropped, or the
			// pre-embedding order keeps being served for the whole cache TTL. Gated on `committed`: a
			// batch whose provider returned a short or empty matrix inserts nothing, and a row whose
			// memory was updated or deleted while its vector was in flight is discarded instead of
			// written; neither changes a ranking, and invalidating there would only discard a
			// still-valid cache. Only the query cache is affected; the polyphonic subject dictionary
			// is built from facts/gists, which an embedding batch never touches.
			if (committed > 0) beam.caches.queryCache?.invalidate();
		});
	} catch (error) {
		// Background embedding generation is best-effort: a failing provider, a closed DB
		// during shutdown, or a transient API error must never disrupt the synchronous
		// remember()/consolidate() that scheduled it. Production recall silently degrades
		// to FTS-only for the affected rows, which is the same shape as a misconfigured
		// provider. Log so the failure is diagnosable (#2322).
		logger[mnemopiDebugEnabled() ? "warn" : "debug"]("mnemopi: background embedding failed", {
			itemCount: items.length,
			error: String(error),
		});
	}
}

/**
 * Schedule background embedding generation for one or more freshly stored memories.
 *
 * Mirrors the `scheduleFactExtraction` pattern in `beam/store.ts`: `remember()`,
 * `rememberBatch()`, and `consolidateToEpisodic()` are synchronous, but `embed()` is
 * async (it may hit an HTTP provider), so the task is fired-and-forgotten and tracked
 * on `beam.pendingExtractions` so tests and graceful shutdown can drain it via
 * `flushExtractions()`. The active runtime options (provider, model, API URL/key) are
 * captured here and re-entered inside the task because the `AsyncLocalStorage` scope
 * set by `Mnemopi.#withRuntimeOptions` has already exited by the time the task runs.
 */
export function scheduleEmbedding(beam: BeamMemoryState, items: readonly EmbedItem[]): void {
	const cleaned = items.filter(item => item.content.trim() !== "");
	if (cleaned.length === 0) return;
	const runtimeOptions = getMnemopiRuntimeOptions();
	const task = withMnemopiRuntimeOptions(runtimeOptions, () => runEmbedding(beam, cleaned));
	const pending = beam.pendingExtractions;
	if (pending !== undefined) {
		pending.add(task);
		void task.finally(() => pending.delete(task));
	}
}

/** `WHERE` clause and bindings filtering memory rows by author id, author type and channel; empty when none is set. */
export function authorFilter(
	authorId: string | null,
	authorType: string | null,
	channelId: string | null,
): { where: string; params: SQLQueryBindings[] } {
	const clauses: string[] = [];
	const params: SQLQueryBindings[] = [];
	if (authorId) {
		clauses.push("author_id = ?");
		params.push(authorId);
	}
	if (authorType) {
		clauses.push("author_type = ?");
		params.push(authorType);
	}
	if (channelId) {
		clauses.push("channel_id = ?");
		params.push(channelId);
	}
	return { where: clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`, params };
}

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
		// Only a committed vector changes recall rankings; leave the query cache intact on no-op writes.
		if (committed > 0) beam.caches.queryCache?.invalidate();
	});
}

/**
 * Schedule embedding and persistence for live memories under the caller's runtime options.
 * When `commitBatchSize` is set, finish each batch before submitting the next. Track
 * the entire task so `flushExtractions()` drains all batches, not just the current one.
 */
export function scheduleEmbedding(
	beam: BeamMemoryState,
	items: readonly EmbedItem[],
	{ commitBatchSize = items.length }: { commitBatchSize?: number } = {},
): void {
	const cleaned = items.filter(item => item.content.trim() !== "");
	if (cleaned.length === 0) return;
	const task = withMnemopiRuntimeOptions(getMnemopiRuntimeOptions(), async () => {
		for (let offset = 0; offset < cleaned.length; offset += commitBatchSize) {
			const batch = cleaned.length <= commitBatchSize ? cleaned : cleaned.slice(offset, offset + commitBatchSize);
			try {
				await runEmbedding(beam, batch);
			} catch (error) {
				// Stop if persistence fails (e.g. the store closed). The next open finds the missing rows.
				logger[mnemopiDebugEnabled() ? "warn" : "debug"]("mnemopi: background embedding failed", {
					itemCount: batch.length,
					error: String(error),
				});
				return;
			}
		}
	});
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

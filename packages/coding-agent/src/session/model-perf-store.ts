import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { parseServiceTier, type ServiceTier } from "@oh-my-pi/pi-ai/types";
import {
	checkpointWal,
	getDbBusyTimeoutMs,
	initializeSqliteSchema,
	logger,
	openSqliteDatabaseSync,
	type SqliteFileIdentity,
	sqliteFileIdentity,
} from "@oh-my-pi/pi-utils";

/** One model's running sums. */
type ModelPerfRow = {
	model_key: string;
	samples: number;
	output_tokens: number;
	gen_ms: number;
	ttft_samples: number;
	ttft_ms: number;
};

/** Row shape read from an `omp stats` messages table during backfill. */
type StatsMessageRow = {
	rowid: number;
	timestamp: number;
	provider: string;
	model: string;
	output_tokens: number;
	duration: number;
	ttft: number | null;
	service_tier?: string | null;
};

/** One completed request's timing, folded into the per-model aggregates. */
export interface ModelPerfSample {
	/** Output tokens the provider reported for the turn. */
	outputTokens: number;
	/** Total request duration in milliseconds. */
	durationMs: number;
	/** Time to first token in milliseconds; omit when the provider did not report one. */
	ttftMs?: number;
}

/** Validated sample (see {@link normalizeModelPerfSample}). */
export type ModelPerfInsert = {
	modelKey: string;
	outputTokens: number;
	durationMs: number;
	ttftSamples: 0 | 1;
	ttftMs: number;
};

/** Samples one writer stores together; `seq` grows by one per batch of that writer. */
export type ModelPerfBatch = { seq: number; rows: ModelPerfInsert[] };

/** Recency-weighted per-model performance averages. */
export interface ModelPerfStats {
	/** Decayed sample count backing the averages. */
	samples: number;
	/** Average output tokens/sec over the total request duration. */
	tps: number;
	/** Average time-to-first-token in milliseconds; null when no sample reported one. */
	ttftMs: number | null;
}

/**
 * Decay threshold for the running sums: once a model accumulates this
 * many samples, each new sample first halves every aggregate, turning the
 * plain average into a recency-weighted one (provider speeds drift over time).
 */
const MODEL_PERF_DECAY_AT = 256;
/** meta-table marker set once historical stats.db rows have been imported. */
export const MODEL_PERF_BACKFILL_KEY = "model_perf_backfill_v2";
/**
 * Marker the v1 import wrote to agent.db. Its presence means the aggregates already hold
 * the stats history (tierless, so blended into the bare rows), so the v2 pass
 * keeps the live aggregates and only records itself complete instead of adding
 * the same history again.
 */
const MODEL_PERF_BACKFILL_V1_KEY = "model_perf_backfill";
/** meta-table marker set once the aggregates agent.db held have been copied here. */
const MOVED_KEY = "moved_from_agent_db";
/** Backfill ignores stats.db history older than this; decay makes stale provider speeds worthless anyway. */
const MODEL_PERF_BACKFILL_MAX_AGE_MS = 90 * 86_400_000;
/** Rows fetched per synchronous backfill chunk. */
const MODEL_PERF_BACKFILL_CHUNK = 2048;
/** Hard ceiling on rows scanned per backfill run, whatever the age cutoff admits — bounds total CPU on very high-volume databases (models only seen earlier than the newest N measurable rows get no backfill). */
const MODEL_PERF_BACKFILL_MAX_ROWS = 250_000;
/** A writer's sequence row is dropped once the writer stored nothing for this long. */
const WRITER_MAX_AGE_MS = 86_400_000;

const LIST_ROWS =
	"SELECT model_key, samples, output_tokens, gen_ms, ttft_samples, ttft_ms FROM model_perf WHERE model_key IS NOT NULL";

/**
 * Aggregate row key: the model, plus the service tier when the turn ran on a
 * non-default one (`provider/model@ultrafast`). Tier rows keep a fast serving
 * path's throughput from blending into the standard average — a 300 t/s
 * ultrafast turn and a 25 t/s standard turn are different measurements, not one
 * 160 t/s model. Readers that do not know the tier read the bare
 * `provider/model` row, which stays the standard/default-tier aggregate.
 */
export function modelPerfKey(modelKey: string, serviceTier?: ServiceTier | null): string {
	return serviceTier && serviceTier !== "auto" && serviceTier !== "default" ? `${modelKey}@${serviceTier}` : modelKey;
}

/**
 * Validates one request timing.
 * Returns null for unmeasurable samples (no tokens, no duration). Out-of-range
 * TTFT (>= duration) is bogus latency data; the sample still measures throughput.
 */
export function normalizeModelPerfSample(modelKey: string, sample: ModelPerfSample): ModelPerfInsert | null {
	const { outputTokens, durationMs } = sample;
	if (!Number.isFinite(outputTokens) || outputTokens <= 0) return null;
	if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
	const ttftMs =
		sample.ttftMs !== undefined && Number.isFinite(sample.ttftMs) && sample.ttftMs > 0 && sample.ttftMs < durationMs
			? sample.ttftMs
			: undefined;
	return { modelKey, outputTokens, durationMs, ttftSamples: ttftMs !== undefined ? 1 : 0, ttftMs: ttftMs ?? 0 };
}

/** Adds one sample to its model's sums, halving them first once {@link MODEL_PERF_DECAY_AT} is reached. */
function foldSample(rows: Map<string, ModelPerfRow>, sample: ModelPerfInsert): void {
	const row = rows.get(sample.modelKey);
	const keep = row && row.samples >= MODEL_PERF_DECAY_AT ? 0.5 : 1;
	rows.set(sample.modelKey, {
		model_key: sample.modelKey,
		samples: (row?.samples ?? 0) * keep + 1,
		output_tokens: (row?.output_tokens ?? 0) * keep + sample.outputTokens,
		gen_ms: (row?.gen_ms ?? 0) * keep + sample.durationMs,
		ttft_samples: (row?.ttft_samples ?? 0) * keep + sample.ttftSamples,
		ttft_ms: (row?.ttft_ms ?? 0) * keep + sample.ttftMs,
	});
}

function byKey(rows: Iterable<ModelPerfRow>): Map<string, ModelPerfRow> {
	const map = new Map<string, ModelPerfRow>();
	for (const row of rows) map.set(row.model_key, row);
	return map;
}

/** The aggregates in agent.db, for reads before the first write moves them. */
export function readLegacyModelPerf(db: Database): ModelPerfRow[] {
	return db.query<ModelPerfRow, []>(LIST_ROWS).all();
}

/** Averages of `rows` with the `pending` batches folded in. */
export function modelPerfStats(
	rows: Iterable<ModelPerfRow>,
	pending: readonly ModelPerfBatch[],
): Map<string, ModelPerfStats> {
	const sums = byKey(rows);
	for (const batch of pending) for (const sample of batch.rows) foldSample(sums, sample);
	const stats = new Map<string, ModelPerfStats>();
	for (const row of sums.values()) {
		if (row.gen_ms <= 0 || row.output_tokens <= 0) continue;
		stats.set(row.model_key, {
			samples: row.samples,
			tps: (row.output_tokens * 1000) / row.gen_ms,
			ttftMs: row.ttft_samples > 0 ? row.ttft_ms / row.ttft_samples : null,
		});
	}
	return stats;
}

/**
 * Measured speed per model, in its own database so that writing it never shares a file with logins
 * and settings. The first write copies what agent.db held; those rows stay there for older versions.
 */
export class ModelPerfStore {
	readonly #dbPath: string;
	readonly #agentDbPath: string;
	#db: Database;
	/** The file `#db` was opened on; recovering a damaged one, in any thread or process, puts another at `#dbPath`. */
	#identity: SqliteFileIdentity;

	constructor(dbPath: string, agentDbPath: string) {
		this.#dbPath = dbPath;
		this.#agentDbPath = agentDbPath;
		this.#db = this.#open();
		this.#identity = sqliteFileIdentity(dbPath);
	}

	#open(): Database {
		return openSqliteDatabaseSync(
			this.#dbPath,
			db => {
				db.run("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
				initializeSqliteSchema(db, () =>
					db.run(`
CREATE TABLE IF NOT EXISTS model_perf (
	model_key TEXT PRIMARY KEY NOT NULL,
	samples REAL NOT NULL,
	output_tokens REAL NOT NULL,
	gen_ms REAL NOT NULL,
	ttft_samples REAL NOT NULL,
	ttft_ms REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS writers (id TEXT PRIMARY KEY NOT NULL, seq INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
`),
				);
				// Nothing above reads the tables: a damaged page there would otherwise fail every later read and write.
				const check = db.query<{ quick_check: string }, []>("PRAGMA quick_check(1)").get()?.quick_check;
				if (check !== "ok") {
					throw Object.assign(new Error(`database disk image is malformed (${check})`), {
						code: "SQLITE_CORRUPT",
					});
				}
				return db;
			},
			{ recoverCorruption: true },
		);
	}

	/** The stored rows and `writer`'s last stored batch; undefined until agent.db's rows were moved here. */
	read(writer: string): { rows: ModelPerfRow[]; seq: number } | undefined {
		this.#followReplacement();
		return this.#db.transaction(() => {
			if (!this.#marked(MOVED_KEY)) return undefined;
			return { rows: this.#db.query<ModelPerfRow, []>(LIST_ROWS).all(), seq: this.#storedSeq(writer) };
		})();
	}

	/** Stores the batches of `writer` that are not stored yet, all or none. */
	apply(writer: string, batches: readonly ModelPerfBatch[]): void {
		this.#write(() => {
			const stored = this.#storedSeq(writer);
			const fresh = batches.filter(batch => batch.seq > stored);
			const last = fresh.at(-1);
			if (!last) return;
			const keys = [...new Set(fresh.flatMap(batch => batch.rows.map(row => row.modelKey)))];
			const select = this.#db.query<ModelPerfRow, [string]>(`${LIST_ROWS} AND model_key = ?`);
			const sums = byKey(keys.flatMap(key => select.get(key) ?? []));
			for (const batch of fresh) for (const sample of batch.rows) foldSample(sums, sample);
			this.#put(sums.values());
			const now = Date.now();
			this.#db.query("INSERT OR REPLACE INTO writers VALUES (?, ?, ?)").run(writer, last.seq, now);
			this.#db.query("DELETE FROM writers WHERE updated_at < ?").run(now - WRITER_MAX_AGE_MS);
		});
	}

	/**
	 * One-time import of recent measurable request rows from an `omp stats` database (`messages`
	 * table). A missing file leaves the marker unset so a later `omp stats` run still gets imported.
	 * Walks newest-first over the timestamp index, yielding between chunks so queued batches still
	 * land, and keeps at most {@link MODEL_PERF_DECAY_AT} rows per model within the
	 * {@link MODEL_PERF_BACKFILL_MAX_AGE_MS} window — beyond either bound the live decay would erase
	 * the contribution anyway. Errored turns are excluded; aborted turns with reported usage count,
	 * matching live capture. The sums and the marker land in one transaction.
	 * @returns Number of rows folded in
	 */
	async backfill(statsDbPath: string): Promise<number> {
		if (this.#write(() => this.#marked(MODEL_PERF_BACKFILL_KEY)) || !fs.existsSync(statsDbPath)) return 0;
		const { sums, imported } = await sumStatsHistory(statsDbPath);
		return this.#write(() => {
			if (this.#marked(MODEL_PERF_BACKFILL_KEY)) return 0;
			const live = byKey(this.#db.query<ModelPerfRow, []>(LIST_ROWS).all());
			// New rows: `sums` must stay as it is for a repeat in a replaced file.
			const merged: ModelPerfRow[] = [];
			for (const sum of sums.values()) {
				const row = live.get(sum.model_key);
				merged.push({
					model_key: sum.model_key,
					samples: sum.samples + (row?.samples ?? 0),
					output_tokens: sum.output_tokens + (row?.output_tokens ?? 0),
					gen_ms: sum.gen_ms + (row?.gen_ms ?? 0),
					ttft_samples: sum.ttft_samples + (row?.ttft_samples ?? 0),
					ttft_ms: sum.ttft_ms + (row?.ttft_ms ?? 0),
				});
			}
			this.#put(merged);
			this.#mark(MODEL_PERF_BACKFILL_KEY);
			return imported;
		});
	}

	close(): void {
		try {
			checkpointWal(this.#db);
		} catch (error) {
			logger.debug("Model perf WAL checkpoint on close failed", { error: String(error) });
		}
		this.#db.close();
	}

	/** Reopens the store when another file took its place: this handle would go on using the one moved aside. */
	#followReplacement(): void {
		const identity = sqliteFileIdentity(this.#dbPath);
		if (identity === undefined || identity === this.#identity) return;
		// A failed open keeps the old handle, so the next call tries again.
		const db = this.#open();
		this.#db.close();
		this.#db = db;
		this.#identity = sqliteFileIdentity(this.#dbPath);
	}

	/**
	 * Runs `body` in one write transaction, on a store that holds agent.db's aggregates. `body` runs
	 * again when the file was replaced meanwhile, so it must not change anything outside the database.
	 */
	#write<T>(body: () => T): T {
		for (;;) {
			this.#followReplacement();
			const result = this.#db
				.transaction(() => {
					this.#move();
					return body();
				})
				.immediate();
			// Replaced while this waited for the lock: the write went to the file moved aside, so repeat it in the new one.
			const identity = sqliteFileIdentity(this.#dbPath);
			if (identity === undefined || identity === this.#identity) return result;
		}
	}

	/**
	 * Copies agent.db's aggregates once. Copy and marker commit together, and agent.db is only read, so
	 * an interrupted copy starts over. Runs inside the caller's write transaction.
	 */
	#move(): void {
		if (this.#marked(MOVED_KEY)) return;
		if (fs.existsSync(this.#agentDbPath)) {
			using agentDb = openLiveReader(this.#agentDbPath);
			if (agentDb.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'model_perf'").get()) {
				this.#put(readLegacyModelPerf(agentDb));
				const imported = agentDb
					.query("SELECT 1 FROM meta WHERE key IN (?, ?)")
					.get(MODEL_PERF_BACKFILL_KEY, MODEL_PERF_BACKFILL_V1_KEY);
				if (imported) this.#mark(MODEL_PERF_BACKFILL_KEY);
			}
		}
		this.#mark(MOVED_KEY);
	}

	#put(rows: Iterable<ModelPerfRow>): void {
		const put = this.#db.query("INSERT OR REPLACE INTO model_perf VALUES (?, ?, ?, ?, ?, ?)");
		for (const row of rows) {
			put.run(row.model_key, row.samples, row.output_tokens, row.gen_ms, row.ttft_samples, row.ttft_ms);
		}
	}

	#storedSeq(writer: string): number {
		return this.#db.query<{ seq: number }, [string]>("SELECT seq FROM writers WHERE id = ?").get(writer)?.seq ?? 0;
	}

	#marked(key: string): boolean {
		return this.#db.query("SELECT 1 FROM meta WHERE key = ?").get(key) !== null;
	}

	#mark(key: string): void {
		this.#db.query("INSERT OR REPLACE INTO meta VALUES (?, 'complete')").run(key);
	}
}

/**
 * Opens a database that another thread of this process may hold open. `openSqliteReader` reads the
 * header through a descriptor of its own first, and closing that releases this process's POSIX locks on
 * the file. Not `readonly`: macOS cannot open a WAL database read-only once its sidecars are gone.
 */
function openLiveReader(dbPath: string): Database {
	const db = new Database(dbPath, { readwrite: true, create: false });
	db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
	db.run("PRAGMA query_only = ON");
	return db;
}

/** Per-model sums over the measurable rows of a stats.db; see {@link ModelPerfStore.backfill}. */
async function sumStatsHistory(statsDbPath: string): Promise<{ sums: Map<string, ModelPerfRow>; imported: number }> {
	using statsDb = openLiveReader(statsDbPath);
	// Stats databases written before the served-tier column existed cannot
	// separate a fast serving path's samples from standard ones; those rows
	// import as standard-tier history.
	const hasTier = statsDb
		.query<{ name: string }, []>("PRAGMA table_info(messages)")
		.all()
		.some(column => column.name === "service_tier");
	const select = statsDb.query<StatsMessageRow, [number, number, number, number]>(
		`SELECT rowid, timestamp, provider, model, output_tokens, duration, ttft${hasTier ? ", service_tier" : ""}
FROM messages
WHERE (timestamp < ?1 OR (timestamp = ?1 AND rowid < ?2))
	AND timestamp >= ?3
	AND duration > 0 AND output_tokens > 0 AND stop_reason != 'error'
ORDER BY timestamp DESC, rowid DESC
LIMIT ?4`,
	);
	const cutoff = Date.now() - MODEL_PERF_BACKFILL_MAX_AGE_MS;
	const sums = new Map<string, ModelPerfRow>();
	let cursorTimestamp = Number.MAX_SAFE_INTEGER;
	let cursorRowid = Number.MAX_SAFE_INTEGER;
	let scanned = 0;
	let imported = 0;
	while (scanned < MODEL_PERF_BACKFILL_MAX_ROWS) {
		const chunk = Math.min(MODEL_PERF_BACKFILL_CHUNK, MODEL_PERF_BACKFILL_MAX_ROWS - scanned);
		const rows = select.all(cursorTimestamp, cursorRowid, cutoff, chunk);
		const last = rows.at(-1);
		if (!last) break;
		scanned += rows.length;
		cursorTimestamp = last.timestamp;
		cursorRowid = last.rowid;
		for (const row of rows) {
			const key = modelPerfKey(`${row.provider}/${row.model}`, parseServiceTier(row.service_tier));
			if ((sums.get(key)?.samples ?? 0) >= MODEL_PERF_DECAY_AT) continue;
			const sample = normalizeModelPerfSample(key, {
				outputTokens: row.output_tokens,
				durationMs: row.duration,
				ttftMs: row.ttft ?? undefined,
			});
			if (!sample) continue;
			foldSample(sums, sample);
			imported++;
		}
		if (rows.length < chunk) break;
		await Bun.sleep(0);
	}
	return { sums, imported };
}

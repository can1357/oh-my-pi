import { Database, type Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { SqliteAuthCredentialStore, type ServiceTier, type StoredAuthCredential } from "@oh-my-pi/pi-ai";
import {
	checkpointWal,
	getAgentDbPath,
	getStatsDbPath,
	initializeSqliteConnection,
	initializeSqliteSchema,
	isRecord,
	logger,
	openSqliteDatabase,
	openSqliteDatabaseSync,
	postmortem,
	registerSqliteQuarantineRelease,
	type SqliteFileIdentity,
	sqliteFileIdentity,
} from "@oh-my-pi/pi-utils";
import type { RawSettings as Settings } from "../config/settings";
import { ModelPerfClient } from "./model-perf-client";
import { MODEL_PERF_BACKFILL_KEY, type ModelPerfSample, type ModelPerfStats } from "./model-perf-store";

/** Row shape for settings table queries */
type SettingsRow = {
	key: string;
	value: string;
};

/** Row shape for the model_usage MRU query (ordering column stays in SQL) */
type ModelUsageRow = {
	model_key: string;
};

/**
 * Named usage counters kept in agent.db, one `<kind>_usage` table each:
 * `command` ranks slash-command autocomplete, `hint` retires learned composer hints.
 */
export type UsageKind = (typeof USAGE_KINDS)[number];
const USAGE_KINDS = ["command", "hint"] as const;

/** Prepared statements for one `<kind>_usage` table. */
type UsageStatements = { record: (name: string, nowSec: number) => void; list: Statement };

/**
 * Persisted `<kind>_usage` row. `frecency` is the decayed use count as of `frecency_at`;
 * `count - frecency_count` uses came from pre-v7 writers, which never update frecency.
 */
type UsageRow = { count: number; last_used_at: number; frecency: number; frecency_at: number; frecency_count: number };

/** One counter key's usage. */
export interface UsageStat {
	/** Total uses. */
	count: number;
	/** Decayed use count as of {@link UsageStat.frecencyAt}; see {@link decayFrecency}. */
	frecency: number;
	/** Epoch seconds `frecency` is valid at. */
	frecencyAt: number;
}

/** A use counts half as much per half-life of age. */
const FRECENCY_HALF_LIFE_SEC = 7 * 24 * 60 * 60;

/**
 * Decays a frecency score from `fromSec` to `toSec`. A `toSec` before `fromSec` (a clock
 * set back) decays nothing, so a score never exceeds its use count whatever the clock does.
 */
export function decayFrecency(score: number, fromSec: number, toSec: number): number {
	return toSec > fromSec ? score * 2 ** ((fromSec - toSec) / FRECENCY_HALF_LIFE_SEC) : score;
}

/** Decayed use count of `row` at `nowSec`, dating uses pre-v7 writers recorded at the row's last use. */
function rowFrecency(row: UsageRow, nowSec: number): number {
	const uncounted = row.count - row.frecency_count;
	const legacy = uncounted > 0 ? decayFrecency(uncounted, row.last_used_at, nowSec) : 0;
	return decayFrecency(row.frecency, row.frecency_at, nowSec) + legacy;
}

type AgentConnection = {
	db: Database;
	identity: SqliteFileIdentity;
	releaseRegistration: () => void;
	statements: Statement[];
	settings: Statement;
	getCache: Statement;
	setCache: Statement;
	upsertModelUsage: Statement;
	listModelUsage: Statement;
	usage: Record<UsageKind, UsageStatements>;
	authStore?: SqliteAuthCredentialStore;
};

/** Current agent.db schema version; bump when schema changes require migration. */
export const SCHEMA_VERSION = 8;
const SQLITE_NOW_EPOCH = "CAST(strftime('%s','now') AS INTEGER)";

/** Singleton instances per database path */
const instances = new Map<string, AgentStorage>();
let cancelExitCleanup: (() => void) | undefined;

/**
 * The agent.db surface sessions and tools reach through `Settings.getStorage()`.
 * {@link AgentStorage} implements it over SQLite; a subagent worker's settings
 * mirrors return a remote implementation that runs every call on the main
 * thread's open storage (`thread/services/runtime-remote.ts`), so workers never
 * open a second connection.
 */
export interface AgentStorageApi {
	/** Cached value by key; null when missing or expired. */
	getCache(key: string): string | null;
	/** Set a cached value with expiry time (unix seconds). */
	setCache(key: string, value: string, expiresAtSec: number): void;
	/** Stored auth credentials, optionally filtered by provider. */
	listAuthCredentials(provider?: string, includeDisabled?: boolean): Promise<StoredAuthCredential[]>;
	/** Record a model use ("provider/modelId"), bumping it in the MRU order. */
	recordModelUsage(modelKey: string): void;
	/** Model keys, most recently used first. */
	getModelUsageOrder(): string[];
	/** Fold one completed request's timing into the model's perf aggregates. */
	recordModelPerf(modelKey: string, sample: ModelPerfSample, serviceTier?: ServiceTier | null): Promise<void>;
	/** Recency-weighted perf averages keyed by "provider/modelId". */
	getModelPerf(): Map<string, ModelPerfStats>;
	/** Claim a one-time notice across every process sharing the database. */
	claimNotice(key: string, expiresAtMs: number): boolean;
}

/**
 * SQLite storage for settings, usage, and cache. Explicit credential reads
 * lazily unlock a credential store that borrows the same database connection.
 */
export class AgentStorage implements AgentStorageApi {
	readonly #dbPath: string;
	#active?: AgentConnection;
	#attached = false;
	#opening?: Promise<AgentConnection>;
	#authOpening?: Promise<AgentConnection>;
	#authReady?: AgentConnection;
	#preservedPath?: string;
	#modelUsageCache: string[] | null = null;
	readonly #modelPerf: ModelPerfClient;
	#closing = false;

	private constructor(dbPath: string) {
		this.#dbPath = dbPath;
		this.#modelPerf = new ModelPerfClient(
			path.join(path.dirname(dbPath), "model-perf.db"),
			dbPath,
			// Only the real user db imports stats.db history.
			dbPath === getAgentDbPath() ? getStatsDbPath() : undefined,
		);
	}

	get #db(): Database {
		return this.#connection.db;
	}

	get #connection(): AgentConnection {
		if (this.#active) return this.#active;
		if (this.#closing) throw new Error("AgentStorage is closed");
		// Another SQLite opener may have quarantined this file since settings initialized.
		return openSqliteDatabaseSync(this.#dbPath, this.#attach);
	}

	readonly #recovery = {
		recoverCorruption: true,
		onCorruptionPreserved: (preservedPath: string) => {
			this.#preservedPath = preservedPath;
		},
	};

	readonly #attach = (db: Database): AgentConnection => {
		if (this.#closing) throw new Error("AgentStorage is closed");
		if (this.#active) {
			db.close();
			return this.#active;
		}
		this.#initializeSchema(db);
		this.#hardenPermissions(this.#dbPath);

		const statements: Statement[] = [];
		const prepare = (sql: string) => {
			const stmt = db.prepare(sql);
			statements.push(stmt);
			return stmt;
		};
		let authStore: SqliteAuthCredentialStore | undefined;
		try {
			const preserved = this.#preservedPath;
			if (preserved) {
				// Copy ciphertext and salts before publishing the recovered handle.
				authStore = new SqliteAuthCredentialStore(db, { borrowConnection: true });
				authStore.salvageQuarantinedCredentials(preserved);
			}
			const connection: AgentConnection = {
				db,
				identity: sqliteFileIdentity(this.#dbPath),
				statements,
				authStore,
				settings: prepare("SELECT key, value FROM settings"),
				getCache: prepare(`SELECT value FROM cache WHERE key = ? AND expires_at > ${SQLITE_NOW_EPOCH}`),
				setCache: prepare(
					"INSERT INTO cache (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at",
				),
				upsertModelUsage: prepare(
					`INSERT INTO model_usage (model_key, last_used_at) VALUES (?, ${SQLITE_NOW_EPOCH}) ON CONFLICT(model_key) DO UPDATE SET last_used_at = ${SQLITE_NOW_EPOCH}`,
				),
				listModelUsage: prepare("SELECT model_key FROM model_usage ORDER BY last_used_at DESC"),
				usage: {
					command: this.#prepareUsageStatements(db, prepare, "command"),
					hint: this.#prepareUsageStatements(db, prepare, "hint"),
				},
				releaseRegistration: registerSqliteQuarantineRelease(this.#dbPath, () => this.#detach(false)),
			};
			if (preserved) this.#preservedPath = undefined;
			this.#active = connection;
			this.#attached = true;
			return connection;
		} catch (error) {
			for (const stmt of statements) stmt.finalize();
			authStore?.close();
			throw error;
		}
	};

	#prepareUsageStatements(db: Database, prepare: (sql: string) => Statement, kind: UsageKind): UsageStatements {
		const table = `${kind}_usage`;
		const columns = "count, last_used_at, frecency, frecency_at, frecency_count";
		const select = prepare(`SELECT ${columns} FROM ${table} WHERE name = ?`);
		const upsert = prepare(
			`INSERT INTO ${table} (name, count, last_used_at, frecency, frecency_at, frecency_count) VALUES (?1, 1, ?2, ?3, ?2, 1)
ON CONFLICT(name) DO UPDATE SET count = ${table}.count + 1, last_used_at = excluded.last_used_at, frecency = excluded.frecency, frecency_at = excluded.frecency_at, frecency_count = ${table}.count + 1`,
		);
		// Read-decay-write in one immediate transaction: concurrent windows never lose a use,
		// and uses from pre-v7 writers are folded in before `last_used_at` moves past them.
		const record = db.transaction((name: string, nowSec: number) => {
			const row = select.get(name) as UsageRow | null;
			upsert.run(name, nowSec, (row ? rowFrecency(row, nowSec) : 0) + 1);
		});
		return {
			record: (name, nowSec) => record.immediate(name, nowSec),
			list: prepare(`SELECT name, ${columns} FROM ${table}`),
		};
	}

	/**
	 * Creates tables if missing and migrates legacy settings, writing nothing when the schema is
	 * current (see `initializeSqliteSchema`). The credential store owns its auth schema and shares the cache table.
	 */
	#initializeSchema(db: Database): void {
		db.run("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
		initializeSqliteSchema(db, () => this.#applySchema(db));
	}

	#applySchema(db: Database): void {
		db.run(`
CREATE TABLE IF NOT EXISTS cache (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cache_expires ON cache(expires_at);

CREATE TABLE IF NOT EXISTS model_usage (
	model_key TEXT PRIMARY KEY,
	last_used_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
);

CREATE TABLE IF NOT EXISTS model_perf (
	model_key TEXT PRIMARY KEY,
	samples REAL NOT NULL DEFAULT 0,
	output_tokens REAL NOT NULL DEFAULT 0,
	gen_ms REAL NOT NULL DEFAULT 0,
	ttft_samples REAL NOT NULL DEFAULT 0,
	ttft_ms REAL NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
);

CREATE TABLE IF NOT EXISTS command_usage (
	name TEXT PRIMARY KEY,
	count INTEGER NOT NULL DEFAULT 0,
	last_used_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
);

CREATE TABLE IF NOT EXISTS hint_usage (
	name TEXT PRIMARY KEY,
	count INTEGER NOT NULL DEFAULT 0,
	last_used_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
);

CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notice_claims (
	key TEXT PRIMARY KEY,
	expires_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
`);

		// One-off statements are scoped with `using`: an unfinalized statement keeps the SQLite
		// connection (and agent.db) open after close() until GC collects it.
		using settingsInfoStmt = db.prepare("PRAGMA table_info(settings)");
		const settingsInfo = settingsInfoStmt.all() as Array<{ name?: string }>;
		const hasSettingsTable = settingsInfo.length > 0;
		const hasKey = settingsInfo.some(column => column.name === "key");
		const hasValue = settingsInfo.some(column => column.name === "value");

		if (!hasSettingsTable) {
			db.run(`
CREATE TABLE settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
);
`);
		} else if (!hasKey || !hasValue) {
			// Migrate v1 schema: single JSON blob in `data` column → per-key rows
			let legacySettings: Record<string, unknown> | null = null;
			using legacyRowStmt = db.prepare("SELECT data FROM settings WHERE id = 1");
			const row = legacyRowStmt.get() as { data?: string } | undefined;
			if (row?.data) {
				try {
					const parsed = JSON.parse(row.data);
					if (isRecord(parsed)) {
						legacySettings = parsed;
					} else {
						logger.warn("AgentStorage legacy settings invalid shape");
					}
				} catch (error) {
					logger.warn("AgentStorage failed to parse legacy settings", { error: String(error) });
				}
			}

			const migrate = db.transaction((settings: Record<string, unknown> | null) => {
				db.run("DROP TABLE settings");
				db.run(`
CREATE TABLE settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
);
`);
				if (settings) {
					using insert = db.prepare(
						`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ${SQLITE_NOW_EPOCH})`,
					);
					for (const [key, value] of Object.entries(settings)) {
						if (value === undefined) continue;
						const serialized = JSON.stringify(value);
						if (serialized === undefined) continue;
						insert.run(key, serialized);
					}
				}
			});

			migrate(legacySettings);
		}

		using versionStmt = db.prepare("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1");
		const versionRow = versionStmt.get() as { version?: number } | undefined;
		const schemaVersion = typeof versionRow?.version === "number" ? versionRow.version : 0;
		if (versionRow?.version !== undefined && versionRow.version !== SCHEMA_VERSION) {
			logger.warn("AgentStorage schema version mismatch", {
				current: versionRow.version,
				expected: SCHEMA_VERSION,
			});
		}
		if (schemaVersion < SCHEMA_VERSION) {
			this.#migrateSchema(db, schemaVersion);
			// Only an upgrade (or a fresh db) records the version; rewriting the same
			// row on every open was a write transaction per process start.
			using recordVersionStmt = db.prepare("INSERT OR REPLACE INTO schema_version(version) VALUES (?)");
			recordVersionStmt.run(SCHEMA_VERSION);
		}
	}

	#migrateSchema(db: Database, fromVersion: number): void {
		if (fromVersion < 5) {
			this.#migrateSchemaV4ToV5(db);
		}
		if (fromVersion < 6) {
			// v5 → v6: TPS switched from the post-TTFT decode window to total
			// request duration (hidden reasoning made decode-window rates bogus).
			// Purge the old aggregates and re-arm the stats.db backfill so
			// history is re-imported through the corrected fold.
			db.run("DELETE FROM model_perf");
			using clearBackfillStmt = db.prepare("DELETE FROM meta WHERE key = ?");
			clearBackfillStmt.run(MODEL_PERF_BACKFILL_KEY);
		}
		if (fromVersion < 7) {
			this.#migrateUsageFrecency(db);
		} else if (fromVersion < 8) {
			this.#repairUsageFrecencyColumns(db);
		}
	}

	/**
	 * v7 → v8: earlier v7 builds added `frecency` as a sum of absolute exponentials and grew the
	 * column set in steps, so a v7 table can miss `frecency_at`, `frecency_count`, or both.
	 * Whatever is missing is added and the rows reseeded like a v6 upgrade; a table that already
	 * has the decayed score keeps it.
	 */
	#repairUsageFrecencyColumns(db: Database): void {
		const columns = [
			["frecency", "REAL NOT NULL DEFAULT 0"],
			["frecency_at", "INTEGER NOT NULL DEFAULT 0"],
			["frecency_count", "INTEGER NOT NULL DEFAULT 0"],
		] as const;
		const repair = db.transaction(() => {
			for (const kind of USAGE_KINDS) {
				const table = `${kind}_usage`;
				using infoStmt = db.prepare(`PRAGMA table_info(${table})`);
				const present = new Set((infoStmt.all() as { name: string }[]).map(column => column.name));
				const missing = columns.filter(([name]) => !present.has(name));
				if (missing.length === 0) continue;
				for (const [name, ddl] of missing) db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
				db.run(`UPDATE ${table} SET frecency = count, frecency_at = last_used_at, frecency_count = count`);
			}
		});
		repair();
	}

	/**
	 * v6 → v7: add frecency to the usage tables, seeding each row as if every use happened
	 * at its last use. Uses a still-running v6 window records afterwards stay outside
	 * `frecency_count` and are folded in later; see {@link rowFrecency}.
	 */
	#migrateUsageFrecency(db: Database): void {
		const migrate = db.transaction(() => {
			for (const kind of USAGE_KINDS) {
				const table = `${kind}_usage`;
				db.run(`ALTER TABLE ${table} ADD COLUMN frecency REAL NOT NULL DEFAULT 0`);
				db.run(`ALTER TABLE ${table} ADD COLUMN frecency_at INTEGER NOT NULL DEFAULT 0`);
				db.run(`ALTER TABLE ${table} ADD COLUMN frecency_count INTEGER NOT NULL DEFAULT 0`);
				db.run(`UPDATE ${table} SET frecency = count, frecency_at = last_used_at, frecency_count = count`);
			}
		});
		migrate();
	}

	#migrateSchemaV4ToV5(db: Database): void {
		const migrate = db.transaction(() => {
			db.run("ALTER TABLE settings RENAME TO settings_legacy");
			db.run(`
CREATE TABLE settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
);
`);
			db.run(`
INSERT INTO settings (key, value, updated_at)
SELECT key, value, updated_at
FROM settings_legacy
`);
			db.run("DROP TABLE settings_legacy");

			db.run("ALTER TABLE model_usage RENAME TO model_usage_legacy");
			db.run(`
CREATE TABLE model_usage (
	model_key TEXT PRIMARY KEY,
	last_used_at INTEGER NOT NULL DEFAULT (${SQLITE_NOW_EPOCH})
);
`);
			db.run(`
INSERT INTO model_usage (model_key, last_used_at)
SELECT model_key, last_used_at
FROM model_usage_legacy
`);
			db.run("DROP TABLE model_usage_legacy");
		});
		migrate();
	}

	/**
	 * Returns singleton instance for the given database path, creating if needed.
	 * Retries on the `SQLITE_BUSY` family (including `SQLITE_BUSY_RECOVERY`) with
	 * exponential backoff. Corrupt stores are quarantined and initialized once
	 * from an empty replacement. See issue #2421.
	 * @param dbPath - Path to the SQLite database file (defaults to config path)
	 * @returns AgentStorage instance for the given path
	 */
	static async open(dbPath: string = getAgentDbPath()): Promise<AgentStorage> {
		let storage = instances.get(dbPath);
		if (!storage) {
			fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
			storage = new AgentStorage(dbPath);
			instances.set(dbPath, storage);
			cancelExitCleanup ??= postmortem.register("agent-storage", () => AgentStorage.close(), { exitOnly: true });
		}
		try {
			await storage.#openMetadata();
			if (storage.#closing) throw new Error("AgentStorage is closed");
			return storage;
		} catch (error) {
			if (!storage.#attached && instances.get(dbPath) === storage) {
				instances.delete(dbPath);
				storage.#close();
			}
			throw error;
		}
	}

	async #openMetadata(): Promise<void> {
		if (this.#opening) {
			await this.#opening;
			return;
		}
		if (this.#active) {
			const identity = sqliteFileIdentity(this.#dbPath);
			if (identity === undefined || identity === this.#active.identity) return;
			this.#detach(false);
		}
		const opening = openSqliteDatabase(this.#dbPath, this.#attach, this.#attached ? undefined : this.#recovery);
		this.#opening = opening;
		try {
			await opening;
		} finally {
			this.#opening = undefined;
		}
	}

	/** Flushes deferred writes, closes every process-wide database, and permits reopening them. */
	static close(): void {
		for (const storage of instances.values()) {
			try {
				storage.#close();
			} catch (error) {
				logger.warn("AgentStorage failed to close", { error: String(error) });
			}
		}
		instances.clear();
		cancelExitCleanup?.();
		cancelExitCleanup = undefined;
	}

	#close(): void {
		this.#closing = true;
		this.#modelPerf.close();
		if (!this.#active) return;
		this.#detach(true);
	}

	#detach(checkpoint: boolean): void {
		const connection = this.#active;
		if (!connection) return;
		this.#active = undefined;
		this.#authReady = undefined;
		this.#modelUsageCache = null;
		connection.releaseRegistration();
		if (checkpoint && sqliteFileIdentity(this.#dbPath) === connection.identity) {
			try {
				checkpointWal(connection.db);
			} catch (error) {
				logger.debug("AgentStorage: WAL checkpoint on close failed", { error: String(error) });
			}
		}
		try {
			for (const stmt of connection.statements) stmt.finalize();
			connection.authStore?.close();
		} finally {
			connection.db.close();
		}
	}

	/**
	 * Reads legacy settings persisted in the agent.db `settings` table.
	 * The canonical settings store is `config.yml`; this accessor only
	 * exists so the config loader can migrate values from older installs.
	 * @returns Settings object, or null if no settings are stored
	 */
	getSettings(): Settings | null {
		const rows = (this.#connection.settings.all() as SettingsRow[]) ?? [];
		if (rows.length === 0) return null;
		const settings: Record<string, unknown> = {};
		for (const row of rows) {
			try {
				settings[row.key] = JSON.parse(row.value) as unknown;
			} catch (error) {
				logger.warn("AgentStorage failed to parse setting", {
					key: row.key,
					error: String(error),
				});
			}
		}
		return settings as Settings;
	}

	/**
	 * Drops legacy `settings` rows after they have been written to config.yml.
	 * The table is only a migration source; leaving rows would resurrect values
	 * if config.yml is later deleted.
	 */
	clearMigratedSettings(): void {
		this.#db.run("DELETE FROM settings");
	}

	/**
	 * Records model usage, updating the last-used timestamp.
	 * @param modelKey - Model key in "provider/modelId" format
	 */
	recordModelUsage(modelKey: string): void {
		try {
			this.#connection.upsertModelUsage.run(modelKey);
			this.#modelUsageCache = null;
		} catch (error) {
			logger.warn("AgentStorage failed to record model usage", { modelKey, error: String(error) });
		}
	}

	/**
	 * Gets model keys ordered by most recently used.
	 * Results are cached until recordModelUsage is called.
	 * @returns Array of model keys ("provider/modelId") in MRU order
	 */
	getModelUsageOrder(): string[] {
		if (this.#modelUsageCache) {
			return this.#modelUsageCache;
		}
		try {
			const rows = this.#connection.listModelUsage.all() as ModelUsageRow[];
			this.#modelUsageCache = rows.map(row => row.model_key);
			return this.#modelUsageCache;
		} catch (error) {
			logger.warn("AgentStorage failed to get model usage order", { error: String(error) });
			return [];
		}
	}
	/**
	 * Records one use of `name`, bumping its count, frecency, and last-used timestamp.
	 * Failures are logged, never thrown: usage counts are advisory.
	 * @param name - Counter key, e.g. a canonical command name ("model", "skill:review") or hint id
	 */
	recordUsage(kind: UsageKind, name: string): void {
		try {
			this.#connection.usage[kind].record(name, Math.floor(Date.now() / 1000));
		} catch (error) {
			logger.warn("AgentStorage failed to record usage", { kind, name, error: String(error) });
		}
	}

	/**
	 * Claims a one-time notice: true only for the first claim of `key` among every
	 * process sharing this database, so concurrent omp windows show it once. The
	 * claim lasts until `expiresAtMs`, when the notice no longer applies.
	 * Failures are logged and return false: a notice that cannot be recorded
	 * stays unshown rather than repeating on every check.
	 */
	claimNotice(key: string, expiresAtMs: number): boolean {
		try {
			using prune = this.#db.prepare("DELETE FROM notice_claims WHERE expires_at_ms <= ?");
			prune.run(Date.now());
			using claim = this.#db.prepare("INSERT OR IGNORE INTO notice_claims (key, expires_at_ms) VALUES (?, ?)");
			return claim.run(key, expiresAtMs).changes > 0;
		} catch (error) {
			logger.warn("AgentStorage failed to claim notice", { key, error: String(error) });
			return false;
		}
	}

	/**
	 * Gets usage stats of one kind; empty when the read fails.
	 * @returns Counter key → use count and frecency
	 */
	listUsage(kind: UsageKind): Map<string, UsageStat> {
		try {
			const rows = this.#connection.usage[kind].list.all() as Array<{ name: string } & UsageRow>;
			const nowSec = Math.floor(Date.now() / 1000);
			const stats = new Map<string, UsageStat>();
			for (const row of rows) {
				stats.set(row.name, { count: row.count, frecency: rowFrecency(row, nowSec), frecencyAt: nowSec });
			}
			return stats;
		} catch (error) {
			logger.warn("AgentStorage failed to list usage", { kind, error: String(error) });
			return new Map();
		}
	}

	/**
	 * Folds one completed request's timing into the per-model aggregates backing
	 * the /models TPS/TTFT display. Unmeasurable samples are dropped silently. A worker thread writes
	 * them to `model-perf.db` in batches.
	 * @param modelKey - Model key in "provider/modelId" format
	 * @param serviceTier - Tier the turn ran on; non-default tiers aggregate in
	 * their own row
	 */
	recordModelPerf(modelKey: string, sample: ModelPerfSample, serviceTier?: ServiceTier | null): Promise<void> {
		return this.#modelPerf.record(modelKey, sample, serviceTier);
	}

	/**
	 * Returns recency-weighted TPS/TTFT averages for every model with recorded
	 * requests, keyed by "provider/modelId", including every sample this process recorded.
	 * Read by the /models browser. Also starts the one-time background stats.db import; until it
	 * completes, models without live samples are simply absent.
	 */
	getModelPerf(): Map<string, ModelPerfStats> {
		try {
			return this.#modelPerf.read(this.#db);
		} catch (error) {
			logger.warn("AgentStorage failed to read model perf", { error: String(error) });
			return new Map();
		}
	}

	async #getAuthConnection(): Promise<AgentConnection> {
		if (this.#closing) throw new Error("AgentStorage is closed");
		if (this.#authOpening) return this.#authOpening;
		if (this.#authReady) {
			const identity = sqliteFileIdentity(this.#dbPath);
			if (identity === undefined || identity === this.#authReady.identity) return this.#authReady;
		}
		const opening = this.#openAuthConnection();
		this.#authOpening = opening;
		try {
			return await opening;
		} finally {
			this.#authOpening = undefined;
		}
	}

	async #openAuthConnection(): Promise<AgentConnection> {
		await this.#openMetadata();
		for (let attempt = 0; attempt < 2; attempt++) {
			const connection = this.#connection;
			if (this.#authReady === connection) return connection;
			let opened: AgentConnection | undefined;
			try {
				opened = await initializeSqliteConnection(this.#dbPath, connection, async db => {
					if (this.#active !== connection) return;
					const store = (connection.authStore ??= new SqliteAuthCredentialStore(db, {
						borrowConnection: true,
					}));
					await store.unlock();
					return connection;
				});
			} catch (error) {
				if (this.#active === connection) {
					connection.authStore?.close();
					connection.authStore = undefined;
				}
				throw error;
			}
			if (this.#closing) throw new Error("AgentStorage is closed");
			if (opened === connection && this.#active === connection) {
				this.#authReady = connection;
				return connection;
			}
			if (this.#active === connection) this.#detach(false);
			await this.#openMetadata();
		}
		throw new Error(`Credential database changed during initialization: ${this.#dbPath}`);
	}

	/**
	 * Lists auth credentials, optionally filtered by provider.
	 * Only returns active (non-disabled) credentials by default.
	 * @param provider - Optional provider name to filter by
	 * @param includeDisabled - If true, includes disabled credentials
	 * @returns Array of stored credentials with their database IDs
	 */
	async listAuthCredentials(provider?: string, includeDisabled = false): Promise<StoredAuthCredential[]> {
		const connection = await this.#getAuthConnection();
		if (this.#closing) throw new Error("AgentStorage is closed");
		const store = connection.authStore;
		if (this.#active !== connection || !store) {
			throw new Error(`Credential database changed during initialization: ${this.#dbPath}`);
		}
		return includeDisabled ? store.listAllAuthCredentials(provider) : store.listAuthCredentials(provider);
	}

	/**
	 * Gets a cached value by key. Returns null if not found or expired.
	 */
	getCache(key: string): string | null {
		try {
			const row = this.#connection.getCache.get(key) as { value: string } | null;
			return row?.value ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * Sets a cached value with expiry time (unix seconds).
	 */
	setCache(key: string, value: string, expiresAtSec: number): void {
		try {
			this.#connection.setCache.run(key, value, expiresAtSec);
		} catch {
			// Cache writes are best effort.
		}
	}

	/**
	 * Restricts the agent dir to 0700 and the db to 0600, touching each only when
	 * its mode differs. POSIX modes are meaningless on Windows, so it is a no-op there.
	 */
	#hardenPermissions(dbPath: string): void {
		if (process.platform === "win32") return;
		const dir = path.dirname(dbPath);
		AgentStorage.#chmodIfNeeded(dir, 0o700, "AgentStorage failed to chmod agent dir");
		AgentStorage.#chmodIfNeeded(dbPath, 0o600, "AgentStorage failed to chmod db file");
	}

	static #chmodIfNeeded(target: string, mode: number, failureMessage: string): void {
		let current: number;
		try {
			current = fs.statSync(target).mode & 0o777;
		} catch {
			// Missing target (e.g. db not yet materialized): nothing to harden.
			return;
		}
		if (current === mode) return;
		try {
			fs.chmodSync(target, mode);
		} catch (error) {
			logger.warn(failureMessage, { path: target, error: String(error) });
		}
	}
}

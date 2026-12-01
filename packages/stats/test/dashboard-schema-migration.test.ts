import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { getModelDashboardStats, getOverviewStats } from "@oh-my-pi/omp-stats/aggregator";
import * as db from "@oh-my-pi/omp-stats/db";
import { refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import { getConfigRootDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-schema-migration-");

/**
 * A 19.3-era `stats.db`: `messages` exists, but the `aiu_nano` column added
 * for Copilot AI credits has not been migrated yet (#21276).
 */
async function plantPreAiuNanoDatabase(): Promise<void> {
	await fs.mkdir(getConfigRootDir(), { recursive: true });
	const legacy = new Database(getStatsDbPath());
	legacy.run(`
		CREATE TABLE messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			model TEXT NOT NULL,
			provider TEXT NOT NULL,
			api TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			duration INTEGER,
			ttft INTEGER,
			stop_reason TEXT NOT NULL,
			error_message TEXT,
			input_tokens INTEGER NOT NULL,
			output_tokens INTEGER NOT NULL,
			cache_read_tokens INTEGER NOT NULL,
			cache_write_tokens INTEGER NOT NULL,
			total_tokens INTEGER NOT NULL,
			premium_requests REAL NOT NULL,
			cost_input REAL NOT NULL,
			cost_output REAL NOT NULL,
			cost_cache_read REAL NOT NULL,
			cost_cache_write REAL NOT NULL,
			cost_total REAL NOT NULL,
			UNIQUE(session_file, entry_id)
		);
		CREATE TABLE meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
	`);
	legacy
		.query(
			`INSERT INTO messages (
				session_file, entry_id, folder, model, provider, api, timestamp, duration, ttft, stop_reason,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
				cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total
			) VALUES (?, ?, '/work/a', 'model-x', 'prov', 'openai-responses', ?, 2000, 300, 'stop',
				100, 40, 60, 0, 200, 0, 0.01, 0.02, 0.001, 0, 0.031)`,
		)
		.run("/tmp/pre-aiu.jsonl", "legacy-row", Date.now() - 60_000);
	legacy.close();
}

function hasAiuNanoColumn(database: Database): boolean {
	return database
		.query<{ name: string }, []>("PRAGMA table_info(messages)")
		.all()
		.some(column => column.name === "aiu_nano");
}

/** Hold the write lock from another connection while `fn` runs. */
async function whileLocked<T>(fn: () => Promise<T> | T): Promise<T> {
	const writer = new Database(getStatsDbPath());
	writer.run("BEGIN IMMEDIATE");
	writer.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('open-lock-test', 'held')");
	try {
		return await fn();
	} finally {
		writer.run("ROLLBACK");
		writer.close();
	}
}

describe("dashboard queries against a pre-aiu_nano schema", () => {
	it("migrates the column before serving overview and model-dashboard payloads", async () => {
		await plantPreAiuNanoDatabase();

		const overview = await getOverviewStats("all");
		const models = await getModelDashboardStats("all");

		expect(overview.overall.totalRequests).toBe(1);
		expect(overview.overall.totalAiuNano).toBeNull();
		expect(models.byModel).toHaveLength(1);
		expect(models.byModel[0]?.totalRequests).toBe(1);

		const opened = db.currentDb();
		expect(opened).not.toBeNull();
		expect(hasAiuNanoColumn(opened!)).toBe(true);

		await expect(refreshRollups()).resolves.toBeUndefined();
	});

	it("retries dashboard queries after a locked init instead of serving 'no such column: aiu_nano'", async () => {
		await plantPreAiuNanoDatabase();

		const prevTimeout = process.env[db.STATS_BUSY_TIMEOUT_MS_ENV];
		process.env[db.STATS_BUSY_TIMEOUT_MS_ENV] = "25";
		try {
			const lockedError = await whileLocked(() => getOverviewStats("all")).then(
				() => null,
				(error: unknown) => String(error),
			);
			expect(lockedError).toMatch(/locked|busy/i);
			expect(lockedError).not.toMatch(/no such column/i);
			// A failed init must not publish the unmigrated handle, or the next
			// overview / model-dashboard query would skip ALTER and throw
			// "no such column: aiu_nano" until a later writer migrated the file.
			expect(db.currentDb()).toBeNull();

			const overview = await getOverviewStats("all");
			const models = await getModelDashboardStats("all");
			expect(overview.overall.totalRequests).toBe(1);
			expect(models.byModel[0]?.totalRequests).toBe(1);
			expect(hasAiuNanoColumn(db.currentDb()!)).toBe(true);
			await expect(refreshRollups()).resolves.toBeUndefined();
		} finally {
			if (prevTimeout === undefined) delete process.env[db.STATS_BUSY_TIMEOUT_MS_ENV];
			else process.env[db.STATS_BUSY_TIMEOUT_MS_ENV] = prevTimeout;
		}
	}, 20_000);
});

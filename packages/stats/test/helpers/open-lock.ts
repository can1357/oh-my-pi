import { Database } from "bun:sqlite";
import { STATS_BUSY_TIMEOUT_MS_ENV } from "@oh-my-pi/omp-stats/db";
import { getStatsDbPath } from "@oh-my-pi/pi-utils";

/** Hold the write lock from another connection while `fn` runs. */
export async function whileLocked<T>(fn: () => Promise<T> | T): Promise<T> {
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

/**
 * Run `fn` with {@link STATS_BUSY_TIMEOUT_MS_ENV} set to `ms`, then restore
 * the previous value (or delete the variable if it was unset).
 */
export async function withBusyTimeout<T>(ms: number, fn: () => Promise<T> | T): Promise<T> {
	const previous = process.env[STATS_BUSY_TIMEOUT_MS_ENV];
	process.env[STATS_BUSY_TIMEOUT_MS_ENV] = String(ms);
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env[STATS_BUSY_TIMEOUT_MS_ENV];
		else process.env[STATS_BUSY_TIMEOUT_MS_ENV] = previous;
	}
}

import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as db from "@oh-my-pi/omp-stats/db";
import { refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { getStatsDbPath } from "@oh-my-pi/pi-utils";
import { whileLocked, withBusyTimeout } from "./helpers/open-lock";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-open-lock-");

function request(entryId: string, timestamp: number): MessageStats {
	return {
		sessionFile: "/tmp/open-lock.jsonl",
		entryId,
		folder: "/work/a",
		model: "model-x",
		provider: "prov",
		api: "openai-responses",
		timestamp,
		duration: 2000,
		ttft: 300,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 100,
			output: 40,
			cacheRead: 60,
			cacheWrite: 0,
			totalTokens: 200,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
		},
		agentType: "main",
	};
}

/** Run `fn` in a whole-hour timezone, where daily activity reads the hourly rollup. */
async function inUtc(fn: () => Promise<void>): Promise<void> {
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const previousTz = process.env.TZ;
	process.env.TZ = "UTC";
	try {
		await fn();
	} finally {
		// Put back the zone seen before: UTC under bun test's pin, or the host's zone
		// when an earlier file in this process deleted TZ. Deleting TZ here would drop
		// the pin and run later files in the host's zone.
		process.env.TZ = previousTz ?? zone;
	}
	expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
}

describe("opening the stats database", () => {
	it("reopens an initialized database without taking the write lock", async () => {
		await db.initDb();
		db.insertMessageStats([request("a", Date.now() - 60 * 60_000)]);
		db.closeDb();
		// Another process mid-write: a write here would wait out the busy timeout
		// and reject with "database is locked".
		const started = performance.now();
		const outcome = await whileLocked(() => db.initDb()).then(
			() => "opened",
			(error: unknown) => String(error),
		);
		expect(outcome).toBe("opened");
		expect(performance.now() - started).toBeLessThan(2_000);
	}, 20_000);

	it("reads the daily activity while another connection holds the write lock", async () => {
		await db.initDb();
		const timestamp = Date.now() - 60 * 60_000;
		db.insertMessageStats([request("a", timestamp), request("b", timestamp + 1)]);
		await refreshRollups();
		db.closeDb();
		const points = await whileLocked(() => db.readDailyActivity());
		expect(points?.reduce((sum, point) => sum + point.requests, 0)).toBe(2);
	}, 20_000);

	it.each([
		// Another build's rollup: same columns, other fact definitions. Only a writable open rebuilds it, which the
		// read-only paint never does.
		[
			"the stored rollup was built under another version",
			"UPDATE message_rollup SET requests = requests * 10; UPDATE meta SET value = 'other' WHERE key = 'rollup_version'",
		],
		[
			"the database was written before the hourly rollup",
			"DROP TABLE message_rollup; DROP TABLE rollup_dirty; DELETE FROM meta WHERE key = 'rollup_version'",
		],
	])(
		"reads the raw rows when %s",
		async (_, plant) => {
			await inUtc(async () => {
				await db.initDb();
				const timestamp = Date.now() - 60 * 60_000;
				db.insertMessageStats([request("a", timestamp), request("b", timestamp + 1)]);
				await refreshRollups();
				db.closeDb();
				const raw = new Database(getStatsDbPath());
				raw.exec(plant);
				raw.close();
				expect(db.readDailyActivity()?.reduce((sum, point) => sum + point.requests, 0)).toBe(2);
			});
		},
		20_000,
	);

	it("reads no activity before any database exists", () => {
		expect(db.readDailyActivity()).toBeNull();
	});

	it("does not publish an unmigrated db singleton when initDb fails on a transient write lock and completes migrations on retry", async () => {
		await db.initDb();
		const ts = Date.now() - 60_000;
		db.insertMessageStats([request("lock-retry", ts)]);
		db.closeDb();

		// Put the database in a pending-migration state so initDb must write during initialization.
		const raw = new Database(getStatsDbPath());
		raw.run("UPDATE messages SET cost_no_cache_input = NULL WHERE entry_id = 'lock-retry'");
		raw.run("DELETE FROM meta WHERE key = 'cost_no_cache_input_v1'");
		raw.close();

		await withBusyTimeout(25, async () => {
			await expect(whileLocked(() => db.initDb())).rejects.toThrow(/locked|busy/i);
			// Failed init must close its handle and leave the singleton unset so retry re-runs migrations.
			expect(db.currentDb()).toBeNull();

			// Retry after the transient lock clears: migrations and backfills must run to completion.
			await db.initDb();
			const opened = db.currentDb();
			expect(opened).not.toBeNull();
			const row = opened!
				.query<{ cost_no_cache_input: number | null }, []>(
					"SELECT cost_no_cache_input FROM messages WHERE entry_id = 'lock-retry'",
				)
				.get();
			expect(row?.cost_no_cache_input).not.toBeNull();
			const backfillSentinel = opened!
				.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'cost_no_cache_input_v1'")
				.get();
			expect(backfillSentinel?.value).toBe("complete");
		});
	}, 20_000);

	it("leaves the singleton unpublished and entry_patch_v1 unset when the entry_patch backfill fails on a transient write lock, and runs it on retry", async () => {
		await db.initDb();
		db.closeDb();

		// A cursor the backfill drops: its file was modified after entry_patch records were first written.
		const sessionFile = "/tmp/open-lock-entry-patch.jsonl";
		const raw = new Database(getStatsDbPath());
		raw.query("INSERT INTO file_offsets (session_file, offset, last_modified) VALUES (?, 1, ?)").run(
			sessionFile,
			Date.parse("2026-11-20T00:00:00Z"),
		);
		raw.run("DELETE FROM meta WHERE key = 'entry_patch_v1'");
		raw.close();
		const state = () => {
			const reader = new Database(getStatsDbPath());
			try {
				return {
					key: reader.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'entry_patch_v1'").get()
						?.value,
					cursors: reader
						.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM file_offsets WHERE session_file = ?")
						.get(sessionFile)?.n,
				};
			} finally {
				reader.close();
			}
		};

		const prevTimeout = process.env[db.STATS_BUSY_TIMEOUT_MS_ENV];
		process.env[db.STATS_BUSY_TIMEOUT_MS_ENV] = "25";
		try {
			await expect(whileLocked(() => db.initDb())).rejects.toThrow(/locked|busy/i);
			expect(db.currentDb()).toBeNull();
			expect(state()).toEqual({ key: undefined, cursors: 1 });

			await db.initDb();
			expect(db.currentDb()).not.toBeNull();
			expect(state()).toEqual({ key: "complete", cursors: 0 });
		} finally {
			if (prevTimeout === undefined) delete process.env[db.STATS_BUSY_TIMEOUT_MS_ENV];
			else process.env[db.STATS_BUSY_TIMEOUT_MS_ENV] = prevTimeout;
		}
	}, 20_000);
});

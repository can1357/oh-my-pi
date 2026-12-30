/**
 * `perf.db`: what the daemon's `perf` module keeps of drained sampling windows, beside the WALs
 * (`./wal`) in the same directory.
 *
 * - `windows`: one row per thread window: busy share over time and the worst stall of each.
 * - `frames`: on-CPU µs per function per UTC day, build and thread, self and inclusive (a function
 *   counts once per stack): the CPU eaters.
 * - `stacks`: self µs per folded stack per day, build and thread, for flame graphs.
 * - `stalls`: every busy stretch of at least `STALL_MIN_MS`, with its dominant stack and innermost
 *   source frame: stutters, and freezes at the long end.
 * - `app_frames`: the frames that are omp's own code (`PerfWindow.app`), with the last day of each.
 * - `digest`: one row, the state of the last digest sent from here (`./digest`).
 *
 * Rows older than {@link RETENTION_DAYS} are dropped on every aggregation.
 *
 * @example
 * ```sql
 * -- CPU eaters of the main thread this week
 * SELECT frame, sum(self_us) / 1e3 AS self_ms, sum(total_us) / 1e3 AS total_ms FROM frames
 *  WHERE thread = 'main' AND day >= date('now', '-7 days') GROUP BY frame ORDER BY self_ms DESC LIMIT 20;
 * -- freezes, worst first
 * SELECT datetime(at / 1000, 'unixepoch'), thread, ms, cause FROM stalls WHERE ms >= 1000 ORDER BY ms DESC;
 * ```
 */
import { Database } from "bun:sqlite";
import * as path from "node:path";
import { isRecord, logger, parseJsonlLenient } from "@oh-my-pi/pi-utils";
import type { PerfStall, PerfWindow } from "./protocol";
import { drainWals, type WalDrain } from "./wal";

const SCHEMA_VERSION = 2;
const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

/** Outcome of one {@link aggregatePerfDir}. */
export interface PerfAggregation extends WalDrain {
	/** Windows recorded. */
	windows: number;
}

/** The aggregate database of a perf directory. */
export function perfDbPath(dir: string): string {
	return path.join(dir, "perf.db");
}

/**
 * Drain every unlocked WAL in `dir` into its `perf.db`, then drop rows older than
 * {@link RETENTION_DAYS} before `now`. Opens (and creates) the database only when a WAL is drained.
 */
export async function aggregatePerfDir(dir: string, now = Date.now()): Promise<PerfAggregation> {
	let db: PerfDb | undefined;
	let windows = 0;
	try {
		const drain = await drainWals(dir, text => {
			db ??= new PerfDb(perfDbPath(dir));
			windows += db.record(text);
		});
		db?.prune(now - RETENTION_DAYS * DAY_MS);
		return { ...drain, windows };
	} finally {
		db?.close();
	}
}

class PerfDb {
	readonly #db: Database;
	readonly #insertWindow;
	readonly #addFrame;
	readonly #addStack;
	readonly #insertStall;
	readonly #addAppFrame;

	constructor(dbPath: string) {
		const db = new Database(dbPath, { create: true });
		this.#db = db;
		db.run("PRAGMA journal_mode = WAL");
		db.run("PRAGMA busy_timeout = 2000");
		migratePerfDb(db);
		this.#insertWindow = db.prepare(
			"INSERT INTO windows (at, pid, build, thread, wall_ms, busy_ms, max_stall_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);
		this.#addFrame = db.prepare(
			`INSERT INTO frames (day, build, thread, frame, self_us, total_us) VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT DO UPDATE SET self_us = self_us + excluded.self_us, total_us = total_us + excluded.total_us`,
		);
		this.#addStack = db.prepare(
			`INSERT INTO stacks (day, build, thread, stack, self_us) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT DO UPDATE SET self_us = self_us + excluded.self_us`,
		);
		this.#insertStall = db.prepare(
			"INSERT INTO stalls (at, pid, build, thread, ms, cause, stack) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);
		this.#addAppFrame = db.prepare(
			`INSERT INTO app_frames (frame, day) VALUES (?, ?)
			 ON CONFLICT DO UPDATE SET day = excluded.day WHERE day < excluded.day`,
		);
	}

	/** Record every valid window line of `text` in one transaction; returns how many. Bad lines are logged and skipped. */
	record(text: string): number {
		let recorded = 0;
		this.#db.transaction(() => {
			const windows = parseJsonlLenient(text, {
				onMalformedRecord: () => logger.debug("perf: skipped a torn WAL line"),
			});
			for (const window of windows) {
				if (!isPerfWindow(window)) {
					logger.debug("perf: skipped a malformed WAL line");
					continue;
				}
				this.#recordWindow(window);
				recorded++;
			}
		})();
		return recorded;
	}

	#recordWindow(window: PerfWindow): void {
		const { at, pid, build, thread } = window;
		const day = new Date(at).toISOString().slice(0, 10);
		let maxStallMs = 0;
		for (const stall of window.stalls) {
			maxStallMs = Math.max(maxStallMs, stall.ms);
			this.#insertStall.run(stall.at, pid, build, thread, stall.ms, stall.cause, stall.stack);
		}
		this.#insertWindow.run(at, pid, build, thread, window.wallMs, window.busyMs, maxStallMs);
		const frames = new Map<string, { self: number; total: number }>();
		const seen = new Set<string>();
		for (const stack in window.stacks) {
			const us = window.stacks[stack]!;
			this.#addStack.run(day, build, thread, stack, us);
			const names = stack.split(";");
			seen.clear();
			for (let i = 0; i < names.length; i++) {
				const name = names[i]!;
				let frame = frames.get(name);
				if (!frame) {
					frame = { self: 0, total: 0 };
					frames.set(name, frame);
				}
				if (i === names.length - 1) frame.self += us;
				// Recursion: a function counts once per stack toward its inclusive time.
				if (!seen.has(name)) {
					seen.add(name);
					frame.total += us;
				}
			}
		}
		for (const [name, { self, total }] of frames) this.#addFrame.run(day, build, thread, name, self, total);
		for (const frame of window.app ?? []) this.#addAppFrame.run(frame, day);
	}

	/** Drop rows from before epoch ms `cutoff`. */
	prune(cutoff: number): void {
		const day = new Date(cutoff).toISOString().slice(0, 10);
		this.#db.transaction(() => {
			this.#db.run("DELETE FROM windows WHERE at < ?", [cutoff]);
			this.#db.run("DELETE FROM stalls WHERE at < ?", [cutoff]);
			this.#db.run("DELETE FROM frames WHERE day < ?", [day]);
			this.#db.run("DELETE FROM stacks WHERE day < ?", [day]);
			this.#db.run("DELETE FROM app_frames WHERE day < ?", [day]);
		})();
	}

	close(): void {
		this.#db.close();
	}
}

/** Bring `db` to the current schema. */
export function migratePerfDb(db: Database): void {
	const { user_version: version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
	if (version >= SCHEMA_VERSION) return;
	const upgrade = db.transaction(() => {
		db.run(`CREATE TABLE IF NOT EXISTS windows (
			at INTEGER NOT NULL, pid INTEGER NOT NULL, build TEXT NOT NULL, thread TEXT NOT NULL,
			wall_ms REAL NOT NULL, busy_ms REAL NOT NULL, max_stall_ms REAL NOT NULL
		)`);
		db.run("CREATE INDEX IF NOT EXISTS windows_at ON windows (at)");
		db.run(`CREATE TABLE IF NOT EXISTS frames (
			day TEXT NOT NULL, build TEXT NOT NULL, thread TEXT NOT NULL, frame TEXT NOT NULL,
			self_us INTEGER NOT NULL, total_us INTEGER NOT NULL,
			PRIMARY KEY (day, build, thread, frame)
		) WITHOUT ROWID`);
		db.run(`CREATE TABLE IF NOT EXISTS stacks (
			day TEXT NOT NULL, build TEXT NOT NULL, thread TEXT NOT NULL, stack TEXT NOT NULL,
			self_us INTEGER NOT NULL,
			PRIMARY KEY (day, build, thread, stack)
		) WITHOUT ROWID`);
		db.run(`CREATE TABLE IF NOT EXISTS stalls (
			at INTEGER NOT NULL, pid INTEGER NOT NULL, build TEXT NOT NULL, thread TEXT NOT NULL,
			ms REAL NOT NULL, cause TEXT NOT NULL, stack TEXT NOT NULL
		)`);
		db.run("CREATE INDEX IF NOT EXISTS stalls_at ON stalls (at)");
		db.run("CREATE INDEX IF NOT EXISTS stalls_ms ON stalls (ms)");
		db.run("CREATE TABLE IF NOT EXISTS app_frames (frame TEXT PRIMARY KEY, day TEXT NOT NULL) WITHOUT ROWID");
		db.run(`CREATE TABLE IF NOT EXISTS digest (
			one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL, pending INTEGER NOT NULL,
			claimed_at INTEGER NOT NULL, attempted_at INTEGER NOT NULL, through INTEGER NOT NULL
		)`);
		db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
	});
	// Immediate: another process upgrading at the same time is waited for instead of failing this one.
	upgrade.immediate();
}

function hasNumberValues(record: Record<string, unknown>): boolean {
	for (const key in record) {
		if (typeof record[key] !== "number") return false;
	}
	return true;
}

function isPerfStall(value: unknown): value is PerfStall {
	return (
		isRecord(value) &&
		typeof value.at === "number" &&
		typeof value.ms === "number" &&
		typeof value.cause === "string" &&
		typeof value.stack === "string"
	);
}

function isPerfWindow(value: unknown): value is PerfWindow {
	return (
		isRecord(value) &&
		value.v === 1 &&
		typeof value.pid === "number" &&
		typeof value.thread === "string" &&
		typeof value.build === "string" &&
		typeof value.at === "number" &&
		typeof value.wallMs === "number" &&
		typeof value.busyMs === "number" &&
		isRecord(value.stacks) &&
		hasNumberValues(value.stacks) &&
		Array.isArray(value.stalls) &&
		value.stalls.every(isPerfStall) &&
		(value.app === undefined || (Array.isArray(value.app) && value.app.every(frame => typeof frame === "string")))
	);
}

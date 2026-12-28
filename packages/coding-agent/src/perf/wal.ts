/**
 * Per-process sampling WALs: `<pid>-<startMs>.wal` under `getPerfDir()`, one JSON `PerfWindow`
 * per line. Writer and reader exclude each other with a {@link FileLock} on `<wal>.lock`, which the
 * writer holds only while appending: {@link drainWals} skips a WAL whose lock is held and otherwise
 * reads, records and deletes it under the lock, so the writer's next append starts a fresh file.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";
import { isEnoent, isPidAlive } from "@oh-my-pi/pi-utils";

const WAL_SUFFIX = ".wal";
const LOCK_SUFFIX = ".lock";
/** An append waits out a drain for up to 40 × 50 ms. */
const APPEND_ATTEMPTS = 40;
const APPEND_RETRY_MS = 50;

/** WAL of the process `pid` that started sampling at epoch ms `startedAt`. */
export function walPath(dir: string, pid: number, startedAt: number): string {
	return path.join(dir, `${pid}-${startedAt}${WAL_SUFFIX}`);
}

/** Append `text` to `wal` under its lock; false when a drain held the lock for the whole retry budget. */
export async function appendWal(wal: string, text: string): Promise<boolean> {
	await fs.mkdir(path.dirname(wal), { recursive: true, mode: 0o700 });
	for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt++) {
		const lock = FileLock.tryAcquire(wal + LOCK_SUFFIX);
		if (lock.acquired) {
			try {
				await fs.appendFile(wal, text, { mode: 0o600 });
			} finally {
				lock.release();
			}
			return true;
		}
		await Bun.sleep(APPEND_RETRY_MS);
	}
	return false;
}

/** Outcome of one {@link drainWals}. */
export interface WalDrain {
	/** WALs recorded and deleted. */
	drained: number;
	/** WALs left for the next drain because their writer was appending. */
	skipped: number;
}

/**
 * Pass the text of every WAL in `dir` whose lock is free to `record`, then delete it. Lock files
 * of writers that exited are removed. A throwing `record` leaves its WAL in place and rejects.
 */
export async function drainWals(dir: string, record: (text: string) => void): Promise<WalDrain> {
	const drain: WalDrain = { drained: 0, skipped: 0 };
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if (isEnoent(error)) return drain;
		throw error;
	}
	const present = new Set(names);
	for (const name of names) {
		if (name.endsWith(WAL_SUFFIX)) {
			const wal = path.join(dir, name);
			const lock = FileLock.tryAcquire(wal + LOCK_SUFFIX);
			if (!lock.acquired) {
				drain.skipped++;
				continue;
			}
			try {
				record(await fs.readFile(wal, "utf8"));
				await fs.rm(wal, { force: true });
				drain.drained++;
			} finally {
				lock.release();
			}
			if (!writerAlive(name)) await fs.rm(wal + LOCK_SUFFIX, { force: true });
		} else if (
			name.endsWith(WAL_SUFFIX + LOCK_SUFFIX) &&
			!present.has(name.slice(0, -LOCK_SUFFIX.length)) &&
			!writerAlive(name)
		) {
			await fs.rm(path.join(dir, name), { force: true });
		}
	}
	return drain;
}

/** Whether the process named by a WAL file name (`<pid>-…`) still runs. */
function writerAlive(name: string): boolean {
	const pid = Number.parseInt(name, 10);
	return Number.isSafeInteger(pid) && pid > 0 && isPidAlive(pid);
}

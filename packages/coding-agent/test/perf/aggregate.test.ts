import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";
import { aggregatePerfDir, perfDbPath } from "@oh-my-pi/pi-coding-agent/perf/aggregate";
import type { PerfWindow } from "@oh-my-pi/pi-coding-agent/perf/protocol";
import { walPath } from "@oh-my-pi/pi-coding-agent/perf/wal";

const NOW = Date.UTC(2026, 11, 9, 12);
const DAY_MS = 86_400_000;

function window(at: number, stacks: Record<string, number>): PerfWindow {
	return {
		v: 1,
		pid: process.pid,
		thread: "main",
		build: "test",
		at,
		wallMs: 10_000,
		busyMs: 1,
		stacks,
		stalls: [{ at, ms: 120, cause: "b", stack: "a;b" }],
	};
}

let dir: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-perf-"));
});

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("aggregatePerfDir", () => {
	it("skips a WAL its writer holds, then records and deletes it once free", async () => {
		const wal = walPath(dir, process.pid, NOW);
		await Bun.write(wal, `${JSON.stringify(window(NOW, { a: 1 }))}\n`);
		const writer = FileLock.tryAcquire(`${wal}.lock`);
		expect(writer.acquired).toBe(true);
		try {
			expect(await aggregatePerfDir(dir, NOW)).toEqual({ drained: 0, skipped: 1, windows: 0 });
			expect(await Bun.file(wal).exists()).toBe(true);
		} finally {
			writer.release();
		}
		expect(await aggregatePerfDir(dir, NOW)).toEqual({ drained: 1, skipped: 0, windows: 1 });
		expect(await Bun.file(wal).exists()).toBe(false);
	});

	it("rolls up self and inclusive time per frame, skips torn lines, and prunes expired rows", async () => {
		const lines = [
			JSON.stringify(window(NOW, { "a;b;a": 100, "a;c": 50 })),
			JSON.stringify(window(NOW - 40 * DAY_MS, { old: 7 })),
			'{"v":1,"pid"',
		];
		await Bun.write(walPath(dir, process.pid, NOW), `${lines.join("\n")}\n`);
		expect((await aggregatePerfDir(dir, NOW)).windows).toBe(2);

		const db = new Database(perfDbPath(dir), { readonly: true });
		try {
			const frames = db.query("SELECT frame, self_us, total_us FROM frames ORDER BY frame").all();
			// `a` recurses in `a;b;a`: inclusive time counts it once.
			expect(frames).toEqual([
				{ frame: "a", self_us: 100, total_us: 150 },
				{ frame: "b", self_us: 0, total_us: 100 },
				{ frame: "c", self_us: 50, total_us: 50 },
			]);
			expect(db.query("SELECT at, max_stall_ms FROM windows").all()).toEqual([{ at: NOW, max_stall_ms: 120 }]);
			expect(db.query("SELECT at FROM stalls").all()).toEqual([{ at: NOW }]);
		} finally {
			db.close();
		}
	});
});

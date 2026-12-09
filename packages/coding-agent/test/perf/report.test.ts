import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { aggregatePerfDir } from "@oh-my-pi/pi-coding-agent/perf/aggregate";
import type { PerfStall, PerfWindow } from "@oh-my-pi/pi-coding-agent/perf/protocol";
import { loadPerfReport, parsePerfReportDays } from "@oh-my-pi/pi-coding-agent/perf/report";
import { walPath } from "@oh-my-pi/pi-coding-agent/perf/wal";

const NOW = Date.UTC(2026, 11, 9, 12);
const DAY_MS = 86_400_000;

function window(thread: string, at: number, stacks: Record<string, number>, stallMs: number[] = []): PerfWindow {
	const stalls = stallMs.map((ms): PerfStall => ({ at, ms, cause: `cause${ms}`, stack: `s;cause${ms}` }));
	return { v: 1, pid: 1, thread, build: "test", at, wallMs: 10_000, busyMs: 2_000, stacks, stalls };
}

let dir: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-perf-report-"));
});

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

async function record(...windows: PerfWindow[]): Promise<void> {
	await Bun.write(walPath(dir, 1, NOW), windows.map(entry => `${JSON.stringify(entry)}\n`).join(""));
	await aggregatePerfDir(dir, NOW);
}

describe("loadPerfReport", () => {
	it("is undefined before anything was recorded", () => {
		expect(loadPerfReport(dir, 7, NOW)).toBeUndefined();
	});

	it("ranks eaters, buckets stalls by duration, and leaves out windows before the span", async () => {
		await record(
			window(
				"main",
				NOW - DAY_MS,
				{ "loop;render": 3_000_000, "loop;parse": 1_000_000, "(other)": 9_000_000 },
				[50, 99, 100, 999, 1_000, 4_000],
			),
			window("subagent", NOW - DAY_MS, { "run;tokenize": 2_000_000 }),
			window("main", NOW - 3 * DAY_MS, { "loop;old": 50_000_000 }, [5_000]),
		);
		const report = loadPerfReport(dir, 2, NOW)!;

		expect(report.sampledMs).toBe(10_000);
		expect(report.threads.map(row => row.thread).sort()).toEqual(["main", "subagent"]);
		// `(other)` sums dropped stacks; it is no function.
		expect(report.bySelf.map(eater => [eater.thread, eater.frame, eater.selfMs])).toEqual([
			["main", "render", 3_000],
			["subagent", "tokenize", 2_000],
			["main", "parse", 1_000],
		]);
		expect(report.byTotal[0]).toMatchObject({ thread: "main", frame: "loop", totalMs: 4_000 });

		const { stalls } = report;
		expect([stalls.count, stalls.freezes, stalls.p50Ms, stalls.p95Ms]).toEqual([6, 2, 100, 4_000]);
		expect(stalls.buckets.map(bucket => [bucket.minMs, bucket.count])).toEqual([
			[50, 2],
			[100, 1],
			[250, 0],
			[500, 1],
			[1_000, 1],
			[2_500, 1],
		]);
		expect(stalls.worst.map(stall => stall.ms)).toEqual([4_000, 1_000, 999, 100, 99, 50]);
	});
});

describe("parsePerfReportDays", () => {
	it.each([
		["", 7],
		["1", 1],
		["30", 30],
		["0", undefined],
		["31", undefined],
		["2.5", undefined],
		["week", undefined],
	])("%p → %p", (args, days) => {
		expect(parsePerfReportDays(args)).toBe(days);
	});
});

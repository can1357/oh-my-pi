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

	it("keeps the caller and leaf of a deep hot path without pooling worker CPU into main", async () => {
		const chain = ["request", "dispatch", "stream", "sanitize", "scan"].map(name => `${name} (…/src/trace.ts:1)`);
		const stack = `${chain.join(";")};compile (node_modules/@scope/parser/index.js:2)`;
		await record(window("main", NOW, { [stack]: 120_000 }), window("tab", NOW, { [stack]: 60_000 }));
		const report = loadPerfReport(dir, 1, NOW)!;
		const path = "request → … → stream → sanitize → scan → @scope/parser";
		expect(report.hotPaths).toEqual([
			{ thread: "main", path, ms: 120 },
			{ thread: "tab", path, ms: 60 },
		]);
		expect(report.eaters[0]).toMatchObject({ frame: chain.at(-1), ownMs: 120, via: "@scope/parser" });
	});
	it("ranks eaters, buckets stalls by duration, and leaves out windows before the span", async () => {
		const outer = "loop (…/src/agent/run.ts:12)";
		const render = "render (…/src/ui/table.ts:90)";
		const parse = "parse (…/src/ui/table.ts:24)";
		const tokenize = "tokenize (node_modules/@babel/parser/index.js:40)";
		await record(
			window(
				"main",
				NOW - DAY_MS,
				{
					[`${outer};${render};${render};writeFast (internal:fs/streams:370);write`]: 2_500_000,
					[`${outer};${render};write`]: 500_000,
					[`${outer};${parse};(regexp)`]: 1_000_000,
					"(other)": 9_000_000,
				},
				[50, 99, 100, 999, 1_000, 4_000],
			),
			window("subagent", NOW - DAY_MS, { [`run;${tokenize};parse`]: 2_000_000, open: 100_000 }),
			window("main", Date.UTC(2026, 11, 7, 23, 59), { "loop;old": 50_000_000 }, [5_000]),
		);
		const report = loadPerfReport(dir, 2, NOW)!;

		expect(report.sampledMs).toBe(10_000);
		expect(report.threads.map(row => row.thread).sort()).toEqual(["main", "subagent"]);
		// `(other)` sums dropped stacks; it is no function.
		expect(report.eaters.map(eater => [eater.thread, eater.frame, eater.ownMs, eater.via])).toEqual([
			["main", render, 3_000, "write"],
			["subagent", tokenize, 2_000, "parse"],
			["main", parse, 1_000, "(regexp)"],
			["subagent", "open", 100, undefined],
		]);
		expect(report.byTotal[0]).toMatchObject({ frame: outer, totalMs: 4_000, ownMs: 0 });
		expect(report.eaters[0]?.totalMs).toBe(3_000); // recursion is counted once per stack
		expect(report.files.map(file => [file.file, file.ownMs])).toEqual([
			["…/src/ui/table.ts", 4_000],
			["node_modules/@babel/parser", 2_000],
			["(runtime)", 100],
		]);
		expect(report.hotPaths[0]).toEqual({ path: "loop → render → write", thread: "main", ms: 3_000 });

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

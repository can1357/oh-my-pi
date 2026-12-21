import { describe, expect, it } from "bun:test";
import {
	armOf,
	calibratedFinalPassPct,
	canonicalArmOf,
	experimentOf,
	pickMergedTrials,
	summarizeArm,
} from "../src/experiments";
import type { RunRow, TraceRow } from "../src/store";

function runRow(overrides: Partial<RunRow>): RunRow {
	return {
		benchmark: "harbor",
		jobName: "exp-arm",
		dataset: "d",
		agent: "omp",
		models: "anthropic/claude-opus-4-8",
		label: "",
		prewalk: null,
		config: {},
		role: "",
		note: "",
		status: "running",
		pid: null,
		exitCode: null,
		createdAt: Date.now(),
		finishedAt: null,
		nTotal: 0,
		done: 0,
		pass: 0,
		fail: 0,
		error: 0,
		running: 0,
		costUsd: 0,
		tokIn: 0,
		tokOut: 0,
		tokCache: 0,
		score: null,
		metrics: {},
		...overrides,
	};
}

function traceRow(overrides: Partial<TraceRow>): TraceRow {
	return {
		jobName: "exp-arm",
		name: "task__x",
		task: "task",
		status: "pass",
		reward: 1,
		costUsd: 1,
		durationMs: 60_000,
		detail: "",
		updatedAt: Date.now(),
		tracePath: null,
		...overrides,
	};
}

describe("experiment grouping", () => {
	it("groups by prefix and strips it from arm labels", () => {
		expect([experimentOf("sb2-n4p-fix"), armOf("sb2-n4p-fix")]).toEqual(["sb2", "n4p-fix"]);
		expect([experimentOf("standalone"), armOf("standalone")]).toEqual(["standalone", "standalone"]);
	});
});

describe("summarizeArm", () => {
	it("computes observed and projected stats from decided trials, not total spend", () => {
		// 10 decided trials (8 pass / 2 fail) at $0.50 each; run.costUsd = $15
		// includes in-flight spend that must NOT inflate $/task.
		const trials = Array.from({ length: 10 }, (_, i) =>
			traceRow({
				name: `t${i}__x`,
				task: `t${i}`,
				status: i < 8 ? "pass" : "fail",
				reward: i < 8 ? 1 : 0,
				costUsd: 0.5,
				durationMs: 120_000,
			}),
		);
		const running = summarizeArm(
			runRow({ jobName: "sb2-n8", createdAt: Date.now() - 10 * 60_000, nTotal: 20, done: 10, pass: 8, costUsd: 15 }),
			trials,
		);
		expect(running.arm).toBe("n8");
		// 10 decided in 10 min → 1/min → 10 remaining ≈ 10 min out.
		const etaMin = ((running.projected?.etaMs ?? 0) - Date.now()) / 60_000;
		expect(etaMin).toBeGreaterThan(8);
		expect(etaMin).toBeLessThan(12);
		expect(running.projected?.passPct).toBeCloseTo(80, 5);
		// $/task from decided trials ($0.50), not costUsd/done ($1.50).
		expect(running.costPerTask).toBeCloseTo(0.5, 5);
		expect(running.projected?.costPerTask).toBeCloseTo(0.5, 5);
		// Projected total = committed spend + decided-rate estimate of the rest.
		expect(running.projected?.totalCostUsd).toBeCloseTo(15 + 0.5 * 10, 5);
		expect(running.passPct).toBeCloseTo(80, 5);
		expect(running.meanTrialMs).toBeCloseTo(120_000, 5);

		const finished = summarizeArm(
			runRow({ jobName: "sb2-opus", status: "complete", nTotal: 20, done: 20, pass: 15, costUsd: 30 }),
			[traceRow({})],
		);
		expect(finished.projected).toBeNull();
		expect(finished.costPerTask).toBeCloseTo(1, 5);
	});

	it.each([
		[{ into: "google/gemini-3.5-flash" }, "at first action"],
		// legacy reasoning-slide rows
		[{ model: "google/gemini-3.5-flash", onAction: true, plan: true }, "on first edit/write +plan"],
	])("describes the prewalk config %p in the arm line", (prewalk, suffix) => {
		const arm = summarizeArm(runRow({ jobName: "sb2-nact", prewalk: JSON.stringify(prewalk) }), []);
		expect(arm.config).toBe(`harbor · anthropic/claude-opus-4-8 → google/gemini-3.5-flash ${suffix}`);
	});
});

describe("calibratedFinalPassPct", () => {
	/** `"task:passes/decided"` sibling stats. */
	const siblings = (...specs: string[]) =>
		new Map(
			specs.map(spec => {
				const [task, passes, decided] = spec.split(/[:/]/);
				return [task, { passes: Number(passes), decided: Number(decided) }];
			}),
		);

	it("discounts a perfect score earned on tasks every sibling also passes", () => {
		// 3 easy tasks (5/5 siblings pass) decided at 100%; the 5 remaining are hard (0/5).
		const hard = ["h1", "h2", "h3", "h4", "h5"];
		const projected = calibratedFinalPassPct({
			decided: ["e1", "e2", "e3"].map(task => ({ task, passed: true })),
			siblings: siblings("e1:5/5", "e2:5/5", "e3:5/5", ...hard.map(task => `${task}:0/5`)),
			remaining: hard,
			nTotal: 8,
		}) as number;
		// Far below naive 100%, but never below what it already banked (3/8 = 37.5%).
		expect(projected).toBeLessThan(70);
		expect(projected).toBeGreaterThanOrEqual(37.5);
	});

	it("projects the sibling mean when the arm performs exactly at sibling level", () => {
		const projected = calibratedFinalPassPct({
			decided: [
				{ task: "e1", passed: true },
				{ task: "h1", passed: false },
			],
			siblings: siblings("e1:4/4", "h1:0/4", "e2:4/4", "h2:0/4"),
			remaining: ["e2", "h2"],
			nTotal: 4,
		}) as number;
		expect(projected).toBeGreaterThan(35);
		expect(projected).toBeLessThan(65);
	});

	it("returns null with nothing decided to calibrate on", () => {
		expect(calibratedFinalPassPct({ decided: [], siblings: new Map(), remaining: ["a"], nTotal: 4 })).toBeNull();
	});
});

describe("re-run merging", () => {
	it.each([
		["sb3-n4p2-fix", "n4p2"],
		["sb3-n4p2-fix2", "n4p2"],
		["sb3-planyolo2-fix2", "planyolo2"],
		["sb3-nact-backfill", "nact"],
		["sb3-nact-fix-retry2", "nact"],
		// Not re-run suffixes — stay intact.
		["sb3-nbmrng", "nbmrng"],
		["sb2-opus48", "opus48"],
	])("canonicalArmOf(%p) = %p", (job, arm) => {
		expect(canonicalArmOf(job)).toBe(arm);
	});

	it("prefers decided re-runs over errors but never downgrades a decided result", () => {
		const trial = (name: string, status: TraceRow["status"], updatedAt: number) =>
			traceRow({
				name,
				task: name[0],
				status,
				reward: status === "pass" ? 1 : status === "fail" ? 0 : null,
				updatedAt,
			});
		const merged = pickMergedTrials([
			// errored in the base run, fixed by the re-run → fix wins
			trial("a__1", "error", 100),
			trial("a__2", "pass", 50),
			// decided twice → latest decided wins
			trial("b__1", "fail", 100),
			trial("b__2", "pass", 200),
			// decided, then a later still-running retry → decided kept
			trial("c__1", "pass", 100),
			trial("c__2", "running", 999),
		]);
		expect(Object.fromEntries(merged.map(t => [t.task, t.name]))).toEqual({ a: "a__2", b: "b__2", c: "c__1" });
	});
});

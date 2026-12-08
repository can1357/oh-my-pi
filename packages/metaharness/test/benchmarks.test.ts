import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readBenchmarkSnapshot } from "../src/benchmarks";

const cleanups: string[] = [];
afterEach(() => {
	for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Job dir holding the given `name → JSON value or raw text` files. */
function jobDir(files: Record<string, unknown>): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-benchmark-"));
	cleanups.push(dir);
	for (const name in files) {
		const content = files[name];
		fs.writeFileSync(path.join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
	}
	return dir;
}

const editResult = (id: string) => ({
	tasks: [
		{
			id,
			name: "Rename symbol",
			runs: [{ runIndex: 0, success: true, duration: 1200, tokens: { input: 100, output: 20, reasoning: 5 } }],
		},
	],
	summary: {
		totalRuns: 1,
		successfulRuns: 1,
		taskSuccessRate: 1,
		editSuccessRate: 0.75,
		totalTokens: { input: 100, output: 20 },
	},
});

describe("benchmark adapters", () => {
	it("normalizes edit attempts, traces, tokens, and declared metrics", () => {
		const snapshot = readBenchmarkSnapshot("edit", jobDir({ "result.json": editResult("rename-symbol") }));
		expect(snapshot.metrics).toEqual({ task_success_rate: 1, edit_success_rate: 0.75 });
		expect(snapshot.traces[0]).toMatchObject({
			name: "rename-symbol__1",
			status: "pass",
			tracePath: path.join("result.dump", "rename-symbol", "run-1.md"),
		});
		expect([snapshot.tokIn, snapshot.tokOut]).toEqual([100, 20]);
		// Task ids with unsafe characters link to the runner's sanitized dump file.
		const weird = readBenchmarkSnapshot("edit", jobDir({ "result.json": editResult("task/weird") }));
		expect(weird.traces[0]?.tracePath).toBe(path.join("result.dump", "task_weird", "run-1.md"));
	});

	it("normalizes SnapCompact records and weighted quality metrics", () => {
		const record = { cond: "text", chunk: 0, pos_rel: 0.2, q: "q", answer: "a", golds: ["a"], em: 1, f1: 1 };
		const row = { n: 2, f1: 0.75, em: 0.5, cost_usd: 1.25, tokens_in: 200, tokens_out: 30, cache_w: 10, cache_r: 20 };
		const snapshot = readBenchmarkSnapshot(
			"snapcompact",
			jobDir({ "records.jsonl": `${JSON.stringify(record)}\n`, "summary.json": { rows: [row] } }),
		);
		expect(snapshot.metrics).toEqual({ f1: 0.75, exact_match: 0.5 });
		expect(snapshot.traces[0]).toMatchObject({ status: "pass", reward: 1, tracePath: "record:1" });
		expect(snapshot).toMatchObject({ costUsd: 1.25, tokCache: 30 });
	});
});

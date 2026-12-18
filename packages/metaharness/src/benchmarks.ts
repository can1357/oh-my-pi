/** Benchmark adapters normalize native artifacts into manager runs and traces. */
import * as fs from "node:fs";
import * as path from "node:path";
import { conversationDumpRelativePath } from "../adapters/edit/dump-path";
import type { ScopeResult } from "../adapters/scope/result";
import { aggregate, readJobResult, readTrials } from "./runner";
import type { BenchmarkKind } from "./store";

/** Describes a benchmark metric so storage and UI do not hard-code benchmark semantics. */
export interface MetricDefinition {
	key: string;
	label: string;
	format: "percent" | "number" | "usd";
	higherIsBetter: boolean;
}

/** Adapter metadata exposed to launch clients and the dashboard. */
export interface BenchmarkDefinition {
	kind: BenchmarkKind;
	label: string;
	metrics: MetricDefinition[];
}

/** Built-in benchmark adapters and their native score definitions. */
export const BENCHMARK_DEFINITIONS: BenchmarkDefinition[] = [
	{
		kind: "harbor",
		label: "Harbor",
		metrics: [{ key: "success_rate", label: "Success rate", format: "percent", higherIsBetter: true }],
	},
	{
		kind: "edit",
		label: "TypeScript edit",
		metrics: [
			{ key: "task_success_rate", label: "Task success", format: "percent", higherIsBetter: true },
			{ key: "edit_success_rate", label: "Edit success", format: "percent", higherIsBetter: true },
		],
	},
	{
		kind: "snapcompact",
		label: "SnapCompact",
		metrics: [
			{ key: "f1", label: "F1", format: "percent", higherIsBetter: true },
			{ key: "exact_match", label: "Exact match", format: "percent", higherIsBetter: true },
		],
	},
	{
		kind: "scope",
		label: "Scope & speed",
		metrics: [
			{ key: "pass_rate", label: "Pass", format: "percent", higherIsBetter: true },
			{ key: "median_wall_s", label: "Median wall s", format: "number", higherIsBetter: false },
			{ key: "verified_rate", label: "Changes verified before yield", format: "percent", higherIsBetter: true },
			{ key: "checks_during", label: "Checks during work/run", format: "number", higherIsBetter: false },
			{ key: "checks_before", label: "Checks before first edit/run", format: "number", higherIsBetter: false },
			{ key: "check_seconds", label: "Check seconds/run", format: "number", higherIsBetter: false },
			{ key: "scope_creep_rate", label: "Scope creep", format: "percent", higherIsBetter: false },
		],
	},
];

/** A normalized trace emitted by any benchmark adapter. */
export interface BenchmarkTrace {
	name: string;
	task: string;
	status: "pass" | "fail" | "error" | "running";
	reward: number | null;
	costUsd: number;
	durationMs: number;
	detail: string;
	tracePath: string | null;
}

/** Progress, outcome, cost and token totals of a benchmark job; snapshots carry them and stored runs persist them. */
export interface BenchmarkAggregate {
	done: number;
	pass: number;
	fail: number;
	error: number;
	running: number;
	costUsd: number;
	tokIn: number;
	tokOut: number;
	tokCache: number;
	/** Benchmark-native aggregate score, when the benchmark exposes one. */
	score: number | null;
	/** Values keyed by the adapter's metric definitions. */
	metrics: Record<string, number | null>;
}

/** Uniform aggregate and traces read from benchmark-native artifacts. */
export interface BenchmarkSnapshot extends BenchmarkAggregate {
	traces: BenchmarkTrace[];
	total: number;
}

interface EditRun {
	runIndex: number;
	success: boolean;
	error?: string;
	duration: number;
	tokens: { input: number; output: number; reasoning: number };
	toolCalls?: { read: number; edit: number; write: number };
}

interface EditTask {
	id: string;
	name: string;
	runs: EditRun[];
}

interface EditResult {
	tasks: EditTask[];
	summary: {
		totalRuns: number;
		successfulRuns: number;
		taskSuccessRate: number;
		editSuccessRate: number;
		totalTokens: { input: number; output: number };
	};
}

interface SnapRecord {
	cond: string;
	chunk: number;
	pos_rel: number;
	q: string;
	answer: string;
	golds: string[];
	em: number;
	f1: number;
}

interface SnapSummaryRow {
	n: number;
	f1: number;
	em: number;
	cost_usd: number;
	tokens_in: number;
	tokens_out: number;
	cache_w: number;
	cache_r: number;
}

interface SnapSummary {
	rows: SnapSummaryRow[];
}

function emptySnapshot(): BenchmarkSnapshot {
	return {
		traces: [],
		total: 0,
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
	};
}

/** A job directory's parsed `result.json`, or undefined before the adapter writes it. */
function readResultFile<T>(jobDir: string): T | undefined {
	const file = path.join(jobDir, "result.json");
	if (!fs.existsSync(file)) return undefined;
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readEditSnapshot(jobDir: string): BenchmarkSnapshot {
	const result = readResultFile<EditResult>(jobDir);
	if (result === undefined) return emptySnapshot();
	const traces: BenchmarkTrace[] = [];
	let tokIn = 0;
	let tokOut = 0;
	for (const task of result.tasks) {
		for (const run of task.runs) {
			tokIn += run.tokens.input;
			tokOut += run.tokens.output;
			const runNumber = run.runIndex + 1;
			traces.push({
				name: `${task.id}__${runNumber}`,
				task: task.id,
				status: run.success ? "pass" : run.error ? "error" : "fail",
				reward: run.success ? 1 : 0,
				costUsd: 0,
				durationMs: run.duration,
				detail: JSON.stringify({ name: task.name, error: run.error ?? null, tools: run.toolCalls ?? null }),
				tracePath: path.join("result.dump", conversationDumpRelativePath(task.id, runNumber)),
			});
		}
	}
	const pass = traces.filter(trace => trace.status === "pass").length;
	const error = traces.filter(trace => trace.status === "error").length;
	return {
		traces,
		total: result.summary.totalRuns,
		done: traces.length,
		pass,
		fail: traces.length - pass,
		error,
		running: Math.max(0, result.summary.totalRuns - traces.length),
		costUsd: 0,
		tokIn,
		tokOut,
		tokCache: 0,
		score: result.summary.taskSuccessRate,
		metrics: {
			task_success_rate: result.summary.taskSuccessRate,
			edit_success_rate: result.summary.editSuccessRate,
		},
	};
}

function readSnapcompactSnapshot(jobDir: string): BenchmarkSnapshot {
	const recordsFile = path.join(jobDir, "records.jsonl");
	const summaryFile = path.join(jobDir, "summary.json");
	if (!fs.existsSync(recordsFile)) return emptySnapshot();
	const records = fs
		.readFileSync(recordsFile, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as SnapRecord);
	const traces = records.map((record, index): BenchmarkTrace => ({
		name: `${record.cond}__${record.chunk}__${index + 1}`,
		task: `${record.cond}:${record.chunk}`,
		status: record.f1 > 0 ? "pass" : "fail",
		reward: record.f1,
		costUsd: 0,
		durationMs: 0,
		detail: JSON.stringify({ question: record.q, answer: record.answer, golds: record.golds, em: record.em }),
		tracePath: `record:${index + 1}`,
	}));
	let rows: SnapSummaryRow[] = [];
	if (fs.existsSync(summaryFile)) {
		const summary: SnapSummary = JSON.parse(fs.readFileSync(summaryFile, "utf8"));
		rows = summary.rows;
	}
	const samples = rows.reduce((sum, row) => sum + row.n, 0);
	const weightedF1 = rows.reduce((sum, row) => sum + row.f1 * row.n, 0);
	const weightedEm = rows.reduce((sum, row) => sum + row.em * row.n, 0);
	const pass = traces.filter(trace => trace.status === "pass").length;
	return {
		traces,
		total: traces.length,
		done: traces.length,
		pass,
		fail: traces.length - pass,
		error: 0,
		running: 0,
		costUsd: rows.reduce((sum, row) => sum + row.cost_usd, 0),
		tokIn: rows.reduce((sum, row) => sum + row.tokens_in, 0),
		tokOut: rows.reduce((sum, row) => sum + row.tokens_out, 0),
		tokCache: rows.reduce((sum, row) => sum + row.cache_w + row.cache_r, 0),
		score: samples > 0 ? weightedF1 / samples : null,
		metrics: {
			f1: samples > 0 ? weightedF1 / samples : null,
			exact_match: samples > 0 ? weightedEm / samples : null,
		},
	};
}

function readScopeSnapshot(jobDir: string): BenchmarkSnapshot {
	const result = readResultFile<ScopeResult>(jobDir);
	if (result === undefined) return emptySnapshot();
	const traces = result.runs.map((run): BenchmarkTrace => ({
		name: `${run.task}__${run.attempt}`,
		task: run.task,
		status: run.error ? "error" : run.pass ? "pass" : "fail",
		reward: run.pass ? 1 : 0,
		costUsd: run.costUsd,
		durationMs: run.wallMs,
		detail: JSON.stringify({
			error: run.error,
			failures: run.failures,
			turns: run.turns,
			toolCalls: run.toolCalls,
			verified: run.verified,
			checksDuringWork: run.checks.filter(check => check.phase === "during").map(check => check.command),
			postEditReads: run.postEditReads,
			outOfScope: run.outOfScope,
		}),
		tracePath: run.trace,
	}));
	const { summary } = result;
	const pass = traces.filter(trace => trace.status === "pass").length;
	return {
		traces,
		total: result.total,
		done: traces.length,
		pass,
		fail: traces.length - pass,
		error: traces.filter(trace => trace.status === "error").length,
		running: result.finishedAt ? 0 : Math.max(0, result.total - traces.length),
		costUsd: summary.costUsd,
		tokIn: summary.tokIn,
		tokOut: summary.tokOut,
		tokCache: result.runs.reduce((total, run) => total + run.tokens.cacheRead, 0),
		score: summary.passRate,
		metrics: {
			pass_rate: summary.passRate,
			median_wall_s: summary.medianWallS,
			verified_rate: summary.verifiedRate,
			checks_during: summary.checksDuringPerRun,
			checks_before: summary.checksBeforePerRun,
			check_seconds: summary.checkSecondsPerRun,
			scope_creep_rate: summary.scopeCreepRate,
		},
	};
}

/** Read and normalize the latest artifacts for a benchmark run. */
export function readBenchmarkSnapshot(benchmark: BenchmarkKind, jobDir: string): BenchmarkSnapshot {
	if (benchmark === "edit") return readEditSnapshot(jobDir);
	if (benchmark === "snapcompact") return readSnapcompactSnapshot(jobDir);
	if (benchmark === "scope") return readScopeSnapshot(jobDir);
	const trials = readTrials(jobDir);
	const job = readJobResult(jobDir);
	const totals = aggregate(trials, job, job?.nTotal ?? trials.length);
	return {
		traces: trials.map(trial => ({
			name: trial.name,
			task: trial.name.replace(/__[^_]+$/, ""),
			status: trial.status,
			reward: trial.reward,
			costUsd: trial.costUsd,
			durationMs: trial.durationMs,
			detail: trial.detail,
			tracePath: path.join(trial.name, "agent", "omp.txt"),
		})),
		total: totals.total,
		done: totals.done,
		pass: totals.pass,
		fail: totals.fail,
		error: totals.error,
		running: totals.running,
		costUsd: totals.costUsd,
		tokIn: totals.tokIn,
		tokOut: totals.tokOut,
		tokCache: totals.tokCache,
		score: totals.done > 0 ? totals.pass / totals.done : null,
		metrics: { success_rate: totals.done > 0 ? totals.pass / totals.done : null },
	};
}

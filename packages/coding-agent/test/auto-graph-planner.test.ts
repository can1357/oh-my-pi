import { describe, expect, it } from "bun:test";
import { type Answer, type Judge, type JudgmentRequest, type Questions, tokenUsage } from "@oh-my-pi/pi-ai";
import {
	candidateCharts,
	chartQuestions,
	chosenChart,
	pickTableChart,
	readingQuestions,
} from "@oh-my-pi/pi-coding-agent/auto-graph/planner";
import type { ChainJudge, JudgeKind } from "@oh-my-pi/pi-coding-agent/judgment";
import { planChart } from "@oh-my-pi/pi-coding-agent/auto-graph/chart-plan";
import { analyzeTable } from "@oh-my-pi/pi-coding-agent/auto-graph/table-data";
import type { TableChartRequest } from "@oh-my-pi/pi-coding-agent/session/transcript/table-chart";

/** A smart-mode request for a table given as rows of cells, header first. */
function request(rows: string[][]): TableChartRequest {
	const [header, ...body] = rows;
	const table = analyzeTable(header!, body);
	const guess = planChart(table);
	if (!guess) throw new Error("fixture draws no chart");
	const markdown = [header!, header!.map(() => "---"), ...body].map(cells => `| ${cells.join(" | ")} |`).join("\n");
	return { markdown, table, guess };
}

describe("local guess", () => {
	it("compares two rows named as conditions, not two rows whose prose mentions one", () => {
		const conditions = analyzeTable(
			["Mode", "Peak RSS"],
			[
				["Collect (old)", "4.5 GiB"],
				["Stream (new)", "105 MiB"],
			],
		);
		expect(planChart(conditions)?.kind).toBe("stat");
		const commits = analyzeTable(
			["Commit", "Subject", "Files"],
			[
				["`eb4d58dabc`", "fix(browser-relay): stopped repeating a running step in the working row", "3"],
				["`b732a6617d`", "feat(browser-relay): added previous chats and new chat tab handover", "16"],
			],
		);
		expect(planChart(commits)).toBeUndefined();
	});
});

function choice(label: string, odds: number, rest: Record<string, number> = {}): Answer {
	return { type: "choice", choice: label, probabilities: { [label]: odds, ...rest }, confidence: odds };
}

const yes = (noul: number): Answer => ({ type: "noul", noul });
const has = (charts: string[], prefix: string) => charts.some(chart => chart.startsWith(prefix));

/** What each candidate draws, as the judge reads it. */
function drawn(req: TableChartRequest, answers: Record<string, Answer>): string[] {
	return candidateCharts(req, answers).map(candidate => candidate.description);
}

const ARMS = request([
	["arm", "pass", "latency", "$/task"],
	["opus48", "87%", "10.4 s", "$2.82"],
	["n12", "71%", "6.4 s", "$1.30"],
	["n8", "66%", "5.8 s", "$1.24"],
	["haiku", "37%", "8.5 s", "$0.72"],
]);

/** Lanes scored on results in different units, beside a sample size and a p-value. */
const LANES = request([
	["Lane", "Runs", "Median", "Runs with ≥10", "p vs baseline", "Median wall", "Median cost", "Median tokens"],
	["baseline", "8", "26.5", "6/8", "—", "12.3 min", "$0.68", "6.3M"],
	["steps", "7", "6", "3/7", "0.42", "8.7 min", "$0.63", "5.7M"],
	["jev", "3", "2", "1/3", "0.68", "8.8 min", "$0.82", "7.0M"],
]);
// Every column is a result except sample size and the p-value.
const LANE_RESULTS = Object.fromEntries(
	[0.1, 0.9, 0.8, 0.2, 0.9, 0.9, 0.9].map((score, i) => [`c${i + 1}`, yes(score)]),
);

/** Rows that are metrics of their own, compared across three builds. */
const BUILDS = request([
	["", "JIT", "AOT", "AOT + trim"],
	["Binary size (MB)", "260.4", "272.6", "226.3"],
	["Build time (s)", "35", "78", "128"],
	["Ready (ms)", "234", "183", "180"],
	["Peak RSS (MB)", "299", "234", "230"],
]);

describe("readingQuestions", () => {
	it("stops adding meaning questions once a wide table reaches 40", () => {
		const header = ["Repo", "Model", "Status", ...Array.from({ length: 30 }, (_, at) => `metric ${at + 1}`)];
		const rows = Array.from({ length: 9 }, (_, row) => [
			`repo-${Math.floor(row / 3)}`,
			`model-${row % 3}`,
			row % 2 ? "landed" : "pending",
			...Array.from({ length: 30 }, (_, at) => String((row + 1) * (at + 2))),
		]);
		const questions = readingQuestions(request([header, ...rows]));
		expect(Object.keys(questions).length).toBeLessThanOrEqual(40);
		expect(questions.c3?.type).toBe("noul");
	});
});

describe("candidateCharts", () => {
	it("offers the calendar when only one daily count is a result", () => {
		const activity = request([
			["Day", "Commits", "Sessions"],
			...Array.from({ length: 63 }, (_, day) => [
				new Date(Date.UTC(2026, 1, day + 1)).toISOString().slice(0, 10),
				String(day % 13),
				String(5 + (day % 7)),
			]),
		]);
		expect(has(drawn(activity, {}), "Calendar heatmap:")).toBe(false);
		expect(
			has(drawn(activity, { c1: yes(0.9), c2: yes(0.1) }), 'Calendar heatmap: one cell per day for "Commits"'),
		).toBe(true);
	});

	it("offers the flow network along with a chart of additional selected results", () => {
		const moves = request([
			["From", "To", "Requests", "Retries"],
			["Gateway", "API", "135", "20"],
			["Gateway", "Cache", "90", "4"],
			["API", "Cache", "15", "2"],
			["API", "Worker", "70", "10"],
		]);
		const charts = drawn(moves, { c3: yes(0.9) });
		expect(
			charts.some(chart =>
				chart.startsWith('Sankey chart: ribbons from "From" states to "To" states, each sized by "Requests"'),
			),
		).toBe(true);
		expect(charts.some(chart => chart.startsWith('Bar chart: one bar per From for "Retries"'))).toBe(true);
	});

	it("leads with a scorecard of the mixed-unit results and never divides unlike columns", () => {
		// Median, Median tokens and the p-value share a unit (bare numbers) but not a quantity.
		const charts = drawn(LANES, { ...LANE_RESULTS, k1: yes(0.2) });
		expect(charts[0]).toStartWith(
			'Scorecard: one named row per Lane, with columns for "Median", "Runs with ≥10", "Median wall", "Median cost", "Median tokens".',
		);
		expect(has(charts, "Factors of change")).toBe(false);
		// Only the judge reading them as one quantity under several conditions offers their factors.
		const alike = drawn(LANES, { ...LANE_RESULTS, k1: yes(0.9) });
		expect(alike.some(chart => chart.startsWith("Factors of change") && chart.includes('than "Median"'))).toBe(true);
	});

	it("offers a scorecard of mixed-unit results even when an ordered table suggests a line", () => {
		const days = request([
			["Date", "Time", "Peak RSS"],
			["2026-07-01", "40 ms", "22 MiB"],
			["2026-07-02", "22 ms", "16 MiB"],
			["2026-07-03", "62 ms", "18 MiB"],
			["2026-07-04", "18 ms", "20 MiB"],
		]);
		const charts = drawn(days, { c1: yes(0.9), c2: yes(0.9) });
		expect(charts[0]).toStartWith("Line chart");
		expect(has(charts, 'Scorecard: one named row per Date, with columns for "Time", "Peak RSS".')).toBe(true);
	});

	it("offers no chart once the judge sees none helping", () => {
		expect(candidateCharts(ARMS, { worth: yes(0.1) })).toEqual([]);
		expect(candidateCharts(ARMS, { worth: yes(0.9) }).length).toBeGreaterThan(0);
	});

	it("drops the chart when the judge names rows by the only number in the table", () => {
		const threads = request([
			["Thread", "State", "Owner"],
			["32", "open", "ana"],
			["1", "closed", "bo"],
			["40", "open", "cy"],
			["33", "merged", "di"],
		]);
		expect(candidateCharts(threads, { label: choice("State", 0.9) }).length).toBeGreaterThan(0);
		expect(candidateCharts(threads, { label: choice("Thread", 0.9) })).toEqual([]);
	});

	it.each([
		[0.95, true],
		[0.1, false],
	] as const)("separates metric rows from shared-scale items (%s)", (score, metricRows) => {
		const charts = drawn(BUILDS, { metrics: yes(score), k1: yes(0.9) });
		expect(has(charts, "Small multiples: one panel per row")).toBe(metricRows);
		expect(has(charts, "Grouped bars")).toBe(!metricRows);
		if (metricRows) expect(has(charts, "Factors of change")).toBe(true);
	});

	it("pairs two same-unit columns only as one quantity under two conditions", () => {
		const shells = request([
			["workload", "omp", "ksh93"],
			["string append", "70 ms", "335 ms"],
			["substitution", "4.4 ms", "19 ms"],
			["arrays", "153 ms", "2.8 s"],
			["pipes", "7 ms", "1.15 s"],
		]);
		expect(has(drawn(shells, { k1: yes(0.9) }), "Dumbbell chart")).toBe(true);
		expect(has(drawn(shells, { k1: yes(0.2) }), "Dumbbell chart")).toBe(false);
	});

	it("takes a measure's polarity from the judge only when it is sure, else from the unit", () => {
		const latency = ARMS.table.columns.findIndex(column => column.header === "latency");
		const [unsure] = candidateCharts(ARMS, { [`p${latency}`]: choice("higher", 0.6) });
		expect(unsure?.plan.polarity?.[latency]).toBe("lower");
		const [sure] = candidateCharts(ARMS, { [`p${latency}`]: choice("higher", 0.9) });
		expect(sure?.plan.polarity?.[latency]).toBe("higher");
	});
});

describe("treemap candidates", () => {
	it("offers the judge an area chart for a token spend breakdown, using the original amounts", () => {
		const spend = request([
			["Agent", "Tokens spent", "Share"],
			["Explore", "31k", "31%"],
			["Review", "20k", "20%"],
			["Plan", "16k", "16%"],
			["Code", "12k", "12%"],
			["Docs", "10k", "10%"],
			["Check", "7k", "7%"],
			["Other", "4k", "4%"],
		]);
		const candidates = candidateCharts(spend, {});
		expect(candidates[0]?.plan.kind).toBe("treemap");
		const { chart } = chartQuestions(candidates);
		expect(chart?.type === "choice" && chart.criteria.A).toContain('share of the total of "Tokens spent"');
	});
});

describe("pickTableChart", () => {
	it("asks an on-device judge only which chart, over the charts of the local reading", async () => {
		const asked: Questions[] = [];
		const local: Judge = {
			label: "local",
			judge: async <Q extends Questions>(request: JudgmentRequest<Q>) => {
				asked.push(request.questions);
				const answers: Record<string, Answer> = { chart: choice("B", 0.9, { A: 0.05 }) };
				return { api: "local", provider: "local", model: "tiny", answers, usage: tokenUsage(0, 0) } as never;
			},
		};
		const judge = {
			withCandidate: <T>(run: (candidate: Judge, kind: JudgeKind) => Promise<T>) => run(local, "local"),
		} as unknown as ChainJudge;
		const plan = await pickTableChart(LANES, judge);
		expect(asked.map(questions => Object.keys(questions))).toEqual([["chart"]]);
		expect(plan?.series).toEqual(candidateCharts(LANES, {})[1]!.plan.series);
	});
});

describe("chosenChart", () => {
	const charts = candidateCharts(LANES, { ...LANE_RESULTS, k1: yes(0.9) });

	it("offers each candidate under its own letter beside none", () => {
		const { chart } = chartQuestions(charts);
		const options = chart?.type === "choice" ? Object.keys(chart.criteria) : [];
		expect(options).toEqual([..."ABCDEFGHIJ".slice(0, charts.length), "none"]);
	});

	it.each([
		["near tie", choice("B", 0.41, { A: 0.4 }), undefined, 0],
		["clear leader", choice("B", 0.6, { A: 0.3 }), undefined, 1],
		["reject", choice("none", 0.6, { A: 0.3 }), undefined, null],
		["reject with earlier uncertainty", choice("none", 0.6, { A: 0.3 }), { worth: yes(0.5) }, null],
		["reject despite earlier confidence", choice("none", 0.6, { A: 0.3 }), { worth: yes(0.8) }, 0],
	] as const)("selects a chart only when warranted: %s", (_name, chart, reading, index) => {
		const plan = chosenChart(charts, { chart }, reading);
		if (index === null) expect(plan).toBeNull();
		else expect(plan?.series).toEqual(charts[index].plan.series);
	});
});

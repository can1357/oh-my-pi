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
import { buildChart, planChart } from "@oh-my-pi/pi-coding-agent/auto-graph/chart-plan";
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

	it("draws rows across period columns as one line each, not a one-hue heatmap", () => {
		const quarters = analyzeTable(
			["Product", "Q1 2026", "Q2 2026", "Q3 2026", "Q4 2026"],
			[
				["Widgets", "12.4", "14.1", "13.2", "16.8"],
				["Gadgets", "8.7", "9.3", "11.6", "10.2"],
				["Gizmos", "4.2", "5.9", "7.8", "9.1"],
			],
		);
		const spec = buildChart(quarters, planChart(quarters)!)!;
		expect(spec.kind).toBe("line");
		expect(spec.series.map(entry => entry.name)).toEqual(["Widgets", "Gadgets", "Gizmos"]);
		expect(spec.categories).toEqual(["Q1 2026", "Q2 2026", "Q3 2026", "Q4 2026"]);
	});

	it("keeps rows that are themselves an ordered axis as its x, whatever the columns name", () => {
		const workers = analyzeTable(
			["Workers", "Run 1", "Run 2", "Run 3", "Run 4"],
			[
				["1", "100", "104", "98", "101"],
				["2", "190", "185", "196", "188"],
				["4", "350", "362", "341", "355"],
				["8", "610", "598", "640", "622"],
			],
		);
		expect(planChart(workers)?.transpose).toBe(false);
	});

	it("does not overlay rows of unlike sizes across period columns on one axis", () => {
		const kpis = analyzeTable(
			["Metric", "Q1", "Q2", "Q3", "Q4"],
			[
				["Revenue", "120", "130", "150", "170"],
				["Customers", "4500", "4700", "5200", "5600"],
				["NPS", "42", "44", "41", "47"],
			],
		);
		const plan = planChart(kpis)!;
		expect(plan.kind === "line" && plan.transpose).toBe(false);
	});

	it("draws period lines only for one measure in plain cells, beside no other measure", () => {
		const lines = (header: string[], rows: string[][]) => {
			const plan = planChart(analyzeTable(header, rows));
			return plan?.kind === "line" && plan.transpose;
		};
		const regions = [
			["North", "$120", "$12", "$130", "$15"],
			["South", "$90", "$9", "$110", "$11"],
		];
		expect(lines(["Region", "Q1 Revenue", "Q1 Profit", "Q2 Revenue", "Q2 Profit"], regions)).toBe(false);
		const dated = ["2026-01-01 (Revenue)", "2026-01-02 (Profit)", "2026-01-03 (Revenue)", "2026-01-04 (Profit)"];
		expect(lines(["Region", ...dated], regions)).toBe(false);
		const margins = [
			["Widgets", "10%", "30%", "20%", "40%"],
			["Gadgets", "12%", "28%", "22%", "38%"],
			["Gizmos", "8%", "26%", "18%", "36%"],
		];
		const suffixed = ["2026-01-01 Margin", "2026-01-03 Margin", "2026-01-02 Margin", "2026-01-04 Margin"];
		expect(lines(["Product", ...suffixed], margins)).toBe(false);
		const throughput = [
			["North", "800", "110", "960", "130"],
			["South", "640", "90", "720", "100"],
			["East", "400", "60", "480", "70"],
		];
		const units = ["Q1 Throughput (Mb/s)", "Q2 Throughput (MB/s)", "Q3 Throughput (Mb/s)", "Q4 Throughput (MB/s)"];
		expect(lines(["Product", ...units], throughput)).toBe(false);
		// A measure word's capitalization alone does not split the run.
		const steady = [
			["North", "100", "110", "120", "130"],
			["South", "80", "90", "95", "100"],
			["East", "50", "60", "65", "70"],
		];
		const titled = ["Q1 Throughput (MB/s)", "Q2 throughput (MB/s)", "Q3 Throughput (MB/s)", "Q4 throughput (MB/s)"];
		expect(lines(["Product", ...titled], steady)).toBe(true);
		const retention = [
			["North", "40", "42", "44", "46"],
			["South", "38", "40", "41", "43"],
		];
		const windows = ["Q1 7-day", "Q2 30-day", "Q3 7-day", "Q4 30-day"];
		expect(lines(["Region", ...windows.map(window => `${window} retention`)], retention)).toBe(false);
		const weekly = ["Q1", "Q2", "Q3", "Q4"].map(quarter => `${quarter} 7-day retention`);
		expect(lines(["Region", ...weekly], retention)).toBe(true);
		const growing = ["Jan 7-day", "Feb 14-day", "Mar 21-day", "Apr 28-day"].map(window => `${window} retention`);
		expect(lines(["Region", ...growing], retention)).toBe(false);
		const monthly = ["Jan", "Feb", "Mar", "Apr"].map(month => `${month} 7-day retention`);
		expect(lines(["Region", ...monthly], retention)).toBe(true);
		const spaced = ["Jan 7 day", "Feb 14 day", "Mar 21 day", "Apr 28 day"].map(window => `${window} retention`);
		expect(lines(["Region", ...spaced], retention)).toBe(false);
		const spacedMonthly = ["Jan", "Feb", "Mar", "Apr"].map(month => `${month} 7 day retention`);
		expect(lines(["Region", ...spacedMonthly], retention)).toBe(true);
		const daily = ["Jan 5", "Jan 12", "Jan 19", "Jan 26"].map(day => `${day} Revenue`);
		expect(lines(["Region", ...daily], retention)).toBe(true);
		const toDate = ["Jan 5", "Jan 12", "Jan 19", "Jan 26"].map(day => `${day} month to date`);
		expect(lines(["Region", ...toDate], retention)).toBe(true);
		const windowed = (unit: string) => ["Jan 7", "Feb 14", "Mar 21", "Apr 28"].map(step => `${step} ${unit}`);
		for (const unit of ["d", "hrs", "mins", "sessions", "rolling days", "trailing business days"])
			expect(lines(["Region", ...windowed(unit)], retention)).toBe(false);
		const fixedWindow = ["Jan", "Feb", "Mar", "Apr"].map(month => `${month} 7 rolling days`);
		expect(lines(["Region", ...fixedWindow], retention)).toBe(true);
		for (const measure of ["revenue per day", "active days", "Min latency", "Latency (ms)", "Revenue month to date"])
			expect(
				lines(["Region", ...["Jan 5", "Jan 12", "Jan 19", "Jan 26"].map(day => `${day} ${measure}`)], retention),
			).toBe(true);
		const weekly2026 = ["Jan 26", "Feb 2", "Feb 9", "Feb 16"].map(day => `${day} Revenue`);
		expect(lines(["Region", ...weekly2026], retention)).toBe(true);
		const monthEnds = ["Jan 31", "Feb 28", "Mar 31", "Apr 30"];
		expect(lines(["Region", ...monthEnds], retention)).toBe(true);
		expect(lines(["Region", ...monthEnds.map(day => `${day}, 2026 Revenue`)], retention)).toBe(true);
		const midMonth = ["Jan", "Feb", "Mar", "Apr"].map(month => `${month} 15 Revenue`);
		expect(lines(["Region", ...midMonth], retention)).toBe(true);
		const arrows = [
			["North", "10", "12 → 18", "15", "17"],
			["South", "8", "9", "11", "12"],
			["East", "5", "6", "7", "9"],
		];
		expect(lines(["Product", "Q1", "Q2", "Q3", "Q4"], arrows)).toBe(false);
		const latency = [
			["Widgets", "12", "14", "13", "16", "120 ms"],
			["Gadgets", "8", "9", "11", "10", "95 ms"],
			["Gizmos", "4", "5", "7", "9", "210 ms"],
		];
		const header = ["Product", "Q1 Revenue", "Q2 Revenue", "Q3 Revenue", "Q4 Revenue", "Average latency"];
		expect(lines(header, latency)).toBe(false);
	});

	it("keeps period tables whose cells hold more than a line shows in their previous chart", () => {
		const lines = (rows: string[][]) => {
			const plan = planChart(analyzeTable(["Product", "Q1", "Q2", "Q3", "Q4"], rows));
			return plan?.kind === "line" && plan.transpose;
		};
		const products = [
			["South", "40", "45", "50", "55"],
			["East", "30", "35", "33", "38"],
			["West", "50", "48", "52", "60"],
		];
		expect(lines([["North", "60", "50", "40", "10–100"], ...products])).toBe(false);
		expect(lines([...products, ["Flaky", "80", "TIMEOUT", "TIMEOUT", "TIMEOUT"]])).toBe(false);
		expect(lines([...products, ["Flaky", "80", "90", "TIMEOUT", "TIMEOUT"]])).toBe(false);
		expect(lines([["North", "60", "50 ± 30", "40", "45"], ...products])).toBe(false);
		expect(lines(products)).toBe(true);
		expect(lines([...products, ["Late", "n/a", "45", "50", "55"]])).toBe(true);
		expect(lines([["North", "60", "<50", "40", "45"], ...products])).toBe(false);
		expect(lines([...products, ["Total", "120", "128", "135", "153"]])).toBe(false);
		expect(lines([...products, ["Sparse", "40", "", "", "45"]])).toBe(false);
	});

	it("draws period lines only through cells of one unit and steps of one kind", () => {
		const lines = (header: string[], rows: string[][]) => {
			const plan = planChart(analyzeTable(header, rows));
			return plan?.kind === "line" && plan.transpose;
		};
		const quarters = ["Product", "Q1", "Q2", "Q3", "Q4"];
		const north = ["North", "120 MB/s", "140 MB/s", "160 MB/s", "180 MB/s"];
		expect(lines(quarters, [north, ["South", "10 MB/s", "100 MB/s", "500 MB/s", "1000 MB/s"]])).toBe(true);
		expect(lines(quarters, [north, ["South", "10 MB/s", "100 MB/s", "500 MB/s", "1 GB/s"]])).toBe(false);
		const revenue = ["Q1 2026 Revenue", "Q2 2026 Revenue", "Q3 2026 Revenue", "Q4 2026 Revenue"];
		const regions = [
			["North", "$450", "$100", "$110", "$120", "$140"],
			["South", "$380", "$90", "$95", "$100", "$105"],
		];
		const quarterly = regions.map(([name, , ...quarters]) => [name!, ...quarters]);
		expect(lines(["Region", ...revenue], quarterly)).toBe(true);
		expect(lines(["Region", "2025 Revenue", ...revenue], regions)).toBe(false);
	});

	it("draws period lines only through steps in time order", () => {
		const lines = (header: string[], rows: string[][]) => {
			const plan = planChart(analyzeTable(header, rows));
			return plan?.kind === "line" && plan.transpose;
		};
		const sales = [
			["North", "100", "120", "200", "220"],
			["South", "90", "110", "180", "200"],
		];
		expect(lines(["Region", "Q3 2025", "Q4 2025", "Q1 2026", "Q2 2026"], sales)).toBe(true);
		expect(lines(["Region", "Q1 2025", "Q2 2025", "Q1 2026", "Q2 2026"], sales)).toBe(false);
		expect(lines(["Region", "2020", "2021", "2030", "2031"], sales)).toBe(false);
		const monthly = ["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01"];
		expect(lines(["Region", ...monthly], sales)).toBe(true);
		expect(lines(["Region", "March", "April", "May", "June"], sales)).toBe(true);
		expect(lines(["Region", "Market 1", "Market 2", "Market 3", "Market 4"], sales)).toBe(false);
		const yearOnYear = sales.map(([name, a, b, c, d]) => [name!, a!, c!, b!, d!]);
		expect(lines(["Region", "Q1 2025", "Q1 2026", "Q2 2025", "Q2 2026"], yearOnYear)).toBe(false);
		expect(lines(["Region", "Q3", "Q4", "Q1", "Q2"], sales)).toBe(true);
		expect(lines(["Region", "Q1", "Q3", "Q2", "Q4"], sales)).toBe(false);
		const days = ["Jan 1 2026", "Jan 2 2026", "Jan 3 2026", "Jan 4 2026"];
		expect(lines(["Region", ...days], sales)).toBe(true);
		expect(lines(["Region", days[0]!, days[2]!, days[1]!, days[3]!], sales)).toBe(false);
		expect(lines(["Region", "Jan 30", "Jan 31", "Feb 1", "Feb 2"], sales)).toBe(true);
		expect(lines(["Region", "Feb 19", "Feb 26", "Mar 5", "Mar 12"], sales)).toBe(true);
		expect(lines(["Region", "Dec 30", "Dec 31", "Jan 1", "Jan 2"], sales)).toBe(true);
		expect(lines(["Region", "Dec 30 2025", "Dec 31 2025", "Jan 1 2026", "Jan 2 2026"], sales)).toBe(true);
		expect(lines(["Region", "Feb 27", "Feb 28", "Mar 1", "Mar 2"], sales)).toBe(true);
		expect(lines(["Region", "Feb 27", "Feb 28", "Feb 29", "Mar 1"], sales)).toBe(true);
		expect(lines(["Region", "Jan 30", "Jan 31", "Feb 2", "Feb 3"], sales)).toBe(false);
		const iso = ["2026-01-01 Revenue", "2026-01-02 Revenue", "2026-01-03 Revenue", "2026-01-04 Revenue"];
		expect(lines(["Region", ...iso], sales)).toBe(true);
		expect(lines(["Region", iso[0]!, iso[2]!, iso[1]!, iso[3]!], sales)).toBe(false);
		const hours = ["00:00", "06:00", "12:00", "18:00"].map(time => `2026-01-01 ${time} Revenue`);
		expect(lines(["Region", ...hours], sales)).toBe(true);
		expect(lines(["Region", hours[0]!, hours[2]!, hours[1]!, hours[3]!], sales)).toBe(false);
		const versions = ["v19.6.0", "v19.6.1", "v19.6.2", "v19.6.10"];
		expect(lines(["Region", ...versions], sales)).toBe(true);
		expect(lines(["Region", versions[0]!, versions[2]!, versions[1]!, versions[3]!], sales)).toBe(false);
		const phases = ["Phase 1.1.1", "Phase 1.1.2", "Phase 1.1.3", "Phase 1.1.10"];
		expect(lines(["Region", ...phases], sales)).toBe(true);
		expect(lines(["Region", phases[0]!, phases[2]!, phases[1]!, phases[3]!], sales)).toBe(false);
		expect(lines(["Region", "Phase 1.1.1", "Phase 1.1.2", "Phase 1.1", "Phase 1.2"], sales)).toBe(false);
		const yearFirst = ["Q1", "Q2", "Q3", "Q4"].map(quarter => `2026 ${quarter} Revenue`);
		expect(lines(["Region", ...yearFirst], sales)).toBe(true);
		expect(lines(["Region", yearFirst[0]!, yearFirst[2]!, yearFirst[1]!, yearFirst[3]!], sales)).toBe(false);
		const weeks = ["Week 1 2026", "Week 2 2026", "Week 3 2026", "Week 4 2026"].map(week => `${week} Revenue`);
		expect(lines(["Region", ...weeks], sales)).toBe(true);
		const crossed = ["Week 1 2025", "Week 2 2026", "Week 3 2025", "Week 4 2026"].map(week => `${week} Revenue`);
		expect(lines(["Region", ...crossed], sales)).toBe(false);
		const months = ["Jan", "Feb", "Mar", "Apr", "May"];
		const blankMarch = [
			["North", "100", "120", "", "200", "220"],
			["South", "90", "110", "", "180", "200"],
		];
		expect(lines(["Region", ...months], blankMarch)).toBe(false);
		const filledMarch = [
			["North", "100", "120", "160", "200", "220"],
			["South", "90", "110", "140", "180", "200"],
		];
		expect(lines(["Region", ...months], filledMarch)).toBe(true);
	});

	const monthRowKind = (names: string[], values = ["120", "181", "152", "213"], measure = "Umsatz") =>
		planChart(
			analyzeTable(
				["Name", measure],
				names.map((name, at) => [name, values[at % values.length]!]),
			),
		)?.kind;

	it("draws a line down rows of month names in other languages, not of words that start like one", () => {
		expect(monthRowKind(["Juni", "Juli", "August", "September"])).toBe("line");
		expect(monthRowKind(["März", "April", "Mai", "Juni"])).toBe("line");
		const swedish = "januari februari mars april maj juni juli augusti september oktober november december";
		expect(monthRowKind(swedish.split(" "))).toBe("line");
		expect(monthRowKind(["mayo", "junio", "julio", "agosto"])).toBe("line");
		expect(monthRowKind(["mayo de 2026", "junio de 2026", "julio de 2026", "agosto de 2026"])).toBe("line");
		expect(monthRowKind(["Okt. 2025", "Nov. 2025", "Dez. 2025", "Jan. 2026"])).toBe("line");
		expect(monthRowKind(["June target", "July target", "August target", "September target"])).toBe("line");
		expect(monthRowKind(["Market 1", "Market 2", "Market 3", "Market 4"])).not.toBe("line");
	});

	it("draws a line down rows of months in other languages with a note in brackets", () => {
		expect(monthRowKind(["Juni (Ist)", "Juli (laufend)", "August (Plan)", "September (Plan)"])).toBe("line");
		expect(monthRowKind(["April 2026 (Ist)", "Mai 2026 (Ist)", "Juni 2026 (Plan)", "Juli 2026 [Plan]"])).toBe("line");
		// One name under several notes is a thing with variants, not a run of months.
		const lips = ["Lip (matte)", "Lip (gloss)", "Lip (tint)", "Lip (balm)"];
		expect(monthRowKind(lips)).toBe("bar");
		expect(monthRowKind([...lips, "Mascara"])).toBe("bar");
		expect(monthRowKind(["Juni", "Juli (laufend)", "August", "September"])).toBe("line");
		expect(monthRowKind(["Juni (Ist)", "Juni (Plan)", "Juli (Ist)", "Juli (Plan)"])).toBe("bar");
	});

	it("compares rows whose names only begin with another language's month", () => {
		const lips = ["Lip balm", "Lip gloss", "Lip liner", "Lip tint"];
		expect(monthRowKind(lips)).toBe("bar");
		expect(monthRowKind([...lips, "Mascara"])).toBe("bar");
		expect(monthRowKind(lips, ["-12%", "8%", "-3%", "15%"], "Change")).toBe("diverging");
		expect(monthRowKind(["Maj. Smith", "Maj. Jones", "Maj. Lee", "Maj. Brown"])).toBe("bar");
		expect(monthRowKind(["Mars Express", "Mars Odyssey", "Mars Pathfinder", "Mars Rover"])).toBe("bar");
		expect(monthRowKind(["Lip 5 ml", "Lip 10 ml", "Lip 15 ml", "Lip 20 ml"])).toBe("bar");
		expect(monthRowKind(["Marża brutto", "Marża netto", "Marża operacyjna", "Marża EBITDA"])).toBe("bar");
	});

	it("draws a line down rows of Polish month names in the nominative", () => {
		expect(monthRowKind(["styczeń", "luty", "marzec", "kwiecień"])).toBe("line");
		const rest = "maj czerwiec lipiec sierpień wrzesień październik listopad grudzień";
		expect(monthRowKind(rest.split(" "))).toBe("line");
	});

	it("keeps rows a status column badges or a focus highlights in a chart of the rows", () => {
		const products = [
			["Widgets", "12", "14", "13", "16"],
			["Gadgets", "8", "9", "11", "10"],
			["Gizmos", "4", "5", "7", "9"],
			["Doohickeys", "6", "7", "6", "8"],
		];
		const quarters = ["Q1", "Q2", "Q3", "Q4"];
		const statuses = ["PASS", "FAIL", "PASS", "FAIL"];
		const badged = analyzeTable(
			["Product", "Status", ...quarters],
			products.map(([name, ...values], at) => [name!, statuses[at]!, ...values]),
		);
		const spec = buildChart(badged, planChart(badged)!)!;
		expect(spec.kind === "line" && spec.transposed).toBe(false);
		expect([...new Set(spec.status)].sort()).toEqual(["bad", "good"]);
		const plain = planChart(analyzeTable(["Product", ...quarters], products));
		expect(plain?.kind === "line" && plain.transpose).toBe(true);
		const focusedTable = analyzeTable(
			["Product", ...quarters],
			products.map(([name, ...values], at) => [at === 0 ? `**${name}**` : name!, ...values]),
		);
		const focused = buildChart(focusedTable, planChart(focusedTable)!)!;
		expect(focused.kind === "line" && focused.transposed).toBe(false);
		expect(focused.annotations?.some(mark => mark.kind === "highlight")).toBe(true);
	});

	it("states no factor for a period line that changes sign", () => {
		const quarters = request([
			["Product", "Q1", "Q2", "Q3", "Q4"],
			["North", "$120", "$60", "$10", "-$120"],
			["South", "$90", "$95", "$100", "$110"],
			["East", "$50", "$55", "$60", "$70"],
		]);
		const takeaways = candidateCharts(quarters, {}).flatMap(candidate => candidate.takeaways.map(fact => fact.text));
		expect(takeaways.some(text => text.startsWith("North:") && text.includes("×"))).toBe(false);
	});

	it("does not turn a commit subject ending in ‘default’ into a baseline", () => {
		const commits = analyzeTable(
			["Commit", "Subject", "Files"],
			[
				["9884a76", "`fix: rejected uncommitted edits`", "8"],
				["95d1c50", "`feat: served files live by default`", "20"],
			],
		);
		expect(planChart(commits)).toBeUndefined();
	});

	it("preserves two complete before/after metrics as stat tiles", () => {
		const table = analyzeTable(
			["Metric", "Before", "After"],
			[
				["Wall time", "12 s", "5 s"],
				["Peak memory", "3 GiB", "1 GiB"],
			],
		);
		const plan = planChart(table);
		expect(plan?.kind).toBe("stat");
		expect(plan && buildChart(table, plan)?.series.map(series => series.name)).toEqual(["Wall time", "Peak memory"]);
	});

	it("does not sum a bound on one item into a whole", () => {
		const table = analyzeTable(
			["Item", "Disk space freed"],
			[
				["Cache", "≤35 GB"],
				["Rust toolchains", "~10 GB"],
				["Package cache", "10.7 GB"],
				["Container images", "9.2 GB"],
			],
		);
		expect(planChart(table)?.kind).toBe("bar");
	});

	it("omits a single series with only two plotted deltas", () => {
		const deltas = analyzeTable(
			["Arm", "Exploration tokens", "Steps"],
			[
				["Targeted folding", "−4%", "+11%"],
				["Fold everything", "−8%", "+26%"],
			],
		);
		expect(planChart(deltas)).toBeUndefined();
	});

	it("omits incomparable checks where the current results are prose", () => {
		const checks = analyzeTable(
			["Check", "Before", "Now"],
			[
				["Trivial invocation", "282 s", "Image already cached"],
				["Start the full server", "326–381 s", "Waiting for a cold server"],
			],
		);
		expect(planChart(checks)).toBeUndefined();
	});

	it("compares short before/after ranges with both bounds measured", () => {
		const intervals = analyzeTable(
			["Build", "First frame"],
			[
				["Original", "1.0–1.4 ms"],
				["New", "2.3–3.5 ms"],
			],
		);
		expect(planChart(intervals)?.kind).toBe("range");
	});

	it("preserves before/after factors for repeat measurements of the same quantity", () => {
		const table = analyzeTable(
			["Case", "Before", "Now"],
			[
				["Bulk replace", "5939 / 5172", "4190 / 2380"],
				["Search and replace", "1883 / 767", "505 / 383"],
				["Backreference", "106 / 17", "132 / 2"],
			],
		);
		const spec = buildChart(table, { kind: "change", label: 0, series: [1, 2], transpose: false });
		expect(spec?.series[0]?.points.map(point => point?.value)).toEqual([4190 / 5939, 505 / 1883, 132 / 106]);
	});

	it("omits a change chart if most rows have no comparable pair and only two changes can be plotted", () => {
		const targets = analyzeTable(
			["Target", "Before", "After"],
			[
				["Index memory", "228 MiB", "92 MiB"],
				["CPU", "4 s", "Skipped; waiting for a cold server"],
				["Latency", "8 ms", "3 ms"],
				["Configuration", "Must be set by hand", "Bounded by default"],
			],
		);
		expect(planChart(targets)).toBeUndefined();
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
		expect(moves.guess.kind).toBe("sankey");
		const charts = drawn(moves, { c3: yes(0.9) });
		expect(
			charts.some(chart =>
				chart.startsWith('Sankey chart: ribbons from "From" states to "To" states, each sized by "Requests"'),
			),
		).toBe(true);
		expect(charts.some(chart => chart.startsWith('Bar chart: one bar per From for "Retries"'))).toBe(true);
	});

	it.each([
		[
			"disconnected routes",
			["Transition", "Jobs", "Latency"],
			[
				["Queued → Running", "46", "50 ms"],
				["Paused → Failed", "22", "35 ms"],
				["Ready → Finished", "13", "21 ms"],
			],
		],
		[
			"code-like routes",
			["Conversion", "Bytes"],
			[
				["UTF-16 → ASCII", "6 MB"],
				["UTF-16 → UTF-8", "4 MB"],
				["Latin → ASCII", "7 MB"],
			],
		],
		[
			"durations",
			["Transition", "Latency"],
			[
				["Queued → Running", "46 ms"],
				["Queued → Failed", "22 ms"],
				["Running → Finished", "13 ms"],
			],
		],
		[
			"unitless scores",
			["Transition", "Score"],
			[
				["Queued → Running", "46"],
				["Queued → Failed", "22"],
				["Running → Finished", "13"],
			],
		],
	] satisfies [string, string[], string[][]][])("does not offer a Sankey for %s", (_reason, header, rows) => {
		const table = request([header, ...rows]);
		expect(table.guess.kind).not.toBe("sankey");
		expect(has(drawn(table, {}), "Sankey chart:")).toBe(false);
	});

	it("does not offer a chart over only two populated cells of one result", () => {
		const runs = request([
			["Run", "Timeouts", "Duration"],
			["Large", "105", "4 s"],
			["Small", "17", "2 s"],
			["Retry", "not tried", "9 s"],
		]);
		expect(has(drawn(runs, { c1: yes(0.9), c2: yes(0.1) }), 'Bar chart: one bar per Run for "Timeouts"')).toBe(false);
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

	it("gives no row a panel across columns the judge reads as different quantities", () => {
		expect(has(drawn(BUILDS, { metrics: yes(0.95), k1: yes(0.1) }), "Small multiples: one panel per row")).toBe(
			false,
		);
	});

	it.each([
		[0.95, false],
		[0.1, true],
	] as const)("offers rows across period columns as one line each unless they are metrics (%s)", (score, offered) => {
		const quarters = request([
			["Product", "Q1 2026", "Q2 2026", "Q3 2026", "Q4 2026"],
			["Widgets", "12.4", "14.1", "13.2", "16.8"],
			["Gadgets", "8.7", "9.3", "11.6", "10.2"],
			["Gizmos", "4.2", "5.9", "7.8", "9.1"],
		]);
		expect(has(drawn(quarters, { metrics: yes(score) }), "Line chart: one line per row")).toBe(offered);
	});

	it("draws a picked line across period columns through each row only while a few rows share a scale", () => {
		const picked = (rows: string[][]) => {
			const { table, guess } = request(rows);
			return buildChart(table, { ...guess, kind: "line", transpose: false })?.kind;
		};
		const header = ["Metric", "Q1", "Q2", "Q3", "Q4"];
		expect(picked([header, ["North", "120", "130", "150", "170"], ["South", "95", "110", "105", "140"]])).toBe(
			"line",
		);
		expect(
			picked([
				header,
				["Revenue", "120", "130", "150", "170"],
				["Customers", "4500", "4700", "5200", "5600"],
				["NPS", "42", "44", "41", "47"],
			]),
		).toBe("multiples");
		const products = ["Widgets", "Gadgets", "Gizmos", "Doohickeys", "Sprockets", "Cogs", "Levers"];
		expect(
			picked([header, ...products.map((name, i) => [name, `${8 + i}`, `${10 + i}`, `${12 + i}`, `${14 + i}`])]),
		).toBe("multiples");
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

describe("tradeoff candidates", () => {
	it.each([
		[
			"a rounded share of one result",
			["Mode", "Cost", "Success share"],
			[
				["Fast", "~$1.11", "11%"],
				["Slow", "~$1.27", "13%"],
				["Thorough", "~$1.40", "14%"],
			],
		],
		[
			"unrelated quantities",
			["Type", "Disk usage", "Files"],
			[
				["Images", "59 GB", "207"],
				["Executables", "19 GB", "143"],
				["Dumps", "9 GB", "18"],
			],
		],
		[
			"parent and child rows",
			["Path", "Time", "Throughput"],
			[
				["Local", "2 ms", "630 req/s"],
				["↳ cold connection", "5 ms", "440 req/s"],
				["Remote", "9 ms", "370 req/s"],
			],
		],
		[
			"indented child rows",
			["Path", "Time", "Throughput"],
			[
				["Local", "2 ms", "630 req/s"],
				["&nbsp;&nbsp;cold connection", "5 ms", "440 req/s"],
				["Remote", "9 ms", "370 req/s"],
			],
		],
	] satisfies [string, string[], string[][]][])(
		"compares %s in separate columns, not on scatter axes",
		(_reason, header, rows) => {
			const table = request([header, ...rows]);
			expect(table.guess.kind).toBe("scorecard");
			expect(has(drawn(table, {}), "Scatter plot:")).toBe(false);
		},
	);

	it("offers a real tradeoff between latency and throughput under separate loads", () => {
		const scorer = request([
			["Scorer", "Sequential p50", "Throughput at concurrency 16"],
			["Native", "72.2 ms", "11.8 req/s"],
			["Python", "99.5 ms", "8.2 req/s"],
			["Optimized Python", "82.1 ms", "9.6 req/s"],
		]);
		expect(scorer.guess.kind).toBe("scatter");
		expect(
			has(drawn(scorer, {}), 'Scatter plot: one point per Scorer, placed by "Sequential p50" horizontally'),
		).toBe(true);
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

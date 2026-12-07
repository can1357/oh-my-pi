import { describe, expect, it } from "bun:test";
import { buildChart, planChart } from "@oh-my-pi/pi-coding-agent/auto-graph/chart-plan";
import { analyzeTable, cellStatus, parseCell } from "@oh-my-pi/pi-coding-agent/auto-graph/table-data";

// #16331: day-first dates read as their day number and plotted on one axis; non-ASCII letters split units.
describe("day-first dates and non-ASCII units", () => {
	it.each([
		"9 Oct",
		"9 paź",
		"3–4 paź",
		"31 paź – 1 lis",
		"5 lis (zmiana), potem 14–15 lis",
		"9. Okt.",
		"9 października 2026",
	])("reads %s as a date", text => {
		expect(parseCell(text).kind).toBe("date");
	});

	it.each([
		["3 decks", { value: 3, fit: "note" }],
		["3 may fail", { value: 3, fit: "prose" }],
		["3–4 zł", { value: 3, upper: 4, fit: "range", figure: "3–4 zł" }],
		["12 żółwi", { value: 12, fit: "note" }],
	] as const)("reads %s as a number", (text, expected) => {
		expect(parseCell(text)).toMatchObject(expected);
	});

	it("reads `ok.` before a number as Polish 'about', not a status", () => {
		expect(cellStatus("ok. 5–6 gru")).toBeUndefined();
		expect(cellStatus("ok")).toBe("good");
	});

	it("gives a table of day-first dates temporal columns and no measure to plot", () => {
		const analysis = analyzeTable(
			["Osoba", "Termin 1", "Termin 2", "Następny termin"],
			[
				["A", "3–4 paź", "9 paź", "7–8 lis"],
				["B", "10–11 paź", "16 paź", "5 lis (zmiana), potem 14–15 lis"],
				["C", "17–18 paź", "23 paź", "21–22 lis"],
				["D", "24–25 paź", "30 paź", "28–29 lis"],
				["E", "31 paź – 1 lis", "6 lis", "ok. 5–6 gru"],
			],
		);
		expect(analysis.columns.map(column => column.role)).toEqual(["label", "temporal", "temporal", "temporal"]);
		expect(analysis.measures).toEqual([]);
	});
});

describe("measure columns", () => {
	it("keeps grouped case IDs as labels and plots real counts with the same table", () => {
		const table = analyzeTable(
			["Case", "Seed", "sse.log line", "Block index", "Lines", "Files"],
			[
				["516-313-058", "7307", "1862", "2", "42", "6"],
				["`520-475-135`", "7309", "1958", "3", "47", "9"],
				["521-285-204", "7311", "1998", "4", "32", "10"],
			],
		);
		expect(table.label?.cells.map(cell => cell.kind)).toEqual(["id", "id", "id"]);
		expect(table.measures.map(column => column.header)).toEqual(["Lines", "Files"]);
		const chart = buildChart(table, planChart(table)!);
		expect(chart?.categories).toEqual(["516-313-058", "520-475-135", "521-285-204"]);
	});

	it("does not mistake file descriptors, revisions, configurations, or bundled model sizes for measures", () => {
		const table = analyzeTable(
			["fd", "Rev", "Configuration", "Active / Total", "Size", "Records"],
			[
				["47", "1 (undone)", "**128K / 64M (current)**", "3B / 35B MoE", "4.3 MB", "531"],
				["48", "3 (submitted)", "256K / 64M", "27B / 27B", "6.3 MB", "535"],
				["55", "5 (submitted)", "64K / 64M", "4B / 26B MoE", "5.1 MB", "610"],
			],
		);
		expect(table.label?.header).toBe("Rev");
		expect(table.measures.map(column => column.header)).toEqual(["Size", "Records"]);
	});

	it("reads the leading timing, not its speedup, and keeps the bound and the geomean annotation", () => {
		expect(parseCell("26.2 ms ×4.97")).toMatchObject({ dim: "duration", figure: "26.2 ms", fit: "note" });
		expect(parseCell("<1.7 ms >×74.6")).toMatchObject({ figure: "<1.7 ms", approx: true, fit: "note" });
		const table = analyzeTable(
			["Program", "CPython", "JIT off", "JIT on"],
			[
				["while_int", "130.4 ms", "26.2 ms ×4.97", "<1.7 ms >×74.6"],
				["call", "86.6 ms", "25.5 ms ×3.40", "2.0 ms ×42.4"],
				["recursion", "20.2 ms", "6.0 ms ×3.37", "5.5 ms ×3.70"],
				["geomean", "", "n=3 ×3.75", "n=3 >×23.2"],
			],
		);
		const chart = buildChart(table, planChart(table)!);
		expect(chart?.series.map(series => series.name)).toEqual(["CPython", "JIT off", "JIT on"]);
		expect(chart?.series[1]?.points.find(point => point?.text === "26.2 ms")?.value).toBeCloseTo(0.0262, 6);
		expect(chart?.categories).not.toContain("geomean");
		expect(chart?.caption).toContain("n=3 ×3.75");
	});

	it("does not chart numbers describing text or an arbitrary first figure in a list", () => {
		const table = analyzeTable(
			["Arm", "Tool description", "Vendor scores (MMLU-Pro / GPQA)", "Trimmed (judge / cap)"],
			[
				["baseline", "none", "69.6 / 62.0", "4.2% / 9.6%"],
				["compact", "97-char recovery hint", "79.1 / 76.2", "5.1% / 11.8%"],
				["expanded", "343 chars", "69.4 / 58.6", "2.1% / 6.0%"],
			],
		);
		expect(parseCell("97-char recovery hint").kind).toBe("text");
		expect(table.measures).toEqual([]);
		expect(planChart(table)).toBeUndefined();
	});

	it("does not turn CPU and RAM specs into scores but still plots fractions out of a shared total", () => {
		const table = analyzeTable(
			["Plan", "vCPU/RAM", "Tasks passed"],
			[
				["Basic", "4/8", "36/48"],
				["Standard", "8/16", "42/48"],
				["Extended", "4/16", "28/48"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("progress");
		const chart = buildChart(table, plan);
		expect(chart?.series.map(series => series.name)).toEqual(["Tasks passed"]);
		expect(chart?.series[0]?.points.find(point => point?.text === "36/48")?.value).toBe(75);
	});

	it("reads listed quantiles individually instead of suppressing their distribution", () => {
		const table = analyzeTable(
			["API", "Latency p50 / p95"],
			[
				["List", "8 ms / 24 ms"],
				["Write", "28 ms / 52 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("ladder");
		const chart = buildChart(table, plan);
		expect(chart?.series.map(series => series.points.map(point => point?.text))).toEqual([
			["8 ms", "28 ms"],
			["24 ms", "52 ms"],
		]);
	});

	it("does not use a bundled measurement as a category or plot the window it describes", () => {
		const table = analyzeTable(
			["Window", "Requests", "Latency (Spotlight / Shaping)"],
			[
				["1h", "209", "247 / 8 ms"],
				["24h", "2,066", "261 / 4 ms"],
				["7d", "10,016", "255 / 8 ms"],
			],
		);
		expect(table.label?.header).toBe("Window");
		expect(table.measures.map(column => column.header)).toEqual(["Requests"]);
	});

	it("plots repeated readings of one quantity, without treating its rate unit as two part names", () => {
		const table = analyzeTable(
			["Cluster", "1 socket, reads/s", "4 sockets, reads/s"],
			[
				["8 processes", "421k / 419k / 419k", "392k / 397k / 393k"],
				["1 process", "174k / 172k / 170k", "165k / 159k / 165k"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("paired");
		const chart = buildChart(table, plan);
		expect(chart?.series[0]?.points).toContainEqual(
			expect.objectContaining({ text: "421k / 419k / 419k", value: 421_000 }),
		);
	});

	it("does not plot the first quantity when a slash lists incompatible units", () => {
		const table = analyzeTable(
			["Variant", "Footprint", "Files"],
			[
				["alpha", "25 GB / 20 s", "41"],
				["beta", "16 GB / 27 s", "35"],
				["gamma", "39 GB / 35 s", "45"],
			],
		);
		expect(table.measures.map(column => column.header)).toEqual(["Files"]);
	});

	it("keeps euro prices off an explicitly dollar-denominated comparison", () => {
		const table = analyzeTable(
			["Plan", "$/mo"],
			[
				["Vultr", "$80"],
				["AWS", "$106"],
				["Hetzner", "€21"],
				["DigitalOcean", "$72"],
			],
		);
		const chart = buildChart(table, planChart(table)!);
		expect(chart?.series[0]?.points.map(point => point?.value)).toEqual([80, 106, undefined, 72]);
		expect(chart?.series[0]?.notes).toContain("€21");
	});
});

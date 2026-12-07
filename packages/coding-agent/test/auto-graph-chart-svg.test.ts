import { describe, expect, it } from "bun:test";
import { buildChart, planChart } from "@oh-my-pi/pi-coding-agent/auto-graph/chart-plan";
import { renderChartSvg } from "@oh-my-pi/pi-coding-agent/auto-graph/chart-svg";
import { analyzeTable } from "@oh-my-pi/pi-coding-agent/auto-graph/table-data";

/** Widths at 13px of the labels below, read from DejaVu Sans' (and, for bold, DejaVu Sans Bold's) hmtx tables. */
const DEJAVU_WIDTH: Record<string, number> = {
	"supported → insufficient": 157.0,
	"insufficient → insufficient": 162.6,
	"→ insufficient": 86.7,
	"→ supported": 81.2,
	"→ contradicted": 97.1,
};
const DEJAVU_BOLD_WIDTH: Record<string, number> = { contradicted: 93.1 };

const ROWS = [
	["supported → insufficient", "45", "25", "20"],
	["contradicted → insufficient", "27", "6", "21"],
	["contradicted → supported", "9", "0", "9"],
	["contradicted → contradicted", "9", "0", "9"],
	["insufficient → insufficient", "357", "50", "59"],
];

const NETWORK_HEADER = ["Target & path", "Payload", "Cold connect p50", "Echo p50", "RTT", "Throughput"];
const NETWORK_ROWS = [
	["xeon.internal · v3 punched direct (by ID, LAN)", "128 MiB", "413 ms", "0.86 ms", "2.3 ms", "848.8 Mbit/s"],
	["xeon.internal · raw udp:192.168.1.69:18376", "128 MiB", "4.7 ms", "0.51 ms", "1.2 ms", "840.6 Mbit/s"],
	[
		"can.internal · v3 punched direct (by ID, closed UDP 18376)",
		"32 MiB × 3",
		"456.6 ms",
		"61.3 ms",
		"63.9 ms",
		"32.5 Mbit/s",
	],
	["can.internal · v3 punched direct (run 2)", "32 MiB", "455.7 ms", "59.2 ms", "60.4 ms", "31.2 Mbit/s"],
	[
		"can.internal · forced relay (--direct none, my.omp.sh)",
		"32 MiB × 3",
		"494.7 ms",
		"72.4 ms",
		"73.1 ms",
		"102.5 Mbit/s",
	],
	["can.internal · raw udp:65.109.116.51:18376", "—", "timed out", "—", "—", "blocked by firewall"],
];

/** Category label text nodes (foreground, start-anchored) with their position and weight. */
function labels(svg: string): { x: number; y: number; content: string; bold: boolean }[] {
	return [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)]
		.filter(([, attrs]) => attrs!.includes('fill="var(--fg)"') && !attrs!.includes("text-anchor"))
		.map(([, attrs, content]) => ({
			x: Number(/x="([\d.]+)"/.exec(attrs!)![1]),
			y: Number(/y="([\d.]+)"/.exec(attrs!)![1]),
			content: content!,
			bold: attrs!.includes('font-weight="600"'),
		}));
}

/** Asserts every label left of the bars, at `width`, ends 4 units before them and before the next label on its row. */
function expectClear(svg: string, width: (label: { content: string; bold: boolean }) => number): void {
	const plotLeft = Math.min(
		...[...svg.matchAll(/<rect x="([\d.]+)"[^>]*fill="var\(--c\d\)"/g)].map(([, x]) => Number(x)),
	);
	const set = labels(svg).filter(label => label.x < plotLeft);
	for (const label of set) {
		const end = label.x + width(label);
		expect(end).toBeLessThan(plotLeft - 4);
		for (const next of set) if (next.x > label.x && Math.abs(next.y - label.y) < 1) expect(end).toBeLessThan(next.x);
	}
}

/** Daily activity spanning a Thursday start, three months, and 13 Monday-first weeks. */
const DAILY_COMMITS = Array.from({ length: 84 }, (_, day) => {
	const date = new Date(Date.UTC(2026, 0, day + 1)).toISOString().slice(0, 10);
	return [date, date === "2026-02-13" ? "25" : String(day % 13)];
});

/** Day marks by their tooltip date, including zeroes and dates with no reported count. */
function calendarCells(svg: string) {
	return new Map(
		[
			...svg.matchAll(
				/<g><title>([\d-]+): [^<]+<\/title><rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"([^<]+)(<rect [^>]+>)?<\/g>/g,
			),
		].map(([, date, x, y, width, height, style, outline]) => [
			date!,
			{ x: Number(x), y: Number(y), width: Number(width), height: Number(height), style, outline },
		]),
	);
}

describe("calendar chart", () => {
	it("draws daily counts in Monday-first weeks with month labels and an outlined peak", () => {
		const table = analyzeTable(["Day", "Commits"], DAILY_COMMITS.toReversed());
		const plan = planChart(table)!;
		expect(plan.kind).toBe("calendar");
		expect(plan.title).toContain("2026-02-13");
		const svg = renderChartSvg(buildChart(table, plan)!);
		const marks = calendarCells(svg);
		expect(marks.size).toBe(84);
		expect(new Set([...marks.values()].map(({ x }) => x)).size).toBe(13);

		const monday = marks.get("2026-01-05")!;
		const tuesday = marks.get("2026-01-06")!;
		const sunday = marks.get("2026-01-04")!;
		const thursday = marks.get("2026-01-01")!;
		const friday = marks.get("2026-02-13")!;
		const row = tuesday.y - monday.y;
		expect(row).toBeGreaterThan(0);
		expect(tuesday.x).toBe(monday.x);
		expect(monday.x).toBeGreaterThan(sunday.x);
		expect(sunday.y).toBe(monday.y + 6 * row);
		expect(thursday.y).toBe(monday.y + 3 * row);
		expect(friday.y).toBe(monday.y + 4 * row);
		expect(friday.outline).toContain('stroke="var(--fg)"');
		for (const label of ["Jan", "Feb", "Mar", "Mon", "Wed", "Fri"]) expect(svg).toContain(`>${label}</text>`);

		const [, width, height] = /<svg [^>]*width="(\d+)" height="(\d+)"/.exec(svg)!;
		const offset = [...svg.matchAll(/transform="translate\(0 ([\d.]+)\)"/g)].at(-1)![1];
		for (const cell of marks.values()) {
			expect(cell.x).toBeGreaterThan(0);
			expect(cell.y).toBeGreaterThan(0);
			expect(cell.x + cell.width).toBeLessThan(Number(width));
			expect(Number(offset) + cell.y + cell.height).toBeLessThan(Number(height));
		}
	});

	it("distinguishes a missing day and a failed count from a recorded zero", () => {
		const rows = DAILY_COMMITS.flatMap(row =>
			row[0] === "2026-01-08" ? [] : [row[0] === "2026-01-09" ? [row[0], "TIMEOUT"] : row],
		);
		const table = analyzeTable(["Day", "Commits"], rows);
		const svg = renderChartSvg(buildChart(table, planChart(table)!)!);
		const marks = calendarCells(svg);
		expect(marks.get("2026-01-01")?.style).toContain('fill="var(--border)"');
		for (const date of ["2026-01-08", "2026-01-09"]) {
			expect(marks.get(date)?.style).toContain('fill="none"');
			expect(marks.get(date)?.style).toContain('stroke="var(--border)"');
		}
		expect(svg).toContain("<title>2026-01-09: TIMEOUT</title>");
	});

	it("requires four weeks of real, unique dates and non-negative counts", () => {
		const fourWeeks = DAILY_COMMITS.slice(0, 28).filter((_, day) => day % 4 !== 1);
		expect(planChart(analyzeTable(["Day", "Commits"], fourWeeks))?.kind).toBe("calendar");
		expect(planChart(analyzeTable(["Day", "Commits"], fourWeeks.slice(0, -1)))?.kind).toBe("line");
		const duplicate = [...DAILY_COMMITS.slice(0, -1), DAILY_COMMITS[0]!];
		const negative = DAILY_COMMITS.with(30, ["2026-01-31", "-8"]);
		expect(planChart(analyzeTable(["Day", "Commits"], duplicate))?.kind).toBe("line");
		expect(planChart(analyzeTable(["Day", "Commits"], negative))?.kind).toBe("line");
	});
	it("leaves a week of activity, timestamped rows, and multiple counts as lines", () => {
		expect(planChart(analyzeTable(["Day", "Commits"], DAILY_COMMITS.slice(0, 7)))?.kind).toBe("line");
		const timestamps = DAILY_COMMITS.map(([date, count]) => [`${date}T12:00:00Z`, count!]);
		expect(planChart(analyzeTable(["Time", "Commits"], timestamps))?.kind).toBe("line");
		const multiple = DAILY_COMMITS.map(([date, count], day) => [date!, count!, String(5 + (day % 7))]);
		expect(planChart(analyzeTable(["Day", "Commits", "Sessions"], multiple))?.kind).toBe("line");
	});
});

describe("chart header key", () => {
	it("wraps an untitled chart's over-wide legend inside the viewport, telling clashing names apart", () => {
		const table = analyzeTable(
			NETWORK_HEADER.filter((_, column) => column !== 1),
			NETWORK_ROWS.map(cells => cells.filter((_, column) => column !== 1)),
		);
		const spec = buildChart(table, { ...planChart(table)!, kind: "multiples", title: undefined })!;
		const svg = renderChartSvg(spec);
		const dots = [...svg.matchAll(/<circle cx="(-?[\d.]+)" cy="([\d.]+)" r="4"/g)].map(([, x]) => Number(x));
		expect(dots).toHaveLength(6);
		for (const x of dots) expect(x).toBeGreaterThanOrEqual(4);
		const names = [...svg.matchAll(/<text [^>]*fill="var\(--muted\)"[^>]*>([^<]*)<\/text>/g)]
			.map(([, content]) => content!)
			.filter(content => content.includes(".internal"));
		expect(names).toHaveLength(6);
		expect(new Set(names).size).toBe(6);
	});
});

describe("scorecard", () => {
	it("keeps all measures and names their winners, without treating packet size as a goal", () => {
		const table = analyzeTable(NETWORK_HEADER, NETWORK_ROWS);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("scorecard");
		const spec = buildChart(table, plan)!;
		expect(spec.series.map(entry => entry.name)).toEqual(NETWORK_HEADER.slice(1));
		expect(spec.series.map(entry => entry.best)).toEqual([undefined, 1, 1, 1, 0]);

		const svg = renderChartSvg(spec);
		const figures = labels(svg);
		const dots = [...svg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" [^>]*fill="var\(--success\)"/g)];
		const marked = dots.map(([, x, y]) =>
			figures.find(
				label => label.x > Number(x) && label.x - Number(x) < 10 && label.y >= Number(y) && label.y - Number(y) < 8,
			),
		);
		expect(marked.map(label => label?.content)).toEqual(["4.7 ms", "0.51 ms", "1.2 ms", "848.8 Mbit/s"]);
		expect(marked.every(label => label?.bold)).toBe(true);
		expect(svg).toMatch(/fill="var\(--muted\)"[^>]*>[^<]*p50 ↓<\/text>/);
		expect(svg).toMatch(/fill="var\(--muted\)"[^>]*>Throughput ↑<\/text>/);
		const failures = [...svg.matchAll(/<text [^>]*fill="var\(--error\)"[^>]*>([^<]*)<\/text>/g)].map(
			([, content]) => content,
		);
		expect(failures).toEqual(["timed out", "blocked by firewall"]);
		expect(figures.filter(label => label.content === "32 MiB × 3")).toHaveLength(2);
		expect([...svg.matchAll(/fill="var\(--muted\)"[^>]*>—<\/text>/g)]).toHaveLength(3);
	});

	it("fits grouped name endings and all bars within the viewport, scaling each measure independently", () => {
		const table = analyzeTable(NETWORK_HEADER, NETWORK_ROWS);
		const svg = renderChartSvg(buildChart(table, planChart(table)!)!);
		const viewport = Number(/<svg[^>]* width="([\d.]+)"/.exec(svg)![1]);
		const tracks = new Map<number, number>();
		for (const [, x, width] of svg.matchAll(
			/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)" height="3"[^>]*fill="var\(--border\)"/g,
		))
			tracks.set(Number(x), Number(width));
		expect(tracks.size).toBe(5);
		const columns = [...tracks];
		for (const [at, [x, width]] of columns.entries()) {
			expect(x).toBeGreaterThan(0);
			expect(x + width).toBeLessThan(columns[at + 1]?.[0] ?? viewport);
		}
		const names = labels(svg)
			.filter(label => label.x < columns[0]![0])
			.map(label => label.content);
		expect(names.some(name => name.includes("18376)"))).toBe(true);
		expect(names.some(name => name.includes("run 2)"))).toBe(true);
		const fractions = new Map<number, number[]>();
		for (const [, x, width] of svg.matchAll(
			/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)" height="3"[^>]*fill="var\(--accent\)"/g,
		)) {
			const at = Number(x);
			const values = fractions.get(at) ?? [];
			values.push(Number(width) / tracks.get(at)!);
			fractions.set(at, values);
		}
		const cold = fractions.get(columns[1]![0])!;
		const throughput = fractions.get(columns[4]![0])!;
		expect(cold[1]).toBeGreaterThan(0.08); // 4.7 / 494.7 would be under 1% on a linear scale.
		expect(throughput[3]).toBeCloseTo(31.2 / 848.8, 3);
	});

	it("uses small multiples for long comparisons and keeps the transposed metric-row chart", () => {
		const long = analyzeTable(
			["Implementation", "Latency", "Peak RAM", "Throughput"],
			Array.from({ length: 13 }, (_, row) => [
				`Backend ${row}`,
				`${row + 1} ms`,
				`${row + 10} MiB`,
				`${row + 50} Mbit/s`,
			]),
		);
		expect(planChart(long)?.kind).toBe("multiples");
		const transposed = analyzeTable(
			["Metric", "Build A", "Build B", "Build C"],
			[
				["Startup", "16 ms", "20 ms", "18 ms"],
				["Disk space", "35 MiB", "42 MiB", "70 MiB"],
				["Memory", "440 MiB", "294 MiB", "415 MiB"],
				["Throughput", "220 Mbit/s", "222 Mbit/s", "260 Mbit/s"],
			],
		);
		expect(planChart(transposed)).toMatchObject({ kind: "multiples", transpose: true });
	});
});

describe("chart label column", () => {
	// Issue #16623: names sized for a narrow UI sans ran into the bars, and a bold group name into its members,
	// where the chart falls back to DejaVu Sans (Linux).
	for (const [kind, columns] of [
		["grouped", 4],
		["bar", 2],
	] as const) {
		it(`holds names set in DejaVu Sans clear of the ${kind} chart's bars and of each other`, () => {
			const header = ["参考变化", "对数", "模型转为 insufficient", "模型仍 supported"].slice(0, columns);
			const table = analyzeTable(
				header,
				ROWS.map(row => row.slice(0, columns)),
			);
			const svg = renderChartSvg(buildChart(table, planChart(table)!)!);
			expect(
				labels(svg)
					.map(label => label.content)
					.sort(),
			).toEqual([...Object.keys(DEJAVU_WIDTH), ...Object.keys(DEJAVU_BOLD_WIDTH)].sort());
			expectClear(svg, label => (label.bold ? DEJAVU_BOLD_WIDTH : DEJAVU_WIDTH)[label.content]!);
		});
	}

	it("holds an emphasized name set in DejaVu Sans Bold clear of the bars", () => {
		// `P` advances 0.733em in DejaVu Sans Bold, 1.2× its Book width: past a mean bold-over-book factor.
		const name = "P".repeat(28);
		const table = analyzeTable(
			["Name", "Score"],
			[
				[`**${name}**`, "**27**"],
				["alpha", "9"],
				["beta", "12"],
				["gamma", "4"],
			],
		);
		const svg = renderChartSvg(buildChart(table, planChart(table)!)!);
		expect(labels(svg).find(label => label.content === name)?.bold).toBe(true);
		expectClear(svg, label => (label.content === name ? 28 * 0.733 * 13 : 0));
	});

	it("keeps every grouped bar visible when bold group and member names would exceed the viewport", () => {
		const group = "W".repeat(20);
		const member = "W".repeat(28);
		const table = analyzeTable(
			["Name", "Count", "Errors"],
			[
				[`**${group} ${member}**`, "**30**", "60"],
				[`${group} Short`, "20", "41"],
				["Other Alpha", "4", "9"],
				["Other Beta", "8", "12"],
			],
		);
		const svg = renderChartSvg(buildChart(table, planChart(table)!)!);
		const viewport = Number(/<svg[^>]* width="([\d.]+)"/.exec(svg)![1]);
		const bars = [...svg.matchAll(/<rect x="(-?[\d.]+)" y="[\d.]+" width="([\d.]+)"[^>]*fill="var\(--c\d\)"/g)];
		expect(bars).toHaveLength(8);
		for (const [, x, width] of bars) {
			expect(Number(x)).toBeGreaterThanOrEqual(0);
			expect(Number(width)).toBeGreaterThan(0);
			expect(Number(x) + Number(width)).toBeLessThan(viewport);
		}
		expect(Number(bars[1]![2])).toBeGreaterThan(Number(bars[0]![2]));

		const shortened = labels(svg)
			.filter(label => /^W+…$/.test(label.content))
			.sort((a, b) => a.x - b.x);
		expect(shortened).toHaveLength(2);
		const [head, name] = shortened;
		// DejaVu Sans Bold: W advances 1.103em and the ellipsis 1em.
		const end = (x: number, content: string) => x + ((content.length - 1) * 1.103 + 1) * 13;
		expect(end(head!.x, head!.content)).toBeLessThan(name!.x);
		expect(end(name!.x, name!.content)).toBeLessThan(Number(bars[0]![1]));
	});
});

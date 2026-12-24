import { describe, expect, it } from "bun:test";
import { buildChart, guessNaming, planChart, tableTakeaways } from "@oh-my-pi/pi-coding-agent/auto-graph/chart-plan";
import { renderChartSvg } from "@oh-my-pi/pi-coding-agent/auto-graph/chart-svg";
import { analyzeTable } from "@oh-my-pi/pi-coding-agent/auto-graph/table-data";

/** Widths at 13px of the labels below, read from DejaVu Sans' (and, for bold, DejaVu Sans Bold's) hmtx tables. */
const DEJAVU_WIDTH: Record<string, number> = {
	"supported → insufficient": 157.0,
	"insufficient → insufficient": 162.6,
	insufficient: 71.8,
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

/** A category label's painted text and font metrics from the SVG. */
interface ChartLabel {
	x: number;
	y: number;
	size: number;
	content: string;
	bold: boolean;
}

/** Category label text nodes (foreground, start-anchored) with their position, size, and weight. */
function labels(svg: string): ChartLabel[] {
	return [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)]
		.filter(([, attrs]) => attrs!.includes('fill="var(--fg)"') && !attrs!.includes("text-anchor"))
		.map(([, attrs, content]) => ({
			x: Number(/x="([\d.]+)"/.exec(attrs!)![1]),
			y: Number(/y="([\d.]+)"/.exec(attrs!)![1]),
			size: Number(/font-size="([\d.]+)"/.exec(attrs!)?.[1] ?? 13),
			content: content!,
			bold: attrs!.includes('font-weight="600"'),
		}));
}

/** Asserts every label left of the bars, at `width`, ends 4 units before them and before the next label on its row. */
function expectClear(svg: string, width: (label: ChartLabel) => number): void {
	const plotLeft = Math.min(
		...[...svg.matchAll(/<rect x="([\d.]+)"[^>]*fill="var\(--c\d\)"/g)].map(([, x]) => Number(x)),
	);
	const set = labels(svg).filter(label => label.x < plotLeft);
	for (const label of set) {
		const end = label.x + width(label) * (label.size / 13);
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

it("draws an upper-bound gain as a bar with its bound shown", () => {
	const table = analyzeTable(
		["Lever", "Throughput gain"],
		[
			["Fewer layers", "~2.3×"],
			["Batching", "up to ~2.8×"],
			["FP8", "~2×"],
		],
	);
	const plan = planChart(table)!;
	expect(plan.kind).toBe("bar");

	const svg = renderChartSvg(buildChart(table, plan)!);
	const bars = [...svg.matchAll(/<rect x="[\d.]+" y="([\d.]+)" width="([\d.]+)"[^>]*fill="var\(--c\d\)"[^>]*\/>/g)];
	expect(bars).toHaveLength(3);
	const longest = bars.reduce((a, b) => (Number(a[2]) > Number(b[2]) ? a : b));
	const label = /<text [^>]*y="([\d.]+)"[^>]*>≤2\.8×<\/text>/.exec(svg);
	expect(label).not.toBeNull();
	expect(Math.abs(Number(label![1]) - Number(longest[1]))).toBeLessThan(14);
	expect(svg).toContain('stroke-dasharray="3 2"');
});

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
		expect(names.filter(name => name.startsWith("xeon") && !name.includes(" "))).toEqual([
			expect.stringMatching(/^xeon(?:\.internal|[.\w]*…[.\w]*nal)$/),
		]);
		const endpoints = names.filter(name => name.startsWith("udp:"));
		expect(endpoints).toHaveLength(2);
		expect(endpoints.every(name => name.endsWith(":18376"))).toBe(true);
		expect(new Set(endpoints).size).toBe(2);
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

describe("horizontal chart layout", () => {
	it.each([
		{
			kind: "diverging",
			table: analyzeTable(
				["Request", "Change (%)"],
				[
					["Fill the distal ridge notch and restore occlusal contacts", "+42.1 / +38.2 / +42.3 / +19.5%"],
					["Align the buccal contour with the adjoining tooth", "**+64.6 / +25.8 / +32.5 / +41.4%**"],
					["Broaden the lateral contact without changing the ridge", "−0.8 / −7.3 / −2.6 / −18.0%"],
					["Extend the margins", "+3.0 / +3.3 / −2.5 / +1.9%"],
				],
			),
		},
		{
			kind: "change",
			table: analyzeTable(
				["Scenario", "cango without the engine", "cango with the engine"],
				[
					["New worktree, as committed", "22.1 s", "21.5 s"],
					["New worktree, three CARGO_MANIFEST_DIR uses replaced (in the copies only)", "2.4 s", "**1.75 s**"],
					["No-op rebuild", "0.17–0.25 s", "0.21–0.33 s"],
				],
			),
		},
	])("keeps the $kind plot wide enough for readable ticks beside long names", ({ kind, table }) => {
		const plan = planChart(table)!;
		expect(plan.kind).toBe(kind);
		const svg = renderChartSvg(buildChart(table, plan)!);
		const ticks = [
			...svg.matchAll(/<text x="([\d.]+)"[^>]*font-size="11" text-anchor="middle"[^>]*>([-+−]?\d+%)<\/text>/g),
		].map(([, x, label]) => {
			// DejaVu Sans at 11px: digits ~7.0px, percent ~10.5px, plus/minus up to 9.3px.
			const width = 7.04 * label!.replace(/\D/g, "").length + 10.56 + (/^[-+−]/.test(label!) ? 9.24 : 0);
			return { x: Number(x), width, label };
		});
		expect(ticks.length).toBeGreaterThanOrEqual(3);
		expect(ticks.some(tick => tick.label === "0%")).toBe(true);
		expect(ticks.at(-1)!.x - ticks[0]!.x).toBeGreaterThanOrEqual(200);
		for (const [at, tick] of ticks.entries()) {
			const left = tick.x - tick.width / 2;
			const right = tick.x + tick.width / 2;
			expect(left).toBeGreaterThan(0);
			expect(right).toBeLessThan(720);
			if (at > 0) expect(left).toBeGreaterThan(ticks[at - 1]!.x + ticks[at - 1]!.width / 2 + 3);
		}
	});

	it("keeps both series' written triplets inside the viewport", () => {
		const table = analyzeTable(
			["Cluster", "1 socket, reads/s", "4 sockets, reads/s"],
			[
				["8 processes", "421k / 419k / 419k", "392k / 397k / 393k"],
				["1 process", "174k / 172k / 170k", "165k / 159k / 165k"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("paired");
		const svg = renderChartSvg(buildChart(table, plan)!);
		const figures = [
			...svg.matchAll(
				/<text x="([\d.]+)"[^>]*>(<tspan [^>]+>[^<]+<\/tspan> · <tspan [^>]+>[^<]+<\/tspan>)<\/text>/g,
			),
		];
		expect(figures).toHaveLength(2);
		for (const [, at, runs] of figures) {
			const content = runs!.replace(/<[^>]*>/g, "");
			expect(content).toMatch(/^\d+k \/ \d+k \/ \d+k · \d+k \/ \d+k \/ \d+k$/);
			// DejaVu Sans: each `...k` ~27.4px, ` / ` ~10.7px and ` · ` ~10.6px.
			expect(Number(at) + 6 * 27.4 + 4 * 10.7 + 10.6).toBeLessThan(720);
		}
	});
});

describe("treemap", () => {
	const disk = [
		["target/", "18.2 GB"],
		["Docker images", "12.7 GB"],
		["models", "9.4 GB"],
		["node_modules", "6.1 GB"],
		["bun cache", "4.3 GB"],
		["DerivedData", "3.9 GB"],
		["rest", "2.4 GB"],
	];

	it("headlines the largest part's share, writing the total in the table's units", () => {
		const table = analyzeTable(["Location", "Size"], disk);
		const plan = planChart(table)!;
		const takeaway = "target/ holds 32% of 57.0 GB";
		expect(tableTakeaways(table, plan)[0]?.text).toBe(takeaway);
		expect(plan.title).toBe(takeaway);
	});

	it.each([false, true])("gives disk usage proportional, labelled tiles (total row: %s)", total => {
		const rows = total ? [...disk, ["Total", "57 GB"]] : disk;
		const table = analyzeTable(["Location", "Size"], rows);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("treemap");
		const svg = renderChartSvg(buildChart(table, plan)!);
		const tiles = [
			...svg.matchAll(
				/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"[^>]* fill="var\(--(c\d|border)\)"/g,
			),
		].map(([, x, y, w, h, color]) => ({ x: Number(x), y: Number(y), w: Number(w), h: Number(h), color }));
		expect(tiles).toHaveLength(disk.length);
		const area = tiles.reduce((sum, tile) => sum + tile.w * tile.h, 0);
		const ink = [...svg.matchAll(/<text x="([\d.]+)" y="([\d.]+)" fill="var\(--fg\)"([^>]*)>([^<]*)<\/text>/g)];
		expect(svg).toContain("18.2 GB · 32%");
		for (const [at, [name, figure]] of disk.entries()) {
			const tile = tiles[at]!;
			expect((tile.w * tile.h) / area).toBeCloseTo(Number.parseFloat(figure!) / 57, 3);
			expect(tile.color).toBe(name === "rest" ? "border" : `c${at + 1}`);
			for (const content of [name, figure]) {
				const label = ink.find(([, , , , shown]) => shown === content || shown?.startsWith(`${content} · `))!;
				expect(label).toBeDefined();
				const [, x, y, attrs, shown] = label;
				const cx = Number(x);
				const baseline = Number(y);
				const size = Number(/font-size="(\d+)"/.exec(attrs!)?.[1] ?? 13);
				// Conservative DejaVu Sans advances for these short ASCII labels.
				const width = shown!.length * (content === name ? 0.75 : 0.64) * size;
				const left = attrs!.includes('text-anchor="middle"') ? cx - width / 2 : cx;
				expect(left).toBeGreaterThan(tile.x);
				expect(left + width).toBeLessThan(tile.x + tile.w);
				expect(baseline - size).toBeGreaterThan(tile.y);
				expect(baseline + size / 3).toBeLessThan(tile.y + tile.h);
			}
		}
		if (total) expect(svg).toContain("Total: 57 GB");
	});

	it("keeps distinguishing path leaves on narrow tiles", () => {
		const table = analyzeTable(
			["Location", "Size"],
			[
				["~/.omp/agent/sessions", "64 GB"],
				["OrbStack data", "44 GB"],
				["~/.cey/db/blob", "31 GB"],
				["~/.cache/dandy/vcpkg", "20 GB"],
				["~/.omp/agent/cache", "18 GB"],
				["~/.omp/agent/idbs", "14 GB"],
				["~/Library/Caches/bazel", "9 GB"],
				["~/Library/Developer/CoreSimulator", "9 GB"],
				["~/.cache/dandy/build-sim", "7 GB"],
				["Total", "216 GB"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("treemap");
		const svg = renderChartSvg(buildChart(table, plan)!);
		const names = [...svg.matchAll(/<text x="([\d.]+)"[^>]*text-anchor="middle" font-weight="600">([^<]+)<\/text>/g)];
		const bazel = names.find(([, , label]) => label === "bazel");
		const simulator = names.find(([, , label]) => label!.startsWith("CoreSim"));
		expect(bazel).toBeDefined();
		expect(simulator).toBeDefined();
		expect(bazel![1]).not.toBe(simulator![1]);
	});

	it("keeps a small share bar but gives many written shares a treemap", () => {
		const small = analyzeTable(
			["Status", "Count"],
			[
				["Ported", "248"],
				["Redesigned", "125"],
				["Missing", "786"],
			],
		);
		expect(planChart(small)?.kind).toBe("share");

		const written = analyzeTable(
			["Component", "Share"],
			disk.map(([name], at) => [name!, `${[32, 22, 16, 11, 8, 7, 4][at]}%`]),
		);
		const plan = planChart(written)!;
		expect(plan.kind).toBe("treemap");
		expect(renderChartSvg(buildChart(written, plan)!)).not.toContain("32% · 32%");
	});

	it("does not turn a list of independent unit prices or a mismatched total into shares", () => {
		const prices = analyzeTable(
			["Service", "Price per job"],
			disk.map(([name], at) => [name!, `$${at + 1}`]),
		);
		const subtotal = analyzeTable(["Location", "Size"], [...disk, ["Total", "80 GB"]]);
		expect(planChart(prices)?.kind).toBe("bar");
		expect(planChart(subtotal)?.kind).toBe("bar");
	});
});

describe("tradeoff chart", () => {
	it("places every route and its measurements clear of nearby points and other labels", () => {
		const table = analyzeTable(
			["Path", "RTT", "Throughput"],
			[
				["xeon · v3 direct", "2.3 ms", "848.8 Mbit/s"],
				["xeon · raw udp", "1.2 ms", "840.6 Mbit/s"],
				["can · v3 direct", "63.9 ms", "32.5 Mbit/s"],
				["can · v3 run 2", "60.4 ms", "31.2 Mbit/s"],
				["can · forced relay", "73.1 ms", "102.5 Mbit/s"],
				["can · raw udp", "timed out", "blocked by firewall"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("scatter");
		const svg = renderChartSvg(buildChart(table, plan)!);
		expect(svg).toContain(">RTT (log)</text>");
		expect(svg).toContain(">Throughput (Mbit/s, log)</text>");
		for (const tick of ["1ms", "10ms", "100ms", "10", "100", "1k"]) expect(svg).toContain(`>${tick}</text>`);
		expect(svg).toMatch(/<text [^>]+fill="var\(--muted\)"[^>]*>better<\/text>/);

		const [, offset, plot] = [...svg.matchAll(/<g transform="translate\(0 ([\d.]+)\)">(.+?)<\/g>/g)].at(-1)!;
		const marks = [...plot!.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)" fill="var\(--(c\d)\)"/g)].map(
			([, x, y, radius, color]) => ({ x: Number(x), y: Number(y), radius: Number(radius), color }),
		);
		expect(marks).toHaveLength(5);
		expect(new Set(marks.map(mark => mark.color)).size).toBe(2);
		const leaders = [...plot!.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)"[^>]+stroke="var\(--muted\)"/g)];
		expect(leaders.some(([, x, y]) => marks.some(mark => mark.x === Number(x) && mark.y === Number(y)))).toBe(true);

		// DejaVu Sans advances at the chart's 11px label size.
		const widths = new Map([
			["xeon · v3 direct", 86.9],
			["xeon · raw udp", 83],
			["can · v3 direct", 79.6],
			["can · v3 run 2", 78],
			["can · forced relay", 96.6],
			["2.3 ms · 848.8 Mbit/s", 120.1],
			["1.2 ms · 840.6 Mbit/s", 120.1],
			["63.9 ms · 32.5 Mbit/s", 120.1],
			["60.4 ms · 31.2 Mbit/s", 120.1],
			["73.1 ms · 102.5 Mbit/s", 127.1],
		]);
		const boxes = [...plot!.matchAll(/<text x="([\d.]+)" y="([\d.]+)"[^>]*>([^<]+)<\/text>/g)].flatMap(
			([, x, y, content]) => {
				const width = widths.get(content!);
				return width === undefined
					? []
					: [{ left: Number(x), top: Number(y) - 9, right: Number(x) + width, bottom: Number(y) + 3 }];
			},
		);
		expect(boxes).toHaveLength(widths.size);
		const [, width, height] = /viewBox="0 0 (\d+) (\d+)"/.exec(svg)!;
		const plotTop = Number(offset);
		for (const [at, box] of boxes.entries()) {
			expect(box.left).toBeGreaterThanOrEqual(0);
			expect(box.right).toBeLessThanOrEqual(Number(width));
			expect(plotTop + box.top).toBeGreaterThanOrEqual(0);
			expect(plotTop + box.bottom).toBeLessThanOrEqual(Number(height));
			for (const other of boxes.slice(at + 1)) {
				expect(
					box.left < other.right && other.left < box.right && box.top < other.bottom && other.top < box.bottom,
				).toBe(false);
			}
			for (const mark of marks) {
				const x = Math.max(box.left, Math.min(box.right, mark.x));
				const y = Math.max(box.top, Math.min(box.bottom, mark.y));
				expect(Math.hypot(x - mark.x, y - mark.y)).toBeGreaterThanOrEqual(mark.radius);
			}
		}

		const note =
			/<text x="[\d.]+" y="([\d.]+)"[^>]+fill="var\(--error\)"[^>]*>can · raw udp: timed out · blocked by firewall<\/text>/.exec(
				svg,
			);
		const xTitle = /<text x="[\d.]+" y="([\d.]+)"[^>]*>RTT \(log\)<\/text>/.exec(svg);
		expect(Number(note?.[1])).toBeGreaterThan(Number(xTitle?.[1]));
	});

	it("plots the cost on x even when it follows the outcome, and keeps zero on a linear y axis", () => {
		const table = analyzeTable(
			["Model", "Pass rate", "Cost"],
			[
				["Nano", "0%", "$0.04"],
				["Balanced", "15%", "$0.40"],
				["Thorough", "99%", "$1.71"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("scatter");
		const svg = renderChartSvg(buildChart(table, plan)!);
		expect(svg).toContain(">Cost (log)</text>");
		expect(svg).toContain(">Pass rate</text>");
		expect(svg).toContain(">0%</text>");
		expect(svg).toContain(">better</text>");
	});

	it("keeps other units off the throughput axis and names their rows under the plot", () => {
		const table = analyzeTable(
			["Kernel", "Latency", "Throughput"],
			[
				["Single sequence", "5 ms", "404 TF/s"],
				["Long batch", "11 ms", "398 TF/s"],
				["Short batch", "1.5 ms", "378 TF/s"],
				["Cache write", "0.14 ms", "0.95 TB/s"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("scatter");
		const spec = buildChart(table, plan)!;
		expect(spec.series[0]?.points.map(point => point?.text ?? null)).toEqual([
			"404 TF/s",
			"398 TF/s",
			"378 TF/s",
			null,
		]);
		const svg = renderChartSvg(spec);
		expect(svg).toContain("Cache write");
		expect(svg).toContain("0.95 TB/s");
	});

	it("still compares measures in the same dimension on a shared axis", () => {
		const table = analyzeTable(
			["Engine", "Latency", "Build time"],
			[
				["JIT", "44 ms", "71 ms"],
				["AOT", "18 ms", "115 ms"],
				["Wasm", "23 ms", "81 ms"],
			],
		);
		expect(planChart(table)?.kind).toBe("grouped");
	});
});

describe("Sankey charts", () => {
	it("draws correctly sized verdict flows with readable totals on both sides", () => {
		const table = analyzeTable(
			["参考变化", "对数"],
			ROWS.map(row => row.slice(0, 2)),
		);
		const plan = planChart(table);
		expect(plan?.kind).toBe("sankey");
		expect(plan?.title).toBe("357 of 447 stayed insufficient");
		const svg = renderChartSvg(buildChart(table, plan!)!);
		const [, width, height] = /viewBox="0 0 (\d+) (\d+)"/.exec(svg)!;
		const [, plotTop] = [...svg.matchAll(/<g transform="translate\(0 ([\d.]+)\)">/g)].at(-1)!;
		const nodes = [
			...svg.matchAll(
				/<text x="([\d.]+)" y="([\d.]+)" fill="var\(--fg\)"( text-anchor="end")?>([^<]+)<tspan font-weight="600">(\d+)<\/tspan><\/text>/g,
			),
		].map(([, x, y, left, name, total]) => ({
			x: Number(x),
			y: Number(y) + Number(plotTop),
			left: Boolean(left),
			name: name!.trim(),
			total: Number(total),
		}));
		const extent = { supported: 86, contradicted: 105, insufficient: 100 };
		for (const left of [true, false]) {
			const side = nodes.filter(node => node.left === left).sort((a, b) => a.y - b.y);
			expect(side.map(node => [node.name, node.total])).toEqual(
				left
					? [
							["supported", 45],
							["contradicted", 45],
							["insufficient", 357],
						]
					: [
							["supported", 9],
							["contradicted", 9],
							["insufficient", 429],
						],
			);
			for (const [at, node] of side.entries()) {
				const room =
					node.name === "supported"
						? extent.supported
						: node.name === "contradicted"
							? extent.contradicted
							: extent.insufficient;
				expect(left ? node.x - room : node.x + room).toBeWithin(0, Number(width));
				expect(node.y).toBeWithin(12, Number(height) - 4);
				if (at > 0) expect(node.y - side[at - 1]!.y).toBeGreaterThan(13);
			}
		}

		const ribbons = [
			...svg.matchAll(
				/<path d="M[\d.]+ [\d.]+ C[^"]+? ([\d.]+) L[\d.]+ ([\d.]+) C[^"]+" fill="var\(--(success|error|muted)\)"[^>]*><title>[^<]+: (\d+)<\/title><\/path>/g,
			),
		];
		expect(ribbons.map(([, , , tone, count]) => [tone, Number(count)])).toEqual([
			["success", 45],
			["error", 9],
			["error", 9],
			["error", 27],
			["muted", 357],
		]);
		const [, largestTop, largestBottom] = ribbons.at(-1)!;
		const heightPerUnit = (Number(largestBottom) - Number(largestTop)) / 357;
		for (const [, top, bottom, , count] of ribbons.slice(0, -1))
			expect(Math.abs(Number(bottom) - Number(top) - Number(count) * heightPerUnit)).toBeLessThan(0.15);
		expect(
			[...svg.matchAll(/font-size="11" text-anchor="end">(\d+)<\/text>/g)].map(([, count]) => Number(count)),
		).toEqual([45, 27, 357]);
	});

	it("combines repeated From/To routes and uses the first non-negative amount", () => {
		const table = analyzeTable(
			["From", "To", "Delta", "Jobs", "Retries"],
			[
				["Queued", "Running", "-2", "6", "5"],
				["Queued", "Running", "1", "4", "2"],
				["Running", "Finished", "0", "7", "4"],
				["Running", "Failed", "1", "2", "1"],
			],
		);
		const plan = planChart(table);
		expect(plan?.kind).toBe("sankey");
		const svg = renderChartSvg(buildChart(table, plan!)!);
		expect([...svg.matchAll(/<path [^>]+><title>([^<]+)<\/title><\/path>/g)].map(([, route]) => route)).toEqual([
			"Queued → Running: 10",
			"Running → Finished: 7",
			"Running → Failed: 2",
		]);
		expect(svg).toContain("ribbon width = Jobs");
	});
});

describe("chart label column", () => {
	it("uses the empty side of a diverging plot while keeping the negative row clear of its figure", () => {
		const positive = "P".repeat(40);
		const negative = "V".repeat(86);
		const table = analyzeTable(
			["Request", "Change (%)"],
			[
				[positive, "+64.6%"],
				["Fill the ridge", "+42.1%"],
				["Extend the margins", "+3.0%"],
				[negative, "−18.0%"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("diverging");
		const svg = renderChartSvg(buildChart(table, plan)!);
		const names = labels(svg);
		const whole = names.find(label => label.content === positive)!;
		const shortened = names.find(label => /^V+…$/.test(label.content))!;
		const zero = Number(/<line x1="([\d.]+)"[^>]*stroke="var\(--fg\)" stroke-width="1\.25"/.exec(svg)![1]);
		const figureX = Number(/<text x="([\d.]+)"[^>]*text-anchor="end"[^>]*>−18\.0%<\/text>/.exec(svg)![1]);
		// DejaVu Sans at 13px: P advances 0.603em, V 0.684em, and the ellipsis 1em.
		expect(whole.x + positive.length * 0.603 * 13 + 10).toBeLessThan(zero);
		const end = shortened.x + ((shortened.content.length - 1) * 0.684 + 1) * 13;
		// DejaVu Sans at 11px: −18.0% is 44.2px wide.
		expect(end + 10).toBeLessThan(figureX - 44.2);
	});

	it("fits a long name before the start of its bar rather than letting it cross the bar", () => {
		const name = "V".repeat(86);
		const table = analyzeTable(
			["Request", "Count"],
			[
				[name, "87"],
				["Fill the ridge", "42"],
				["Extend the margins", "3"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("bar");
		const svg = renderChartSvg(buildChart(table, plan)!);
		const shortened = labels(svg).find(label => /^V+…$/.test(label.content))!;
		const firstBar = Number(/<rect x="([\d.]+)"[^>]*fill="var\(--c1\)"/.exec(svg)![1]);
		const end = shortened.x + ((shortened.content.length - 1) * 0.684 + 1) * 13;
		expect(end + 10).toBeLessThan(firstBar);
	});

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
			const spec = buildChart(table, {
				kind,
				label: table.label?.index,
				...guessNaming(table, table.label),
				series: table.measures.map(column => column.index),
				transpose: false,
			});
			const svg = renderChartSvg(spec!);
			const names = labels(svg);
			const complete = [
				"contradicted",
				"supported → insufficient",
				"insufficient → insufficient",
				"→ insufficient",
				"→ supported",
				"→ contradicted",
			];
			expect(names.flatMap(label => label.content.split(" ")).sort()).toEqual(complete.join(" ").split(" ").sort());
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
				["W".repeat(26), "9"],
				["beta", "12"],
				["gamma", "4"],
			],
		);
		const svg = renderChartSvg(buildChart(table, planChart(table)!)!);
		expect(labels(svg).find(label => label.content === name)?.bold).toBe(true);
		expectClear(svg, label => {
			if (label.content === name) return 28 * 0.733 * 13;
			if (/^W+…?$/.test(label.content))
				return (
					(label.content.endsWith("…") ? (label.content.length - 1) * 0.989 + 1 : label.content.length * 0.989) *
					13
				);
			return 0;
		});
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

	// Issue #23654: a group head that misses the label column wrapped to one clipped line while
	// member names and scorecard heads in the same column wrap over two lines.
	it("wraps a long group head over two lines like the member names beside it", () => {
		const table = analyzeTable(
			["Category", "Process", "Memory"],
			[
				["background applications running", "Chrome Helper (Renderer)", "812"],
				["background applications running", "Slack Helper (GPU process)", "410"],
				["background applications running", "Telegram Desktop updater", "250"],
				["message queue processing workers", "Chrome Helper (Renderer)", "200"],
				["message queue processing workers", "Slack Helper (GPU process)", "120"],
			],
		);
		const svg = renderChartSvg(buildChart(table, planChart(table)!)!);
		const heads = [...svg.matchAll(/<text [^>]*font-weight="600"[^>]*>([^<]*)<\/text>/g)].map(match => match[1]!);
		// Both lines fit without losing any of the original words.
		expect(heads).toEqual(["background", "applications running", "message queue", "processing workers"]);
	});

	function groupedRows(count: number, heading: string, member: string) {
		const rows = Array.from({ length: count }, (_, i) => [
			i < Math.ceil(count / 2) ? heading : "Other Services",
			`${member}${i}`,
			count > 12 && i < Math.ceil(count / 2) ? "100000" : String(100 - i),
		]);
		const table = analyzeTable(["Category", "Process", "Memory"], rows);
		return buildChart(table, planChart(table)!)!;
	}
	const longHead = "background applications running in the foreground on every workstation";
	it("wraps the original heading without splitting a neighboring heading that fits", () => {
		const spec = groupedRows(6, "background applications", "W".repeat(27));
		const heads = labels(renderChartSvg(spec))
			.filter(label => label.bold)
			.map(label => label.content);
		expect(heads).toEqual(["background", "applications", "Other Services"]);
	});
	it("keeps headings on one line across two stacked bands with thirteen rows in total", () => {
		const spec = groupedRows(13, longHead, "Task");
		const svg = renderChartSvg({ ...spec, kind: "stacked" });
		const heads = labels(svg).filter(label => label.bold);
		expect(heads.map(label => label.content)).toHaveLength(2);
		expect(heads[0]!.content).toEndWith("…");
	});
	it("reserves a full wrapped row for a heading even with single-line members", () => {
		const items = labels(renderChartSvg(groupedRows(6, longHead, "T")));
		const members = items.filter(item => /^T[0-5]$/.test(item.content));
		const heads = items.filter(item => item.bold);
		expect(heads).toHaveLength(3);
		expect(members).toHaveLength(6);
		expect(members[1]!.y - members[0]!.y).toBeGreaterThanOrEqual(30);
		expect(heads[1]!.y + heads[1]!.size).toBeLessThan(members[1]!.y);
	});
});

describe("chart width", () => {
	const grouped = analyzeTable(
		["Category", "Process", "Memory"],
		[
			["running processes", "Chrome Helper (Renderer)", "812"],
			["running processes", "Slack Helper (GPU process)", "410"],
			["running processes", "Telegram Desktop updater", "250"],
			["message queue handling", "Chrome Helper (Renderer)", "200"],
			["message queue handling", "Slack Helper (GPU process)", "120"],
		],
	);
	const heat = analyzeTable(
		["Category", "Process", "Mon", "Tue", "Wed", "Thu", "Fri"],
		[
			["running processes", "Chrome Helper (Renderer)", "1.4", "4.0", "2.1", "4.8", "3.3"],
			["running processes", "Slack Helper (GPU process)", "1.8", "6.2", "6.6", "5.2", "5.5"],
			["background services", "Chrome Helper (Renderer)", "1.5", "6.1", "5.4", "1.9", "3.1"],
		],
	);
	const signed = analyzeTable(
		["Request", "Change (%)"],
		[
			["Fill the distal ridge notch and restore occlusal contacts", "+42.1 / +38.2 / +42.3 / +19.5%"],
			["Align the buccal contour with the adjoining tooth", "**+64.6 / +25.8 / +32.5 / +41.4%**"],
			["Broaden the lateral contact without changing the ridge", "-0.8 / -7.3 / -2.6 / -18.0%"],
			["Extend the margins", "+3.0 / +3.3 / -2.5 / +1.9%"],
		],
	);
	const calendarTable = analyzeTable(["Day", "Commits"], DAILY_COMMITS);
	/** One chart per layout path that sizes itself to the viewport: bars, a grid, a calendar and a diverging plot. */
	const charts: Record<string, (options?: { width: number }) => string> = {
		"grouped bars": options => renderChartSvg(buildChart(grouped, planChart(grouped)!)!, options),
		heatmap: options => renderChartSvg(buildChart(heat, planChart(heat)!)!, options),
		calendar: options => renderChartSvg(buildChart(calendarTable, planChart(calendarTable)!)!, options),
		"signed bars": options => renderChartSvg(buildChart(signed, planChart(signed)!)!, options),
	};

	/** The marks that leave the viewBox: rects, outside the mask definition, and text starts. */
	function outside(svg: string): string[] {
		const width = Number(/viewBox="0 0 ([\d.]+) /.exec(svg)![1]);
		const drawn = svg.replace(/<defs>.*?<\/defs>/, "");
		const rects = [...drawn.matchAll(/<rect x="(-?[\d.]+)" y="-?[\d.]+" width="(-?[\d.]+)"/g)]
			.filter(([, x, w]) => Number(x) < 0 || Number(w) < 0 || Number(x) + Number(w) > width + 0.01)
			.map(([rect]) => rect);
		const texts = [...drawn.matchAll(/<text x="(-?[\d.]+)"/g)]
			.filter(([, x]) => Number(x) < 0 || Number(x) > width)
			.map(([text]) => text);
		return [...rects, ...texts];
	}

	describe.each([320, 366, 1300])("at a viewport of %i units", width => {
		it.each(Object.keys(charts))("lays out %s inside it with finite geometry", kind => {
			if (kind === "grouped bars" && width === 320) {
				expect(() => charts[kind]!({ width })).toThrow(RangeError);
				return;
			}
			const svg = charts[kind]!({ width });
			expect(svg).toContain(`width="${width}" height="`);
			expect(svg).toContain(`viewBox="0 0 ${width} `);
			expect(svg).not.toMatch(/NaN|Infinity|undefined/);
			expect(outside(svg)).toEqual([]);
		});
	});

	it("reflows names and figures for the viewport it is given", () => {
		// At 366 the label column cannot hold the group's name; by the default width it does.
		expect(labels(charts["grouped bars"]!({ width: 366 })).some(label => label.content === "running processes")).toBe(
			false,
		);
		expect(labels(charts["grouped bars"]!()).some(label => label.content === "running processes")).toBe(true);
		// At the default width the signed figure wraps; at 1300 it sets on one line.
		const figure = ">+42.1 / +38.2 / +42.3 / +19.5%</text>";
		expect(charts["signed bars"]!()).not.toContain(figure);
		expect(charts["signed bars"]!({ width: 1300 })).toContain(figure);
	});

	it("rejects a value-chart viewport that leaves no usable category gutter", () => {
		const table = analyzeTable(
			["Scenario", "Latency"],
			[
				["Alpha", "12345.67 ms"],
				["Bravo", "23456.78 ms"],
				["Charlie", "34567.89 ms"],
				["Delta", "45678.90 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("bar");
		const spec = buildChart(table, plan)!;
		for (const width of [366, 720]) {
			const svg = renderChartSvg(spec, { width });
			for (const name of ["Alpha", "Bravo", "Charlie", "Delta"]) expect(svg).toContain(`>${name}</text>`);
		}
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
	});

	it("fits range-chart band headings to the viewport", () => {
		const latency = "Request handling wall clock latency at the 99th percentile";
		const table = analyzeTable(
			["Stage", latency, "Memory footprint"],
			[
				["Setup", "10–20 ms", "1–2 MiB"],
				["Build", "20–30 ms", "2–3 MiB"],
				["Test", "15–25 ms", "1.5–2.5 MiB"],
				["Deploy", "5–10 ms", "0.5–1 MiB"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("range");
		const spec = buildChart(table, plan)!;
		const svg = renderChartSvg(spec, { width: 366 });
		const heading = [...svg.matchAll(/<text ([^>]*)>(Request handling[^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
			.at(0);
		expect(heading).toBeDefined();
		const advances: Record<string, number> = {
			R: 0.7,
			e: 0.62,
			q: 0.64,
			u: 0.64,
			s: 0.53,
			t: 0.4,
			h: 0.64,
			a: 0.62,
			n: 0.64,
			d: 0.64,
			l: 0.28,
			c: 0.55,
			k: 0.58,
			w: 0.82,
			o: 0.62,
			r: 0.42,
			i: 0.28,
			p: 0.64,
			f: 0.36,
			" ": 0.32,
			"…": 0.7,
		};
		const width = [...heading!.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 13 * 1.25;
		expect(heading!.x + width).toBeLessThanOrEqual(366);
		expect(heading!.content.endsWith("…")).toBe(true);
	});

	it("fits an individual legend entry wider than its line", () => {
		const header = "本番環境で観測された毎秒あたりの成功リクエスト総数の測定値について";
		const table = analyzeTable(
			["Process", "RSS", "Threads", "Handles"],
			[
				["Chrome", "812", "4", "30"],
				["Slack", "410", "6", "25"],
				["Telegram", "250", "8", "20"],
				["Other", "200", "3", "15"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("grouped");
		const base = buildChart(table, plan)!;
		const spec = {
			...base,
			series: base.series.map((entry, index) => (index === 0 ? { ...entry, name: header } : entry)),
		};
		expect(renderChartSvg(spec)).toContain("本番環境で観測された毎秒あたりの成功リクエスト総数");
		const svg = renderChartSvg(spec, { width: 320 });
		const label = [...svg.matchAll(/<text ([^>]*)>(本番環境[^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
			.at(0);
		expect(label).toBeDefined();
		const width =
			[...label!.content].reduce((sum, char) => sum + (char.codePointAt(0)! >= 0x1100 ? 1 : 0.64), 0) * 11;
		expect(label!.x + width).toBeLessThanOrEqual(320);
		expect(label!.content.endsWith("…")).toBe(true);
	});

	it("keeps distinguishing legend suffixes when fitting same-prefix labels", () => {
		const prefix = "本番環境で観測された毎秒あたりの成功リクエスト総数の測定値";
		const oldName = `${prefix}旧方式`;
		const newName = `${prefix}新方式`;
		const table = analyzeTable(
			["Process", "RSS", "Threads", "Handles"],
			[
				["Chrome", "812", "4", "30"],
				["Slack", "410", "6", "25"],
				["Telegram", "250", "8", "20"],
				["Other", "200", "3", "15"],
			],
		);
		const plan = planChart(table)!;
		const base = buildChart(table, plan)!;
		const spec = {
			...base,
			series: base.series.map((entry, index) =>
				index === 0 ? { ...entry, name: oldName } : index === 1 ? { ...entry, name: newName } : entry,
			),
		};
		const wide = renderChartSvg(spec);
		expect(wide).toContain(`>${oldName}</text>`);
		expect(wide).toContain(`>${newName}</text>`);
		const svg = renderChartSvg(spec, { width: 320 });
		const labels = [...svg.matchAll(/<text ([^>]*)>(本番環境[^<]*)<\/text>/g)].map(([, attrs, content]) => ({
			x: Number(/x="([\d.]+)"/.exec(attrs!)![1]),
			content: content!,
		}));
		expect(labels).toHaveLength(2);
		expect(new Set(labels.map(label => label.content)).size).toBe(2);
		for (const label of labels) {
			const width =
				[...label.content].reduce((sum, char) => sum + (char.codePointAt(0)! >= 0x1100 ? 1 : 0.64), 0) * 11;
			expect(label.x + width).toBeLessThanOrEqual(320);
			expect(label.content).toContain("…");
		}
	});

	it("keeps same-affix grouped legend identifiers distinct at the minimum viewport", () => {
		const prefix = "本番環境の正常要求数測定値";
		const suffix = "ワーカープール診断情報集計";
		const oldName = `${prefix}{旧方式}${suffix}`;
		const newName = `${prefix}{新方式}${suffix}`;
		const table = analyzeTable(
			["Worker", oldName, newName],
			[
				["Alpha", "10", "11"],
				["Bravo", "20", "21"],
				["Charlie", "30", "31"],
				["Delta", "40", "41"],
				["Echo", "50", "51"],
				["Foxtrot", "60", "61"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("grouped");
		const spec = buildChart(table, plan)!;
		const wide = renderChartSvg(spec, { width: 720 });
		expect(wide).toContain(`>${oldName}</text>`);
		expect(wide).toContain(`>${newName}</text>`);
		const svg = renderChartSvg(spec, { width: 320 });
		const shown = [...svg.matchAll(/<text ([^>]*)>(本番環境[^<]*|…[^<]*)<\/text>/g)]
			.filter(([, attrs]) => attrs!.includes('fill="var(--muted)"') && attrs!.includes('font-size="11"'))
			.map(([, , content]) => content!);
		expect(shown).toHaveLength(2);
		expect(new Set(shown).size).toBe(2);
		expect(shown.some(name => name.includes("旧方式"))).toBe(true);
		expect(shown.some(name => name.includes("新方式"))).toBe(true);
	});

	it("rejects a status table whose value heading has no usable middle-fit budget", () => {
		const table = analyzeTable(
			["Service", "OS", "IO", "Latency"],
			[
				["Western", "**ok**", "FAIL", "100 ms"],
				["iPhone", "FAIL", "ok", "200 ms"],
				["Bravo", "ok", "FAIL", "300 ms"],
				["Charlie", "FAIL", "ok", "400 ms"],
				["Delta", "ok", "FAIL", "500 ms"],
				["Echo", "FAIL", "ok", "600 ms"],
			],
		);
		const spec = buildChart(table, planChart(table)!)!;
		expect(spec.matrix).toHaveLength(2);
		expect(() => renderChartSvg(spec, { width: 366 })).toThrow(RangeError);
	});

	it("draws the default width unless one is asked for, and keeps none past its call", () => {
		const first = charts["grouped bars"]!();
		expect(first).toContain('width="720" height="');
		expect(first).toContain('viewBox="0 0 720 ');
		expect(charts["grouped bars"]!({ width: 720 })).toBe(first);
		expect(charts["grouped bars"]!({ width: 366 })).not.toBe(first);
		expect(charts["grouped bars"]!()).toBe(first);
	});

	it("fits captions to their measured viewport width", () => {
		const table = analyzeTable(
			["Scenario", "Latency"],
			[
				["Alpha", "1 ms"],
				["Bravo", "3 ms"],
				["Charlie", "2 ms"],
				["Delta", "4 ms"],
			],
		);
		const plan = planChart(table)!;
		const base = buildChart(table, plan)!;
		const caption = "WARNING: MEMORY REQUIREMENTS ARE APPROXIMATE VALUES";
		const spec = { ...base, caption };
		expect(renderChartSvg(spec)).toContain(`>${caption}</text>`);
		const svg = renderChartSvg(spec, { width: 320 });
		const shown = [...svg.matchAll(/<text ([^>]*)>(WARNING:[^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
			.at(0);
		expect(shown).toBeDefined();
		const advances: Record<string, number> = {
			W: 0.99,
			M: 0.87,
			I: 0.3,
			R: 0.7,
			U: 0.74,
			V: 0.69,
			" ": 0.32,
			"…": 0.7,
		};
		const width = [...shown!.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		expect(shown!.x + width).toBeLessThanOrEqual(320);
		expect(shown!.content).not.toBe(caption);
		expect(shown!.content.endsWith("…")).toBe(true);
	});

	it("fits the status-badge key to the remaining viewport width", () => {
		const statusName = "Final validation result after retrying every step in the workflow";
		const table = analyzeTable(
			["Service", statusName, "Count"],
			[
				["Alpha", "ok", "10"],
				["Bravo", "FAIL", "20"],
				["Charlie", "ok", "30"],
				["Delta", "FAIL", "40"],
			],
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		expect(spec.statusName).toBe(statusName);
		const svg = renderChartSvg(spec, { width: 320 });
		const key = [...svg.matchAll(/<text ([^>]*)>(Final validation[^<]*)<\/text>/g)]
			.filter(([, attrs]) => attrs!.includes('fill="var(--muted)"'))
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
			.at(0);
		expect(key).toBeDefined();
		const advances: Record<string, number> = {
			F: 0.58,
			i: 0.28,
			n: 0.64,
			a: 0.62,
			l: 0.28,
			v: 0.6,
			d: 0.64,
			o: 0.62,
			r: 0.42,
			e: 0.62,
			s: 0.53,
			u: 0.64,
			t: 0.4,
			f: 0.36,
			y: 0.6,
			g: 0.64,
			p: 0.64,
			h: 0.64,
			w: 0.82,
			k: 0.58,
			" ": 0.32,
			"…": 0.7,
		};
		const width = [...key!.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		expect(key!.x + width).toBeLessThanOrEqual(320);
		expect(key!.content).not.toBe(statusName);
		expect(key!.content.endsWith("…")).toBe(true);
	});

	it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])("rejects a width of %p instead of drawing", width => {
		const first = charts["grouped bars"]!();
		expect(() => charts["grouped bars"]!({ width })).toThrow(RangeError);
		expect(charts["grouped bars"]!()).toBe(first);
	});

	it("rejects a viewport narrower than the layout minimum", () => {
		expect(() => charts.calendar!({ width: 96 })).toThrow(RangeError);
		expect(() => charts["grouped bars"]!({ width: 319 })).toThrow(RangeError);
	});

	it("draws visible calendar cells at the minimum viewport", () => {
		const svg = charts.calendar!({ width: 320 });
		const cells = [
			...svg.matchAll(
				/<g><title>[\d-]+: [^<]*<\/title><rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g,
			),
		];
		expect(cells).toHaveLength(DAILY_COMMITS.length);
		for (const [, x, y, width, height] of cells) {
			expect(Number(x)).toBeGreaterThanOrEqual(0);
			expect(Number(y)).toBeGreaterThanOrEqual(0);
			expect(Number(width)).toBeGreaterThan(0);
			expect(Number(height)).toBeGreaterThan(0);
		}
	});

	it("rejects a narrow viewport for a status matrix instead of reversing the value axis", () => {
		const table = analyzeTable(
			["Name", "Layout preserved", "Machine parseable", "Renderable", "Documented", "Score"],
			[
				[
					"A very long category name that needs plenty of room in the label column",
					"ok",
					"FAIL",
					"ok",
					"FAIL",
					"42",
				],
				["Another long category name that needs plenty of room too", "FAIL", "ok", "FAIL", "ok", "17"],
				["Short", "ok", "ok", "ok", "ok", "9"],
			],
		);
		const spec = buildChart(table, planChart(table)!)!;
		expect(spec.matrix).toHaveLength(4);
		expect(() => renderChartSvg(spec, { width: 366 })).toThrow(RangeError);
		const svg = renderChartSvg(spec, { width: 720 });
		expect(svg).toContain('viewBox="0 0 720 ');
		expect(outside(svg)).toEqual([]);
	});

	it("fits a single-series status matrix heading inside a narrow viewport", () => {
		const valueName = "MAXIMUM NUMBER OF REQUESTS PER WORKER";
		const table = analyzeTable(
			["Service", "Memory layout", "Data encoding", valueName],
			[
				["Alpha", "ok", "FAIL", "10"],
				["Bravo", "FAIL", "ok", "20"],
				["Charlie", "ok", "ok", "30"],
				["Delta", "FAIL", "FAIL", "40"],
			],
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		expect(spec.matrix).toHaveLength(2);
		expect(spec.series).toHaveLength(1);
		const wide = renderChartSvg(spec);
		for (const name of ["Alpha", "Bravo", "Charlie", "Delta"]) expect(wide).toContain(`>${name}</text>`);
		expect(() => renderChartSvg(spec, { width: 380 })).toThrow(RangeError);
		expect(() => renderChartSvg(spec, { width: 400 })).toThrow(RangeError);
		const svg = renderChartSvg(spec, { width: 411 });
		const heading = [...svg.matchAll(/<text ([^>]*)>(MAXIMUM NUMBER[^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
			.at(0);
		expect(heading).toBeDefined();
		const advances: Record<string, number> = {
			M: 0.87,
			A: 0.69,
			X: 0.69,
			I: 0.3,
			U: 0.74,
			N: 0.75,
			B: 0.69,
			E: 0.64,
			R: 0.7,
			O: 0.79,
			F: 0.58,
			Q: 0.79,
			S: 0.64,
			T: 0.62,
			P: 0.61,
			W: 0.99,
			K: 0.66,
			" ": 0.32,
			"…": 0.7,
		};
		const width = [...heading!.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		expect(heading!.x + width).toBeLessThanOrEqual(411);
		expect(heading!.content.endsWith("…")).toBe(true);
	});

	it("rejects a narrow viewport for a diverging chart's callout and figure rail", () => {
		const base = buildChart(signed, planChart(signed)!)!;
		const spec = {
			...base,
			annotations: [{ kind: "callout" as const, category: 0, series: 0, text: "regression requiring follow-up" }],
		};
		expect(() => renderChartSvg(spec, { width: 366 })).toThrow(RangeError);
		const svg = renderChartSvg(spec, { width: 720 });
		expect(svg).toContain('viewBox="0 0 720 ');
		expect(outside(svg)).toEqual([]);
	});

	it("lays out a slope chart whose stage gutters fit the viewport", () => {
		const table = analyzeTable(
			["Model", "Baseline", "Iter 1", "Iter 2"],
			[
				["Alpha", "10 ms", "8 ms", "6 ms"],
				["Beta", "12 ms", "11 ms", "9 ms"],
				["Gamma", "14 ms", "13 ms", "12 ms"],
				["Delta", "15 ms", "16 ms", "17 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("slope");
		const svg = renderChartSvg(buildChart(table, plan)!, { width: 366 });
		expect(svg).toContain('viewBox="0 0 366 ');
		expect(svg).not.toMatch(/NaN|Infinity|undefined/);
		expect(outside(svg)).toEqual([]);
	});

	it("rejects a slope viewport whose stage labels leave no room for the plot", () => {
		const table = analyzeTable(
			["Model", "Baseline", "Iter 1", "Iter 2"],
			[
				["A very long category name that takes the whole gutter and more", "10 ms", "8 ms", "6 ms"],
				["Second long category name for the slope rows and labels", "12 ms", "11 ms", "9 ms"],
				["Third long category name in the same chart", "14 ms", "13 ms", "12 ms"],
				["Short", "15 ms", "16 ms", "17 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("slope");
		const spec = buildChart(table, plan)!;
		expect(() => renderChartSvg(spec, { width: 366 })).toThrow(RangeError);
		const svg = renderChartSvg(spec, { width: 720 });
		expect(svg).toContain('viewBox="0 0 720 ');
		expect(outside(svg)).toEqual([]);
	});

	it("reflows a six-item share legend when two columns would overlap", () => {
		const statuses = ["Completed", "Pending", "Cancelled", "Failed", "Deferred", "Skipped"];
		const counts = [123456, 234567, 345678, 456789, 567890, 678901];
		const table = analyzeTable(
			["Status", "Count"],
			statuses.map((status, at) => [status, String(counts[at])]),
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("share");
		const svg = renderChartSvg(buildChart(table, plan)!, { width: 320 });
		const texts = [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)].map(([, attrs, content]) => ({
			x: Number(/x="([\d.]+)"/.exec(attrs!)![1]),
			y: Number(/y="([\d.]+)"/.exec(attrs!)![1]),
			content: content!,
		}));
		const name = texts.find(text => text.content === "Pending")!;
		const figure = texts.find(text => text.content === "234567 · 10%")!;
		expect(Math.abs(figure.y - name.y)).toBeLessThan(1);
		const advances: Record<string, number> = { P: 0.61, e: 0.62, i: 0.28, " ": 0.32, "·": 0.7, "%": 0.96 };
		const nameWidth = [...name.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 13;
		const figureWidth = [...figure.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		expect(figure.x - figureWidth).toBeGreaterThanOrEqual(name.x + nameWidth);
		for (const status of statuses) expect(svg).toContain(`>${status}</text>`);
	});

	it("fits butterfly series headings clear of the net heading", () => {
		const table = analyzeTable(
			["Feature", "Successful checks removed", "Successful checks added"],
			[
				["Alpha", "1", "9"],
				["Beta", "5", "3"],
				["Gamma", "1", "2"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("butterfly");
		const spec = buildChart(table, plan)!;
		const full = "Successful checks added";
		expect(renderChartSvg(spec)).toContain(`>${full}</text>`);
		const svg = renderChartSvg(spec, { width: 320 });
		const texts = [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)].map(([, attrs, content]) => ({
			x: Number(/x="([\d.]+)"/.exec(attrs!)![1]),
			content: content!,
			start: !attrs!.includes("text-anchor") && attrs!.includes('font-size="11"'),
		}));
		const heading = texts.find(text => text.start && text.content.startsWith("Successful"))!;
		const net = texts.find(text => text.content === "net")!;
		const advances: Record<string, number> = {
			S: 0.64,
			e: 0.62,
			s: 0.4,
			f: 0.34,
			l: 0.28,
			c: 0.62,
			k: 0.6,
			t: 0.4,
			" ": 0.32,
			"…": 0.7,
		};
		const width = (content: string) => [...content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		expect(heading.x + width(heading.content)).toBeLessThanOrEqual(net.x - width(net.content));
		expect(heading.content).not.toBe(full);
		expect(heading.content.endsWith("…")).toBe(true);
	});

	it("budgets a butterfly chart's label column and rejects a viewport too small for its rails", () => {
		const table = analyzeTable(
			["Feature", "Removed", "Added"],
			[
				["First long category name that fills the label column", "123456", "987654"],
				["Second long category name that fills the label column", "500000", "300000"],
				["Third long category name that fills the label column", "100000", "200000"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("butterfly");
		const spec = buildChart(table, plan)!;
		const svg = renderChartSvg(spec, { width: 366 });
		expect(svg).toContain('viewBox="0 0 366 ');
		const bars = [
			...svg.matchAll(
				/<rect x="[\d.-]+" y="[\d.]+" width="([\d.]+)" height="[\d.]+"[^>]*fill="var\(--(?:error|success)\)"/g,
			),
		].map(([, width]) => Number(width));
		expect(bars).toHaveLength(6);
		const values = [123456, 987654, 500000, 300000, 100000, 200000];
		const scales = bars.map((width, at) => width / values[at]!);
		expect(Math.max(...scales) / Math.min(...scales)).toBeLessThan(1.05);
		expect(bars.every(width => width > 2.5)).toBe(true);
		expect(outside(svg)).toEqual([]);

		const crowded = {
			...spec,
			series: spec.series.map((entry, index) => ({
				...entry,
				points: entry.points.map(point =>
					point ? { ...point, text: index === 0 ? "123,456,789,012" : "987,654,321,098" } : null,
				),
			})),
		};
		expect(() => renderChartSvg(crowded, { width: 320 })).toThrow(RangeError);
	});

	it("rejects a heatmap viewport that leaves no usable row-label gutter", () => {
		const services = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"];
		const values = [1234, 5678, 2345, 6789, 3456, 7890, 4567, 8765, 5432, 1987];
		const table = analyzeTable(
			["Service", ...Array.from({ length: 10 }, (_, at) => `M${at + 1}`)],
			services.map((service, row) => [
				service,
				...values.map((_, at) => String(values[(at + row) % values.length])),
			]),
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("heatmap");
		const spec = buildChart(table, plan)!;
		const svg = renderChartSvg(spec);
		for (const service of services) expect(svg).toContain(`>${service}</text>`);
		expect(() => renderChartSvg(spec, { width: 366 })).toThrow(RangeError);
	});

	it("rejects a badged heatmap viewport that leaves no usable row-name space", () => {
		const services = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"];
		const table = analyzeTable(
			["Service", "Status", ...Array.from({ length: 8 }, (_, at) => `M${at + 1}`)],
			services.map((service, row) => [
				service,
				row % 2 === 0 ? "ok" : "FAIL",
				...Array.from({ length: 8 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("heatmap");
		const spec = buildChart(table, plan)!;
		expect(spec.status?.some(Boolean)).toBe(true);
		const svg = renderChartSvg(spec, { width: 366 });
		for (const service of services) expect(svg).toContain(`>${service}</text>`);
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
	});

	it("rejects a grouped heatmap viewport that leaves no room for group and member labels", () => {
		const groups = ["Production", "Staging"];
		const members = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"];
		const table = analyzeTable(
			["Category", "Process", ...Array.from({ length: 8 }, (_, at) => `M${at + 1}`)],
			members.map((member, row) => [
				groups[row < 3 ? 0 : 1],
				member,
				...Array.from({ length: 8 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("heatmap");
		const spec = buildChart(table, plan)!;
		expect(spec.groups?.length).toBe(2);
		const svg = renderChartSvg(spec);
		for (const name of [...groups, ...members]) expect(svg).toContain(`>${name}</text>`);
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
	});

	it("fits long group headings at the default width without requiring untrimmed text", () => {
		const groups = [
			"Production Linux servers on the west coast using the standard memory allocator",
			"Staging Linux servers on the east coast using the standard memory allocator",
		];
		const members = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"];
		const table = analyzeTable(
			["Category", "Process", "M1", "M2", "M3", "M4"],
			members.map((member, row) => [
				groups[row < 3 ? 0 : 1],
				member,
				...Array.from({ length: 4 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		const svg = renderChartSvg(spec);
		for (const member of members) expect(svg).toContain(`>${member}</text>`);
		const narrow = renderChartSvg(spec, { width: 320 });
		// A heading that does not fit wraps onto a second line before it is cut.
		for (const line of ["Production", "Staging"]) expect(narrow).toContain(`>${line}</text>`);
		expect(narrow.match(/>Linux serv…<\/text>/g)).toHaveLength(2);
		for (const member of members) expect(narrow).toContain(`>${member}</text>`);
	});

	it("rejects a grouped bar-grid viewport that leaves no room for both label columns", () => {
		const groups = ["Production", "Staging"];
		const members = [
			"Alpha",
			"Bravo",
			"Charlie",
			"Delta",
			"Echo",
			"Foxtrot",
			"Golf",
			"Hotel",
			"India",
			"Juliet",
			"Kilo",
			"Lima",
			"Mike",
			"November",
		];
		const table = analyzeTable(
			["Category", "Process", "Startup", "Memory", "Compile", "Peak", "Requests", "Disk"],
			members.map((member, row) => [
				groups[row < 7 ? 0 : 1],
				member,
				`${100 + row} ms`,
				`${200 + row} MiB`,
				`${300 + row} ms`,
				`${400 + row} MiB`,
				`${500 + row} ms`,
				`${600 + row} MiB`,
			]),
		);
		const plan = planChart(table)!;
		expect(plan).toMatchObject({ kind: "multiples", transpose: false });
		const spec = buildChart(table, plan)!;
		expect(() => renderChartSvg(spec, { width: 411 })).toThrow(RangeError);
		const svg = renderChartSvg(spec);
		for (const member of members) expect(svg).toContain(`>${member}</text>`);
	});

	it("fits a grouped six-measure bar-grid within the usable label budget at the default width", () => {
		const groups = ["Memory management workers", "Production management workers"];
		const members = [
			"Maximum memory utilization worker",
			"Buffer reservation watcher",
			"Packet routing performance worker",
			"Background compaction coordinator",
			"Write ahead log flusher",
			"Connection pool reaper",
			"Index rebuild scheduler",
			"Snapshot retention cleaner",
			"Replica lag monitor",
			"Deadlock detection worker",
			"Query planner cache",
			"Statistics refresh agent",
			"Vacuum maintenance runner",
			"Checkpoint sync worker",
		];
		const table = analyzeTable(
			["Category", "Process", "Startup", "Memory", "Compile", "Peak", "Requests", "Disk"],
			members.map((member, row) => [
				groups[row < 7 ? 0 : 1],
				member,
				`${100 + row} ms`,
				`${200 + row} MiB`,
				`${300 + row} ms`,
				`${400 + row} MiB`,
				`${500 + row} ms`,
				`${600 + row} MiB`,
			]),
		);
		const plan = planChart(table)!;
		expect(plan).toMatchObject({ kind: "multiples", transpose: false });
		const spec = buildChart(table, plan)!;
		const svg = renderChartSvg(spec);
		expect(svg).toContain('width="720"');
		expect(svg).toContain("Memory manage");
		expect(svg).toContain("Production mana");
		for (const prefix of ["Maximum memory", "Buffer reservation", "Packet routing"]) expect(svg).toContain(prefix);
		const bars = [
			...svg.matchAll(/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)" height="[\d.]+"[^>]*fill="var\(--c\d\)"/g),
		];
		expect(bars.length).toBeGreaterThanOrEqual(14 * 6);
		for (const [, x, width] of bars) {
			expect(Number(x)).toBeGreaterThanOrEqual(0);
			expect(Number(x) + Number(width)).toBeLessThanOrEqual(720);
		}
	});

	it("fits long grouped member names at the default and narrow widths", () => {
		const groups = ["Production", "Staging"];
		const longName = "Bravo service executing the fallback implementation with diagnostics and extra logging enabled";
		const members = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"];
		const table = analyzeTable(
			["Category", "Process", "M1", "M2", "M3", "M4"],
			members.map((member, row) => [
				groups[row < 3 ? 0 : 1],
				member,
				...Array.from({ length: 4 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const plan = planChart(table)!;
		const base = buildChart(table, plan)!;
		const spec = {
			...base,
			categories: base.categories.map(name => (name === "Bravo" ? longName : name)),
			groups: base.groups!.map(group => ({
				...group,
				members: group.members.map(name => (name === "Bravo" ? longName : name)),
			})),
		};
		const svg = renderChartSvg(spec);
		expect(svg).toContain("Bravo service");
		for (const member of members.filter(member => member !== "Bravo")) expect(svg).toContain(`>${member}</text>`);
		const narrow = renderChartSvg(spec, { width: 320 });
		expect(narrow).toContain("Product…");
		expect(narrow).toContain("Bravo se…");
		for (const member of members.filter(member => member !== "Bravo")) expect(narrow).toContain(`>${member}</text>`);
	});

	it("rejects a grouped value layout that retains only ellipses", () => {
		const groups = ["Production", "Staging"];
		const members = ["Alpha", "Bravo", "Charlie"];
		const table = analyzeTable(
			["Category", "Process", "Latency"],
			groups.flatMap((group, groupIndex) =>
				members.map((member, row) => [group, member, `${100 + (groupIndex * 3 + row) * 100} ms`]),
			),
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		const wide = renderChartSvg(spec);
		for (const member of members) expect(wide).toContain(`>${member}</text>`);
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
		expect(renderChartSvg(spec, { width: 366 })).toContain(">Alpha</text>");
	});

	it("fits bullet-chart missing-value notes to the viewport while keeping them full at 720", () => {
		const note = "UNSUPPORTED MEMORY LAYOUT ON THIS PLATFORM";
		const table = analyzeTable(
			["Service", "Latency", "Target"],
			[
				["Alpha", "20 ms", "100 ms"],
				["Bravo", "60 ms", "100 ms"],
				["Charlie", "110 ms", "100 ms"],
				["Delta", note, "100 ms"],
				["Echo", "80 ms", "100 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("bullet");
		const spec = buildChart(table, plan)!;
		expect(renderChartSvg(spec)).toContain(`>${note}</text>`);
		const svg = renderChartSvg(spec, { width: 320 });
		const shown = [...svg.matchAll(/<text ([^>]*)>(UNSUPPORTED[^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
			.at(0);
		expect(shown).toBeDefined();
		const advances: Record<string, number> = {
			U: 0.74,
			N: 0.75,
			S: 0.64,
			P: 0.61,
			O: 0.79,
			R: 0.7,
			T: 0.62,
			E: 0.64,
			D: 0.78,
			" ": 0.32,
			M: 0.87,
			L: 0.56,
			A: 0.69,
			Y: 0.62,
			"…": 0.7,
		};
		const width = [...shown!.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		expect(shown!.x + width).toBeLessThanOrEqual(320);
		expect(shown!.content.endsWith("…")).toBe(true);
	});

	it("fits grouped heatmaps within the category gutter split at the default width", () => {
		const groups = ["Memory management workers", "Production management workers"];
		const members = [
			"Maximum memory utilization worker",
			"Buffer reservation watcher",
			"Packet routing performance worker",
		];
		const table = analyzeTable(
			["Category", "Process", ...Array.from({ length: 8 }, (_, at) => `M${at + 1}`)],
			groups.flatMap((group, groupIndex) =>
				members.map((member, row) => [
					group,
					member,
					...Array.from({ length: 8 }, (_, at) => String(100 + (groupIndex * 3 + row) * 10 + at)),
				]),
			),
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		const svg = renderChartSvg(spec);
		expect(svg).toContain("Maximum memory");
		expect(svg).toContain("Buffer reservation");
		expect(svg).toContain("Packet routing");
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
	});

	it("rejects grouped value bars that lose their group headings", () => {
		const groups = ["Production", "Staging"];
		const members = ["A", "B", "C"];
		const table = analyzeTable(
			["Category", "Process", "Latency"],
			groups.flatMap((group, groupIndex) =>
				members.map((member, row) => [group, member, `${100 + (groupIndex * 3 + row) * 100} ms`]),
			),
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		const wide = renderChartSvg(spec);
		for (const name of [...groups, ...members]) expect(wide).toContain(`>${name}</text>`);
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
	});

	it("renders an unbounded missing-value note without quadratic prefix rescanning", () => {
		const table = analyzeTable(
			["Service", "M1", "M2", "M3", "M4"],
			Array.from({ length: 6 }, (_, row) => [
				`Service ${row}`,
				...Array.from({ length: 4 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const plan = planChart(table)!;
		const base = buildChart(table, plan)!;
		const spec = {
			...base,
			series: base.series.map((entry, index) =>
				index === 0
					? {
							...entry,
							points: entry.points.map((point, row) => (row === 0 ? null : point)),
							notes: entry.notes.map((note, row) => (row === 0 ? "UNSUPPORTED" + "x".repeat(20_000) : note)),
						}
					: entry,
			),
		};
		const started = performance.now();
		const svg = renderChartSvg(spec);
		expect(svg).toContain("UNSUPPORTED");
		expect(performance.now() - started).toBeLessThan(250);
	});

	it("fits heatmap figures inside their columns at a narrow viewport", () => {
		const table = analyzeTable(
			["Service", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
			[
				["authentication and session management service", "1234", "5678", "2345", "6789", "3456", "7890", "4567"],
				["background job scheduling and worker pool", "4321", "8765", "5432", "9876", "6543", "1987", "7654"],
				["search indexing and query planning service", "1111", "2222", "3333", "4444", "5555", "6666", "7777"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("heatmap");
		const svg = renderChartSvg(buildChart(table, plan)!, { width: 320 });
		expect(svg).toContain('viewBox="0 0 320 ');
		expect(svg).not.toMatch(/NaN|Infinity|undefined/);
		const cells = new Map<number, number>();
		for (const [, x, width] of svg.matchAll(
			/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)" height="[\d.]+" rx="4" fill="var\(--c1\)"/g,
		))
			cells.set(Number(x), Number(width));
		expect(cells.size).toBe(7);
		const figures = [...svg.matchAll(/<text ([^>]*)>([^<]+)<\/text>/g)]
			.map(([, attrs, content]) => ({ attrs: attrs!, content: content! }))
			.filter(
				({ attrs, content }) =>
					attrs.includes('text-anchor="middle"') &&
					attrs.includes('fill="var(--fg)"') &&
					/^[\d.]+…?$/.test(content),
			);
		expect(figures).toHaveLength(21);
		for (const { attrs, content } of figures) {
			const x = Number(/x="([\d.]+)"/.exec(attrs)![1]);
			const size = Number(/font-size="([\d.]+)"/.exec(attrs)![1]);
			const bold = attrs.includes('font-weight="600"');
			const cell = [...cells].find(([left, width]) => x >= left && x <= left + width)!;
			expect(cell).toBeDefined();
			const rendered =
				[...content].reduce((sum, char) => sum + (char === "…" ? 1 : 0.64), 0) * size * (bold ? 1.25 : 1);
			expect(rendered).toBeLessThanOrEqual(cell[1] - 3);
		}
	});

	it("budgets a stacked chart's label column against its total rail and minimum plot", () => {
		const table = analyzeTable(
			["Scenario", "Setup", "Work", "Cleanup", "Total"],
			[
				[
					"A very long category name that fills the label column",
					"100000 ms",
					"200000 ms",
					"300000 ms",
					"600000.00 ± 100000.00 ms",
				],
				[
					"Another very long category name for the stacked rows",
					"150000 ms",
					"250000 ms",
					"250000 ms",
					"650000.00 ± 100000.00 ms",
				],
				[
					"A third long category name filling the same column",
					"200000 ms",
					"350000 ms",
					"450000 ms",
					"1000000.00 ± 100000.00 ms",
				],
				[
					"A fourth long category name in the same chart",
					"500000 ms",
					"300000 ms",
					"200000 ms",
					"1000000.00 ± 100000.00 ms",
				],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("stacked");
		const spec = buildChart(table, plan)!;
		expect(spec.whole?.name).toBe("Total");
		const svg = renderChartSvg(spec, { width: 320 });
		expect(svg).toContain('viewBox="0 0 320 ');
		expect(svg).not.toMatch(/NaN|Infinity|undefined/);
		const segments = [
			...svg.matchAll(/<rect x="[\d.-]+" y="[\d.]+" width="([\d.]+)" height="[\d.]+"[^>]*fill="var\(--c[1-6]\)"/g),
		].map(([, width]) => Number(width));
		expect(segments).toHaveLength(12);
		expect(segments.every(width => width > 1.5)).toBe(true);
		const values = [100000, 200000, 300000, 150000, 250000, 250000, 200000, 350000, 450000, 500000, 300000, 200000];
		const scales = segments.map((width, at) => (width + 1.5) / values[at]!);
		expect(Math.max(...scales) / Math.min(...scales)).toBeLessThan(1.05);
		expect(outside(svg)).toEqual([]);

		const crowded = {
			...spec,
			whole: {
				...spec.whole!,
				points: spec.whole!.points.map(point => (point ? { ...point, text: `${"1".repeat(120)} ms` } : null)),
			},
		};
		expect(() => renderChartSvg(crowded, { width: 320 })).toThrow(RangeError);
	});

	it("fits small-multiple headings to their measured panel width", () => {
		const table = analyzeTable(
			["Metric", "Build A", "Build B", "Build C"],
			[
				["Startup latency", "1 ms", "2 ms", "3 ms"],
				["Maximum memory utilization", "1 MiB", "2 MiB", "3 MiB"],
				["Peak RSS", "2 MiB", "3 MiB", "1 MiB"],
				["Disk footprint", "3 MiB", "1 MiB", "2 MiB"],
				["Compile time", "2 ms", "3 ms", "1 ms"],
				["Request p95", "3 ms", "1 ms", "2 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan).toMatchObject({ kind: "multiples", transpose: true });
		const spec = buildChart(table, plan)!;
		const full = "Maximum memory utilization";
		expect(renderChartSvg(spec)).toContain(`>${full}</text>`);
		const advances: Record<string, number> = {
			M: 0.87,
			x: 0.82,
			i: 0.28,
			m: 0.98,
			" ": 0.32,
			e: 0.62,
			r: 0.53,
			y: 0.6,
			t: 0.4,
			l: 0.28,
			"…": 0.7,
		};
		for (const viewport of [320, 366]) {
			const svg = renderChartSvg(spec, { width: viewport });
			const heading = [...svg.matchAll(/<text ([^>]*)>(Maximum[^<]*)<\/text>/g)]
				.filter(([, attrs]) => attrs!.includes('font-weight="600"') && attrs!.includes('font-size="11"'))
				.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
				.at(0);
			expect(heading).toBeDefined();
			const width = [...heading!.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11 * 1.25;
			expect(heading!.x + width).toBeLessThanOrEqual(viewport);
			expect(heading!.content.endsWith("…")).toBe(true);
		}
	});

	it("fits missing-value notes to their small-multiple panel width", () => {
		const table = analyzeTable(
			["Metric", "Build A", "Build B", "Build C"],
			[
				["Startup latency", "1 ms", "2 ms", "3 ms"],
				["Memory layout", "1 MiB", "UNSUPPORTED MEMORY LAYOUT", "3 MiB"],
				["Peak RSS", "2 MiB", "3 MiB", "1 MiB"],
				["Disk footprint", "3 MiB", "1 MiB", "2 MiB"],
				["Compile time", "2 ms", "3 ms", "1 ms"],
				["Request p95", "3 ms", "1 ms", "2 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan).toMatchObject({ kind: "multiples", transpose: true });
		const spec = buildChart(table, plan)!;
		const full = "UNSUPPORTED MEMORY LAYOUT";
		expect(renderChartSvg(spec)).toContain(`>${full}</text>`);
		const svg = renderChartSvg(spec, { width: 366 });
		const note = [...svg.matchAll(/<text ([^>]*)>(UNSUPPORTED[^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
			.at(0);
		expect(note).toBeDefined();
		const advances: Record<string, number> = {
			U: 0.74,
			N: 0.75,
			S: 0.64,
			P: 0.61,
			O: 0.79,
			R: 0.7,
			T: 0.62,
			E: 0.64,
			D: 0.78,
			" ": 0.32,
			M: 0.87,
			L: 0.56,
			A: 0.69,
			Y: 0.62,
			"…": 0.7,
		};
		const width = [...note!.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		expect(note!.x + width).toBeLessThanOrEqual(366);
		expect(note!.content).not.toBe(full);
		expect(note!.content.endsWith("…")).toBe(true);
	});

	it("reflows small-multiple panels for a narrow viewport so bars stay proportional", () => {
		const table = analyzeTable(
			["Metric", "Build A", "Build B", "Build C"],
			[
				["Startup latency", "123.45 ± 67.89 ms", "234.56 ± 67.89 ms", "345.67 ± 67.89 ms"],
				["Memory footprint", "123.45 ± 67.89 MiB", "234.56 ± 67.89 MiB", "345.67 ± 67.89 MiB"],
				["Peak RSS", "123.45 ± 67.89 MiB", "234.56 ± 67.89 MiB", "345.67 ± 67.89 MiB"],
				["Disk footprint", "123.45 ± 67.89 MiB", "234.56 ± 67.89 MiB", "345.67 ± 67.89 MiB"],
				["Compile time", "123.45 ± 67.89 ms", "234.56 ± 67.89 ms", "345.67 ± 67.89 ms"],
				["Request p95", "123.45 ± 67.89 ms", "234.56 ± 67.89 ms", "345.67 ± 67.89 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan).toMatchObject({ kind: "multiples", transpose: true });
		const spec = buildChart(table, plan)!;
		const svg = renderChartSvg(spec, { width: 366 });
		expect(svg).toContain('viewBox="0 0 366 ');
		expect(svg).not.toMatch(/NaN|Infinity|undefined/);
		const bars = [
			...svg.matchAll(/<rect x="([\d.-]+)" y="[\d.]+" width="([\d.]+)" height="10"[^>]*fill="var\(--c\d\)"/g),
		].map(([, x, width]) => ({ x: Number(x), width: Number(width) }));
		expect(bars).toHaveLength(18);
		const values = [123.45, 234.56, 345.67];
		for (let panel = 0; panel < 6; panel++) {
			const group = bars.slice(panel * 3, panel * 3 + 3);
			expect(group.every(bar => bar.width > 2.5)).toBe(true);
			const ratios = group.map((bar, at) => bar.width / values[at]!);
			expect(Math.max(...ratios) / Math.min(...ratios)).toBeLessThan(1.01);
		}

		const crowded = {
			...spec,
			series: spec.series.map(entry => ({
				...entry,
				points: entry.points.map(point =>
					point ? { ...point, text: `${"1".repeat(40)} ± ${"2".repeat(40)} ms` } : null,
				),
			})),
		};
		expect(() => renderChartSvg(crowded, { width: 320 })).toThrow(RangeError);
	});

	it("rejects a bar-grid viewport that cannot fit its bars, figures and row labels", () => {
		const table = analyzeTable(
			["Implementation", "Startup", "Memory", "Compile", "Peak", "Requests", "Disk"],
			Array.from({ length: 14 }, (_, at) => [
				`A very long implementation name for row ${at} that fills the label column`,
				`${100 + at} ms`,
				`${200 + at} MiB`,
				`${300 + at} ms`,
				`${400 + at} MiB`,
				`${500 + at} ms`,
				`${600 + at} MiB`,
			]),
		);
		const plan = planChart(table)!;
		expect(plan).toMatchObject({ kind: "multiples", transpose: false });
		const spec = buildChart(table, plan)!;
		expect(spec.series).toHaveLength(6);
		expect(spec.categories).toHaveLength(14);
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
		expect(() => renderChartSvg(spec, { width: 382 })).toThrow(RangeError);
		expect(() => renderChartSvg(spec, { width: 411 })).toThrow(RangeError);
		const svg = renderChartSvg(spec);
		expect(svg).toContain('viewBox="0 0 720 ');
		expect(svg).not.toMatch(/NaN|Infinity|undefined/);
		expect(outside(svg)).toEqual([]);
		const rowLabels = labels(svg).filter(label => label.size === 13 && !label.bold);
		expect(rowLabels).toHaveLength(14);
		expect(rowLabels.every(label => label.content.length > 0)).toBe(true);
		expect(new Set(rowLabels.map(label => label.content)).size).toBe(14);
	});

	it("fits bar-grid missing-value notes inside their measured columns", () => {
		const table = analyzeTable(
			["Implementation", "Startup", "Memory", "Compile", "Peak", "Requests", "Disk"],
			Array.from({ length: 14 }, (_, at) => [
				`A very long implementation name for row ${at} that fills the label column`,
				`${100 + at} ms`,
				`${200 + at} MiB`,
				`${300 + at} ms`,
				`${400 + at} MiB`,
				`${500 + at} ms`,
				`${600 + at} MiB`,
			]),
		);
		const plan = planChart(table)!;
		const base = buildChart(table, plan)!;
		const spec = {
			...base,
			series: base.series.map((entry, index) =>
				index === 2
					? {
							...entry,
							points: entry.points.map((point, row) => (row === 0 ? null : point)),
							notes: entry.notes.map((note, row) => (row === 0 ? "UNSUPPORTED" : note)),
						}
					: entry,
			),
		};
		expect(() => renderChartSvg(spec, { width: 411 })).toThrow(RangeError);
		const svg = renderChartSvg(spec);
		const note = [...svg.matchAll(/<text ([^>]*)>(U[^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
			.at(0);
		expect(note).toBeDefined();
		const width = [...note!.content].reduce((sum, char) => sum + (char === "…" ? 0.7 : 0.64), 0) * 11;
		expect(note!.content).not.toBe("UNSUPPORTED");
		expect(note!.content.endsWith("…")).toBe(true);
		expect(note!.x + width).toBeLessThanOrEqual(720 - 12 + 0.2);
	});

	it("thins histogram bin labels to fit narrow bin spacing", () => {
		const table = analyzeTable(
			["Latency", "Requests"],
			Array.from({ length: 24 }, (_, at) => [`${at * 5}–${at * 5 + 4}`, String(at === 0 ? 1234 : 100 + at * 10)]),
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("histogram");
		const svg = renderChartSvg(buildChart(table, plan)!, { width: 320 });
		expect(svg).toContain('viewBox="0 0 320 ');
		const labels = [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ attrs: attrs!, content: content! }))
			.filter(
				({ attrs, content }) =>
					attrs.includes('text-anchor="middle"') && attrs.includes('font-size="11"') && /…|–/.test(content),
			)
			.map(({ attrs, content }) => ({ x: Number(/x="([\d.]+)"/.exec(attrs)![1]), content }));
		expect(labels.length).toBeLessThan(24);
		expect(labels.length).toBeGreaterThan(0);
		for (const [at, label] of labels.entries()) {
			if (at === 0) continue;
			const previous = labels[at - 1]!;
			const width = (text: string) =>
				[...text].reduce((sum, char) => sum + (char === "…" || char === "–" ? 1 : 0.64), 0) * 11;
			expect(label.x - previous.x).toBeGreaterThanOrEqual(
				(width(label.content) + width(previous.content)) / 2 - 0.01,
			);
		}
	});

	it("fits a long histogram axis title inside a narrow viewport", () => {
		const header = "End-to-end request latency across successful production requests (ms)";
		const table = analyzeTable(
			[header, "Requests"],
			Array.from({ length: 24 }, (_, at) => [`${at * 5}–${at * 5 + 4}`, String(100 + at * 10)]),
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("histogram");
		const spec = buildChart(table, plan)!;
		expect(spec.axis).toBe(header);
		const svg = renderChartSvg(spec, { width: 320 });
		const title = [...svg.matchAll(/<text ([^>]*)>(End-to-end[^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
			.at(0);
		expect(title).toBeDefined();
		const advances: Record<string, number> = {
			E: 0.58,
			n: 0.64,
			d: 0.64,
			"-": 0.37,
			t: 0.4,
			o: 0.62,
			e: 0.62,
			r: 0.42,
			q: 0.64,
			u: 0.64,
			s: 0.53,
			a: 0.62,
			l: 0.28,
			c: 0.55,
			y: 0.6,
			g: 0.64,
			h: 0.64,
			p: 0.64,
			m: 0.98,
			i: 0.28,
			f: 0.36,
			" ": 0.32,
			"(": 0.4,
			")": 0.4,
			"…": 0.7,
		};
		const width = [...title!.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		expect(title!.x - width / 2).toBeGreaterThanOrEqual(0);
		expect(title!.x + width / 2).toBeLessThanOrEqual(320);
		expect(title!.content.endsWith("…")).toBe(true);
	});

	it("skips histogram figures that cannot fit between adjacent distribution columns", () => {
		const patterns = [
			[1, 2, 3],
			[2, 3, 1],
			[3, 1, 2],
		];
		const table = analyzeTable(
			["Bucket", "Dist A", "Dist B", "Dist C"],
			Array.from({ length: 24 }, (_, at) => [
				`${at * 5}–${at * 5 + 4}`,
				...patterns.map(pattern => String(pattern[at % 3])),
			]),
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("histogram");
		const spec = buildChart(table, plan)!;
		const figures = (svg: string) =>
			[...svg.matchAll(/<text ([^>]*)>([1-3])<\/text>/g)].filter(
				([, attrs]) => attrs!.includes('font-size="10"') && attrs!.includes('text-anchor="middle"'),
			);
		expect(figures(renderChartSvg(spec))).toHaveLength(72);
		expect(figures(renderChartSvg(spec, { width: 320 }))).toHaveLength(0);
	});

	it("keeps Sankey node names and totals inside a narrow viewport", () => {
		const table = analyzeTable(
			["From", "To", "Jobs"],
			[
				["Queued", "Waiting", "33333333 jobs"],
				["Queued", "Running", "1000000 jobs"],
				["Queued", "Retrying", "2000000 jobs"],
				["Retrying", "Running", "3000000 jobs"],
				["Running", "Done", "4000000 jobs"],
				["Retrying", "Done", "5000000 jobs"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("sankey");
		const svg = renderChartSvg(buildChart(table, plan)!, { width: 320 });
		expect(svg).toContain('viewBox="0 0 320 ');
		expect(svg).not.toMatch(/NaN|Infinity|undefined/);
		const labels = [
			...svg.matchAll(
				/<text x="([\d.]+)" y="[\d.]+" fill="var\(--fg\)"(?: text-anchor="(start|end)")?>(?:([^<]*)(?:<tspan font-weight="600">([^<]*)<\/tspan>)?<\/text>)/g,
			),
		].map(([, x, anchor, name, total]) => ({ x: Number(x), anchor, name: name ?? "", total: total ?? "" }));
		for (const { x, anchor, name, total } of labels) {
			const nameWidth =
				[...name].reduce((sum, char) => sum + (char === "…" ? 1 : char === " " ? 0.32 : 0.64), 0) * 13;
			const totalWidth =
				[...total].reduce((sum, char) => sum + (char === "…" ? 1 : char === "," ? 0.32 : 0.64), 0) * 13 * 1.25;
			if (anchor?.includes("end")) expect(x - nameWidth - totalWidth).toBeGreaterThanOrEqual(0);
			else expect(x + nameWidth + totalWidth).toBeLessThanOrEqual(320);
		}
	});

	it("thins scatter axis labels to their measured spacing at a narrow viewport", () => {
		const table = analyzeTable(
			["Model", "Cost", "Throughput"],
			[
				["Alpha", "$3500", "1200 req/s"],
				["Beta", "$4500", "1300 req/s"],
				["Gamma", "$6000", "1500 req/s"],
				["Delta", "$7500", "1700 req/s"],
				["Epsilon", "$8500", "1900 req/s"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("scatter");
		const spec = buildChart(table, plan)!;
		const axisLabels = (svg: string) =>
			[...svg.matchAll(/<text ([^>]*)>(\$[\d,]+)<\/text>/g)]
				.filter(([, attrs]) => attrs!.includes('text-anchor="middle"'))
				.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }));
		const defaultLabels = axisLabels(renderChartSvg(spec));
		expect(defaultLabels).toHaveLength(7);
		const narrowLabels = axisLabels(renderChartSvg(spec, { width: 320 }));
		expect(narrowLabels.length).toBeLessThan(defaultLabels.length);
		const width = (content: string) => [...content].reduce((sum, char) => sum + (char === "," ? 0.32 : 0.64), 0) * 11;
		for (const [at, label] of narrowLabels.entries()) {
			const next = narrowLabels[at + 1];
			if (next)
				expect(next.x - label.x).toBeGreaterThanOrEqual((width(label.content) + width(next.content)) / 2 - 0.01);
		}
	});

	it("keeps distinguishing endings in share-chart legend labels", () => {
		const names = [1, 2, 3, 4].map(pool => `PRODUCTION SUCCESSFUL REQUESTS FOR WORKER POOL 0${pool}`);
		const table = analyzeTable(
			["Category", "Count"],
			[...names.map((name, at) => [name, String((at + 1) * 100_000)]), ["Total", "1,000,000"]],
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		const wide = renderChartSvg(spec);
		for (const name of names) expect(wide).toContain(`>${name}</text>`);
		const svg = renderChartSvg(spec, { width: 320 });
		const labels = [...svg.matchAll(/<text ([^>]*)>(PRODUCTION[^<]*)<\/text>/g)].map(([, attrs, content]) => ({
			x: Number(/x="([\d.]+)"/.exec(attrs!)![1]),
			content: content!,
		}));
		expect(labels).toHaveLength(4);
		expect(new Set(labels.map(label => label.content)).size).toBe(4);
		for (const [at, label] of labels.entries()) {
			const width = [...label.content].reduce((sum, char) => sum + (char === "…" ? 1 : 0.64), 0) * 13;
			expect(label.x + width).toBeLessThanOrEqual(320);
			expect(label.content.endsWith(`0${at + 1}`)).toBe(true);
		}
	});

	it("aligns status-matrix headings with their dots on caller-supplied heatmaps", () => {
		const services = Array.from({ length: 6 }, (_, row) => `A very long service name for worker ${row}`);
		const table = analyzeTable(
			["Service", ...Array.from({ length: 8 }, (_, at) => `M${at + 1}`)],
			services.map((service, row) => [
				service,
				...Array.from({ length: 8 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const plan = planChart(table)!;
		const base = buildChart(table, plan)!;
		const spec = {
			...base,
			matrix: [
				{ name: "Layout", statuses: services.map((_, row) => (row % 2 === 0 ? "good" : "bad")) },
				{ name: "ABI", statuses: services.map((_, row) => (row % 2 === 0 ? "bad" : "good")) },
			],
		};
		expect(() => renderChartSvg(spec, { width: 400 })).toThrow(RangeError);
		for (const width of [411, 720]) {
			const svg = renderChartSvg(spec, { width });
			const headings = [...svg.matchAll(/<text ([^>]*)>(Layout|ABI)<\/text>/g)].map(([, attrs, content]) => ({
				x: Number(/x="([\d.]+)"/.exec(attrs!)![1]),
				content: content!,
			}));
			const dots = [
				...svg.matchAll(/<circle cx="([\d.]+)" cy="[\d.]+" r="4.5" fill="var\(--(?:success|error)\)"/g),
			].map(([, cx]) => Number(cx));
			expect(dots.length).toBeGreaterThanOrEqual(2);
			expect(Math.abs(headings.find(heading => heading.content === "Layout")!.x - dots[0]!)).toBeLessThan(0.2);
			expect(Math.abs(headings.find(heading => heading.content === "ABI")!.x - dots[services.length]!)).toBeLessThan(
				0.2,
			);
		}
	});

	it("allows intentionally nameless total bands in grouped stacked charts", () => {
		const table = analyzeTable(
			["Service", "Setup", "Work", "Cleanup", "Total"],
			[
				["Production Alpha", "100 ms", "300 ms", "200 ms", "600 ms"],
				["Production Bravo", "150 ms", "400 ms", "250 ms", "800 ms"],
				["Staging Alpha", "120 ms", "350 ms", "230 ms", "700 ms"],
				["Staging Bravo", "180 ms", "450 ms", "270 ms", "900 ms"],
				["Other", "20000 ms", "25000 ms", "15000 ms", "60000 ms"],
			],
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		expect(spec.groups?.some(group => group.name === "")).toBe(true);
		for (const width of [720, 1300, 5000]) {
			const svg = renderChartSvg(spec, { width });
			expect(svg).toContain("Production");
			expect(svg).toContain("Other");
		}
	});

	it("rejects a diverging viewport that drops one row's identifier", () => {
		const table = analyzeTable(
			["Scenario", "Status", "Change"],
			[
				["Alpha", "ok", "-100"],
				["Bravo", "FAIL", "-50"],
				["Charlie", "ok", "-20"],
				["Delta", "FAIL", "30"],
			],
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
		for (const width of [366, 720]) {
			const svg = renderChartSvg(spec, { width });
			for (const name of ["Alpha", "Bravo", "Charlie", "Delta"]) expect(svg).toContain(`>${name}</text>`);
		}
	});

	it("bounds share legend labels when the name budget is narrower than a middle clip", () => {
		const names = ["Alpha worker pool", "Bravo worker pool", "Charlie worker pool", "Delta worker pool"];
		const table = analyzeTable(
			["Category", "Count"],
			names.map((name, at) => [name, String((at + 1) * 100)]),
		);
		const plan = planChart(table)!;
		const base = buildChart(table, plan)!;
		const spec = {
			...base,
			series: base.series.map(entry => ({
				...entry,
				points: entry.points.map(point =>
					point ? { ...point, text: "1,234,567,890,123,456,789,012,345" } : point,
				),
			})),
		};
		const wide = renderChartSvg(spec);
		for (const name of names) expect(wide).toContain(`>${name}</text>`);
		const svg = renderChartSvg(spec, { width: 320 });
		const labels = [...svg.matchAll(/<text x="28" y="[\d.]+" fill="var\(--fg\)">([^<]*)<\/text>/g)].map(
			([, content]) => content!,
		);
		expect(labels).toHaveLength(4);
		for (const label of labels) {
			expect(label.endsWith("…")).toBe(true);
			expect(label.length).toBeLessThanOrEqual(3);
		}
	});

	it("preserves distinguishing suffixes in fitted heatmap row labels", () => {
		const services = [1, 2, 3, 4, 5, 6].map(pool => `production-worker-pool-0${pool}`);
		const table = analyzeTable(
			["Service", "M1", "M2", "M3", "M4"],
			services.map((service, row) => [
				service,
				...Array.from({ length: 4 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		const wide = renderChartSvg(spec);
		for (const service of services) expect(wide).toContain(`>${service}</text>`);
		const svg = renderChartSvg(spec, { width: 320 });
		const labels = [...svg.matchAll(/<text ([^>]*)>(prod[^<]*)<\/text>/g)].map(([, attrs, content]) => ({
			x: Number(/x="([\d.]+)"/.exec(attrs!)![1]),
			content: content!,
		}));
		expect(labels).toHaveLength(6);
		expect(new Set(labels.map(label => label.content)).size).toBe(6);
		for (const [at, label] of labels.entries()) {
			const width = [...label.content].reduce((sum, char) => sum + (char === "…" ? 1 : 0.64), 0) * 13;
			expect(label.x + width).toBeLessThanOrEqual(320);
			expect(label.content.endsWith(`0${at + 1}`)).toBe(true);
		}
	});

	it("bounds middle-fitting work for long common-prefix heatmap rows", () => {
		const prefix = "x".repeat(5_000);
		const services = Array.from({ length: 14 }, (_, row) => `${prefix}-pool-${String(row + 1).padStart(2, "0")}`);
		const table = analyzeTable(
			["Service", "M1", "M2", "M3", "M4"],
			services.map((service, row) => [
				service,
				...Array.from({ length: 4 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		const started = performance.now();
		const svg = renderChartSvg(spec);
		expect(performance.now() - started).toBeLessThan(250);
		const labels = [...svg.matchAll(/<text [^>]*>(x+[^<]*)<\/text>/g)].map(([, content]) => content!);
		expect(labels).toHaveLength(14);
		expect(new Set(labels).size).toBe(14);
		for (const [at, label] of labels.entries())
			expect(label.endsWith(`-${String(at + 1).padStart(2, "0")}`)).toBe(true);
	});

	it("keeps disambiguated heatmap labels clear of the status matrix rail", () => {
		const services = [1, 2, 3, 4, 5, 6].map(pool => `production-worker-pool-0${pool}`);
		const table = analyzeTable(
			["Service", ...Array.from({ length: 8 }, (_, at) => `M${at + 1}`)],
			services.map((service, row) => [
				service,
				...Array.from({ length: 8 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const plan = planChart(table)!;
		const base = buildChart(table, plan)!;
		const spec = {
			...base,
			matrix: [
				{ name: "Layout", statuses: services.map((_, row) => (row % 2 === 0 ? "good" : "bad")) },
				{ name: "ABI", statuses: services.map((_, row) => (row % 2 === 0 ? "bad" : "good")) },
			],
		};
		const wide = renderChartSvg(spec);
		for (const service of services) expect(wide).toContain(`>${service}</text>`);
		const svg = renderChartSvg(spec, { width: 400 });
		const firstDot = Number(/<circle cx="([\d.]+)" cy="[\d.]+" r="4.5" fill="var\(--success\)"/.exec(svg)![1]);
		const labels = [...svg.matchAll(/<text x="12" y="([\d.]+)" fill="var\(--fg\)">([^<]*)<\/text>/g)]
			.map(([, y, content]) => ({ y: Number(y), content: content! }))
			.filter(label => label.y > 15);
		expect(labels).toHaveLength(6);
		for (const label of labels) {
			const width =
				[...label.content].reduce((sum, char) => sum + (char === "…" ? 1 : char === "-" ? 0.37 : 0.64), 0) * 13;
			expect(12 + width).toBeLessThanOrEqual(firstDot - 4.5 + 0.2);
		}
	});

	it("disambiguates wrapped heatmap row labels that clip identically", () => {
		const services = Array.from(
			{ length: 6 },
			(_, row) => `West coast database service diagnostics for worker pool 0${row + 1}`,
		);
		const table = analyzeTable(
			["Service", "M1", "M2", "M3", "M4"],
			services.map((service, row) => [
				service,
				...Array.from({ length: 4 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		const wide = renderChartSvg(spec);
		const wideLines = [...wide.matchAll(/<text x="12" y="([\d.]+)" fill="var\(--fg\)"[^>]*>([^<]*)<\/text>/g)]
			.map(([, y, content]) => ({ y: Number(y), content: content! }))
			.filter(label => label.y > 15);
		expect(wideLines).toHaveLength(12);
		for (let at = 0; at < services.length; at++) {
			expect(wideLines[at * 2]!.content).toBe("West coast database service");
			expect(wideLines[at * 2 + 1]!.content).toBe(`diagnostics for worker pool 0${at + 1}`);
		}
		const svg = renderChartSvg(spec, { width: 320 });
		const firstCell = Number(/<rect x="([\d.]+)"[^>]*fill="var\(--c1\)"/.exec(svg)![1]);
		const labels = [...svg.matchAll(/<text x="12" y="([\d.]+)" fill="var\(--fg\)"[^>]*>([^<]*)<\/text>/g)]
			.map(([, y, content]) => ({ y: Number(y), content: content! }))
			.filter(label => label.y > 15);
		expect(labels).toHaveLength(6);
		expect(new Set(labels.map(label => label.content)).size).toBe(6);
		for (const [at, label] of labels.entries()) {
			const width = [...label.content].reduce((sum, char) => sum + (char === "…" ? 1 : 0.64), 0) * 13;
			expect(12 + width).toBeLessThanOrEqual(firstCell + 0.2);
			expect(label.content.endsWith(`0${at + 1}`)).toBe(true);
		}
	});

	it("fits stacked missing-value notes to the remaining viewport", () => {
		const services = Array.from({ length: 5 }, (_, row) => `A very long service name for stacked worker ${row}`);
		const table = analyzeTable(
			["Service", "Setup", "Work", "Cleanup", "Total"],
			[
				["100000 ms", "200000 ms", "300000 ms", "600000 ms"],
				["150000 ms", "250000 ms", "400000 ms", "800000 ms"],
				["120000 ms", "300000 ms", "280000 ms", "700000 ms"],
				["180000 ms", "320000 ms", "500000 ms", "1000000 ms"],
				["140000 ms", "260000 ms", "320000 ms", "720000 ms"],
			].map((values, row) => [services[row]!, ...values]),
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("stacked");
		const base = buildChart(table, plan)!;
		const full = "UNSUPPORTED MEMORY LAYOUT ON THIS PLATFORM";
		const spec = {
			...base,
			whole: base.whole
				? { ...base.whole, points: base.whole.points.map((point, row) => (row === 2 ? null : point)) }
				: undefined,
			series: base.series.map((entry, index) => ({
				...entry,
				points: entry.points.map((point, row) => (row === 2 ? null : point)),
				notes: entry.notes.map((note, row) => (row === 2 && index === 0 ? full : note)),
			})),
		};
		expect(renderChartSvg(spec)).toContain(`>${full}</text>`);
		const svg = renderChartSvg(spec, { width: 320 });
		const note = /<text ([^>]*)>(UNSUPPORTED[^<]*)<\/text>/.exec(svg);
		expect(note).not.toBeNull();
		const x = Number(/x="([\d.]+)"/.exec(note![1]!)![1]);
		const content = note![2]!;
		const advances: Record<string, number> = {
			U: 0.74,
			N: 0.75,
			S: 0.64,
			P: 0.61,
			O: 0.79,
			R: 0.7,
			T: 0.62,
			E: 0.64,
			D: 0.78,
			" ": 0.32,
			M: 0.87,
			L: 0.56,
			A: 0.69,
			Y: 0.62,
			H: 0.76,
			I: 0.3,
			F: 0.58,
			C: 0.7,
			"…": 1,
		};
		const width = [...content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		expect(content).not.toBe(full);
		expect(content.endsWith("…")).toBe(true);
		expect(x + width).toBeLessThanOrEqual(320 - 12 + 0.2);
	});

	it("disambiguates narrowed value-chart row labels that clip identically", () => {
		const services = Array.from({ length: 6 }, (_, row) => `Production worker pool 0${row + 1}`);
		const table = analyzeTable(
			["Service", "Latency"],
			services.map((service, row) => [service, `${(row + 1) * 100} ms`]),
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("bar");
		const spec = buildChart(table, plan)!;
		const wide = renderChartSvg(spec);
		for (const service of services) expect(wide).toContain(`>${service}</text>`);
		const svg = renderChartSvg(spec, { width: 366 });
		const firstBar = Number(/<rect x="([\d.]+)"[^>]*fill="var\(--c1\)"/.exec(svg)![1]);
		const labels = [...svg.matchAll(/<text x="([\d.]+)" y="([\d.]+)" fill="var\(--fg\)"[^>]*>([^<]*)<\/text>/g)]
			.map(([, x, y, content]) => ({ x: Number(x), y: Number(y), content: content! }))
			.filter(label => label.y > 15);
		expect(labels).toHaveLength(6);
		expect(new Set(labels.map(label => label.content)).size).toBe(6);
		const advances: Record<string, number> = { P: 0.69, r: 0.41, o: 0.64, d: 0.78, " ": 0.32, "…": 1 };
		for (const [at, label] of labels.entries()) {
			const width = [...label.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 13;
			expect(label.x + width).toBeLessThan(firstBar - 10 + 0.5);
			expect(label.content.endsWith(`0${at + 1}`)).toBe(true);
		}

		const middleNames = ["alpha", "beta"].flatMap((pool, group) =>
			[1, 2, 3].map(index => `Production worker pool ${pool} 0${group * 3 + index}`),
		);
		const colliding = analyzeTable(
			["Service", "Latency"],
			middleNames.map((name, row) => [name, `${99_999_990 + row}.99 ms`]),
		);
		const collidingSpec = buildChart(colliding, planChart(colliding)!)!;
		expect(() => renderChartSvg(collidingSpec, { width: 366 })).toThrow(RangeError);
	});

	it("rejects grid rows whose middle-fitted labels still collide", () => {
		const services = ["alpha", "beta"].flatMap(pool =>
			[1, 2, 3].map(index => `West coast database ${pool} 0${index} workers runtime diagnostics`),
		);
		const table = analyzeTable(
			["Service", "M1", "M2", "M3", "M4"],
			services.map((service, row) => [
				service,
				...Array.from({ length: 4 }, (_, at) => String(100 + row * 10 + at)),
			]),
		);
		const spec = buildChart(table, planChart(table)!)!;
		const wide = renderChartSvg(spec);
		for (let at = 0; at < services.length; at++)
			expect(wide).toContain(`>West coast database ${at < 3 ? "alpha" : "beta"} 0${(at % 3) + 1}</text>`);
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
	});

	it("disambiguates matrix value-chart labels before the matrix early return", () => {
		const services = Array.from({ length: 6 }, (_, row) => `Production worker pool 0${row + 1}`);
		const table = analyzeTable(
			["Service", "Layout", "ABI", "Latency"],
			services.map((service, row) => [
				service,
				row % 2 === 0 ? "ok" : "FAIL",
				row % 2 === 0 ? "FAIL" : "ok",
				`${(row + 1) * 100} ms`,
			]),
		);
		const spec = buildChart(table, planChart(table)!)!;
		expect(spec.matrix).toHaveLength(2);
		expect(() => renderChartSvg(spec, { width: 400 })).toThrow(RangeError);
		const narrow = renderChartSvg(spec, { width: 440 });
		const labels = [...narrow.matchAll(/<text x="12" y="([\d.]+)" fill="var\(--fg\)"[^>]*>([^<]*)<\/text>/g)]
			.map(([, y, content]) => ({ y: Number(y), content: content! }))
			.filter(label => label.y > 15);
		expect(labels).toHaveLength(6);
		expect(new Set(labels.map(label => label.content)).size).toBe(6);
		for (const [at, label] of labels.entries()) expect(label.content.endsWith(`0${at + 1}`)).toBe(true);
		const wide = renderChartSvg(spec);
		for (const service of services) expect(wide).toContain(`>${service}</text>`);
	});

	it("fits dot-chart missing-value notes to the viewport", () => {
		const services = Array.from({ length: 5 }, (_, row) => `A very long service name for dot worker ${row}`);
		const table = analyzeTable(
			["Service", "M1", "M2", "M3"],
			services.map((service, row) => [service, `${100 + row * 10} ms`, `${20 + row * 2} ms`, `${5 + row} ms`]),
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("dots");
		const base = buildChart(table, plan)!;
		const full = "UNSUPPORTED MEMORY LAYOUT ON THIS PLATFORM";
		const spec = {
			...base,
			series: base.series.map((entry, index) => ({
				...entry,
				points: entry.points.map((point, row) => (row === 2 ? null : point)),
				notes: entry.notes.map((note, row) => (row === 2 && index === 0 ? full : note)),
			})),
		};
		expect(renderChartSvg(spec)).toContain(`>${full}</text>`);
		const svg = renderChartSvg(spec, { width: 320 });
		const note = /<text ([^>]*)>(UNSUPPORTED[^<]*)<\/text>/.exec(svg);
		expect(note).not.toBeNull();
		const x = Number(/x="([\d.]+)"/.exec(note![1]!)![1]);
		const content = note![2]!;
		const advances: Record<string, number> = {
			U: 0.74,
			N: 0.75,
			S: 0.64,
			P: 0.61,
			O: 0.79,
			R: 0.7,
			T: 0.62,
			E: 0.64,
			D: 0.78,
			" ": 0.32,
			M: 0.87,
			L: 0.56,
			A: 0.69,
			Y: 0.62,
			H: 0.76,
			I: 0.3,
			F: 0.58,
			C: 0.7,
			"…": 1,
		};
		const width = [...content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		expect(content).not.toBe(full);
		expect(content.endsWith("…")).toBe(true);
		expect(x + width).toBeLessThanOrEqual(320 - 12 + 0.2);
	});

	it("rejects a grid viewport whose emphasized row name collapses to an ellipsis", () => {
		const services = ["東京", "B", "C", "D", "E", "F"];
		const table = analyzeTable(
			["Service", ...Array.from({ length: 8 }, (_, at) => `M${at + 1}`)],
			services.map((service, row) => [
				service,
				...Array.from({ length: 8 }, (_, at) => (row === 0 ? `**${100 + at}**` : String(100 + row * 10 + at))),
			]),
		);
		const spec = buildChart(table, planChart(table)!)!;
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
		for (const width of [323, 720]) {
			const svg = renderChartSvg(spec, { width });
			expect(svg).toContain(">東京</text>");
		}
	});

	it("rejects a value-chart viewport whose fitted label is blank after trimming", () => {
		const services = ["Alpha pool 01 VM", "Alpha pool 02 VM", "B", "C", "D", "E"];
		const table = analyzeTable(
			["Service", "Requests"],
			services.map((service, row) => [service, String((row + 1) * 100_000)]),
		);
		const spec = buildChart(table, planChart(table)!)!;
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
		const narrow = renderChartSvg(spec, { width: 366 });
		expect(narrow).toContain(">Alpha pool</text>");
		expect(narrow).toContain(">01 VM</text>");
		expect(narrow).toContain(">02 VM</text>");
		const wide = renderChartSvg(spec);
		expect(wide).toContain(">Alpha pool 01 VM</text>");
		expect(wide).toContain(">Alpha pool 02 VM</text>");
	});

	it("defers value-row collision rejection until the final label fit", () => {
		const names = ["alpha", "beta", "gamma"].map(
			pool =>
				`Production request processing service running the standard memory allocator ${pool} workers runtime diagnostics`,
		);
		const table = analyzeTable(
			["Scenario", "Change"],
			[...names.map((name, index) => [name, `${(index + 1) * 100 + 50}`]), ["Control", "-100"]],
		);
		const spec = buildChart(table, planChart(table)!)!;
		const svg = renderChartSvg(spec);
		for (const pool of ["alpha", "beta", "gamma"]) expect(svg).toContain(pool);
	});

	it("keeps Sankey source suffixes distinguishable at narrow widths", () => {
		const table = analyzeTable(
			["From", "To", "Jobs"],
			[
				["Queued pool 01", "Running", "1000000 jobs"],
				["Queued pool 02", "Running", "3000000 jobs"],
				["Queued pool 03", "Running", "2000000 jobs"],
				["Queued pool 01", "Done", "5000000 jobs"],
				["Queued pool 02", "Done", "4000000 jobs"],
				["Queued pool 03", "Done", "7000000 jobs"],
				["Running", "Done", "6000000 jobs"],
			],
		);
		const spec = buildChart(table, planChart(table)!)!;
		const wide = renderChartSvg(spec);
		for (const name of ["Queued pool 01", "Queued pool 02", "Queued pool 03"]) expect(wide).toContain(name);
		const svg = renderChartSvg(spec, { width: 320 });
		const names = [...svg.matchAll(/<text ([^>]*)>(.*?)<\/text>/g)]
			.map(([, attrs, content]) => ({ attrs: attrs!, content: content! }))
			.filter(({ attrs }) => attrs.includes('text-anchor="end"'))
			.map(({ content }) => content);
		const sources = names
			.filter(content => content.includes("Q"))
			.map(content => content.replace(/<tspan[^>]*>.*?<\/tspan>/g, "").trim());
		expect(sources.length).toBeGreaterThanOrEqual(3);
		expect(new Set(sources).size).toBe(sources.length);
		for (const content of ["Q … 1", "Q … 2", "Q … 3"]) expect(sources).toContain(content);
	});

	it("keeps fitted group headings distinguishable at narrow widths", () => {
		const groups = ["Production worker pool 01", "Production worker pool 02"];
		const table = analyzeTable(
			["Category", "Process", "Latency"],
			groups.flatMap((group, groupIndex) =>
				["A", "B", "C"].map((member, row) => [group, member, `${100 + (groupIndex * 3 + row) * 100} ms`]),
			),
		);
		const plan = planChart(table)!;
		const spec = buildChart(table, plan)!;
		const wide = renderChartSvg(spec);
		for (const group of groups) expect(wide).toContain(`>${group}</text>`);
		const svg = renderChartSvg(spec, { width: 366 });
		const firstMember = Number(/<text x="([\d.]+)" y="[\d.]+" fill="var\(--fg\)"[^>]*>[ABC]<\/text>/.exec(svg)![1]);
		const heads = [
			...svg.matchAll(/<text x="12" y="[\d.]+" fill="var\(--fg\)" font-weight="600"[^>]*>([^<]*)<\/text>/g),
		].map(([, content]) => content!);
		expect(heads).toHaveLength(2);
		expect(new Set(heads).size).toBe(2);
		const advances: Record<string, number> = { P: 0.61, r: 0.41, " ": 0.32, "…": 1 };
		for (const [at, head] of heads.entries()) {
			const width = [...head].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 13 * 1.25;
			expect(12 + width).toBeLessThanOrEqual(firstMember - 10 + 0.5);
			expect(head.endsWith(`${at + 1}`)).toBe(true);
		}

		const coasts = [
			"Production Linux servers on the west coast using the standard memory allocator",
			"Production Linux servers on the east coast using the standard memory allocator",
		];
		const coastTable = analyzeTable(
			["Category", "Process", "Latency"],
			coasts.flatMap((group, groupIndex) =>
				["A", "B", "C"].map((member, row) => [group, member, `${100 + (groupIndex * 3 + row) * 100} ms`]),
			),
		);
		const coastSvg = renderChartSvg(buildChart(coastTable, planChart(coastTable)!)!);
		const coastHeads = [
			...coastSvg.matchAll(
				/<text x="12" y="[\d.]+" fill="var\(--fg\)" [^>]*font-weight="600"[^>]*>([^<]*)<\/text>/g,
			),
		].map(([, content]) => content!);
		expect(coastHeads).toHaveLength(4);
		expect([coastHeads.slice(0, 2).join(" "), coastHeads.slice(2).join(" ")]).toEqual(coasts);

		const twinNames = ["Production pool alpha 01", "Production pool beta 01"];
		const twins = analyzeTable(
			["Category", "Process", "Latency"],
			twinNames.flatMap((group, groupIndex) =>
				["A", "B", "C"].map((member, row) => [group, member, `${99_999_990 + groupIndex * 3 + row}.99 ms`]),
			),
		);
		const twinSpec = buildChart(twins, planChart(twins)!)!;
		for (const width of [366, 392]) expect(() => renderChartSvg(twinSpec, { width })).toThrow(RangeError);
	});

	it("aligns status-matrix headings with their dots on caller-supplied stacked charts", () => {
		const services = Array.from({ length: 4 }, (_, row) => `A very long service name for stacked worker ${row}`);
		const table = analyzeTable(
			["Service", "Setup", "Work", "Cleanup", "Total"],
			[
				["100000 ms", "200000 ms", "300000 ms", "600000 ms"],
				["150000 ms", "250000 ms", "400000 ms", "800000 ms"],
				["120000 ms", "300000 ms", "280000 ms", "700000 ms"],
				["180000 ms", "320000 ms", "500000 ms", "1000000 ms"],
			].map((values, row) => [services[row]!, ...values]),
		);
		const plan = planChart(table)!;
		const base = buildChart(table, plan)!;
		const spec = {
			...base,
			matrix: [
				{ name: "Layout", statuses: services.map((_, row) => (row % 2 === 0 ? "good" : "bad")) },
				{ name: "ABI", statuses: services.map((_, row) => (row % 2 === 0 ? "bad" : "good")) },
			],
		};
		for (const width of [320, 720]) {
			const svg = renderChartSvg(spec, { width });
			const headings = [...svg.matchAll(/<text ([^>]*)>(Layout|ABI)<\/text>/g)].map(([, attrs, content]) => ({
				x: Number(/x="([\d.]+)"/.exec(attrs!)![1]),
				content: content!,
			}));
			const dots = [
				...svg.matchAll(/<circle cx="([\d.]+)" cy="[\d.]+" r="4.5" fill="var\(--(?:success|error)\)"/g),
			].map(([, cx]) => Number(cx));
			expect(dots.length).toBeGreaterThanOrEqual(2);
			expect(Math.abs(headings.find(heading => heading.content === "Layout")!.x - dots[0]!)).toBeLessThan(0.2);
			expect(Math.abs(headings.find(heading => heading.content === "ABI")!.x - dots[services.length]!)).toBeLessThan(
				0.2,
			);
		}
	});

	it("fits an interior line peak callout to the narrow plot", () => {
		const table = analyzeTable(
			["Date", "Buffer retained", "Heap retained"],
			[
				["2026-01-01", "100 MiB", "110 MiB"],
				["2026-01-02", "120 MiB", "120 MiB"],
				["2026-01-03", "22,000.00 ± 100.00 MiB", "130 MiB"],
				["2026-01-04", "140 MiB", "140 MiB"],
				["2026-01-05", "160 MiB", "150 MiB"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("line");
		const spec = buildChart(table, plan)!;
		const full = "peak 22,000.00 ± 100.00 MiB";
		expect(renderChartSvg(spec)).toContain(`>${full}</text>`);
		const svg = renderChartSvg(spec, { width: 366 });
		const callout = [...svg.matchAll(/<text ([^>]*)>(peak [^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
			.at(0);
		expect(callout).toBeDefined();
		const advances: Record<string, number> = {
			" ": 0.32,
			p: 0.64,
			e: 0.62,
			a: 0.64,
			k: 0.6,
			",": 0.32,
			".": 0.32,
			"±": 0.7,
			M: 0.87,
			i: 0.28,
			B: 0.69,
			"…": 0.7,
		};
		const width = [...callout!.content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11 * 1.25;
		expect(callout!.x - width / 2).toBeGreaterThanOrEqual(0);
		expect(callout!.x + width / 2).toBeLessThanOrEqual(366);
		expect(callout!.content).not.toBe(full);
		expect(callout!.content.endsWith("…")).toBe(true);
	});

	it("fits Sankey headings to their anchor separation", () => {
		const table = analyzeTable(
			["From", "To", "Jobs"],
			[
				["Queued", "Waiting", "33333333 jobs"],
				["Queued", "Running", "1000000 jobs"],
				["Queued", "Retrying", "2000000 jobs"],
				["Retrying", "Running", "3000000 jobs"],
				["Running", "Done", "4000000 jobs"],
				["Retrying", "Done", "5000000 jobs"],
			],
		);
		const plan = planChart(table)!;
		const base = buildChart(table, plan)!;
		const spec = {
			...base,
			sankey: { ...base.sankey!, sourceName: "Originating service", targetName: "Destination service" },
		};
		expect(renderChartSvg(spec)).toContain(">Originating service</text>");
		expect(renderChartSvg(spec)).toContain(">Destination service</text>");
		const advances: Record<string, number> = {
			O: 0.79,
			D: 0.78,
			r: 0.42,
			i: 0.28,
			g: 0.64,
			n: 0.64,
			a: 0.62,
			t: 0.4,
			s: 0.53,
			e: 0.62,
			v: 0.6,
			c: 0.55,
			o: 0.62,
			" ": 0.32,
			"…": 0.7,
		};
		const width = (content: string) => [...content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		for (const viewport of [320, 366]) {
			const svg = renderChartSvg(spec, { width: viewport });
			const headings = [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)]
				.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }))
				.filter(({ content }) => content.startsWith("Orig") || content.startsWith("Dest"));
			expect(headings).toHaveLength(2);
			const [source, target] = headings;
			expect(source!.x + width(source!.content) / 2).toBeLessThan(target!.x - width(target!.content) / 2);
		}
	});

	it("rejects a line viewport whose tick and end-label gutters leave no plot", () => {
		const table = analyzeTable(
			["Date", "Buffer retained", "Heap retained"],
			[
				["2026-01-01", "-950.00 ± 10.00 MiB", "-960.00 ± 10.00 MiB"],
				["2026-01-02", "-960.00 ± 10.00 MiB", "-970.00 ± 10.00 MiB"],
				["2026-01-03", "-970.00 ± 10.00 MiB", "-980.00 ± 10.00 MiB"],
				["2026-01-04", "-980.00 ± 10.00 MiB", "-990.00 ± 10.00 MiB"],
				["2026-01-05", "-1000.00 ± 10.00 MiB", "-995.00 ± 10.00 MiB"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("line");
		const spec = buildChart(table, plan)!;
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
		const svg = renderChartSvg(spec, { width: 402 });
		expect(svg).toContain('viewBox="0 0 402 ');
		expect(svg).not.toMatch(/NaN|Infinity|undefined/);
		expect(outside(svg)).toEqual([]);
	});

	it("fits slope stage headings to the available stage spacing", () => {
		const table = analyzeTable(
			["Model", "Baseline", "Iteration 1", "Iteration 2", "Iteration 3"],
			[
				["Alpha", "10 ms", "8 ms", "6 ms", "4 ms"],
				["Beta", "12 ms", "11 ms", "9 ms", "7 ms"],
				["Gamma", "14 ms", "13 ms", "12 ms", "11 ms"],
				["Delta", "15 ms", "16 ms", "17 ms", "18 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("slope");
		const spec = buildChart(table, plan)!;
		const svg = renderChartSvg(spec, { width: 366 });
		expect(svg).toContain('viewBox="0 0 366 ');
		expect(svg).not.toMatch(/NaN|Infinity|undefined/);
		expect(outside(svg)).toEqual([]);
		const headings = [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ attrs: attrs!, content: content! }))
			.filter(({ attrs }) => attrs.includes('text-anchor="middle"') && attrs.includes('font-size="11"'))
			.map(({ attrs, content }) => ({ x: Number(/x="([\d.]+)"/.exec(attrs)![1]), content }));
		const advances: Record<string, number> = {
			B: 0.69,
			a: 0.64,
			s: 0.4,
			e: 0.36,
			l: 0.98,
			i: 0.28,
			n: 0.62,
			I: 0.3,
			t: 0.64,
			r: 0.53,
			o: 0.64,
			"…": 1,
		};
		const width = (text: string) => [...text].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 11;
		for (const [at, heading] of headings.entries()) {
			if (at === 0) continue;
			const previous = headings[at - 1]!;
			expect(heading.x - previous.x).toBeGreaterThanOrEqual(
				(width(heading.content) + width(previous.content)) / 2 - 0.01,
			);
		}
	});

	it("fits intermediate slope figures to the available stage spacing", () => {
		const table = analyzeTable(
			["Model", "Baseline", "Iteration 1", "Iteration 2", "Iteration 3"],
			[
				["Alpha", "9 ms", "8.00 ± 1.00 ms", "8.00 ± 1.00 ms", "7 ms"],
				["Beta", "12 ms", "11 ms", "9 ms", "7 ms"],
				["Gamma", "14 ms", "13 ms", "12 ms", "11 ms"],
				["Delta", "15 ms", "16 ms", "17 ms", "18 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("slope");
		const spec = buildChart(table, plan)!;
		const full = "8.00 ± 1.00 ms";
		expect([...renderChartSvg(spec).matchAll(new RegExp(`>${full}</text>`, "g"))]).toHaveLength(2);
		const svg = renderChartSvg(spec, { width: 366 });
		const figures = [...svg.matchAll(/<text ([^>]*)>(8[^<]*)<\/text>/g)]
			.filter(([, attrs]) => attrs!.includes('font-size="10"') && attrs!.includes('text-anchor="middle"'))
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs!)![1]), content: content! }));
		expect(figures).toHaveLength(2);
		const advances: Record<string, number> = { " ": 0.32, ".": 0.32, "±": 0.7, m: 0.98, s: 0.4, "…": 0.7 };
		const width = (content: string) => [...content].reduce((sum, char) => sum + (advances[char] ?? 0.64), 0) * 10;
		const gap = figures[1]!.x - figures[0]!.x;
		expect(gap).toBeGreaterThanOrEqual((width(figures[0]!.content) + width(figures[1]!.content)) / 2 - 0.01);
		for (const figure of figures) expect(figure.content.endsWith("…")).toBe(true);
	});

	it("thins timeline tick labels to fit the remaining plot width", () => {
		const table = analyzeTable(
			["Phase", "Duration"],
			[
				["Setup", "90 ms"],
				["Work", "180 ms"],
				["Cleanup", "270 ms"],
				["Verify", "360 ms"],
				["Total", "900.00 ± 100.00 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("timeline");
		const spec = buildChart(table, plan)!;
		const ticks = (width: number) =>
			[...renderChartSvg(spec, { width }).matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)]
				.map(([, attrs, content]) => ({ attrs: attrs!, content: content! }))
				.filter(({ attrs, content }) => attrs.includes('font-size="11"') && /^\d[\d,.]*ms$/.test(content))
				.map(({ attrs, content }) => ({ x: Number(/x="([\d.]+)"/.exec(attrs)![1]), content }));
		const narrow = ticks(320);
		expect(narrow.length).toBeLessThan(5);
		expect(narrow.length).toBeGreaterThan(0);
		for (const [at, tick] of narrow.entries()) {
			if (at === 0) continue;
			const previous = narrow[at - 1]!;
			const width = (text: string) =>
				[...text].reduce((sum, char) => sum + (char === "m" ? 0.99 : char === "s" ? 0.64 : 0.64), 0) * 11;
			expect(tick.x - previous.x).toBeGreaterThanOrEqual((width(tick.content) + width(previous.content)) / 2 - 0.01);
		}
		expect(ticks(720)).toHaveLength(5);
	});

	it("accounts for the timeline's start-anchored first tick when thinning labels", () => {
		const table = analyzeTable(
			["Phase", "Start", "Duration"],
			[
				["A", "-400 ms", "20 ms"],
				["B", "-380 ms", "80 ms"],
				["C", "-300 ms", "200 ms"],
				["D", "-100 ms", "90 ms"],
				["E", "-10 ms", "110 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("timeline");
		const spec = buildChart(table, plan)!;
		const ticks = (width: number) =>
			[...renderChartSvg(spec, { width }).matchAll(/<text ([^>]*)>(-?\d+ms)<\/text>/g)]
				.map(([, attrs, content]) => ({ attrs: attrs!, content: content! }))
				.filter(({ attrs }) => attrs.includes('font-size="11"'))
				.map(({ attrs, content }) => {
					const x = Number(/x="([\d.]+)"/.exec(attrs)![1]);
					const width =
						[...content].reduce((sum, char) => sum + (char === "m" ? 0.99 : char === "-" ? 0.37 : 0.64), 0) * 11;
					const anchored = attrs.includes('text-anchor="start"');
					return { left: anchored ? x : x - width / 2, right: anchored ? x + width : x + width / 2 };
				});
		const narrow = ticks(320);
		expect(narrow.length).toBeGreaterThan(0);
		for (const [at, tick] of narrow.entries()) {
			if (at === 0) continue;
			expect(tick.left).toBeGreaterThanOrEqual(narrow[at - 1]!.right + 4);
		}
		expect(ticks(720)).toHaveLength(7);
	});

	it("rejects a timeline viewport whose total rail leaves no plot", () => {
		const table = analyzeTable(
			["Phase", "Duration"],
			[
				["Setup", "1h"],
				["Work", "2h"],
				["Cleanup", "3h"],
				["Verify", "4h"],
				["Total", "36,000,000,000,000 ± 1,000,000,000,000 ns"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("timeline");
		const spec = buildChart(table, plan)!;
		expect(() => renderChartSvg(spec, { width: 320 })).toThrow(RangeError);
		const svg = renderChartSvg(spec, { width: 720 });
		expect(svg).toContain('viewBox="0 0 720 ');
		expect(svg).not.toMatch(/NaN|Infinity|undefined/);
	});

	it("keeps slope endpoint headings inside a wide viewport", () => {
		const table = analyzeTable(
			["Model", "Baseline measured using the standard implementation", "Iteration 1", "Iteration 2"],
			[
				["Alpha", "10 ms", "8 ms", "6 ms"],
				["Beta", "12 ms", "11 ms", "9 ms"],
				["Gamma", "14 ms", "13 ms", "12 ms"],
				["Delta", "15 ms", "16 ms", "17 ms"],
			],
		);
		const plan = planChart(table)!;
		expect(plan.kind).toBe("slope");
		const svg = renderChartSvg(buildChart(table, plan)!, { width: 1300 });
		expect(svg).toContain('viewBox="0 0 1300 ');
		const first = [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)]
			.map(([, attrs, content]) => ({ x: Number(/x="([\d.]+)"/.exec(attrs)![1]), content: content! }))
			.find(({ content }) => content.startsWith("Baseline"));
		expect(first).toBeDefined();
		const estimatedWidth = first!.content.length * 0.5 * 11;
		expect(first!.x - estimatedWidth / 2).toBeGreaterThanOrEqual(0);
	});
});

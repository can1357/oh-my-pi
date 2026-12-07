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

describe("chart header key", () => {
	it("wraps an untitled chart's over-wide legend inside the viewport, telling clashing names apart", () => {
		const table = analyzeTable(
			["Target & path", "Cold connect p50", "Echo p50", "RTT", "Throughput"],
			[
				["xeon.internal · v3 punched direct (by ID, LAN)", "413 ms", "0.86 ms", "2.3 ms", "848.8 Mbit/s"],
				["xeon.internal · raw udp:192.168.1.69:18376", "4.7 ms", "0.51 ms", "1.2 ms", "840.6 Mbit/s"],
				[
					"can.internal · v3 punched direct (by ID, closed UDP 18376)",
					"456.6 ms",
					"61.3 ms",
					"63.9 ms",
					"32.5 Mbit/s",
				],
				["can.internal · v3 punched direct (run 2)", "455.7 ms", "59.2 ms", "60.4 ms", "31.2 Mbit/s"],
				[
					"can.internal · forced relay (--direct none, my.omp.sh)",
					"494.7 ms",
					"72.4 ms",
					"73.1 ms",
					"102.5 Mbit/s",
				],
				["can.internal · raw udp:65.109.116.51:18376", "timed out", "—", "—", "blocked by firewall"],
			],
		);
		const spec = buildChart(table, planChart(table)!)!;
		expect(spec.title).toBeUndefined();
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

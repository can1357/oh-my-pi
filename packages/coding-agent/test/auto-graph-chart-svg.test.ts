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
});

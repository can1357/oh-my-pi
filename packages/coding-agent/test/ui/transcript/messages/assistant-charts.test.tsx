/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Charts follow chartable tables in Tern and graphics-capable terminals.
 * A table still being written is not charted.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createRoot, isSettled, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import {
	chartFence,
	lookupTableChart,
	setTableCharts,
	splitTableCharts,
} from "../../../../src/session/transcript/table-chart";
import { Transcript } from "../../../../src/ui/shell/transcript";
import * as figure from "../../../../src/ui/transcript/figures/svg";
import { AssistantMessageBlock } from "../../../../src/ui/transcript/messages/assistant-message";
import { createAssistantMessage } from "../../../helpers/agent-session-setup";
import { nativeShell } from "../../../helpers/native-shell";
import { KITTY } from "./harness";
import "../../../../src/ui/styles/messages";
import { buildChart, type ChartPlan, planChart } from "../../../../src/auto-graph/chart-plan";
import { analyzeTable } from "../../../../src/auto-graph/table-data";
import { TextChart, textChartProps } from "../../../../src/ui/transcript/figures/table-chart";

const TABLE =
	"| Model | Latency (ms) |\n| --- | --- |\n| alpha | 120 |\n| beta | 340 |\n| gamma | 95 |\n| delta | 610 |\n| epsilon | 220 |\n";
const REPLY = `Latencies:\n\n${TABLE}\nDelta is the slowest.\n\n\`\`\`ts\nif (x) {\n\treturn 1;\n}\n\`\`\``;

/** A reference before the charted table whose definition comes after it. */
const REFERENCED = `See [details][d].\n\n${TABLE}\nMore.\n\n[d]: https://example.com/x\n`;

afterEach(() => setTableCharts("off"));

describe("table charts", () => {
	test("a table worth charting ends its run of prose and is followed by its chart", () => {
		setTableCharts("always");
		const segments = splitTableCharts(REPLY, false);
		expect(segments.map(segment => segment.kind)).toEqual(["markdown", "chart", "markdown"]);
		const chart = segments[1]!;
		const svg = chart.kind === "chart" ? lookupTableChart(chart.table) : null;
		expect(typeof svg === "string" && svg.startsWith("<svg ")).toBe(true);
		expect(chartFence("<svg/>")).toBe("```svg\n<svg/>\n```");
	});

	test("a table still being written, or with nothing to plot, stays in its prose; so does every table when off", () => {
		setTableCharts("always");
		expect(splitTableCharts(`Latencies:\n\n${TABLE}`, true).map(segment => segment.kind)).toEqual(["markdown"]);
		expect(
			splitTableCharts("| name | note |\n| --- | --- |\n| a | x |\n| b | y |\n", false).map(segment => segment.kind),
		).toEqual(["markdown"]);
		setTableCharts("off");
		expect(splitTableCharts(REPLY, false)).toEqual([{ kind: "markdown", text: REPLY }]);
	});
});

describe("a reply's table charts in Tern", () => {
	async function show(text: string, options: { tableCharts: boolean; transient?: boolean }) {
		const ui = await nativeShell();
		const message = signal<AssistantMessage | undefined>(createAssistantMessage(text));
		ui.shell.transcript.append(() => (
			<AssistantMessageBlock
				model={{
					message,
					transient: options.transient === true,
					finalized: options.transient !== true,
					tableCharts: options.tableCharts,
					now: () => 0,
				}}
			/>
		));
		const prose = (slot: string): string => String(ui.node("md", slot).p.text);
		return { ui, message, prose };
	}

	test("sends the prose up to the table, the chart as an svg figure, then the rest", async () => {
		setTableCharts("always");
		const { ui, prose } = await show(REPLY, { tableCharts: true });
		await using _ = ui;
		expect(prose("t0")).toBe(`Latencies:\n\n${TABLE.trimEnd()}`);
		expect(prose("t0.1")).toStartWith("```svg\n<svg ");
		expect(prose("t0.1")).toEndWith("</svg>\n```");
		// The lexed prose after the chart has its tabs expanded.
		expect(prose("t0.2")).toBe("Delta is the slowest.\n\n```ts\nif (x) {\n    return 1;\n}\n```");
	});

	test("sends the reply as written when charts are off or the view shows none", async () => {
		setTableCharts("off");
		const off = await show(REPLY, { tableCharts: true });
		{
			await using _ = off.ui;
			expect(off.prose("t0")).toBe(REPLY);
		}
		setTableCharts("always");
		const hidden = await show(REPLY, { tableCharts: false });
		await using _ = hidden.ui;
		expect(hidden.prose("t0")).toBe(REPLY);
	});

	test("while a table streams, its finished rows are sent and the row being written is held", async () => {
		setTableCharts("always");
		const partial = "Latencies:\n\n| Model | Latency (ms) |\n| --- | --- |\n| alpha | 120 |\n| beta |";
		const { ui, prose } = await show(partial, { tableCharts: true, transient: true });
		await using _ = ui;
		expect(prose("t0")).toBe("Latencies:\n\n| Model | Latency (ms) |\n| --- | --- |\n| alpha | 120 |");
	});

	test("prose before a chart carries the reference definitions written after it", async () => {
		setTableCharts("always");
		const { ui, prose } = await show(REFERENCED, { tableCharts: true });
		await using _ = ui;
		expect(prose("t0")).toStartWith("[d]: https://example.com/x\n\nSee [details][d].");
	});
});

type ImageProtocol = NonNullable<TerminalCapabilities["images"]>;

function terminalReply(
	protocol: ImageProtocol,
	{ live = false, text = REPLY, figureRows }: { live?: boolean; text?: string; figureRows?: number } = {},
) {
	const capabilities = () => ({ ...KITTY, images: protocol });
	const images = new TerminalImages({ capabilities });
	const theme = loadThemeSync("dark");
	const env = staticEnvironment(theme, { images: driverImages(images, capabilities) });
	const transcript = new Transcript();
	const finalized = signal(!live);
	const figureCell = signal<typeof figure.DEFAULT_FIGURE_CELL | undefined>(figure.DEFAULT_FIGURE_CELL);
	const block = transcript.append(() => (
		<AssistantMessageBlock
			model={{
				message: createAssistantMessage(text),
				finalized,
				transient: live,
				tableCharts: true,
				figureCell,
				figureRows,
			}}
		/>
	));
	return { block, finalized, figureCell, images, paint: () => paintNode(env, block.node, 80), transcript };
}

const protocols: [ImageProtocol, RegExp][] = [
	["kitty", /\x1b_Ga=p/],
	["iterm", /\x1b\]1337;File=/],
	["sixel", /\x1bP[\d;]*q/],
];

test.each(protocols)("paints a table's chart before following prose on %s", async (protocol, draw) => {
	setTableCharts("always");
	const { block, images, paint, transcript } = terminalReply(protocol);
	try {
		transcript.settle(block);
		await figure.figureWorkSettled();
		paint();
		await images.whenEncoded();
		const output = paint().rows.join("\n");
		const tableEnd = output.indexOf("epsilon");
		const image = output.search(draw);
		expect(tableEnd).toBeGreaterThanOrEqual(0);
		expect(image).toBeGreaterThan(tableEnd);
		expect(output.indexOf("Delta is the slowest.")).toBeGreaterThan(image);
	} finally {
		transcript.clear();
	}
});

test.each(["viewport is too short", "rasterization fails"])("keeps table spacing when %s", async reason => {
	setTableCharts("always");
	const fail = reason === "rasterization fails";
	const raster = fail
		? spyOn(figure, "rasterizeFigure").mockRejectedValueOnce(new Error("rasterization failed"))
		: undefined;
	const { block, paint, transcript } = terminalReply("kitty", { figureRows: fail ? undefined : 2 });
	try {
		transcript.settle(block);
		await figure.figureWorkSettled();
		const rows = paint().rows;
		expect(rows.join("\n")).not.toContain("\x1b_Ga=p");
		expect(rows.map(row => stripEscapes(row).trim()).join("\n")).toMatch(/└[─┴]+┘\n\nDelta is the slowest\./);
	} finally {
		transcript.clear();
		raster?.mockRestore();
	}
});

test("terminal prose before a chart resolves a reference defined after it", async () => {
	setTableCharts("always");
	const { block, paint, transcript } = terminalReply("kitty", { text: REFERENCED });
	try {
		transcript.settle(block);
		await figure.figureWorkSettled();
		const output = stripEscapes(paint().rows.join("\n"));
		expect(output).toContain("See details");
		expect(output).not.toContain("[details][d]");
	} finally {
		transcript.clear();
	}
});

test("keeps prose after a waiting smart chart out of terminal scrollback", async () => {
	const judge = Promise.withResolvers<void>();
	setTableCharts("smart", request => judge.promise.then(() => request.guess));
	const { block, finalized, figureCell, paint, transcript } = terminalReply("kitty", { live: true });
	try {
		const before = paint();
		expect(before.rows.join("\n")).toContain("Delta is the slowest.");
		expect(before.rows.slice(0, before.stable ?? 0).join("\n")).not.toContain("Delta is the slowest.");
		finalized.set(true);
		transcript.settle(block);
		expect(isSettled(block.node)).toBe(false);

		const chart = splitTableCharts(REPLY, false).find(segment => segment.kind === "chart")!;
		judge.resolve();
		await lookupTableChart(chart.table);
		paint();
		await figure.figureWorkSettled();
		expect(isSettled(block.node)).toBe(true);
		expect(paint().rows.join("\n")).toMatch(/epsilon[\s\S]*\x1b_Ga=p[\s\S]*Delta is the slowest/);

		figureCell.set(undefined);
		const plain = paint().rows.join("\n");
		expect(plain).toMatch(/epsilon[\s\S]*Delta is the slowest/);
		expect(plain).not.toMatch(/\x1b_Ga=p|<svg/);
	} finally {
		judge.resolve();
		transcript.clear();
	}
});

test("a terminal without images draws a table's chart in text cells before following prose", async () => {
	setTableCharts("always");
	const { figureCell, paint, transcript } = terminalReply("kitty");
	try {
		figureCell.set(undefined);
		const output = stripEscapes(paint().rows.join("\n"));
		expect(output).toMatch(/epsilon[\s\S]*alpha +█+ 120[\s\S]*Delta is the slowest/);
		expect(output).not.toMatch(/<svg/);
	} finally {
		transcript.clear();
	}
});

test("a text chart leaves out measures of unlike units and signed moves it cannot scale", () => {
	const theme = loadThemeSync("dark");
	const textChart = (header: string[], rows: string[][]) => {
		const table = analyzeTable(header, rows);
		return textChartProps(buildChart(table, planChart(table)!)!, theme);
	};
	expect(
		textChart(
			["Model", "Latency (ms)", "Cost ($)", "Accuracy (%)"],
			[
				["A", "120", "3.0", "82"],
				["B", "340", "15.0", "91"],
				["C", "80", "0.5", "74"],
			],
		),
	).toBeUndefined();
	expect(
		textChart(
			["Service", "Δ p99 (ms)"],
			[
				["api", "-40"],
				["web", "25"],
				["auth", "-12"],
				["jobs", "60"],
				["mail", "-5"],
			],
		),
	).toBeUndefined();
});

test("a text chart keeps what the table measures: zeros, numeric spacing, intervals and shares", () => {
	const theme = loadThemeSync("dark");
	const textChart = (header: string[], rows: string[][], change: Partial<ChartPlan> = {}) => {
		const table = analyzeTable(header, rows);
		return textChartProps(buildChart(table, { ...planChart(table)!, ...change })!, theme);
	};
	// A measured zero stays on a linear axis instead of turning into a gap on a log one.
	const requests = textChart(
		["Month", "Requests"],
		[
			["Jan 2026", "0"],
			["Feb 2026", "1"],
			["Mar 2026", "1000"],
			["Apr 2026", "10"],
			["May 2026", "20"],
		],
	);
	expect(requests).toMatchObject({ kind: "line", yLog: false });
	// Numeric x keeps its spacing (1, 2, 10, 50 threads), not one step per row.
	expect(
		textChart(
			["Threads", "Throughput (ops/s)"],
			[
				["1", "100"],
				["2", "190"],
				["10", "800"],
				["50", "2100"],
			],
		),
	).toMatchObject({ kind: "line", xValues: [1, 2, 10, 50] });
	// `a–b` intervals and shares of each bar's own total have no text form.
	const latency = [
		["alpha", "100–150"],
		["beta", "80–120"],
		["gamma", "200–260"],
	];
	expect(textChart(["Model", "Latency (ms)"], latency, { kind: "range" })).toBeUndefined();
	// Nor do a scatter's, on either axis.
	const tradeoff = (latencies: string[], accuracies: string[]) =>
		textChart(
			["Model", "Latency", "Accuracy"],
			["A", "B", "C"].map((model, at) => [model, latencies[at]!, accuracies[at]!]),
			{ kind: "scatter", series: [1, 2] },
		);
	expect(tradeoff(["100 ms", "80 ms", "200 ms"], ["82%", "91%", "74%"])).toMatchObject({ kind: "scatter" });
	expect(tradeoff(["100–150 ms", "80–120 ms", "200–260 ms"], ["82%", "91%", "74%"])).toBeUndefined();
	expect(tradeoff(["100 ms", "80 ms", "200 ms"], ["80–84%", "90–92%", "70–78%"])).toBeUndefined();
	// Nor do the steps of a line.
	const threads = (steps: string[]) =>
		textChart(
			["Threads", "Latency"],
			steps.map((step, at) => [step, ["12.5 ms", "18.2 ms", "35.1 ms", "90.4 ms"][at]!]),
		);
	expect(threads(["1", "10", "50", "100"])).toMatchObject({ kind: "line", xValues: [1, 10, 50, 100] });
	expect(threads(["1–9", "10–49", "50–99", "100–500"])).toBeUndefined();
	const outcomes = [
		["api", "40", "8", "2"],
		["web", "12", "30", "8"],
		["jobs", "5", "5", "40"],
	];
	expect(
		textChart(["Suite", "Passed", "Failed", "Skipped"], outcomes, { kind: "stacked", normalize: true }),
	).toBeUndefined();
});

test("prose after a table whose chart has no text form stays a paragraph apart", async () => {
	setTableCharts("always");
	// Two conditions on one metric chart as a `stat`, which text cells do not draw.
	const stat = "| Mode | Peak RSS |\n| --- | --- |\n| Collect (old) | 4.5 GiB |\n| Stream (new) | 105 MiB |\n";
	const { figureCell, paint, transcript } = terminalReply("kitty", { text: `Memory:\n\n${stat}\nAfter the table.` });
	try {
		figureCell.set(undefined);
		const output = stripEscapes(paint().rows.join("\n"));
		expect(output).toMatch(/└[─┴]+┘ *\n *\n *After the table\./);
	} finally {
		transcript.clear();
	}
});

test("a text chart leaves out a stack whose stated total its parts do not fill", () => {
	const table = analyzeTable(
		["Model", "Cached", "Output", "Total"],
		[
			["a", "20", "10", "100"],
			["b", "30", "20", "50"],
			["c", "40", "30", "70"],
			["d", "50", "40", "90"],
		],
	);
	const spec = buildChart(table, { ...planChart(table)!, kind: "stacked" })!;
	expect(spec.whole).toBeDefined();
	expect(textChartProps(spec, loadThemeSync("dark"))).toBeUndefined();
});

test("a text chart keeps a byte or factor measure's unit", () => {
	const unit = (header: string, values: string[]) => {
		const months = ["Jan 2026", "Feb 2026", "Mar 2026", "Apr 2026"];
		const table = analyzeTable(
			["Month", header],
			months.map((month, at) => [month, values[at]!]),
		);
		return textChartProps(buildChart(table, planChart(table)!)!, loadThemeSync("dark"));
	};
	expect(unit("Peak RSS", ["1 MiB", "2 MiB", "4 MiB", "8 MiB"])).toMatchObject({ kind: "line", unit: "iB" });
	expect(unit("Speedup", ["1×", "2×", "4×", "8×"])).toMatchObject({ kind: "line", unit: "×" });
});

test("a text chart's byte figures match the sizes the table wrote", () => {
	const painted = (header: string[], rows: string[][], change?: Pick<ChartPlan, "kind">) => {
		const table = analyzeTable(header, rows);
		const props = textChartProps(
			buildChart(table, { ...planChart(table)!, ...change } as ChartPlan)!,
			loadThemeSync("dark"),
		)!;
		return createRoot(dispose => {
			try {
				return stripEscapes(
					paintNode(staticEnvironment(loadThemeSync("dark")), (<chart {...props} />) as UiNode, 60).rows.join(
						"\n",
					),
				);
			} finally {
				dispose();
			}
		});
	};
	const months = ["Jan 2026", "Feb 2026", "Mar 2026", "Apr 2026"];
	const topTick = (sizes: string[]) =>
		/(\S+) ┤/.exec(
			painted(
				["Month", "Peak RSS"],
				months.map((month, at) => [month, sizes[at]!]),
			),
		)?.[1];
	expect(topTick(["1 MB", "2 MB", "4 MB", "8 MB"])).toBe("8.0MB");
	expect(topTick(["1 TB", "2 TB", "4 TB", "8 TB"])).toBe("8000.0GB");
	expect(topTick(["1 MiB", "2 MiB", "4 MiB", "8 MiB"])).toBe("8.0MB");
	// `du -h` magnitudes count powers of 1024.
	expect(topTick(["1M", "2M", "4M", "8M"])).toBe("8.0MB");
	// A `+` between the figure and its unit marks a lower bound.
	expect(topTick(["1+ GiB", "2+ GiB", "4+ GiB", "8+ GiB"])).toBe("8.0GB");
	expect(topTick(["1+ GB", "2+ GB", "4+ GB", "8+ GB"])).toBe("8.0GB");
	// The figure's own unit counts, not the one of its error.
	expect(topTick(["1 GB ± 1 MiB", "2 GB ± 1 MiB", "4 GB ± 2 MiB", "8 GB ± 3 MiB"])).toBe("8.0GB");
	expect(topTick(["1 GB ± 1M", "2 GB ± 1M", "4 GB ± 2M", "8 GB ± 3M"])).toBe("8.0GB");
	expect(topTick(["1 GiB ± 1 MB", "2 GiB ± 1 MB", "4 GiB ± 2 MB", "8 GiB ± 3 MB"])).toBe("8.0GB");
	expect(topTick(["~1,024 KiB", "~2,048 KiB", "~4,096 KiB", "~8,192 KiB"])).toBe("8.0MB");
	const stack = painted(
		["Service", "Heap", "Disk"],
		[
			["api", "4 MB", "4 MB"],
			["web", "2 MB", "5 MB"],
			["db", "4 MB", "2 MB"],
			["cache", "1 MB", "3 MB"],
		],
		{ kind: "stacked" },
	);
	expect(stack).toMatch(/api .* 8\.0MB/);
});

/**
 * The reply text a terminal without images shows at `width` for `header` and `rows`, charted with `change` over the
 * local plan.
 */
function paintedText(header: string[], rows: string[][], change: Partial<ChartPlan> = {}, width = 60): string {
	const table = analyzeTable(header, rows);
	const spec = buildChart(table, { ...planChart(table)!, ...change })!;
	return createRoot(dispose => {
		try {
			const node = (<col>{<TextChart spec={spec} />}</col>) as UiNode;
			return stripEscapes(paintNode(staticEnvironment(loadThemeSync("dark")), node, width).rows.join("\n"));
		} finally {
			dispose();
		}
	});
}

test("a text chart labels durations in the unit the table's figures read in", () => {
	const hours = paintedText(
		["Month", "Build time"],
		[
			["Jan 2026", "2 h"],
			["Feb 2026", "3 h"],
			["Mar 2026", "5 h"],
			["Apr 2026", "4 h"],
			["May 2026", "8 h"],
		],
	);
	expect([...hours.matchAll(/(\S+ \S+) ┤/g)].map(match => match[1])).toEqual(["8 h", "4 h", "0 h"]);
	const stages = paintedText(
		["Service", "Build", "Test", "Deploy"],
		[
			["api", "10 min", "20 min", "5 min"],
			["web", "5 min", "10 min", "5 min"],
			["db", "10 min", "15 min", "5 min"],
		],
		{ kind: "stacked", series: [1, 2, 3] },
	);
	expect(stages).toMatch(/api .* 35 min/);
});

test("a text chart keeps the chart's title and total row", () => {
	const chart = paintedText(
		["Service", "Requests"],
		[
			["api", "120"],
			["web", "340"],
			["db", "95"],
			["cache", "610"],
			["Total", "1165"],
		],
		{ title: "cache takes\nhalf\x1b[2J" },
	);
	expect(chart).toMatch(/^cache takes half\n[\s\S]*cache +█+ 610[\s\S]*\nTotal: 1165$/);
});

test("a text chart shows the status word of a row that holds no value", () => {
	const tools = [
		["a", "10"],
		["b", "TIMEOUT"],
		["c", "30"],
		["d", "44"],
		["e", "21"],
	];
	expect(paintedText(["Tool", "Time (s)"], tools)).toMatch(/^b +TIMEOUT$/m);
	// Points have no row of their own: their notes follow the plot.
	const scatter = (cost: string, accuracy: string) =>
		paintedText(
			["Model", "Cost ($)", "Accuracy (%)"],
			[
				["alpha", "1", "70"],
				["beta", cost, accuracy],
				["gamma", "4", "85"],
				["delta", "8", "91"],
				["epsilon", "16", "93"],
			],
			{ kind: "scatter", series: [1, 2] },
		)
			.split("\n")
			.at(-1);
	// Either measure can lack the value, so a word names its own unless both hold it.
	expect(scatter("2", "OOM")).toBe("beta: Accuracy (%) OOM");
	expect(scatter("TIMEOUT", "80")).toBe("beta: Cost ($) TIMEOUT");
	expect(scatter("TIMEOUT", "OOM")).toBe("beta: Cost ($) TIMEOUT · Accuracy (%) OOM");
	expect(scatter("OOM", "OOM")).toBe("beta: OOM");
	const months = tools.map(([, value], at) => [`${["Jan", "Feb", "Mar", "Apr", "May"][at]} 2026`, value!]);
	expect(paintedText(["Month", "Time (s)"], months, { kind: "line" })).toMatch(/Feb 2026: TIMEOUT$/);
});

test("a text chart without room for its plot prints no title, notes or caption", () => {
	const grouped = (width: number) =>
		paintedText(
			["Service", "Reads", "Writes"],
			[
				["api", "120", "80"],
				["web", "340", "95"],
				["db", "95", "60"],
				["cache", "610", "240"],
				["Total", "1165", "475"],
			],
			{ kind: "grouped", series: [1, 2], title: "cache leads" },
			width,
		);
	expect(grouped(40)).toMatch(/^cache leads\n[\s\S]*█[\s\S]*\nTotal: /);
	expect(grouped(10)).toBe("");
	const line = (width: number) =>
		paintedText(
			["Month", "Time (s)"],
			[
				["Jan 2026", "10"],
				["Feb 2026", "TIMEOUT"],
				["Mar 2026", "30"],
				["Apr 2026", "44"],
			],
			{ kind: "line", title: "Time grows" },
			width,
		);
	expect(line(40)).toMatch(/^Time grows\n[\s\S]*┤[\s\S]*\nFeb 2026: TIMEOUT$/);
	expect(line(7)).toBe("");
});

test("a text chart whose values no axis can span prints no title or notes", () => {
	const line = (low: string, high: string) =>
		paintedText(
			["Month", "Drift"],
			[
				["Jan 2026", low],
				["Feb 2026", "OOM"],
				["Mar 2026", high],
				["Apr 2026", "0"],
			],
			{ kind: "line", title: "Drift swings" },
		);
	expect(line("-1e30", "1e30")).toMatch(/^Drift swings\n[\s\S]*┤[\s\S]*\nFeb 2026: OOM$/);
	expect(line("-1e308", "1e308")).toBe("");
});

test("a text line chart names the series a status word stands in unless every series shares it", () => {
	const notes = (...words: string[]) =>
		paintedText(
			["Month", "Alpha (s)", "Beta (s)", "Gamma (s)"],
			[
				["Jan 2026", "10", "12", "14"],
				["Feb 2026", "14", "18", "15"],
				["Mar 2026", ...words],
				["Apr 2026", "30", "25", "19"],
				["May 2026", "33", "29", "24"],
			],
			{ kind: "line", series: [1, 2, 3] },
		)
			.split("\n")
			.at(-1);
	expect(notes("21", "OOM", "17")).toMatch(/^Mar 2026: Beta\b.* OOM$/);
	expect(notes("21", "OOM", "OOM")).toMatch(/^Mar 2026: Beta\b.*, Gamma\b.* OOM$/);
	expect(notes("OOM", "OOM", "OOM")).toBe("Mar 2026: OOM");
	expect(notes("TIMEOUT", "OOM", "17")).toMatch(/^Mar 2026: Alpha\b.* TIMEOUT · Beta\b.* OOM$/);
});

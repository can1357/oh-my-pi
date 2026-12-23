/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";

const theme = loadThemeSync("dark");

test("the chart painter draws a spark series the same way, toned per value", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (
			<chart kind="spark" series={[{ value: 0 }, { value: 5, tone: "error" }, { value: 10 }]} token="accent" />
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		expect(paintNode(env, node, 20).rows).toEqual([
			theme.fg("accent", "▁") + theme.fg("error", "▅") + theme.fg("accent", "█"),
		]);
		dispose();
	});
});

test("the chart painter draws several series in text cells within the width, each with its own marker", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const series = [
			{ label: "North", values: [12, 14, 13, 17] },
			{ label: "South", values: [20, 18, null, 25] },
		];
		const labels = ["Q1 2026", "Q2 2026", "Q3 2026", "Q4 2026"];
		for (const node of [
			<chart kind="line" labels={labels} series={series} unit="$" />,
			<chart kind="bars" labels={labels} series={series} />,
		] as UiNode[]) {
			if (!isUiNode(node)) throw new Error("expected a node");
			for (const width of [24, 60]) {
				const rows = paintNode(env, node, width).rows;
				expect(rows.length).toBeGreaterThan(2);
				for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
			}
			const legend = Bun.stripANSI(paintNode(env, node, 60).rows[0]!);
			expect(legend).toContain("● North");
			expect(legend).toContain("■ South");
		}
		dispose();
	});
});

test("the chart painter fits a scatter's axes to its points instead of from zero", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const points = [
			{ x: 200, y: 88 },
			{ x: 220, y: 90 },
			{ x: 240, y: 93 },
			{ x: 260, y: 95 },
		];
		const node = (<chart kind="scatter" points={points} />) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const marked = paintNode(env, node, 40).rows.filter(row => Bun.stripANSI(row).includes("●"));
		expect(marked.length).toBeGreaterThanOrEqual(3);
		dispose();
	});
});

test("the chart painter draws nothing for values no domain can span, and no bar past the room", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const nodes = [
			<chart kind="line" labels={["a", "b"]} series={[{ label: "x", values: [1e308, -1e308] }]} />,
			<chart
				kind="scatter"
				points={[
					{ x: -1e308, y: 1 },
					{ x: 1e308, y: 2 },
				]}
			/>,
			<chart
				kind="bars"
				labels={["a", "b"]}
				max={1}
				series={[
					{ label: "x", values: [1e9, 2] },
					{ label: "y", values: [1, 2] },
				]}
			/>,
			<chart
				kind="bars"
				stacked
				labels={["a"]}
				max={1}
				series={[
					{ label: "x", values: [1e9] },
					{ label: "y", values: [5] },
				]}
			/>,
		] as UiNode[];
		for (const node of nodes) {
			if (!isUiNode(node)) throw new Error("expected a node");
			for (const row of paintNode(env, node, 40).rows) expect(visibleWidth(row)).toBeLessThanOrEqual(40);
		}
		dispose();
	});
});

test("the chart painter prints table text as plain text, never as terminal commands", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const hostile = "\x1b]0;owned\x07North\x1b[2J\nEast";
		const series = [
			{ label: hostile, values: [3, 4], texts: [hostile, null] },
			{ label: "South", values: [1, 2] },
		];
		for (const node of [
			<chart kind="bars" labels={[hostile, "b"]} unit={hostile} series={series} />,
			<chart kind="line" labels={[hostile, "b"]} unit={hostile} series={series} />,
		] as UiNode[]) {
			if (!isUiNode(node)) throw new Error("expected a node");
			const rows = paintNode(env, node, 60).rows;
			for (const row of rows) {
				expect(row).not.toContain("\x1b]0;");
				expect(row).not.toContain("\x1b[2J");
				expect(row).not.toContain("\n");
			}
			expect(Bun.stripANSI(rows[0]!)).toContain("North East");
		}
		dispose();
	});
});

test("the chart painter keeps a marker on every trace without color, however many points it has", () => {
	createRoot(dispose => {
		const env = staticEnvironment(PLAIN_THEME, { now: 0 });
		const values = (start: number) => Array.from({ length: 40 }, (_, at) => start + at);
		const node = (
			<chart
				kind="line"
				series={[
					{ label: "North", values: values(0) },
					{ label: "South", values: values(100) },
				]}
			/>
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const [, ...plot] = paintNode(env, node, 40).rows;
		expect(plot.join("\n")).toContain("●");
		expect(plot.join("\n")).toContain("■");
		dispose();
	});
});

test("the chart painter places line points at their numeric x", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (
			<chart
				kind="line"
				labels={["1", "2", "3", "100"]}
				xValues={[1, 2, 3, 100]}
				series={[{ label: "t", values: [10, 20, 30, 40] }]}
			/>
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const rows = paintNode(env, node, 44).rows.map(row => [...Bun.stripANSI(row)]);
		const plotStart = rows[0]!.indexOf("┤") + 1;
		const quarter = (44 - plotStart) / 4;
		const marks = rows.flatMap(row => row.flatMap((glyph, at) => (glyph === "●" ? [at - plotStart] : [])));
		// Three of the four points sit in the first quarter (x 1, 2, 3 of 1…100), one at the right end.
		expect(marks.filter(at => at < quarter).length).toBe(3);
		dispose();
	});
});

test("the chart painter aligns its value axis by cells and prints values far below one", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		for (const node of [
			<chart kind="line" unit="字/秒" series={[{ label: "x", values: [1200, 90000, 4500] }]} />,
			<chart kind="line" series={[{ label: "p", values: [1e-120, 2e-120, 3e-120, 4e-120] }]} />,
		] as UiNode[]) {
			if (!isUiNode(node)) throw new Error("expected a node");
			const rows = paintNode(env, node, 40).rows.map(row => Bun.stripANSI(row));
			const rails = rows.filter(row => /[┤│]/.test(row)).map(row => visibleWidth(row.slice(0, row.search(/[┤│]/))));
			expect(new Set(rails).size).toBe(1);
		}
		dispose();
	});
});

test("the chart painter labels a numeric x axis by plotted position and prints byte sizes", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const threads = (
			<chart
				kind="line"
				labels={["50", "10", "2", "1"]}
				xValues={[50, 10, 2, 1]}
				series={[{ label: "ops", values: [2100, 800, 190, 100] }]}
			/>
		) as UiNode;
		const memory = (
			<chart kind="line" unit="iB" series={[{ label: "rss", values: [1048576, 2097152, 4194304, 8388608] }]} />
		) as UiNode;
		if (!isUiNode(threads) || !isUiNode(memory)) throw new Error("expected a node");
		const axis = Bun.stripANSI(paintNode(env, threads, 40).rows.at(-1)!).trim();
		expect(axis.startsWith("1")).toBe(true);
		expect(axis.endsWith("50")).toBe(true);
		expect(Bun.stripANSI(paintNode(env, memory, 40).rows.join("\n"))).toContain("8.0MB");
		dispose();
	});
});

test("the chart painter labels a numeric x axis' ends by points it can place", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const ends = (xs: number[]) => {
			const node = (
				<chart
					kind="line"
					xLog
					labels={xs.map(String)}
					xValues={xs}
					series={[{ label: "ops", values: [100, 190, 800, 2100] }]}
				/>
			) as UiNode;
			if (!isUiNode(node)) throw new Error("expected a node");
			const axis = Bun.stripANSI(paintNode(env, node, 40).rows.at(-1)!)
				.trim()
				.split(/\s+/);
			return [axis[0], axis.at(-1)];
		};
		// A log axis has no place for 0.
		expect(ends([0, 1, 10, 100])).toEqual(["1", "100"]);
		expect(ends([100, 10, 1, 0])).toEqual(["1", "100"]);
		dispose();
	});
});

test("the chart painter leaves out a stacked row that holds none of its parts", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (
			<chart
				kind="bars"
				stacked
				labels={["api", "auth"]}
				series={[
					{ label: "Passed", values: [40, null] },
					{ label: "Failed", values: [2, null] },
					{ label: "Skipped", values: [0, null] },
				]}
			/>
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const rows = paintNode(env, node, 40).rows.map(row => Bun.stripANSI(row));
		expect(rows.some(row => row.startsWith("api"))).toBe(true);
		expect(rows.some(row => row.includes("auth"))).toBe(false);
		dispose();
	});
});

test("the chart painter draws a line of negative values on an axis that reaches zero", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (
			<chart kind="line" labels={["Jan", "Feb", "Mar"]} series={[{ label: "loss", values: [-5, -3, -1] }]} />
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const ticks = paintNode(env, node, 40)
			.rows.map(row => Bun.stripANSI(row))
			.filter(row => row.includes("┤"))
			.map(row => row.slice(0, row.indexOf("┤")).trim());
		expect(ticks[0]).toBe("0");
		expect(ticks.at(-1)).toBe("−5");
		dispose();
	});
});

test("the chart painter draws bars of values far below one at their own lengths", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (
			<chart
				kind="bars"
				labels={["a", "b", "c", "d"]}
				series={[{ label: "p", values: [1e-310, 2e-310, 4e-310, 8e-310] }]}
			/>
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const lengths = paintNode(env, node, 60)
			.rows.map(row => [...Bun.stripANSI(row)].filter(glyph => glyph === "█").length)
			.filter(Boolean);
		expect(lengths).toHaveLength(4);
		expect(lengths[0]).toBeLessThan(lengths[3]!);
		dispose();
	});
});

test("the chart painter places constant huge coordinates and draws no x span past the largest double", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const constant = (
			<chart
				kind="scatter"
				points={[
					{ x: 1e16, y: 1 },
					{ x: 1e16, y: 2 },
				]}
			/>
		) as UiNode;
		const overflowing = (
			<chart
				kind="line"
				labels={["a", "b", "c", "d"]}
				xValues={[-1e308, -1e307, 1e307, 1e308]}
				series={[{ label: "t", values: [1, 2, 3, 4] }]}
			/>
		) as UiNode;
		if (!isUiNode(constant) || !isUiNode(overflowing)) throw new Error("expected a node");
		const dots = Bun.stripANSI(paintNode(env, constant, 40).rows.join("\n")).replace(/[\s─│┤└┼├┬┴]/g, "");
		expect(/[\u2801-\u28ff●]/u.test(dots)).toBe(true);
		expect(paintNode(env, overflowing, 40).rows).toEqual([]);
		dispose();
	});
});

test("the chart painter keeps the log scale notice when series keys fill the legend row", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const series = [
			{ label: "Alpha", values: [1, 10, 100] },
			{ label: "Beta", values: [2, 20, 200] },
			{ label: "Gamma", values: [3, 30, 300] },
		];
		const node = (
			<chart kind="line" yLog xLog xValues={[1, 10, 100]} labels={["a", "b", "c"]} series={series} />
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const rows = paintNode(env, node, 40).rows.map(row => Bun.stripANSI(row));
		expect(rows[0]).toContain("● Alpha");
		expect(rows.slice(0, 2).join("\n")).toContain("log scale · log x");
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(40);
		dispose();
	});
});

test("the chart painter prints byte ticks between sizes in whole bytes", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (
			<chart kind="line" unit="B" yLog series={[{ label: "size", values: [1, 10, 100, 1000] }]} />
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const output = Bun.stripANSI(paintNode(env, node, 40).rows.join("\n"));
		expect(output).toContain("32B");
		expect(output).not.toMatch(/\d\.\d{3,}B/);
		dispose();
	});
});

test("the chart painter fills an area toward zero", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (<chart kind="area" series={[{ label: "net", values: [-5, -3, -1] }]} />) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const rows = paintNode(env, node, 40).rows.map(row => [...Bun.stripANSI(row)]);
		const plotStart = rows[0]!.indexOf("┤") + 1;
		// The first sample, -5, sits at the bottom: its fill runs up toward zero at the top.
		const filled = rows.filter(row => /[\u2801-\u28ff●]/u.test(row[plotStart] ?? ""));
		expect(filled.length).toBeGreaterThan(2);
		dispose();
	});
});

test("the chart painter prints scatter ticks to the decimals their span needs", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const points = [
			{ x: 12001, y: 88.01 },
			{ x: 12002, y: 88.02 },
			{ x: 12003, y: 88.03 },
			{ x: 12004, y: 88.04 },
		];
		const node = (<chart kind="scatter" points={points} yUnit="%" />) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const rows = paintNode(env, node, 40).rows.map(row => Bun.stripANSI(row));
		const ticks = rows.filter(row => row.includes("┤")).map(row => row.slice(0, row.indexOf("┤")).trim());
		expect([ticks[0], ticks[2]]).toEqual(["88.04%", "88.01%"]);
		expect(new Set(ticks).size).toBe(3);
		expect(rows.at(-1)!.trim().split(/\s+/)).toEqual(["12001", "12004"]);
		dispose();
	});
});

test("the chart painter shades an area under every column of its line", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (<chart kind="area" series={[{ label: "load", values: [4, 4, null, 4, 4] }]} />) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const rows = paintNode(env, node, 40).rows.map(row => Bun.stripANSI(row));
		const plot = rows.filter(row => /[┤│]/.test(row)).map(row => row.slice(row.search(/[┤│]/) + 1));
		// Under the flat line each segment shades solid, and the gap between the two segments stays blank.
		const shaded = plot.at(-1)!.replace(/\s+$/, "");
		expect(shaded).toMatch(/^[\u2801-\u28ff]+ +[\u2801-\u28ff]+$/u);
		dispose();
	});
});

test("the chart painter prints byte scatter ticks to the decimals their span needs", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const points = [0, 1, 2, 3].map(at => ({
			x: Math.round((2 + at / 1000) * 2 ** 30),
			y: Math.round((4.01 + at / 100) * 2 ** 20),
		}));
		const node = (<chart kind="scatter" points={points} xUnit="iB" yUnit="iB" />) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const rows = paintNode(env, node, 40).rows.map(row => Bun.stripANSI(row));
		const ticks = rows.filter(row => row.includes("┤")).map(row => row.slice(0, row.indexOf("┤")).trim());
		expect([ticks[0], ticks[2]]).toEqual(["4.04MB", "4.01MB"]);
		expect(new Set(ticks).size).toBe(3);
		expect(rows.at(-1)!.trim().split(/\s+/)).toEqual(["2.000GB", "2.003GB"]);
		dispose();
	});
});

test("the chart painter totals a stack whose parts sum just under a thousand", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (
			<chart
				kind="bars"
				stacked
				labels={["run"]}
				series={[
					{ label: "Setup", values: [0.3] },
					{ label: "Build", values: [512.3] },
					{ label: "Test", values: [487.4] },
				]}
			/>
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const rows = paintNode(env, node, 40).rows.map(row => Bun.stripANSI(row));
		expect(rows.find(row => row.startsWith("run"))).toContain("1000");
		dispose();
	});
});

test("the chart painter prints seconds in the duration unit their axis or total reads in", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const ticks = (values: number[]) => {
			const node = (<chart kind="line" unit="s" series={[{ label: "time", values }]} />) as UiNode;
			if (!isUiNode(node)) throw new Error("expected a node");
			return paintNode(env, node, 40)
				.rows.map(row => Bun.stripANSI(row))
				.filter(row => row.includes("┤"))
				.map(row => row.slice(0, row.indexOf("┤")).trim());
		};
		expect(ticks([7200, 10800, 18000, 14400, 28800])).toEqual(["8 h", "4 h", "0 h"]);
		expect(ticks([172800, 2592000])).toEqual(["30 d", "15 d", "0 d"]);
		expect(ticks([0.12, 0.34])).toEqual(["340 ms", "170 ms", "0 ms"]);
		const stack = (
			<chart
				kind="bars"
				stacked
				unit="s"
				labels={["api", "web"]}
				series={[
					{ label: "Build", values: [600, 0.1] },
					{ label: "Test", values: [1200, 0.2] },
					{ label: "Deploy", values: [300, 0.7] },
				]}
			/>
		) as UiNode;
		if (!isUiNode(stack)) throw new Error("expected a node");
		const rows = paintNode(env, stack, 60).rows.map(row => Bun.stripANSI(row));
		expect(rows.find(row => row.startsWith("api"))).toEndWith(" 35 min");
		// Parts whose sum falls a rounding error short of a second still read as one.
		expect(rows.find(row => row.startsWith("web"))).toEndWith(" 1 s");
		dispose();
	});
});

test("the chart painter names every series, on further legend rows where one is too short", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const names = [
			"North America requests",
			"Western Europe requests",
			"Southeast Asia requests",
			"Latin America requests",
		];
		const series = names.map((label, at) => ({ label, values: [at + 1, at + 2] }));
		const node = (<chart kind="bars" labels={["Q1", "Q2"]} series={series} />) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const wide = paintNode(env, node, 70).rows.map(row => Bun.stripANSI(row));
		for (const name of names) expect(wide.join("\n")).toContain(name);
		const narrow = paintNode(env, node, 20).rows;
		for (const row of narrow) expect(visibleWidth(row)).toBeLessThanOrEqual(20);
		// A name wider than the row is shortened, not dropped.
		const keys = Bun.stripANSI(narrow.slice(0, 4).join("\n"));
		for (const key of ["● North", "■ Western", "▲ Southeast", "◆ Latin"]) expect(keys).toContain(key);
		dispose();
	});
});

test.each(["colored", "plain"])("the chart painter matches bars to the legend by glyph in a %s theme", kind => {
	createRoot(dispose => {
		const env = kind === "colored" ? corpusEnvironment("dark") : staticEnvironment(PLAIN_THEME, { now: 0 });
		const series = [
			{ label: "Parse", values: [10, 20] },
			{ label: "Check", values: [20, 10] },
			{ label: "Emit", values: [30, 15] },
		];
		const paint = (stacked: boolean) => {
			const node = (<chart kind="bars" stacked={stacked} labels={["a", "b"]} series={series} />) as UiNode;
			if (!isUiNode(node)) throw new Error("expected a node");
			const [legend, ...rows] = paintNode(env, node, 60).rows.map(row => Bun.stripANSI(row));
			const keys = series.map(entry => new RegExp(`(\\S) ${entry.label}`).exec(legend!)![1]!);
			expect(new Set(keys).size).toBe(3);
			return { keys, rows };
		};
		const stack = paint(true);
		const parts = stack.rows[0]!.split(" ")[1]!;
		expect([...new Set(parts)]).toEqual(stack.keys);
		const grouped = paint(false);
		expect(grouped.rows.slice(0, 3).map(row => row.slice(2, 3))).toEqual(grouped.keys);
		dispose();
	});
});

test("the chart painter prints the status word of a bar without a value", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const rowsOf = (stacked: boolean) => {
			const node = (
				<chart
					kind="bars"
					stacked={stacked}
					labels={["a", "b"]}
					series={[
						{ label: "p", values: [10, null], texts: ["10", "TIMEOUT"] },
						{ label: "q", values: [20, null] },
					]}
				/>
			) as UiNode;
			if (!isUiNode(node)) throw new Error("expected a node");
			return paintNode(env, node, 40).rows.map(row => Bun.stripANSI(row));
		};
		expect(rowsOf(false)).toContain("b ● TIMEOUT");
		// A stacked row holds several parts, so the word names its own.
		expect(rowsOf(true)).toContain("b p TIMEOUT");
		dispose();
	});
});

test("the chart painter names the parts a stacked row's status words stand for", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const auth = (cells: readonly (number | string)[], width = 60) => {
			const node = (
				<chart
					kind="bars"
					stacked
					labels={["api", "auth"]}
					series={["Passed", "Failed", "Skipped"].map((label, at) => ({
						label,
						values: [[40, 8, 2][at]!, typeof cells[at] === "number" ? cells[at] : null],
						texts: [null, typeof cells[at] === "string" ? cells[at] : null],
					}))}
				/>
			) as UiNode;
			if (!isUiNode(node)) throw new Error("expected a node");
			const rows = paintNode(env, node, width).rows.map(row => Bun.stripANSI(row));
			for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
			return rows.slice(rows.findIndex(row => row.startsWith("auth")));
		};
		// A total that leaves a part out says which one.
		const partial = auth([40, "TIMEOUT", 2]);
		expect(partial[0]).toMatch(/^auth █+▒+ 42$/);
		expect(partial.slice(1)).toEqual(["     Failed TIMEOUT"]);
		expect(auth(["TIMEOUT", "OOM", "OOM"])).toEqual(["auth Passed TIMEOUT · Failed, Skipped OOM"]);
		expect(auth(["OOM", "OOM", "OOM"])).toEqual(["auth OOM"]);
		// Words longer than the row wrap instead of being cut.
		const narrow = auth(["TIMEOUT", "OOM", "OOM"], 24);
		expect(narrow.length).toBeGreaterThan(1);
		expect(narrow.map(row => row.slice(5).trim()).join(" ")).toBe("Passed TIMEOUT · Failed, Skipped OOM");
		dispose();
	});
});

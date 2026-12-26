/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, setSystemTime, test } from "bun:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { DEFAULT_SPINNER_INTERVAL_MS, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import "@oh-my-pi/pi-tui/term/painters/index";
import { formatDuration } from "@oh-my-pi/pi-tui/term/painters/elapsed";
import { type JsonLimits, jsonRows } from "@oh-my-pi/pi-tui/term/painters/json";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

const theme = loadThemeSync("dark");
const paint = (node: unknown, width: number, clock: { now?: number; spinnerInterval?: number } = {}): string[] =>
	renderBlock(node as UiNode, width, { env: staticEnvironment(theme, { now: 0, ...clock }) }).rows.map(stripEscapes);

const list = (
	<list selected="a" max={2}>
		<item key="a" label="alpha" detail="first" value="1" />
		<item key="b" label="beta" />
		<item key="c" label="gamma" />
	</list>
);
const tree = (
	<tree
		nodes={[
			{ id: "src", label: "src", open: true, children: [{ id: "a", label: "a.ts" }] },
			{ id: "test", label: "test", children: [{ id: "b", label: "b.ts" }] },
		]}
	/>
);
const json = (
	<json
		value={{
			libraries: [
				{ id: "/facebook/react", stars: 230000 },
				{ id: "/vercel/next.js", stars: 130000 },
			],
			ok: true,
		}}
		open={1}
	/>
);

const KINDS: Record<string, unknown> = {
	badge: <badge text="truncated" tone="warning" />,
	icon: <icon name="folder" />,
	kbd: <kbd keys={["ctrl", "o"]} />,
	kv: (
		<kv
			items={[
				{ k: "model", v: "a very long value that has to wrap across rows" },
				{ k: "cost", v: "$0.01" },
			]}
		/>
	),
	list,
	table: (
		<table
			cols={[
				{ id: "name", head: "Name", grow: 1 },
				{ id: "size", head: "Size", align: "end", priority: -1 },
			]}
			rows={[
				{ id: "1", cells: { name: "packages/tui/src/term/painters/table.ts", size: "4K" } },
				{ id: "2", cells: { name: "a", size: "12K" } },
			]}
		/>
	),
	tree,
	json,
	progress: <progress value={0.42} label="indexing" />,
	meter: <meter value={0.74} label="74%" total="200K" thresholds={{ warn: 0.7 }} />,
	rate: <rate value={42.34} unit="tok" />,
	elapsed: <elapsed age={4200} />,
	spinner: <spinner label="working" />,
	shimmer: <shimmer text="thinking" />,
};

test.each(Object.keys(KINDS))("%s fits every width", kind => {
	for (const width of [1, 8, 20, 80]) {
		for (const row of paint(KINDS[kind], width)) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
	}
});

test("list marks the selection and clamps to max; tree folds closed nodes; json opens one level of wide containers", () => {
	expect(paint(list, 30)).toEqual(["❯ alpha  first               1", "… 2 more"]);
	expect(paint(tree, 30)).toEqual(["├─ ▾ src", "│  └─ a.ts", "└─ ▸ test"]);
	expect(paint(json, 60)).toEqual([
		"└ • libraries [2]",
		'    ├─ 0: {id: "/facebook/react", stars: 230000}',
		'    └─ 1: {id: "/vercel/next.js", stars: 130000}',
		"  • ok: true",
	]);
});

/** Sixty-nine flags, `true` at 0‥12 14‥27 29 36 49‥50 56‥58. */
const flags = Array.from({ length: 69 }, (_, i) =>
	[
		[0, 13],
		[14, 28],
		[29, 30],
		[36, 37],
		[49, 51],
		[56, 59],
	].some(([lo, hi]) => i >= lo! && i < hi!),
);

test("json packs long arrays: boolean strips and counts, aligned scalar rows, decimal index ranges", () => {
	expect(paint(<json value={flags} />, 80)).toEqual([
		"└ •  0  ■■■■■■■■■■ ■■■□■■■■■■ ■■■■■■■■□■ □□□□□□■□□□ □□□□□□□□□■",
		"  • 50  ■□□□□□■■■□ □□□□□□□□□",
	]);
	expect(paint(<json value={{ used: flags }} />, 80)).toEqual([
		"└ • used: (69) 34 true, 35 false · true at 0‥12 14‥27 29 36 49‥50 56‥58",
	]);
	expect(paint(<json value={Array.from({ length: 23 }, (_, i) => i * 7)} />, 80)).toEqual([
		"└ •  0    0   7  14  21  28  35  42  49  56  63",
		"  • 10   70  77  84  91  98 105 112 119 126 133",
		"  • 20  140 147 154",
	]);
	const ranges = paint(<json value={Array.from({ length: 345 }, (_, id) => ({ id }))} open={1} />, 200);
	expect(ranges).toHaveLength(4);
	expect(ranges[0]).toStartWith("└ •   0‥99   [{id: 0}, {id: 1}, ");
	expect(ranges[3]).toStartWith("  • 300‥344  [{id: 300}, {id: 301}, ");
});

test("json limits: deeper wide containers preview, multi-line strings continue under their quote, rows cut", () => {
	const rows = (value: unknown, limits: JsonLimits) => jsonRows(theme, value, limits).rows.map(stripEscapes);
	const span = { name: "highlight_batch", args: { stream: 0, start: 0, lines: 70, tag: "x".repeat(30) }, ts: 62.5 };
	expect(rows({ span, i: "hidden" }, { open: 0, hidden: ["i"] })).toEqual([
		'└ • span: {name: "highlight_batch", args: {…}, ts: 62.5}',
	]);
	expect(rows({ code: "a = 1\nb = 2\nc = 3", ok: true }, {})).toEqual([
		'└ • code: "a = 1',
		"           b = 2",
		'           c = 3"',
		"  • ok: true",
	]);
	const cut = jsonRows(theme, { code: "1\n2\n3\n4", ok: true }, { rows: 3 });
	expect(cut.rows.map(stripEscapes)).toEqual(['└ • code: "1', "           2", '           …(2 more lines)"']);
	expect(cut.cut).toBe(true);
});

test("spinner frames follow the clock at the spinner interval; a 0 interval holds the first", () => {
	const frames = theme.symbols.spinnerFrames;
	expect(paint(<spinner />, 10, { now: DEFAULT_SPINNER_INTERVAL_MS * 3 })).toEqual([frames[3]!]);
	expect(paint(<spinner />, 10, { now: 500, spinnerInterval: 250 })).toEqual([frames[2]!]);
	expect(paint(<spinner />, 10, { now: DEFAULT_SPINNER_INTERVAL_MS * 3, spinnerInterval: 0 })).toEqual([frames[0]!]);
});

test("code drops the source's own escape sequences: a file cannot write the clipboard or move the cursor", () => {
	const raw = renderBlock(
		(<code text={"a\x1b]52;c;ZXZpbA==\x07b\n\x1b[2Jc\x1b]8;;https://x.test\x07d"} />) as UiNode,
		20,
		{
			env: staticEnvironment(theme, { now: 0 }),
		},
	).rows;
	expect(raw.join("\n")).not.toMatch(/\]52;|\[2J|\]8;/);
	expect(raw.map(row => stripEscapes(row).trimEnd())).toEqual(["ab", "cd"]);
});

test("elapsed counts on from the age it first painted", () => {
	expect(paint(<elapsed age={4200} />, 10, { now: 1000 })).toEqual(["4.2s"]);
	expect(paint(<elapsed age={0} stopped={65_000} format="clock" />, 10)).toEqual(["1:05"]);
	expect(formatDuration(3_725_000)).toBe("1h 2m");
});

test("elapsed counts from its start time `at`, whatever the paint clock counts from", () => {
	setSystemTime(1_000_000);
	try {
		const started = <elapsed at={995_000} />;
		expect(paint(started, 10, { now: 40 })).toEqual(["5.0s"]);
		// The paint clock carries it on; the wall clock is read once per start time.
		setSystemTime(1_500_000);
		expect(paint(started, 10, { now: 2040 })).toEqual(["7.0s"]);
	} finally {
		setSystemTime();
	}
});

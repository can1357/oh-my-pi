/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { DEFAULT_SPINNER_INTERVAL_MS, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import "@oh-my-pi/pi-tui/term/painters/index";
import { formatDuration } from "@oh-my-pi/pi-tui/term/painters/elapsed";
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
const json = <json value={{ libraries: [{ id: "/facebook/react", stars: 230000 }], ok: true }} open={1} />;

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

test("list marks the selection and clamps to max; tree folds closed nodes; json opens one level", () => {
	expect(paint(list, 30)).toEqual(["❯ alpha  first               1", "… 2 more"]);
	expect(paint(tree, 30)).toEqual(["├─ ▾ src", "│  └─ a.ts", "└─ ▸ test"]);
	expect(paint(json, 60)).toEqual([
		"├ • libraries [1]",
		'    └─ 0: {id: "/facebook/react", stars: 230000}',
		"└ • ok: true",
	]);
});

test("spinner frames follow the clock at the spinner interval; a 0 interval holds the first", () => {
	const frames = theme.symbols.spinnerFrames;
	expect(paint(<spinner />, 10, { now: DEFAULT_SPINNER_INTERVAL_MS * 3 })).toEqual([frames[3]!]);
	expect(paint(<spinner />, 10, { now: 500, spinnerInterval: 250 })).toEqual([frames[2]!]);
	expect(paint(<spinner />, 10, { now: DEFAULT_SPINNER_INTERVAL_MS * 3, spinnerInterval: 0 })).toEqual([frames[0]!]);
});

test("elapsed counts on from the age it first painted", () => {
	expect(paint(<elapsed age={4200} />, 10, { now: 1000 })).toEqual(["4.2s"]);
	expect(paint(<elapsed age={0} stopped={65_000} format="clock" />, 10)).toEqual(["1:05"]);
	expect(formatDuration(3_725_000)).toBe("1h 02m");
});

test("short elapsed reads like a receipt's run time: floored tenths, padded seconds and minutes", () => {
	expect(paint(<elapsed age={0} stopped={950} />, 10)).toEqual(["0.9s"]);
	expect(paint(<elapsed age={0} stopped={1_990} />, 10)).toEqual(["1.9s"]);
	expect(paint(<elapsed age={0} stopped={245_000} format="short" />, 10)).toEqual(["4m 05s"]);
	expect(paint(<elapsed age={0} stopped={3_725_000} />, 10)).toEqual(["1h 02m"]);
});

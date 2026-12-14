/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { signal, type UiEvent } from "@oh-my-pi/pi-tui";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import {
	HookSelector,
	type HookSelectorOptionInput,
	type HookSelectorProps,
} from "../../../../src/ui/overlays/pickers/hook-selector";
import { withPainted } from "../../../helpers/codingagen-11";
import { mountLayer } from "../../../helpers/layer-terminal";
import { type Driver, pickerSuite } from "./harness";

function asciiRows(props: Partial<HookSelectorProps> & Pick<HookSelectorProps, "options">, width = 50): string[] {
	return withPainted(
		() => <HookSelector title="Choose" onSelect={() => {}} onCancel={() => {}} {...props} />,
		paint => paint(width),
		{ ascii: true },
	);
}
const rowWith = (rows: string[], text: string) => rows.find(row => row.includes(text));

test("pages a wrapped review without moving its choices or emitting terminal controls", () => {
	const title = `Review\n\x1b[2JFirst\tstep\x07\n${"wrapped text ".repeat(120)}\nFinal step`;
	const selected: string[] = [];
	const layer = mountLayer(
		() => (
			<HookSelector
				title={title}
				options={["Approve", "Save"]}
				onSelect={label => selected.push(label)}
				onCancel={() => {}}
			/>
		),
		{ columns: 45, rows: 24 },
	);
	try {
		const initial = layer.render().join("\n");
		expect(initial).not.toContain("\x1b[2J");
		expect(initial).not.toContain("\x07");
		expect(initial).not.toContain("\t");
		const first = layer.text();
		expect(first).toMatch(/First +step/);
		expect(first).toContain("Approve");
		expect(first).not.toContain("Final step");
		layer.press("down");
		for (let i = 0; i < 40 && !layer.text().includes("Final step"); i++) layer.press("pageDown");
		expect(layer.text()).toContain("Final step");
		expect(layer.text()).not.toContain("First");
		expect(layer.text()).toContain("Approve");
		layer.press("pageUp");
		expect(layer.text()).not.toContain("Final step");
		layer.press("enter");
		expect(selected).toEqual(["Save"]);
	} finally {
		layer.dispose();
	}
});

test.each([
	[undefined, "> Read", "  Search"],
	["radio", "(o) Read", "( ) Search"],
	["checkbox", "[x] Read", "[ ] Search"],
] as const)("ASCII %s markers distinguish selection and checked state", (selectionMarker, read, search) => {
	const rows = asciiRows({
		options: ["Read", "Search"],
		...(selectionMarker && { selectionMarker, checkedIndices: [0] }),
	});
	expect(rowWith(rows, "Read")).toContain(read);
	expect(rowWith(rows, "Search")).toContain(search);
	expect(rowWith(rows, "Search")).not.toContain("> Search");
});

const DESCRIBED: HookSelectorOptionInput[] = [
	{ label: "1. **Approve** the plan", description: "Run it as written, with `bash` and _edits_." },
	{ label: "2. Revise", description: "  " },
	{
		label: "3. Reject",
		description:
			"A very long description that wraps across many rows at narrow widths and keeps going ünïcödé 日本語 to be sure it wraps.",
	},
	"4. Other",
];
const MANY = Array.from({ length: 30 }, (_, i) => ({
	label: `Option ${i} ${"x".repeat(i % 7)}`,
	description: i % 3 ? `detail ${i}` : undefined,
}));
const SLIDER = {
	caption: "continue with",
	segments: [{ label: "fast", detail: "model-a" }, { label: "balanced" }, { label: "smart", detail: "model-c" }],
	index: 1,
	onChange: () => {},
};

test("the hook slider uses the ASCII powerline caps and separator", () => {
	const rows = asciiRows({ options: ["Yes", "No"], slider: { ...SLIDER, index: 0 } }, 70);
	expect(rowWith(rows, "fast")).toContain("< fast >  balanced > smart");
});

type Variant = [title: string, options: HookSelectorOptionInput[], opts?: Partial<HookSelectorProps>];
const VARIANTS: Record<string, Variant> = {
	plain: ["Pick one", ["SQLite", "Postgres", "MySQL"]],
	"described-radio": [
		"Plan ready\nReview the plan below.\nSecond detail",
		DESCRIBED,
		{ selectionMarker: "radio", markableCount: 3, initialIndex: 1 },
	],
	"checkbox-disabled": [
		"Select tools",
		DESCRIBED,
		{ selectionMarker: "checkbox", checkedIndices: [0, 2, 99], disabledIndices: [1, -1] },
	],
	"outline-many": ["Many options", MANY, { outline: true, maxVisible: 6 }],
	"many-search": ["Many", MANY, { maxVisible: 5, helpText: "custom **help** text" }],
	slider: ["Continue?", ["Yes", "No"], { slider: SLIDER }],
	countdown: ["Timed", ["A", "B"], { timeout: 20_000, initialIndex: 1 }],
	inline: ["Inline card", DESCRIBED, { inline: true, disabledIndices: [0] }],
	empty: ["", []],
	"all-disabled": ["None", ["a", "b"], { disabledIndices: [0, 1] }],
};

/**
 * The old selector heard pointer picks on two keypaths: `picker` (a
 * highlight) and `list` (its card list: highlight and select at once). The
 * new tree's options live at `picker` (sheet) or `list` (card); the steps
 * replay as the equivalent gesture there.
 */
function pickStep(key: "list" | "picker", item: string) {
	return (d: Driver): void => {
		const target = d.find("picker") ? "picker" : "list";
		d.emit({ type: key === "list" ? "activate" : "select", key: target, item });
	};
}
function actionStep(act: string) {
	return (d: Driver): void => {
		const target = d.find("picker") ? "picker" : "";
		d.emit({ type: "action", key: target, act, mods: [] } as UiEvent);
	};
}

pickerSuite({
	dir: "overlays/hook-selector",
	mount(caseName) {
		const [title, options, opts] = VARIANTS[caseName]!;
		const heading = signal(title);
		let clock = CORPUS_NOW;
		const noop = (): void => {};
		return {
			view: () => (
				<HookSelector
					title={heading}
					options={options}
					onSelect={noop}
					onCancel={noop}
					now={() => clock}
					{...opts}
				/>
			),
			focus: d => d.find("picker") ?? d.find("list"),
			steps: {
				"list select": pickStep("list", "2"),
				"picker select": pickStep("picker", "1"),
				"slider tab": d => void d.emit({ type: "select", key: "slider", item: "2" }),
				"slider bad": d => void d.emit({ type: "select", key: "slider", item: "x" }),
				"picker clear": actionStep("clear"),
				"picker confirm": actionStep("confirm"),
				time: () => {
					clock += 3000;
				},
				"set title": () => heading.set("Retitled\nwith break"),
			},
		};
	},
});

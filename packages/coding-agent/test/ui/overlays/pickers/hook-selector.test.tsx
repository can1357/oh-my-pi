/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import {
	HookSelector,
	type HookSelectorProps,
} from "../../../../src/ui/overlays/pickers/hook-selector";
import { literalInlineMarkdown } from "../../../../src/ui/styles/pickers/common";
import { withPainted } from "../../../helpers/codingagen-11";
import { mountLayer } from "../../../helpers/layer-terminal";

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

test("search matches the text options show, not the escapes in their markdown", () => {
	const commits = ["0b1c2d3 feat(git): add list", "9e8d7c6 fix(tui): wrap rows", "41ac9d2 docs: explain worktrees"];
	const options = commits.map(commit => ({
		label: literalInlineMarkdown(commit),
		description: literalInlineMarkdown("Eve (work)"),
	}));
	const selected: string[] = [];
	const layer = mountLayer(() => (
		<HookSelector
			title="Choose"
			options={options}
			searchable
			onSelect={label => selected.push(label)}
			onCancel={() => {}}
		/>
	));
	try {
		layer.handleInput("41");
		expect(commits.filter(commit => layer.text().includes(commit))).toEqual([commits[2]!]);
		layer.press("enter");
		expect(selected).toEqual([options[2]!.label]);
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

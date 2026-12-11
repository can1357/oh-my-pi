/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { type KeyEvent, type UiEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { widgetContext, widgetFor } from "@oh-my-pi/pi-tui/term/widgets";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";

const env = staticEnvironment(PLAIN_THEME);

function rows(node: unknown, width: number, height?: number): readonly string[] {
	return renderBlock(node as UiNode, width, { env, height }).rows;
}

function press(id: string, text?: string): KeyEvent {
	return { id, kind: "press", raw: "", ...(text === undefined ? {} : { text }) };
}

/** Feed `key` to `node`'s widget; returns the events it sent. */
function keyOf(node: UiNode, key: KeyEvent): UiEvent[] {
	const sent: UiEvent[] = [];
	const cx = widgetContext([node], { focus: () => {}, pageRows: 10 });
	cx.emit = event => void sent.push(event);
	widgetFor(node)?.key?.(node, key, cx);
	return sent;
}

const items = [
	{ id: "a", label: "Alpha" },
	{ id: "b", label: "Beta" },
];

describe("chrome kinds", () => {
	test("chrome rows never exceed their columns", () => {
		const nodes = [
			<tabs items={items} active="a" />,
			<button text="Save" keys={["ctrl", "s"]} />,
			<buttons>
				<button text="Approve" />
				<button text="Cancel" />
			</buttons>,
			<menu text="More" open active="b" items={["Section", ...items, "-"]} />,
			<overlay head="Sheet">
				<text>Body text that wraps across the sheet</text>
			</overlay>,
			<toast text="Copied to clipboard" sub="3 files" action="undo" />,
		] as UiNode[];
		for (const node of nodes) {
			for (const width of [1, 5, 10, 20, 40]) {
				const widest = Math.max(0, ...rows(node, width).map(row => visibleWidth(row)));
				expect(widest, `${node.kind} at ${width} columns`).toBeLessThanOrEqual(width);
			}
		}
	});

	test("tabs wrap at narrow widths and arrows cycle selection", () => {
		const node = (<tabs items={items} active="a" />) as UiNode;
		expect(rows(node, 40)).toEqual([" Alpha    Beta "]);
		expect(rows(node, 10)).toEqual([" Alpha   ", " Beta "]);
		for (const key of ["right", "left"]) {
			expect(keyOf(node, press(key))).toEqual([{ type: "select", key: "", item: "b" }]);
		}
	});

	test("button and buttons run click actions", () => {
		const button = (<button text="Go" actions={{ click: "go" }} />) as UiNode;
		expect(rows(button, 20)).toEqual(["[ Go ]"]);
		expect(keyOf(button, press("enter"))).toEqual([{ type: "action", key: "", act: "go", mods: [] }]);
		const group = (
			<buttons>
				<button text="One" actions={{ click: "one" }} />
				<button text="Two" actions={{ click: "two" }} />
			</buttons>
		) as UiNode;
		expect(rows(group, 40)).toEqual(["[ One ] [ Two ]"]);
		expect(keyOf(group, press("right"))).toEqual([]);
		expect(keyOf(group, press("enter"))).toEqual([{ type: "action", key: "", act: "two", mods: [] }]);
	});

	test("menu opens, moves and chooses", () => {
		const menuItems = [items[0]!, { ...items[1]!, checked: false }];
		const closed = (<menu text="More" items={menuItems} />) as UiNode;
		expect(rows(closed, 30)).toEqual(["[ More ]"]);
		expect(keyOf(closed, press("enter"))).toEqual([{ type: "toggle", key: "", collapsed: false }]);
		const open = (<menu text="More" open active="a" items={menuItems} />) as UiNode;
		expect(rows(open, 12).length).toBe(5);
		expect(keyOf(open, press("down"))).toEqual([{ type: "select", key: "", item: "b" }]);
		expect(keyOf(open, press("escape"))).toEqual([{ type: "toggle", key: "", collapsed: true }]);
		const onB = (<menu open active="b" items={menuItems} />) as UiNode;
		expect(keyOf(onB, press("enter"))).toEqual([{ type: "action", key: "", act: "b", mods: [], checked: true }]);
	});

	test("overlay frames its head and children; full overlays fill their height", () => {
		const node = (
			<overlay head="Title">
				<text>Hi</text>
			</overlay>
		);
		expect(rows(node, 12)).toEqual(["╭─ Title ──╮", "│ Hi       │", "╰──────────╯"]);
		expect(rows(node, 12, 6).length).toBe(6);
	});

	test("toast puts its action button at the end", () => {
		const block = renderBlock((<toast text="Saved" action="undo" />) as UiNode, 30, { env });
		expect(block.rows).toEqual(["Saved  [ Undo ]"]);
		expect(block.hits?.[0]?.act).toBe("undo");
	});
});

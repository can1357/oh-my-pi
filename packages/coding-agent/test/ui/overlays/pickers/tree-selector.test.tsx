/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { SessionMessageEntry } from "../../../../src/session/session-entries";
import { TreeSelector, type TreeSelectorNode } from "../../../../src/ui/overlays/pickers/tree-selector";
import { withPainted } from "../../../helpers/codingagen-11";
import { treeListRows } from "../../../helpers/tree-selector";
import { messageNode, treeNode } from "../../../helpers/ucodingagen12";
import { pickerSuite } from "./harness";

function userNode(id: string, parentId: string | null, text: string, timestamp: number): TreeSelectorNode {
	const entry: SessionMessageEntry = {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role: "user", content: text, timestamp },
	};
	return { entry, children: [] };
}

function build(): { roots: TreeSelectorNode[]; leaf: string } {
	let n = 0;
	const user = (text: string, parentId: string | null): TreeSelectorNode => userNode(`e${n++}`, parentId, text, n);
	const asst = (text: string, parentId: string | null): TreeSelectorNode => ({
		entry: {
			type: "message",
			id: `e${n++}`,
			parentId,
			timestamp: "2026-01-01T00:00:00Z",
			message: { role: "assistant", content: [{ type: "text", text }], timestamp: n, stopReason: "stop" },
		} as unknown as TreeSelectorNode["entry"],
		children: [],
	});
	const root = user("hello world", null);
	const a = asst("hi there 日本語 ok", root.entry.id);
	root.children.push(a);
	const b1 = user("branch one with a long long long long long long long long prompt text", a.entry.id);
	const b2 = user("branch two", a.entry.id);
	a.children.push(b1, b2);
	const c = asst("answer two", b2.entry.id);
	b2.children.push(c);
	b1.label = "mark";
	return { roots: [root], leaf: c.entry.id };
}

const noop = (): void => {};

const tree = (roots: TreeSelectorNode[], leaf: string) => () => (
	<TreeSelector roots={roots} currentLeafId={leaf} terminalHeight={30} onSelect={noop} onCancel={noop} />
);

test("the ASCII path paints the fork's counter and active-path bullets, the other branch off the list", () => {
	const { roots, leaf } = build();
	const rows = withPainted(tree(roots, leaf), paint => paint(120), { ascii: true });
	expect(rows.some(row => row.includes("branch one"))).toBe(false);
	expect(rows.find(row => row.includes("branch two"))).toContain("* [2/2] user: branch two");
});

test("the terminal folds a run of tool calls into one row, its fork counted on the row it parts on", () => {
	const root = messageNode("user", "look around");
	const reply = messageNode("assistant", "on it", root);
	const tool = (toolName: string, parent: TreeSelectorNode) =>
		treeNode(
			{
				type: "message",
				message: { role: "toolResult", toolCallId: `call-${toolName}`, toolName, content: [], timestamp: 0 },
			},
			parent as never,
		);
	const read = tool("read", reply);
	messageNode("user", "stop", reply);
	const done = messageNode("assistant", "done", tool("bash", read));
	const rows = treeListRows({ roots: [root], currentLeafId: done.entry.id }, { columns: 100, rows: 30 });
	// Closed, with a chevron: the calls stay off the list, and the run's fork moves on to the next message.
	expect(rows.map(row => row.trim())).toEqual([
		"• user: look around",
		"• assistant: on it",
		"• ▸ 2 tool calls  ·  read · bash",
		"› • [1/2] assistant: done",
	]);
});

test("a session thousands of entries deep opens on its newest entry", () => {
	// The rows were built recursively, one stack frame per entry: long sessions overflowed the stack.
	const depth = 20_000;
	const nodes = Array.from({ length: depth }, (_, i) =>
		userNode(`e${i}`, i === 0 ? null : `e${i - 1}`, `prompt ${i}`, i),
	);
	for (let i = 1; i < depth; i++) nodes[i - 1]!.children.push(nodes[i]!);
	const rows = withPainted(tree([nodes[0]!], `e${depth - 1}`), paint => paint(120));
	expect(rows.some(row => row.includes(`› • user: prompt ${depth - 1}`))).toBe(true);
});

test("the key help wraps instead of cutting off the keys past the panel width", () => {
	const { roots, leaf } = build();
	const screen = withPainted(tree(roots, leaf), paint => paint(80)).join("\n");
	expect(screen).toContain("Ctrl+O: filter.");
	expect(screen).toContain("Type to search");
});

pickerSuite({
	dir: "overlays/tree-selector",
	mount(caseName) {
		if (caseName === "empty")
			return {
				view: () => (
					<TreeSelector roots={[]} currentLeafId={null} terminalHeight={10} onSelect={noop} onCancel={noop} />
				),
			};
		const { roots, leaf } = build();
		return {
			view: () => (
				<TreeSelector
					roots={roots}
					currentLeafId={leaf}
					terminalHeight={30}
					onSelect={noop}
					onCancel={noop}
					sessionName="My session"
				/>
			),
			// The old card's filter tabs (keypath `filter`) are the picker's tabs: a tab click is `action tab`.
			steps: {
				"native select": d =>
					void d.emit({ type: "action", key: "picker", act: "tab", value: "user-only", mods: [] }),
				"native tab": d => void d.emit({ type: "action", key: "picker", act: "tab", value: "all", mods: [] }),
			},
		};
	},
});

/** @jsxImportSource @oh-my-pi/pi-tui */
/** The terminal's cursor sits on the caret of fields that paint their own, so an IME composes there. */
import { expect, test } from "bun:test";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { sliceCells } from "@oh-my-pi/pi-tui/text/width";
import { BtwHistoryPanel } from "../../../src/ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../../src/ui/overlays/panels/btw-history-panel-model";
import { HookEditor, HookInput } from "../../../src/ui/overlays/panels/hook-dialogs";
import { HookSelector } from "../../../src/ui/overlays/pickers/hook-selector";
import { TreeSelector, type TreeSelectorNode } from "../../../src/ui/overlays/pickers/tree-selector";
import { mountLayer } from "../../helpers/layer-terminal";

const noop = (): void => {};

function btwFollowUp(): JSXNode {
	const model = new BtwHistoryModel({
		records: [{ id: "r", leafId: "l", question: "Q", answer: "A", status: "complete", createdAt: 1, updatedAt: 1 }],
		onClose: noop,
		onCopy: noop,
		onCancel: noop,
		canFollowUp: () => true,
		onFollowUp: async () => true,
		terminalRows: () => 24,
	});
	model.openFollowUp("r");
	model.setDraft({ text: "もふもふ", cursor: 2 });
	return BtwHistoryPanel({ model });
}

const ENTRY: TreeSelectorNode = {
	entry: {
		type: "message",
		id: "1",
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role: "user", content: "hello", timestamp: 1 },
	},
	children: [],
};

test.each<[string, () => JSXNode, string, string, string]>([
	["a hook input", () => <HookInput title="Name" onSubmit={noop} onCancel={noop} />, "input", "もふ", "> もふ"],
	[
		"a hook editor",
		() => <HookEditor title="Other" options={{ promptStyle: true }} onSubmit={noop} onCancel={noop} />,
		"editor",
		"もふ",
		"> もふ",
	],
	[
		"a hook editor whose text wraps",
		() => <HookEditor title="Other" options={{ promptStyle: true }} onSubmit={noop} onCancel={noop} />,
		"editor",
		"もふ ".repeat(12).trimEnd(),
		"  もふ",
	],
	[
		"a selector's search",
		() => <HookSelector title="Pick" options={["もふもふ", "もふねこ"]} searchable onSelect={noop} onCancel={noop} />,
		"picker",
		"もふ",
		"Search: もふ",
	],
	[
		"a tree entry's label, below the search",
		() => <TreeSelector roots={[ENTRY]} currentLeafId="1" terminalHeight={24} onSelect={noop} onCancel={noop} />,
		"picker",
		"Lもふ",
		"> もふ",
	],
	["the /btw follow-up", btwFollowUp, "col", "", "Follow up: もふ"],
])("puts the terminal's cursor on the caret of %s", (_name, view, focusKind, typed, before) => {
	const layer = mountLayer(view, { columns: 60, rows: 24, focusKind });
	try {
		for (const char of typed) layer.handleInput(char);
		const rows = layer.lines();
		const cursor = layer.term.cursor();
		expect(cursor && sliceCells(rows[cursor.row]!, 0, cursor.col).text).toEndWith(before);
	} finally {
		layer.dispose();
	}
});

test("a tree label cut off by a short screen does not leave the cursor on the search", () => {
	const layer = mountLayer(
		() => <TreeSelector roots={[ENTRY]} currentLeafId="1" terminalHeight={8} onSelect={noop} onCancel={noop} />,
		{ columns: 60, rows: 8 },
	);
	try {
		layer.render();
		expect(layer.term.cursor()).not.toBeNull();
		layer.handleInput("L");
		expect(layer.text()).toContain("Search:");
		expect(layer.term.cursor()).toBeNull();
	} finally {
		layer.dispose();
	}
});

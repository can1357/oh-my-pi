/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Corpus checks for grouped reads (`transcript/read-group`): a {@link ReadGroup}
 * driven through the recorded steps (args, results, usage, toggles, renames,
 * presenters), its block described against each stage's native tree and
 * painted against its rows.
 */

import { expect, test } from "bun:test";
import { createRoot, isUiNode, type JSXNode, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import "../../../src/ui/styles/tools";
import "../../../src/ui/styles/transcript/read-group";
import { formatExpiredOutputNotice } from "../../../src/tools/output-meta-format";
import { ReadGroup, ReadGroupBlock, type ReadResult } from "../../../src/ui/transcript/read-group";
import { nativeShell } from "../../helpers/native-shell";
function result(text: string, details?: Record<string, unknown>, isError = false): ReadResult {
	return { content: [{ type: "text", text }], details, isError };
}

/** The block's top node, mounted under a column. */
function mountBlock(group: ReadGroup): () => UiNode {
	const holder = createRoot(() => (<col>{ReadGroupBlock({ group }) as unknown as JSXNode}</col>) as unknown) as UiNode;
	return () => {
		const block = holder.children()[0];
		if (!isUiNode(block)) throw new Error("read group: block must be one node");
		return block;
	};
}

function propsOf(node: UiNode): Record<string, unknown> {
	return untrack(() => node.props() as Record<string, unknown>);
}

if (!Bun.env.PI_UI_SCREEN_RUNNER) {
	// A new node per delta made the native transcript re-send the whole block on every streamed argument.
	test("streaming a read redraws the group's node in place", () => {
		const group = new ReadGroup();
		const block = mountBlock(group);
		group.updateArgs({ path: "src/a" }, "a");
		const first = block();
		group.updateArgs({ path: "src/a.ts:1-20" }, "a");
		group.updateArgs({ path: "src/b.ts" }, "b");
		group.updateResult(result("ok"), false, "a");
		expect(block()).toBe(first);
		expect(propsOf(first).target).toBe("a.ts, b.ts");
		group.updateResult(result("ok"), false, "b");
		expect(propsOf(block()).status).toBe("done");
	});

	test("streaming a compact read redraws its row in place", () => {
		const group = new ReadGroup();
		group.setPresenter(block => ({ compact: { label: block.isPartial ? "Reading" : "Read" } }));
		const block = mountBlock(group);
		group.updateArgs({ path: "src/a" }, "a");
		const row = block().children()[0] as UiNode;
		group.updateArgs({ path: "src/a.ts" }, "a");
		group.updateResult(result("ok"), false, "a");
		expect(block().children()[0]).toBe(row);
		expect(propsOf(row).target).toBe("Read");
	});

	test("an expired read previews its notice and kept end without line numbers", async () => {
		const group = new ReadGroup({ showContentPreview: true });
		const notice = formatExpiredOutputNotice([]);
		group.updateArgs({ path: "src/a.ts:100-400" }, "a");
		group.updateResult(
			{
				content: [
					{ type: "text", text: notice },
					{ type: "text", text: "the kept end" },
				],
			},
			false,
			"a",
		);
		group.seal();
		await using ui = await nativeShell();
		ui.shell.transcript.append(() => ReadGroupBlock({ group }));
		const { p } = ui.node("code");
		expect(p.text).toBe(`${notice}\nthe kept end`);
		expect(p.numbers).toBeUndefined();
		expect(p.start).toBeUndefined();
	});

	test("opening a grouped Markdown preview leaves the other read folded", async () => {
		const group = new ReadGroup({ showContentPreview: true });
		for (const id of ["a", "b"]) {
			group.updateArgs({ path: `${id}.md` }, id);
			group.updateResult(result(`# ${id}\n\nContents`, { contentType: "text/markdown" }), false, id);
		}
		group.seal();
		await using ui = await nativeShell();
		const block = ui.shell.transcript.append(() => ReadGroupBlock({ group }));
		ui.shell.transcript.settle(block);
		const second = ui.node("card", "mb");
		ui.send({ ev: "toggle", sf: ui.sf, id: second.id, collapsed: false });
		expect(ui.node("card", "mb").p.collapsed).toBe(false);
		expect(ui.node("card", "ma").p.collapsed).toBe(true);
	});
}

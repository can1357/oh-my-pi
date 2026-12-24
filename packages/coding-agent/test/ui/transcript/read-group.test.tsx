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
import { USAGE_ITEMS } from "../../../src/modes/view-model/overlays/usage-row";
import { UsageRow } from "../../../src/ui/overlays/panels/usage-row";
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

	test("natively, usage under grouped reads is the row other answers get", async () => {
		const request = {
			usage: { input: 1200, output: 340, cacheRead: 5000, cacheWrite: 0 },
			durationMs: 2000,
			ttftMs: 300,
			timestamp: new Date(2026, 0, 2, 3, 4, 5).getTime(),
			items: new Set(USAGE_ITEMS),
		};
		const read = (group: ReadGroup, id: string) => {
			group.updateArgs({ path: `${id}.ts` }, id);
			group.updateResult(result("x", { displayContent: { text: "x", startLine: 1 } }), false, id);
			group.attachUsage([id], request);
		};
		await using ui = await nativeShell();
		const drawn = (key: string) => {
			const row = ui.node("row", key);
			return { row: row.p, content: row.c.map(id => ui.get(id).p) };
		};
		ui.shell.transcript.append(() => (
			<col>
				<UsageRow {...request} nodeKey="answer" />
			</col>
		));
		const answer = drawn("answer");

		const group = new ReadGroup();
		ui.shell.transcript.append(() => ReadGroupBlock({ group }));
		read(group, "a");
		expect(drawn("u0")).toEqual(answer);
		read(group, "b");
		expect(drawn("u1.0")).toEqual(answer);

		const previews = new ReadGroup({ showContentPreview: true });
		ui.shell.transcript.append(() => ReadGroupBlock({ group: previews }));
		read(previews, "c");
		read(previews, "d");
		expect(drawn("ud")).toEqual(answer);
	});
}

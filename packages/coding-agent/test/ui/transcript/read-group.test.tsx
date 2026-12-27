/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Corpus checks for grouped reads (`transcript/read-group`): a {@link ReadGroup}
 * driven through the recorded steps (args, results, usage, toggles, renames,
 * presenters), its block described against each stage's native tree and
 * painted against its rows.
 */

import { expect, test } from "bun:test";
import { createRoot, isUiNode, type JSXNode, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { RequestUsage } from "../../../src/modes/view-model/overlays/usage-row";
import "../../../src/ui/styles/tools";
import "../../../src/ui/styles/transcript/read-group";
import { ReadGroup, ReadGroupBlock, type ReadResult } from "../../../src/ui/transcript/read-group";
import { hostZone } from "../../../src/utils/host-time";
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

	test("a usage line leaves its time to a terminal that draws past moments, and keeps that form", async () => {
		const timestamp = new Date(2026, 0, 2, 3, 4, 5).getTime();
		const request: RequestUsage = {
			usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
			timestamp,
			items: new Set(["request.stamp", "request.output"]),
		};
		const group = new ReadGroup();
		const read = (id: string) => {
			group.updateArgs({ path: `${id}.ts` }, id);
			group.updateResult(result("ok"), false, id);
			group.attachUsage([id], request);
		};
		await using ui = await nativeShell(undefined, { features: ["ago"] });
		ui.shell.transcript.append(() => ReadGroupBlock({ group }));
		const lines = () =>
			ui
				.children(ui.node("tool"))
				.filter(node => node.p.role === "omp.usage")
				.map(node => JSON.stringify(ui.tree(node.id)));

		read("a");
		const [first] = lines();
		expect(first).toContain('"format":"ago"');
		expect(first).toContain(' 20"');
		expect(first).not.toContain("03:04");

		// An older window joins: only the line added after it names the host's time.
		ui.send({ ev: "features", features: ["aside", "settle"] });
		read("b");
		const [kept, added] = lines();
		expect(kept).toContain('"format":"ago"');
		expect(kept).not.toContain("03:04");
		expect(added).toContain(`2026-01-02 03:04:05 ${hostZone(timestamp)}`);
		expect(added).not.toContain("elapsed");
	});
}

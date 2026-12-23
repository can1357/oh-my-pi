import { expect, test } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/tools/edit";
import { editToolPresenter } from "../../../src/ui/tools/edit";
import { bodyNodes, toolNode } from "./screens";

/** The native `diff` node of an edit call's preview, as Tern receives it. */
function previewDiffNode(argsComplete: boolean): unknown {
	const state = { expanded: false, isPartial: false, argsComplete, executionStarted: false };
	const view = editToolPresenter.call!({ file_path: "/tmp/a.ts", previewDiff: "-1|old\n+1|new" }, state);
	const tree = describeTree(
		toolNode("edit", view, bodyNodes(view?.body), "pending", state),
		staticEnvironment(currentTheme()),
	);
	const find = (node: unknown): unknown => {
		if (typeof node !== "object" || node === null) return undefined;
		if ("k" in node && node.k === "diff") return node;
		const children = "c" in node && Array.isArray(node.c) ? node.c : [];
		for (const child of children) {
			const found = find(child);
			if (found) return found;
		}
		return undefined;
	};
	return find(tree);
}

test("an edit preview's diff streams while its args arrive, so Tern settles its layout once", () => {
	createRoot(dispose => {
		try {
			expect(previewDiffNode(false)).toMatchObject({ k: "diff", p: { stream: true } });
			const done = previewDiffNode(true);
			expect(done).toMatchObject({ k: "diff" });
			expect(done).not.toMatchObject({ p: { stream: true } });
		} finally {
			dispose();
		}
	});
});

test("a partly rejected edit is error-styled yet still shows the diff that landed", () => {
	const state = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };
	const rejected = 'Operation 2 did not match a.ts. Failed fragment: "zzz();" has 0 occurrences.';
	const view = editToolPresenter.result!(
		{
			content: [{ type: "text", text: "[a.ts]\n1:A();" }],
			details: { diff: "-1|a();\n+1|A();", path: "/tmp/a.ts", rejected },
			isError: true,
		},
		state,
		{ path: "/tmp/a.ts" },
	);
	if (!view) throw new Error("no result view");
	expect(view.tone).toBe("error");
	expect(view.term).toMatchObject({
		edit: { cards: [{ phase: "error", body: [{ k: "diff" }, { k: "error", text: rejected }] }] },
	});
});

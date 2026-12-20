import { expect, spyOn, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { createRoot } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/tools/edit";
import type { EditToolDetails } from "../../../src/tools/details/edit";
import type { ToolPresenter } from "../../../src/ui/tools/contract";
import { type EditArgs, editToolPresenter } from "../../../src/ui/tools/edit";
import { bodyNodes, toolNode } from "./presenter-corpus";
import { toolScreenSuite } from "./screens";

// The screen capture fed the renderer a spinner frame until "spinner stopped", even after
// the args completed or while a result streamed; the transcript spins only while args stream.
const capturePresenter: ToolPresenter<EditArgs, EditToolDetails> = {
	...editToolPresenter,
	call(args, state) {
		const view = editToolPresenter.call!(args, state);
		return view && { ...view, term: { ...view.term, spinning: true } };
	},
	result(result, state, args) {
		const view = editToolPresenter.result!(result, state, args);
		return view && state.isPartial ? { ...view, term: { ...view.term, spinning: true } } : view;
	},
};

toolScreenSuite({ dir: "tools/edit", name: "edit", presenter: capturePresenter });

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

test("edit errors shorten home paths in the native and terminal views", () => {
	const home = path.join(os.tmpdir(), "omp-edit-home");
	const target = path.join(home, "repo", "a.txt");
	const spy = spyOn(os, "homedir").mockReturnValue(home);
	const state = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };
	try {
		const previewError = `No changes would be made to ${target}.`;
		const preview = editToolPresenter.call!(
			{ file_path: target },
			{ ...state, renderContext: { editDiffPreview: { error: previewError } } },
		);
		if (!preview) throw new Error("no preview view");
		const previewTree = JSON.stringify(
			describeTree(
				toolNode("edit", preview, bodyNodes(preview.body), "pending", state),
				staticEnvironment(currentTheme()),
			),
		);
		expect(previewTree).toContain("No changes would be made to ~/repo/a.txt.");
		expect(previewTree).not.toContain(previewError);
		expect(preview.term).toMatchObject({
			edit: { cards: [{ body: [{ k: "error", text: expect.stringContaining("~/repo/a.txt") }] }] },
		});

		const resultError = `Update operation requires diff (hunks): ${target} has no diff. No file was changed.`;
		const result = editToolPresenter.result!(
			{
				content: [{ type: "text", text: resultError }],
				details: { diff: "", op: "update", path: target },
				isError: true,
			},
			state,
			{ path: target },
		);
		if (!result) throw new Error("no result view");
		const resultTree = JSON.stringify(
			describeTree(
				toolNode("edit", result, bodyNodes(result.body), "error", state),
				staticEnvironment(currentTheme()),
			),
		);
		expect(resultTree).toContain(
			"Update operation requires diff (hunks): ~/repo/a.txt has no diff. No file was changed.",
		);
		expect(resultTree).not.toContain(resultError);
		expect(result.term).toMatchObject({
			edit: { cards: [{ body: [{ k: "error", text: expect.stringContaining("~/repo/a.txt") }] }] },
		});
	} finally {
		spy.mockRestore();
	}
});

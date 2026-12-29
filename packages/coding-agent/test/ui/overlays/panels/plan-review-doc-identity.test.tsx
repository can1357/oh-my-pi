/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { PlanReview } from "../../../../src/ui/overlays/panels/plan-review";
import { PlanReviewModel } from "../../../../src/ui/overlays/panels/plan-review-model";

interface NativeNode {
	readonly k: string;
	readonly key?: string;
	readonly c?: readonly NativeNode[];
}

/** The key path of every node down to the first `doc`, or undefined. */
function docPath(node: NativeNode, path: string[] = []): string[] | undefined {
	const here = node.key === undefined ? path : [...path, node.key];
	if (node.k === "doc") return here;
	for (const child of node.c ?? []) {
		const found = docPath(child, here);
		if (found) return found;
	}
	return undefined;
}

const PLAN = "# Plan\n\n## One\n\nDo this.\n\n## Two\n\nThen that.\n\n## Three\n\nShip it.\n";

describe("plan review document identity", () => {
	it("keeps the document at the same key path when commenting hides the Contents", () => {
		const env = staticEnvironment(loadThemeSync("dark"));
		const noop = () => {};
		const model = new PlanReviewModel(
			PLAN,
			{ options: [{ id: "exec", label: "Approve" }], initialIndex: 0 },
			{ onPick: noop, onCancel: noop, onCopyPlan: noop, onExternalEditor: noop },
			{ theme: env.theme, size: () => ({ columns: 120, rows: 30 }) },
		);
		model.setNativeHost({ dock: true, doc: true });
		createRoot(dispose => {
			try {
				const [root] = resolveChildren(<PlanReview model={model} />)();
				if (!root) throw new Error("built nothing");
				expect(model.sidebarShown()).toBe(true);
				const before = docPath(describeTree(root, env) as NativeNode);
				expect(before).toEqual(["split", "body", "doc"]);

				model.comment("Do this", PLAN.indexOf("Do this"), "why");
				expect(model.sidebarShown()).toBe(false);
				expect(docPath(describeTree(root, env) as NativeNode)).toEqual(before);
			} finally {
				dispose();
			}
		});
	});
});

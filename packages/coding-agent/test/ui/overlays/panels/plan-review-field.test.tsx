/** @jsxImportSource @oh-my-pi/pi-tui */
/** The plan review's note takes edits made from outside its keys, as dictation makes them. */
import { expect, it } from "bun:test";
import { createRoot, createSurface, type KeyEvent } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { PlanReview } from "../../../../src/ui/overlays/panels/plan-review";
import { PlanReviewModel } from "../../../../src/ui/overlays/panels/plan-review-model";

const press = (id: string): KeyEvent => ({ id, kind: "press", raw: id, ...(id.length === 1 ? { text: id } : {}) });

it("types a dictated phrase into the note being written, wherever the focus rests in the review", () => {
	createRoot(dispose => {
		const noop = () => {};
		const model = new PlanReviewModel(
			"# Plan\n\n## Steps\n\nDo the thing.\n",
			{ options: [{ id: "exec", label: "Approve" }], cancelKey: "ctrl+g" },
			{ onPick: noop, onCancel: noop },
			{ theme: corpusEnvironment("dark").theme, size: () => ({ columns: 100, rows: 30 }) },
		);
		const surface = createSurface(() => ({ layer: <PlanReview model={model} /> }));
		const [review] = surface.layer();
		surface.focus(review!);
		// No note is being written: no field draws, nothing to dictate into.
		expect(surface.editableField()).toBeNull();

		model.focus = "body";
		review!.handlers.onKey!(press("a"));
		expect(model.annotating).toBe(true);
		const field = surface.editableField();
		expect(field?.node.kind).toBe("editor");
		expect(field!.replace(0, 0, "tighten this step")).toBe(true);
		expect(model.draft.text).toBe("tighten this step");
		// The mic stands in for the note's caret while dictation writes into it, and goes with it.
		const rows = () => paintNode(corpusEnvironment("dark"), surface.layer()[0]!, 100).rows.join("\n");
		field!.setCaretGlyph("◉");
		expect(rows()).toContain("tighten this step◉");
		field!.setCaretGlyph(undefined);
		expect(rows()).not.toContain("◉");
		dispose();
	});
});

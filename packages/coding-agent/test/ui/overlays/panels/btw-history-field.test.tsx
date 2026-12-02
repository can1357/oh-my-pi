/** @jsxImportSource @oh-my-pi/pi-tui */
/** The /btw history sheet takes edits made from outside its keys into the follow-up being written. */
import { expect, it, vi } from "bun:test";
import { createRoot, createSurface } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import type { BtwHistoryRecord } from "../../../../src/session/btw-history-model";
import { BtwHistoryPanel } from "../../../../src/ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../../../src/ui/overlays/panels/btw-history-panel-model";

const record: BtwHistoryRecord = {
	id: "root",
	leafId: "main-leaf",
	question: "Original question",
	answer: "Original answer",
	status: "complete",
	createdAt: 1,
	updatedAt: 1,
};

it("types a dictated phrase into the follow-up once the sheet opens one", () => {
	createRoot(dispose => {
		const model = new BtwHistoryModel({
			records: [record],
			onClose: vi.fn(),
			onCopy: vi.fn(),
			onCancel: vi.fn(),
			canFollowUp: () => true,
			onFollowUp: vi.fn(async () => true),
			terminalRows: () => 30,
		});
		// The sheet rebuilds its node on every change: a stable node above it holds the focus, as the overlay does.
		const surface = createSurface(() => ({
			layer: (
				<col>
					<BtwHistoryPanel model={model} />
				</col>
			),
		}));
		const [overlay] = surface.layer();
		surface.focus(overlay!);
		// Reading the answer: no field draws.
		expect(surface.editableField()).toBeNull();

		model.key({ id: "enter", kind: "press", raw: "\r" });
		const field = surface.editableField();
		expect(field?.node.kind).toBe("input");
		expect(field!.replace(0, 0, "why that one")).toBe(true);
		expect(model.composer?.draft.text).toBe("why that one");
		// The sheet redrew the field's node; its place is the same field.
		expect(surface.editableField()).toBe(field);
		expect(surface.editableField()?.text()).toBe("why that one");
		// Toggle dictation shows the mic through the field, as held dictation does through the model.
		const rows = () => paintNode(corpusEnvironment("dark"), surface.layer()[0]!, 100).rows.join("\n");
		field!.setCaretGlyph("◉");
		expect(rows()).toContain("why that one◉");
		field!.setCaretGlyph(undefined);
		expect(rows()).not.toContain("◉");
		dispose();
	});
});

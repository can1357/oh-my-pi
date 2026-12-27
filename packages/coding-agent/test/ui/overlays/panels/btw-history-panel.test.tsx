/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { BtwHistoryRecord } from "../../../../src/session/btw-history-model";
import { BtwHistoryPanel, btwHistorySheet } from "../../../../src/ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../../../src/ui/overlays/panels/btw-history-panel-model";
import { nativeShell } from "../../../helpers/native-shell";

test("in Tern, scroll keys move the open answer and picking another question returns it to the top", async () => {
	const record: BtwHistoryRecord = {
		id: "r1",
		leafId: null,
		question: "Why?",
		answer: "Because.",
		status: "complete",
		createdAt: 1,
		updatedAt: 1,
	};
	await using ui = await nativeShell(undefined, { features: ["scroll"] });
	const model = new BtwHistoryModel({
		records: [record, { ...record, id: "r2" }],
		onClose: () => {},
		onCopy: () => {},
		onCancel: () => {},
		canFollowUp: () => true,
		onFollowUp: async () => true,
		terminalRows: () => 24,
		escapeHides: true,
	});
	ui.shell.overlays.show(() => (
		<overlay {...btwHistorySheet(model)} onKey={key => model.key(key)}>
			<BtwHistoryPanel model={model} />
		</overlay>
	));
	const reader = ui.node("col", "details").id;
	for (const key of ["\x1b[B", "\t", "\x1b[6~", "\x1b[F"]) ui.type(key);
	expect(ui.scrolls()).toEqual(["start", "page-down", "end"].map(by => [reader, by]));
});

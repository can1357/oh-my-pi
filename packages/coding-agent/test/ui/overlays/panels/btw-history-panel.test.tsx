/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import type { BtwHistoryRecord } from "../../../../src/session/btw-history-model";
import type { SideFigureOptions } from "../../../../src/ui/overlays/panels/btw-figures";
import { BtwHistoryPanel, btwHistorySheet } from "../../../../src/ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../../../src/ui/overlays/panels/btw-history-panel-model";
import { keyEvent } from "../../../helpers/input-harness";
import { nativeShell } from "../../../helpers/native-shell";

const RECORD: BtwHistoryRecord = {
	id: "r1",
	leafId: null,
	question: "Why?",
	answer: Array.from({ length: 80 }, (_, index) => `Answer row ${index}`).join("\n\n"),
	status: "complete",
	createdAt: 1,
	updatedAt: 1,
};

/** The history sheet open in Tern as `/btw` shows it. */
async function openHistory(records: readonly BtwHistoryRecord[], figures?: SideFigureOptions) {
	const ui = await nativeShell(undefined, { features: ["scroll"] });
	const model = new BtwHistoryModel({
		records,
		figures,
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
	return { ui, model, reader };
}

test("arrow, page, Home and End keys each scroll the focused answer once in Tern", async () => {
	const { ui, reader } = await openHistory([RECORD, { ...RECORD, id: "r2" }]);
	await using _ = ui;
	ui.type("\t");
	expect(ui.scrolls()).toEqual([]);
	for (const key of ["\x1b[B", "\x1b[6~", "\x1b[A", "\x1b[5~", "\x1b[F", "\x1b[H"]) ui.type(key);
	expect(ui.scrolls()).toEqual(
		["line-down", "page-down", "line-up", "page-up", "end", "start"].map(by => [reader, by]),
	);
});

test("a scroll key reaches Tern when the answer streams in the same frame", async () => {
	const { ui, model, reader } = await openHistory([{ ...RECORD, status: "running" }]);
	await using _ = ui;
	// Through the model: typing on the harness would flush the key's frame before the update.
	model.key(keyEvent("pageDown"));
	model.update([{ ...RECORD, status: "running", answer: `${RECORD.answer}\n\nStreamed row` }]);
	expect(ui.scrolls()).toEqual([[reader, "page-down"]]);
	expect(JSON.stringify(ui.tree(reader))).toContain("Streamed row");
});

test("picking another question scrolls the answer to its top in Tern", async () => {
	const { ui, model, reader } = await openHistory([RECORD, { ...RECORD, id: "r2" }]);
	await using _ = ui;
	ui.type("\x1b[B");
	expect(model.selectedId).toBe("r2");
	expect(ui.scrolls()).toEqual([[reader, "start"]]);
});

test("turning embeds off updates the open answer in Tern", async () => {
	const renderEmbeds = signal(true);
	const { ui, reader } = await openHistory([{ ...RECORD, answer: 'Before\n\n<img src="missing.png" alt="shot">' }], {
		display: {
			showImages: () => true,
			renderSvg: () => true,
			renderEmbeds,
			figureCell: () => undefined,
			figureRows: () => undefined,
		},
		host: { cwd: () => import.meta.dir },
	});
	await using _ = ui;
	expect(JSON.stringify(ui.tree(reader))).not.toContain("<img");
	renderEmbeds.set(false);
	expect(JSON.stringify(ui.tree(reader))).toContain("<img");
});

test("opening and sending a follow-up each jump the answer to its end in Tern", async () => {
	const { ui, model, reader } = await openHistory([RECORD]);
	await using _ = ui;
	ui.type("f");
	expect(ui.scrolls()).toEqual([[reader, "end"]]);
	ui.type("More?");
	await model.submitFollowUp();
	expect(ui.scrolls()).toEqual([
		[reader, "end"],
		[reader, "end"],
	]);
});

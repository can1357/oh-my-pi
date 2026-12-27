import { describe, expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { PlanReviewModel, type PlanReviewOptions } from "../../../../src/ui/overlays/panels/plan-review-model";
import { ensureTheme } from "../../../../src/ui/theme/service";

const PLAN = "# Plan\n\nDo the thing.";

interface ModelSetup {
	checked?: boolean;
	onChange?: (checked: boolean) => void;
	toggle?: boolean;
	refine?: boolean;
}

function makeModel(setup: ModelSetup = {}) {
	ensureTheme();
	const theme = currentTheme();
	const picked: string[] = [];
	const saves: number[] = [];
	const options: PlanReviewOptions = {
		options: [
			{ id: "execute", label: "Approve and execute" },
			{ id: "compact", label: "Approve and compact context" },
		],
		...(setup.refine ? { refine: { id: "refine", label: "Refine plan" } } : {}),
		...(setup.toggle === false
			? {}
			: {
					toggle: {
						label: "Orchestrate execution",
						checked: setup.checked ?? false,
						...(setup.onChange ? { onChange: setup.onChange } : {}),
					},
				}),
	};
	const model = new PlanReviewModel(
		PLAN,
		options,
		{ onPick: id => picked.push(id), onCancel: () => {}, onSave: () => saves.push(1) },
		{ theme: () => theme, size: () => ({ columns: 80, rows: 24 }) },
	);
	return { model, picked, saves, theme };
}

function press(model: PlanReviewModel, key: string): void {
	if (key === "enter") model.key("enter", undefined, "\r");
	else if (key === "space") model.key("space", " ", " ");
	else model.key(key, key, key);
}

function plainRows(model: PlanReviewModel): string[] {
	return model.reference().rows.map(row => Bun.stripANSI(row));
}

function rowOf(model: PlanReviewModel, optionIndex: number): number {
	for (const [row, index] of model.reference().optionRows) if (index === optionIndex) return row;
	throw new Error(`No option row for index ${optionIndex}`);
}

describe("plan review orchestrate toggle row", () => {
	it("lists the toggle, then the approval rows, then Save, and draws the checkbox above the approval", () => {
		const { model, theme } = makeModel();
		const entries = model.entries();

		expect(entries.map(entry => entry.kind)).toEqual(["toggle", "approve", "approve", "save"]);
		const toggle = entries[0]!;
		expect(model.entryLabel(toggle)).toEqual({ label: "Orchestrate execution" });
		expect(model.selected).toBe(1);

		const rows = plainRows(model);
		const unchecked = theme.symbols.symbol("checkbox.unchecked");
		expect(rows.some(row => row.includes("Orchestrate execution") && row.includes(unchecked))).toBe(true);
		expect(rowOf(model, 0)).toBeLessThan(rowOf(model, 1));
	});

	it("flips on Enter, Space, a click and a native pick without committing or picking", () => {
		const changes: boolean[] = [];
		const { model, picked } = makeModel({ onChange: value => changes.push(value) });
		const toggleIndex = model.entries().findIndex(entry => entry.kind === "toggle");
		expect(toggleIndex).toBe(0);
		model.selected = toggleIndex;

		press(model, "enter");
		expect(model.toggleChecked).toBe(true);
		expect(model.committed).toBe(false);
		expect(picked).toEqual([]);

		press(model, "space");
		expect(model.toggleChecked).toBe(false);
		expect(model.committed).toBe(false);

		const frame = model.reference();
		const row = rowOf(model, toggleIndex);
		model.mouse(frame, { row, col: 2, button: "left", action: "press", mods: [] }, row, 2);
		expect(model.toggleChecked).toBe(true);
		expect(model.committed).toBe(false);

		model.pick("options", `o${toggleIndex}`, true);
		expect(model.toggleChecked).toBe(false);
		expect(model.committed).toBe(false);

		model.selected = toggleIndex;
		press(model, "enter");
		press(model, "enter");
		expect(model.toggleChecked).toBe(false);
		expect(model.committed).toBe(false);

		expect(changes).toEqual([true, false, true, false, true, false]);
		expect(picked).toEqual([]);
	});

	it("syncs the checkbox externally without onChange, and approval still commits", () => {
		const changes: boolean[] = [];
		const { model, picked, theme } = makeModel({ onChange: value => changes.push(value) });

		model.setToggleChecked(true);

		expect(model.toggleChecked).toBe(true);
		expect(changes).toEqual([]);
		const checked = theme.symbols.symbol("checkbox.checked");
		expect(plainRows(model).some(row => row.includes("Orchestrate execution") && row.includes(checked))).toBe(true);

		expect(model.selectOption("execute")).toBe(true);
		expect(picked).toEqual(["execute"]);
		expect(model.committed).toBe(true);
	});

	it("flips through the native menu action", () => {
		const changes: boolean[] = [];
		const { model, picked } = makeModel({ onChange: value => changes.push(value) });

		model.action("more", "toggle");

		expect(model.toggleChecked).toBe(true);
		expect(changes).toEqual([true]);
		expect(model.committed).toBe(false);
		expect(picked).toEqual([]);
	});

	it("has no toggle row and ignores Space when no toggle is offered", () => {
		const { model, picked, saves } = makeModel({ toggle: false });

		expect(model.entries().some(entry => entry.kind === "toggle")).toBe(false);
		model.selected = model.entries().length - 1;
		press(model, "space");

		expect(model.committed).toBe(false);
		expect(picked).toEqual([]);
		expect(saves).toEqual([]);
	});

	it("preselects Refine when feedback arrives and returns the cursor to the approval when it clears", () => {
		const { model } = makeModel({ refine: true });
		expect(model.entries().map(entry => entry.kind)).toEqual(["toggle", "approve", "approve", "save"]);

		model.comment("Do the thing.", 0, "Tighten this");
		expect(model.entries().map(entry => entry.kind)).toEqual(["toggle", "refine", "approve", "approve", "save"]);
		expect(model.selected).toBe(1);

		const annotation = model.sections.flatMap(section => section.annotations)[0]!;
		model.setNote(annotation.id, "");
		expect(model.entries().map(entry => entry.kind)).toEqual(["toggle", "approve", "approve", "save"]);
		expect(model.selected).toBe(1);
	});
});

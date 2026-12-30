import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { APPROVE_ARM_MS } from "../../../../src/modes/view-model/overlays/approval-dialog";
import { PlanReviewModel, type PlanReviewOptions } from "../../../../src/ui/overlays/panels/plan-review-model";

const PLAN = "# Plan\n\n## One\n\nShip the change.\n";

function createModel(options: Partial<PlanReviewOptions> = {}, withSave = false) {
	let now = 1_000;
	const picked: string[] = [];
	const saved: string[] = [];
	let cancelled = 0;
	const model = new PlanReviewModel(
		PLAN,
		{
			options: [
				{ id: "execute", label: "Approve and execute", detail: "Start fresh with just the plan" },
				{ id: "keep", label: "Approve and keep context" },
			],
			refine: { id: "refine", label: "Refine plan" },
			now: () => now,
			...options,
		},
		{
			onPick: id => void picked.push(id),
			onCancel: () => {
				cancelled++;
			},
			...(withSave ? { onSave: content => void saved.push(content) } : {}),
		},
		{ theme: signal(loadThemeSync("dark")), size: () => ({ columns: 100, rows: 30 }) },
	);
	return {
		model,
		picked,
		saved,
		cancelled: () => cancelled,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("plan review opening arm delay", () => {
	it("ignores terminal Enter before APPROVE_ARM_MS and approves once armed", () => {
		const { model, picked, advance } = createModel();
		expect(model.key("enter", undefined, "\r")).toBe(true);
		advance(APPROVE_ARM_MS - 1);
		expect(model.key("enter", undefined, "\r")).toBe(true);
		expect(picked).toEqual([]);
		expect(model.committed).toBe(false);

		advance(1);
		expect(model.key("enter", undefined, "\r")).toBe(true);
		expect(picked).toEqual(["execute"]);
		expect(model.committed).toBe(true);
	});

	it("ignores native dock Enter and approve action before APPROVE_ARM_MS, then approves", () => {
		const dock = createModel();
		dock.model.setNativeHost({ dock: true, doc: true });
		expect(dock.model.key("enter", undefined, "\r")).toBe(true);
		expect(dock.model.key("return", undefined, "\n")).toBe(true);
		dock.advance(APPROVE_ARM_MS - 1);
		dock.model.action("main", "approve");
		expect(dock.picked).toEqual([]);
		expect(dock.model.committed).toBe(false);

		dock.advance(1);
		dock.model.key("enter", undefined, "\r");
		expect(dock.picked).toEqual(["execute"]);

		const action = createModel();
		action.model.setNativeHost({ dock: true, doc: true });
		action.advance(APPROVE_ARM_MS);
		action.model.action("main", "approve");
		expect(action.picked).toEqual(["execute"]);
	});

	it("allows cancel, navigation, Save, and external selection immediately on mount", () => {
		const cancel = createModel();
		cancel.model.key("escape", undefined, "\x1b");
		expect(cancel.cancelled()).toBe(1);

		const save = createModel({}, true);
		save.model.key("down", undefined, "\x1b[B");
		save.model.key("down", undefined, "\x1b[B");
		save.model.key("enter", undefined, "\r");
		expect(save.saved).toHaveLength(1);
		expect(save.picked).toEqual([]);
		expect(save.model.committed).toBe(false);

		const remote = createModel();
		expect(remote.model.selectOption("execute")).toBe(true);
		expect(remote.picked).toEqual(["execute"]);
	});
});

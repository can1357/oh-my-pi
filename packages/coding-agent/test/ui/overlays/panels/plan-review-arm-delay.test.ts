import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { APPROVE_ARM_MS } from "../../../../src/modes/view-model/overlays/approval-dialog";
import { PlanReviewModel } from "../../../../src/ui/overlays/panels/plan-review-model";

describe("plan review opening arm delay", () => {
	let now = 0;
	beforeEach(() => {
		now = 1_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function open(dock: boolean) {
		const picked: string[] = [];
		const saved: string[] = [];
		const model = new PlanReviewModel(
			"# Plan\n\n## One\n\nShip the change.\n",
			{ options: [{ id: "execute", label: "Approve and execute" }], refine: { id: "refine", label: "Refine plan" } },
			{ onPick: id => void picked.push(id), onCancel: () => {}, onSave: content => void saved.push(content) },
			{ theme: signal(loadThemeSync("dark")), size: () => ({ columns: 100, rows: 30 }) },
		);
		if (dock) model.setNativeHost({ dock: true, doc: true });
		return { model, picked, saved };
	}

	it.each<[string, boolean, (model: PlanReviewModel) => void]>([
		["terminal Enter", false, model => model.key("enter", undefined, "\r")],
		["native dock Enter", true, model => model.key("enter", undefined, "\r")],
		["the native approve button", true, model => model.action("main", "approve")],
	])("%s approves only once the review has been open for the delay", (_name, dock, approve) => {
		const { model, picked } = open(dock);
		now += APPROVE_ARM_MS - 1;
		approve(model);
		expect(picked).toEqual([]);
		expect(model.notice?.text).toContain("Not approved");
		now += 1;
		approve(model);
		expect(picked).toEqual(["execute"]);
	});

	it("does not delay Save or a pick made for the user by a host", () => {
		const { model, picked, saved } = open(false);
		model.key("down", undefined, "\x1b[B");
		model.key("enter", undefined, "\r");
		expect(saved).toHaveLength(1);
		expect(model.selectOption("execute")).toBe(true);
		expect(picked).toEqual(["execute"]);
	});
});

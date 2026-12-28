import { describe, expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	type PlanReviewAnnotationState,
	PlanReviewModel,
	type PlanReviewOptions,
} from "../../../../src/ui/overlays/panels/plan-review-model";
import { ensureTheme } from "../../../../src/ui/theme/service";

const STEPS = 40;
const PLAN = [
	"# Plan",
	"",
	...Array.from({ length: STEPS }, (_, i) => `- step ${String(i + 1).padStart(2, "0")}`),
].join("\n");

/** Six steps: at 14 rows the whole plan fits, and one more footer row makes the body scroll. */
const FIT_PLAN = ["# Plan", "", ...Array.from({ length: 6 }, (_, i) => `- step 0${i + 1}`)].join("\n");

const SHORT_PLAN = ["# Plan", "", "- step 01", "- step 02", "- step 03"].join("\n");

const RAW: Record<string, string> = {
	end: "\x1b[F",
	up: "\x1b[A",
	down: "\x1b[B",
	enter: "\r",
	pageDown: "\x1b[6~",
};

/** Plan lines longer than the context width: a wider view reflows them past the width the notes are anchored at. */
const LONG_PLAN = [
	"# Plan",
	"",
	...Array.from({ length: STEPS }, (_, i) => {
		const n = String(i + 1).padStart(2, "0");
		return `- step ${n} ${"lorem ipsum dolor sit amet ".repeat(8)}end${n}`;
	}),
].join("\n");

/** Plan lines whose wrapped width changes with the terminal size: each row names its item so the line is identifiable. */
const WIDE_PLAN = [
	"# Plan",
	"",
	...Array.from({ length: STEPS }, (_, i) => {
		const n = String(i + 1).padStart(2, "0");
		return `- step ${n} item${n}-alpha item${n}-beta item${n}-gamma item${n}-delta item${n}-epsilon`;
	}),
].join("\n");

function openReview(
	plan: string = PLAN,
	size: () => { columns: number; rows: number } = () => ({ columns: 80, rows: 24 }),
): PlanReviewModel {
	ensureTheme();
	const theme = currentTheme();
	const options: PlanReviewOptions = { options: [{ id: "approve", label: "Approve" }] };
	const noop = () => {};
	return new PlanReviewModel(plan, options, { onPick: noop, onCancel: noop }, { theme: () => theme, size });
}

/** Press a named key (`end`, `up`, `enter`) or a printable character (`a`). */
function press(model: PlanReviewModel, key: string): void {
	if (RAW[key] !== undefined) model.key(key, undefined, RAW[key]);
	else model.key(key, key, key);
}

/** Type text into the open note editor, one character at a time. */
function type(model: PlanReviewModel, text: string): void {
	for (const ch of text) {
		const { text: current, cursor } = model.draft;
		model.editDraft({ from: cursor, to: cursor, text: ch, cursor: cursor + ch.length, len: current.length });
	}
}

/** The plan line a body annotation is attached to (its context text). */
function contextOf(annotation: PlanReviewAnnotationState["annotations"][number] | undefined): string | undefined {
	return annotation?.target.kind === "line" ? annotation.target.context : undefined;
}

/**
 * The body-region row indexes painted with the selected-row background (the style the annotation cursor uses).
 * Body rows are frame rows 1 … regionRows: row 0 is the frame's top border.
 */
function markedBodyRows(model: PlanReviewModel): number[] {
	ensureTheme();
	const probe = currentTheme().bg("selectedBg", "\u0001");
	const prefix = probe.slice(0, probe.indexOf("\u0001"));
	expect(prefix.length).toBeGreaterThan(0);
	const frame = model.reference();
	const marked: number[] = [];
	frame.rows.slice(1, 1 + frame.regionRows).forEach((row, index) => {
		if (row.includes(prefix)) marked.push(index);
	});
	return marked;
}

/** The cursor's index in the body region: its row in the view, which is where the marker must be painted. */
function cursorBodyRow(model: PlanReviewModel): number {
	const frame = model.reference();
	return model.cursorRow(frame) - model.offsetIn(frame);
}

describe("plan review body annotation reaches the tail", () => {
	it("annotates the final plan line after End", () => {
		const model = openReview();
		press(model, "up"); // Actions → body
		press(model, "end");
		press(model, "a");
		type(model, "last line");
		press(model, "enter");

		const annotations = model.annotationState().annotations;
		expect(annotations).toHaveLength(1);
		expect(annotations[0]!.note).toBe("last line");
		expect(contextOf(annotations[0])).toContain(`step ${STEPS}`);
	});

	it("a page scroll puts the annotation back on the visible top row", () => {
		const model = openReview();
		press(model, "up"); // Actions → body
		press(model, "pageDown");
		press(model, "pageDown");
		const frame = model.reference();
		const top = frame.body.anchors[model.offsetIn(frame)]!.context;
		press(model, "a");
		type(model, "paged");
		press(model, "enter");

		const annotations = model.annotationState().annotations;
		expect(annotations).toHaveLength(1);
		expect(contextOf(annotations[0])).toBe(top);
	});

	it("an external plan edit puts the annotation back on the top row", () => {
		const model = openReview();
		press(model, "up");
		press(model, "end");
		model.setPlanContent(PLAN);
		press(model, "a");
		type(model, "after edit");
		press(model, "enter");

		const annotations = model.annotationState().annotations;
		expect(annotations).toHaveLength(1);
		expect(contextOf(annotations[0])).toContain("Plan");
	});

	it("Down walks the annotation cursor to the final row before leaving the body", () => {
		const model = openReview();
		press(model, "up"); // Actions → body
		const last = model.reference().body.anchors.length - 1;
		// From the top the cursor moves one row per Down; the scroll stops at the last page first.
		let presses = 0;
		while (model.focus === "body") {
			press(model, "down");
			presses++;
		}
		expect(model.focus).toBe("actions");
		expect(presses).toBe(last + 1);
	});

	it("a width shrink puts the annotation on the top visible row, not the walked-to line", () => {
		let size = { columns: 120, rows: 24 };
		const model = openReview(WIDE_PLAN, () => size);
		press(model, "up"); // Actions → body
		const target = model.reference().body.anchors.findIndex(anchor => anchor.context.includes("step 15"));
		for (let i = 0; i < target; i++) press(model, "down");

		size = { columns: 40, rows: 24 };
		const frame = model.reference();
		const top = frame.body.anchors[model.offsetIn(frame)]!.context;
		press(model, "a");
		type(model, "after resize");
		press(model, "enter");

		const annotations = model.annotationState().annotations;
		expect(annotations).toHaveLength(1);
		expect(annotations[0]!.note).toBe("after resize");
		expect(contextOf(annotations[0])).toBe(top);
	});

	it("a width increase past the context width puts the annotation on the top visible row", () => {
		let size = { columns: 80, rows: 24 };
		const model = openReview(LONG_PLAN, () => size);
		press(model, "up"); // Actions → body
		const target = model.reference().body.anchors.findIndex(anchor => anchor.context.includes("step 10"));
		for (let i = 0; i < target; i++) press(model, "down");

		size = { columns: 200, rows: 24 };
		const frame = model.reference();
		const top = frame.body.anchors[model.offsetIn(frame)]!.context;
		press(model, "a");
		type(model, "after widen");
		press(model, "enter");

		const annotations = model.annotationState().annotations;
		expect(annotations).toHaveLength(1);
		expect(contextOf(annotations[0])).toBe(top);
	});

	it("a height shrink puts the annotation on the top visible row, not the walked-to line", () => {
		let size = { columns: 80, rows: 50 };
		const model = openReview(WIDE_PLAN, () => size);
		press(model, "up"); // Actions → body
		const target = model.reference().body.anchors.findIndex(anchor => anchor.context.includes("step 29"));
		for (let i = 0; i < target; i++) press(model, "down");

		size = { columns: 80, rows: 16 };
		const frame = model.reference();
		const top = frame.body.anchors[model.offsetIn(frame)]!.context;
		press(model, "a");
		type(model, "after shrink");
		press(model, "enter");

		const annotations = model.annotationState().annotations;
		expect(annotations).toHaveLength(1);
		expect(contextOf(annotations[0])).toBe(top);
	});

	it("a save notice that shrinks the body puts the annotation on the top visible row, not the walked-to line", () => {
		const model = openReview(FIT_PLAN, () => ({ columns: 80, rows: 14 }));
		press(model, "up"); // Actions → body
		while (model.focus === "body") press(model, "down");
		press(model, "up");
		model.setSaveNotice("Saved plan");
		const frame = model.reference();
		const top = frame.body.anchors[model.offsetIn(frame)]!.context;
		press(model, "a");
		type(model, "after save");
		press(model, "enter");

		const annotations = model.annotationState().annotations;
		expect(annotations).toHaveLength(1);
		expect(contextOf(annotations[0])).toBe(top);
	});

	it("annotates every plan line by walking up from the final line", () => {
		const annotated = new Set<string>();
		for (let up = 0; up < STEPS; up++) {
			const model = openReview();
			press(model, "up");
			press(model, "end");
			for (let i = 0; i < up; i++) press(model, "up");
			press(model, "a");
			type(model, `note ${up}`);
			press(model, "enter");
			const step = /step \d+/.exec(contextOf(model.annotationState().annotations[0]) ?? "")?.[0];
			if (step) annotated.add(step);
		}
		const every = Array.from({ length: STEPS }, (_, i) => `step ${String(i + 1).padStart(2, "0")}`);
		expect([...annotated].sort()).toEqual(every.sort());
	});
});

describe("plan review annotation cursor is marked in the body", () => {
	it("(a) marks the cursor row after Down on a plan that scrolls", () => {
		const model = openReview();
		press(model, "up"); // Actions → body
		press(model, "down");
		expect(markedBodyRows(model)).toEqual([cursorBodyRow(model)]);
	});

	it("(b) marks the cursor row after End, after Up, and on the top row", () => {
		const model = openReview();
		press(model, "up"); // Actions → body
		press(model, "end");
		expect(markedBodyRows(model)).toEqual([cursorBodyRow(model)]);
		press(model, "up");
		press(model, "up");
		expect(markedBodyRows(model)).toEqual([cursorBodyRow(model)]);
		while (cursorBodyRow(model) > 0) press(model, "up");
		expect(markedBodyRows(model)).toEqual([0]);
	});

	it("(c) on a plan that fits, Down moves the marker to the next visible row and Up brings it back", () => {
		const model = openReview(SHORT_PLAN);
		press(model, "up"); // Actions → body
		expect(markedBodyRows(model)).toEqual([0]);
		press(model, "down");
		expect(model.focus).toBe("body");
		expect(model.cursorRow(model.reference())).toBe(1);
		expect(markedBodyRows(model)).toEqual([1]);
		press(model, "up");
		expect(markedBodyRows(model)).toEqual([0]);
	});
});

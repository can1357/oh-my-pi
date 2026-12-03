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

const RAW: Record<string, string> = { end: "\x1b[F", up: "\x1b[A", enter: "\r", pageDown: "\x1b[6~" };

function openReview(): PlanReviewModel {
	ensureTheme();
	const theme = currentTheme();
	const options: PlanReviewOptions = { options: [{ id: "approve", label: "Approve" }] };
	const noop = () => {};
	return new PlanReviewModel(
		PLAN,
		options,
		{ onPick: noop, onCancel: noop },
		{ theme: () => theme, size: () => ({ columns: 80, rows: 24 }) },
	);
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

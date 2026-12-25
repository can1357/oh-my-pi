/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { TutorCourse } from "../../../src/tutor/course";
import { TutorMap, TutorMapModel } from "../../../src/ui/dock/tutor";

const env = staticEnvironment(loadThemeSync("dark"));
const course: TutorCourse = {
	id: "optics",
	topic: "Optics",
	target: 4,
	created: "",
	updated: "",
	notes: "",
	preferences: [],
	subskills: [
		{ name: "Reflection", level: 2, group: "Light" },
		{ name: "Lenses", level: 5 },
		{ name: "Dispersion", level: 0, group: "Light" },
	],
};
function paint(model: TutorMapModel, width = 80): string[] {
	return createRoot(dispose => {
		try {
			const [root] = resolveChildren(<TutorMap model={model} />)();
			return root ? paintNode(env, root, width).rows.map(row => stripEscapes(row).trimEnd()) : [];
		} finally {
			dispose();
		}
	});
}

test("inactive course leaves the dock empty", () => {
	expect(paint(new TutorMapModel())).toEqual([]);
});
test("map shows grouped levels, target attainment and capped overall progress", () => {
	const model = new TutorMapModel();
	model.course.set(course);
	const [header, heading, first, second, last] = paint(model);
	expect(header).toMatch(/Tutor Optics .*50%/);
	expect(heading).toBe("Light");
	expect(first).toMatch(/Reflection .*2\/5$/);
	expect(second).toMatch(/Dispersion .*0\/5$/);
	expect(last).toMatch(/Lenses .*5\/5 .+/);
});
test("narrow maps truncate wide user text without losing the level", () => {
	const model = new TutorMapModel();
	const name = "Long\t技能".repeat(12);
	model.course.set({ ...course, subskills: [{ name, level: 3 }] });
	const rows = paint(model, 30);
	for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(30);
	expect(rows[1]).toMatch(/Long.*… .*3\/5$/);
	expect(rows[1]).not.toContain("\t");
});
test("collapsed maps show only overall progress", () => {
	const model = new TutorMapModel();
	model.course.set(course);
	model.expanded.set(false);
	expect(paint(model)).toEqual([expect.stringMatching(/Tutor Optics .*50%/)]);
});
test("course without an outline shows a pending note", () => {
	const model = new TutorMapModel();
	model.course.set({ ...course, subskills: [] });
	expect(paint(model)).toEqual([expect.stringMatching(/Tutor Optics .*0%/), "outline pending"]);
});

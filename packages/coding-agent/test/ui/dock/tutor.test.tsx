/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, resolveChildren, setNativeRenderingForTest } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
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
	terms: [],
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

/** The native tree of the map, as JSON text. */
function native(model: TutorMapModel): string {
	setNativeRenderingForTest(true);
	try {
		return createRoot(dispose => {
			try {
				const [root] = resolveChildren(<TutorMap model={model} />)();
				return root ? JSON.stringify(describeTree(root, env)) : "";
			} finally {
				dispose();
			}
		});
	} finally {
		setNativeRenderingForTest(false);
	}
}

test("the native footer is one line when folded, with the reason as its tooltip, and a line per subskill unfolded", () => {
	const model = new TutorMapModel();
	model.course.set({
		...course,
		subskills: [{ ...course.subskills[0], evidence: "Measured angles" }, ...course.subskills.slice(1)],
	});
	model.focus.set("Reflection");
	const folded = native(model);
	// One row: the course, its progress, and the subskill in focus with a single bar.
	expect(folded.match(/"k":"row"/g)).toHaveLength(1);
	expect(folded.match(/"k":"progress"/g)).toHaveLength(1);
	// Tern insets and styles job lines in every chat style; it has no look for the terminal's role.
	expect(folded).toContain('"role":"omp.hud.jobs"');
	expect(folded).toContain('"role":"omp.hud.job"');
	expect(folded).not.toContain("omp.widget.tutor");
	for (const text of ["Optics", "50%", "Reflection", "2/5", "follows along"]) expect(folded).toContain(text);
	expect(folded).toContain('"title":"Measured angles"');
	expect(folded).not.toContain("Dispersion");

	model.expanded.set(true);
	const unfolded = native(model);
	expect(unfolded.match(/"k":"progress"/g)).toHaveLength(3);
	for (const text of ["Light", "Dispersion", "Lenses"]) expect(unfolded).toContain(text);
});

test("inactive course leaves the dock empty", () => {
	expect(paint(new TutorMapModel())).toEqual([]);
});
test("unfolded map shows grouped levels, target attainment and capped overall progress", () => {
	const model = new TutorMapModel();
	model.expanded.set(true);
	model.course.set({ ...course, terms: [{ term: "ray", meaning: "light path" }] });
	const [header, heading, first, second, last] = paint(model);
	expect(header).toMatch(/Tutor Optics .*50% .*1 of 3 at target · 1 term/);
	expect(heading.trim()).toBe("Light");
	expect(first).toMatch(/Reflection .*2\/5 +follows along/);
	expect(second).toMatch(/Dispersion .*0\/5 +new to it/);
	expect(last).toMatch(/Lenses .*5\/5 \S+ +teaches it/);
	const column = (line: string) => visibleWidth(line.split(/[━─]/, 1)[0]);
	expect([column(first), column(second)]).toEqual([column(last), column(last)]);
});
test("narrow maps truncate wide user text without losing the level", () => {
	const model = new TutorMapModel();
	const name = "Long\t技能".repeat(12);
	model.expanded.set(true);
	model.course.set({ ...course, subskills: [{ name, level: 3 }] });
	const rows = paint(model, 30);
	for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(30);
	expect(rows[1]).toMatch(/Long.*… .*3\/5$/);
	expect(rows[1]).not.toContain("\t");
	expect(rows[0]).toContain("75%");
});
test("by default the map is its header plus the subskill in focus and its evidence; unfolding shows the rest", () => {
	const model = new TutorMapModel();
	model.course.set({
		...course,
		subskills: [{ ...course.subskills[0], evidence: "Measured\nangles" }, ...course.subskills.slice(1)],
	});
	model.focus.set("Reflection");
	const compact = paint(model);
	expect(compact).toHaveLength(3);
	expect(compact[0]).toMatch(/Tutor Optics .*50%/);
	expect(compact[1]).toMatch(/› Reflection .*2\/5/);
	expect(compact[2].trim()).toBe("Measured angles");
	model.expanded.set(true);
	const rows = paint(model);
	const active = rows.findIndex(line => line.includes("› Reflection"));
	expect(rows[active + 1].trim()).toBe("Measured angles");
	expect(rows.some(line => line.includes("Dispersion"))).toBe(true);
	expect(rows.some(line => line.includes("Lenses"))).toBe(true);
});
test("long outlines show ten adjacent skills around the focus and count the rest", () => {
	const model = new TutorMapModel();
	model.expanded.set(true);
	model.course.set({ ...course, subskills: Array.from({ length: 24 }, (_, i) => ({ name: `Skill ${i}`, level: 1 })) });
	model.focus.set("Skill 20");
	const rows = paint(model);
	expect(rows.filter(row => row.includes("1/5"))).toHaveLength(10);
	expect(rows.join("\n")).toMatch(/Skill 19[^\n]*\n.*› Skill 20[^\n]*\n.*Skill 21/);
	expect(rows.at(-1)?.trim()).toBe("+14 more · /tutor for all");
});
test("a folded map with no subskill in focus shows only overall progress", () => {
	const model = new TutorMapModel();
	model.course.set(course);
	expect(paint(model)).toEqual([expect.stringMatching(/Tutor Optics .*50%/)]);
});
test("course without an outline shows a pending note", () => {
	const model = new TutorMapModel();
	model.course.set({ ...course, subskills: [] });
	expect(paint(model)).toEqual([
		expect.stringMatching(/Tutor Optics .*0%/),
		expect.stringMatching(/outline pending$/),
	]);
});

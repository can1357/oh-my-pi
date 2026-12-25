import { expect, test } from "bun:test";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { TutorDashboardResult } from "../../../../src/modes/view-model/apps/tutor";
import type { TutorCourse } from "../../../../src/tutor/course";
import { TutorDashboard } from "../../../../src/ui/apps/tutor/dashboard";
import { TutorDashboardModel } from "../../../../src/ui/apps/tutor/model";
import { paintAppRows } from "../harness";

const env = staticEnvironment(loadThemeSync("dark"));
function course(id: string, skill: string, level: number): TutorCourse {
	return {
		id,
		topic: id,
		subskills: [{ name: skill, level, group: "Basics" }],
		terms: [],
		target: 4,
		created: "2026-03-02",
		updated: "2026-03-03",
		preferences: ["Use examples"],
		notes: "",
	};
}
async function dashboard(courses = [course("Algebra", "Factoring", 2), course("Geology", "Strata", 4)], height = 24) {
	const removed: string[] = [];
	const results: TutorDashboardResult[] = [];
	const model = new TutorDashboardModel(
		{
			activeId: "Algebra",
			list: async () => courses,
			remove: async id => {
				removed.push(id);
				courses = courses.filter(c => c.id !== id);
			},
		},
		{ rows: () => height, onClose: r => results.push(r) },
	);
	await model.load();
	return { model, results, removed, paint: (width = 80) => paintAppRows(() => TutorDashboard({ model }), env, width) };
}
test("empty catalog explains how to start a course", async () => {
	expect((await dashboard([])).paint()).toContain("No courses yet. Start one with /tutor <topic>.");
});
test("selection changes the course map without hiding other courses", async () => {
	const { model, paint } = await dashboard();
	const first = paint().join("\n");
	expect(first).toMatch(/Algebra.*50%.*active/);
	expect(first).toMatch(/Geology.*100%.*done/);
	expect(first).toMatch(/Basics\n.*2\/5.*Factoring/);
	expect(first).toContain("Use examples");
	model.key("down");
	const second = paint().join("\n");
	expect(second).toContain("Strata");
	expect(second).not.toContain("Factoring");
});
test("resume returns the selected id and escape chooses nothing", async () => {
	const { model, results } = await dashboard();
	model.key("down");
	model.key("enter");
	expect(results).toEqual([{ action: "resume", id: "Geology" }]);
	const other = await dashboard();
	other.model.key("escape");
	expect(other.results).toEqual([undefined]);
});
test("moving cancels delete; confirming removes only the selected course", async () => {
	const { model, removed, paint } = await dashboard();
	model.key("d");
	expect(paint().join("\n")).toContain("Press d again to delete Algebra");
	expect(removed).toEqual([]);
	model.key("down");
	model.key("d");
	expect(removed).toEqual([]);
	model.key("d");
	await createRoot(dispose => {
		const repainted = Promise.withResolvers<void>();
		effect(() => {
			if (!model.courses().some(course => course.id === "Geology")) repainted.resolve();
		});
		return repainted.promise.finally(dispose);
	});
	expect(removed).toEqual(["Geology"]);
	const text = paint().join("\n");
	expect(text).not.toContain("Geology");
	expect(text).toContain("Factoring");
});
test("narrow screen keeps the selected course on-screen and bounds every row", async () => {
	const { model, paint } = await dashboard(
		Array.from({ length: 12 }, (_, i) => course(`Course ${i} ${"日本語".repeat(25)}`, "wide\t skill", 2)),
		8,
	);
	for (let i = 0; i < 11; i++) model.key("j");
	const rows = paint(40);
	expect(rows).toHaveLength(8);
	expect(rows.join("\n")).toContain("Course 11");
	for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(40);
});

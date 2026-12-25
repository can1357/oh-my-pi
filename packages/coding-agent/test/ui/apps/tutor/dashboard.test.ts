import { expect, test } from "bun:test";
import { createRoot, effect, isUiNode, jsx, setNativeRenderingForTest } from "@oh-my-pi/pi-tui";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { TutorDashboardResult } from "../../../../src/modes/view-model/apps/tutor";
import type { TutorCourse } from "../../../../src/tutor/course";
import { presentTutorDashboard, TutorDashboard } from "../../../../src/ui/apps/tutor";
import { createModeTerminal } from "../../../helpers/mode-terminal";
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
			hasConversation: async known => known.session !== undefined,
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
test("a course with an earlier conversation asks which way to resume; one without resumes at once", async () => {
	const taught = { ...course("Algebra", "Factoring", 2), session: "/sessions/algebra.jsonl" };
	const { model, results, paint } = await dashboard([taught, course("Geology", "Strata", 4)]);
	model.key("enter");
	expect(results).toEqual([]);
	const asked = paint(100).join("\n");
	expect(asked).toContain("Continue that conversation");
	expect(asked).toContain("Start fresh from my progress");
	// Esc goes back to the list instead of closing it.
	model.key("escape");
	expect(results).toEqual([]);
	expect(paint(100).join("\n")).not.toContain("Continue that conversation");
	model.key("enter");
	model.key("enter");
	expect(results).toEqual([{ action: "resume", id: "Algebra", conversation: true }]);

	const fresh = await dashboard([taught]);
	fresh.model.key("enter");
	fresh.model.action("resume-fresh");
	expect(fresh.results).toEqual([{ action: "resume", id: "Algebra" }]);
});
test("moving cancels delete; confirming removes only the selected course", async () => {
	const { model, removed, paint } = await dashboard();
	model.key("d");
	expect(paint().join("\n")).toContain("Delete Algebra?");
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
test("a click selects a course, activating it resumes it, and the bar's controls do what the keys do", async () => {
	const { model, results, removed } = await dashboard();
	model.select("Geology", false);
	expect(model.selected()).toBe(1);
	expect(results).toEqual([]);
	expect(model.buttons().map(button => button.id)).toEqual(["resume", "delete", "close"]);

	// Delete asks first: the bar turns into the confirmation, and declining deletes nothing.
	model.action("delete");
	expect(model.buttons().map(button => button.id)).toEqual(["delete-confirm", "delete-cancel"]);
	model.action("delete-cancel");
	expect(removed).toEqual([]);
	expect(model.buttons().map(button => button.id)).toEqual(["resume", "delete", "close"]);

	model.select("Algebra", true);
	expect(results).toEqual([{ action: "resume", id: "Algebra" }]);
	model.action("close");
	expect(results).toEqual([{ action: "resume", id: "Algebra" }, undefined]);
});
function paintBlock(model: TutorDashboardModel, width: number) {
	return createRoot(dispose => {
		try {
			const node = TutorDashboard({ model });
			if (!isUiNode(node)) throw new Error("dashboard did not return a node");
			return paintNode(env, node, width);
		} finally {
			dispose();
		}
	});
}
test.each([80, 60])("each resume choice remains clickable at %i columns", async width => {
	const taught = { ...course("Algebra", "Factoring", 2), session: "/sessions/algebra.jsonl" };
	for (const [act, key, face] of [
		["resume-conversation", "enter", "[ Continue that conversation enter ]"],
		["resume-fresh", "n", "[ Start fresh from my progress n ]"],
		["resume-cancel", "escape", "[ Back esc ]"],
	] as const) {
		const click = await dashboard([taught], 8);
		const keyboard = await dashboard([taught], 8);
		click.model.key("enter");
		keyboard.model.key("enter");
		const block = paintBlock(click.model, width);
		const hit = block.hits?.find(entry => entry.act === act);
		if (!hit?.act) throw new Error(`No hit for ${act}`);
		expect(Bun.stripANSI(block.rows[hit.row]!).slice(hit.col, hit.col + hit.width)).toBe(face);
		expect(Bun.stripANSI(block.rows.at(-1)!)).toContain("Esc back");
		click.model.action(hit.act);
		keyboard.model.key(key);
		expect(click.results).toEqual(keyboard.results);
		expect(click.paint(width)).toEqual(keyboard.paint(width));
	}
});
test("Page Down reveals the next skill in a long outline and Page Up restores the first page", async () => {
	const algebra = course("Algebra", "Factoring", 2);
	algebra.subskills = Array.from({ length: 20 }, (_, i) => ({ name: `Skill ${i}`, level: 0 }));
	const { model, paint } = await dashboard([algebra], 8);
	const before = paint();
	expect(before.join("\n")).not.toContain("Skill 2");
	model.key("pageDown");
	expect(paint().join("\n")).toContain("Skill 2");
	model.key("pageUp");
	expect(paint()).toEqual(before);
});
test("a focus request under the dashboard waits until the dashboard receives Escape", async () => {
	const term = createModeTerminal();
	const shell = term.frame.shell;
	try {
		await term.start();
		const closed = presentTutorDashboard(shell, {
			list: async () => [],
			hasConversation: async () => false,
			remove: async () => {},
		});
		const dashboardFocus = shell.focused();
		const slot = shell.dock.slot("ask");
		slot.set(() => jsx("input", {}));
		const ask = slot.view();
		if (!isUiNode(ask)) throw new Error("Missing ask input");
		shell.focus(ask);
		expect(shell.focused()).toBe(dashboardFocus);
		term.press("escape");
		await closed;
		expect(shell.focused()).toBe(ask);
	} finally {
		await shell.stop();
		shell.surface.dispose();
		term.dispose();
	}
});
test("the terminal screen has a click target on every course row and every control", async () => {
	const { model } = await dashboard();
	const block = paintBlock(model, 80);
	const rows = block.rows.map(row => Bun.stripANSI(row));
	const hits = block.hits ?? [];
	// Each course's hit lies on the row that names it.
	for (const id of ["Algebra", "Geology"]) {
		const hit = hits.find(entry => entry.item === id);
		expect(rows[hit!.row]).toContain(id);
	}
	// Each control's hit covers exactly its own face on the bar.
	const faces = hits
		.filter(entry => entry.act !== undefined)
		.map(entry => [entry.act, rows[entry.row]!.slice(entry.col, entry.col + entry.width)]);
	expect(faces).toEqual([
		["resume", "[ Resume enter ]"],
		["delete", "[ Delete d ]"],
		["close", "[ Close esc ]"],
	]);
});
test("the native sheet lists courses, draws the selected one's subskills as bars and offers the three controls", async () => {
	const { model } = await dashboard();
	setNativeRenderingForTest(true);
	try {
		const tree = createRoot(dispose => {
			try {
				const node = TutorDashboard({ model });
				if (!isUiNode(node)) throw new Error("dashboard did not return a node");
				return JSON.stringify(describeTree(node, env));
			} finally {
				dispose();
			}
		});
		// A report sheet's body, not the terminal screen's role.
		expect(tree).toContain("omp.report.body");
		expect(tree).not.toContain("omp.app.tutor");
		// Both courses are list rows with their progress; only the selected one's subskill is drawn, as a bar.
		expect(tree).toContain("Algebra");
		expect(tree).toContain("Geology");
		expect(tree).toContain("50%");
		expect(tree).toContain("Factoring");
		expect(tree).not.toContain("Strata");
		expect(tree).toContain('"progress"');
		expect(tree).not.toContain("░");
		for (const control of ["Resume", "Delete", "Close"]) expect(tree).toContain(control);
	} finally {
		setNativeRenderingForTest(false);
	}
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

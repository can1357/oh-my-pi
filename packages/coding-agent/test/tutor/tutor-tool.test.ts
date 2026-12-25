import { describe, expect, it } from "bun:test";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { TutorCourse } from "@oh-my-pi/pi-coding-agent/tutor/course";
import { createCourse, loadCourse, saveCourse } from "@oh-my-pi/pi-coding-agent/tutor/store";
import { TutorTool, type TutorToolInput } from "@oh-my-pi/pi-coding-agent/tutor/tools/tutor-tool";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A TutorTool over a real course file in `agentDir`, with the session's active course in memory. */
async function harness(agentDir: string, options: { active?: boolean } = {}) {
	let course: TutorCourse | undefined = await createCourse("TCP", "/work", agentDir);
	const id = course.id;
	if (options.active === false) course = undefined;
	const session = {
		settings: { getAgentDir: () => agentDir },
		getTutorCourse: () => course,
		setTutorCourse: (next: TutorCourse) => {
			course = next;
		},
	} as unknown as ToolSession;
	const tool = new TutorTool(session);
	return {
		id,
		run: (params: TutorToolInput) => tool.execute("call", params),
		active: () => course,
		stored: () => loadCourse(id, agentDir),
	};
}

describe("tutor tool", () => {
	it("stores an outline, and a later outline keeps the levels of subskills it retains", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path());
		await t.run({ op: "outline", subskills: [{ name: "Handshake" }, { name: "Slow start", group: "Congestion" }] });
		await t.run({ op: "level", subskill: "slow start", level: 3 });
		await t.run({
			op: "outline",
			subskills: [{ name: "Slow start", group: "Congestion" }, { name: "Fast retransmit" }],
			target: 5,
		});
		// `level` addresses a subskill by name, so one name in two branches is refused, not merged.
		await expect(
			t.run({
				op: "outline",
				subskills: [
					{ name: "Basics", group: "Syntax" },
					{ name: "basics", group: "Tooling" },
				],
			}),
		).rejects.toThrow("unique");
		const stored = await t.stored();
		expect(stored?.target).toBe(5);
		expect(stored?.subskills).toEqual([
			{ name: "Slow start", level: 3, group: "Congestion" },
			{ name: "Fast retransmit", level: 0 },
		]);
		expect(t.active()).toEqual(stored);
	});

	it("rejects a level for an unknown subskill, naming the ones it has, and a level out of range", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path());
		await t.run({ op: "outline", subskills: [{ name: "Handshake" }] });
		await expect(t.run({ op: "level", subskill: "Windowing", level: 2 })).rejects.toThrow("Handshake");
		await expect(t.run({ op: "level", subskill: "Handshake", level: 6 })).rejects.toThrow("0 to 5");
		expect((await t.stored())?.subskills).toEqual([{ name: "Handshake", level: 0 }]);
	});

	it("builds on the file as the user edited it, not on the copy the session holds", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path());
		await t.run({ op: "outline", subskills: [{ name: "Handshake" }] });
		const edited = (await t.stored())!;
		await saveCourse({ ...edited, subskills: [{ name: "Handshake", level: 4 }] }, dir.path());

		await t.run({ op: "note", text: "Handshake:\n  traced by hand" });
		const stored = await t.stored();
		expect(stored?.subskills).toEqual([{ name: "Handshake", level: 4 }]);
		expect(stored?.notes).toBe("- Handshake: traced by hand");
	});

	it("records a preference once", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path());
		await t.run({ op: "prefer", text: "answers as a/b/c" });
		await t.run({ op: "prefer", text: "answers as a/b/c" });
		expect((await t.stored())?.preferences).toEqual(["answers as a/b/c"]);
	});

	it("refuses to run while tutor mode is off", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path(), { active: false });
		await expect(t.run({ op: "get" })).rejects.toThrow("not active");
	});
});

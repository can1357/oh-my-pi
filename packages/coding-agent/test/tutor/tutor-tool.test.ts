import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import type { TutorCourse } from "@oh-my-pi/pi-coding-agent/tutor/course";
import { createCourse, getTutorDir, loadCourse, saveCourse } from "@oh-my-pi/pi-coding-agent/tutor/store";
import {
	TutorTool,
	type TutorToolInput,
	type TutorToolSession,
} from "@oh-my-pi/pi-coding-agent/tutor/tools/tutor-tool";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A TutorTool over a real course file in `agentDir`, with the session's active course in memory. */
async function harness(agentDir: string, options: { active?: boolean; interview?: boolean; cancelled?: boolean } = {}) {
	let course: TutorCourse | undefined =
		options.active === false ? undefined : await createCourse("TCP", "/work", agentDir);
	let seen: boolean | undefined;
	const session: TutorToolSession = {
		cwd: "/work",
		settings: { getAgentDir: () => agentDir },
		getTutorCourse: () => course,
		setTutorCourse: (next, options) => {
			course = next;
			seen = options?.seen;
		},
		isTutorInterviewLive: () => options.interview === true,
		startTutorCourse: next => {
			if (options.cancelled) return false;
			course = next;
			return true;
		},
	};
	const tool = new TutorTool(session);
	return {
		seen: () => seen,
		run: (params: TutorToolInput) => tool.execute("call", params),
		active: () => course,
		stored: async () => course && loadCourse(course.id, agentDir),
	};
}

describe("tutor tool", () => {
	it("stores an outline, and a later outline keeps the levels of subskills it retains", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path());
		await t.run({ op: "outline", subskills: [{ name: "Handshake" }, { name: "Slow start", group: "Congestion" }] });
		await t.run({ op: "level", subskill: "slow start", level: 3, because: "predicted the next window" });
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
			{ name: "Slow start", level: 3, group: "Congestion", evidence: "predicted the next window" },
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

	it("keeps every change when the model sends several calls at once", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path());
		await t.run({ op: "outline", subskills: [{ name: "Handshake" }, { name: "Windowing" }] });
		await Promise.all([
			t.run({ op: "define", term: "SYN", text: "the segment that opens a connection" }),
			t.run({ op: "define", term: "ACK", text: "the number of the next byte expected" }),
			t.run({ op: "level", subskill: "Handshake", level: 2, because: "identified the SYN" }),
			t.run({ op: "note", text: "Handshake: traced by hand" }),
		]);
		const stored = await t.stored();
		expect(stored?.terms.map(entry => entry.term)).toEqual(["SYN", "ACK"]);
		expect(stored?.subskills[0]).toEqual({ name: "Handshake", level: 2, evidence: "identified the SYN" });
		expect(stored?.notes).toBe("- Handshake: traced by hand");
	});

	it("keeps the earned level and its evidence when a level change has no fresh reason", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path());
		await t.run({ op: "outline", subskills: [{ name: "Handshake" }] });
		await t.run({ op: "level", subskill: "Handshake", level: 2, because: "identified the SYN" });
		await t.run({ op: "level", subskill: "Handshake", level: 2 });
		for (const because of [undefined, " \t"]) {
			await expect(t.run({ op: "level", subskill: "Handshake", level: 3, because })).rejects.toThrow(ToolError);
		}
		expect((await t.stored())?.subskills).toEqual([{ name: "Handshake", level: 2, evidence: "identified the SYN" }]);
	});

	it("marks an edited term meaning unseen even when get returns its name", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path());
		await t.run({ op: "define", term: "ACK", text: "original meaning" });
		await t.run({ op: "get" });
		expect(t.seen()).toBe(true);
		const file = Bun.file(path.join(getTutorDir(dir.path()), `${t.active()!.id}.md`));
		await Bun.write(file, (await file.text()).replace("original meaning", "corrected meaning"));
		await t.run({ op: "get" });
		expect(t.seen()).toBe(false);
		expect(t.active()?.terms[0]?.meaning).toBe("corrected meaning");
	});

	it("leaves broken nested YAML untouched rather than dropping course history to append a note", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path());
		const file = Bun.file(path.join(getTutorDir(dir.path()), `${t.active()!.id}.md`));
		const broken = "---\ntopic: TCP\nsubskills:\n  - name: [unfinished\n---\nold notes\n";
		await Bun.write(file, broken);
		const result = t.run({ op: "note", text: "new note" });
		await expect(result).rejects.toThrow(ToolError);
		await expect(result).rejects.toThrow("tcp.md has front matter that is not valid YAML; fix it by hand");
		expect(await file.text()).toBe(broken);
	});

	it.each([
		{ interview: false, cancelled: false, error: "Tutor mode is not active." },
		{ interview: true, cancelled: true, error: "The interview was cancelled; no course was created." },
	])("leaves no course file when create fails: $error", async ({ interview, cancelled, error }) => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path(), { active: false, interview, cancelled });
		await expect(t.run({ op: "create", topic: "TCP", subskills: [{ name: "Handshake" }] })).rejects.toThrow(error);
		expect(await Bun.file(path.join(getTutorDir(dir.path()), "tcp.md")).exists()).toBe(false);
		expect(t.active()).toBeUndefined();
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

	it("creates the interview's course with its outline, goal and preferences, and only while none is active", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path(), { active: false, interview: true });
		await t.run({
			op: "create",
			topic: "Rust lifetimes",
			goal: "read borrow-checker errors without guessing",
			target: 5,
			subskills: [{ name: "Borrowing" }, { name: "Elision", group: "Annotations" }],
			preferences: ["typed answers", "typed answers", "no exercises"],
		});
		const started = t.active();
		expect(started).toMatchObject({
			topic: "Rust lifetimes",
			goal: "read borrow-checker errors without guessing",
			target: 5,
			cwd: "/work",
			subskills: [
				{ name: "Borrowing", level: 0 },
				{ name: "Elision", level: 0, group: "Annotations" },
			],
			preferences: ["typed answers", "no exercises"],
		});
		expect(await loadCourse(started!.id, dir.path())).toEqual(started);
		await expect(t.run({ op: "create", topic: "Again", subskills: [{ name: "x" }] })).rejects.toThrow(
			"already active",
		);
	});

	it("reports a level step with its reason, keeps the reason on the subskill, and stores a term once", async () => {
		using dir = TempDir.createSync("omp-tutor-tool-");
		const t = await harness(dir.path());
		await t.run({ op: "outline", subskills: [{ name: "Handshake" }] });
		const stepped = await t.run({ op: "level", subskill: "Handshake", level: 3, because: "traced SYN/ACK by hand" });
		expect(stepped.details?.change).toEqual({
			subskill: "Handshake",
			from: 0,
			to: 3,
			because: "traced SYN/ACK by hand",
		});
		await t.run({ op: "define", term: "MSS", text: "largest segment a side accepts", subskill: "handshake" });
		await t.run({ op: "define", term: "mss", text: "largest payload one segment may carry" });
		const stored = await t.stored();
		expect(stored?.subskills).toEqual([{ name: "Handshake", level: 3, evidence: "traced SYN/ACK by hand" }]);
		expect(stored?.terms).toEqual([{ term: "mss", meaning: "largest payload one segment may carry" }]);
	});
});

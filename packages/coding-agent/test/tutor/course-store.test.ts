import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	courseProgress,
	parseCourse,
	serializeCourse,
	type TutorCourse,
	tutorCourseSignature,
} from "@oh-my-pi/pi-coding-agent/tutor/course";
import {
	createCourse,
	deleteCourse,
	getTutorDir,
	listCourses,
	loadCourse,
	saveCourse,
	updateCourseInTurn,
} from "@oh-my-pi/pi-coding-agent/tutor/store";
import { tutorTermGroups } from "../../src/ui/overlays/panels/tutor-terms";
import { TempDir } from "@oh-my-pi/pi-utils";

const course: TutorCourse = {
	id: "tcp",
	topic: "TCP: congestion control",
	goal: "debug a stalled transfer from a packet capture",
	target: 4,
	cwd: "/work/net",
	created: "2026-01-01T00:00:00.000Z",
	updated: "2026-01-02T00:00:00.000Z",
	subskills: [
		{ name: "Handshake", level: 4, evidence: "traced SYN/ACK by hand" },
		{ name: "Slow start", level: 2, group: "Congestion" },
	],
	terms: [
		{ term: "cwnd", meaning: "how much the sender may have in flight: unacked", subskill: "Slow start" },
		{ term: "RTT", meaning: "round-trip time" },
	],
	preferences: ["answers as a/b/c", "no code: exercises"],
	notes: "- Handshake: traced SYN/ACK by hand.",
};

describe("course files", () => {
	it("read back what was written: goal, branches, evidence, terms, preferences and notes", () => {
		expect(parseCourse("tcp", serializeCourse(course))).toEqual(course);
	});

	it("tolerate hand edits: out-of-range levels are clamped and broken entries skipped", () => {
		const edited = [
			"---",
			"topic: Git internals",
			"target: 9",
			"subskills:",
			"  - name: Objects",
			"    level: 12",
			"  - level: 3",
			"  - name: Refs",
			'    level: "2"',
			"terms:",
			"  - term: blob",
			"  - term: tree",
			"    meaning: a directory listing",
			"---",
			"notes here",
		].join("\n");
		expect(parseCourse("git", edited)).toMatchObject({
			topic: "Git internals",
			target: 5,
			subskills: [
				{ name: "Objects", level: 5 },
				{ name: "Refs", level: 2 },
			],
			terms: [{ term: "tree", meaning: "a directory listing" }],
			preferences: [],
			notes: "notes here",
		});
	});

	it("keep the session they were last taught in without it counting as a change to the course", () => {
		const base = parseCourse("optics", "---\ntopic: Optics\n---\n");
		if (!base) throw new Error("course did not parse");
		const linked = parseCourse("optics", serializeCourse({ ...base, session: "/sessions/a.jsonl" }));
		expect(linked?.session).toBe("/sessions/a.jsonl");
		// The session re-sends the mode's context when the signature moves; a new session link must not.
		expect(tutorCourseSignature({ ...base, session: "/sessions/a.jsonl" })).toBe(tutorCourseSignature(base));
	});
	it("are not courses without a topic", () => {
		expect(parseCourse("stray", "# Just a note\n")).toBeUndefined();
	});

	it("group terms under each course's topic for the all-courses view, skipping courses without any", () => {
		const other: TutorCourse = {
			...course,
			id: "sql",
			topic: "SQL\tjoins",
			terms: [{ term: "key", meaning: "id\u001b[31m" }],
		};
		const empty: TutorCourse = { ...course, id: "git", topic: "Git", terms: [] };
		// One course in a lesson: no heading.
		expect(tutorTermGroups([course], false)).toEqual([{ terms: course.terms }]);
		const all = tutorTermGroups([other, empty, course], true);
		expect(all.map(group => group.topic)).toEqual(["SQL   joins", "TCP: congestion control"]);
		// Course text reaches the screen without tabs or escape sequences.
		expect(all[0]!.terms).toEqual([{ term: "key", meaning: "id" }]);
		expect(tutorTermGroups([empty], true)).toEqual([]);
	});

	it("count progress toward the target, so a level above it adds nothing", () => {
		const subskills = [
			{ name: "a", level: 5 },
			{ name: "b", level: 2 },
		];
		expect(courseProgress({ target: 4, subskills })).toBe(6 / 8);
		expect(courseProgress({ target: 4, subskills: [] })).toBe(0);
	});
});

describe("course store", () => {
	afterEach(() => {
		setSystemTime();
	});

	it("gives two courses on one topic separate files and lists the latest first", async () => {
		using dir = TempDir.createSync("omp-tutor-store-");
		const agentDir = dir.path();
		const first = await createCourse("Rust lifetimes", "/work", agentDir);
		const second = await createCourse("Rust lifetimes", "/work", agentDir);
		expect(second.id).not.toBe(first.id);

		setSystemTime(new Date("2040-01-01T00:00:00.000Z"));
		await saveCourse({ ...first, subskills: [{ name: "Borrowing", level: 1 }] }, agentDir);
		const listed = await listCourses(agentDir);
		expect(listed.map(entry => entry.id)).toEqual([first.id, second.id]);
		expect(listed[0]!.subskills).toEqual([{ name: "Borrowing", level: 1 }]);
	});

	it("reads nothing through an id that points outside the tutor folder", async () => {
		using dir = TempDir.createSync("omp-tutor-store-");
		const agentDir = dir.path();
		await Bun.write(path.join(agentDir, "outside.md"), "---\ntopic: Outside\n---\n");
		expect(await loadCourse("../outside", agentDir)).toBeUndefined();
		expect(await deleteCourse("../outside", agentDir)).toBe(false);
		expect(await Bun.file(path.join(agentDir, "outside.md")).exists()).toBe(true);
	});

	it("skips files that are not courses and survives a missing folder", async () => {
		using dir = TempDir.createSync("omp-tutor-store-");
		const agentDir = dir.path();
		expect(await listCourses(agentDir)).toEqual([]);
		await Bun.write(path.join(getTutorDir(agentDir), "readme.md"), "not a course\n");
		const made = await createCourse("SQL joins", undefined, agentDir);
		expect((await listCourses(agentDir)).map(entry => entry.id)).toEqual([made.id]);
	});

	it.skipIf(process.platform === "win32")(
		"keeps the course owner-only from creation through replacement",
		async () => {
			using dir = TempDir.createSync("omp-tutor-store-");
			const course = await createCourse("SQL joins", undefined, dir.path());
			const file = path.join(getTutorDir(dir.path()), `${course.id}.md`);
			expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
			await saveCourse({ ...course, notes: "practice left joins" }, dir.path());
			expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		},
	);

	it("does not resurrect a course when deletion is requested during an update", async () => {
		using dir = TempDir.createSync("omp-tutor-store-");
		const course = await createCourse("SQL joins", undefined, dir.path());
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const update = updateCourseInTurn(course.id, dir.path(), async (stored, save) => {
			started.resolve();
			await resume.promise;
			return save({ ...stored!, notes: "practice left joins" });
		});
		await started.promise;
		const deletion = deleteCourse(course.id, dir.path());
		resume.resolve();
		await update;
		expect(await deletion).toBe(true);
		expect(await loadCourse(course.id, dir.path())).toBeUndefined();
		await expect(saveCourse(course, dir.path())).rejects.toThrow("no longer exists");
		expect(await loadCourse(course.id, dir.path())).toBeUndefined();
	});

	it("deletes a course once", async () => {
		using dir = TempDir.createSync("omp-tutor-store-");
		const agentDir = dir.path();
		const made = await createCourse("SQL joins", undefined, agentDir);
		expect(await deleteCourse(made.id, agentDir)).toBe(true);
		expect(await loadCourse(made.id, agentDir)).toBeUndefined();
		expect(await deleteCourse(made.id, agentDir)).toBe(false);
	});
});

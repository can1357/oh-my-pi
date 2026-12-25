import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import * as path from "node:path";
import { courseProgress, parseCourse, serializeCourse, type TutorCourse } from "@oh-my-pi/pi-coding-agent/tutor/course";
import {
	createCourse,
	deleteCourse,
	getTutorDir,
	listCourses,
	loadCourse,
	saveCourse,
} from "@oh-my-pi/pi-coding-agent/tutor/store";
import { TempDir } from "@oh-my-pi/pi-utils";

const course: TutorCourse = {
	id: "tcp",
	topic: "TCP: congestion control",
	target: 4,
	cwd: "/work/net",
	created: "2026-01-01T00:00:00.000Z",
	updated: "2026-01-02T00:00:00.000Z",
	subskills: [
		{ name: "Handshake", level: 4 },
		{ name: "Slow start", level: 2, group: "Congestion" },
	],
	preferences: ["answers as a/b/c", "no code: exercises"],
	notes: "- Handshake: traced SYN/ACK by hand.",
};

describe("course files", () => {
	it("read back what was written, branches, preferences and notes included", () => {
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
			"    level: -2",
			"---",
			"notes here",
		].join("\n");
		expect(parseCourse("git", edited)).toMatchObject({
			topic: "Git internals",
			target: 5,
			subskills: [
				{ name: "Objects", level: 5 },
				{ name: "Refs", level: 0 },
			],
			preferences: [],
			notes: "notes here",
		});
	});

	it("are not courses without a topic", () => {
		expect(parseCourse("stray", "# Just a note\n")).toBeUndefined();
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

	it("skips files that are not courses and survives a missing folder", async () => {
		using dir = TempDir.createSync("omp-tutor-store-");
		const agentDir = dir.path();
		expect(await listCourses(agentDir)).toEqual([]);
		await Bun.write(path.join(getTutorDir(agentDir), "readme.md"), "not a course\n");
		const made = await createCourse("SQL joins", undefined, agentDir);
		expect((await listCourses(agentDir)).map(entry => entry.id)).toEqual([made.id]);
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

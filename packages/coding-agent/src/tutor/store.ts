import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEexist, isEnoent, slugify } from "@oh-my-pi/pi-utils";
import { parseCourse, serializeCourse, TUTOR_DEFAULT_TARGET, type TutorCourse } from "./course";

/** Folder holding one markdown file per course. */
export function getTutorDir(agentDir: string = getAgentDir()): string {
	return path.join(agentDir, "tutor");
}

function coursePath(id: string, agentDir?: string): string {
	return path.join(getTutorDir(agentDir), `${id}.md`);
}

/** Whether `id` names a file directly inside the tutor folder. Ids also arrive from session files, which may be crafted. */
function isCourseId(id: string): boolean {
	return id !== "" && !id.startsWith(".") && id === path.basename(id) && !id.includes("\\");
}

/** The course stored under `id`, or `undefined` when there is none or its file is not a course. */
export async function loadCourse(id: string, agentDir?: string): Promise<TutorCourse | undefined> {
	if (!isCourseId(id)) return undefined;
	try {
		return parseCourse(id, await Bun.file(coursePath(id, agentDir)).text());
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** Every stored course, most recently updated first. */
export async function listCourses(agentDir?: string): Promise<TutorCourse[]> {
	let names: string[];
	try {
		names = await fs.readdir(getTutorDir(agentDir));
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const courses = await Promise.all(
		names.filter(name => name.endsWith(".md")).map(name => loadCourse(name.slice(0, -3), agentDir)),
	);
	return courses
		.filter((course): course is TutorCourse => course !== undefined)
		.sort((a, b) => b.updated.localeCompare(a.updated));
}

/** Store `course` with a fresh `updated` time and return it. The file is replaced whole. */
export async function saveCourse(course: TutorCourse, agentDir?: string): Promise<TutorCourse> {
	if (!isCourseId(course.id)) throw new Error(`Invalid course id: ${course.id}`);
	const saved = { ...course, updated: new Date().toISOString() };
	const target = coursePath(course.id, agentDir);
	const staging = `${target}.${process.pid}.tmp`;
	await Bun.write(staging, serializeCourse(saved));
	await fs.rename(staging, target);
	return saved;
}

/** Start an empty course on `topic` under an id no other course has. */
export async function createCourse(topic: string, cwd: string | undefined, agentDir?: string): Promise<TutorCourse> {
	const base = slugify(topic, { maxLength: 48 }) || "course";
	const now = new Date().toISOString();
	await fs.mkdir(getTutorDir(agentDir), { recursive: true });
	for (let attempt = 1; ; attempt++) {
		const id = attempt === 1 ? base : `${base}-${attempt}`;
		const course: TutorCourse = {
			id,
			topic,
			target: TUTOR_DEFAULT_TARGET,
			cwd,
			created: now,
			updated: now,
			subskills: [],
			preferences: [],
			notes: "",
		};
		try {
			await fs.writeFile(coursePath(id, agentDir), serializeCourse(course), { flag: "wx" });
			return course;
		} catch (error) {
			if (!isEexist(error)) throw error;
		}
	}
}

/** Remove a course; returns whether it existed. */
export async function deleteCourse(id: string, agentDir?: string): Promise<boolean> {
	if (!isCourseId(id)) return false;
	try {
		await fs.rm(coursePath(id, agentDir));
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	FrontmatterError,
	getAgentDir,
	isEexist,
	isEnoent,
	sanitizeText,
	slugify,
	withFileLock,
} from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../utils/atomic-file";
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
	return readCourse(id, coursePath(id, agentDir), "read");
}

export class InvalidCourseYamlError extends Error {}

async function readCourse(id: string, file: string, mode: "read" | "update"): Promise<TutorCourse | undefined> {
	try {
		return parseCourse(id, await Bun.file(file).text(), mode);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		if (error instanceof FrontmatterError) {
			throw new InvalidCourseYamlError(
				`${sanitizeText(file)} has front matter that is not valid YAML; fix it by hand`,
			);
		}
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

/** Replace an existing, valid course file. */
export function saveCourse(course: TutorCourse, agentDir?: string): Promise<TutorCourse> {
	return updateCourseInTurn(course.id, agentDir, (_stored, save) => save(course));
}

/** The last read-change-write in flight for each course file. */
const courseUpdates = new Map<string, Promise<unknown>>();

/** Preserve call order here and exclude writers in other omp processes for the entire transaction. */
async function inCourseTurn<T>(
	id: string,
	agentDir: string | undefined,
	update: (file: string) => Promise<T>,
): Promise<T> {
	if (!isCourseId(id)) throw new Error(`Invalid course id: ${sanitizeText(id)}`);
	const key = coursePath(id, agentDir);
	const run = (courseUpdates.get(key) ?? Promise.resolve()).then(async () => {
		await fs.mkdir(getTutorDir(agentDir), { recursive: true });
		return withFileLock(key, () => update(key));
	});
	const settled = run.catch(() => {});
	courseUpdates.set(key, settled);
	void settled.then(() => {
		if (courseUpdates.get(key) === settled) courseUpdates.delete(key);
	});
	return run;
}

/** Read the current file and optionally replace it, holding the same lock until the callback finishes. */
export function updateCourseInTurn<T>(
	id: string,
	agentDir: string | undefined,
	update: (stored: TutorCourse | undefined, save: (course: TutorCourse) => Promise<TutorCourse>) => Promise<T>,
): Promise<T> {
	return inCourseTurn(id, agentDir, async file => {
		const stored = await readCourse(id, file, "update");
		return update(stored, async course => {
			if (!stored) throw new Error("The course no longer exists or has no topic.");
			if (course.id !== id) throw new Error("Cannot save a different course in this transaction.");
			const saved = { ...course, updated: new Date().toISOString() };
			await writeFileAtomically(file, serializeCourse(saved));
			return saved;
		});
	});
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
			terms: [],
			preferences: [],
			notes: "",
		};
		try {
			await fs.writeFile(coursePath(id, agentDir), serializeCourse(course), { flag: "wx", mode: 0o600 });
			return course;
		} catch (error) {
			if (!isEexist(error)) throw error;
		}
	}
}

/** Remove a course; returns whether it existed. */
export async function deleteCourse(id: string, agentDir?: string): Promise<boolean> {
	if (!isCourseId(id)) return false;
	return inCourseTurn(id, agentDir, async file => {
		try {
			await fs.rm(file);
			return true;
		} catch (error) {
			if (isEnoent(error)) return false;
			throw error;
		}
	});
}

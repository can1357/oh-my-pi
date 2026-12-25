import { YAML } from "bun";
import { parseFrontmatter } from "@oh-my-pi/pi-utils";

/** Highest level a subskill can reach. */
export const TUTOR_MAX_LEVEL = 5;
/** Level every subskill must reach for a course to finish, unless the user asks for full mastery. */
export const TUTOR_DEFAULT_TARGET = 4;

/** What each level means, indexed by level. */
export const TUTOR_LEVEL_LABELS: readonly string[] = [
	"new to it",
	"has met it",
	"follows along",
	"does it with help",
	"does it alone",
	"teaches it",
];

/** One thing the course teaches. `group` names its branch when the outline is a two-level tree. */
export interface TutorSubskill {
	name: string;
	level: number;
	group?: string;
	/** What the user did that earned the current level, in one line. */
	evidence?: string;
}

/** A word the course defined, once the user needed it. */
export interface TutorTerm {
	term: string;
	meaning: string;
	/** Subskill that introduced it. */
	subskill?: string;
}

/** A course, as stored in one markdown file: front matter for the fields below, `notes` as the body. */
export interface TutorCourse {
	/** File name without `.md`. */
	id: string;
	topic: string;
	/** What the user wants to be able to do at the end, in their words. */
	goal?: string;
	target: number;
	/** Folder the course was started in. */
	cwd?: string;
	/** File of the session the course was last taught in: its conversation can be continued. */
	session?: string;
	/** ISO timestamps. */
	created: string;
	updated: string;
	subskills: TutorSubskill[];
	terms: TutorTerm[];
	/** Standing requests about format, pace, scope or style, in the user's words. */
	preferences: string[];
	/** What has been covered, as markdown. */
	notes: string;
}

/** A level as hand-edited YAML may hold it: a number, or a number in quotes. */
function clampLevel(value: unknown, fallback: number): number {
	const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
	const level = typeof parsed === "number" && Number.isFinite(parsed) ? Math.round(parsed) : fallback;
	return Math.min(TUTOR_MAX_LEVEL, Math.max(0, level));
}

/** A scalar as text; YAML reads an unquoted `topic: 2024` as a number. */
function text(value: unknown): string | undefined {
	const raw = typeof value === "number" ? String(value) : value;
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** Read a course file. A file with no topic is not a course; every other field tolerates hand edits. */
export function parseCourse(id: string, content: string): TutorCourse | undefined {
	const { frontmatter, body } = parseFrontmatter(content, { rawKeys: true, level: "off" });
	const topic = text(frontmatter.topic);
	if (!topic) return undefined;
	const subskills: TutorSubskill[] = [];
	if (Array.isArray(frontmatter.subskills)) {
		for (const entry of frontmatter.subskills) {
			if (!entry || typeof entry !== "object") continue;
			const record = entry as Record<string, unknown>;
			const name = text(record.name);
			if (!name) continue;
			const group = text(record.group);
			const evidence = text(record.evidence);
			subskills.push({
				name,
				level: clampLevel(record.level, 0),
				...(group ? { group } : {}),
				...(evidence ? { evidence } : {}),
			});
		}
	}
	const terms: TutorTerm[] = [];
	if (Array.isArray(frontmatter.terms)) {
		for (const entry of frontmatter.terms) {
			if (!entry || typeof entry !== "object") continue;
			const record = entry as Record<string, unknown>;
			const term = text(record.term);
			const meaning = text(record.meaning);
			if (!term || !meaning) continue;
			const subskill = text(record.subskill);
			terms.push({ term, meaning, ...(subskill ? { subskill } : {}) });
		}
	}
	const preferences = Array.isArray(frontmatter.preferences)
		? frontmatter.preferences.flatMap(entry => text(entry) ?? [])
		: [];
	const created = text(frontmatter.created) ?? new Date(0).toISOString();
	return {
		id,
		topic,
		goal: text(frontmatter.goal),
		target: Math.max(1, clampLevel(frontmatter.target, TUTOR_DEFAULT_TARGET)),
		cwd: text(frontmatter.cwd),
		session: text(frontmatter.session),
		created,
		updated: text(frontmatter.updated) ?? created,
		subskills,
		terms,
		preferences,
		notes: body,
	};
}

/** Write a course as markdown that {@link parseCourse} reads back unchanged. */
export function serializeCourse(course: TutorCourse): string {
	const frontmatter = YAML.stringify(
		{
			topic: course.topic,
			...(course.goal ? { goal: course.goal } : {}),
			target: course.target,
			...(course.cwd ? { cwd: course.cwd } : {}),
			...(course.session ? { session: course.session } : {}),
			created: course.created,
			updated: course.updated,
			subskills: course.subskills.map(skill => ({
				name: skill.name,
				level: skill.level,
				...(skill.group ? { group: skill.group } : {}),
				...(skill.evidence ? { evidence: skill.evidence } : {}),
			})),
			terms: course.terms.map(entry => ({
				term: entry.term,
				meaning: entry.meaning,
				...(entry.subskill ? { subskill: entry.subskill } : {}),
			})),
			preferences: course.preferences,
		},
		null,
		2,
	).trimEnd();
	const notes = course.notes.trim();
	return `---\n${frontmatter}\n---\n${notes ? `\n${notes}\n` : ""}`;
}

/** Everything a course teaches from, so not when or where it was last stored: equal signatures mean the same state. */
export function tutorCourseSignature(course: TutorCourse): string {
	return serializeCourse({ ...course, updated: "", session: undefined });
}

/** Share of the way to the target across all subskills, 0 to 1. A course without an outline is at 0. */
export function courseProgress(course: Pick<TutorCourse, "subskills" | "target">): number {
	if (course.subskills.length === 0) return 0;
	let reached = 0;
	for (const skill of course.subskills) reached += Math.min(skill.level, course.target);
	return reached / (course.subskills.length * course.target);
}

/** Whether every subskill has reached the course's target. */
export function courseComplete(course: Pick<TutorCourse, "subskills" | "target">): boolean {
	return course.subskills.length > 0 && course.subskills.every(skill => skill.level >= course.target);
}

/** The subskill named `name`, ignoring case and surrounding space. */
export function findSubskill(course: Pick<TutorCourse, "subskills">, name: string): TutorSubskill | undefined {
	const wanted = name.trim().toLowerCase();
	return course.subskills.find(skill => skill.name.toLowerCase() === wanted);
}

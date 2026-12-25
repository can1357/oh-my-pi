import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolTier } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import tutorDescription from "../../prompts/tools/tutor.md" with { type: "text" };
import type { ToolSession } from "../../tools";
import { ToolError } from "../../tools/tool-errors";
import { findSubskill, TUTOR_MAX_LEVEL, type TutorCourse, type TutorSubskill } from "../course";
import { loadCourse, saveCourse } from "../store";

const tutorSchema = type({
	op: type("'outline' | 'level' | 'note' | 'prefer' | 'get'").describe("course operation"),
	"subskills?": type({
		name: type("string").describe("subskill name"),
		"group?": type("string").describe("branch the subskill belongs to"),
	})
		.array()
		.describe("the course's subskills, in teaching order"),
	"target?": type("number.integer").describe("level every subskill must reach, 1-5"),
	"subskill?": type("string").describe("name of the subskill to set"),
	"level?": type("number.integer").describe("level 0-5"),
	"text?": type("string").describe("note or preference text"),
});

export type TutorToolInput = typeof tutorSchema.infer;

/** Tutor operation outcome displayed in the transcript: the course without its notes. */
export interface TutorToolDetails {
	op: TutorToolInput["op"];
	course: TutorCourse;
}

/** Most subskills an outline may hold; the progress map draws one row for each. */
const MAX_SUBSKILLS = 24;
/** Longest subskill or branch name, and longest note or preference, in characters. */
const MAX_NAME_LENGTH = 80;
const MAX_TEXT_LENGTH = 400;

function requireLevel(value: number | undefined, name: string, min: number): number {
	if (value === undefined || !Number.isInteger(value) || value < min || value > TUTOR_MAX_LEVEL) {
		throw new ToolError(`${name} must be an integer from ${min} to ${TUTOR_MAX_LEVEL}`);
	}
	return value;
}

function requireText(value: string | undefined, op: string): string {
	const text = value?.replace(/\s+/g, " ").trim();
	if (!text) throw new ToolError(`text is required when op=${op}`);
	if (text.length > MAX_TEXT_LENGTH) throw new ToolError(`text must be at most ${MAX_TEXT_LENGTH} characters`);
	return text;
}

function requireName(value: string, what: string): string {
	const name = value.replace(/\s+/g, " ").trim();
	if (!name) throw new ToolError(`${what} must not be empty`);
	if (name.length > MAX_NAME_LENGTH) throw new ToolError(`${what} must be at most ${MAX_NAME_LENGTH} characters`);
	return name;
}

/** `course` with `params` applied; `get` returns it unchanged. */
function applyOp(course: TutorCourse, params: TutorToolInput): TutorCourse {
	switch (params.op) {
		case "get":
			return course;
		case "outline": {
			const subskills: TutorSubskill[] = [];
			for (const entry of params.subskills ?? []) {
				const name = requireName(entry.name, "subskill name");
				// `level` addresses a subskill by name alone, so names are unique across branches.
				if (findSubskill({ subskills }, name)) throw new ToolError(`subskill names must be unique: ${name}`);
				const group = entry.group?.trim() ? requireName(entry.group, "group") : undefined;
				subskills.push({ name, level: findSubskill(course, name)?.level ?? 0, ...(group ? { group } : {}) });
			}
			if (subskills.length === 0) throw new ToolError("subskills is required when op=outline");
			if (subskills.length > MAX_SUBSKILLS) {
				throw new ToolError(`an outline holds at most ${MAX_SUBSKILLS} subskills; merge some`);
			}
			const target = params.target === undefined ? course.target : requireLevel(params.target, "target", 1);
			return { ...course, subskills, target };
		}
		case "level": {
			const wanted = params.subskill?.trim();
			const skill = wanted ? findSubskill(course, wanted) : undefined;
			if (!skill) {
				const known = course.subskills.map(entry => entry.name).join(", ") || "none; set the outline first";
				throw new ToolError(`subskill must name one of the course's subskills (${known})`);
			}
			const level = requireLevel(params.level, "level", 0);
			return {
				...course,
				subskills: course.subskills.map(entry => (entry === skill ? { ...entry, level } : entry)),
			};
		}
		case "note": {
			const line = `- ${requireText(params.text, "note")}`;
			return { ...course, notes: course.notes ? `${course.notes}\n${line}` : line };
		}
		case "prefer": {
			const preference = requireText(params.text, "prefer");
			return course.preferences.includes(preference)
				? course
				: { ...course, preferences: [...course.preferences, preference] };
		}
	}
}

/** One-line-per-subskill summary the model reads back after each operation. */
export function describeCourse(course: TutorCourse): string {
	const lines = [`Course: ${course.topic} (target ${course.target}/${TUTOR_MAX_LEVEL})`];
	for (const skill of course.subskills) {
		lines.push(`- ${skill.group ? `${skill.group} / ` : ""}${skill.name}: ${skill.level}/${TUTOR_MAX_LEVEL}`);
	}
	if (course.subskills.length === 0) lines.push("- No outline yet.");
	if (course.preferences.length > 0) lines.push(`Preferences: ${course.preferences.join("; ")}`);
	return lines.join("\n");
}

export class TutorTool implements AgentTool<typeof tutorSchema, TutorToolDetails> {
	readonly name = "tutor";
	/** Ops touch only the course file under the agent directory: `get` reads it, the rest rewrite it. */
	readonly approval = (args: unknown): ToolTier =>
		args !== null && typeof args === "object" && "op" in args && args.op === "get" ? "read" : "write";
	readonly label = "Tutor";
	readonly description = prompt.render(tutorDescription);
	readonly parameters = tutorSchema;
	readonly strict = true;
	readonly intent = "omit" as const;
	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	async execute(_toolCallId: string, params: TutorToolInput): Promise<AgentToolResult<TutorToolDetails>> {
		const active = this.#session.getTutorCourse?.();
		if (!active) throw new ToolError("Tutor mode is not active.");
		const agentDir = this.#session.settings.getAgentDir();
		// The file is the course: the user may have edited it since the last call.
		const stored = await loadCourse(active.id, agentDir);
		// The user can leave the mode or delete the course while this call waits on the disk.
		if (!stored || this.#session.getTutorCourse?.()?.id !== active.id) {
			throw new ToolError(stored ? "Tutor mode is not active." : "The course was deleted.");
		}
		const next = applyOp(stored, params);
		const course = next === stored ? stored : await saveCourse(next, agentDir);
		this.#session.setTutorCourse?.(course);
		const notes = params.op === "get" && course.notes ? `\n\nNotes:\n${course.notes}` : "";
		return {
			content: [{ type: "text", text: `${describeCourse(course)}${notes}` }],
			details: { op: params.op, course: { ...course, notes: "" } },
		};
	}
}

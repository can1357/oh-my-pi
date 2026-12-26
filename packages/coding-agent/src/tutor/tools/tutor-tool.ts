import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolTier } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import tutorDescription from "../../prompts/tools/tutor.md" with { type: "text" };
import type { ToolSession } from "../../tools";
import { ToolError } from "../../tools/tool-errors";
import {
	findSubskill,
	TUTOR_MAX_LEVEL,
	type TutorCourse,
	tutorCourseSignature,
	type TutorSubskill,
	type TutorTerm,
} from "../course";
import { createCourse, deleteCourse, InvalidCourseYamlError, saveCourse, updateCourseInTurn } from "../store";

const subskillsSchema = type({
	name: type("string").describe("subskill name"),
	"group?": type("string").describe("branch the subskill belongs to"),
})
	.array()
	.describe("the course's subskills, in teaching order");

const tutorSchema = type({
	op: type("'create' | 'outline' | 'level' | 'define' | 'note' | 'prefer' | 'get'").describe("course operation"),
	"topic?": type("string").describe("create: what the course teaches"),
	"goal?": type("string").describe("create: what the user wants to be able to do at the end"),
	"preferences?": type("string").array().describe("create: the user's standing requests, in their words"),
	"subskills?": subskillsSchema,
	"target?": type("number.integer").describe("level every subskill must reach, 1-5"),
	"subskill?": type("string").describe("level: the subskill to set; define: the one that introduced the term"),
	"level?": type("number.integer").describe("level 0-5"),
	"because?": type("string").describe("level: what the user did that earned it, in one line"),
	"term?": type("string").describe("define: the word"),
	"text?": type("string").describe("define: the meaning; note / prefer: the text"),
});

export type TutorToolInput = typeof tutorSchema.infer;

export type TutorToolSession = Pick<
	ToolSession,
	"cwd" | "getTutorCourse" | "setTutorCourse" | "isTutorInterviewLive" | "startTutorCourse"
> & { settings: Pick<ToolSession["settings"], "getAgentDir"> };

/** Tutor operation outcome displayed in the transcript. */
export interface TutorToolDetails {
	op: TutorToolInput["op"];
	/** The course after the operation, without its notes. */
	course: TutorCourse;
	/** `level`: the step the subskill took. */
	change?: { subskill: string; from: number; to: number; because?: string };
	/** `define`: the term as stored. */
	term?: TutorTerm;
}

/** Most subskills an outline may hold; the progress map draws one row for each. */
const MAX_SUBSKILLS = 24;
/** Longest subskill, branch or term name, and longest note, meaning, goal or preference, in characters. */
const MAX_NAME_LENGTH = 80;
const MAX_TEXT_LENGTH = 400;

function requireLevel(value: number | undefined, name: string, min: number): number {
	if (value === undefined || !Number.isInteger(value) || value < min || value > TUTOR_MAX_LEVEL) {
		throw new ToolError(`${name} must be an integer from ${min} to ${TUTOR_MAX_LEVEL}`);
	}
	return value;
}

/** `value` on one line, required and at most `max` characters; `what` names it in the error. */
function requireLine(value: string | undefined, what: string, max: number): string {
	const line = value?.replace(/\s+/g, " ").trim();
	if (!line) throw new ToolError(`${what} is required`);
	if (line.length > max) throw new ToolError(`${what} must be at most ${max} characters`);
	return line;
}

/** The outline `entries` describe; a subskill whose name `previous` already holds keeps its level and evidence. */
function buildOutline(entries: TutorToolInput["subskills"], previous: readonly TutorSubskill[]): TutorSubskill[] {
	const subskills: TutorSubskill[] = [];
	for (const entry of entries ?? []) {
		const name = requireLine(entry.name, "subskill name", MAX_NAME_LENGTH);
		// `level` addresses a subskill by name alone, so names are unique across branches.
		if (findSubskill({ subskills }, name)) throw new ToolError(`subskill names must be unique: ${name}`);
		const group = entry.group?.trim() ? requireLine(entry.group, "group", MAX_NAME_LENGTH) : undefined;
		const kept = findSubskill({ subskills: [...previous] }, name);
		subskills.push({
			name,
			level: kept?.level ?? 0,
			...(group ? { group } : {}),
			...(kept?.evidence ? { evidence: kept.evidence } : {}),
		});
	}
	if (subskills.length === 0) throw new ToolError("subskills is required");
	if (subskills.length > MAX_SUBSKILLS) {
		throw new ToolError(`an outline holds at most ${MAX_SUBSKILLS} subskills; merge some`);
	}
	return subskills;
}

/** The standing preferences in `values`, one line each, without repeats. */
function buildPreferences(values: readonly string[] | undefined): string[] {
	const preferences: string[] = [];
	for (const value of values ?? []) {
		const preference = requireLine(value, "preference", MAX_TEXT_LENGTH);
		if (!preferences.includes(preference)) preferences.push(preference);
	}
	return preferences;
}

/** `course` with `params` applied, plus what the transcript shows of it; `get` returns the course unchanged. */
function applyOp(
	course: TutorCourse,
	params: TutorToolInput,
): { course: TutorCourse; change?: TutorToolDetails["change"]; term?: TutorTerm } {
	switch (params.op) {
		case "create":
			throw new ToolError("A course is already active; change it with outline, level, define, note or prefer.");
		case "get":
			return { course };
		case "outline": {
			const subskills = buildOutline(params.subskills, course.subskills);
			const target = params.target === undefined ? course.target : requireLevel(params.target, "target", 1);
			return { course: { ...course, subskills, target } };
		}
		case "level": {
			const wanted = params.subskill?.trim();
			const skill = wanted ? findSubskill(course, wanted) : undefined;
			if (!skill) {
				const known = course.subskills.map(entry => entry.name).join(", ") || "none; set the outline first";
				throw new ToolError(`subskill must name one of the course's subskills (${known})`);
			}
			const level = requireLevel(params.level, "level", 0);
			const because = params.because?.trim() ? requireLine(params.because, "because", MAX_TEXT_LENGTH) : undefined;
			if (level !== skill.level && !because) throw new ToolError("because is required when the level changes");
			const evidence = because ?? skill.evidence;
			return {
				course: {
					...course,
					subskills: course.subskills.map(entry =>
						entry === skill ? { ...entry, level, ...(evidence ? { evidence } : {}) } : entry,
					),
				},
				change: { subskill: skill.name, from: skill.level, to: level, ...(because ? { because } : {}) },
			};
		}
		case "define": {
			const name = requireLine(params.term, "term", MAX_NAME_LENGTH);
			const subskill = params.subskill?.trim() ? findSubskill(course, params.subskill)?.name : undefined;
			const term: TutorTerm = {
				term: name,
				meaning: requireLine(params.text, "text", MAX_TEXT_LENGTH),
				...(subskill ? { subskill } : {}),
			};
			// Defining a term again replaces its meaning in place.
			const at = course.terms.findIndex(entry => entry.term.toLowerCase() === name.toLowerCase());
			const terms = at < 0 ? [...course.terms, term] : course.terms.map((entry, i) => (i === at ? term : entry));
			return { course: { ...course, terms }, term };
		}
		case "note": {
			const line = `- ${requireLine(params.text, "text", MAX_TEXT_LENGTH)}`;
			return { course: { ...course, notes: course.notes ? `${course.notes}\n${line}` : line } };
		}
		case "prefer": {
			const preference = requireLine(params.text, "text", MAX_TEXT_LENGTH);
			return course.preferences.includes(preference)
				? { course }
				: { course: { ...course, preferences: [...course.preferences, preference] } };
		}
	}
}

/** One-line-per-subskill summary the model reads back after each operation. */
export function describeCourse(course: TutorCourse): string {
	const lines = [`Course: ${course.topic} (target ${course.target}/${TUTOR_MAX_LEVEL})`];
	if (course.goal) lines.push(`Goal: ${course.goal}`);
	for (const skill of course.subskills) {
		lines.push(`- ${skill.group ? `${skill.group} / ` : ""}${skill.name}: ${skill.level}/${TUTOR_MAX_LEVEL}`);
	}
	if (course.subskills.length === 0) lines.push("- No outline yet.");
	if (course.terms.length > 0) lines.push(`Terms: ${course.terms.map(entry => entry.term).join(", ")}`);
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
	readonly #session: TutorToolSession;

	constructor(session: TutorToolSession) {
		this.#session = session;
	}

	async execute(_toolCallId: string, params: TutorToolInput): Promise<AgentToolResult<TutorToolDetails>> {
		try {
			const agentDir = this.#session.settings.getAgentDir();
			const active = this.#session.getTutorCourse?.();
			if (!active) {
				// The `/tutor new` interview ends here: the course starts with what the interview settled.
				if (params.op !== "create" || !this.#session.isTutorInterviewLive?.() || !this.#session.startTutorCourse)
					throw new ToolError("Tutor mode is not active.");
				const topic = requireLine(params.topic, "topic", MAX_NAME_LENGTH);
				const subskills = buildOutline(params.subskills, []);
				const preferences = buildPreferences(params.preferences);
				const goal = params.goal?.trim() ? requireLine(params.goal, "goal", MAX_TEXT_LENGTH) : undefined;
				const target = params.target === undefined ? undefined : requireLevel(params.target, "target", 1);
				const blank = await createCourse(topic, this.#session.cwd, agentDir);
				const course = await saveCourse(
					{ ...blank, subskills, preferences, ...(goal ? { goal } : {}), ...(target ? { target } : {}) },
					agentDir,
				);
				if (!this.#session.startTutorCourse(course)) {
					await deleteCourse(course.id, agentDir);
					throw new ToolError("The interview was cancelled; no course was created.");
				}
				return this.#result(params.op, { course });
			}
			return await updateCourseInTurn(active.id, agentDir, async (stored, save) => {
				// Earlier queued calls may already have updated the session while this call waited for the file.
				const current = this.#session.getTutorCourse?.();
				if (!stored || current?.id !== active.id) {
					throw new ToolError(stored ? "Tutor mode is not active." : "The course was deleted.");
				}
				const applied = applyOp(stored, params);
				const course = applied.course === stored ? stored : await save(applied.course);
				this.#session.setTutorCourse?.(course, {
					seen: tutorCourseSignature(stored) === tutorCourseSignature(current),
				});
				return this.#result(params.op, { ...applied, course });
			});
		} catch (error) {
			if (error instanceof InvalidCourseYamlError) throw new ToolError(error.message);
			throw error;
		}
	}

	#result(
		op: TutorToolInput["op"],
		outcome: { course: TutorCourse; change?: TutorToolDetails["change"]; term?: TutorTerm },
	): AgentToolResult<TutorToolDetails> {
		const { course } = outcome;
		const notes = op === "get" && course.notes ? `\n\nNotes:\n${course.notes}` : "";
		return {
			content: [{ type: "text", text: `${describeCourse(course)}${notes}` }],
			details: { ...outcome, op, course: { ...course, notes: "" } },
		};
	}
}

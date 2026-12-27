import { escapeXmlText, prompt } from "@oh-my-pi/pi-utils";
import tutorInterviewPrompt from "../prompts/tutor/tutor-interview.md" with { type: "text" };
import tutorModeActivePrompt from "../prompts/tutor/tutor-mode-active.md" with { type: "text" };
import tutorResumePrompt from "../prompts/tutor/tutor-resume.md" with { type: "text" };
import tutorStartPrompt from "../prompts/tutor/tutor-start.md" with { type: "text" };
import type { TutorCourse } from "./course";

/** Note lines a context message carries: the latest ones. `tutor({op:"get"})` returns them all. */
const CONTEXT_NOTE_LINES = 40;

/**
 * The tutor rules plus the course's state, as the hidden message the model reads while the mode is on.
 * `askAvailable`: the session can show question forms, so the lesson asks through them.
 */
export function renderTutorContext(course: TutorCourse, askAvailable: boolean): string {
	return prompt.render(tutorModeActivePrompt, {
		topic: escapeXmlText(course.topic),
		goal: course.goal ? escapeXmlText(course.goal) : undefined,
		target: String(course.target),
		askAvailable,
		hasOutline: course.subskills.length > 0,
		subskills: course.subskills.map(skill => ({
			label: escapeXmlText(skill.group ? `${skill.group} / ${skill.name}` : skill.name),
			level: String(skill.level),
		})),
		hasTerms: course.terms.length > 0,
		terms: course.terms.map(entry => escapeXmlText(`${entry.term}: ${entry.meaning}`)),
		hasPreferences: course.preferences.length > 0,
		preferences: course.preferences.map(escapeXmlText),
		notes: escapeXmlText(course.notes.split("\n").slice(-CONTEXT_NOTE_LINES).join("\n")),
	});
}

/** The user message that opens a course's first lesson, or picks one up again once it has an outline. */
export function renderTutorKickoff(course: TutorCourse): string {
	const template = course.subskills.length > 0 ? tutorResumePrompt : tutorStartPrompt;
	return prompt.render(template, { topic: course.topic }).trim();
}

/** The hidden brief that makes the agent interview the user for `/tutor new` before it creates the course. */
export function renderTutorInterview(initial: string | undefined, askAvailable: boolean): string {
	return prompt.render(tutorInterviewPrompt, {
		initial: initial?.trim() ? escapeXmlText(initial.trim()) : undefined,
		askAvailable,
	});
}

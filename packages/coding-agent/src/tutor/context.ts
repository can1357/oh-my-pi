import { escapeXmlText, prompt } from "@oh-my-pi/pi-utils";
import tutorModeActivePrompt from "../prompts/tutor/tutor-mode-active.md" with { type: "text" };
import tutorResumePrompt from "../prompts/tutor/tutor-resume.md" with { type: "text" };
import tutorStartPrompt from "../prompts/tutor/tutor-start.md" with { type: "text" };
import type { TutorCourse } from "./course";

/** Note lines a context message carries: the latest ones. `tutor({op:"get"})` returns them all. */
const CONTEXT_NOTE_LINES = 40;

/** The tutor rules plus the course's state, as the hidden message the model reads while the mode is on. */
export function renderTutorContext(course: TutorCourse): string {
	return prompt.render(tutorModeActivePrompt, {
		topic: escapeXmlText(course.topic),
		target: String(course.target),
		hasOutline: course.subskills.length > 0,
		subskills: course.subskills.map(skill => ({
			label: escapeXmlText(skill.group ? `${skill.group} / ${skill.name}` : skill.name),
			level: String(skill.level),
		})),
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

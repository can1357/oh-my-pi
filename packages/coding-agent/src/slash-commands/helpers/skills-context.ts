/**
 * Pure helpers behind `/skills context [on|off|status]`, the skills-in-context toggle: `off`
 * hides every skill from the model's `<skills>` listing (and so from its context) while
 * `/skill:<name>` and `skill://<name>` still load a skill on demand. The state is persisted as the
 * `*` entry of `skills.manualSkills`, so new sessions start the same way.
 */

/** Pattern in `skills.manualSkills` that hides every skill from the model's `<skills>` listing. */
export const HIDE_ALL_SKILLS_PATTERN = "*";

/** Whether skills are hidden from the model's context (`*` persisted in `skills.manualSkills`). */
export function skillsContextHidden(patterns: readonly string[]): boolean {
	return patterns.includes(HIDE_ALL_SKILLS_PATTERN);
}

/**
 * `patterns` with the hide-all pattern appended (`hidden`) or dropped (`!hidden`). Patterns the
 * user added to `skills.manualSkills` themselves are kept either way.
 */
export function withSkillsContextHidden(patterns: readonly string[], hidden: boolean): string[] {
	const withoutAll = patterns.filter(pattern => pattern !== HIDE_ALL_SKILLS_PATTERN);
	return hidden ? [...withoutAll, HIDE_ALL_SKILLS_PATTERN] : withoutAll;
}

/** One status line for the toggle, with how many of the session's skills the model currently sees. */
export function formatSkillsContextStatus(hidden: boolean, listed: number, total: number): string {
	const summary = `${listed} of ${total} skill${total === 1 ? "" : "s"} listed in the model's context`;
	return hidden
		? `Skills in context: off — ${summary}; call a skill by name with /skill:<name>.`
		: `Skills in context: on — ${summary}.`;
}

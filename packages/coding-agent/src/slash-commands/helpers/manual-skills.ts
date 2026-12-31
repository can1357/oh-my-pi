/**
 * Pure helpers behind `/skills manual [on|off|status]`, the manual-only skills mode:
 * every skill is hidden from the model's `<skills>` listing (and so from its context), while
 * `/skill:<name>` and `skill://<name>` still load a skill on demand. The mode is persisted as the
 * `*` entry of `skills.manualSkills`, so new sessions start the same way.
 */

/** Pattern in `skills.manualSkills` that hides every skill from the model's `<skills>` listing. */
export const MANUAL_ALL_SKILLS_PATTERN = "*";

export function manualSkillsAllEnabled(patterns: readonly string[]): boolean {
	return patterns.includes(MANUAL_ALL_SKILLS_PATTERN);
}

/**
 * `patterns` with the hide-all pattern appended (`enabled`) or dropped (`!enabled`). Patterns the
 * user added to `skills.manualSkills` themselves are kept either way.
 */
export function withManualSkillsAll(patterns: readonly string[], enabled: boolean): string[] {
	const withoutAll = patterns.filter(pattern => pattern !== MANUAL_ALL_SKILLS_PATTERN);
	return enabled ? [...withoutAll, MANUAL_ALL_SKILLS_PATTERN] : withoutAll;
}

/** One status line for the mode, with how many of the session's skills the model currently sees. */
export function formatManualSkillsStatus(enabled: boolean, listed: number, total: number): string {
	const state = enabled ? "on" : "off";
	const summary = `${listed} of ${total} skill${total === 1 ? "" : "s"} listed in the model's context`;
	return enabled
		? `Manual-only skills: ${state} — ${summary}; call a skill by name with /skill:<name>.`
		: `Manual-only skills: ${state} — ${summary}.`;
}

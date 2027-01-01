/**
 * `/skills context [on|off|status]`: `off` hides every skill from the model's system-prompt
 * `<skills>` listing (and so from its context) while `/skill:<name>` and `skill://<name>` still
 * load a skill on demand. The state is persisted as the `*` entry of `skills.manualSkills`, so
 * new sessions start the same way.
 *
 * The toggle only edits the user's global config layer: when a project/overlay/environment/session
 * layer supplies `skills.manualSkills`, writing the global layer would be masked (or would copy
 * another layer's patterns into the user config), so the command refuses instead of mutating it.
 * The status count comes from the skills the committed system prompt actually lists.
 */
import type { Settings } from "../../config/settings";
import { PROVENANCE_LABELS } from "../../config/settings";
import { cfgSkillsManualSkills } from "../../extensibility/settings";
import type { AgentSession } from "../../session/agent-session";
import { claimPromptSources } from "../../session/context-usage";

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

/** One status line for the toggle, counting skills the committed system prompt actually lists. */
export function formatSkillsContextStatus(hidden: boolean, listed: number, total: number): string {
	const summary = `${listed} of ${total} skill${total === 1 ? "" : "s"} listed in the current prompt`;
	return hidden
		? `Skills in context: off — ${summary}; call a skill by name with /skill:<name>.`
		: `Skills in context: on — ${summary}.`;
}

/**
 * How many skills the committed system prompt lists: the `skills` sources `claimPromptSources`
 * attributes to the rendered prompt blocks (the same accounting `/context` uses).
 */
export function countListedSkills(session: Pick<AgentSession, "systemPrompt" | "systemPromptSources">): number {
	const { byBlock } = claimPromptSources(session.systemPrompt, session.systemPromptSources);
	let listed = 0;
	for (const sources of byBlock.values()) {
		for (const source of sources) {
			if (source.kind === "skills") listed++;
		}
	}
	return listed;
}

export interface SkillsContextHost {
	readonly session: AgentSession;
	readonly settings: Settings;
}

export type SkillsContextOutcome = { ok: true; status: string } | { ok: false; error: string };

/**
 * Run `/skills context <arg>` against a real session/settings pair. Returns the status line to
 * show, or an error for invalid input or when another settings layer supplies `skills.manualSkills`.
 */
export async function runSkillsContextCommand(
	host: SkillsContextHost,
	arg: string,
): Promise<SkillsContextOutcome> {
	const mode = arg.trim().toLowerCase();
	const { session, settings } = host;
	const current = cfgSkillsManualSkills.get(settings);
	const hidden = skillsContextHidden(current);
	const status = (state: boolean): SkillsContextOutcome => ({
		ok: true,
		status: formatSkillsContextStatus(state, countListedSkills(session), session.skills.length),
	});
	if (mode === "" || mode === "status") return status(hidden);

	let next: boolean;
	if (mode === "off" || mode === "hide" || mode === "disable") next = true;
	else if (mode === "on" || mode === "show" || mode === "enable") next = false;
	else return { ok: false, error: "Usage: /skills context [on|off|status]" };

	if (next === hidden) return status(hidden);

	// Only the user's global layer can be edited here. A project/overlay/environment/session
	// value masks or merges into the effective list, so a global write would either do nothing or
	// copy another layer's patterns into the user config. Refuse without touching any file.
	const source = cfgSkillsManualSkills.provenance(settings);
	if (source !== "global" && source !== "default") {
		const where =
			source === "project"
				? "project config (.omp/config.yml)"
				: source === "env"
					? "an environment variable"
					: source === "overlay"
						? "the --config overlay"
						: "a session override";
		return {
			ok: false,
			error: `skills.manualSkills is supplied by ${PROVENANCE_LABELS[source]} (${where}); /skills context only edits your global config and won't write over a value it cannot change. Update that source instead.`,
		};
	}

	const nextPatterns = withSkillsContextHidden(current, next);
	if (nextPatterns.length === 0) cfgSkillsManualSkills.unset(settings);
	else cfgSkillsManualSkills.set(settings, nextPatterns);
	// Re-discover so the skills list matches the persisted setting, then fold the head now:
	// refreshSkills holds the system prompt refresh while the prompt cache is warm, and the
	// listing lives in the system prompt, so without the fold neither the next request nor
	// /prompt would see the change yet.
	await session.refreshSkills();
	await session.forceHeadFold();
	return status(next);
}

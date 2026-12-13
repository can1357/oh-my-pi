import type { Settings } from "../config/settings";
import { parseArrayOrCSV, parseBoolean } from "../discovery/helpers";
import { filterSkillsByAllowlist, isProjectSkill, type Skill } from "../extensibility/skills";
import { cfgTaskAgentSkills } from "./settings";
import type { AgentDefinition } from "./types";

/** A parsed `task.agentSkills` entry: project-scope skills unioned with exact-name/glob matches. */
interface TaskAgentSkillsSelection {
	includeProject: boolean;
	patterns: readonly string[];
}

function parseTaskAgentSkills(raw: unknown): TaskAgentSkillsSelection | undefined {
	const flag = parseBoolean(raw);
	const keyword = typeof raw === "string" ? raw.trim() : undefined;
	if (raw === undefined || flag === true || keyword === "*") return undefined;
	if (flag === false || keyword === "none") return { includeProject: false, patterns: [] };
	const entries =
		parseArrayOrCSV(raw)
			?.map(entry => entry.trim())
			.filter(Boolean) ?? [];
	return {
		includeProject: entries.includes("project"),
		patterns: entries.filter(entry => entry !== "project"),
	};
}

/** The skills a subagent receives plus whether its session contract must pin that narrowed list. */
export interface SubagentSkillsResolution {
	skills: Skill[] | undefined;
	narrowed: boolean;
}

/** Resolve the effective skill list once for a subagent's live session and persisted revival contract. */
export function resolveSubagentSkills(input: {
	settings: Settings;
	agent: AgentDefinition;
	skills: Skill[] | undefined;
	autoloadSkills?: readonly Skill[];
}): SubagentSkillsResolution {
	const { settings, agent, skills, autoloadSkills } = input;
	if (skills === undefined) return { skills, narrowed: false };
	const overrides = cfgTaskAgentSkills.get(settings);
	const selection = Object.hasOwn(overrides, agent.name)
		? parseTaskAgentSkills(overrides[agent.name])
		: agent.skills === undefined
			? undefined
			: { includeProject: false, patterns: agent.skills };
	if (selection === undefined) return { skills, narrowed: false };

	const matched = filterSkillsByAllowlist(skills, selection.patterns);
	const matchedNames = new Set(matched.map(skill => skill.name));
	const allowed = selection.includeProject
		? skills.filter(skill => isProjectSkill(skill) || matchedNames.has(skill.name))
		: matched;
	const unlisted = (autoloadSkills ?? [])
		.filter(skill => !allowed.some(kept => kept.name === skill.name))
		.map(skill => (skill.hide === true ? skill : { ...skill, hide: true }));
	return { skills: unlisted.length === 0 ? allowed : [...allowed, ...unlisted], narrowed: true };
}

/** The `session_init` fields pinning a narrowed subagent skill list for cold revival. */
export function narrowedSubagentSkillsInit(resolution: SubagentSkillsResolution): {
	skills?: string[];
	hiddenSkills?: string[];
} {
	if (!resolution.narrowed || resolution.skills === undefined) return {};
	const hiddenSkills = resolution.skills.filter(skill => skill.hide === true).map(skill => skill.name);
	return { skills: resolution.skills.map(skill => skill.name), ...(hiddenSkills.length > 0 ? { hiddenSkills } : {}) };
}

import { describe, expect, it } from "bun:test";
import {
	formatSkillsContextStatus,
	HIDE_ALL_SKILLS_PATTERN,
	skillsContextHidden,
	withSkillsContextHidden,
} from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/skills-context";

describe("/skills context helpers", () => {
	it("adds the hide-all pattern without dropping user patterns", () => {
		expect(withSkillsContextHidden([], true)).toEqual([HIDE_ALL_SKILLS_PATTERN]);
		expect(withSkillsContextHidden(["legacy-*"], true)).toEqual(["legacy-*", HIDE_ALL_SKILLS_PATTERN]);
		// Idempotent: an existing "*" is replaced, not duplicated.
		expect(withSkillsContextHidden([HIDE_ALL_SKILLS_PATTERN, "legacy-*"], true)).toEqual([
			"legacy-*",
			HIDE_ALL_SKILLS_PATTERN,
		]);
	});

	it("removes only the hide-all pattern when turned back on", () => {
		expect(withSkillsContextHidden(["legacy-*", HIDE_ALL_SKILLS_PATTERN], false)).toEqual(["legacy-*"]);
		expect(withSkillsContextHidden([HIDE_ALL_SKILLS_PATTERN], false)).toEqual([]);
	});

	it("detects the state from the persisted patterns", () => {
		expect(skillsContextHidden([HIDE_ALL_SKILLS_PATTERN])).toBe(true);
		expect(skillsContextHidden([])).toBe(false);
		expect(skillsContextHidden(["legacy-*"])).toBe(false);
	});

	it("formats the status line with the listed/total counts", () => {
		expect(formatSkillsContextStatus(true, 0, 12)).toBe(
			"Skills in context: off — 0 of 12 skills listed in the model's context; call a skill by name with /skill:<name>.",
		);
		expect(formatSkillsContextStatus(false, 12, 12)).toBe(
			"Skills in context: on — 12 of 12 skills listed in the model's context.",
		);
		expect(formatSkillsContextStatus(false, 1, 1)).toContain("1 of 1 skill listed");
	});
});

import { describe, expect, it } from "bun:test";
import {
	formatManualSkillsStatus,
	MANUAL_ALL_SKILLS_PATTERN,
	manualSkillsAllEnabled,
	withManualSkillsAll,
} from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/manual-skills";

describe("/skills manual helpers", () => {
	it("adds the hide-all pattern without dropping user patterns", () => {
		expect(withManualSkillsAll([], true)).toEqual([MANUAL_ALL_SKILLS_PATTERN]);
		expect(withManualSkillsAll(["legacy-*"], true)).toEqual(["legacy-*", MANUAL_ALL_SKILLS_PATTERN]);
		// Idempotent: an existing "*" is replaced, not duplicated.
		expect(withManualSkillsAll([MANUAL_ALL_SKILLS_PATTERN, "legacy-*"], true)).toEqual([
			"legacy-*",
			MANUAL_ALL_SKILLS_PATTERN,
		]);
	});

	it("removes only the hide-all pattern when turned off", () => {
		expect(withManualSkillsAll(["legacy-*", MANUAL_ALL_SKILLS_PATTERN], false)).toEqual(["legacy-*"]);
		expect(withManualSkillsAll([MANUAL_ALL_SKILLS_PATTERN], false)).toEqual([]);
	});

	it("detects the mode from the persisted patterns", () => {
		expect(manualSkillsAllEnabled([MANUAL_ALL_SKILLS_PATTERN])).toBe(true);
		expect(manualSkillsAllEnabled([])).toBe(false);
		expect(manualSkillsAllEnabled(["legacy-*"])).toBe(false);
	});

	it("formats the status line with the listed/total counts", () => {
		expect(formatManualSkillsStatus(true, 0, 12)).toBe(
			"Manual-only skills: on — 0 of 12 skills listed in the model's context; call a skill by name with /skill:<name>.",
		);
		expect(formatManualSkillsStatus(false, 12, 12)).toBe(
			"Manual-only skills: off — 12 of 12 skills listed in the model's context.",
		);
		expect(formatManualSkillsStatus(false, 1, 1)).toContain("1 of 1 skill listed");
	});
});

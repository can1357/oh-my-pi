import { describe, expect, it } from "bun:test";
import { renderSkillDescriptions } from "../src/extensibility/skill-descriptions";
import type { Skill } from "../src/extensibility/skills";

// Longer than the 100-character preview budget, with the trigger words at the end.
const LONG_DESCRIPTION =
	"Builds release notes from merged pull requests. Use when the user asks for a changelog, a release summary, or notes for a version bump.";

function skill(description: string): Skill {
	return {
		name: "release-notes",
		description,
		filePath: "/skills/release-notes/SKILL.md",
		baseDir: "/skills/release-notes",
		source: "test",
	};
}

describe("skill descriptions in the system prompt", () => {
	it("collapses a multi-line description onto one line without cutting it", () => {
		const [rendered] = renderSkillDescriptions([
			skill(
				"Builds release notes from merged pull requests.\n  Use when the user asks for a changelog, a release summary, or notes for a version bump.",
			),
		]);
		expect(rendered?.description).toBe(LONG_DESCRIPTION);
	});
});

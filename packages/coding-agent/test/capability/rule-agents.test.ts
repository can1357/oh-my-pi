import { describe, expect, it } from "bun:test";
import { buildRuleFromMarkdown, createSourceMeta } from "@oh-my-pi/pi-coding-agent/discovery/helpers";

describe("agents frontmatter normalization", () => {
	it.each([
		['[Scout, "foreman-*"]', ["scout", "foreman-*"]],
		['"scout, foreman-*"', ["scout", "foreman-*"]],
		["[]", undefined],
		['"{scout, reviewer}"', ["{scout,reviewer}"]],
	])("normalizes agents: %s", (agents, expected) => {
		const file = "scoped.md";
		const rule = buildRuleFromMarkdown(
			file,
			`---\nagents: ${agents}\n---\nbody`,
			file,
			createSourceMeta("test", file, "project"),
		);
		expect(rule.agents).toEqual(expected);
	});
});

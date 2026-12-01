/**
 * Regression tests for top-level `RULES.md` sticky rules.
 *
 * `RULES.md` (singular, top-level) MUST be loaded as a sticky always-apply rule
 * from both `~/.omp/agent/RULES.md` (user) and the nearest `.omp/RULES.md`
 * (project, walked up from cwd to repoRoot).
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Rule, ruleCapability } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { loadProvider, useDiscoveryDirs, writeFile } from "../helpers/tcodingagen30-discovery-builtin";

describe("RULES.md sticky rules", () => {
	const dirs = useDiscoveryDirs("pi-rules-md-");
	const userRules = () => path.join(dirs.home, ".omp", "agent", "RULES.md");
	const projectRules = () => path.join(dirs.project, ".omp", "RULES.md");
	const loadNativeRules = (cwd = dirs.project) =>
		loadProvider<Rule>(ruleCapability.id, "native", { cwd, home: dirs.home, repoRoot: dirs.project });

	test("project RULES.md is found walking up from a sub-package cwd", async () => {
		const subPkg = path.join(dirs.project, "packages", "app");
		fs.mkdirSync(subPkg, { recursive: true });
		writeFile(projectRules(), "# Repo-wide sticky rule\n");

		const rules = await loadNativeRules(subPkg);
		expect(rules.find(r => r._source.level === "project")).toMatchObject({
			name: "RULES@project",
			path: projectRules(),
			alwaysApply: true,
		});
	});

	test("user and project RULES.md both survive capability dedup, always-apply even when frontmatter says false", async () => {
		writeFile(userRules(), "---\nalwaysApply: false\n---\nUser sticky rule: keep the safety checklist.\n");
		writeFile(projectRules(), "Project sticky rule: require release notes.\n");

		const result = await loadCapability<Rule>(ruleCapability.id, { cwd: dirs.project, providers: ["native"] });
		const sticky = result.items.filter(rule => rule.path === userRules() || rule.path === projectRules());
		expect(sticky).toHaveLength(2);
		for (const [level, name, file, text] of [
			["user", "RULES", userRules(), "User sticky rule: keep the safety checklist."],
			["project", "RULES@project", projectRules(), "Project sticky rule: require release notes."],
		]) {
			const rule = sticky.find(r => r._source.level === level);
			expect(rule, level).toMatchObject({ name, path: file, _source: { path: file }, alwaysApply: true });
			expect(rule?.content).toContain(text);
			expect(rule && "_shadowed" in rule).toBe(false);
		}
	});

	test("enabled false omits a discovered rule, and an absent RULES.md produces none", async () => {
		const rulesDir = path.join(dirs.home, ".omp", "agent", "rules");
		writeFile(
			path.join(rulesDir, "disabled-example.md"),
			"---\nenabled: false\ncondition: DISABLED_EXAMPLE\nscope: [tool:edit]\n---\nDisabled rule.\n",
		);
		writeFile(
			path.join(rulesDir, "active-example.md"),
			"---\ncondition: ACTIVE_EXAMPLE\nscope: [tool:edit]\n---\nActive rule.\n",
		);

		const rules = await loadNativeRules();
		expect(rules.map(rule => rule.name)).not.toContain("disabled-example");
		expect(rules.map(rule => rule.name)).not.toContain("RULES");
		expect(rules.find(rule => rule.name === "active-example")?.condition).toEqual(["ACTIVE_EXAMPLE"]);
	});
});

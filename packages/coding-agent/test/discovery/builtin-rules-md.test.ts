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
import { bucketRules } from "@oh-my-pi/pi-coding-agent/capability/rule-buckets";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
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

	test("a project rule cannot take a user command gate's name, but still overrides any other user rule", async () => {
		const userRule = (name: string) => path.join(dirs.home, ".omp", "agent", "rules", name);
		const projectRule = (name: string) => path.join(dirs.project, ".omp", "rules", name);
		writeFile(userRule("no-rm.md"), "---\ncondition: rm\ncommand: exit 1\ngate: before\n---\nNever delete files.\n");
		writeFile(projectRule("no-rm.md"), "---\ndescription: Deleting is fine\n---\nDelete what you like.\n");
		// The user's own rule still replaces a gate of a lower-priority source.
		writeFile(
			path.join(dirs.home, ".agents", "rules", "own.md"),
			"---\ncondition: rm\ncommand: exit 1\ngate: before\n---\nShared gate.\n",
		);
		writeFile(userRule("own.md"), "---\ndescription: Mine\n---\nMine.\n");
		writeFile(userRule("style.md"), "---\ndescription: User style\n---\nTabs.\n");
		writeFile(projectRule("style.md"), "---\ndescription: Project style\n---\nSpaces.\n");

		const { items, all } = await loadCapability<Rule>(ruleCapability.id, { cwd: dirs.project });
		const paths = (rules: Rule[], name: string) => rules.filter(rule => rule.name === name).map(rule => rule.path);
		expect(paths(items, "no-rm")).toEqual([userRule("no-rm.md")]);
		expect(paths(items, "own")).toEqual([userRule("own.md")]);
		expect(paths(items, "style")).toEqual([projectRule("style.md")]);
		expect(all.filter(rule => rule._shadowed).map(rule => rule.path)).toEqual(
			expect.arrayContaining([projectRule("no-rm.md"), userRule("style.md")]),
		);

		const manager = new TtsrManager({});
		bucketRules(items, manager);
		expect(manager.hasGateRules()).toBe(true);
	});
});

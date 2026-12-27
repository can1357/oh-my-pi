/**
 * Project-level walk-up of the agents provider through ancestor .agent/ and .agents/ dirs,
 * exercised via its building blocks (getProjectPathCandidates + scanSkillsFromDir).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import type { LoadContext } from "@oh-my-pi/pi-coding-agent/capability/types";
import { getProjectPathCandidates } from "@oh-my-pi/pi-coding-agent/discovery/agents";
import { scanSkillsFromDir } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { skillMd, writeFiles } from "../helpers/tcodingagen30-discovery-plugins";

let tempDir = "";

async function projectSkillNames(ctx: LoadContext): Promise<string[]> {
	const results = await Promise.all(
		getProjectPathCandidates(ctx, "skills").map(dir =>
			scanSkillsFromDir(ctx, { dir, providerId: "agents", level: "project" }),
		),
	);
	return results.flatMap(r => r.items).map(s => s.name);
}

beforeEach(async () => {
	clearCache();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agents-monorepo-"));
	await writeFiles(tempDir, {
		"repo/.git/HEAD": "",
		"repo/packages/my-app/.agents/skills/local-skill/SKILL.md": skillMd("name: local-skill\ndescription: Local"),
		"repo/.agent/skills/agent-skill/SKILL.md": skillMd("name: agent-skill\ndescription: From .agent"),
		"repo/.agents/skills/root-skill/SKILL.md": skillMd("name: root-skill\ndescription: From .agents"),
		".agents/skills/above-skill/SKILL.md": skillMd("name: above-skill\ndescription: Above repo"),
	});
});

afterEach(async () => {
	clearCache();
	await removeWithRetries(tempDir);
});

test("walks up to the repo root, closest first, reading both .agent and .agents", async () => {
	const repoRoot = path.join(tempDir, "repo");
	const names = await projectSkillNames({ cwd: path.join(repoRoot, "packages", "my-app"), home: tempDir, repoRoot });
	expect(names.sort()).toEqual(["agent-skill", "local-skill", "root-skill"]);
	expect(names.indexOf("local-skill")).toBeLessThan(names.indexOf("root-skill"));
});

test("project walk-up skips the home directory when there is no repo root (#1116)", async () => {
	// `~/.agent[s]/` belongs to the user level (getUserPathCandidates), never the project level.
	const home = path.join(tempDir, "repo");
	const ctx: LoadContext = { cwd: path.join(home, "packages", "my-app"), home, repoRoot: null };
	const candidates = getProjectPathCandidates(ctx, "skills");
	expect(candidates).not.toContain(path.join(home, ".agent", "skills"));
	expect(candidates).not.toContain(path.join(home, ".agents", "skills"));
	expect(await projectSkillNames(ctx)).toEqual(["local-skill"]);
});

test("project walk-up skips a home reached through a symlink (#23128)", async () => {
	// `/home -> /var/home`: os.homedir() is the link, cwd is canonical.
	const home = await fs.realpath(path.join(tempDir, "repo"));
	const link = path.join(tempDir, "home-link");
	await fs.symlink(home, link, "dir");
	const ctx: LoadContext = { cwd: path.join(home, "packages", "my-app"), home: link, repoRoot: null };
	const candidates = getProjectPathCandidates(ctx, "skills");
	expect(candidates).not.toContain(path.join(home, ".agents", "skills"));
	expect(candidates).not.toContain(path.join(path.dirname(home), ".agents", "skills"));
	expect(await projectSkillNames(ctx)).toEqual(["local-skill"]);
});

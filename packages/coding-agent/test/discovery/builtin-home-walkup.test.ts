/**
 * The native project walk-up must never treat home or temporary roots as project config dirs.
 * A cwd under home with no closer repo root (Windows temp dirs, scratch folders)
 * otherwise loads the user's ~/.omp/SYSTEM.md, RULES.md and AGENTS.md as project
 * config, even when the agent dir points elsewhere (profiles, isolated runs).
 */
import { beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { contextFileCapability } from "@oh-my-pi/pi-coding-agent/capability/context-file";
import { type Rule, ruleCapability } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import { type SystemPrompt, systemPromptCapability } from "@oh-my-pi/pi-coding-agent/capability/system-prompt";
import type { LoadContext } from "@oh-my-pi/pi-coding-agent/capability/types";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { loadProvider, useDiscoveryDirs, writeFile } from "../helpers/tcodingagen30-discovery-builtin";

// Explicit LoadContexts only: HOME stays real (tests spy on os.homedir() as needed) and no settings are bound.
const dirs = useDiscoveryDirs("pi-home-walkup-", { isolateHome: false, settings: false });
let tempDir: string;
let home: string;

/** Writes SYSTEM.md, RULES.md, AGENTS.md and a `name` skill into `root/.omp`; returns their paths as `loadAll` reports them. */
function seedConfig(root: string, name: string) {
	const paths = {
		prompts: [path.join(root, ".omp", "SYSTEM.md")],
		rules: [path.join(root, ".omp", "RULES.md")],
		contexts: [path.join(root, ".omp", "AGENTS.md")],
		skills: [path.join(root, ".omp", "skills", name, "SKILL.md")],
	};
	writeFile(paths.prompts[0], `${name} system prompt\n`);
	writeFile(paths.rules[0], `${name} rule\n`);
	writeFile(paths.contexts[0], `${name} agents\n`);
	writeFile(paths.skills[0], `---\nname: ${name}\ndescription: ${name} skill\n---\nbody\n`);
	return paths;
}

/** Paths each native provider loads for `ctx`. */
async function loadAll(ctx: LoadContext) {
	const paths = async (capabilityId: string) =>
		(await loadProvider<{ path: string }>(capabilityId, "native", ctx)).map(item => item.path);
	return {
		prompts: await paths(systemPromptCapability.id),
		rules: await paths(ruleCapability.id),
		contexts: await paths(contextFileCapability.id),
		skills: await paths(skillCapability.id),
	};
}

const NOTHING = { prompts: [], rules: [], contexts: [], skills: [] };

/** A `project/.omp/SYSTEM.md` loads at project level from `project/nested`. */
async function expectProjectPrompt(project: string): Promise<void> {
	writeFile(path.join(project, ".omp", "SYSTEM.md"), "project system prompt\n");
	const ctx = { cwd: path.join(project, "nested"), home, repoRoot: null };
	const prompts = await loadProvider<SystemPrompt>(systemPromptCapability.id, "native", ctx);
	expect(prompts.map(p => [p.path, p.level])).toEqual([[path.join(project, ".omp", "SYSTEM.md"), "project"]]);
}

beforeEach(() => {
	tempDir = dirs.root;
	home = dirs.home;
	// The user config root holds operator files; the active agent dir is isolated elsewhere.
	seedConfig(home, "operator");
	setAgentDir(path.join(tempDir, "isolated-agent"));
});

test("native project config is found below the temporary root but never at or above it", async () => {
	const tempRoot = path.join(tempDir, "tmp");
	const scratch = path.join(tempRoot, "scratch", "work");
	const project = path.join(tempRoot, "project");
	fs.mkdirSync(scratch, { recursive: true });
	fs.mkdirSync(path.join(project, "nested"), { recursive: true });
	vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	seedConfig(tempRoot, "temporary");
	seedConfig(tempDir, "temporary");

	expect(await loadAll({ cwd: scratch, home, repoRoot: null })).toEqual(NOTHING);

	await expectProjectPrompt(project);
});

test("a repo-local session agent directory does not hide native project config or skills", async () => {
	const project = dirs.project;
	const cwd = path.join(project, "nested");
	const agentDir = path.join(project, ".omp", "agent");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	vi.spyOn(os, "homedir").mockReturnValue(home);
	const seeded = seedConfig(project, "project");

	expect(await loadAll({ cwd, home, repoRoot: project, agentDir })).toEqual(seeded);
});

test.each([undefined, ".pi"])(
	"native project discovery skips a foreign user config root without hiding a workspace above it (PI_CONFIG_DIR=%s)",
	async configDirName => {
		if (configDirName) process.env.PI_CONFIG_DIR = configDirName;
		const foreignHome = path.join(tempDir, "alice");
		const cwd = path.join(foreignHome, "scratch", "work");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(path.join(foreignHome, ".omp", "agent"), { recursive: true });
		fs.mkdirSync(path.join(foreignHome, ".omp", "plugins"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(home);
		seedConfig(foreignHome, "foreign");
		const workspace = seedConfig(tempDir, "workspace");

		expect(await loadAll({ cwd, home, repoRoot: null })).toEqual(workspace);
	},
);

test("an overridden discovery home does not make the process home a native project config root", async () => {
	const cwd = path.join(home, "scratch", "work");
	fs.mkdirSync(cwd, { recursive: true });
	vi.spyOn(os, "homedir").mockReturnValue(home);

	expect(await loadAll({ cwd, home: path.join(tempDir, "other-home"), repoRoot: null })).toEqual(NOTHING);
});

test("a cwd under home without a repo skips ~/.omp but finds a project .omp between cwd and home", async () => {
	const tempCwd = path.join(home, "AppData", "Local", "Temp", "work");
	fs.mkdirSync(tempCwd, { recursive: true });
	const fromHome = (p: string) => p.startsWith(path.join(home, ".omp") + path.sep);
	const loaded = await loadAll({ cwd: tempCwd, home, repoRoot: null });
	expect(Object.values(loaded).flat().filter(fromHome)).toEqual([]);

	const project = path.join(home, "scratch");
	fs.mkdirSync(path.join(project, "nested"), { recursive: true });
	await expectProjectPrompt(project);
});

test("noncanonical home never becomes a native project config root", async () => {
	const project = path.join(home, "scratch");
	const cwd = path.join(project, "nested");
	const link = path.join(tempDir, "home-link");
	fs.mkdirSync(cwd, { recursive: true });
	fs.symlinkSync(home, link, "dir");
	writeFile(path.join(project, ".omp", "SYSTEM.md"), "project system prompt\n");

	for (const alias of [`${home}${path.sep}`, link]) {
		const { prompts, rules, skills } = await loadAll({ cwd, home: alias, repoRoot: null });
		expect(prompts).toEqual([path.join(project, ".omp", "SYSTEM.md")]);
		expect(rules).not.toContain(path.join(home, ".omp", "RULES.md"));
		expect(skills).not.toContain(path.join(home, ".omp", "skills", "operator", "SKILL.md"));
	}

	const atHome = await loadProvider<Rule>(ruleCapability.id, "native", { cwd: home, home: link, repoRoot: null });
	expect(atHome.some(rule => rule._source.level === "project")).toBe(false);
});

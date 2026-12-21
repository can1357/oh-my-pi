import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import "@oh-my-pi/pi-coding-agent/discovery";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { getWslWindowsHomeCandidate, runHostProbe } from "@oh-my-pi/pi-coding-agent/discovery/agents";
import { type SkillScanLimits, scanSkillsFromDir } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import {
	type LoadSkillsOptions,
	loadSkills,
	loadSkillsFromDir,
	parseSkillInvocation,
	type Skill,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./helpers/settings-test-state";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/skills");
const collisionFixturesDir = path.resolve(import.meta.dirname, "fixtures/skills-collision");
const first = path.join(collisionFixturesDir, "first");
const second = path.join(collisionFixturesDir, "second");
const mirror = path.join(collisionFixturesDir, "mirror");
const nested = path.join(collisionFixturesDir, "nested", "second");
const skillFile = (root: string, name = "calendar") => path.join(root, name, "SKILL.md");

/** Every named built-in skill source off; plugin providers stay out via the isolated home below. */
const DISABLE_ALL_BUILTIN_SKILLS = {
	enableClaudeProject: false,
	enablePiUser: false,
	enablePiProject: false,
	enableAgentsUser: false,
	enableAgentsProject: false,
};
/** Third-party toggles off, OMP-native agents toggles left at their default (on). */
const THIRD_PARTY_OFF = { enableClaudeProject: false, enablePiUser: false, enablePiProject: false };

/** Loads only `customDirectories`, with every built-in source off. */
const loadCustom = (customDirectories: string[], options: LoadSkillsOptions = {}) =>
	loadSkills({ ...DISABLE_ALL_BUILTIN_SKILLS, customDirectories, ...options });

const names = (skills: Skill[]) => skills.map(skill => skill.name).sort();
const fileOf = (skills: Skill[], name: string) => skills.find(skill => skill.name === name)?.filePath;
const collisions = (warnings: Array<{ message: string }>) =>
	warnings.filter(warning => warning.message.includes("name collision"));

/** Writes `<root>/<dir>/SKILL.md` for each entry: extra frontmatter lines, or a full file when it starts with `---`. */
async function writeSkills(root: string, skills: Record<string, string>): Promise<void> {
	for (const dir in skills) {
		const body = skills[dir]!;
		await Bun.write(
			skillFile(root, dir),
			body.startsWith("---") ? body : `---\nname: ${dir}\n${body}\n---\n\n# ${dir}\n`,
		);
	}
}

async function copySkill(from: string, to: string): Promise<void> {
	await fs.mkdir(path.dirname(to), { recursive: true });
	await fs.copyFile(from, to);
}

// Every provider resolves user-level roots from `os.homedir()` and the agent dir; point both at an
// empty temp home so real `~/.omp/plugins` and `~/.agents/skills` installs never leak in. Bun fixes
// `os.homedir()` at process start on POSIX, so HOME alone is not enough.
const isolatedEnvKeys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const originalEnv: Record<string, string | undefined> = Object.fromEntries(
	isolatedEnvKeys.map(key => [key, process.env[key]]),
);
let isolatedHome = "";
// Re-armed before every test: an inner `mockRestore()` restores the real function, not this spy.
const isolateHomedir = () => spyOn(os, "homedir").mockReturnValue(isolatedHome);

beforeAll(async () => {
	isolatedHome = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-skills-home-")));
	isolateHomedir();
	for (const key of ["HOME", "USERPROFILE"] as const) {
		process.env[key] = isolatedHome;
		Bun.env[key] = isolatedHome;
	}
	setAgentDir(path.join(isolatedHome, ".omp", "agent"));
});
beforeEach(() => {
	isolateHomedir();
});
afterAll(async () => {
	for (const key of isolatedEnvKeys) restoreEnvValue(key, originalEnv[key]);
	isolateHomedir().mockRestore();
	__resetDirsFromEnvForTests();
	await removeWithRetries(isolatedHome);
});

describe("skill discovery", () => {
	const expectedFixtureSkillOrder = [
		"bad--name",
		"different-name",
		"Invalid_Name",
		"this-is-a-very-long-skill-name-that-exceeds-the-sixty-four-character-limit-set-by-the-standard",
		"unknown-field",
		"valid-skill",
	];

	it("loadSkillsFromDir loads a skills root sorted case-insensitively, and nothing from a missing dir or a skill dir", async () => {
		const { skills, warnings } = await loadSkillsFromDir({ dir: fixturesDir, source: "test" });
		expect(skills.map(skill => skill.name)).toEqual(expectedFixtureSkillOrder);
		expect(skills.find(skill => skill.name === "valid-skill")).toMatchObject({
			description: "A valid skill for testing purposes.",
			source: "test",
		});
		expect(warnings).toHaveLength(0);

		expect(await loadSkillsFromDir({ dir: "/non/existent/path", source: "test" })).toEqual({
			skills: [],
			warnings: [],
		});
		expect((await loadSkillsFromDir({ dir: path.join(fixturesDir, "valid-skill"), source: "test" })).skills).toEqual(
			[],
		);
		// Reserved (namespaced) raw names are rejected too.
		expect(
			(await loadSkillsFromDir({ dir: path.join(collisionFixturesDir, "squatter"), source: "custom:project" }))
				.skills,
		).toEqual([]);
	});

	it("loads customDirectories sorted, with no built-in leakage when built-ins are disabled", async () => {
		const { skills } = await loadCustom([fixturesDir]);
		expect(skills.map(skill => skill.name)).toEqual(expectedFixtureSkillOrder);
		expect(skills.every(skill => skill.source.startsWith("custom"))).toBe(true);
		expect((await loadSkills(DISABLE_ALL_BUILTIN_SKILLS)).skills).toHaveLength(0);
	});

	it.each<{ name: string; options: LoadSkillsOptions; expected?: string[]; drops?: string }>([
		{ name: "includeSkills exact name", options: { includeSkills: ["valid-skill"] }, expected: ["valid-skill"] },
		{ name: "includeSkills glob", options: { includeSkills: ["valid-*"] }, expected: ["valid-skill"] },
		{ name: "empty includeSkills", options: { includeSkills: [] }, expected: undefined },
		{ name: "ignoredSkills exact name", options: { ignoredSkills: ["valid-skill"] }, drops: "valid-skill" },
		{ name: "ignoredSkills glob", options: { ignoredSkills: ["valid-*"] }, drops: "valid-skill" },
		{
			name: "ignoredSkills overriding includeSkills",
			options: { includeSkills: ["valid-*"], ignoredSkills: ["valid-skill"] },
			expected: [],
		},
	])("filters by $name", async ({ options, expected, drops }) => {
		const all = names((await loadCustom([fixturesDir])).skills);
		const filtered = names((await loadCustom([fixturesDir], options)).skills);
		expect(filtered).toEqual(expected ?? all.filter(name => name !== drops));
	});

	it("skips enabled:false skills and hides disable-model-invocation skills (Agent Skills spec)", async () => {
		await using temp = await TempDir.create("omp-skill-frontmatter-");
		await writeSkills(temp.path(), {
			"disabled-skill": "description: Should not be discovered.\nenabled: false",
			"hidden-by-spec": "description: Hidden via the standard field.\ndisable-model-invocation: true",
		});
		const { skills } = await loadCustom([temp.path()]);
		expect(skills.map(skill => [skill.name, skill.hide])).toEqual([["hidden-by-spec", true]]);
	});

	it("expands ~ in customDirectories", async () => {
		await using home = await TempDir.create("pi-skills-tilde-home-");
		const homedirSpy = spyOn(os, "homedir").mockReturnValue(home.path());
		await writeSkills(home.join("skills-dir"), { "tilde-skill": "description: From a tilde directory." });
		try {
			expect(names((await loadCustom(["~/skills-dir"])).skills)).toEqual(["tilde-skill"]);
		} finally {
			homedirSpy.mockRestore();
		}
	});

	describe("~/.agents/skills", () => {
		/** Loads with `home` as the user home and a skill written under `home/<relative>/<name>`. */
		async function loadWithHomeSkill(relative: string, name: string, options: LoadSkillsOptions) {
			await using home = await TempDir.create("pi-agents-home-");
			await using cwd = await TempDir.create("pi-agents-cwd-");
			await writeSkills(home.join(relative), { [name]: "description: A home skill." });
			const homedirSpy = spyOn(os, "homedir").mockReturnValue(home.path());
			try {
				return (await loadSkills({ ...options, cwd: cwd.path() })).skills;
			} finally {
				homedirSpy.mockRestore();
			}
		}

		it("still loads with the third-party toggles off, unless enableAgentsUser is false (#2401)", async () => {
			const on = await loadWithHomeSkill(".agents/skills", "user-agents-skill", THIRD_PARTY_OFF);
			expect(on.some(skill => skill.name === "user-agents-skill" && skill.source === "agents:user")).toBe(true);
			const off = await loadWithHomeSkill(".agents/skills", "opted-out", {
				...DISABLE_ALL_BUILTIN_SKILLS,
				enableAgentsUser: false,
			});
			expect(off.some(skill => skill.name === "opted-out")).toBe(false);
		});

		it("does not re-enable third-party providers via the agents toggles (PR #2405)", async () => {
			const skills = await loadWithHomeSkill(".config/opencode/skills", "leaked-opencode", THIRD_PARTY_OFF);
			expect(skills.some(skill => skill.name === "leaked-opencode")).toBe(false);
		});

		it("loads grouped user skills with the third-party sources disabled", async () => {
			const skills = await loadWithHomeSkill(".agents/skills/team/internal", "grouped", THIRD_PARTY_OFF);
			expect(skills.find(skill => skill.name === "grouped")?.source).toBe("agents:user");
		});

		// The WSL candidate maps USERPROFILE to `/mnt/<drive>/...`, which a Windows host cannot resolve.
		it.skipIf(process.platform === "win32")("loads the Windows host's skills under WSL (#3779)", async () => {
			await using hostHome = await TempDir.create("pi-agents-wsl-host-");
			await using cwd = await TempDir.create("pi-agents-wsl-cwd-");
			await writeSkills(hostHome.join(".agents/skills"), {
				"wsl-host-skill": "description: From WSL host USERPROFILE",
			});
			const saved = {
				WSL_DISTRO_NAME: process.env.WSL_DISTRO_NAME,
				WSL_INTEROP: process.env.WSL_INTEROP,
				USERPROFILE: process.env.USERPROFILE,
			};
			const previousPlatform = process.platform;
			Object.defineProperty(process, "platform", { value: "linux" });
			process.env.WSL_DISTRO_NAME = "Ubuntu";
			delete process.env.WSL_INTEROP;
			process.env.USERPROFILE = hostHome.path();
			try {
				const { skills } = await loadSkills({ ...THIRD_PARTY_OFF, cwd: cwd.path() });
				expect(skills.find(skill => skill.name === "wsl-host-skill")).toMatchObject({
					source: "agents:user",
					filePath: skillFile(hostHome.join(".agents/skills"), "wsl-host-skill"),
				});
			} finally {
				for (const key in saved) restoreEnvValue(key, saved[key as keyof typeof saved]);
				Object.defineProperty(process, "platform", { value: previousPlatform });
			}
		});

		it("maps a Windows profile to the WSL mount, from USERPROFILE or through interop (#3779)", () => {
			const base = { platform: "linux" as const, wslPath: () => undefined };
			expect(
				getWslWindowsHomeCandidate({
					...base,
					env: { WSL_DISTRO_NAME: "Ubuntu", USERPROFILE: "C:\\Users\\alice" },
				}),
			).toBe("/mnt/c/Users/alice");
			expect(
				getWslWindowsHomeCandidate({
					platform: "linux",
					env: { WSL_DISTRO_NAME: "Ubuntu" },
					windowsUserProfile: () => "C:\\Users\\alice",
					wslPath: () => "/mnt/c/Users/alice",
				}),
			).toBe("/mnt/c/Users/alice");
		});

		it("kills a host probe that never exits, and returns trimmed stdout from one that succeeds (#8402)", () => {
			// Real OS timer: spawnSync's `timeout` must actually kill a blocked child.
			const start = performance.now();
			expect(runHostProbe([process.execPath, "-e", "await Bun.sleep(60_000)"], 25)).toBeUndefined();
			expect(performance.now() - start).toBeLessThan(1_000);
			expect(runHostProbe([process.execPath, "-e", "process.stdout.write('  host-home  ')"])).toBe("host-home");
		});
	});
});

describe("recursive skill discovery", () => {
	const scan = (dir: string, limits?: Partial<SkillScanLimits>) =>
		scanSkillsFromDir(
			{ cwd: dir, home: dir, repoRoot: null },
			{ dir, providerId: "native", level: "project", recursive: true, limits },
		);

	it("loads both parent and child skills in native roots and leaves custom and Claude roots flat", async () => {
		await using project = await TempDir.create("skills-roots-");
		for (const source of [".omp", ".agent", ".agents", ".claude", "custom"]) {
			const dir = project.join(source, "skills");
			const name = source.replace(".", "");
			await writeSkills(dir, { [name]: "description: Parent" });
			await writeSkills(path.join(dir, name), { [`${name}-child`]: "description: Child" });
		}
		const { skills } = await loadSkills({
			cwd: project.path(),
			customDirectories: [project.join("custom", "skills")],
		});
		expect(names(skills)).toEqual([
			"agent",
			"agent-child",
			"agents",
			"agents-child",
			"claude",
			"custom",
			"omp",
			"omp-child",
		]);
	});

	it("sees created, changed and deleted manifests on the next native and custom scan", async () => {
		await using root = await TempDir.create("skills-rescan-");
		const dir = root.path();
		const read = async () => [
			(await scan(dir)).items.map(skill => skill.frontmatter?.description),
			(await loadCustom([dir])).skills.map(skill => skill.description),
		];
		expect(await read()).toEqual([[], []]);
		await writeSkills(dir, { existing: "description: first" });
		await fs.mkdir(root.join("empty"));
		expect(await read()).toEqual([["first"], ["first"]]);
		await fs.unlink(skillFile(dir, "existing"));
		await writeSkills(dir, { empty: "description: second" });
		expect(await read()).toEqual([["second"], ["second"]]);
		await writeSkills(dir, { empty: "description: changed" });
		expect(await read()).toEqual([["changed"], ["changed"]]);
	});

	it("keeps a direct skill and its siblings when its assets exhaust the entry budget", async () => {
		await using root = await TempDir.create("skills-assets-");
		await writeSkills(root.path(), { first: "description: First", second: "description: Second" });
		await Bun.write(root.join("first", "asset.txt"), "asset");
		await writeSkills(root.join("first"), { nested: "description: Nested" });
		const result = await scan(root.path(), { maxEntries: 3 });
		expect(result.items.map(skill => skill.name)).toEqual(["first", "second"]);
		expect(result.warnings).toContain(`Skill discovery truncated at ${root.path()}: maximum entry count 3 reached`);
	});

	it("rejects an oversized listing as a whole but admits an exact fit", async () => {
		await using root = await TempDir.create("skills-entries-");
		await writeSkills(root.path(), { left: "description: Left", right: "description: Right" });
		const truncated = await scan(root.path(), { maxEntries: 1 });
		expect(truncated.items).toHaveLength(0);
		expect(truncated.warnings).toContain(
			`Skill discovery truncated at ${root.path()}: maximum entry count 1 reached`,
		);
		const exact = await scan(root.path(), { maxEntries: 4 });
		expect(exact.items.map(skill => skill.name)).toEqual(["left", "right"]);
		expect(exact.warnings).toHaveLength(0);
	});

	it("counts the root and admits directories in name order before applying the limit", async () => {
		await using root = await TempDir.create("skills-directory-limit-");
		await writeSkills(root.path(), { last: "description: Last", first: "description: First" });
		expect((await scan(root.path(), { maxDirectories: 1 })).items).toHaveLength(0);
		const result = await scan(root.path(), { maxDirectories: 2 });
		expect(result.items.map(skill => skill.name)).toEqual(["first"]);
		expect(result.warnings).toContain(
			`Skill discovery truncated at ${root.path()}: maximum directory count 2 reached`,
		);
	});

	it("skips hidden and dependency directories and stops below depth six", async () => {
		await using root = await TempDir.create("skills-depth-");
		for (const dir of [".git", ".hidden", "node_modules"]) {
			await writeSkills(root.join(dir), { ignored: "description: Ignored" });
		}
		const parent = root.join("one", "two", "three", "four", "five");
		await writeSkills(parent, { six: "description: Six" });
		await writeSkills(path.join(parent, "six"), { seven: "description: Seven" });
		await writeSkills(path.join(parent, "six", "seven"), { eight: "description: Eight" });
		const result = await scan(root.path());
		expect(result.items.map(skill => skill.name)).toEqual(["six"]);
		expect(result.warnings).toContain(`Skill discovery truncated at ${root.path()}: maximum depth 6 reached`);
	});

	it.skipIf(process.platform === "win32")("loads symlinks only as leaves within the depth limit", async () => {
		await using root = await TempDir.create("skills-links-");
		await using targets = await TempDir.create("skills-link-targets-");
		await writeSkills(targets.path(), { linked: "description: Linked", deep: "description: Too deep" });
		await writeSkills(targets.join("linked"), { nested: "description: Nested" });
		await fs.symlink(targets.join("linked"), root.join("link"), "dir");
		await fs.mkdir(root.join("group"));
		await fs.symlink(targets.join("deep"), root.join("group", "deep"), "dir");
		const result = await scan(root.path(), { maxDepth: 1 });
		expect(result.items.map(skill => skill.name)).toEqual(["linked"]);
		expect(result.warnings).toContain(`Skill discovery truncated at ${root.path()}: maximum depth 1 reached`);
		expect((await scan(root.path())).items.map(skill => skill.name)).toEqual(["deep", "linked"]);
	});

	it("keeps /skill:deploy bound to the direct child when an earlier path has a nested duplicate", async () => {
		await using project = await TempDir.create("skills-priority-");
		const dir = project.join(".omp", "skills");
		await writeSkills(dir, { deploy: "description: Current" });
		await writeSkills(path.join(dir, "archive"), {
			"old-deploy": "---\nname: deploy\ndescription: Archived\n---\nOld version",
		});
		const { skills } = await loadSkills({
			cwd: project.path(),
			...DISABLE_ALL_BUILTIN_SKILLS,
			enablePiProject: true,
		});
		expect(fileOf(skills, parseSkillInvocation("/skill:deploy")!.name)).toBe(skillFile(dir, "deploy"));
		expect(fileOf(skills, "native/deploy")).toBe(skillFile(dir, "archive/old-deploy"));
	});
});

describe("manual skill visibility", () => {
	it("hides exact matches without removing them, on top of frontmatter visibility, while ignored matches are removed", async () => {
		await using temp = await TempDir.create("manual-skills-");
		await writeSkills(temp.path(), {
			"valid-skill": "description: Valid",
			"other-skill": "description: Other",
			hidden: "description: Hidden\nhide: true",
			"explicit-false": "description: Explicitly visible\nhide: false",
		});
		const { skills } = await loadCustom([temp.path()], { manualSkills: ["valid-skill", "explicit-false"] });
		expect(skills.map(skill => [skill.name, skill.hide === true])).toEqual([
			["explicit-false", true],
			["hidden", true],
			["other-skill", false],
			["valid-skill", true],
		]);
		const ignored = await loadCustom([temp.path()], {
			manualSkills: ["valid-skill"],
			ignoredSkills: ["valid-skill"],
		});
		expect(names(ignored.skills)).not.toContain("valid-skill");
	});

	it("matches raw names through namespaces and collision suffixes", async () => {
		const pair = await loadCustom([first, second], { manualSkills: ["calendar"] });
		expect(pair.skills).toHaveLength(2);
		expect(pair.skills.every(skill => skill.hide === true)).toBe(true);
		const triple = await loadCustom([first, second, nested], { manualSkills: ["calend*"] });
		expect(names(triple.skills)).toEqual(["calendar", "second/calendar", "second/calendar~2"]);
		expect(triple.skills.every(skill => skill.hide === true)).toBe(true);
	});

	it("matches namespaced final names and drops matches from the system prompt", async () => {
		const { skills } = await loadCustom([first, second], { manualSkills: ["second/*"] });
		expect(skills.map(skill => [skill.name, skill.hide === true])).toEqual([
			["calendar", false],
			["second/calendar", true],
		]);
		await using project = await TempDir.create("manual-skills-prompt-");
		const prompt = await buildSystemPrompt({
			cwd: project.path(),
			contextFiles: [],
			rules: [],
			toolNames: ["read"],
			skills,
		});
		const text = prompt.systemPrompt.join("\n");
		expect(text).toContain("First calendar skill.");
		expect(text).not.toContain("Second calendar skill.");
	});
});

describe("collision handling", () => {
	it("keeps the first-admitted skill on its bare name and namespaces a differing later one", async () => {
		const { skills, warnings } = await loadCustom([first, second]);
		expect(names(skills)).toEqual(["calendar", "second/calendar"]);
		expect(fileOf(skills, "calendar")).toBe(skillFile(first));
		expect(fileOf(skills, "second/calendar")).toBe(skillFile(second));
		expect(collisions(warnings).map(warning => warning.message)).toEqual([
			expect.stringContaining('available as "second/calendar"'),
		]);

		// skill:// resolves the bare name to the winner and the collision to its namespaced form.
		const handler = new SkillProtocolHandler();
		const resolve = async (url: string) => (await handler.resolve(parseInternalUrl(url)!, { skills })).content;
		expect(await resolve("skill://calendar")).toContain("Calendar (First)");
		expect(await resolve("skill://second/calendar")).toContain("Calendar (Second)");
		expect(await resolve("skill://second/calendar/SKILL.md")).toContain("Calendar (Second)");
	});

	it("silently collapses identical skills, same-name or across namespaces", async () => {
		const same = await loadCustom([first, mirror]);
		expect(same.skills.map(skill => [skill.name, skill.filePath])).toEqual([["calendar", skillFile(first)]]);
		expect(same.warnings.filter(warning => warning.message.includes("collision"))).toHaveLength(0);

		await using temp = await TempDir.create("omp-skills-mirror-");
		await copySkill(skillFile(second), skillFile(temp.join("third")));
		const across = await loadCustom([first, second, temp.join("third")]);
		expect(names(across.skills)).toEqual(["calendar", "second/calendar"]);
		expect(collisions(across.warnings)).toHaveLength(1);
	});

	it("does not collapse identical bodies with differing frontmatter", async () => {
		await using dirA = await TempDir.create("skills-fm-a-");
		await using dirB = await TempDir.create("skills-fm-b-");
		const body = "# Calendar\n\nSame body text for both skills.\n";
		for (const [dir, letter] of [
			[dirA, "A"],
			[dirB, "B"],
		] as const) {
			await writeSkills(dir.path(), {
				calendar: `---\nname: calendar\ndescription: Description ${letter}.\n---\n\n${body}`,
			});
		}
		const { skills, warnings } = await loadCustom([dirA.path(), dirB.path()]);
		const namespaced = `${path.basename(dirB.path())}/calendar`;
		expect(skills.find(skill => skill.name === "calendar")).toMatchObject({
			filePath: skillFile(dirA.path()),
			description: "Description A.",
		});
		expect(skills.find(skill => skill.name === namespaced)).toMatchObject({
			filePath: skillFile(dirB.path()),
			description: "Description B.",
		});
		expect(collisions(warnings).length).toBeGreaterThan(0);
	});

	describe("against project provider skills", () => {
		const providerOptions = { enableClaudeProject: true, enableAgentsProject: true };

		it("lets a custom override that matches a namespaced provider alias take the bare name (#7190)", async () => {
			// .claude holds the bare name, .agents is namespaced, and the override is byte-identical to .agents.
			await using project = await TempDir.create("skills-provider-copies-");
			const claudeFile = skillFile(project.join(".claude/skills"));
			await copySkill(skillFile(first), claudeFile);
			await copySkill(skillFile(second), skillFile(project.join(".agents/skills")));
			const { skills, warnings } = await loadCustom([second], { ...providerOptions, cwd: project.path() });
			expect(names(skills)).toEqual(["calendar", "claude/calendar"]);
			expect(fileOf(skills, "calendar")).toBe(skillFile(second));
			expect(fileOf(skills, "claude/calendar")).toBe(claudeFile);
			// Only the displacement is reported; the dropped alias's own warning is retracted.
			expect(collisions(warnings).map(warning => warning.message)).toEqual([
				expect.stringContaining('available as "claude/calendar"'),
			]);
		});

		it("drops a provider skill identical to a custom override instead of re-admitting it", async () => {
			await using project = await TempDir.create("skills-provider-identical-");
			await copySkill(skillFile(first), skillFile(project.join(".claude/skills")));
			const { skills, warnings } = await loadCustom([mirror], { ...providerOptions, cwd: project.path() });
			expect(skills.map(skill => [skill.name, skill.filePath])).toEqual([["calendar", skillFile(mirror)]]);
			expect(warnings.filter(warning => warning.message.includes("collision"))).toHaveLength(0);
		});

		it("displaces a provider skill onto its namespace, suffixes a custom root taking that slot, and lets manualSkills target it", async () => {
			// .claude/skills/calendar's dotted home falls back to the provider id "claude"; a custom root
			// literally named "claude" derives the same namespace and collides with that taken slot.
			await using project = await TempDir.create("skills-displaced-");
			const providerFile = skillFile(project.join(".claude/skills"));
			const claudeRoot = project.join("x", "claude");
			await copySkill(skillFile(first), providerFile);
			await copySkill(skillFile(nested), skillFile(claudeRoot));
			const options = { enableClaudeProject: true, cwd: project.path() };
			const { skills } = await loadCustom([second, claudeRoot], options);
			expect(skills.map(skill => [skill.name, skill.filePath]).sort()).toEqual([
				["calendar", skillFile(second)],
				["claude/calendar", providerFile],
				["claude/calendar~2", skillFile(claudeRoot)],
			]);

			const manual = await loadCustom([second, claudeRoot], { ...options, manualSkills: ["claude/calendar"] });
			expect(manual.skills.map(skill => [skill.name, skill.hide === true]).sort()).toEqual([
				["calendar", false],
				["claude/calendar", true],
				["claude/calendar~2", false],
			]);
		});
	});

	it("normalizes derived namespaces to a token-safe, addressable form", async () => {
		const spaced = await fs.mkdtemp(path.join(os.tmpdir(), "My Skills-"));
		try {
			await copySkill(skillFile(second), skillFile(spaced));
			const { skills } = await loadCustom([first, spaced]);
			const alias = skills.find(skill => skill.filePath.includes("My Skills"))!.name;
			expect(alias).toMatch(/^My-Skills-[^/]+\/calendar$/);
			const resolved = await new SkillProtocolHandler().resolve(parseInternalUrl(`skill://${alias}`)!, { skills });
			expect(resolved.content).toContain("Calendar (Second)");
			expect(parseSkillInvocation(`/skill:${alias}`)?.name).toBe(alias);
		} finally {
			await removeWithRetries(spaced);
		}
	});

	it("prefers an exact namespaced skill over a bare skill sharing the namespace", async () => {
		// A root literally named "calendar" holding a differing "calendar" yields "calendar/calendar".
		await using root = await TempDir.create("skills-selfnamed-");
		const selfNamed = root.join("calendar");
		await copySkill(skillFile(second), skillFile(selfNamed));
		const { skills } = await loadCustom([first, selfNamed]);
		expect(names(skills)).toEqual(["calendar", "calendar/calendar"]);
		const handler = new SkillProtocolHandler();
		expect((await handler.resolve(parseInternalUrl("skill://calendar")!, { skills })).content).toContain(
			"Calendar (First)",
		);
		expect((await handler.resolve(parseInternalUrl("skill://calendar/calendar")!, { skills })).content).toContain(
			"Calendar (Second)",
		);
	});

	it("keeps every differing skill when two share a namespace, suffixing the later one", async () => {
		const { skills, warnings } = await loadCustom([first, second, nested]);
		expect(names(skills)).toEqual(["calendar", "second/calendar", "second/calendar~2"]);
		expect(fileOf(skills, "second/calendar~2")).toBe(skillFile(nested));
		expect(collisions(warnings)).toHaveLength(2);
	});

	it("keeps a differing skill whose body matches a genuine ~N raw name", async () => {
		// A legal raw name ending in `~N` is not a generated suffix: `tilde-third/foo` keeps its own namespace.
		const [main, tildeSecond, third] = ["tilde-main", "tilde-second", "tilde-third"].map(dir =>
			path.join(collisionFixturesDir, dir),
		);
		const { skills, warnings } = await loadCustom([main!, tildeSecond!, third!]);
		expect(skills.map(skill => [skill.name, skill.filePath]).sort()).toEqual([
			["foo", skillFile(main!, "foo")],
			["foo~2", skillFile(main!, "foo-raw")],
			["tilde-second/foo", skillFile(tildeSecond!, "foo")],
			["tilde-second/foo~2", skillFile(tildeSecond!, "foo-raw")],
			["tilde-third/foo", skillFile(third!, "foo")],
		]);
		expect(collisions(warnings)).toHaveLength(3);
	});

	it("refuses a raw skill name that claims a namespaced address", async () => {
		const { skills, warnings } = await loadCustom([path.join(collisionFixturesDir, "squatter"), first, second]);
		expect(names(skills)).toEqual(["calendar", "second/calendar"]);
		expect(fileOf(skills, "second/calendar")).toBe(skillFile(second));
		expect(warnings.some(warning => warning.message.includes("path separator"))).toBe(true);
	});

	it.each<{ name: string; options: LoadSkillsOptions; expected: string[] }>([
		{
			name: "disables a namespaced skill by its own extension id",
			options: { disabledExtensions: ["skill:second/calendar"] },
			expected: ["calendar"],
		},
		{
			name: "includes by namespaced pattern only the namespaced loser",
			options: { includeSkills: ["second/*"] },
			expected: ["second/calendar"],
		},
		{
			name: "ignores by namespaced pattern only the namespaced loser",
			options: { ignoredSkills: ["second/*"] },
			expected: ["calendar"],
		},
		{
			name: "keeps the bare winner when includeSkills names it directly",
			options: { includeSkills: ["calendar"] },
			expected: ["calendar"],
		},
	])("$name", async ({ options, expected }) => {
		const { skills } = await loadCustom([first, second], options);
		expect(skills.map(skill => skill.name)).toEqual(expected);
		if (expected[0] === "calendar") expect(skills[0]!.filePath).toBe(skillFile(first));
	});
});

describe("parseSkillInvocation", () => {
	const shellPath = `\${HOME}/bin`;
	it.each([
		["a bare leading command", "/skill:foo", { name: "foo", args: "", prompt: "/skill:foo" }],
		[
			"args after the first space",
			"/skill:foo focus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo focus on auth" },
		],
		[
			"a name ended by a newline",
			"/skill:foo\nfocus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo\nfocus on auth" },
		],
		[
			"leading whitespace",
			"  /skill:foo focus on auth",
			{ name: "foo", args: "focus on auth", prompt: "/skill:foo focus on auth" },
		],
		// Mid-prompt tokens thread the surrounding prose through as args (#3913).
		[
			"a mid-prompt token after typed text",
			"fix the auth bug /skill:security-scan ",
			{ name: "security-scan", args: "fix the auth bug", prompt: "fix the auth bug /skill:security-scan" },
		],
		[
			"prose on both sides",
			"leading /skill:foo trailing",
			{ name: "foo", args: "leading trailing", prompt: "leading /skill:foo trailing" },
		],
		[
			"embedded newlines",
			"explain this\nthen use /skill:security-scan ",
			{
				name: "security-scan",
				args: "explain this\nthen use",
				prompt: "explain this\nthen use /skill:security-scan",
			},
		],
		// `$echo`, `${HOME}`, `$200` are not python commands, so the embedded skill still counts.
		[
			"`$` followed by prose",
			"$echo /skill:reviewer",
			{ name: "reviewer", args: "$echo", prompt: "$echo /skill:reviewer" },
		],
		[
			"a braced shell variable prefix",
			`${shellPath} /skill:foo`,
			{ name: "foo", args: shellPath, prompt: `${shellPath} /skill:foo` },
		],
		[
			"a collision-namespaced skill mid-prompt",
			"fix the bug /skill:superpowers/tdd focus on auth",
			{
				name: "superpowers/tdd",
				args: "fix the bug focus on auth",
				prompt: "fix the bug /skill:superpowers/tdd focus on auth",
			},
		],
	])("parses %s", (_case, input, expected) => {
		expect(parseSkillInvocation(input)).toEqual(expected);
	});

	it.each([
		["the bare `/skill:` prefix", "/skill:"],
		["another slash command's args", "/compact /skill:security-scan"],
		["another slash command with args after the token", "/goal set /skill:foo focus on auth"],
		["the bash tool", "!echo /skill:reviewer"],
		["the bash tool (excluded)", "!!echo /skill:reviewer"],
		["the bash tool after whitespace", "   !echo /skill:reviewer"],
		["the python tool", "$ run.py /skill:foo"],
		["the python tool (excluded)", "$$ run.py /skill:foo"],
		["the python tool with a tab", "$\trun /skill:foo"],
		["text without a token", "no skill token here"],
		["a slash glued to a preceding character", "https://example.com/skill:foo"],
		["more than one namespace segment", "see /skill:foo/bar/baz"],
		["a trailing namespace slash", "see /skill:foo/"],
	])("does not invoke a skill from %s", (_case, input) => {
		expect(parseSkillInvocation(input)).toBeUndefined();
	});

	it("invokes every skill that mid-prompt completion suggests, namespaced ones included", async () => {
		const provider = new CombinedAutocompleteProvider(
			[
				{ name: "skill:tdd", description: "Local test-driven development" },
				{ name: "skill:superpowers/tdd", description: "Plugin test-driven development" },
			],
			os.tmpdir(),
		);
		const before = "fix the bug /skill:";
		const lines = [`${before} focus on auth`];
		const suggestions = await provider.getSuggestions(lines, 0, before.length);
		expect(suggestions?.items.map(item => item.value)).toEqual(
			expect.arrayContaining(["skill:tdd", "skill:superpowers/tdd"]),
		);
		for (const item of suggestions?.items ?? []) {
			const accepted = provider.applyCompletion(lines, 0, before.length, item, suggestions?.prefix ?? "");
			expect(parseSkillInvocation(accepted.lines[0]!)?.name).toBe(item.value.slice("skill:".length));
		}
	});
});

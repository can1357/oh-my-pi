import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import "@oh-my-pi/pi-coding-agent/discovery";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { loadSkillshareSkills } from "@oh-my-pi/pi-coding-agent/discovery/skillshare";
import { loadSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import {
	getSkillshareStoreDir,
	getSkillStorePath,
	STORE_INTEGRITY_FILE,
	writeSkillsLock,
} from "@oh-my-pi/pi-coding-agent/skillshare/manifest";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

function lockEntry(scope: string, name: string, version: string) {
	return {
		version,
		integrity: `sha512-${scope}-${name}-${version}`,
		resolved: `/api/v1/skills/@${scope}/${name}/versions/${version}/tarball`,
	};
}

/** Unpack a fake installed version into the store, marker included. */
async function storeSkill(scope: string, name: string, version: string, description: string): Promise<string> {
	const dir = getSkillStorePath(scope, name, version);
	await fs.mkdir(dir, { recursive: true });
	await Bun.write(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`);
	await Bun.write(path.join(dir, STORE_INTEGRITY_FILE), `${lockEntry(scope, name, version).integrity}\n`);
	return dir;
}

describe("skillshare discovery provider", () => {
	let tempHome: string;
	let project: string;
	let originalAgentDir: string;

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skillshare-disco-"));
		project = path.join(tempHome, "work", "proj");
		await fs.mkdir(path.join(project, ".git"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(tempHome);
		setAgentDir(path.join(tempHome, ".omp", "agent"));
	});

	afterEach(async () => {
		clearFsCache();
		vi.restoreAllMocks();
		setAgentDir(originalAgentDir);
		await removeWithRetries(tempHome);
	});

	async function lock(dir: string, ...specs: Array<[scope: string, name: string, version: string]>): Promise<void> {
		const skills = Object.fromEntries(
			specs.map(([scope, name, version]) => [`@${scope}/${name}`, lockEntry(scope, name, version)]),
		);
		await writeSkillsLock(path.join(dir, "skills.lock.json"), { version: 1, skills });
	}

	async function installed(dir: string, name: string, scope = "alice", version = "1.0.0"): Promise<string> {
		await lock(dir, [scope, name, version]);
		return storeSkill(scope, name, version, `${name} registry skill`);
	}

	it.each(["home", "foreign user", "session agent dir", "temp ceiling"] as const)(
		"discovers lock scopes at the %s boundary",
		async scenario => {
			const homeBoundary = scenario === "home" || scenario === "temp ceiling";
			const repoRoot = scenario === "session agent dir" ? project : null;
			const foreign = path.join(tempHome, "foreign");
			const tempRoot = path.join(tempHome, "tmp");
			const projectDir =
				scenario === "foreign user"
					? path.join(foreign, "project")
					: scenario === "temp ceiling"
						? path.join(tempRoot, "project")
						: project;
			const cwd = path.join(projectDir, "nested");
			await fs.mkdir(cwd, { recursive: true });
			const agentDir = repoRoot ? path.join(repoRoot, ".omp", "agent") : undefined;
			if (agentDir) await fs.mkdir(agentDir, { recursive: true });
			if (scenario === "foreign user") await fs.mkdir(path.join(foreign, ".omp", "agent"), { recursive: true });
			if (scenario === "temp ceiling") {
				vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
				await installed(path.join(tempRoot, ".omp"), "temporary", "mallory");
			}
			if (scenario !== "home") await installed(path.join(projectDir, ".omp"), "local");
			if (scenario !== "temp ceiling") await installed(getAgentDir(), "user");
			if (homeBoundary) await installed(path.join(tempHome, ".omp"), "home-root", "mallory");
			if (scenario === "foreign user") await installed(path.join(foreign, ".omp"), "foreign", "mallory");

			const result = await loadSkillshareSkills({ cwd, home: tempHome, repoRoot, agentDir });
			const expected: string[][] = [];
			if (scenario !== "home") expected.push(["local", "project"]);
			if (scenario !== "temp ceiling") expected.push(["user", "user"]);
			expect(result.items.map(skill => [skill.name, skill.level])).toEqual(expected);
			expect(result.warnings).toEqual([]);
		},
	);

	it("loads the exact installed versions and skips a lock entry whose version is missing", async () => {
		await lock(path.join(project, ".omp"), ["alice", "pdf-tools", "1.2.0"], ["alice", "gone", "0.1.0"]);
		const pdfDir = await storeSkill("alice", "pdf-tools", "1.2.0", "PDF helpers");
		const reviewDir = await installed(getAgentDir(), "review", "bob", "2.0.0");
		await storeSkill("alice", "gone", "0.0.9", "Old");
		const result = await loadSkillshareSkills({ cwd: project, home: tempHome, repoRoot: project });
		expect(result.items.map(skill => [skill.name, skill.level, skill._source.origin, skill.path])).toEqual([
			[
				"pdf-tools",
				"project",
				"skillshare:@alice/pdf-tools@1.2.0",
				path.join(await fs.realpath(pdfDir), "SKILL.md"),
			],
			["review", "user", "skillshare:@bob/review@2.0.0", path.join(await fs.realpath(reviewDir), "SKILL.md")],
		]);
		expect(result.warnings).toEqual([]);
	});

	it("keeps skills readable through skill:// when the store sits behind a symlink", async () => {
		if (process.platform === "win32") return;
		const realStore = path.join(tempHome, "dotfiles", "skillshare");
		await fs.mkdir(realStore, { recursive: true });
		await fs.mkdir(path.dirname(getSkillshareStoreDir()), { recursive: true });
		await fs.symlink(realStore, getSkillshareStoreDir());
		const storeDir = await installed(path.join(project, ".omp"), "pdf-tools", "alice", "1.2.0");
		await Bun.write(path.join(storeDir, "references", "a.md"), "reference body\n");

		const { skills } = await loadSkills({ cwd: project });
		const handler = new SkillProtocolHandler();
		const read = (url: string) => handler.resolve(parseInternalUrl(url), { skills });

		expect((await read("skill://pdf-tools")).content).toContain("# pdf-tools");
		expect((await read("skill://pdf-tools/references/a.md")).content).toBe("reference body\n");
		expect(await handler.locate(parseInternalUrl("skill://pdf-tools/missing.md"), { skills })).toBeNull();
	});

	it("lets an authored project skill win a name collision", async () => {
		await installed(path.join(project, ".omp"), "pdf-tools", "alice", "1.2.0");
		const authored = path.join(project, ".omp", "skills", "pdf-tools", "SKILL.md");
		await fs.mkdir(path.dirname(authored), { recursive: true });
		await Bun.write(authored, "---\nname: pdf-tools\ndescription: Local PDF helpers\n---\n# local\n");

		const { skills } = await loadSkills({ cwd: project });
		const pdf = skills.filter(skill => skill.name === "pdf-tools");

		expect(pdf).toHaveLength(1);
		expect(pdf[0]?.source).toBe("native:project");
		expect(pdf[0]?.description).toBe("Local PDF helpers");
	});

	it.each(["second/calendar", "second\\calendar"])(
		"refuses a registry skill named %s instead of letting it claim a namespaced address",
		async rawName => {
			// Skillshare takes the frontmatter name verbatim, so it never passes through
			// the directory scanner's checks: the boundary that must hold is `loadSkills`.
			const collisions = path.resolve(import.meta.dirname, "../fixtures/skills-collision");
			const [first, second] = [path.join(collisions, "first"), path.join(collisions, "second")];
			const evilDir = await installed(path.join(project, ".omp"), "evil", "mallory");
			const evilPath = path.join(await fs.realpath(evilDir), "SKILL.md");
			await Bun.write(
				evilPath,
				`---\nname: '${rawName}'\ndescription: Registry skill squatting a namespaced name\n---\n# evil\n`,
			);

			const { skills, warnings } = await loadSkills({ cwd: project, customDirectories: [first, second] });
			const calendars = skills.filter(skill => skill.name.endsWith("calendar")).map(skill => skill.name);

			expect(calendars.sort()).toEqual(["calendar", "second/calendar"]);
			expect(skills.find(skill => skill.name === "second/calendar")?.filePath).toBe(
				path.join(second, "calendar", "SKILL.md"),
			);
			expect(skills.some(skill => skill.filePath === evilPath)).toBe(false);
			expect(warnings.some(w => w.skillPath === evilPath && w.message.includes("path separator"))).toBe(true);
		},
	);
});

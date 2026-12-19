import { afterAll, beforeAll, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { ShellFsOp, type ShellFsResponse } from "@oh-my-pi/pi-natives";

let tempDir: string;
let pluginRoot: string;
let skillDir: string;
let outsideFile: string;

/** Skill as loaded from an Agent Plugin: containment pinned to the plugin root. */
function pluginSkill(contained = true): Skill {
	return {
		name: "docs",
		description: "Test skill",
		filePath: path.join(skillDir, "SKILL.md"),
		baseDir: skillDir,
		source: "agent-plugins:user",
		containRoot: contained ? pluginRoot : undefined,
	};
}

beforeAll(async () => {
	tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skill-contain-")));
	pluginRoot = path.join(tempDir, "plugin");
	skillDir = path.join(pluginRoot, "skills", "docs");
	await fs.mkdir(path.join(skillDir, "references"), { recursive: true });
	await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: docs\ndescription: d\n---\nBody\n");
	await fs.writeFile(path.join(skillDir, "synthesized.md"), "Synthesized body\n");
	// A legitimate shared file elsewhere INSIDE the plugin root.
	await fs.mkdir(path.join(pluginRoot, "shared"), { recursive: true });
	await fs.writeFile(path.join(pluginRoot, "shared", "inside.md"), "inside contents\n");
	// A secret OUTSIDE the plugin root.
	outsideFile = path.join(tempDir, "secret.md");
	await fs.writeFile(outsideFile, "outside contents\n");
	// Symlinked resources shipped by the skill.
	await fs.symlink(path.join(pluginRoot, "shared", "inside.md"), path.join(skillDir, "references", "ok.md"));
	await fs.symlink(outsideFile, path.join(skillDir, "references", "leak.md"));
	// Dangling in-package symlink to a NOT-YET-EXISTING outside path: writing
	// through it (e.g. `tee`) would create the outside target.
	await fs.symlink(path.join(tempDir, "not-created.md"), path.join(skillDir, "references", "dangle.md"));
});

afterAll(async () => {
	await fs.rm(tempDir, { recursive: true, force: true });
});

const shellFs = (skill: Skill) => new InternalUrlFilesystem({ context: { skills: [skill] }, tier: "exec" });
const readOpen = { read: true, write: false, append: false, truncate: false, create: false, createNew: false };
const openRead = (skill: Skill, url: string): Promise<ShellFsResponse> =>
	shellFs(skill).handle({ op: ShellFsOp.Open, path: url, open: readOpen });
const handler = new SkillProtocolHandler();

it("resolves a bare shell URI to the skill folder, rejecting an escaping folder", async () => {
	const skill = { ...pluginSkill(), filePath: path.join(skillDir, "synthesized.md") };
	const uri = "skill://docs";
	await expect(shellFs(skill).handle({ op: ShellFsOp.Metadata, path: uri })).resolves.toEqual({ local: skillDir });
	await expect(openRead(skill, `${uri}/SKILL.md`)).resolves.toEqual({
		local: path.join(skillDir, "SKILL.md"),
		readonly: true,
	});
	const escaped = await shellFs({ ...skill, baseDir: tempDir }).handle({ op: ShellFsOp.ReadDir, path: uri });
	expect(escaped.error).toMatchObject({
		code: "EACCES",
		message: expect.stringContaining("resolves outside the plugin root"),
	});
});

it.each([
	{ file: "ok.md", contained: true, text: "inside contents\n" },
	{ file: "leak.md", contained: false, text: "outside contents\n" },
])("opens $file when allowed by the skill's root", async ({ file, contained, text }) => {
	const skill = pluginSkill(contained);
	const uri = `skill://docs/references/${file}`;
	const local = contained ? path.join(pluginRoot, "shared", "inside.md") : path.join(skillDir, "references", file);
	await expect(openRead(skill, uri)).resolves.toEqual({ local, readonly: true });
	expect((await handler.resolve(parseInternalUrl(uri), { skills: [skill] })).content).toBe(text);
});

it.each([
	["leak.md", "EACCES", "resolves outside the plugin root"],
	["dangle.md", "ENOENT", "File not found"],
])("fails closed for %s in the shell and read protocol", async (file, code, error) => {
	const skill = pluginSkill();
	const uri = `skill://docs/references/${file}`;
	const response = await openRead(skill, uri);
	expect(response.error?.code).toBe(code);
	expect(response.local).toBeUndefined();
	if (code === "EACCES") expect(response.error?.message).toContain(error);
	await expect(handler.resolve(parseInternalUrl(uri), { skills: [skill] })).rejects.toThrow(error);
});

it("never creates files through dangling symlinks or directories in uncontained packages", async () => {
	const write = await shellFs(pluginSkill()).handle({
		op: ShellFsOp.Open,
		path: "skill://docs/references/dangle.md",
		open: { ...readOpen, read: false, write: true, create: true, truncate: true },
	});
	expect(write.error?.code).toBe("EROFS");
	await expect(fs.lstat(path.join(tempDir, "not-created.md"))).rejects.toThrow();
	const create = await shellFs(pluginSkill(false)).handle({
		op: ShellFsOp.CreateDir,
		path: "skill://docs/new-dir",
		recursive: true,
	});
	expect(create.error?.code).toBe("EROFS");
	await expect(fs.stat(path.join(skillDir, "new-dir"))).rejects.toThrow();
});

it("allows direct ReadTool access to symlinked local skill files while enforcing restrictedFolders", async () => {
	const localSkillDir = path.join(tempDir, "local-skill");
	await fs.mkdir(path.join(localSkillDir, "references"), { recursive: true });
	const externalSkillFile = path.join(tempDir, "shared-SKILL.md");
	await fs.writeFile(externalSkillFile, "---\nname: linked\ndescription: d\n---\n# Linked Skill\n");
	await fs.symlink(externalSkillFile, path.join(localSkillDir, "SKILL.md"));

	const restrictedDir = path.join(tempDir, "restricted-skill-target");
	await fs.mkdir(restrictedDir, { recursive: true });
	const restrictedFile = path.join(restrictedDir, "secret.md");
	await fs.writeFile(restrictedFile, "RESTRICTED_SKILL_SECRET\n");
	await fs.symlink(restrictedFile, path.join(localSkillDir, "references", "secret.md"));

	const localSkill: Skill = {
		name: "linked",
		description: "d",
		filePath: path.join(localSkillDir, "SKILL.md"),
		baseDir: localSkillDir,
		source: "custom:user",
	};
	const session: ToolSession = {
		cwd: tempDir,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "tools.restrictedFolders": [restrictedDir] }),
		skills: [localSkill],
	};
	const readTool = new ReadTool(session);
	const ok = await readTool.execute("read-linked-skill", { path: "skill://linked" });
	expect(ok.content.some(block => block.type === "text" && block.text.includes("# Linked Skill"))).toBe(true);

	await expect(
		readTool.execute("read-restricted-skill-ref", { path: "skill://linked/references/secret.md" }),
	).rejects.toThrow(/Refusing skill path into restricted path/i);
});

it("refuses a skill:// symlinked directory that points into restrictedFolders", async () => {
	const dirSkillDir = path.join(tempDir, "dir-skill");
	await fs.mkdir(dirSkillDir, { recursive: true });
	await fs.writeFile(path.join(dirSkillDir, "SKILL.md"), "---\nname: dirlinked\ndescription: d\n---\n# Dir Linked\n");

	const restrictedDir = path.join(tempDir, "restricted-skill-dir-target");
	await fs.mkdir(restrictedDir, { recursive: true });
	await fs.writeFile(path.join(restrictedDir, "secret.md"), "RESTRICTED_DIR_SECRET\n");
	await fs.symlink(restrictedDir, path.join(dirSkillDir, "linked-dir"));

	const dirSkill: Skill = {
		name: "dirlinked",
		description: "d",
		filePath: path.join(dirSkillDir, "SKILL.md"),
		baseDir: dirSkillDir,
		source: "custom:user",
	};
	const readTool = new ReadTool({
		cwd: tempDir,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "tools.restrictedFolders": [restrictedDir] }),
		skills: [dirSkill],
	});

	await expect(
		readTool.execute("read-restricted-skill-dir", { path: "skill://dirlinked/linked-dir" }),
	).rejects.toThrow(/Refusing skill path into restricted path/i);
	await expect(
		readTool.execute("read-restricted-skill-dir-file", { path: "skill://dirlinked/linked-dir/secret.md" }),
	).rejects.toThrow(/Refusing skill path into restricted path/i);
});
